import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SHOWS } from './catalogue.mjs';
import { scheduleIndexedAt, BUMPER_SECONDS, MAX_PROGRAMME_HOURS, MAX_SCHEDULE_COUNT } from '../schedule.mjs';
import { DAYPART_SCHEDULE_VERSION, DaypartScheduler, describeProfile, eligibleDaypartEpisode, legacyDaypartHistory, nextDaypartSlot, restorePreviousGrid } from './dayparts.mjs';
import { isFilmEpisode } from './film-slots.mjs';
import { AiringHistory } from './airing-history.mjs';
import { AiringLog } from './airing-log.mjs';
import { createBackup } from './state-backup.mjs';

const showById = new Map(SHOWS.map(show => [show.id, show]));
const INITIAL_SHOWS = ['totally-spies'];
const MAX_ENABLED_SHOWS = SHOWS.length;

function validationError(message) {
  const error = new Error(message);
  error.code = 'INVALID_PLAN';
  error.status = 400;
  return error;
}

function storageError(cause) {
  const error = new Error(`Channel state could not be saved: ${cause?.message ?? cause}`);
  error.code = 'STORAGE_ERROR';
  error.status = 500;
  error.cause = cause;
  return error;
}

function rewindConflict(message) {
  const error = new Error(message);
  error.code = 'REWIND_CONFLICT';
  error.status = 409;
  return error;
}

function savedRewinds(value) {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([id, at]) => showById.has(id) && Number.isFinite(at)));
}

const HISTORY_KEEP = 96;
const HISTORY_LOOKBACK = 48 * 3_600_000;

function episodeOrder(a, b) {
  const aSeason = Number(a.season);
  const bSeason = Number(b.season);
  const aSeasonFinite = Number.isFinite(aSeason);
  const bSeasonFinite = Number.isFinite(bSeason);
  if (aSeasonFinite && bSeasonFinite && aSeason !== bSeason) return aSeason - bSeason;
  if (aSeasonFinite !== bSeasonFinite) return aSeasonFinite ? -1 : 1;
  const aNumber = Number(a.episode ?? a.number);
  const bNumber = Number(b.episode ?? b.number);
  const aFinite = Number.isFinite(aNumber);
  const bFinite = Number.isFinite(bNumber);
  if (aFinite && bFinite && aNumber !== bNumber) return aNumber - bNumber;
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  return String(a.id ?? '').localeCompare(String(b.id ?? ''), 'en', { numeric: true }) ||
    String(a.title ?? '').localeCompare(String(b.title ?? ''), 'en');
}

/**
 * Make deterministic blocks of episodes per enabled show. Each show's input
 * is sorted once, then emitted in blocks of episodesPerShow. The number of
 * rounds is set by the longest show, so every episode of every long show is
 * visited before the rotation wraps; short shows cycle within their block.
 */
export function buildRotation(episodes, { enabledShows = INITIAL_SHOWS, episodesPerShow = 2, startEpisodes = {} } = {}) {
  const rotation = rotationIndex(episodes, { enabledShows, episodesPerShow, startEpisodes });
  return Array.from({ length: rotation.length }, (_, index) => ({ ...rotation.at(index) }));
}

function rotationIndex(episodes, { enabledShows = INITIAL_SHOWS, episodesPerShow = 2, startEpisodes = {} } = {}) {
  if (!Array.isArray(episodes)) throw validationError('episodes must be an array');
  if (!Array.isArray(enabledShows) || enabledShows.length < 1 || enabledShows.length > MAX_ENABLED_SHOWS ||
      new Set(enabledShows).size !== enabledShows.length || enabledShows.some(id => !showById.has(id))) {
    throw validationError(`enabledShows must contain 1 to ${MAX_ENABLED_SHOWS} unique known show IDs`);
  }
  if (!Number.isInteger(episodesPerShow) || episodesPerShow < 1 || episodesPerShow > 6) {
    throw validationError('episodesPerShow must be an integer from 1 to 6');
  }

  const perShow = enabledShows.map(showId => {
    const show = showById.get(showId);
    const entries = episodes.filter(ep => ep?.showId === showId).sort(episodeOrder).map(ep => ({
      ...ep,
      showId,
      showTitle: ep.showTitle ?? show.title,
      episode: ep.episode ?? ep.number,
    }));
    const offset = Math.max(0, entries.findIndex(ep => ep.id === startEpisodes[showId]));
    return { entries, offset };
  });
  const active = perShow.filter(show => show.entries.length > 0);
  if (active.length === 0) return { length: 0, at: () => undefined };

  const rounds = Math.max(...active.map(show => Math.ceil(show.entries.length / episodesPerShow)));
  const roundLength = active.length * episodesPerShow;
  const length = rounds * roundLength;
  return {
    length,
    at(index) {
      if (!Number.isInteger(index) || index < 0 || index >= length) return undefined;
      const block = index % roundLength;
      const { entries, offset } = active[Math.floor(block / episodesPerShow)];
      const within = block % episodesPerShow;
      const round = Math.floor(index / roundLength);
      return entries[(offset + round * episodesPerShow + within) % entries.length];
    },
  };
}

function identity(episode) {
  return `${episode.showId ?? ''}/${episode.id ?? episode.number ?? ''}`;
}

function sameArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]);
}

function savedAiringsThrough(checkpoint, now) {
  const saved = [
    ...(Array.isArray(checkpoint.history) ? checkpoint.history : []),
    ...(Array.isArray(checkpoint.items) ? checkpoint.items : []),
  ];
  const history = [];
  for (const item of saved) {
    if (!item || typeof item.id !== 'string' || typeof item.showId !== 'string' ||
        !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.end <= item.start ||
        item.start > now || item.start < (history.at(-1)?.end ?? -Infinity)) continue;
    history.push(item);
  }
  return history;
}

function planSnapshot(state, counts) {
  return {
    revision: state.revision,
    mode: state.mode,
    timeZone: state.timeZone||'Europe/Rome',
    dayparts: describeProfile(),
    enabledShows: [...state.enabledShows],
    episodesPerShow: state.episodesPerShow,
    availableReadyShowCounts: counts,
    pending: state.pending ? {
      enabledShows: [...state.pending.enabledShows],
      episodesPerShow: state.pending.episodesPerShow,
      effectiveAt: state.pending.effectiveAt,
      revision: state.pending.revision,
      mode: state.pending.mode||state.mode,
    } : null,
  };
}

export class ChannelManager {
  constructor({ root, library, logger = console, now = () => Date.now(),timeZone='Europe/Rome',specialDays=null, backupChannelState }) {
    if (!root || !library || typeof library.getEpisodes !== 'function') {
      throw new TypeError('ChannelManager requires root and library.getEpisodes()');
    }
    this.root = root;
    this.library = library;
    this.logger = logger;
    this.now = now;
    this.backupChannelState = backupChannelState ?? (() => createBackup({ root, logger, now, timeZone, force: true }));
    this.timeZone=timeZone;
    this.specialDays=specialDays?.active?specialDays:null;
    this.airingHistory=new AiringHistory();
    this.airingHistoryDirty=false;
    this.airingLog=new AiringLog({file:path.join(root,'data','airings.jsonl'),now,logger});
    this.dailyCaches=new Map();
    this.lastCheckpointAt=0;
    this.checkpointDirty=false;
    this.file = path.join(root, 'data', 'channel.json');
    this.state = null;
    this.lastAvailability = null;
    this.lastCurrent = null;
    this.saveChain = Promise.resolve();
    this.operations = Promise.resolve();
  }

  async init() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await this.airingLog.init();
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      this.state = this.#validSavedState(saved);
      this.airingHistory = new AiringHistory(saved.firstAirings);
      const now = this.now();
      const airings = [...(saved.daypartHistory ?? []), ...savedAiringsThrough(saved.daypartCheckpoint ?? {}, now)];
      for (const item of airings) {
        if (this.airingHistory.record(item, now)) this.airingHistoryDirty = true;
      }
      await this.airingLog.importMany(airings, now);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      let epoch = Number(this.now());
      try {
        const legacy = JSON.parse(await readFile(path.join(this.root, 'data', 'state.json'), 'utf8'));
        if (Number.isFinite(legacy.epoch)) epoch = legacy.epoch;
      } catch { /* A missing legacy state starts the channel now. */ }
      this.state = {
        revision: 1,
        mode: 'rotation',
        timeZone:this.timeZone,
        epoch,
        enabledShows: [...INITIAL_SHOWS],
        episodesPerShow: 2,
        startEpisodes: {},
        pending: null,
      };
      await this.#persist();
    }
    const { episodes } = await this.#refreshAvailability();
    await this.#migrateDayparts(episodes, this.now());
    await this.#compactCheckpoint(episodes, this.now());
    return this;
  }

  #validSavedState(saved) {
    const validShowIds = Array.isArray(saved.enabledShows) && saved.enabledShows.length >= 1 &&
      saved.enabledShows.length <= MAX_ENABLED_SHOWS && new Set(saved.enabledShows).size === saved.enabledShows.length &&
      saved.enabledShows.every(id => showById.has(id));
    if (!Number.isFinite(saved.epoch) || !Number.isInteger(saved.revision) || saved.revision < 1 || !validShowIds ||
        !Number.isInteger(saved.episodesPerShow) || saved.episodesPerShow < 1 || saved.episodesPerShow > 6) {
      throw new Error('Invalid persisted channel plan');
    }
    const state = {
      revision: saved.revision,
      mode: saved.mode==='dayparts'?'dayparts':'rotation',
      timeZone:saved.timeZone||this.timeZone,
      epoch: saved.epoch,
      enabledShows: [...saved.enabledShows],
      episodesPerShow: saved.episodesPerShow,
      startEpisodes: saved.startEpisodes&&typeof saved.startEpisodes==='object'?{...saved.startEpisodes}:{},
      rewindAt: savedRewinds(saved.rewindAt),
      episodeIds:Array.isArray(saved.episodeIds)?saved.episodeIds.filter(id=>typeof id==='string'):null,
      daypartCheckpoint:saved.daypartCheckpoint??null,
      daypartHistory: Array.isArray(saved.daypartHistory) ? saved.daypartHistory : [],
      daypartSeed: saved.daypartSeed && typeof saved.daypartSeed === 'object' ? saved.daypartSeed : null,
      pending: null,
    };
    if (saved.pending) {
      const p = saved.pending;
      if (Array.isArray(p.enabledShows) && p.enabledShows.length >= 1 && p.enabledShows.length <= MAX_ENABLED_SHOWS &&
          new Set(p.enabledShows).size === p.enabledShows.length && p.enabledShows.every(id => showById.has(id)) &&
          Number.isInteger(p.episodesPerShow) && p.episodesPerShow >= 1 && p.episodesPerShow <= 6 &&
          Number.isFinite(p.effectiveAt) && Number.isInteger(p.revision) && p.revision > saved.revision) {
        state.pending = { enabledShows: [...p.enabledShows], episodesPerShow: p.episodesPerShow, effectiveAt: p.effectiveAt, revision: p.revision, startEpisodes:p.startEpisodes&&typeof p.startEpisodes==='object'?{...p.startEpisodes}:{},mode:p.mode==='dayparts'?'dayparts':'rotation',timeZone:p.timeZone||state.timeZone,episodeIds:Array.isArray(p.episodeIds)?p.episodeIds:null,daypartHistory:Array.isArray(p.daypartHistory)?p.daypartHistory:undefined,daypartSeed:p.daypartSeed&&typeof p.daypartSeed==='object'?p.daypartSeed:undefined };
        state.pending.rewindAt = savedRewinds(p.rewindAt);
      }
    }
    return state;
  }

  /** Write a state snapshot. Callers publish it to memory only after this resolves. */
  async #persist(snapshot = this.state, firstAirings = this.airingHistory) {
    const contents = JSON.stringify({ ...snapshot, firstAirings });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const run = this.saveChain.catch(() => {}).then(async () => {
      try {
        await writeFile(temp, contents, 'utf8');
        await rename(temp, this.file);
      } catch (cause) {
        await rm(temp, { force: true }).catch(() => {});
        throw storageError(cause);
      }
    });
    this.saveChain = run.catch(() => {});
    return run;
  }

  #serialize(operation) {
    const run = this.operations.then(operation);
    this.operations = run.catch(() => {});
    return run;
  }

  /** Best-effort write for derived state (checkpoints, revisions) that must not interrupt the air. */
  async #persistSoft(snapshot = this.state) {
    try {
      await this.#persist(snapshot);
      return true;
    } catch (error) {
      this.logger?.warn?.(`Channel state was not saved: ${error.message}`);
      return false;
    }
  }

  async #readyEpisodes() {
    const episodes = await this.library.getEpisodes();
    return Array.isArray(episodes) ? episodes.filter(ep => ep && typeof ep.showId === 'string' &&
      (isFilmEpisode(ep) || showById.has(ep.showId))) : [];
  }

  async #refreshAvailability() {
    const episodes = await this.#readyEpisodes();
    const counts = Object.fromEntries(SHOWS.map(show => [show.id, 0]));
    for (const ep of episodes) if (!isFilmEpisode(ep)) counts[ep.showId]++;
    const signature = SHOWS.map(show => `${show.id}:${episodes.filter(ep => ep.showId === show.id)
      .map(ep => `${ep.id ?? ''}:${ep.number ?? ''}:${ep.file ?? ''}`).join(',')}`).join('|') + '|films:' +
      episodes.filter(isFilmEpisode).map(ep => `${ep.filmId}:${ep.id}:${ep.duration}:${ep.file ?? ''}`).join(',');
    if (this.lastAvailability !== null && signature !== this.lastAvailability) {
      const revision = this.state.revision + 1;
      const next = { ...this.state, revision, pending: this.state.pending
        ? { ...this.state.pending, revision: Math.max(this.state.pending.revision, revision + 1) } : null };
      this.state = next;
      await this.#persistSoft(next);
    }
    this.lastAvailability = signature;
    return { episodes, counts };
  }

  async #migrateDayparts(episodes, now) {
    if (this.state.mode !== 'dayparts' || this.state.daypartCheckpoint?.schema === DAYPART_SCHEDULE_VERSION ||
        (!this.state.daypartCheckpoint && this.state.daypartHistory?.length)) return;
    const plan = { ...this.state, pending: this.state.pending ? { ...this.state.pending } : null };
    const selected = this.#daypartEpisodes(episodes, plan);
    const films = episodes.filter(isFilmEpisode);
    if (!selected.length && !films.length) return;
    const resumeAt = Math.max(plan.epoch, now + 1);
    let history = [];
    if (selected.length && plan.daypartCheckpoint?.schema === 2) {
      const legacy = new DaypartScheduler({
        episodes: selected, epoch: plan.epoch, timeZone: plan.timeZone,
        startEpisodes: plan.startEpisodes, checkpoint: plan.daypartCheckpoint, scheduleVersion: 2,
      });
      history = legacy.checkpointRestored ? legacy.airingsThrough(now) : savedAiringsThrough(plan.daypartCheckpoint, now);
    } else if (selected.length) {
      history = legacyDaypartHistory({
        episodes: selected, epoch: plan.epoch, timeZone: plan.timeZone,
        startEpisodes: plan.startEpisodes, checkpoint: plan.daypartCheckpoint, now,
      });
    }
    const scheduler = new DaypartScheduler({
      episodes: selected, epoch: plan.epoch, timeZone: plan.timeZone, startEpisodes: plan.startEpisodes,
      standbyEpisodes: this.#daypartStandby(episodes, selected),
      films, specialDays: this.specialDays, rewindAt: plan.rewindAt,
      history, resumeAt,
    });
    plan.daypartCheckpoint = scheduler.checkpoint(Math.max(plan.epoch, now));
    plan.revision++;
    if (plan.pending) {
      if (plan.pending.effectiveAt > now) {
        plan.pending.effectiveAt = nextDaypartSlot(Math.max(resumeAt, history.at(-1)?.end ?? plan.epoch), plan.pending.timeZone);
        if (plan.pending.mode === 'dayparts') plan.pending.daypartHistory = history;
      }
      plan.pending.revision = Math.max(plan.pending.revision, plan.revision + 1);
    }
    this.lastCheckpointAt = now;
    this.state = plan;
    await this.#persistSoft(plan);
  }

  /** Persist a rebuilt grid or compact an old-format checkpoint at startup. */
  async #compactCheckpoint(episodes, now) {
    const checkpoint = this.state.daypartCheckpoint;
    if (this.state.mode !== 'dayparts' || checkpoint?.schema !== DAYPART_SCHEDULE_VERSION) return;
    let scheduler;
    try {
      scheduler = this.#dailyScheduler(episodes, this.state, this.dailyCaches, now);
    } catch (error) {
      if (error.code === 'EMPTY_LIBRARY') return;
      throw error;
    }
    if (checkpoint.state && scheduler.checkpointRestored) return;
    const next = { ...this.state, daypartCheckpoint: scheduler.checkpoint(now) };
    delete next.daypartHistory;
    this.state = next;
    this.lastCheckpointAt = now;
    await this.#persistSoft(next);
  }

  async #activatePending(now) {
    if (this.state.pending && now >= this.state.pending.effectiveAt) {
      const pending = this.state.pending;
      const next = {
        revision: Math.max(pending.revision, this.state.revision + 1),
        mode: pending.mode||this.state.mode,
        timeZone:pending.timeZone||this.state.timeZone||this.timeZone,
        epoch: pending.effectiveAt,
        enabledShows: [...pending.enabledShows],
        episodesPerShow: pending.episodesPerShow,
        startEpisodes: {...pending.startEpisodes},
        rewindAt: pending.rewindAt,
        episodeIds:pending.episodeIds??null,
        daypartCheckpoint:null,
        daypartHistory: pending.daypartHistory ?? [],
        daypartSeed: pending.daypartSeed ?? null,
        pending: null,
      };
      // Activation is derived from the saved pending plan, so a failed write must not stall the air.
      this.state = next;
      await this.#persistSoft(next);
    }
  }

  getPlan() {
    return this.#serialize(() => this.#getPlan());
  }

  async #getPlan() {
    if (!this.state) throw new Error('ChannelManager.init() must be called first');
    const now = Number(this.now());
    if (!Number.isFinite(now)) throw new TypeError('now must be finite');
    await this.#activatePending(now);
    const { counts } = await this.#refreshAvailability();
    return planSnapshot(this.state, counts);
  }

  updatePlan(options) {
    return this.#serialize(() => this.#updatePlan(options));
  }

  async #updatePlan({ enabledShows, episodesPerShow,mode=this.state?.mode??'rotation' } = {}) {
    if (!this.state) throw new Error('ChannelManager.init() must be called first');
    const { episodes, counts } = await this.#refreshAvailability();
    if (!Array.isArray(enabledShows) || enabledShows.length < 1 || enabledShows.length > MAX_ENABLED_SHOWS ||
        new Set(enabledShows).size !== enabledShows.length || enabledShows.some(id => !showById.has(id))) {
      throw validationError(`enabledShows must contain 1 to ${MAX_ENABLED_SHOWS} unique known show IDs`);
    }
    if (!Number.isInteger(episodesPerShow) || episodesPerShow < 1 || episodesPerShow > 6) {
      throw validationError('episodesPerShow must be an integer from 1 to 6');
    }
    if(!['rotation','dayparts'].includes(mode))throw validationError('Unknown channel mode');
    const unavailable = enabledShows.filter(id => counts[id] === 0);
    if (unavailable.length) throw validationError(`Show is not ready: ${unavailable.join(', ')}`);

    const now = Number(this.now());
    if (!Number.isFinite(now)) throw new TypeError('now must be finite');
    await this.#activatePending(now);
    const selected=this.state.pending??this.state;
    const episodeIds=episodes.filter(ep=>enabledShows.includes(ep.showId)).map(ep=>ep.id).sort();
    const unchanged=sameArray(selected.enabledShows,enabledShows)&&selected.episodesPerShow===episodesPerShow&&(selected.mode||this.state.mode)===mode&&(!selected.episodeIds||sameArray(selected.episodeIds,episodeIds));
    if(unchanged)return planSnapshot(this.state,counts);
    if(this.state.pending&&sameArray(this.state.enabledShows,enabledShows)&&this.state.episodesPerShow===episodesPerShow&&this.state.mode===mode){
      const next={...this.state,pending:null,revision:this.state.revision+1};
      await this.#persist(next);this.state=next;return planSnapshot(this.state,counts);
    }
    let live = null;
    try { live = this.#scheduleFor(episodes, this.state, now, 2); }
    catch (error) { if (error.code !== 'EMPTY_LIBRARY') throw error; }
    if (!live) {
      // Nothing is on air, so there is no episode to wait for: the valid plan starts now.
      const next = {
        revision: Math.max(this.state.revision + 1, this.state.pending?.revision ?? 0),
        mode, timeZone: this.state.timeZone || this.timeZone, epoch: now,
        enabledShows: [...enabledShows], episodesPerShow, startEpisodes: {}, episodeIds,
        daypartCheckpoint: null, daypartHistory: [], daypartSeed: null, pending: null,
      };
      await this.#persist(next);
      this.state = next;
      return planSnapshot(this.state, counts);
    }
    const afterCurrent = live.current?.end ?? this.state.epoch;
    const effectiveAt = mode === 'dayparts' || this.state.mode === 'dayparts'
      ? nextDaypartSlot(Math.max(afterCurrent, now + 1), this.state.timeZone)
      : afterCurrent + BUMPER_SECONDS * 1000;
    if (!Number.isFinite(effectiveAt)) throw new RangeError('Plan boundary is not finite');
    const revision = Math.max(this.state.revision + 1, this.state.pending?.revision ?? 0);
    const forecast=this.#scheduleFor(episodes,this.state,effectiveAt,Math.min(episodes.length,MAX_SCHEDULE_COUNT));
    const startEpisodes={};
    for (const ep of [forecast.current, ...forecast.upcoming]) {
      // An old-plan airing cut by the switch never finished, so its show resumes with it.
      if (ep && ep.end > effectiveAt && enabledShows.includes(ep.showId) && !startEpisodes[ep.showId]) {
        startEpisodes[ep.showId] = ep.id;
      }
    }
    let daypartHistory;
    let daypartSeed;
    if (mode === 'dayparts') {
      if (this.state.mode === 'dayparts') {
        const scheduler = this.#dailyScheduler(episodes, this.state);
        daypartHistory = scheduler.airingsThrough(now).slice(-HISTORY_KEEP);
        daypartSeed = scheduler.progressThrough(now);
      } else {
        daypartHistory = this.#rotationHistory(episodes, now);
      }
    }
    const pending = { enabledShows: [...enabledShows], episodesPerShow, effectiveAt, revision, startEpisodes,mode,timeZone:this.state.timeZone||this.timeZone,episodeIds,daypartHistory,daypartSeed,rewindAt:this.state.rewindAt };
    const next = { ...this.state, pending };
    await this.#persist(next);
    this.state = next;
    return planSnapshot(this.state, counts);
  }

  rewindShows(options) {
    return this.#serialize(() => this.#rewindShows(options));
  }

  async #rewindShows({ shows, exceptShows = [] } = {}) {
    if (!this.state) throw new Error('ChannelManager.init() must be called first');
    for (const [field, ids] of [['shows', shows], ['exceptShows', exceptShows]]) {
      if (ids !== undefined && (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !showById.has(id)))) {
        throw validationError(`${field} must contain unique known show IDs`);
      }
    }
    const plan = this.state;
    if (plan.mode !== 'dayparts') throw rewindConflict('Rewind requires the daypart schedule');
    if (plan.pending) throw rewindConflict('A channel plan change is already scheduled');
    const episodes = await this.#readyEpisodes();
    const old = this.#dailyScheduler(episodes, plan, this.dailyCaches);
    const scheduled = new Set([...plan.enabledShows, ...old.standbyShows]);
    const rewoundShows = (shows ?? [...scheduled]).filter(id => !exceptShows.includes(id));
    const inactive = rewoundShows.filter(id => !scheduled.has(id));
    if (inactive.length) throw validationError(`Show is not scheduled: ${inactive.join(', ')}`);
    if (!rewoundShows.length) return { revision: plan.revision, effectiveAt: null, rewoundShows, backup: null };

    await this.saveChain;
    let backup;
    try {
      backup = await this.backupChannelState();
      if (!backup?.dir || backup.skipped) throw new Error('No backup was created');
      await access(path.join(backup.dir, 'data', 'channel.json'));
    } catch (cause) {
      throw storageError(cause);
    }

    const now = this.now();
    // Read the old slot boundary after backup I/O, since another episode may
    // have started while the backup was being written.
    const effectiveAt = old.at(now, 2).upcoming[0].start;
    const committed = old.airingsThrough(now);
    const cutoff = committed[0]?.start ?? effectiveAt;
    const priorProgress = old.progressThrough(cutoff - 1);
    // The airing log extends the compact checkpoint, including festive counts
    // and last airings of shows with infrequent editorial windows.
    const prefix = [...this.airingLog.airings(now), ...Object.values(priorProgress)]
      .filter(item => item.end <= cutoff)
      .sort((a, b) => a.start - b.start);
    const history = savedAiringsThrough({ history: [...prefix, ...committed] }, now);
    const progressSeed = old.progressThrough((history[0]?.start ?? now) - 1);
    const rewindAt = { ...plan.rewindAt, ...Object.fromEntries(rewoundShows.map(id => [id, effectiveAt])) };
    const next = { ...plan, revision: plan.revision + 1, rewindAt };
    const fork = new DaypartScheduler({ ...this.#daypartOptions(episodes, next), history, resumeAt: effectiveAt, progressSeed });
    next.daypartCheckpoint = fork.checkpoint(now);
    delete next.daypartHistory;

    const firstAirings = new AiringHistory(this.airingHistory.toJSON());
    for (const item of history) firstAirings.record(item, now);
    await this.#persist(next, firstAirings);
    this.state = next;
    this.airingHistory = firstAirings;
    this.airingHistoryDirty = false;
    this.checkpointDirty = false;
    this.lastCheckpointAt = now;
    await this.airingLog.importMany(history, now);
    return { revision: next.revision, effectiveAt, rewoundShows, backup: backup.dir };
  }

  #rotation(episodes, plan) {
    episodes=episodes.filter(ep=>!isFilmEpisode(ep));
    if(plan.episodeIds){const ids=new Set(plan.episodeIds);episodes=episodes.filter(ep=>ids.has(ep.id));}
    const readyShows = plan.enabledShows.filter(id => episodes.some(ep => ep.showId === id));
    return rotationIndex(episodes, { enabledShows: readyShows.length ? readyShows : plan.enabledShows, episodesPerShow: plan.episodesPerShow, startEpisodes:plan.startEpisodes });
  }

  #rotationHistory(episodes, now) {
    const rotation = this.#rotation(episodes, this.state);
    const items = [];
    // Rotation is periodic, so only recent airings are needed to continue each show.
    for (let cursor = Math.max(this.state.epoch, now - HISTORY_LOOKBACK); cursor <= now;) {
      const { current, upcoming } = scheduleIndexedAt(rotation, this.state.epoch, cursor, MAX_SCHEDULE_COUNT);
      const previous = items.at(-1);
      const page = [current, ...upcoming].filter(item => item.start <= now &&
        (!previous || item.start >= previous.end));
      items.push(...page);
      const next = upcoming.at(-1).end + BUMPER_SECONDS * 1000 + 1;
      if (next <= cursor) throw new RangeError('Rotation history did not advance');
      cursor = next;
    }
    return items.slice(-HISTORY_KEEP);
  }

  #daypartEpisodes(episodes, plan) {
    const ids=plan.episodeIds?new Set(plan.episodeIds):null;
    return episodes.filter(ep => !isFilmEpisode(ep) && plan.enabledShows.includes(ep.showId) && (!ids || ids.has(ep.id)) &&
      eligibleDaypartEpisode(ep));
  }

  #daypartStandby(episodes, selected) {
    return selected.length > 0 && selected.every(ep => ep.showId === 'over-garden-wall')
      ? episodes.filter(ep => !isFilmEpisode(ep) && ep.showId !== 'over-garden-wall' && eligibleDaypartEpisode(ep))
      : [];
  }

  #daypartOptions(episodes, plan) {
    const selected = this.#daypartEpisodes(episodes, plan);
    const films = episodes.filter(isFilmEpisode);
    if(!selected.length && !films.length)this.#emptyError();
    const standbyEpisodes = this.#daypartStandby(episodes, selected);
    const epoch=plan.epoch??plan.effectiveAt,timeZone=plan.timeZone||this.timeZone;
    return { episodes: selected, standbyEpisodes, epoch, timeZone, startEpisodes: plan.startEpisodes ?? {},
      history: plan.daypartHistory ?? [], progressSeed: plan.daypartSeed ?? null, films,
      specialDays: this.specialDays, rewindAt: plan.rewindAt };
  }

  #dailyScheduler(episodes, plan, caches = this.dailyCaches, wakeTime) {
    const options = this.#daypartOptions(episodes, plan);
    const { episodes: selected, films, standbyEpisodes, epoch, timeZone } = options;
    const signature = list => list.map(ep=>[ep.id,ep.duration,ep.season,ep.episode,ep.number,ep.title,ep.showTitle]);
    const key=JSON.stringify([epoch,plan.revision,timeZone,plan.startEpisodes,plan.rewindAt,signature(selected),signature(standbyEpisodes),signature(films)]);
    let scheduler=caches.get(key);
    if(!scheduler){
      const checkpoint = plan.daypartCheckpoint;
      scheduler = new DaypartScheduler({ ...options, checkpoint });
      if (checkpoint?.schema === DAYPART_SCHEDULE_VERSION && !scheduler.checkpointRestored) {
        const now = wakeTime ?? this.now();
        const checkpointHasFilms = [...(checkpoint.history ?? []), ...(checkpoint.items ?? [])].some(isFilmEpisode);
        const previous = restorePreviousGrid({ ...options, checkpoint, films: checkpointHasFilms ? films : [], specialDays: null });
        // Advance the verified old grid through the restart, including its on-air item.
        const aired = previous ? previous.airingsThrough(now) : savedAiringsThrough(checkpoint, now);
        const history = aired.slice(-HISTORY_KEEP);
        const beforeHistory = history.length ? history[0].start - 1 : now;
        const seed = previous ? previous.progressThrough(beforeHistory) : Object.fromEntries(
          Object.entries({ ...checkpoint.state?.progress, ...checkpoint.priorProgress }).filter(([, item]) => item?.start <= beforeHistory),
        );
        const resumeAt = Math.max(epoch, now + 1, history.at(-1)?.end ?? epoch);
        scheduler = new DaypartScheduler({ ...options, checkpoint: null, history, resumeAt,
          progressSeed: { ...plan.daypartSeed, ...seed } });
      }
      caches.set(key,scheduler);
      if(caches.size>4)caches.delete(caches.keys().next().value);
    }
    return scheduler;
  }

  #scheduleFor(episodes,plan,now,count,caches=this.dailyCaches){
    if(plan.mode!=='dayparts'){
      const rotation=this.#rotation(episodes,plan);if(!rotation.length)this.#emptyError();
      return scheduleIndexedAt(rotation,plan.epoch??plan.effectiveAt,now,count);
    }
    const scheduler = this.#dailyScheduler(episodes, plan, caches);
    const result=scheduler.at(now,count);
    if (caches === this.dailyCaches && plan === this.state && Math.abs(now - this.now()) < 1000 &&
        (!plan.daypartCheckpoint || scheduler.resumeAt > plan.daypartCheckpoint.resumeAt || now - this.lastCheckpointAt >= 60_000)) {
      plan.daypartCheckpoint = scheduler.checkpoint(now);
      if (plan.daypartHistory?.length) delete plan.daypartHistory;
      this.lastCheckpointAt = now;
      this.checkpointDirty = true;
    }
    return result;
  }

  #emptyError() {
    const error = new Error('No healthy ready episodes are available');
    error.code = 'EMPTY_LIBRARY';
    error.status = 503;
    throw error;
  }

  getSchedule(options) {
    return this.#serialize(() => this.#getSchedule(options));
  }

  async #getSchedule({ count = 8, now = this.now(), hours } = {}) {
    if (!this.state) throw new Error('ChannelManager.init() must be called first');
    if (!Number.isFinite(now)) throw new TypeError('now must be finite');
    if (hours !== undefined) {
      if (!Number.isFinite(hours) || hours < 1 || hours > MAX_PROGRAMME_HOURS) throw new RangeError('Invalid programme range');
      count = MAX_SCHEDULE_COUNT;
    }
    const { episodes, counts } = await this.#refreshAvailability();
    await this.#migrateDayparts(episodes, this.now());
    await this.#activatePending(Math.min(now, this.now()));
    const active = this.state.pending && now >= this.state.pending.effectiveAt ? this.state.pending : this.state;
    let result = this.#scheduleFor(episodes,active,now,count);
    const queued = this.state.pending && now < this.state.pending.effectiveAt ? this.state.pending : null;
    if (queued && result.current && result.current.end > queued.effectiveAt) {
      // The old plan cannot finish this airing before the announced switch, so it
      // must not start: hold the previous airing's interstitial until the boundary.
      let prior = null;
      try { prior = this.#scheduleFor(episodes, active, result.current.start - 1, 1).current; } catch { /* nothing before */ }
      if (prior && prior.end <= now) {
        result = { ...result, current: prior, upcoming: [], phase: 'bumper', offset: (now - prior.start) / 1000 };
      }
    }
    if(Math.abs(now-this.now())<1000){
      const previousCurrentExists = this.lastCurrent && episodes.some(ep => identity(ep) === this.lastCurrent);
      if (this.lastCurrent && !previousCurrentExists) {
        this.logger?.warn?.(`Current episode ${this.lastCurrent} is no longer ready; continuing with a healthy episode.`);
      }
      this.lastCurrent = result.current ? identity(result.current) : null;
    }
    const out = { ...result, revision: active.revision, mode: active.mode,timeZone:active.timeZone||this.timeZone, pending: planSnapshot(this.state,counts).pending };
    if(this.specialDays&&active.mode==='dayparts')out.specials=this.specialDays.status(now,out.timeZone);

    if (this.state.pending && now < this.state.pending.effectiveAt) {
      // Keep the active entry intact, then forecast the queued plan from its
      // exact effective boundary; never label old-cycle episodes past it.
      const boundary = this.state.pending.effectiveAt;
      const oldItems = [result.current, ...result.upcoming].filter(Boolean);
      const before = oldItems.filter(item => item.start < boundary && item.end <= boundary);
      const futureCount = Math.max(0, Math.min(MAX_SCHEDULE_COUNT, Math.trunc(count)) - before.length);
      if (futureCount > 0) {
        const future = this.#scheduleFor(episodes,this.state.pending,boundary,futureCount);
        before.push(...[future.current, ...future.upcoming].filter(item => item && item.start >= boundary).slice(0, futureCount));
      }
      out.upcoming = before.filter(item => item.start > now);
    }
    if (hours !== undefined) {
      const until = now + hours * 3_600_000;
      let last = out.upcoming.at(-1) || out.current;
      // Short episodes can put a week's end beyond the first page. Seeking
      // a separate scheduler keeps the live cursor and pending plan intact.
      const forecastCaches = new Map();
      while (last) {
        const pending = this.state.pending;
        const precedingPlan = pending && last.start >= pending.effectiveAt ? pending : this.state;
        const nextStart = precedingPlan.mode === 'dayparts'
          ? nextDaypartSlot(last.end, precedingPlan.timeZone)
          : last.end + BUMPER_SECONDS * 1000;
        const switchAt = pending && precedingPlan !== pending ? pending.effectiveAt : Infinity;
        if (Math.min(nextStart, switchAt) >= until) break;
        const plan = nextStart >= switchAt ? pending : precedingPlan;
        // Rotation probes inside the slot to avoid fractional-frame rounding.
        const probe = plan.mode === 'dayparts' ? Math.max(last.start, plan.epoch ?? plan.effectiveAt) :
          Math.min(nextStart, switchAt) + 1;
        const page = this.#scheduleFor(episodes, plan, probe, MAX_SCHEDULE_COUNT, forecastCaches);
        let more = [page.current, ...page.upcoming].filter(ep => ep.start > last.start &&
          (plan === pending || !pending || ep.end <= pending.effectiveAt));
        if (!more.length && pending && plan !== pending) {
          // The next old-plan airing would be cut by the switch; continue from the boundary.
          const next = this.#scheduleFor(episodes, pending, pending.effectiveAt, MAX_SCHEDULE_COUNT, forecastCaches);
          more = [next.current, ...next.upcoming].filter(ep => ep.start >= pending.effectiveAt && ep.start > last.start);
        }
        if (!more.length) throw new Error('Programme forecast did not advance');
        out.upcoming.push(...more);
        last = more.at(-1);
      }
      out.upcoming = out.upcoming.filter(ep => ep.start < until);
    }
    if(this.checkpointDirty){this.checkpointDirty=false;if(!await this.#persistSoft())this.checkpointDirty=true;}
    return out;
  }

  annotateAirings(schedule) {
    return { ...schedule, ...this.airingHistory.annotate(schedule.current, schedule.upcoming) };
  }

  /** Earliest start ever recorded for an episode, or undefined if unknown. */
  firstAiredAt(item) {
    return this.airingHistory.firstAiredAt(item);
  }

  annotateArchive(entries) {
    return this.airingHistory.annotate(null, entries).upcoming;
  }

  /** Aired items that overlap the half-open window [from, until), for the archive. */
  archiveEntries(from, until) {
    return this.airingLog.between(from, until);
  }

  /** Aired items (started by `now`) from the persisted airing log. */
  airings(now = this.now()) {
    return this.airingLog.airings(now);
  }

  recordAiring(item) {
    return this.#serialize(() => this.#recordAiring(item));
  }

  async #recordAiring(item) {
    const now = this.now();
    if (this.airingHistory.record(item, now)) this.airingHistoryDirty = true;
    await this.airingLog.record(item, now);
    if (!this.airingHistoryDirty) return;
    this.airingHistoryDirty = false;
    if (!await this.#persistSoft()) this.airingHistoryDirty = true;
  }
  async close(){await this.operations;await this.saveChain;}
}
