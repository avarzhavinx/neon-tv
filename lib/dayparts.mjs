import { createHash } from 'node:crypto';
import { BUMPER_SECONDS, MAX_SCHEDULE_COUNT } from '../schedule.mjs';
import { distinctFilmEpisodes, filmSlots, isFilmEpisode } from './film-slots.mjs';

const MINUTE = 60_000;
const HOLD_FOR_FILM = Symbol('hold for film');
const GRID_MINUTES = 5;
const GRID = GRID_MINUTES * MINUTE;
const BLOCK_TOLERANCE = 10 * MINUTE;
const BLOCK_OVERRUN = 15 * MINUTE;
const BLOCK_LOOKAHEAD = 60 * MINUTE;
const WEEK = 7 * 24 * 60 * MINUTE;
const FILM_HORIZON = 52 * WEEK;
export const DAYPART_SCHEDULE_VERSION = 3;
const MAX_GENERATED_ITEMS = 200_000;
const GARDEN_WALL = 'over-garden-wall';
const CHECKPOINT_HISTORY = 48;
const CHECKPOINT_FUTURE = 48;
const SNAPSHOT_EVERY = 8;

/** Hard editorial limits that hold for every candidate, including fallback filler. */
export const HARD_SHOW_WINDOWS = Object.freeze({
  'gossip-girl': Object.freeze({ fromHour: 21 }),
  // fromHour > toHour wraps past midnight: allowed from `fromHour` to 24:00 and from 00:00 to `toHour`.
  'twin-peaks': Object.freeze({ fromHour: 23, toHour: 6 }),
  euphoria: Object.freeze({ fromHour: 22, toHour: 6 }),
  skins: Object.freeze({ fromHour: 21, toHour: 6 }),
  'paranoia-agent': Object.freeze({ fromHour: 23, toHour: 6 }),
  lain: Object.freeze({ fromHour: 23, toHour: 6 }),
});

export function showAllowedAt(showId, hour) {
  const window = HARD_SHOW_WINDOWS[showId];
  if (!window) return true;
  const { fromHour, toHour } = window;
  if (fromHour !== undefined && toHour !== undefined && fromHour > toHour) return hour >= fromHour || hour < toHour;
  return (fromHour === undefined || hour >= fromHour) && (toHour === undefined || hour < toHour);
}

const block = (id, title, startHour, endHour, shows) => Object.freeze({
  id, title, startHour, endHour, shows: Object.freeze(shows),
});

// The ten-show grid shipped before checkpoints stored their editorial profile.
// Its exact block definitions are part of those checkpoints' fingerprints.
export const TEN_SHOW_DAYPARTS = Object.freeze({
  weekday: Object.freeze([
    block('weekday-late-night', 'Город после полуночи', 0, 2, ['sex-and-city', 'daria']),
    block('weekday-overnight', 'Тихая частота', 2, 6, ['over-garden-wall', 'hey-arnold', 'sailor-moon']),
    block('weekday-morning', 'Мультбудильник', 6, 10, ['sailor-moon', 'hey-arnold', 'totally-spies']),
    block('weekday-late-morning', 'Дневная волна', 10, 14, ['happy-together', 'daria', 'totally-spies']),
    block('weekday-afternoon', 'После уроков', 14, 18, ['totally-spies', 'hey-arnold', 'sailor-moon', 'daria']),
    block('weekday-evening', 'Домой к Букиным', 18, 21, ['happy-together', 'happy-together', 'daria', 'totally-spies']),
    block('weekday-prime', 'Неоновые истории', 21, 24, ['nana', 'paradise-kiss', 'gossip-girl']),
  ]),
  weekend: Object.freeze([
    block('weekend-late-night', 'Город после полуночи', 0, 2, ['sex-and-city', 'daria']),
    block('weekend-overnight', 'Тихая частота', 2, 7, ['over-garden-wall', 'hey-arnold', 'sailor-moon']),
    block('weekend-morning', 'Клуб выходного дня', 7, 11, ['hey-arnold', 'sailor-moon', 'totally-spies']),
    block('weekend-day', 'Фестиваль мультов', 11, 16, ['totally-spies', 'totally-spies', 'sailor-moon', 'hey-arnold', 'daria']),
    block('weekend-afternoon', 'Истории выходного', 16, 18, ['happy-together', 'daria', 'hey-arnold']),
    block('weekend-evening', 'Вечер у Букиных', 18, 21, ['happy-together', 'happy-together', 'totally-spies']),
    block('weekend-prime', 'Неоновая ночь', 21, 24, ['nana', 'paradise-kiss', 'gossip-girl']),
  ]),
});

const weekdayBlocks = Object.freeze([
  block('weekday-late-night', 'Город после полуночи', 0, 2, ['sex-and-city', 'twin-peaks', 'euphoria', 'paranoia-agent', 'daria']),
  block('weekday-overnight', 'Тихая частота', 2, 6, ['over-garden-wall', 'lain', 'utena', 'sailor-moon', 'hey-arnold']),
  block('weekday-morning', 'Мультбудильник', 6, 10, ['pokemon', 'sailor-moon', 'cardcaptor-sakura', 'hey-arnold', 'totally-spies']),
  block('weekday-late-morning', 'Дневная волна', 10, 14, ['happy-together', 'daria', 'ugly-betty', 'totally-spies']),
  block('weekday-afternoon', 'После уроков', 14, 18, ['pokemon', 'totally-spies', 'sailor-moon', 'cardcaptor-sakura', 'hey-arnold', 'daria']),
  block('weekday-evening', 'Домой к Букиным', 18, 21, ['happy-together', 'happy-together', 'daria', 'totally-spies']),
  block('weekday-prime', 'Неоновые истории', 21, 23, ['skins', 'gossip-girl', 'nana', 'paradise-kiss', 'ugly-betty', 'euphoria']),
  block('weekday-night-guest', 'Ночной гость', 23, 24, ['twin-peaks', 'euphoria', 'skins']),
]);

const weekendBlocks = Object.freeze([
  block('weekend-late-night', 'Город после полуночи', 0, 2, ['sex-and-city', 'twin-peaks', 'euphoria', 'paranoia-agent', 'daria']),
  block('weekend-overnight', 'Тихая частота', 2, 7, ['over-garden-wall', 'lain', 'utena', 'sailor-moon', 'hey-arnold']),
  block('weekend-morning', 'Клуб выходного дня', 7, 11, ['pokemon', 'pokemon', 'sailor-moon', 'cardcaptor-sakura', 'hey-arnold']),
  block('weekend-day', 'Фестиваль мультов', 11, 16, ['pokemon', 'totally-spies', 'sailor-moon', 'utena', 'hey-arnold', 'daria']),
  block('weekend-afternoon', 'Истории выходного', 16, 18, ['happy-together', 'daria', 'hey-arnold']),
  block('weekend-evening', 'Вечер у Букиных', 18, 21, ['happy-together', 'happy-together', 'totally-spies']),
  block('weekend-prime', 'Неоновая ночь', 21, 23, ['skins', 'gossip-girl', 'nana', 'paradise-kiss', 'ugly-betty', 'euphoria']),
  block('weekend-night-guest', 'Ночной гость', 23, 24, ['twin-peaks', 'twin-peaks', 'euphoria']),
]);

/** The channel's editorial plan. Hours are local wall-clock windows, not fixed episode starts. */
export const DEFAULT_DAYPARTS = Object.freeze({
  weekday: weekdayBlocks,
  weekend: weekendBlocks,
});

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function episodeOrder(a, b) {
  const seasonA = Number(a.season);
  const seasonB = Number(b.season);
  const hasSeasonA = Number.isFinite(seasonA);
  const hasSeasonB = Number.isFinite(seasonB);
  if (hasSeasonA && hasSeasonB && seasonA !== seasonB) return seasonA - seasonB;
  if (hasSeasonA !== hasSeasonB) return hasSeasonA ? -1 : 1;
  const numberA = Number(a.episode ?? a.number);
  const numberB = Number(b.episode ?? b.number);
  const hasNumberA = Number.isFinite(numberA);
  const hasNumberB = Number.isFinite(numberB);
  if (hasNumberA && hasNumberB && numberA !== numberB) return numberA - numberB;
  if (hasNumberA !== hasNumberB) return hasNumberA ? -1 : 1;
  return String(a.id ?? '').localeCompare(String(b.id ?? ''), 'en', { numeric: true }) ||
    String(a.title ?? '').localeCompare(String(b.title ?? ''), 'en');
}

function validateProfile(profile) {
  for (const key of ['weekday', 'weekend']) {
    if (!Array.isArray(profile?.[key]) || profile[key].length === 0) {
      throw new TypeError(`profile.${key} must be a non-empty array`);
    }
    const sorted = profile[key].slice().sort((a, b) => a.startHour - b.startHour);
    let previousEnd = 0;
    for (const part of sorted) {
      if (!part || typeof part.id !== 'string' || typeof part.title !== 'string' ||
          !Number.isInteger(part.startHour) || part.startHour < 0 || part.startHour > 23 ||
          !Number.isInteger(part.endHour) || part.endHour < 1 || part.endHour > 24 ||
          part.startHour >= part.endHour || !Array.isArray(part.shows) || part.shows.length === 0 ||
          part.shows.some(id => typeof id !== 'string')) {
        throw new TypeError('Each daypart requires an id, title, valid hour range and show IDs');
      }
      if (part.startHour !== previousEnd) throw new TypeError(`profile.${key} must cover 00:00–24:00 without gaps or overlap`);
      previousEnd = part.endHour;
    }
    if (previousEnd !== 24) throw new TypeError(`profile.${key} must cover 00:00–24:00`);
  }
}

/** Return the editorial windows in a compact, human-readable form. */
export function describeProfile(profile = DEFAULT_DAYPARTS) {
  validateProfile(profile);
  return [
    ...profile.weekday.map(part => ({ ...part, days: 'weekday' })),
    ...profile.weekend.map(part => ({ ...part, days: 'weekend' })),
  ].map(({ days, id, title, startHour, endHour, shows }) => ({ days, id, title, startHour, endHour, shows: [...shows] }));
}

function makeScheduleItem(episode, start, part, episodeTitle = episode.title) {
  if (isFilmEpisode(episode)) return {
    kind: 'film', filmId: episode.filmId ?? episode.showId,
    id: episode.id, title: episode.title, duration: episode.duration, start,
    end: start + episode.duration * 1000, showId: episode.showId,
    showTitle: episode.showTitle ?? episode.title,
    blockTitle: episode.blockTitle, blockId: episode.blockId, filmAnchor: episode.filmAnchor,
    ...(episode.special ? { special: episode.special } : {}),
  };
  return {
    id: episode.id,
    number: episode.number,
    title: episodeTitle,
    duration: episode.duration,
    start,
    end: start + episode.duration * 1000,
    showId: episode.showId,
    showTitle: episode.showTitle,
    season: episode.season,
    episode: episode.episode ?? episode.number,
    blockTitle: part.title,
    blockId: part.id,
    ...(episode.holiday ? { holiday: episode.holiday } : {}),
    ...(episode.special ? { special: episode.special } : {}),
  };
}

function timeFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
}

function localParts(formatter, time) {
  const values = Object.fromEntries(formatter.formatToParts(Math.floor(time)).map(part => [part.type, part.value]));
  return {
    dayType: ['Sat', 'Sun'].includes(values.weekday) ? 'weekend' : 'weekday',
    date: `${values.year}-${values.month}-${values.day}`,
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

function alignSlot(time, local) {
  const secondsIntoSlot = (local.minute % GRID_MINUTES) * 60 + local.second;
  const slot = Math.floor(time / 1000) * 1000 - secondsIntoSlot * 1000;
  return slot === time ? slot : slot + GRID;
}

export function nextDaypartSlot(time, timeZone) {
  return alignSlot(time, localParts(timeFormatter(timeZone), time));
}

function partFor(profile, local) {
  return profile[local.dayType].find(part => local.hour >= part.startHour && local.hour < part.endHour);
}

function fingerprint({ epoch, timeZone, profile, bumperSeconds, startEpisodes, episodesByShow, standbyShows, films, specialDays, rewindAt }) {
  const value = {
    epoch, timeZone, profile, bumperSeconds, startEpisodes, standbyShows,
    episodes: [...episodesByShow.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([showId, list]) =>
      list.map(({ id, number, title, duration, showTitle, season, episode }) =>
        ({ id, number, title, duration, showId, showTitle, season, episode }))),
  };
  // Preserve byte-for-byte checkpoint fingerprints for the legacy zero-film library.
  if (films?.length) value.films = films.map(({ id, filmId, showId, title, showTitle, duration }) =>
    ({ id, filmId, showId, title, showTitle, duration }));
  if (specialDays?.active) value.specialDays = specialDays.fingerprint;
  if (rewindAt && Object.keys(rewindAt).length) value.rewindAt = rewindAt;
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function groupEpisodes(episodes, epoch) {
  const groups = new Map();
  for (const episode of episodes) {
    if (!episode || typeof episode.showId !== 'string' || !Number.isFinite(episode.duration) || episode.duration <= 0) {
      throw new TypeError('Episodes require a showId and finite positive duration');
    }
    if (!Number.isFinite(epoch + episode.duration * 1000)) {
      throw new RangeError('Episode duration is too large for the schedule timeline');
    }
    const group = groups.get(episode.showId) ?? [];
    group.push({ ...episode });
    groups.set(episode.showId, group);
  }
  for (const group of groups.values()) group.sort(episodeOrder);
  return groups;
}

export function eligibleDaypartEpisode(episode) {
  if (episode?.showId === 'gossip-girl') return [1, 2, 3].includes(Number(episode.season));
  if (episode?.showId === 'sailor-moon') return [1, 2, 3].includes(Number(episode.season));
  return true;
}

/** Recover pre-grid airings that predate the first item in the old checkpoint. */
export function legacyDaypartHistory({ episodes, epoch, timeZone, startEpisodes, checkpoint, now }) {
  const profile = DEFAULT_DAYPARTS;
  const formatter = timeFormatter(timeZone);
  const episodesByShow = groupEpisodes(episodes, epoch);
  for (const [id, entries] of episodesByShow) {
    const index = entries.findIndex(entry => entry.id === startEpisodes[id]);
    if (index > 0) episodesByShow.set(id, [...entries.slice(index), ...entries.slice(0, index)]);
  }
  const saved = Array.isArray(checkpoint?.items) ? checkpoint.items : [];
  const committed = saved.filter(item => item.start <= now);
  if (checkpoint && checkpoint.fingerprint !== fingerprint({
    epoch, timeZone, profile, bumperSeconds: BUMPER_SECONDS, startEpisodes, episodesByShow,
  })) return committed;

  const available = [...episodesByShow.keys()].sort();
  const showCursors = new Map();
  const blockCursors = new Map();
  const history = [];
  let gardenDate;
  let start = epoch;
  while (start <= now && history.length < MAX_GENERATED_ITEMS) {
    const local = localParts(formatter, start);
    const part = partFor(profile, local);
    let ids = part.shows.filter(id => episodesByShow.has(id));
    if (!ids.length) ids = available;
    if (gardenDate === local.date && ids.includes('over-garden-wall')) {
      const other = ids.filter(id => id !== 'over-garden-wall');
      const fallback = available.filter(id => id !== 'over-garden-wall');
      ids = other.length ? other : fallback.length ? fallback : ids;
    }
    const blockIndex = blockCursors.get(part.id) ?? 0;
    const id = ids[blockIndex % ids.length];
    const showIndex = showCursors.get(id) ?? 0;
    const entries = episodesByShow.get(id);
    const item = makeScheduleItem(entries[showIndex % entries.length], start, part);
    blockCursors.set(part.id, blockIndex + 1);
    showCursors.set(id, showIndex + 1);
    if (id === 'over-garden-wall') gardenDate = local.date;
    history.push(item);
    start = item.end + BUMPER_SECONDS * 1000;
  }
  // Prefer persisted airings if the catalogue used for replay has ever changed.
  if (!saved.length) return history;
  const prefix = history.filter(item => item.start < saved[0].start && item.end <= saved[0].start);
  const suffix = history.filter(item => item.start >= checkpoint.nextStart);
  return [...prefix, ...committed, ...suffix];
}

function validTimeline(items) {
  return items.every((item, index) => item && Number.isFinite(item.start) && Number.isFinite(item.end) &&
    item.end > item.start && (index === 0 || item.start >= items[index - 1].end));
}

/** Reconstruct the schedule that wrote a checkpoint before changing its future. */
export function restorePreviousGrid(options) {
  const { checkpoint } = options;
  const profile = checkpoint.profile ?? TEN_SHOW_DAYPARTS;
  let { episodes, standbyEpisodes } = options;
  if (!checkpoint.profile) {
    const oldShows = new Set([...profile.weekday, ...profile.weekend].flatMap(part => part.shows));
    const eligible = ep => oldShows.has(ep.showId) && (ep.showId !== 'sailor-moon' || Number(ep.season) === 1);
    episodes = episodes.filter(eligible);
    standbyEpisodes = standbyEpisodes.filter(eligible);
  } else {
    try { validateProfile(profile); } catch { return null; }
  }
  if (!episodes.length) return null;
  const previous = new DaypartScheduler({ ...options, profile, episodes, standbyEpisodes,
    // The full v3 format predates hard show windows and compact state.
    enforceShowWindows: Boolean(checkpoint.profile || checkpoint.state),
  });
  return previous.checkpointRestored ? previous : null;
}

export class DaypartScheduler {
  constructor({ episodes, epoch, timeZone = 'Europe/Rome', profile = DEFAULT_DAYPARTS,
    bumperSeconds = BUMPER_SECONDS, startEpisodes = {}, checkpoint = null, history = [], resumeAt = epoch,
    scheduleVersion = DAYPART_SCHEDULE_VERSION, standbyEpisodes = [], progressSeed = null, enforceShowWindows = true,
    films = [], specialDays = null, rewindAt = {} } = {}) {
    const availableFilms = distinctFilmEpisodes(films);
    if (!Array.isArray(episodes) || (episodes.length === 0 && availableFilms.length === 0)) throw new Error('Empty library');
    if (!Number.isFinite(epoch)) throw new TypeError('epoch must be finite');
    if (!Number.isFinite(bumperSeconds) || bumperSeconds < 0 || !Number.isFinite(bumperSeconds * 1000)) {
      throw new TypeError('bumperSeconds must be finite, non-negative and representable in milliseconds');
    }
    validateProfile(profile);
    this.epoch = epoch;
    this.profile = profile;
    this.timeZone = timeZone;
    this.formatter = timeFormatter(timeZone);
    this.formatter.format(epoch);
    this.bumperMs = bumperSeconds * 1000;
    this.scheduleVersion = scheduleVersion;
    this.enforceShowWindows = enforceShowWindows;
    if (scheduleVersion !== 2) {
      episodes = episodes.filter(eligibleDaypartEpisode);
      standbyEpisodes = standbyEpisodes.filter(eligibleDaypartEpisode);
      if (!episodes.length && !availableFilms.length) throw new Error('Empty library');
    }
    this.episodesByShow = groupEpisodes(episodes, epoch);
    this.availableShows = [...this.episodesByShow.keys()].sort();
    this.filmsById = new Map(availableFilms.map(film => [film.filmId ?? film.showId, film]));
    this.specialDays = specialDays?.active && scheduleVersion !== 2 ? specialDays : null;
    this.filmThrough = epoch + FILM_HORIZON;
    this.filmEvents = filmSlots({ films: availableFilms, from: epoch, through: this.filmThrough, timeZone, specialDays: this.specialDays });
    this.nextFilmIndex = 0;
    this.lastFilmAnchor = -Infinity;
    this.standbyShows = [...groupEpisodes(standbyEpisodes, epoch)].filter(([id]) => !this.episodesByShow.has(id))
      .sort(([a], [b]) => a.localeCompare(b)).map(([id, entries]) => {
        this.episodesByShow.set(id, entries);
        return id;
      });
    this.startEpisodes = startEpisodes;
    this.rewindAt = rewindAt;
    this.fingerprint = fingerprint({ epoch, timeZone, profile, bumperSeconds, startEpisodes,
      episodesByShow: this.episodesByShow, standbyShows: this.standbyShows.length ? this.standbyShows : undefined,
      films: availableFilms, specialDays: this.specialDays, rewindAt });
    this.cycleHours = episodes.reduce((sum, episode) => sum + episode.duration + bumperSeconds, 0) / 3600;
    this.progress = new Map();
    this.lastWrap = new Map();
    this.dailyCounts = new Map();
    this.holidayCount = 0;
    this.holidayAirings = new Map();
    this.items = [];
    this.snapshots = new Map();
    this.seed = new Map();
    this.generated = 0;
    this.resumeAt = resumeAt;
    this.nextStart = this.#align(resumeAt);
    this.#extendFilmHorizon(this.nextStart);
    if (!this.availableShows.length && this.filmEvents.length) this.nextStart = Math.max(this.nextStart, this.filmEvents[0].target);

    if (this.#restore(checkpoint)) return;
    if (!validTimeline(history)) throw new TypeError('Invalid daypart history');
    if (progressSeed && typeof progressSeed === 'object') {
      for (const [id, item] of Object.entries(progressSeed)) {
        if (this.episodesByShow.has(id) && item && typeof item.id === 'string') {
          this.progress.set(id, { ...item });
          this.seed.set(id, { ...item });
        }
      }
    }
    for (const item of history) this.#record({ ...item });
    if (history.length) this.nextStart = Math.max(this.nextStart, this.#slotAfter(history.at(-1).end));
  }

  #restore(snapshot) {
    if (snapshot?.schema !== this.scheduleVersion || snapshot.fingerprint !== this.fingerprint ||
        !Number.isFinite(snapshot.at) || !Number.isFinite(snapshot.resumeAt) ||
        !Array.isArray(snapshot.history) || !Array.isArray(snapshot.items) ||
        snapshot.items.length < 1 || snapshot.items.length > MAX_SCHEDULE_COUNT + 1) return false;
    const items = [...snapshot.history, ...snapshot.items];
    if (!validTimeline(items) || snapshot.history.some(item => item.start > snapshot.at) ||
        (snapshot.items[1] && snapshot.items[1].start <= snapshot.at)) return false;
    const state = snapshot.state;
    if (state !== undefined && !(state && typeof state === 'object' && state.progress && typeof state.progress === 'object' &&
        state.lastWrap && state.dailyCounts && state.lastBlockItems && state.blockCounts && typeof state.date === 'string')) return false;
    for (const item of items) {
      // A saved future airing that breaks a hard show limit must be regenerated.
      if (item.start > snapshot.at && !this.#allowed(item.showId, item.start, item.end)) return false;
      if (item.start < snapshot.resumeAt) continue;
      const episode = isFilmEpisode(item) ? this.filmsById.get(item.filmId)?.id === item.id ? this.filmsById.get(item.filmId) : null :
        this.episodesByShow.get(item.showId)?.find(entry => entry.id === item.id);
      const checkpointItem = isFilmEpisode(item) && episode
        ? makeScheduleItem({ ...episode, blockTitle: item.blockTitle, blockId: item.blockId, filmAnchor: item.filmAnchor, special: item.special }, item.start,
          { title: item.blockTitle, id: item.blockId })
        : episode && makeScheduleItem({ ...episode, holiday: item.holiday, special: item.special }, item.start,
          partFor(this.profile, this.#local(item.start)), this.specialDays?.lookup(episode)?.title);
      if (!episode || this.#align(item.start) !== item.start ||
          stableStringify(checkpointItem) !== stableStringify(item)) return false;
    }
    this.resumeAt = snapshot.resumeAt;
    if (state) {
      // Compact checkpoint: per-show resume state replaces the unbounded history.
      this.items = items.map(item => ({ ...item }));
      this.lastFilmAnchor = items.findLast(item => Number.isFinite(item.filmAnchor))?.filmAnchor ?? -Infinity;
      this.date = state.date;
      this.progress = new Map(Object.entries(state.progress));
      // The compact resume state includes the forecast. A historical seek or
      // rewind needs the cursor before the first retained item instead.
      this.seed = new Map(Object.entries(snapshot.priorProgress ?? state.progress)
        .filter(([, item]) => item?.start < items[0].start));
      this.lastWrap = new Map(Object.entries(state.lastWrap));
      this.dailyCounts = new Map(Object.entries(state.dailyCounts));
      this.holidayCount = state.holidayCount ?? 0;
      this.holidayAirings = new Map(Object.entries(state.holidayAirings ?? {}));
      this.lastBlockItems = new Map(Object.entries(state.lastBlockItems));
      this.blockCounts = new Map(Object.entries(state.blockCounts).map(([id, counts]) => [id, new Map(Object.entries(counts))]));
      this.snapshots.set(this.items.length, this.#snapshot());
    } else {
      for (const item of items) this.#record({ ...item });
    }
    this.nextStart = this.#slotAfter(items.at(-1).end);
    this.#extendFilmHorizon(this.nextStart);
    this.nextFilmIndex = this.filmEvents.findIndex(event => event.target > this.lastFilmAnchor &&
      (event.holdUntil ? event.holdUntil > this.nextStart : event.target + event.maxDelayMinutes * MINUTE >= this.nextStart));
    if (this.nextFilmIndex < 0) this.nextFilmIndex = this.filmEvents.length;
    this.checkpointRestored = true;
    return true;
  }

  #local(time) {
    return localParts(this.formatter, time);
  }

  #align(time) {
    return alignSlot(time, this.#local(time));
  }

  #slotAfter(end) {
    return this.#align(end + (this.scheduleVersion === 2 ? this.bumperMs : 0));
  }

  #record(item, local = this.#local(item.start)) {
    if (local.date !== this.date) {
      this.date = local.date;
      this.dailyCounts.clear();
      this.holidayCount = 0;
      for (const [id, start] of this.holidayAirings) if (item.start - start >= 5 * 86_400_000) this.holidayAirings.delete(id);
      this.lastBlockItems = new Map();
      this.blockCounts = new Map();
    }
    const previous = this.progress.get(item.showId);
    const list = this.episodesByShow.get(item.showId);
    if (list?.length < 30 && previous?.id === list.at(-1).id && item.id === list[0].id) {
      this.lastWrap.set(item.showId, item.start);
    }
    this.items.push(item);
    if (Number.isFinite(item.filmAnchor)) this.lastFilmAnchor = item.filmAnchor;
    if (item.holiday) {
      this.holidayCount++;
      this.holidayAirings.set(item.id, item.start);
    }
    if (!item.holiday?.featured) this.progress.set(item.showId, item);
    this.dailyCounts.set(item.showId, (this.dailyCounts.get(item.showId) ?? 0) + 1);
    this.lastBlockItems.set(item.blockId, item);
    const counts = this.blockCounts.get(item.blockId) ?? new Map();
    counts.set(item.showId, (counts.get(item.showId) ?? 0) + 1);
    this.blockCounts.set(item.blockId, counts);
    if (this.items.length % SNAPSHOT_EVERY === 0) this.snapshots.set(this.items.length, this.#snapshot());
  }

  #snapshot() {
    const object = map => Object.fromEntries(map);
    return {
      date: this.date,
      progress: object(this.progress),
      lastWrap: object(this.lastWrap),
      dailyCounts: object(this.dailyCounts),
      ...(this.specialDays?.active ? { holidayCount: this.holidayCount, holidayAirings: object(this.holidayAirings) } : {}),
      lastBlockItems: object(this.lastBlockItems ?? new Map()),
      blockCounts: Object.fromEntries([...(this.blockCounts ?? new Map())].map(([id, counts]) => [id, object(counts)])),
    };
  }

  #allowed(id, start, end) {
    if (this.scheduleVersion === 2 || !this.enforceShowWindows || !HARD_SHOW_WINDOWS[id]) return true;
    if (!showAllowedAt(id, this.#local(start).hour)) return false;
    // Gossip Girl's editorial window ends at local midnight. Check the final
    // frame as well as the start so a late episode cannot spill into 00:00+.
    if (id === 'gossip-girl' && Number.isFinite(end) && end > start) {
      const first = this.#local(start);
      const last = this.#local(end - 1);
      return first.date === last.date && showAllowedAt(id, last.hour);
    }
    return true;
  }

  /** Last airing of each show that started by `now`, for compact resume state. */
  progressThrough(now) {
    while (this.nextStart <= now) this.#generateOne();
    return this.#progressAtIndex(this.#indexAt(now), now);
  }

  #progressAtIndex(index, through) {
    const progress = new Map([...this.seed].filter(([, item]) => item.start <= through));
    for (let i = 0; i <= index; i++) {
      const item = this.items[i];
      if (!item.holiday?.featured) progress.set(item.showId, item);
    }
    return Object.fromEntries([...progress].map(([id, item]) => [id, { ...item }]));
  }

  #windowAt(time, local) {
    if (this.window && time < this.window.end && time >= this.window.start) return this.window;
    const parts = this.profile[local.dayType];
    const part = partFor(this.profile, local);
    let end = time + (60 - local.minute) * MINUTE;
    for (;;) {
      const next = this.#local(end);
      if (next.date !== local.date || partFor(this.profile, next) !== part) break;
      end += (60 - next.minute) * MINUTE;
    }
    const planned = [...new Set(part.shows)].filter(id => this.episodesByShow.has(id));
    const shows = planned.length ? planned : this.availableShows;
    const later = parts.filter(entry => entry.startHour > part.startHour);
    const daytimeShows = new Set(parts.filter(entry => entry.endHour !== 24).flatMap(entry => entry.shows));
    const reserve = this.availableShows.filter(id => !shows.includes(id));
    const daytimeReserve = reserve.filter(id => daytimeShows.has(id));
    return this.window = { start: time, end, part, shows, later, reserve, daytimeReserve };
  }

  #awaitingRewind(id, start, previous = this.progress.get(id)) {
    const boundary = this.rewindAt[id];
    return start >= boundary && (!previous || previous.start < boundary);
  }

  #nextEpisode(id, list, start, previous = this.progress.get(id)) {
    if (this.#awaitingRewind(id, start, previous)) return list[0];
    if (!previous) return list.find(entry => entry.id === this.startEpisodes[id]) ?? list[0];
    const index = list.findIndex(entry => entry.id === previous.id);
    if (index >= 0 && index < list.length - 1) return list[index + 1];
    if (index < 0) {
      const next = list.find(entry => episodeOrder(entry, previous) > 0);
      if (next) return next;
    }
    return list[0];
  }

  #chooseLegacy(window, start, local) {
    const { end, part, shows, later } = window;
    const last = this.date === local.date ? this.lastBlockItems.get(part.id)?.showId : undefined;
    const order = shows.indexOf(last) + 1;
    const candidates = [...shows.slice(order), ...shows.slice(0, order)];
    for (const id of candidates) {
      if (id === last && shows.length > 1) continue;
      const entries = this.episodesByShow.get(id);
      const cap = id === 'over-garden-wall' ? 1 : entries.length < 30 ? 4 : 6;
      const used = this.date === local.date ? (this.dailyCounts.get(id) ?? 0) : 0;
      const usedInBlock = this.date === local.date ? (this.blockCounts.get(part.id)?.get(id) ?? 0) : 0;
      const windows = 1 + later.filter(entry => entry.shows.includes(id)).length;
      const share = Math.ceil((cap - (used - usedInBlock)) / windows);
      if (usedInBlock >= share) continue;
      const previous = this.progress.get(id);
      const episode = this.#nextEpisode(id, entries, start, previous);
      if (entries.length < 30 && previous && episode === entries[0] && episodeOrder(episode, previous) <= 0 &&
          (this.#local(previous.start).date === local.date || start < (this.lastWrap.get(id) ?? -Infinity) + WEEK)) continue;
      if (this.#align(start + episode.duration * 1000 + this.bumperMs) <= end + BLOCK_TOLERANCE) return episode;
    }
    return null;
  }

  #candidates(shows, last, gardenAired) {
    const eligible = gardenAired ? shows.filter(id => id !== GARDEN_WALL) : shows;
    return eligible.length > 1 ? eligible.filter(id => id !== last) : eligible;
  }

  #blockCandidates(shows, last, gardenAired) {
    const preferred = this.#candidates(shows, last, gardenAired);
    if (preferred.length && (shows.length === 1 || preferred[0] !== last)) return preferred;
    const otherShows = this.#candidates([...this.availableShows, ...this.standbyShows], last, gardenAired);
    return otherShows.length ? otherShows : preferred;
  }

  #closingSlot(window, start, last, gardenAired, progress, fillers, reserve) {
    const { end, shows } = window;
    if (start >= end) return start;
    const regular = this.#blockCandidates(shows, last, gardenAired);
    const ids = (fillers > 0 ? [...regular, ...reserve.filter(id => id !== last && !regular.includes(id) &&
      (id !== GARDEN_WALL || !gardenAired))] : regular).filter(id => {
      if (id !== 'gossip-girl') return this.#allowed(id, start);
      const episode = this.#nextEpisode(id, this.episodesByShow.get(id), start, progress.get(id));
      return episode && this.#allowed(id, start, start + episode.duration * 1000);
    });
    let best = Infinity;
    for (const id of ids) {
      const previous = progress.get(id);
      const episode = this.#nextEpisode(id, this.episodesByShow.get(id), start, previous);
      const next = this.#slotAfter(start + episode.duration * 1000);
      progress.set(id, episode);
      best = Math.min(best, this.#closingSlot(window, next, id, gardenAired || id === GARDEN_WALL,
        progress, fillers - Number(!regular.includes(id)), reserve));
      if (previous) progress.set(id, previous);
      else progress.delete(id);
      if (best <= end + BLOCK_TOLERANCE) break;
    }
    return best;
  }

  #choose(window, start, local, { endBefore = Infinity } = {}) {
    const { end, part, shows, later, reserve, daytimeReserve } = window;
    const last = this.items.at(-1)?.showId;
    const sameDay = this.date === local.date;
    const gardenAired = sameDay && this.dailyCounts.has(GARDEN_WALL);
    const episodeFor = id => {
      const list = this.episodesByShow.get(id);
      let episode = list && this.#nextEpisode(id, list, start);
      if (episode && this.specialDays?.hasHolidayEpisodes && !this.#awaitingRewind(id, start) &&
          this.specialDays.seasonal(local.date) && this.specialDays.lookup(episode)) {
        const index = list.indexOf(episode);
        episode = list.slice(index).concat(list.slice(0, index)).find(item => !this.specialDays.lookup(item)) ?? episode;
      }
      return episode;
    };
    const fitsShowWindow = id => {
      const episode = episodeFor(id);
      if (!episode) return false;
      return id === 'gossip-girl'
        ? this.#allowed(id, start, start + episode.duration * 1000)
        : this.#allowed(id, start);
    };
    const ids = this.#blockCandidates(shows, last, gardenAired).filter(fitsShowWindow);
    const fill = reserve.filter(id => id !== last && !ids.includes(id) && (id !== GARDEN_WALL || !gardenAired) &&
      fitsShowWindow(id));
    let pool = [...ids, ...fill];
    if (!pool.length) {
      // Every planned and reserve show is barred right now: any allowed show may fill the slot.
      pool = [...this.availableShows, ...this.standbyShows].filter(id => fitsShowWindow(id) &&
        (id !== GARDEN_WALL || !gardenAired));
      const other = pool.filter(id => id !== last);
      if (other.length) pool = other;
      if (!pool.length) return null;
      ids.push(...pool);
    }
    const candidates = pool.map(id => {
      const list = this.episodesByShow.get(id);
      const previous = this.progress.get(id);
      const episode = episodeFor(id);
      if (id === 'gossip-girl' && !this.#allowed(id, start, start + episode.duration * 1000)) return null;
      const used = sameDay ? this.dailyCounts.get(id) ?? 0 : 0;
      const usedInBlock = sameDay ? this.blockCounts.get(part.id)?.get(id) ?? 0 : 0;
      const cap = id === GARDEN_WALL ? 1 : list.length < 30 ? 4 : 6;
      const windows = 1 + later.filter(entry => entry.shows.includes(id)).length;
      const weight = part.shows.filter(show => show === id).length || 1;
      return {
        episode,
        nextStart: this.#slotAfter(start + episode.duration * 1000),
        filler: Number(!ids.includes(id)),
        wrapsEarly: list.length < 30 && episode === list[0] && previous && !this.#awaitingRewind(id, start, previous) &&
          start < (this.lastWrap.get(id) ?? -Infinity) + WEEK ? 1 : 0,
        overCap: Number(used >= cap),
        overShare: Number(usedInBlock >= Math.ceil((cap - (used - usedInBlock)) / windows)),
        used,
        lastStart: previous?.start ?? -Infinity,
        blockUsage: usedInBlock / weight,
      };
    }).filter(candidate => candidate && candidate.nextStart <= endBefore);

    // A film anchor only blocks eligible episodes that would overrun it.
    candidates.sort((a, b) => a.filler - b.filler || a.wrapsEarly - b.wrapsEarly || a.overCap - b.overCap ||
      (a.overCap ? a.used - b.used || a.lastStart - b.lastStart :
        a.overShare - b.overShare || a.blockUsage - b.blockUsage || a.lastStart - b.lastStart));
    if (this.specialDays) {
      const { special, block, eligible } = this.specialDays.holidayTarget(local, { count: sameDay ? this.holidayCount : 0 });
      if (block?.shows?.length) candidates.sort((a, b) =>
        Number(block.shows.includes(b.episode.showId)) - Number(block.shows.includes(a.episode.showId)));
      if (eligible && this.specialDays.hasHolidayEpisodes) {
        const festive = [];
        for (const id of new Set(part.shows)) {
          if (!this.availableShows.includes(id) || id === last || this.#awaitingRewind(id, start) ||
              (id === GARDEN_WALL && gardenAired) || (block?.shows && !block.shows.includes(id))) continue;
          for (const episode of this.episodesByShow.get(id)) {
            if (id === 'gossip-girl'
              ? !this.#allowed(id, start, start + episode.duration * 1000)
              : !this.#allowed(id, start)) continue;
            const holiday = this.specialDays.lookup(episode);
            if (!holiday || start - (this.holidayAirings.get(episode.id) ?? -Infinity) < 5 * 86_400_000) continue;
            const nextStart = this.#slotAfter(start + episode.duration * 1000);
            if (nextStart <= endBefore && (block?.to === undefined || nextStart <= end + BLOCK_TOLERANCE)) {
              festive.push({ episode: { ...episode, holiday: { ...holiday, featured: true }, special: special?.title }, nextStart, filler: 0 });
            }
          }
        }
        // Verified titles take precedence; stable source order resolves ties.
        festive.sort((a, b) => Number(b.episode.holiday.confidence === 'verified') - Number(a.episode.holiday.confidence === 'verified'));
        candidates.unshift(...festive);
      }
    }

    if (!candidates.length) return Number.isFinite(endBefore) ? HOLD_FOR_FILM : null;
    // A choice can fit on its own and still leave a slot too short for the next
    // episode. Check the closing sequence before committing any of its airings.
    let fallback;
    let earliest = Infinity;
    for (const [fillers, availableFillers] of [[0, []], [1, daytimeReserve], [2, daytimeReserve], [2, reserve]]) {
      if (fillers && !availableFillers.length) continue;
      for (const { episode, nextStart, filler } of candidates) {
        const id = episode.showId;
        if (filler && !availableFillers.includes(id)) continue;
        const closing = end - start > BLOCK_LOOKAHEAD ? nextStart : this.#closingSlot(
          window, nextStart, id, gardenAired || id === GARDEN_WALL, new Map([[id, episode]]), fillers - filler, availableFillers,
        );
        if (closing <= end + BLOCK_TOLERANCE) return episode;
        if (!fallback || (earliest > end + BLOCK_OVERRUN && closing < earliest)) {
          fallback = episode;
          earliest = closing;
        }
      }
    }
    return fallback;
  }

  #generateOne() {
    if (this.generated >= MAX_GENERATED_ITEMS) {
      throw new RangeError(`Daypart schedule exceeds ${MAX_GENERATED_ITEMS} generated items from epoch`);
    }
    if (this.scheduleVersion === 2) return this.#generateLegacy();
    let start = this.nextStart;
    this.#extendFilmHorizon(start);
    while (this.nextFilmIndex < this.filmEvents.length &&
      (this.filmEvents[this.nextFilmIndex].target <= this.lastFilmAnchor ||
        (this.filmEvents[this.nextFilmIndex].holdUntil ?? this.filmEvents[this.nextFilmIndex].target +
          this.filmEvents[this.nextFilmIndex].maxDelayMinutes * MINUTE) < start)) this.nextFilmIndex++;
    const slot = this.filmEvents[this.nextFilmIndex];
    if (slot && start >= slot.target) {
      if (slot.holdUntil) {
        this.lastFilmAnchor = slot.target;
        this.nextFilmIndex++;
        this.nextStart = Math.max(start, slot.holdUntil);
        this.generated++;
        return;
      }
      this.#emitFilm(slot, start);
      return;
    }
    if (!this.availableShows.length) {
      if (slot) {
        start = Math.max(start, slot.target);
        this.nextStart = start;
        if (slot.holdUntil) {
          this.lastFilmAnchor = slot.target;
          this.nextFilmIndex++;
          this.nextStart = slot.holdUntil;
          this.generated++;
        } else this.#emitFilm(slot, start);
        return;
      }
      throw new RangeError('No eligible daypart episode or film slot available');
    }
    const local = this.#local(start);
    const window = this.#windowAt(start, local);
    const episode = this.#choose(window, start, local, { endBefore: slot?.target ?? Infinity });
    if (episode === HOLD_FOR_FILM) {
      // Keep the existing interstitial until the reserved local-time anchor.
      this.nextStart = slot.target;
      this.generated++;
      return;
    }
    if (episode === null) {
      // Hard limits bar every show: leave the slot to the interstitial and try the next one.
      this.nextStart = this.#align(start + 1);
      this.generated++;
      return;
    }
    if (!episode) throw new RangeError('No eligible daypart episode available; Over the Garden Wall needs a standby show');
    const holiday = this.specialDays?.lookup(episode);
    const { special, block } = this.specialDays?.holidayTarget(local) ?? {};
    const item = makeScheduleItem({
      ...episode,
      ...(holiday && (!this.specialDays.seasonal(local.date) || episode.holiday) ? { holiday: episode.holiday ?? holiday } : {}),
      ...(special && block?.shows?.includes(episode.showId) ? { special: special.title } : {}),
    }, start, window.part, holiday?.title);
    this.#record(item, local);
    this.nextStart = this.#slotAfter(item.end);
    this.generated++;
  }

  #extendFilmHorizon(time) {
    if (!this.filmsById.size && !this.specialDays) return;
    while (time >= this.filmThrough - WEEK) {
      const oldThrough = this.filmThrough;
      this.filmThrough += FILM_HORIZON;
      const previousLast = this.filmEvents.at(-1)?.target ?? -Infinity;
      const more = filmSlots({ films: [...this.filmsById.values()], from: oldThrough - 2 * WEEK,
        through: this.filmThrough, timeZone: this.timeZone, specialDays: this.specialDays });
      this.filmEvents.push(...more.filter(slot => slot.target > previousLast));
    }
  }

  #emitFilm(slot, start) {
    const film = slot.film;
    const item = makeScheduleItem({ ...film, blockTitle: slot.blockTitle, blockId: slot.blockId, filmAnchor: slot.target, special: slot.special }, start,
      { title: slot.blockTitle, id: slot.blockId });
    this.#record(item, this.#local(start));
    this.nextFilmIndex++;
    this.nextStart = this.#slotAfter(item.end);
    this.generated++;
  }

  #generateLegacy() {
    const deadline = this.nextStart + 2 * WEEK;
    while (this.nextStart < deadline) {
      const local = this.#local(this.nextStart);
      const window = this.#windowAt(this.nextStart, local);
      const episode = this.#chooseLegacy(window, this.nextStart, local);
      if (episode) {
        const item = makeScheduleItem(episode, this.nextStart, window.part);
        this.#record(item, local);
        this.nextStart = this.#align(item.end + this.bumperMs);
        this.generated++;
        return;
      }
      // A weekly cooldown can expire before the end of this window.
      const cooldown = Math.min(...window.shows.map(id => (this.lastWrap.get(id) ?? -Infinity) + WEEK)
        .filter(time => time > this.nextStart));
      this.nextStart = this.#align(Math.min(window.end, cooldown));
    }
    throw new RangeError('No episode fits the daypart schedule');
  }

  #indexAt(now) {
    let low = 0;
    let high = this.items.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (this.items[mid].start <= now) low = mid + 1;
      else high = mid - 1;
    }
    return high;
  }

  airingsThrough(now) {
    while (this.nextStart <= now) this.#generateOne();
    return this.items.slice(0, this.#indexAt(now) + 1).map(item => ({ ...item }));
  }

  at(now = Date.now(), count = 8) {
    if (!Number.isFinite(now)) throw new TypeError('now must be finite');
    if (!Number.isFinite(count)) throw new TypeError('count must be finite');
    if (now < Math.min(this.epoch, this.items[0]?.start ?? Infinity)) throw new RangeError('now must be at or after epoch');
    if (now - this.epoch > Number.MAX_SAFE_INTEGER) throw new RangeError('Elapsed time is too large');
    const itemCount = Math.min(MAX_SCHEDULE_COUNT, Math.max(1, Math.trunc(count)));
    while (this.nextStart <= now) this.#generateOne();
    const index = this.#indexAt(now);
    const item = this.items[index];
    const end = index + itemCount + (item ? 0 : 1);
    while (this.items.length < end) this.#generateOne();
    const part = partFor(this.profile, this.#local(item?.start ?? now));
    return {
      now,
      offset: item ? (now - item.start) / 1000 : 0,
      phase: item && now < item.end ? 'episode' : 'bumper',
      current: item ? { ...item } : null,
      upcoming: this.items.slice(index + 1, end).map(entry => ({ ...entry })),
      cycleHours: this.cycleHours,
      mode: 'dayparts',
      timeZone: this.timeZone,
      block: { id: part.id, title: part.title, startHour: part.startHour },
    };
  }

  checkpoint(now = Date.now()) {
    if (this.scheduleVersion === 2) return this.#fullCheckpoint(now);
    this.at(now, CHECKPOINT_FUTURE + 1);
    const index = Math.max(0, this.#indexAt(now));
    // Resume state is captured at a snapshot boundary at or beyond the kept future buffer.
    const target = index + CHECKPOINT_FUTURE;
    let end;
    for (;;) {
      end = [...this.snapshots.keys()].filter(count => count >= target).sort((a, b) => a - b)[0];
      if (end !== undefined) break;
      this.#generateOne();
    }
    for (const count of this.snapshots.keys()) if (count < index) this.snapshots.delete(count);
    const historyIndex = Math.max(0, index - CHECKPOINT_HISTORY);
    return {
      schema: this.scheduleVersion,
      fingerprint: this.fingerprint,
      profile: this.profile,
      at: now,
      resumeAt: this.resumeAt,
      priorProgress: this.#progressAtIndex(historyIndex - 1, this.items[historyIndex].start - 1),
      history: this.items.slice(historyIndex, index).map(item => ({ ...item })),
      items: this.items.slice(index, end).map(item => ({ ...item })),
      state: this.snapshots.get(end),
    };
  }

  #fullCheckpoint(now) {
    this.at(now, MAX_SCHEDULE_COUNT);
    const index = Math.max(0, this.#indexAt(now));
    return {
      schema: this.scheduleVersion,
      fingerprint: this.fingerprint,
      at: now,
      resumeAt: this.resumeAt,
      history: this.items.slice(0, index).map(item => ({ ...item })),
      items: this.items.slice(index, index + MAX_SCHEDULE_COUNT).map(item => ({ ...item })),
    };
  }
}
