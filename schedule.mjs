export const BUMPER_SECONDS = 8;
export const MAX_SCHEDULE_COUNT = 1024;
export const MAX_PROGRAMME_HOURS = 7 * 24;

function validateEpisodes(episodes) {
  if (episodes.length === 0) throw new Error('Empty library');
  let cycleSeconds = 0;
  for (let index = 0; index < episodes.length; index++) {
    const episode = episodes.at(index);
    if (!episode || !Number.isFinite(episode.duration) || episode.duration <= 0) {
      throw new TypeError('Episode durations must be finite positive numbers');
    }
    cycleSeconds += episode.duration + BUMPER_SECONDS;
    if (!Number.isFinite(cycleSeconds)) throw new RangeError('Episode cycle is too large');
  }
  return cycleSeconds;
}

function scheduleItem(episode, start) {
  const item = {
    id: episode.id,
    number: episode.number,
    title: episode.title,
    duration: episode.duration,
    start,
    end: start + episode.duration * 1000,
  };
  for (const key of ['showId', 'showTitle', 'season', 'episode']) {
    if (episode[key] !== undefined) item[key] = episode[key];
  }
  return item;
}

export function scheduleAt(episodes, epoch, now = Date.now(), count = 8) {
  if (!Array.isArray(episodes)) throw new Error('Empty library');
  return scheduleIndexedAt(episodes, epoch, now, count);
}

/** Schedule a cycle exposed as a length and indexed episode lookup. */
export function scheduleIndexedAt(episodes, epoch, now = Date.now(), count = 8) {
  const cycleSeconds = validateEpisodes(episodes);
  if (!Number.isFinite(epoch)) throw new TypeError('epoch must be finite');
  if (!Number.isFinite(now)) throw new TypeError('now must be finite');
  if (!Number.isFinite(now - epoch)) throw new RangeError('elapsed time must be finite');
  if (!Number.isFinite(count)) throw new TypeError('count must be finite');

  const itemCount = Math.min(MAX_SCHEDULE_COUNT, Math.max(1, Math.trunc(count)));
  const cycleMs = cycleSeconds * 1000;
  if (!Number.isFinite(cycleMs)) throw new RangeError('Episode cycle is too large');
  const elapsedMs = now - epoch;
  const cycleIndex = Math.floor(elapsedMs / cycleMs);
  if (!Number.isFinite(cycleIndex)) throw new RangeError('Cycle index is too large');
  let offset = ((elapsedMs / 1000 % cycleSeconds) + cycleSeconds) % cycleSeconds;
  let index = 0;
  let itemOffsetSeconds = 0;
  // Bounded by the input episode list; avoids a while-loop on malformed values.
  for (; index < episodes.length; index++) {
    const segment = episodes.at(index).duration + BUMPER_SECONDS;
    if (offset < segment) break;
    offset -= segment;
    itemOffsetSeconds += segment;
  }
  if (index === episodes.length) {
    // Rounding can place a cycle-aligned offset at its end.
    index = 0;
    offset = 0;
    itemOffsetSeconds = 0;
  }
  const cycleStart = epoch + cycleIndex * cycleMs;
  if (!Number.isFinite(cycleStart)) throw new RangeError('Scheduled time is outside the finite range');
  let start = cycleStart + itemOffsetSeconds * 1000;
  const items = [];
  for (let i = 0; i < itemCount; i++) {
    const episode = episodes.at((index + i) % episodes.length);
    items.push(scheduleItem(episode, start));
    start += (episode.duration + BUMPER_SECONDS) * 1000;
  }
  const current = items[0];
  return {
    now,
    offset,
    phase: offset < current.duration ? 'episode' : 'bumper',
    current,
    upcoming: items.slice(1),
    cycleHours: cycleSeconds / 3600,
  };
}
