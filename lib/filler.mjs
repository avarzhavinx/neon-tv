import { FILM_BY_ID } from './films.mjs';
import { displayAiringTitle } from '../public/titles.js';

const SECOND = 1000;
const RETRO_COOLDOWN_MS = 6 * 60 * 60 * SECOND;
const RETRO_MIN_INTERVAL_MS = 45 * 60 * SECOND;
export const DEFAULT_FILLER_CONFIG = Object.freeze({
  enabled: true,
  minGapSeconds: 3,
  shortGapSeconds: 8,
  identSeconds: 7,
  nextSeconds: 6,
  promoSeconds: 12,
  stationSeconds: 10,
  promoFromGapSeconds: 45,
  nightStartHour: 23,
  nightEndHour: 6,
  nightMusicMinSeconds: 180,
  nightMusicMaxSeconds: 300,
});

const finiteRange = (value, fallback, min, max) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, value)) : fallback;

export function normalizeFillerConfig(input = {}) {
  const config = input && typeof input === 'object' ? input : {};
  return Object.freeze({
    enabled: config.enabled !== false,
    minGapSeconds: finiteRange(config.minGapSeconds, DEFAULT_FILLER_CONFIG.minGapSeconds, 0, 60),
    shortGapSeconds: finiteRange(config.shortGapSeconds, DEFAULT_FILLER_CONFIG.shortGapSeconds, 0, 60),
    identSeconds: finiteRange(config.identSeconds, DEFAULT_FILLER_CONFIG.identSeconds, 1, 7),
    nextSeconds: finiteRange(config.nextSeconds, DEFAULT_FILLER_CONFIG.nextSeconds, 1, 6),
    promoSeconds: finiteRange(config.promoSeconds, DEFAULT_FILLER_CONFIG.promoSeconds, 1, 12),
    stationSeconds: finiteRange(config.stationSeconds, DEFAULT_FILLER_CONFIG.stationSeconds, 1, 10),
    promoFromGapSeconds: finiteRange(config.promoFromGapSeconds, DEFAULT_FILLER_CONFIG.promoFromGapSeconds, 0, 3600),
    nightStartHour: finiteRange(config.nightStartHour, DEFAULT_FILLER_CONFIG.nightStartHour, 0, 23),
    nightEndHour: finiteRange(config.nightEndHour, DEFAULT_FILLER_CONFIG.nightEndHour, 0, 23),
    nightMusicMinSeconds: finiteRange(config.nightMusicMinSeconds, DEFAULT_FILLER_CONFIG.nightMusicMinSeconds, 1, 86_400),
    nightMusicMaxSeconds: finiteRange(config.nightMusicMaxSeconds, DEFAULT_FILLER_CONFIG.nightMusicMaxSeconds, 1, 300),
  });
}

function hashSeed(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0 || 1;
}

function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function localParts(time, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(time).map(part => [part.type, part.value]));
  return { month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) };
}

function inHolidayWindow({ month, day }) {
  return month === 12 && day >= 15 || month === 1 && day <= 7;
}

function nightAt(time, timeZone, config) {
  const { hour } = localParts(time, timeZone);
  const { nightStartHour: start, nightEndHour: end } = config;
  return start === end ? false : start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

function cleanTarget(programme) {
  const film = programme.kind === 'film' ? FILM_BY_ID[programme.filmId ?? programme.showId] : null;
  return {
    id: programme.id,
    title: film?.title ?? displayAiringTitle(programme),
    ...(programme.kind === 'film' && programme.showTitle ? { showTitle: programme.showTitle } : {}),
    showId: programme.showId,
    kind: programme.kind,
    startsAt: programme.start,
  };
}

function publicClip(entry) {
  const { path: _path, file: _file, ...descriptor } = entry;
  return descriptor;
}

function validClip(entry) {
  return entry && typeof entry.id === 'string' &&
    Number.isFinite(entry.duration) && entry.duration > 0;
}

function gapKey(previous, next, start, end) {
  return `${previous.id ?? previous.start}:${next.id ?? next.start}:${start}:${end}`;
}

function fitSegment(segments, { cursor, limit, duration, media, sourceOffset }) {
  if (cursor >= limit) return cursor;
  const end = Math.min(limit, cursor + Math.max(1, duration));
  segments.push({
    start: cursor,
    end,
    media,
    ...(sourceOffset === undefined ? {} : { sourceOffset }),
    ...(end - cursor < duration ? { trimmed: true } : {}),
  });
  return end;
}

function shuffled(items, random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Creates fixed-start interstitial timelines between already scheduled programmes. */
export class FillerScheduler {
  constructor({ clipIndex = [], config = {}, retroBookings = [], saveRetroBookings } = {}) {
    if (!Array.isArray(clipIndex)) throw new TypeError('clipIndex must be a synchronous array');
    const available = clipIndex.filter(validClip);
    this.clipIndex = available.filter(entry => ['ad', 'music', 'ident'].includes(entry.type));
    this.retroClips = available.filter(entry => entry.type === 'retro' && ['ident', 'ad', 'promo'].includes(entry.kind));
    this.config = normalizeFillerConfig(config);
    const known = new Map(this.retroClips.map(clip => [clip.id, clip]));
    this.retroByGap = new Map();
    for (const row of retroBookings) {
      if (typeof row?.key !== 'string' || !Number.isFinite(row.start) || !Number.isFinite(row.end) || row.end <= row.start) continue;
      const clip = known.get(row.id);
      if (clip) this.retroByGap.set(row.key, {start: row.start, end: row.end, clip});
    }
    this.saveRetroBookings = saveRetroBookings;
  }

  schedule({ programmes = [], from, to, now = Date.now(), timeZone = 'Europe/Rome', fillGaps = false } = {}) {
    if (!this.config.enabled || !Array.isArray(programmes) || programmes.length < 2) return [];
    const valid = programmes.filter(item => Number.isFinite(item?.start) && Number.isFinite(item?.end) && item.end > item.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    if (valid.length < 2) return [];
    const lower = Number.isFinite(from) ? from : Math.min(...valid.map(item => item.start));
    const upper = Number.isFinite(to) ? to : Math.max(...valid.map(item => item.start));
    if (!Number.isFinite(now) || !Number.isFinite(lower) || !Number.isFinite(upper) || upper <= lower) return [];
    const oldBookings = this.retroByGap.size;
    for (const [key, booking] of this.retroByGap) {
      if (now - booking.end >= RETRO_COOLDOWN_MS) this.retroByGap.delete(key);
    }
    let changed = this.retroByGap.size !== oldBookings;
    const result = [];
    let gapStart = -Infinity;
    for (let index = 0; index < valid.length - 1; index++) {
      const previous = valid[index];
      const next = valid[index + 1];
      gapStart = Math.max(gapStart, previous.end);
      const gapEnd = next.start;
      if (gapEnd <= gapStart || gapEnd - gapStart < this.config.minGapSeconds * SECOND || gapEnd <= lower || gapStart >= upper) continue;
      // Range arguments select which gaps to return, but each selected gap keeps
      // its absolute boundaries so repeated lookups produce identical clocks.
      const oldSize = this.retroByGap.size;
      result.push(...this.#gap(previous, next, gapStart, gapEnd, timeZone, fillGaps));
      changed ||= this.retroByGap.size !== oldSize;
    }
    if (changed && this.saveRetroBookings) this.saveRetroBookings([...this.retroByGap]
      .filter(([, item]) => item.clip).map(([key, item]) => ({key, start: item.start, end: item.end, id: item.clip.id})));
    return result;
  }

  #gap(previous, next, start, end, timeZone, fillGaps) {
    const { config, clipIndex } = this;
    const duration = end - start;
    const key = gapKey(previous, next, start, end);
    const random = randomFrom(hashSeed(key));
    const night = nightAt(start, timeZone, config);
    const local = localParts(start, timeZone);
    const variant = previous.special || next.special ? 'special' :
      inHolidayWindow(local) ? 'newyear' : night ? 'night' : local.hour >= 18 ? 'evening' : 'day';
    const segments = [];
    if (duration <= config.shortGapSeconds * SECOND) {
      fitSegment(segments, { cursor: start, limit: end, duration: Math.min(duration, config.identSeconds * SECOND), media: { type: 'ident', variant } });
      if(fillGaps&&segments[0].end<end)segments[0]={...segments[0],end,loopSeconds:7};
      return segments;
    }

    const finalIdentMs = Math.min(config.identSeconds * SECOND, Math.max(1, duration / 3));
    const bodyLimit = end - finalIdentMs;
    let cursor = start;
    cursor = fitSegment(segments, {
      cursor, limit: bodyLimit, duration: config.identSeconds * SECOND,
      media: { type: 'ident', variant },
    });
    cursor = fitSegment(segments, {
      cursor, limit: bodyLimit, duration: config.nextSeconds * SECOND,
      media: { type: 'next', target: cleanTarget(next) },
    });
    if (nightAt(end, timeZone, config) && !nightAt(previous.start, timeZone, config)) cursor = fitSegment(segments, {
      cursor, limit: bodyLimit, duration: config.stationSeconds * SECOND,
      media: { type: 'station', startsAt: night ? start : end },
    });
    if (duration >= config.promoFromGapSeconds * SECOND) {
      cursor = fitSegment(segments, {
        cursor, limit: bodyLimit, duration: config.promoSeconds * SECOND,
        media: { type: 'promo', target: cleanTarget(next) },
      });
    }

    if (this.retroClips.length && cursor < bodyLimit) {
      let booking = this.retroByGap.get(key);
      if (!booking) {
        const recent = [...this.retroByGap.values()].filter(item => item.clip && Math.abs(item.start - cursor) < RETRO_COOLDOWN_MS);
        const recentIds = new Set(recent.map(item => item.clip.id));
        const tooSoon = recent.some(item => Math.abs(item.start - cursor) < RETRO_MIN_INTERVAL_MS);
        const clip = tooSoon ? undefined : shuffled(this.retroClips, randomFrom(hashSeed(`retro:${key}`)))
          .find(entry => !recentIds.has(entry.id) && entry.duration <= Math.min(300, (bodyLimit - cursor) / SECOND));
        booking = {start: cursor, end, clip};
        this.retroByGap.set(key, booking);
      }
      if (booking.clip) cursor = fitSegment(segments, {
        cursor, limit: bodyLimit, duration: booking.clip.duration * SECOND, media: publicClip(booking.clip),
      });
    }
    const isLongMusic = entry => night && entry.type === 'music' &&
      (entry.randomOffset === true || entry.kind === 'music-video') && entry.duration >= config.nightMusicMinSeconds;
    const middle = shuffled(clipIndex, random).sort((a, b) => Number(isLongMusic(b)) - Number(isLongMusic(a)));
    let skippedMusicVideo;
    for (const entry of middle) {
      const remaining = bodyLimit - cursor;
      if (remaining < SECOND) break;
      const {type} = entry;
      const musicVideo = entry.kind === 'music-video';
      // A music video is never cut short: only whole videos that fit in the
      // remaining break are eligible. Smaller idents, ads and promos fill the rest.
      if (musicVideo && entry.duration * SECOND > remaining) {
        if (!skippedMusicVideo || entry.duration < skippedMusicVideo.duration) skippedMusicVideo = entry;
        continue;
      }
      const maxSeconds = musicVideo ? Number.POSITIVE_INFINITY :
        type === 'music' && entry.randomOffset ? (night ? config.nightMusicMaxSeconds : 60) : 300;
      if (type === 'ad' && entry.duration > Math.min(maxSeconds, remaining / SECOND)) continue;
      const playable = Math.min(entry.duration * SECOND, maxSeconds * SECOND, remaining);
      let sourceOffset;
      if (!musicVideo && type === 'music' && entry.randomOffset === true) {
        const maxOffset = Math.max(0, Math.floor(entry.duration - playable / SECOND));
        sourceOffset = Math.floor(random() * (maxOffset + 1));
      }
      cursor = fitSegment(segments, {
        cursor, limit: bodyLimit, duration: playable,
        media: publicClip(entry), sourceOffset,
      });
    }
    // Absolute last resort: the index holds nothing but music videos and none
    // of them fits. Trim the shortest one and flag it for /api/on-air.
    const hasOtherClips = clipIndex.some(entry => entry.kind !== 'music-video') || this.retroClips.length > 0;
    if (!hasOtherClips && skippedMusicVideo && cursor < bodyLimit) {
      cursor = fitSegment(segments, {
        cursor, limit: bodyLimit, duration: bodyLimit - cursor,
        media: publicClip(skippedMusicVideo),
      });
      Object.assign(segments.at(-1), { trimmed: true, lastResort: true });
    }
    if(fillGaps&&cursor<bodyLimit)segments.push({start:cursor,end:bodyLimit,loopSeconds:7,media:{type:'ident',variant}});
    fitSegment(segments, {
      cursor: Math.max(cursor, bodyLimit), limit: end, duration: end - Math.max(cursor, bodyLimit),
      media: { type: 'ident', variant },
    });
    return segments;
  }
}

export function currentFiller(segments, time) {
  if (!Array.isArray(segments) || !Number.isFinite(time)) return null;
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const item = segments[mid];
    if (time < item.start) high = mid - 1;
    else if (time >= item.end) low = mid + 1;
    else return item;
  }
  return null;
}
