// Pure boundary-merging logic for segmenting TV-recording compilations.
//
// The pipeline (scripts/segment-vhs.mjs) collects three signals from ffmpeg:
//   - scene change timestamps (select='gt(scene,0.35)')
//   - black-frame intervals (blackdetect)
//   - silence intervals (silencedetect)
//
// This module turns those signals into candidate segments. The model is simple
// and deliberately conservative: black and silence gaps are the only things
// that create boundaries, because on noisy VHS recordings raw scene changes
// fire on almost every in-video cut. Scene changes are kept as a corroborating
// signal only — a gap that coincides with a scene change is reported as a
// "hard cut" and earns the neighbouring segments slightly more confidence.

export const SEGMENT_TYPES = Object.freeze(['music-video', 'ad-block', 'ident', 'other']);

export const DEFAULT_SEGMENT_OPTIONS = Object.freeze({
  // Gaps shorter than this are treated as noise, not boundaries.
  minGapDuration: 0.35,
  // Gaps whose edges fall within this distance are merged into one transition.
  gapMergeTolerance: 1.0,
  // A scene change within this distance of a gap midpoint marks a hard cut.
  sceneGapTolerance: 1.0,
  // Segments shorter than this are merged into a neighbour.
  minSegmentDuration: 2.5,
  // Heuristic duration windows (seconds). Music videos typically run 2.5-5.5
  // min, ads 10-60 s, idents 3-15 s.
  identMinSeconds: 3,
  identMaxSeconds: 15,
  adMinSeconds: 15,
  adMaxSeconds: 60,
  musicMinSeconds: 60,
  musicMaxSeconds: 330,
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const finite = value => Number.isFinite(value);

/** Returns a value that rises from 0 at `a`, peaks at 1 at `peak`, falls to 0 at `b`. */
function triangle(x, a, peak, b) {
  if (!finite(x) || x <= a || x >= b) return 0;
  const value = x <= peak ? (x - a) / (peak - a) : (b - x) / (b - peak);
  return clamp(value, 0, 1);
}

/**
 * Normalises a list of intervals against a file duration: clamps start/end to
 * [0, duration], drops empty intervals and sorts by start. A non-finite end
 * (silencedetect reports an unterminated trailing silence this way) is clamped
 * to the duration.
 */
export function normalizeIntervals(intervals, duration) {
  const max = finite(duration) ? Math.max(0, duration) : Infinity;
  return (Array.isArray(intervals) ? intervals : [])
    .map(item => ({ start: Number(item?.start), end: Number(item?.end) }))
    .filter(item => finite(item.start))
    .map(item => ({
      start: clamp(item.start, 0, max),
      end: finite(item.end) ? clamp(item.end, 0, max) : max,
    }))
    .filter(item => item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Merges overlapping and near-adjacent intervals (gap edges within `tolerance`)
 * and drops merged gaps shorter than `minDuration`.
 */
export function mergeGaps(intervals, { tolerance = DEFAULT_SEGMENT_OPTIONS.gapMergeTolerance, minDuration = DEFAULT_SEGMENT_OPTIONS.minGapDuration } = {}) {
  const merged = [];
  for (const item of normalizeIntervals(intervals, Infinity)) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end + tolerance) {
      last.end = Math.max(last.end, item.end);
    } else {
      merged.push({ start: item.start, end: item.end });
    }
  }
  return merged
    .filter(gap => gap.end - gap.start >= minDuration)
    .map(gap => ({ start: gap.start, end: gap.end, duration: gap.end - gap.start }));
}

/** Deduplicates and sorts raw scene-change timestamps against [0, duration]. */
export function normalizeTimes(times, duration) {
  const max = finite(duration) ? Math.max(0, duration) : Infinity;
  const sorted = [...new Set((Array.isArray(times) ? times : [])
    .map(Number)
    .filter(finite)
    .map(value => clamp(value, 0, max)))].sort((a, b) => a - b);
  return sorted;
}

/**
 * Heuristic classification by duration only. Returns { type, confidence } with
 * confidence in [0, 1]; a value near 0 means "borderline guess".
 */
export function classifySegment(duration, options = DEFAULT_SEGMENT_OPTIONS) {
  const { identMinSeconds, identMaxSeconds, adMinSeconds, adMaxSeconds, musicMinSeconds, musicMaxSeconds } = options;
  if (!finite(duration) || duration < identMinSeconds) {
    return { type: 'other', confidence: 0.5 };
  }
  if (duration < identMaxSeconds) {
    return { type: 'ident', confidence: Math.max(0.1, triangle(duration, identMinSeconds, (identMinSeconds + identMaxSeconds) / 2, identMaxSeconds)) };
  }
  if (duration <= adMaxSeconds) {
    return { type: 'ad-block', confidence: Math.max(0.1, triangle(duration, adMinSeconds, (adMinSeconds + adMaxSeconds) / 2, adMaxSeconds)) };
  }
  if (duration <= musicMaxSeconds) {
    return { type: 'music-video', confidence: Math.max(0.1, triangle(duration, musicMinSeconds, (musicMinSeconds + musicMaxSeconds) / 2, musicMaxSeconds)) };
  }
  // Longer than a single music video: likely several concatenated items.
  return { type: 'other', confidence: 0.35 };
}

/**
 * Merges every segment shorter than `minDuration` into a neighbouring segment,
 * preferring the shorter neighbour (previous on ties). Segments are {start,end}.
 */
export function mergeMicroSegments(segments, minDuration = DEFAULT_SEGMENT_OPTIONS.minSegmentDuration) {
  const result = (Array.isArray(segments) ? segments : [])
    .filter(item => finite(item?.start) && finite(item?.end) && item.end > item.start)
    .map(item => ({ start: item.start, end: item.end }))
    .sort((a, b) => a.start - b.start);
  let index = 0;
  while (index < result.length) {
    const item = result[index];
    if (item.end - item.start >= minDuration) { index += 1; continue; }
    if (result.length === 1) break;
    const previous = index > 0 ? result[index - 1] : null;
    const next = index < result.length - 1 ? result[index + 1] : null;
    const mergeIntoPrevious = next == null || (previous != null && previous.end - previous.start <= next.end - next.start);
    if (mergeIntoPrevious) {
      previous.end = item.end;
      result.splice(index, 1);
      index -= 1;
    } else {
      next.start = item.start;
      result.splice(index, 1);
    }
  }
  return result;
}

/**
 * Builds candidate segments from the three ffmpeg signals.
 *
 * Returns { boundaries, segments } where each boundary is { time, start, end,
 * duration, hardCut } and each segment is { start, end, duration, type,
 * confidence }.
 */
export function segmentFile({ sceneTimes = [], blackIntervals = [], silenceIntervals = [], duration, options = {} } = {}) {
  if (!finite(duration) || duration <= 0) return { boundaries: [], segments: [] };
  const opts = { ...DEFAULT_SEGMENT_OPTIONS, ...options };
  const scene = normalizeTimes(sceneTimes, duration);
  const gaps = mergeGaps([...blackIntervals, ...silenceIntervals], opts);

  const boundaries = gaps.map(gap => {
    const time = (gap.start + gap.end) / 2;
    const hardCut = scene.some(t => Math.abs(t - time) <= opts.sceneGapTolerance);
    return { time, start: gap.start, end: gap.end, duration: gap.duration, hardCut };
  });

  const points = [0, ...boundaries.map(boundary => boundary.time), duration];
  const raw = [];
  for (let i = 0; i < points.length - 1; i++) raw.push({ start: points[i], end: points[i + 1] });
  const merged = mergeMicroSegments(raw, opts.minSegmentDuration);

  return {
    boundaries,
    segments: merged.map(({ start, end }) => {
      const segmentDuration = end - start;
      const { type, confidence } = classifySegment(segmentDuration, opts);
      return { start, end, duration: segmentDuration, type, confidence };
    }),
  };
}
