import { readFileSync } from 'node:fs';

const defaultFile = new URL('../data/release-overrides.json', import.meta.url);

export function emptyReleaseOverrides() {
  return {
    audioTrackOrders: [],
    mislabeledEnglishReleases: [],
    filmEnglishSidecars: {},
    releaseNames: {},
    transliteratedAliases: {},
    filmReleaseTokens: [],
    titleReleaseMarkers: [],
    pokemonRelease: null,
    seriesAliases: {},
    seriesSeasonHints: {},
    seriesEpisodeRules: {},
    seriesAudioSidecars: {},
    verifiedMediaSeeds: [],
  };
}

function compilePattern(pattern, flags = 'i') {
  if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) {
    throw new TypeError('Release patterns must be strings or regular expressions');
  }
  const compiled = typeof pattern === 'string' ? new RegExp(pattern, flags) : new RegExp(pattern);
  if (compiled.global || compiled.sticky) throw new TypeError('Release patterns cannot use the g or y flags');
  return compiled;
}

function compileRules(rules) {
  return rules.map(rule => ({ ...rule, pattern: compilePattern(rule.pattern, rule.flags ?? '') }));
}

function compileEpisodeRule(rule) {
  const { seasonEnds } = rule;
  if (!Array.isArray(seasonEnds) || !seasonEnds.length || seasonEnds.some((end, i) =>
    !Number.isSafeInteger(end) || end <= (seasonEnds[i - 1] ?? 0))) {
    throw new TypeError('Release seasonEnds must contain increasing positive episode numbers');
  }
  return {
    folderPattern: rule.folderPattern === undefined ? null : compilePattern(rule.folderPattern),
    episodePattern: compilePattern(rule.episodePattern),
    seasonEnds: [...seasonEnds],
  };
}

function compileById(values, compile) {
  return Object.fromEntries(Object.entries(values).map(([id, value]) => [id, compile(value)]));
}

function isBasename(value) {
  return typeof value === 'string' && value.length > 0 && !/[/\\:\x00]/.test(value) && value !== '.' && value !== '..';
}

function compileOverrides(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Release overrides must be a JSON object');
  const overrides = { ...emptyReleaseOverrides(), ...raw };
  overrides.audioTrackOrders = compileRules(overrides.audioTrackOrders);
  for (const { languages } of overrides.audioTrackOrders) {
    if (!Array.isArray(languages) || !languages.length || !languages.every(language => typeof language === 'string')) {
      throw new TypeError('Release track orders must list the languages of the embedded streams');
    }
  }
  overrides.mislabeledEnglishReleases = compileRules(overrides.mislabeledEnglishReleases);
  overrides.titleReleaseMarkers = compileRules(overrides.titleReleaseMarkers);
  for (const { video, audio } of Object.values(overrides.filmEnglishSidecars)) {
    if (!isBasename(video) || !isBasename(audio)) throw new TypeError('Film sidecars require bare video and audio filenames');
  }
  for (const { label, extension, preferredTitle } of Object.values(overrides.seriesAudioSidecars)) {
    if (typeof label !== 'string' || typeof extension !== 'string' ||
      (preferredTitle !== undefined && typeof preferredTitle !== 'string')) {
      throw new TypeError('Series sidecars require a folder label and extension');
    }
  }
  if (overrides.pokemonRelease) {
    overrides.pokemonRelease = compileEpisodeRule(overrides.pokemonRelease);
    if (!overrides.pokemonRelease.folderPattern) throw new TypeError('An archive release requires a folder pattern');
  }
  overrides.seriesAliases = compileById(overrides.seriesAliases, compileRules);
  overrides.seriesSeasonHints = compileById(overrides.seriesSeasonHints, compileRules);
  overrides.seriesEpisodeRules = compileById(overrides.seriesEpisodeRules, compileEpisodeRule);
  return overrides;
}

export function readReleaseOverrides(file = defaultFile) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyReleaseOverrides();
    throw error;
  }
  try {
    return compileOverrides(JSON.parse(contents.replace(/^\uFEFF/, '')));
  } catch (cause) {
    throw new Error(`Invalid release overrides in ${file}: ${cause.message}`, { cause });
  }
}

let current = readReleaseOverrides();

export function setReleaseOverrides(raw) {
  current = compileOverrides(raw ?? {});
}

export function getReleaseOverrides() {
  return current;
}

export function resetReleaseOverrides() {
  current = readReleaseOverrides();
}

export function stripLocalReleaseTail(title) {
  if (typeof title !== 'string' || !current.titleReleaseMarkers.length) return title;
  const normalized = title.replaceAll('_', ' ');
  let end = title.length;
  for (const { pattern } of current.titleReleaseMarkers) {
    const index = normalized.search(pattern);
    if (index >= 0) end = Math.min(end, index);
  }
  return end === title.length ? title : title.slice(0, end).replace(/[\s._-]+$/, '');
}

export function absoluteEpisodeSlot(globalEpisode, seasonEnds) {
  if (!Number.isSafeInteger(globalEpisode) || globalEpisode < 1) return null;
  const season = seasonEnds.findIndex(end => globalEpisode <= end);
  if (season < 0) return null;
  return { season: season + 1, episode: globalEpisode - (seasonEnds[season - 1] ?? 0) };
}
