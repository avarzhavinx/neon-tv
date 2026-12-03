import { LibraryManager } from './library.mjs';

/** Single place that turns config.json into LibraryManager options (server and CLI scan share it). */
export function libraryOptionsFromConfig(config, { root, logger = console, ...extra } = {}) {
  return { root, libraryRoot: config.library, extraLibraryRoots: config.libraryExtraRoots ?? [], filmLibraryRoot: config.filmLibrary ?? 'D:\\Media\\Films', ffprobe: config.ffprobe, logger, excludedSeasons: config.libraryExcludedSeasons ?? {}, ...extra };
}

export function createLibraryFromConfig(config, options) { return new LibraryManager(libraryOptionsFromConfig(config, options)); }

/** Standalone scan: caller must already hold the state lock. Returns the public summary. */
export async function runStandaloneScan(config, { root, logger = console, ...extra } = {}) {
  const library = createLibraryFromConfig(config, { root, logger, ...extra });
  try { await library.init(); library.scan({ force: true }); await library.activeScan; return library.publicSummary(); }
  finally { await library.close(); }
}
