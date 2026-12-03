import { absoluteEpisodeSlot, getReleaseOverrides } from './release-overrides.mjs';

function pathParts(value) {
  return String(value ?? '').replaceAll('\\', '/').split('/').filter(Boolean);
}

/** True when a root-relative library path is inside the configured release. */
export function isHomeArchiveRelease(relativePath) {
  const release = getReleaseOverrides().pokemonRelease;
  return Boolean(release) && pathParts(relativePath).slice(0, -1).some(part => release.folderPattern.test(part));
}

/** The captures are local season, local episode, global episode and title. */
export function parseArchiveEpisode(filename, relativePath = '') {
  if (!isHomeArchiveRelease(relativePath)) return null;
  const { episodePattern, seasonEnds } = getReleaseOverrides().pokemonRelease;
  const match = (pathParts(filename).at(-1) ?? '').match(episodePattern);
  if (!match) return null;
  const slot = absoluteEpisodeSlot(Number(match[3]), seasonEnds);
  if (!slot || Number(match[1]) !== slot.season || Number(match[2]) !== slot.episode) return null;
  const title = match[4]?.replace(/[_\s]+/g, ' ').trim();
  return title ? { ...slot, title } : null;
}
