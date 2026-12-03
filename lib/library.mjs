import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SHOWS, matchesShowFolder, releasePathParts, seasonHint, seriesEpisode } from './catalogue.mjs';
import { FILMS, FILM_BY_ID, matchFilm } from './films.mjs';
import { isHomeArchiveRelease, parseArchiveEpisode } from './pokemon-episodes.mjs';
import { audioTrackLanguage, selectAudioTrack } from './audio-language.mjs';
import { audioForRelease, filmEnglishSidecar } from './audio-releases.mjs';
import { getReleaseOverrides, stripLocalReleaseTail } from './release-overrides.mjs';
import { cleanEmbeddedTitle } from '../public/titles.js';

const execFileAsync = promisify(execFile);
const VIDEO_EXT = new Set(['.avi', '.mkv', '.mp4', '.m4v', '.mov', '.webm']);
const SIDECAR_EXT = new Set(['.mka', '.ac3', '.eac3', '.dts', '.aac', '.m4a', '.flac', '.mp3', '.wav']);
const AUDIO_LABEL = /^(?:(en|eng|english)|(ru|rus|russian|русский))(?:[ ._-]+(?:sound|audio))?$/iu;
const AUDIO_SUFFIX = /[ ._-]+(en|eng|english|ru|rus|russian)[ ._-]*$/i;
const MIN_FILM_SECONDS = 40 * 60;
const FILM_ERROR_PREFIX = 'movies:';
const RECLASSIFIED_SHOWS = new Set(['pokemon', 'sailor-moon', 'twin-peaks', 'skins', 'euphoria', 'cardcaptor-sakura', 'lain', 'ugly-betty']);
const NON_SERIES_DIR = /(?:^|[\\/])(?:_clips|screens)(?:[\\/]|$)/i;
const preferredAudio = new Map([...SHOWS, ...FILMS].map(({ id, audio }) => [id, audio]));
const validPath = p => typeof p === 'string' && p.length > 0;
const keyFor = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
const canonical = p => path.resolve(p).toLowerCase();
const inRoot = (file, root) => { const rel = path.relative(canonical(root), canonical(file)); return !rel.startsWith('..') && !path.isAbsolute(rel); };
const relativeMediaPath = (root, file) => path.relative(root, file).split(path.sep).join('/');
const episodeKey = ep => ep.kind === 'film' || ep.film ? null : `${ep.showId ?? ep.show?.id}/${ep.season}/${ep.episode}`;
const fingerprint = ep => `${ep.size}:${ep.mtime}|${(ep.audio ?? []).filter(a => a.externalFile).map(a => `${canonical(a.externalFile)}:${a.size}:${a.mtime}`).sort().join('|')}`;

function seriesFilm(relative) {
  if (!/daria|дарья|is[ ._-]it[ ._-](?:fall|college)/i.test(relative)) return null;
  const film = matchFilm(relative);
  return film?.id.startsWith('film-daria-') ? film : null;
}

function filmMediaPath(relative) {
  return VIDEO_EXT.has(path.extname(relative).toLowerCase()) &&
    !/\.(?:part|partial|tmp|incomplete)(?:\.|$)/i.test(relative);
}

function filmFromErrorKey(key) {
  return key.startsWith(FILM_ERROR_PREFIX) ? matchFilm(key.slice(FILM_ERROR_PREFIX.length)) : seriesFilm(key);
}

function showForMediaPath(relativePath) {
  const { folders, prefix } = releasePathParts(relativePath);
  const releases = [...folders].reverse().concat(prefix);
  for (const release of releases) {
    const show = SHOWS.find(item => matchesShowFolder(item, release));
    if (!show) continue;
    if (show.id === 'skins' && releases.some(part => /\bskins[\s._([\]-]*usa?\b/i.test(part))) return null;
    return show;
  }
  return null;
}

function parseShowEpisode(show, relative) {
  const filename = path.basename(relative);
  if (show.id === 'pokemon' && isHomeArchiveRelease(relative)) return parseArchiveEpisode(filename, relative);
  const standard = parseEpisode(filename, relative, { requireSeason: show.id === 'euphoria' });
  const parsed = seriesEpisode(show.id, relative) ?? standard;
  if (!parsed) return null;
  parsed.title ??= standard?.title ?? `Episode ${parsed.episode}`;
  parsed.season = seasonHint(show.id, relative) ?? parsed.season;
  return parsed;
}

export function parseEpisode(filename, relativePath = '', { requireSeason = false } = {}) {
  const full = `${relativePath}/${filename}`.replaceAll('\\', '/');
  const seasonDir = full.match(/(?:^|\/)(?:season|series|s)[ ._-]*(\d{1,2})(?=[ ._-]|\/|$)/i)
    || full.match(/(?:^|\/)(\d{1,2})[ ._-]*сезон(?=\s|\/|$)/i)
    || relativePath.replaceAll('\\', '/').split('/').reverse()
      .filter(part => !VIDEO_EXT.has(path.extname(part).toLowerCase()))
      .map(part => part.match(/(?:^|[ ._(-])S(\d{1,2})(?=[ ._)-]|$)/i)).find(Boolean);
  const basename = path.basename(filename, path.extname(filename));
  let m = basename.match(/(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(?:p)?[ ._-]*(\d{1,3})(?:\b|[^0-9])/i)
    || basename.match(/(?:^|[^0-9])(\d{1,2})x(\d{1,3})(?:\b|[^0-9])/i)
    || basename.match(/(?:episode|ep|episod(?:e|io)?)[ ._-]*(\d{1,3})(?:\b|[^0-9])/i)
    || basename.match(/^\s*(\d{1,3})(?=[ ._-]|$)/)
    || basename.match(/[-.]\s*(\d{1,3})(?=[ ._-]|$)/);
  let season = 1, episode;
  if (m) {
    if (m.length >= 3 && m[2] !== undefined) { season = Number(m[1]); episode = Number(m[2]); }
    else episode = Number(m[1]);
  } else {
    m = basename.match(/(?:^|[^0-9])(\d{1,3})(?:\s*(?:v\d+|\[[^\]]*\]))?$/i);
    if (m) episode = Number(m[1]);
  }
  if (!m || !Number.isInteger(episode) || episode < 1) return null;
  if (seasonDir && m[2] === undefined) season = Number(seasonDir[1]);
  if (requireSeason && (season < 1 || (m[2] === undefined && !seasonDir))) return null;
  if (!Number.isInteger(season) || season < 1) season = 1;
  let title = basename
    .replace(/^\s*\d{1,3}(?:\s*-\s*\d{1,3})+[ ._-]*/, '')
    .replace(/^\s*\d{1,3}[ ._-]+/, '')
    .replace(/^\s*\d{1,3}[ ._-]+/, '')
    .replace(/[-.]\s*\d{1,3}(?=[ ._-]|$)/, ' ')
    .replace(/\bS\d{1,2}[ ._-]*E(?:P)?[ ._-]*\d{1,3}\b/i, '')
    .replace(/\b\d{1,2}x\d{1,3}\b/i, '')
    .replace(/\b(?:episode|ep)[ ._-]*\d{1,3}\b/i, '')
    .replace(/\b\d{1,3}\s*$/,'')
    .replace(/[._-]+/g, ' ').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b(?:DVDRip|BDRip|WEB[- ]?DL|1080p|720p|480p|x264|x265|H\.?264|H\.?265)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  return { season, episode, title: title || `Episode ${episode}` };
}

export function safeEpisodeId(showId, relativePath) {
  const slug = String(relativePath).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, Math.min(52,80-showId.length-14)) || 'episode';
  const hash = keyFor(`${showId}/${relativePath}`).slice(0, 12);
  return `${showId}-${slug}-${hash}`.slice(0, 80).replace(/-+$/g, '');
}

export function validMedia(raw) {
  const streams = Array.isArray(raw?.streams) ? raw.streams : [];
  const duration = Number(raw?.format?.duration ?? raw?.duration);
  if (!(Number.isFinite(duration) && duration > 0)) return null;
  const video = streams.some(s => s?.codec_type === 'video' && Number(s.width) > 0 && Number(s.height) > 0);
  if (!video) return null;
  const audio = streams.filter(s => s?.codec_type === 'audio').map((s, index) => ({
    index,
    streamIndex: Number.isInteger(Number(s.index)) ? Number(s.index) : index,
    language: String(s.tags?.language ?? s.tags?.LANGUAGE ?? ''),
    title: String(s.tags?.title ?? s.tags?.TITLE ?? ''),
  }));
  if (!audio.length) return null;
  audio.sort((a, b) => Number(/^rus/i.test(b.language)) - Number(/^rus/i.test(a.language)));
  const videoStream = streams.find(s => s?.codec_type === 'video');
  const videoTitle = videoStream?.tags?.title ?? videoStream?.tags?.TITLE;
  const embeddedTitles = [raw?.format?.tags?.title, raw?.format?.tags?.TITLE, videoTitle]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  return { duration, audio, audioTracks: audio.length, titleInspected: true, ...(embeddedTitles.length ? { embeddedTitles } : {}) };
}

export function playbackEpisode(ep) {
  const audioLanguage = preferredAudio.get(ep.filmId ?? ep.showId) ?? 'rus';
  const audio = ep.audio ? audioForRelease(ep.file, ep.audio) : ep.audio;
  if (!audio?.length) return { ...ep, audio, audioLanguage };

  const { index, fallback } = selectAudioTrack(audio, audioLanguage);
  if (index > 0) audio.unshift(...audio.splice(index, 1));
  return { ...ep, audio, audioLanguage, audioFallback: fallback };
}

export class LibraryManager {
  constructor({ root, libraryRoot, extraLibraryRoots = [], filmLibraryRoot, ffprobe, logger = console, stabilityMs = 30000, probe, excludedSeasons = {}, verifiedMediaFile, mediaExclusionsFile } = {}) {
    if (!validPath(root) || !validPath(libraryRoot)) throw new TypeError('root and libraryRoot are required');
    this.root = path.resolve(root);
    this.libraryRoot = path.resolve(libraryRoot);
    this.libraryRoots = [this.libraryRoot, ...extraLibraryRoots.filter(validPath).map(dir => path.resolve(dir))]
      .filter((dir, index, roots) => roots.findIndex(other => canonical(other) === canonical(dir)) === index);
    this.seriesSources = [];
    this.filmLibraryRoot = validPath(filmLibraryRoot) ? path.resolve(filmLibraryRoot) : null;
    this.file = path.join(this.root, 'data', 'catalogue.json');
    this.backupFile = `${this.file}.bak`;
    this.verifiedMediaFile = validPath(verifiedMediaFile) ? path.resolve(verifiedMediaFile) : path.join(this.root, 'data', 'verified-media.json');
    this.mediaExclusionsFile = validPath(mediaExclusionsFile) ? path.resolve(mediaExclusionsFile) : path.join(this.root, 'data', 'media-exclusions.json');
    this.mediaExclusions = [];
    this.catalogueLoadFailed = false;
    this.failedFp = {};
    this.readyIndexCache = null;
    this.incompleteDirs = [];
    this.ffprobe = ffprobe;
    this.logger = logger;
    this.stabilityMs = Math.max(0, Number(stabilityMs) || 0);
    this.probeFn = probe;
    this.excludedSeasons = new Map(Object.entries(excludedSeasons).map(([showId, seasons]) => [showId, new Set((Array.isArray(seasons) ? seasons : [seasons]).map(Number).filter(Number.isInteger))]));
    this.state = { version: 1, revision: 0, episodes: [], observations: {}, approvals: {}, errors: {}, excludedCounts: {}, scan: { status: 'idle' }, importedLegacy: false };
    this.initialized = false;
    this.scanJob = null;
    this.activeScan = null;
    this.mutation = Promise.resolve();
    this.sourceAvailable = false;
    this.sourceValidated = false;
    this.filmSourceAvailable = false;
    this.filmSourceValidated = false;
    this.closed = false;
    this.probeChildren = new Set();
  }

  async resolveSeriesSources() {
    const sources = await Promise.all(this.libraryRoots.map(async (root, priority) => {
      if (NON_SERIES_DIR.test(root)) return null;
      let realRoot = null;
      let error = null;
      try { realRoot = await realpath(root); } catch (err) { error = err.message; }
      return { root, realRoot, priority, error };
    }));
    const resolved = new Set();
    return sources.filter(source => {
      if (!source) return false;
      if (!source.realRoot) return true;
      const identity = canonical(source.realRoot);
      if (resolved.has(identity) || NON_SERIES_DIR.test(source.realRoot)) return false;
      resolved.add(identity);
      return true;
    });
  }

  seriesSourceFor(file) {
    if (!validPath(file)) return null;
    let match = null;
    let specificity = -1;
    for (const source of this.seriesSources) {
      const root = source.realRoot && inRoot(file, source.realRoot) ? source.realRoot : source.root;
      if (root.length > specificity && inRoot(file, root)) {
        match = source;
        specificity = root.length;
      }
    }
    return match;
  }

  episodeSourcePriorities(episodes) {
    const priorities = new Map();
    for (const ep of episodes) {
      const key = episodeKey(ep);
      const sourcePriority = key && this.seriesSourceFor(ep.file)?.priority;
      if (sourcePriority == null) continue;
      const quality = ep.show?.id === 'ugly-betty' && /(?:^|[ ._-])720p(?:$|[ ._-])/i.test(ep.file) ? 1 : 0;
      const previous = priorities.get(key);
      if (!previous || sourcePriority < previous.sourcePriority ||
        (sourcePriority === previous.sourcePriority && ep.show?.id === 'ugly-betty' &&
          (quality > previous.quality || (quality === previous.quality && canonical(ep.file) < canonical(previous.file))))) {
        priorities.set(key, { sourcePriority, quality, file: ep.file, showId: ep.show?.id });
      }
    }
    return priorities;
  }

  isPreferredEpisodeSource(ep, priorities) {
    const preference = priorities.get(episodeKey(ep));
    if (!preference) return true;
    if (this.seriesSourceFor(ep.file)?.priority !== preference.sourcePriority) return false;
    return preference.showId !== 'ugly-betty' || canonical(ep.file) === canonical(preference.file);
  }

  seriesIdPath(file, source, relative) {
    const mainRoot = this.seriesSources.find(entry => entry.priority === 0)?.realRoot ?? this.libraryRoot;
    return inRoot(file, mainRoot) ? relativeMediaPath(mainRoot, file) : `series:${keyFor(canonical(source.root))}/${relative}`;
  }

  async init() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const load = async file => {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (!(parsed && Array.isArray(parsed.episodes) && parsed.approvals && parsed.observations)) throw new Error('catalogue has an unexpected shape');
      return parsed;
    };
    let parsed = null, mainError = null, backupExists = false;
    try { parsed = await load(this.file); } catch (err) { mainError = err; }
    if (!parsed && (mainError.code !== 'ENOENT' || (backupExists = await readFile(this.backupFile).then(() => true, () => false)))) {
      if (mainError.code !== 'ENOENT') this.logger.error?.(`Catalogue file is malformed; trying the last known good backup: ${mainError.message}`);
      try { parsed = await load(this.backupFile); this.logger.error?.('Catalogue recovered from the last known good backup'); }
      catch (err) { if (err.code !== 'ENOENT' || mainError.code !== 'ENOENT') this.logger.error?.(`Catalogue backup is unusable; starting an empty index: ${err.message}`); }
    }
    this.catalogueLoadFailed = !parsed && (mainError.code !== 'ENOENT' || backupExists);
    if (parsed) this.state = { ...this.state, ...parsed, episodes: parsed.episodes, approvals: parsed.approvals, observations: parsed.observations };
    this.failedFp = this.state.failedFingerprints ?? {};
    if (!this.state.importedLegacy) await this.importLegacy();
    await this.validateSavedSources();
    await this.importVerifiedMedia();
    await this.loadMediaExclusions();
    this.initialized = true;
    return this;
  }

  async loadMediaExclusions() {
    let manifest;
    try { manifest = JSON.parse(await readFile(this.mediaExclusionsFile, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') { this.mediaExclusions = []; return; }
      throw error;
    }
    if (manifest?.version !== 1 || !Array.isArray(manifest.exclusions)) throw new Error('media exclusions manifest has an unexpected shape');
    this.mediaExclusions = manifest.exclusions.flatMap(entry => {
      const sourcePath = typeof entry?.path === 'string' ? path.posix.normalize(entry.path.replaceAll('\\', '/').replace(/^\.\/+/, '')) : '';
      const show = SHOWS.find(item => item.id === entry?.showId);
      const size = Number(entry?.size), mtimeMs = Number(entry?.mtimeMs);
      const season = Number(entry?.season), episode = Number(entry?.episode);
      if (!sourcePath || sourcePath === '.' || sourcePath === '..' || sourcePath.startsWith('../') || path.posix.isAbsolute(sourcePath) || path.win32.isAbsolute(sourcePath) ||
        !show || !Number.isInteger(season) || season < 1 || season > show.maxSeason || !Number.isInteger(episode) || episode < 1 ||
        !Number.isSafeInteger(size) || size < 0 || !Number.isFinite(mtimeMs)) return [];
      return [{ path: sourcePath.toLowerCase(), size, mtimeMs, showId: show.id, season, episode }];
    });
    this.readyIndexCache = null;
  }

  isMediaExcluded(ep) {
    if (!this.mediaExclusions.length || !validPath(ep?.file)) return false;
    const relative = path.relative(this.libraryRoot, path.resolve(ep.file)).split(path.sep).join('/');
    if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return false;
    const sourcePath = path.posix.normalize(relative).toLowerCase();
    return this.mediaExclusions.some(exclusion => exclusion.path === sourcePath && exclusion.size === Number(ep.size) &&
      exclusion.mtimeMs === Number(ep.mtime) && exclusion.showId === ep.showId && exclusion.season === Number(ep.season) &&
      exclusion.episode === Number(ep.episode));
  }

  async importVerifiedMedia() {
    const seeds = getReleaseOverrides().verifiedMediaSeeds;
    if (this.catalogueLoadFailed || !seeds.length) return;
    let manifest;
    try { manifest = JSON.parse(await readFile(this.verifiedMediaFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (manifest?.version !== 1 || !Array.isArray(manifest.episodes)) return;
    const accepted = [];
    for (const expected of seeds) {
      if (!validPath(expected?.relativePath)) continue;
      const showId = expected.showId;
      const season = Number(expected.season);
      const episodeNumber = Number(expected.episode);
      if (!Number.isInteger(season) || !Number.isInteger(episodeNumber)) continue;
      const seed = manifest.episodes.find(item =>
        item?.showId === showId && Number(item.season) === season && Number(item.episode) === episodeNumber &&
        item.relativePath === expected.relativePath && validPath(item.libraryRoot) &&
        canonical(this.libraryRoot) === canonical(item.libraryRoot));
      if (!seed) continue;
      const file = path.resolve(this.libraryRoot, ...seed.relativePath.split('/'));
      if (!validPath(seed.file) || canonical(file) !== canonical(seed.file)) continue;
      const source = this.seriesSourceFor(file);
      if (!source?.realRoot || !await this.isCurrentFile(file, seed.size, seed.mtime, source.realRoot)) continue;
      const relative = relativeMediaPath(source.realRoot, file);
      const show = showForMediaPath(relative);
      const parsed = show && parseShowEpisode(show, relative);
      if (show?.id !== showId || parsed?.season !== season || parsed?.episode !== episodeNumber || !this.isEligible({ showId: show.id, season: parsed.season })) continue;

      const idPath = this.seriesIdPath(file, source, relative);
      const id = safeEpisodeId(show.id, idPath);
      if (seed.id !== id || !Number.isFinite(Number(seed.duration)) || Number(seed.duration) <= 0 ||
        !Array.isArray(seed.audio) || seed.audio.length < 1 || Number(seed.audioTracks) !== seed.audio.length) continue;
      const observation = seed.observation;
      const approval = `${seed.size}:${seed.mtime}|`;
      const firstSeenAt = Number(observation?.firstSeenAt);
      const lastSeenAt = Number(observation?.lastSeenAt);
      const approvedAt = Number(seed.approvedAt);
      if (seed.approval !== approval || Number(observation?.count) < 2 || observation?.fingerprint !== approval ||
        Number(observation?.size) !== Number(seed.size) || Number(observation?.mtime) !== Number(seed.mtime) ||
        !Number.isFinite(firstSeenAt) || !Number.isFinite(lastSeenAt) || !Number.isFinite(approvedAt) ||
        lastSeenAt - firstSeenAt < this.stabilityMs || approvedAt < lastSeenAt ||
        seed.titleInspected !== true || seed.evidence?.fullDecode?.xerror !== true || seed.evidence?.fullDecode?.exitCode !== 0) continue;

      let rawProbe;
      try { rawProbe = await this.probeOne(file); } catch { continue; }
      if (!await this.isCurrentFile(file, seed.size, seed.mtime, source.realRoot)) continue;
      const metadata = validMedia(rawProbe);
      const video = rawProbe?.streams?.find(stream => stream?.codec_type === 'video');
      if (!metadata || Math.abs(metadata.duration - Number(seed.duration)) > 0.25 ||
        metadata.audioTracks !== Number(seed.audioTracks) || video?.width !== Number(seed.video?.width) ||
        video?.height !== Number(seed.video?.height) ||
        JSON.stringify(metadata.audio) !== JSON.stringify(seed.audio)) continue;

      const episode = {
        id, file, size: Number(seed.size), mtime: Number(seed.mtime), duration: metadata.duration,
        audioTracks: metadata.audioTracks, audio: metadata.audio, showId: show.id, showTitle: show.title,
        season, episode: episodeNumber, number: episodeNumber, title: String(seed.title || parsed.title),
        metadataValid: true, titleInspected: true, legacyTrusted: false,
      };
      if (fingerprint(episode) !== approval) continue;
      accepted.push({ episode, observation: structuredClone(observation), approval });
    }
    if (!accepted.length) return;

    const merge = accepted.filter(item => {
      const current = this.state.episodes.find(episode => episode.id === item.episode.id);
      return !current || (canonical(current.file) === canonical(item.episode.file) &&
        fingerprint(current) === item.approval && current.metadataValid !== false);
    });
    const needsCommit = merge.some(item => {
      const current = this.state.episodes.find(episode => episode.id === item.episode.id);
      const observation = this.state.observations[item.episode.id];
      return !current || this.state.approvals[item.episode.id] !== item.approval || !observation ||
        observation.fingerprint !== item.approval || observation.count < 2 ||
        observation.lastSeenAt - observation.firstSeenAt < this.stabilityMs;
    });
    if (!needsCommit) return;

    await this.commit(draft => {
      for (const item of merge) {
        const index = draft.episodes.findIndex(episode => episode.id === item.episode.id);
        if (index < 0) {
          draft.episodes.push(item.episode);
        }
        const currentObservation = draft.observations[item.episode.id];
        if (!currentObservation || currentObservation.fingerprint !== item.approval || currentObservation.count < 2 ||
          currentObservation.lastSeenAt - currentObservation.firstSeenAt < this.stabilityMs) {
          draft.observations[item.episode.id] = item.observation;
        }
        draft.approvals[item.episode.id] = item.approval;
      }
    });
  }

  async validateSavedSources() {
    const [sources, filmRoot] = await Promise.all([
      this.resolveSeriesSources(),
      this.filmLibraryRoot ? realpath(this.filmLibraryRoot).catch(() => null) : null,
    ]);
    this.seriesSources = sources;
    this.sourceAvailable = sources.some(source => source.realRoot);
    this.filmSourceAvailable = Boolean(filmRoot);
    const draft=structuredClone(this.state);
    let changed=false;
    for(const ep of draft.episodes){
      if (!this.isEligible(ep) && draft.approvals[ep.id]) { delete draft.approvals[ep.id]; changed = true; }
      const fromMovies = ep.kind === 'film' && ep.mediaRoot === 'films';
      const seriesSource = fromMovies ? null : this.seriesSourceFor(ep.file);
      const rootReal = fromMovies ? filmRoot : seriesSource?.realRoot;
      if (!fromMovies && validPath(ep.file) && (!seriesSource || NON_SERIES_DIR.test(ep.file))) {
        if (draft.approvals[ep.id] || ep.legacyTrusted || ep.metadataValid !== false) changed = true;
        delete draft.approvals[ep.id];
        ep.legacyTrusted = false;
        ep.metadataValid = false;
        continue;
      }
      if (!rootReal) continue;
      if (ep.kind === 'film' && validPath(ep.file)) {
        const relative = path.relative(rootReal, ep.file).split(path.sep).join('/');
        const match = ep.mediaRoot === 'films' ? matchFilm(relative) : seriesFilm(relative);
        if (match?.id !== ep.filmId || !filmMediaPath(relative)) {
          delete draft.approvals[ep.id];
          delete draft.observations[ep.id];
          ep.metadataValid = false;
          changed = true;
        }
      } else if (ep.showId === 'daria' && validPath(ep.file) && seriesFilm(path.relative(rootReal, ep.file))) {
        delete draft.approvals[ep.id];
        delete draft.observations[ep.id];
        ep.legacyTrusted = false;
        ep.metadataValid = false;
        changed = true;
      }
      if (RECLASSIFIED_SHOWS.has(ep.showId) && validPath(ep.file)) {
        const relative = relativeMediaPath(rootReal, ep.file);
        const show = showForMediaPath(relative);
        const parsed = show ? parseShowEpisode(show, relative) : null;
        if (show?.id !== ep.showId || !parsed || parsed.season !== Number(ep.season) || parsed.episode !== Number(ep.episode)) {
          const invalidated = Boolean(draft.approvals[ep.id] || draft.observations[ep.id] || ep.legacyTrusted || ep.metadataValid !== false);
          delete draft.approvals[ep.id];
          delete draft.observations[ep.id];
          ep.legacyTrusted = false;
          ep.metadataValid = false;
          if (invalidated) changed = true;
        }
      }
      let valid=await this.isCurrentFile(ep.file,ep.size,ep.mtime,rootReal);
      for(const audio of ep.audio??[])if(valid&&audio.externalFile)valid=await this.isCurrentFile(audio.externalFile,audio.size,audio.mtime,rootReal);
      if(!valid){delete draft.approvals[ep.id];ep.legacyTrusted=false;ep.metadataValid=false;changed=true;}
    }
    const priorities = this.episodeSourcePriorities(draft.episodes.filter(ep => this.isEligible(ep) && ep.metadataValid &&
      this.seriesSourceFor(ep.file)?.realRoot && !NON_SERIES_DIR.test(ep.file)));
    draft.episodes = draft.episodes.filter(ep => {
      if (this.isPreferredEpisodeSource(ep, priorities)) return true;
      delete draft.approvals[ep.id];
      delete draft.observations[ep.id];
      changed = true;
      return false;
    });
    if(changed){draft.revision++;await this.persist(draft);this.state=draft;}
    this.sourceValidated = this.sourceAvailable;
    this.filmSourceValidated = this.filmSourceAvailable;
  }

  async importLegacy() {
    let rows;
    try { rows = JSON.parse(await readFile(path.join(this.root, 'data', 'library.json'), 'utf8')); }
    catch (err) {
      if (err.code !== 'ENOENT') this.logger.error?.(`Legacy library could not be imported: ${err.message}`);
      return;
    }
    if (!Array.isArray(rows)) { this.logger.error?.('Legacy library is malformed (expected array); keeping current index'); return; }
    const show = SHOWS[0];
    const mapped = rows.filter(e => e && /^\d{3}$/.test(String(e.id)) && Number(e.number) >= 1 && Number(e.number) <= 130 && validPath(e.file))
      .map(e => ({ ...e, showId: show.id, showTitle: show.title, season: Math.ceil(Number(e.number) / 26), episode: ((Number(e.number) - 1) % 26) + 1, audio: Array.from({ length: Math.max(0, Number(e.audioTracks) || 0) }, (_, i) => ({ index: i, streamIndex: i, language: '', title: '' })), ready: true, legacyTrusted: true }));
    if (!mapped.length && rows.length) { this.logger.error?.('Legacy library contains no valid records; preserving current index'); return; }
    const draft = structuredClone(this.state);
    const ids = new Set(draft.episodes.map(e => e.id));
    const newRows = mapped.filter(e => !ids.has(e.id));
    draft.episodes.push(...newRows);
    for (const ep of newRows) draft.approvals[ep.id] = fingerprint(ep);
    draft.importedLegacy = true;
    draft.revision++;
    await this.persist(draft);
    this.state = draft;
  }

  // Writes a snapshot atomically (temp + rename) and keeps a last-known-good copy. Never touches memory.
  async persist(state = this.state) {
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ ...state, failedFingerprints: this.failedFp }, null, 2)}\n`, 'utf8');
      await rename(temp, this.file);
    } catch (err) { await unlink(temp).catch(() => {}); throw err; }
    await copyFile(this.file, this.backupFile).catch(err => this.logger.error?.(`Catalogue backup failed: ${err.message}`));
  }

  // Transactional update: mutate a deep copy, persist it, and only then publish it in memory.
  async commit(mutate) {
    const draft = structuredClone(this.state);
    const result = await mutate(draft);
    draft.revision = (this.state.revision ?? 0) + 1;
    await this.persist(draft);
    this.state = draft;
    return result;
  }

  serialize(fn) {
    const next = this.mutation.then(fn, fn);
    this.mutation = next.catch(() => {});
    return next;
  }

  sourceReady(ep) {
    return ep.kind === 'film' && ep.mediaRoot === 'films'
      ? this.filmSourceAvailable && this.filmSourceValidated
      : this.sourceAvailable && this.sourceValidated && Boolean(this.seriesSourceFor(ep.file)?.realRoot);
  }

  isReady(ep) {
    if (!this.isEligible(ep) || ep.unavailable || this.isMediaExcluded(ep)) return false;
    if (!this.sourceReady(ep)) return false;
    if (ep.legacyTrusted) return this.state.approvals[ep.id] === fingerprint(ep);
    const observation = this.state.observations[ep.id];
    return Boolean(ep.metadataValid && observation?.count >= 2 && observation.lastSeenAt - observation.firstSeenAt >= this.stabilityMs && this.state.approvals[ep.id] === fingerprint(ep));
  }

  getEpisodes({ readyOnly = true } = {}) {
    return this.state.episodes.filter(ep => !readyOnly || this.isReady(ep)).map(playbackEpisode);
  }

  getEpisode(id) { const ep = this.state.episodes.find(e => e.id === id); return ep ? playbackEpisode(ep) : undefined; }

  // Cheap lookup of a ready episode by id. The index is rebuilt only when the catalogue snapshot or source availability changes.
  getReadyEpisode(id) {
    const key = this.state;
    const c = this.readyIndexCache;
    if (!c || c.state !== key || c.seriesSources !== this.seriesSources || c.available !== this.sourceAvailable || c.validated !== this.sourceValidated || c.filmsAvailable !== this.filmSourceAvailable || c.filmsValidated !== this.filmSourceValidated) {
      const map = new Map();
      for (const ep of this.state.episodes) if (this.isReady(ep)) map.set(ep.id, ep);
      this.readyIndexCache = { state: key, seriesSources: this.seriesSources, available: this.sourceAvailable, validated: this.sourceValidated, filmsAvailable: this.filmSourceAvailable, filmsValidated: this.filmSourceValidated, map };
    }
    const ep = this.readyIndexCache.map.get(id);
    return ep ? playbackEpisode(ep) : undefined;
  }

  isEligible(ep) {
    if (ep?.kind === 'film') {
      return ep.filmId === ep.showId && Object.hasOwn(FILM_BY_ID, ep.filmId) &&
        Number.isFinite(ep.duration) && ep.duration >= MIN_FILM_SECONDS;
    }
    const show = SHOWS.find(item => item.id === ep?.showId);
    if (!show || !Number.isInteger(Number(ep.season)) || Number(ep.season) < 1 || Number(ep.season) > show.maxSeason) return false;
    if (this.excludedSeasons.get(ep.showId)?.has(Number(ep.season))) return false;
    return true;
  }

  publicSummary() {
    const shows = SHOWS.map(show => {
      const showEpisodes = this.state.episodes.filter(e => e.showId === show.id);
      const episodes = showEpisodes.filter(e => this.isEligible(e));
      const excludedCount = Math.max(showEpisodes.length - episodes.length, Number(this.state.excludedCounts?.[show.id]) || 0);
      const readyCount = episodes.filter(e => this.isReady(e)).length;
      const stableCount = episodes.filter(e => e.legacyTrusted ? this.isReady(e) : this.sourceReady(e) && e.metadataValid && !e.unavailable && !this.isMediaExcluded(e) && this.isStable(e)).length;
      const errorCount = Object.keys(this.state.errors ?? {}).filter(rel => matchesShowFolder(show, rel)).length;
      return { id: show.id, title: show.title, status: !this.sourceAvailable && (this.state.scan.status === 'unavailable' || this.state.scan.seriesUnavailable) ? 'unavailable' : episodes.length ? (readyCount ? 'ready' : 'pending') : 'empty', discoveredCount: episodes.length, excludedCount, readyCount, stableCount, canApprove: !this.activeScan && episodes.length > 0 && stableCount === episodes.length && readyCount < episodes.length, errorCount, ...(show.id === 'totally-spies' ? { enabled: true } : {}) };
    });
    const episodes = this.state.episodes.filter(e => this.isEligible(e));
    const filmErrors = Object.keys(this.state.errors ?? {}).map(filmFromErrorKey).filter(Boolean);
    const films = FILMS.map(({ id, title, originalTitle, year, tags, holidayWindow }) => {
      const copies = episodes.filter(ep => ep.kind === 'film' && ep.filmId === id);
      const readyCount = copies.filter(ep => this.isReady(ep)).length;
      const stableCount = copies.filter(ep => this.sourceReady(ep) && ep.metadataValid && !ep.unavailable && !this.isMediaExcluded(ep) && this.isStable(ep)).length;
      const available = this.filmSourceAvailable || (id.startsWith('film-daria-') && this.sourceAvailable);
      const status = readyCount ? 'ready' : !available ? 'unavailable' : copies.length ? 'pending' : 'empty';
      return { id, title, originalTitle, year, tags, ...(holidayWindow ? { holidayWindow } : {}), kind: 'film', status,
        discoveredCount: copies.length, readyCount, stableCount,
        canApprove: !this.activeScan && stableCount > 0 && stableCount > readyCount,
        errorCount: filmErrors.filter(film => film.id === id).length };
    });
    return { shows, films, totals: { discoveredCount: episodes.length, readyCount: episodes.filter(e => this.isReady(e)).length }, scan: { ...(this.activeScan?this.scanJob:this.state.scan) }, revision: this.state.revision };
  }

  scan({force=false}={}) {
    if (this.closed) return { ...(this.scanJob ?? { status: 'cancelled' }), status: 'cancelled' };
    if (this.activeScan) return { ...this.scanJob };
    this.scanJob = { id: `${Date.now().toString(36)}-${keyFor(Math.random()).slice(0, 6)}`, status: 'running', startedAt: Date.now(), discoveredCount: this.state.episodes.length, errorCount: 0,processedCount:0,force:!!force };
    this.state.scan = { ...this.scanJob };
    this.activeScan = this.runScan().catch(err => {
      if (this.closed || err.code === 'ERR_LIBRARY_CLOSED') return;
      this.logger.error?.(`Library scan failed: ${err.message}`);
      this.scanJob = { ...this.scanJob, status: 'error', message: err.message, finishedAt: Date.now() };
      this.state.scan = { ...this.scanJob };
      void this.serialize(() => this.commit(draft => { draft.scan = { ...this.scanJob }; })).catch(e => this.logger.error?.(`Could not persist scan status: ${e.message}`));
    }).finally(() => { this.activeScan = null; });
    return { ...this.scanJob };
  }

  async close() {
    this.closed = true;
    for (const child of this.probeChildren) child.kill();
    if (this.activeScan) await this.activeScan;
    if (this.scanJob?.status === 'running') {
      await this.serialize(async () => {
        const scan = { ...this.scanJob, status: 'cancelled', finishedAt: Date.now() };
        await this.commit(draft => { draft.scan = scan; });
        this.scanJob = { ...scan };
      }).catch(e => this.logger.error?.(`Could not persist cancelled scan: ${e.message}`));
    }
  }

  throwIfClosed() { if (this.closed) { const err = new Error('Library manager closed'); err.code = 'ERR_LIBRARY_CLOSED'; throw err; } }

  async runScan() {
    this.throwIfClosed();
    const scanStarted = Date.now();
    this.scanErrors = {};
    this.incompleteDirs = [];
    const [files, movies] = await Promise.all([this.walkMedia(), this.#walkRoot(this.filmLibraryRoot)]);
    this.filmSourceAvailable = Boolean(movies.root);
    if (!this.sourceAvailable) this.sourceValidated = false;
    if (!movies.root) this.filmSourceValidated = false;
    this.throwIfClosed();
    if (!this.sourceAvailable && !movies.root) {
      await this.serialize(async () => {
        const scan = { ...this.scanJob, status: 'unavailable', message: this.sourceError ?? 'Media library is unavailable', finishedAt: Date.now() };
        await this.commit(draft => { draft.scan = scan; });
        this.scanJob = { ...scan };
      });
      return { status: 'unavailable' };
    }
    const epCandidates = [];
    const excludedCounts = this.sourceAvailable ? {} : { ...this.state.excludedCounts };
    const filmPaths = new Set();
    const addFilm = (file, relative, film, mediaRoot) => {
      if (filmPaths.has(canonical(file))) return;
      filmPaths.add(canonical(file));
      const errorKey = mediaRoot === 'films' ? FILM_ERROR_PREFIX + relative : relative;
      epCandidates.push({ file, relative, errorKey, idPath: errorKey, show: film, film, mediaRoot });
    };
    for (const file of files) {
      const source = this.seriesSourceFor(file);
      const relative = relativeMediaPath(source.realRoot, file);
      const idPath = this.seriesIdPath(file, source, relative);
      const film = filmMediaPath(relative) && seriesFilm(relative);
      if (film) { addFilm(file, idPath, film, 'series'); continue; }
      const show = showForMediaPath(relative);
      if (!show || !this.allowed(show, relative)) continue;
      const parsed = parseShowEpisode(show, relative);
      if (!parsed || parsed.season > show.maxSeason || !this.allowedEpisode(show, relative)) continue;
      if (!this.isEligible({ showId: show.id, season: parsed.season })) {
        if (this.excludedSeasons.get(show.id)?.has(parsed.season)) excludedCounts[show.id] = (excludedCounts[show.id] ?? 0) + 1;
        continue;
      }
      epCandidates.push({ file, relative, idPath, errorKey: idPath, show, parsed, season: parsed.season, episode: parsed.episode });
    }
    for (const file of movies.files) {
      const relative = path.relative(movies.root, file).split(path.sep).join('/');
      const film = filmMediaPath(relative) && matchFilm(relative);
      if (film) addFilm(file, relative, film, 'films');
    }
    const preferred = this.episodeSourcePriorities(epCandidates);
    const selected = epCandidates.filter(ep => this.isPreferredEpisodeSource(ep, preferred));
    this.scanJob.totalCandidates = selected.length;
    const candidates = await this.probeCandidates(selected);
    this.throwIfClosed();
    const external = await this.findSeriesAudio(files, candidates);
    const { seriesAudioSidecars } = getReleaseOverrides();
    for (const ep of candidates) {
      const matches = external.get(canonical(ep.file)) ?? [];
      const seriesRule = seriesAudioSidecars[ep.show.id];
      if (seriesRule) {
        const preferred = seriesRule.preferredTitle?.toLowerCase();
        const rank = track => Number(Boolean(preferred && track.title.toLowerCase().includes(preferred)));
        matches.sort((a, b) => rank(b) - rank(a) || a.title.localeCompare(b.title, 'ru'));
        ep.audio = [...matches, ...ep.audio];
      } else {
        ep.audio.push(...matches.sort((a, b) => a.externalFile.localeCompare(b.externalFile)));
      }
      const sidecar = filmEnglishSidecar(ep.film?.id);
      if (sidecar) {
        const english = await this.findFilmEnglishAudio(ep, sidecar);
        if (english) ep.audio.push(english);
      }
      ep.audioTracks = ep.audio.length;
    }
    const incompleteDirs = [...this.incompleteDirs];
    await this.serialize(() => this.commit(async draft => {
      this.throwIfClosed();
      const previous = new Map(draft.episodes.map(e => [e.id, e]));
      const observations = { ...draft.observations };
      const seen = new Set();
      const next = [];
      for (const candidate of candidates) {
        let info;
        try { info = await lstat(candidate.file); } catch { continue; }
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (candidate.stamp && candidate.stamp !== `${info.size}:${info.mtimeMs}`) {
          this.scanErrors[candidate.errorKey ?? candidate.relative] = 'Файл изменился во время проверки; метаданные отброшены';
          this.scanJob.errorCount = (this.scanJob.errorCount ?? 0) + 1;
          continue;
        }
        const legacy = !candidate.film && draft.episodes.find(e => e.showId === 'totally-spies' && /^\d{3}$/.test(e.id) && canonical(e.file) === canonical(candidate.file));
        const id = legacy?.id ?? safeEpisodeId(candidate.show.id, candidate.idPath);
        seen.add(id);
        const prev = previous.get(id);
        const same = prev && prev.size === info.size && prev.mtime === info.mtimeMs;
        const now = Date.now();
        const old = same ? observations[id] : null;
        observations[id] = { count: (old?.fingerprint === fingerprint({ size: info.size, mtime: info.mtimeMs, audio: candidate.audio }) ? old.count : 0) + 1,
          firstSeenAt: old?.fingerprint === fingerprint({ size: info.size, mtime: info.mtimeMs, audio: candidate.audio }) ? old.firstSeenAt : now,
          lastSeenAt: now, size: info.size, mtime: info.mtimeMs, fingerprint: fingerprint({ size: info.size, mtime: info.mtimeMs, audio: candidate.audio }) };
        const episode = { id, file: candidate.file,
          duration: candidate.duration, audioTracks: candidate.audioTracks, audio: candidate.audio, size: info.size, mtime: info.mtimeMs,
          showId: candidate.show.id, showTitle: candidate.show.title, metadataValid: true, legacyTrusted: false };
        if (candidate.film) {
          Object.assign(episode, { kind: 'film', filmId: candidate.film.id, title: candidate.film.title, mediaRoot: candidate.mediaRoot });
        } else {
          const { season, episode: number, title } = candidate.parsed;
          const fallbackTitle = title || `Episode ${number}`;
          const embeddedTitle = (candidate.embeddedTitles ?? (candidate.embeddedTitle ? [candidate.embeddedTitle] : []))
            .map(value => cleanEmbeddedTitle({ ...episode, season, episode: number, number }, stripLocalReleaseTail(value))).find(Boolean);
          Object.assign(episode, { season, episode: number, number, title: embeddedTitle || fallbackTitle,
            ...(embeddedTitle ? { embeddedTitle } : {}), titleInspected: candidate.titleInspected === true });
        }
        episode.legacyTrusted = Boolean(legacy && same && draft.approvals[id] === fingerprint(episode));
        if (episode.legacyTrusted) {
          episode.number = legacy.number;
          episode.title = legacy.title;
          episode.file = legacy.file;
        }
        if (draft.approvals[id] && draft.approvals[id] !== fingerprint(episode)) delete draft.approvals[id];
        next.push(episode);
      }
      // Preserve legacy metadata only when its source path exists but its probe failed.
      const presentPaths = new Set(files.map(canonical));
      const unreadable = incompleteDirs.map(canonical);
      const underUnreadable = file => unreadable.some(dir => inRoot(file, dir));
      for (const old of draft.episodes) {
        if (seen.has(old.id)) continue;
        const fromMovies = old.kind === 'film' && old.mediaRoot === 'films';
        const source = fromMovies ? null : this.seriesSourceFor(old.file);
        if (!this.isPreferredEpisodeSource(old, preferred) ||
            (!fromMovies && validPath(old.file) && (!source || NON_SERIES_DIR.test(old.file)))) {
          delete draft.approvals[old.id];
          delete observations[old.id];
          continue;
        }
        const rootReal = fromMovies ? movies.root : source?.realRoot;
        if (!rootReal) { next.push(old); continue; }
        // A directory we could not list says nothing about its episodes: keep them, but off the air.
        if (underUnreadable(old.file)) { next.push({ ...old, unavailable: true }); continue; }
        if (old.kind === 'film' || (old.showId === 'daria' && validPath(old.file) &&
            seriesFilm(path.relative(rootReal, old.file)))) {
          delete draft.approvals[old.id];
          delete observations[old.id];
          continue;
        }
        if (!this.isEligible(old) && presentPaths.has(canonical(old.file))) { next.push(old); continue; }
        if (!old.legacyTrusted || !presentPaths.has(canonical(old.file))) continue;
        const idPath = this.seriesIdPath(old.file, source, relativeMediaPath(rootReal, old.file));
        if (this.scanErrors[idPath]) next.push({ ...old, legacyTrusted: false, metadataValid: false });
      }
      this.throwIfClosed();
      draft.episodes = next;
      draft.observations = observations;
      draft.errors = this.scanErrors;
      draft.excludedCounts = excludedCounts;
      draft.scan = { ...this.scanJob, ...(!this.sourceAvailable ? { seriesUnavailable: true } : {}), ...(!movies.root && this.filmLibraryRoot ? { filmsUnavailable: true } : {}), status: 'complete', finishedAt: Date.now(), discoveredCount: candidates.length, errorCount: this.scanJob.errorCount ?? 0, ...(incompleteDirs.length ? { partial: true, incompleteDirs: incompleteDirs.length } : {}) };
    }));
    this.sourceValidated = this.sourceAvailable;
    this.filmSourceValidated = this.filmSourceAvailable;
    this.scanJob = { ...this.state.scan };
    return { status: 'complete', elapsedMs: Date.now() - scanStarted };
  }

  allowed(show, rel) {
    const low = rel.toLowerCase().replaceAll('\\', '/');
    if (/\.part(?:\.|$)|\.partial(?:\.|$)|\.tmp(?:\.|$)|\.incomplete(?:\.|$)|\.crdownload$/.test(low)) return false;
    if (show.id === 'nana' && /(?:^|\/)(?:nc|creditless|recap|recaps)(?:\/|[ ._-]|$)|(?:^|[ ._-])(?:nc|creditless|recap|recaps)(?:[ ._-]|$)/i.test(rel)) return false;
    if (show.id === 'daria' && /(?:^|\/)(?:movie|movies|film|films|final|finale|is-it-fall-yet|is-it-college-yet)(?:\/|[ ._-]|$)|\b(?:is it fall y?et|is it college y?et|daria the movie|finale)\b/i.test(rel)) return false;
    if (/\.(?:part|partial|tmp|incomplete)$/i.test(path.extname(rel))) return false;
    return VIDEO_EXT.has(path.extname(rel).toLowerCase());
  }

  allowedEpisode(show, rel) {
    if (show.id === 'nana' && /\b0?\.5\b|\brecap\b|\bcreditless\b|\bNC\b/i.test(rel)) return false;
    return true;
  }

  async walkMedia() {
    const sources = await this.resolveSeriesSources();
    const seriesDirs = new Set(sources.flatMap(source => [source.root, source.realRoot].filter(Boolean).map(canonical)));
    const results = await Promise.all(sources.filter(source => source.realRoot).map(async source => {
      const result = await this.#walkRoot(source.realRoot, dir => NON_SERIES_DIR.test(dir) || seriesDirs.has(canonical(dir)));
      source.realRoot = result.root;
      source.error = result.error ?? null;
      return result.files;
    }));
    this.seriesSources = sources;
    this.sourceAvailable = sources.some(source => source.realRoot);
    this.sourceError = sources.find(source => source.error)?.error ?? null;
    return results.flat();
  }

  async #walkRoot(root, skipDir = () => false) {
    if (!root) return { root: null, files: [] };
    let rootReal;
    try { rootReal = await realpath(root); }
    catch (err) { return { root: null, files: [], error: err.message }; }
    const output = [];
    const visit = async dir => {
      this.throwIfClosed();
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) { this.incompleteDirs.push(dir); this.logger.error?.(`Cannot read ${dir}: ${err.message}`); return; }
      for (const ent of entries) {
        const file = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) { if (!skipDir(file)) await visit(file); continue; }
        const ext = path.extname(ent.name).toLowerCase();
        if (!ent.isFile() || (!VIDEO_EXT.has(ext) && !SIDECAR_EXT.has(ext))) continue;
        try {
          const real = await realpath(file);
          if (!inRoot(real, rootReal)) continue;
          const st = await lstat(file);
          if (st.isFile() && !st.isSymbolicLink()) output.push(file);
        } catch { /* disappearing or inaccessible files are skipped */ }
      }
    };
    await visit(rootReal);
    return { root: rootReal, files: output };
  }

  async probeOne(file) {
    if (this.probeFn) return await this.probeFn(file);
    if (!this.ffprobe) throw new Error('ffprobe is not configured');
    this.throwIfClosed();
    const handle=await open(file,'r');
    try{const bytes=Buffer.alloc(64),read=await handle.read(bytes,0,64,0);if(read.bytesRead<8||bytes.subarray(0,read.bytesRead).every(value=>value===0))throw new Error('Файл ещё не загружен: пустой заголовок');}
    finally{await handle.close();}
    const operation = execFileAsync(this.ffprobe, ['-v', 'error', '-show_entries', 'format=duration:format_tags=title:stream=index,codec_type,width,height:stream_tags=language,title', '-of', 'json', file], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
    const child = operation.child;
    if (child) this.probeChildren.add(child);
    try { const { stdout } = await operation; return JSON.parse(stdout); }
    finally { if (child) this.probeChildren.delete(child); }
  }

  async probeCandidates(candidates) {
    const results = new Array(candidates.length); let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length && !this.closed) {
        const i = cursor++; const c = candidates[i];
        const errorKey = c.errorKey ?? c.relative;
        let stamp;
        try {
          const st = await lstat(c.file);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          stamp=`${st.size}:${st.mtimeMs}`;
          if(!this.scanJob.force&&this.failedFp[errorKey]===stamp){const error=new Error('Файл ещё не готов и не изменился с прошлой проверки');error.code='UNCHANGED_INCOMPLETE';throw error;}
          const existing = this.state.episodes.find(e => canonical(e.file) === canonical(c.file) && e.size === st.size && e.mtime === st.mtimeMs && e.duration > 0 && e.metadataValid !== false);
          let metadata;
          const canReuse = existing && (c.film || existing.titleInspected === true || Boolean(existing.embeddedTitle));
          if (canReuse) metadata = { duration: existing.duration, audio: (existing.audio ?? []).filter(a => !a.externalFile).map(a => ({ ...a })), audioTracks: (existing.audio ?? []).filter(a => !a.externalFile).length, titleInspected: Boolean(existing.titleInspected || existing.embeddedTitle), ...(existing.embeddedTitle ? { embeddedTitles: [existing.embeddedTitle] } : {}) };
          else {
            metadata = validMedia(await this.probeOne(c.file));
            // The file may have been replaced while ffprobe ran: its metadata then describes another version.
            const after = await lstat(c.file);
            if (`${after.size}:${after.mtimeMs}` !== stamp) { stamp = undefined; const error = new Error('Файл изменился во время проверки; метаданные отброшены'); error.code = 'CHANGED_DURING_PROBE'; throw error; }
          }
          if (!metadata) throw new Error('ffprobe metadata has no valid video, audio, or positive duration');
          if (c.film && metadata.duration < MIN_FILM_SECONDS) {
            throw new Error('Для полнометражного фильма нужно видео длительностью от 40 минут');
          }
          delete this.failedFp[errorKey];
          results[i] = { ...c, ...metadata, stamp };
        } catch (err) {
          if(this.closed||err.code==='ERR_LIBRARY_CLOSED')continue;
          if(stamp)this.failedFp[errorKey]=stamp;
          this.scanJob.errorCount = (this.scanJob.errorCount ?? 0) + 1;
          this.scanErrors ??= {};
          this.scanErrors[errorKey] = String(err.message).slice(0, 300);
          if(err.code!=='UNCHANGED_INCOMPLETE')this.logger.error?.(`Skipped ${c.relative}: ${err.message}`);
        } finally {
          this.scanJob.processedCount++;
        }
      }
    };
    await Promise.all([worker(), worker()]);
    return results.filter(Boolean);
  }

  async findSeriesAudio(files, candidates) {
    const map = new Map();
    const byStem = new Map();
    const { seriesAudioSidecars } = getReleaseOverrides();
    for (const ep of candidates.filter(ep => !ep.film)) {
      const stem = path.parse(ep.file).name.toLowerCase();
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push(ep);
    }
    for (const file of files) {
      this.throwIfClosed();
      if (!SIDECAR_EXT.has(path.extname(file).toLowerCase())) continue;
      const { dir, name } = path.parse(file);
      const source = this.seriesSourceFor(file);
      const parts = path.relative(source.realRoot, dir).split(path.sep);
      const labelIndex = parts.findIndex(part => AUDIO_LABEL.test(part));
      const label = AUDIO_LABEL.exec(parts[labelIndex] ?? '');
      const suffix = AUDIO_SUFFIX.exec(name);
      const language = label ? (label[1] ? 'eng' : 'rus') : suffix && (/^en/i.test(suffix[1]) ? 'eng' : 'rus');
      if ((label && labelIndex === 0) || (suffix && language !== (/^en/i.test(suffix[1]) ? 'eng' : 'rus'))) continue;
      const baseDir = label ? path.join(source.realRoot, ...parts.slice(0, labelIndex)) : dir;
      const matches = (byStem.get((suffix ? name.slice(0, suffix.index) : name).toLowerCase()) ?? [])
        .filter(ep => this.seriesSourceFor(ep.file) === source && inRoot(ep.file, baseDir) &&
          (label || canonical(path.dirname(ep.file)) === canonical(dir)));
      if (matches.length !== 1) continue;
      const [ep] = matches;
      const rule = seriesAudioSidecars[ep.show.id];
      const trustLabel = rule && language === 'rus' && parts[labelIndex]?.toLowerCase() === rule.label.toLowerCase() &&
        path.extname(file).toLowerCase() === rule.extension.toLowerCase();
      const title = label ? path.basename(dir) : '';
      const track = await this.probeSidecar(file, ep, { language, title, trustLabel });
      if (!track) continue;
      const key = canonical(ep.file);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(track);
    }
    return map;
  }

  async findFilmEnglishAudio(ep, { video, audio }) {
    if (path.basename(ep.file).toLowerCase() !== video.toLowerCase()) return null;
    const file = path.join(path.dirname(ep.file), audio);
    return this.probeSidecar(file, ep, { language: 'eng', title: 'English' });
  }

  async probeSidecar(file, ep, { language, title, trustLabel }) {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) return null;
      let streamIndex = 0;
      if (!trustLabel) {
        const media = await this.probeOne(file);
        const streams = media?.streams?.filter(stream => stream.codec_type === 'audio') ?? [];
        const duration = Number(media?.format?.duration);
        if (streams.length !== 1 || !Number.isFinite(duration) || Math.abs(duration - ep.duration) > 2) return null;
        streamIndex = streams[0].index;
        language ??= audioTrackLanguage({ language: streams[0].tags?.language ?? streams[0].tags?.LANGUAGE });
        if (!language) return null;
      }
      const after = await lstat(file);
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || !after.isFile() || after.isSymbolicLink()) return null;
      return { index: 0, streamIndex, language, title: title || (language === 'eng' ? 'English' : 'Russian'), externalFile: file, size: info.size, mtime: info.mtimeMs };
    } catch (error) {
      if (error.code !== 'ENOENT' && !this.closed) this.logger.warn?.('library.external.audio.unavailable', { file, message: error.message });
      return null;
    }
  }

  async approve(showId, { acknowledgeComplete } = {}) {
    this.throwIfClosed();
    if (acknowledgeComplete !== true) throw new Error('acknowledgeComplete: true is required');
    if (this.activeScan) await this.activeScan;
    return this.serialize(async () => {
      this.throwIfClosed();
      const film = Object.hasOwn(FILM_BY_ID, showId);
      const show = SHOWS.find(s => s.id === showId);
      if (!show && !film) throw new Error(`Unknown show: ${showId}`);
      const episodes = this.state.episodes.filter(e => e.showId === showId && this.isEligible(e) && !e.legacyTrusted &&
        (!film || (this.sourceReady(e) && e.metadataValid && !e.unavailable && this.isStable(e))));
      if (!episodes.length) throw new Error('No discovered episodes to approve');
      const unstable = episodes.filter(e => !e.metadataValid || e.unavailable || this.isMediaExcluded(e) || !this.isStable(e));
      if (unstable.length) throw new Error(`${unstable.length} episode file(s) are not stable with valid metadata`);
      const roots = new Map();
      for (const ep of episodes) {
        const source = film && ep.mediaRoot === 'films' ? this.filmLibraryRoot : this.seriesSourceFor(ep.file)?.root;
        if (!source) throw new Error(`Media changed since last scan: ${path.basename(ep.file)}`);
        if (!roots.has(source)) roots.set(source, await realpath(source));
        const rootReal = roots.get(source);
        if (!await this.isCurrentFile(ep.file, ep.size, ep.mtime, rootReal)) throw new Error(`Media changed since last scan: ${path.basename(ep.file)}`);
        for (const track of ep.audio.filter(a => a.externalFile)) {
          if (!await this.isCurrentFile(track.externalFile, track.size, track.mtime, rootReal)) throw new Error(`External audio changed since last scan: ${path.basename(track.externalFile)}`);
        }
      }
      this.throwIfClosed();
      await this.commit(draft => { for (const ep of episodes) draft.approvals[ep.id] = fingerprint(ep); });
      return { showId, ...(film ? { filmId: showId, kind: 'film' } : {}), approvedCount: episodes.length, readyCount: episodes.length, revision: this.state.revision };
    });
  }

  isStable(ep) {
    if (ep.legacyTrusted) return Boolean(this.sourceReady(ep) && this.state.approvals[ep.id] === fingerprint(ep));
    const observation = this.state.observations[ep.id];
    return Boolean(observation?.count >= 2 && observation.lastSeenAt - observation.firstSeenAt >= this.stabilityMs && observation.fingerprint === fingerprint(ep));
  }

  async isCurrentFile(file, size, mtime, rootReal) {
    try {
      const real = await realpath(file);
      if (!inRoot(real, rootReal) || canonical(real) !== canonical(file)) return false;
      const info = await lstat(file);
      return info.isFile() && !info.isSymbolicLink() && info.size === size && info.mtimeMs === mtime;
    } catch { return false; }
  }
}
