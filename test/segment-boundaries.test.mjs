import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySegment,
  mergeGaps,
  mergeMicroSegments,
  normalizeIntervals,
  normalizeTimes,
  segmentFile,
} from '../lib/segment-boundaries.mjs';

test('normalizeIntervals clamps to duration, drops empty intervals and sorts', () => {
  assert.deepEqual(normalizeIntervals([
    { start: -1, end: 5 },
    { start: 8, end: 6 },
    { start: 3, end: Infinity },
    { start: 12, end: 200 },
  ], 100), [
    { start: 0, end: 5 },
    { start: 3, end: 100 },
    { start: 12, end: 100 },
  ]);
});

test('mergeGaps merges overlapping and near-adjacent gaps and honours minDuration', () => {
  const gaps = mergeGaps([
    { start: 0, end: 2 },
    { start: 2.5, end: 3 },        // 0.5s from previous end -> merged
    { start: 10, end: 10.2 },      // shorter than minDuration -> dropped
    { start: 20, end: 22 },        // far from previous -> separate
  ], { tolerance: 1.0, minDuration: 0.35 });
  assert.deepEqual(gaps, [
    { start: 0, end: 3, duration: 3 },
    { start: 20, end: 22, duration: 2 },
  ]);
});

test('mergeMicroSegments merges short segments into the shorter neighbour', () => {
  assert.deepEqual(mergeMicroSegments([
    { start: 0, end: 100 },
    { start: 100, end: 101 },
    { start: 101, end: 200 },
  ], 2.5), [
    { start: 0, end: 100 },
    { start: 100, end: 200 },
  ]);
});

test('mergeMicroSegments collapses a run of micro-segments and keeps a lone one', () => {
  assert.deepEqual(mergeMicroSegments([{ start: 0, end: 1 }], 2.5), [{ start: 0, end: 1 }]);
  assert.deepEqual(mergeMicroSegments([
    { start: 0, end: 1 },
    { start: 1, end: 1.5 },
    { start: 1.5, end: 10 },
  ], 2.5), [{ start: 0, end: 10 }]);
});

test('classifySegment maps durations onto heuristic types', () => {
  assert.equal(classifySegment(1).type, 'other');
  assert.equal(classifySegment(5).type, 'ident');
  assert.equal(classifySegment(14.9).type, 'ident');
  assert.equal(classifySegment(15).type, 'ad-block');
  assert.equal(classifySegment(60).type, 'ad-block');
  assert.equal(classifySegment(120).type, 'music-video');
  assert.equal(classifySegment(330).type, 'music-video');
  assert.equal(classifySegment(400).type, 'other');
});

test('classifySegment confidence stays within [0, 1] and peaks in the middle', () => {
  for (const duration of [3, 8, 15, 20, 45, 60, 90, 210, 330, 500]) {
    const { confidence } = classifySegment(duration);
    assert.ok(confidence >= 0 && confidence <= 1, `confidence for ${duration}s is ${confidence}`);
  }
  assert.ok(classifySegment(210).confidence > classifySegment(61).confidence);
  assert.ok(classifySegment(8).confidence > classifySegment(3).confidence);
});

test('normalizeTimes deduplicates, clamps and sorts', () => {
  assert.deepEqual(normalizeTimes([3, -5, 1, 1, 1000, 8], 10), [0, 1, 3, 8, 10]);
});

test('segmentFile places boundaries at gap midpoints and flags hard cuts', () => {
  const { boundaries, segments } = segmentFile({
    duration: 600,
    blackIntervals: [{ start: 98, end: 102 }],
    silenceIntervals: [{ start: 98.5, end: 101.5 }],
    sceneTimes: [100],
  });
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].time, 100);
  assert.equal(boundaries[0].hardCut, true);
  assert.deepEqual(segments.map(s => [s.start, s.end]), [[0, 100], [100, 600]]);
});

test('segmentFile merges two near-adjacent silences into a single boundary', () => {
  const { segments } = segmentFile({
    duration: 300,
    silenceIntervals: [
      { start: 90, end: 91 },
      { start: 91.5, end: 92 },   // 0.5s later -> merges with first into one gap
    ],
  });
  assert.deepEqual(segments.map(s => [s.start, s.end]), [[0, 91], [91, 300]]);
});

test('segmentFile merges micro-segments produced by closely spaced gaps', () => {
  const { segments } = segmentFile({
    duration: 100,
    silenceIntervals: [
      { start: 10, end: 10.5 },
      { start: 12, end: 12.5 },   // 1.5s apart -> stays a separate boundary
    ],
  });
  // Boundaries at 10.25 and 12.25 would leave a 2s micro-segment, merged into
  // the shorter neighbour (the opening segment).
  assert.deepEqual(segments.map(s => [s.start, s.end]), [[0, 12.25], [12.25, 100]]);
});

test('segmentFile returns one whole-file segment when there are no gaps', () => {
  const { boundaries, segments } = segmentFile({ duration: 500, sceneTimes: [10, 20, 30] });
  assert.deepEqual(boundaries, []);
  assert.deepEqual(segments, [{ start: 0, end: 500, duration: 500, type: 'other', confidence: 0.35 }]);
});

test('segmentFile rejects a non-positive duration', () => {
  assert.deepEqual(segmentFile({ duration: 0 }), { boundaries: [], segments: [] });
  assert.deepEqual(segmentFile({ duration: NaN }), { boundaries: [], segments: [] });
});
