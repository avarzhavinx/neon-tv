import { getReleaseOverrides } from './release-overrides.mjs';

export function audioForRelease(file, tracks) {
  const { audioTrackOrders, mislabeledEnglishReleases } = getReleaseOverrides();
  const path = String(file).replaceAll('\\', '/');
  const embeddedCount = tracks.filter(track => !track.externalFile).length;
  const order = audioTrackOrders.find(({ pattern, languages }) =>
    languages.length === embeddedCount && pattern.test(path))?.languages;
  const mislabeled = embeddedCount === 1 && mislabeledEnglishReleases.some(({ pattern }) => pattern.test(path));
  return tracks.map(track => {
    if (track.externalFile) return { ...track };
    const unspecified = /^(?:und|mul|mis|zxx|unknown)?$/i.test(track.language?.trim() ?? '');
    return { ...track, language: mislabeled ? 'rus' : (unspecified ? order?.[track.index] ?? track.language : track.language) };
  });
}

export function filmEnglishSidecar(filmId) {
  const sidecars = getReleaseOverrides().filmEnglishSidecars;
  return Object.hasOwn(sidecars, filmId) ? sidecars[filmId] : undefined;
}
