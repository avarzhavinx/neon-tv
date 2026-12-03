import { readFile, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { LibraryManager } from '../lib/library.mjs';
import { libraryOptionsFromConfig } from '../lib/library-shared.mjs';
import { SubtitleManager } from '../lib/subtitles.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const config = JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'));

// Side-effect free: read the catalogue from a temp copy so init() never writes to data/ or D:\.
const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-scan-'));
await mkdir(path.join(stateRoot, 'data'), { recursive: true });
for (const name of ['catalogue.json', 'verified-media.json', 'media-exclusions.json']) {
  await copyFile(path.join(root, 'data', name), path.join(stateRoot, 'data', name)).catch(() => {});
}
const logger = { info() {}, warn() {}, error(message) { console.error('ffprobe error:', String(message).slice(0, 200)); } };

const library = new LibraryManager(libraryOptionsFromConfig(config, {
  root: stateRoot,
  logger,
  verifiedMediaFile: path.join(stateRoot, 'data', 'verified-media.json'),
  mediaExclusionsFile: path.join(stateRoot, 'data', 'media-exclusions.json'),
}));
await library.init();
const episodes = library.getEpisodes({ readyOnly: true });
const subs = new SubtitleManager({ cacheDir: path.join(stateRoot, 'cache'), ffprobe: config.ffprobe, ffmpeg: config.ffmpeg, logger });

async function workerPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

const counts = await workerPool(episodes, 4, async ep => {
  let languages = [];
  try { languages = (await subs.listTracks(ep)).map(t => t.language); } catch { /* keep empty */ }
  return { ep, ru: languages.includes('rus'), en: languages.includes('eng') };
});

const byKey = new Map();
for (const { ep, ru, en } of counts) {
  const film = ep.kind === 'film';
  const key = film ? `film:${ep.filmId ?? ep.showId}` : String(ep.showId ?? '?');
  const row = byKey.get(key) ?? { key, film, title: film ? (ep.title ?? ep.showTitle) : ep.showTitle, total: 0, ru: 0, en: 0 };
  row.total++; if (ru) row.ru++; if (en) row.en++;
  byKey.set(key, row);
}

const rows = [...byKey.values()].sort((a, b) => (a.film ? 1 : 0) - (b.film ? 1 : 0) || a.title.localeCompare(b.title, 'ru'));
const pad = (value, width) => String(value).padStart(width);
console.log('\nSubtitle availability (text subs: RU / EN) across ready episodes');
console.log('-' .repeat(72));
console.log(`${'Show'.padEnd(46)} ${pad('eps', 5)} ${pad('RU', 4)} ${pad('EN', 4)}`);
console.log('-'.repeat(72));
let tTotal = 0, tRu = 0, tEn = 0;
for (const row of rows) {
  const prefix = row.film ? 'FILM · ' : '';
  const title = (prefix + row.title).slice(0, 46).padEnd(46);
  console.log(`${title} ${pad(row.total, 5)} ${pad(row.ru, 4)} ${pad(row.en, 4)}`);
  tTotal += row.total; tRu += row.ru; tEn += row.en;
}
console.log('-'.repeat(72));
console.log(`${'TOTAL'.padEnd(46)} ${pad(tTotal, 5)} ${pad(tRu, 4)} ${pad(tEn, 4)}`);

await library.close?.();
await rm(stateRoot, { recursive: true, force: true });
