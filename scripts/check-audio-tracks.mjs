import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SHOWS } from '../lib/catalogue.mjs';
import { FILM_BY_ID } from '../lib/films.mjs';
import { audioTrackLanguage } from '../lib/audio-language.mjs';
import { playbackEpisode, validMedia } from '../lib/library.mjs';

const exec = promisify(execFile);
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const catalogue = JSON.parse(await readFile(process.argv[2] ?? new URL('../data/catalogue.json', import.meta.url), 'utf8'));
const shows = new Map(SHOWS.map(show => [show.id, show]));
const fingerprint = ep => `${ep.size}:${ep.mtime}|${(ep.audio ?? []).filter(a => a.externalFile)
  .map(a => `${path.resolve(a.externalFile).toLowerCase()}:${a.size}:${a.mtime}`).sort().join('|')}`;
const approved = catalogue.episodes.filter(ep => {
  const eligible = ep.kind === 'film' ? Object.hasOwn(FILM_BY_ID, ep.filmId) && ep.duration >= 2400 :
    Number.isInteger(ep.season) && ep.season >= 1 && ep.season <= (shows.get(ep.showId)?.maxSeason ?? 0);
  return eligible && ep.metadataValid !== false && catalogue.approvals[ep.id] === fingerprint(ep);
});

async function probe(file) {
  const { stdout } = await exec(config.ffprobe, ['-v', 'error', '-show_entries',
    'format=duration:stream=index,codec_type,width,height:stream_tags=language,title', '-of', 'json', file],
  { windowsHide: true, timeout: 20000, maxBuffer: 1024 ** 2 });
  return JSON.parse(stdout);
}

async function check(ep) {
  const source = await stat(ep.file);
  if (source.size !== ep.size || Math.round(source.mtimeMs) !== Math.round(ep.mtime)) throw new Error('Изменилась версия видео');
  const metadata = validMedia(await probe(ep.file));
  if (!metadata) throw new Error('Нет валидных метаданных видео и звука');
  const external = (ep.audio ?? []).filter(a => a.externalFile);
  const audio = ep.showId === 'nana' ? [...external, ...metadata.audio] : [...metadata.audio, ...external];
  const playback = playbackEpisode({ ...ep, audio });
  const chosen = playback.audio[0];
  if (chosen.externalFile) {
    const info = await stat(chosen.externalFile);
    if (info.size !== chosen.size || info.mtimeMs !== chosen.mtime) throw new Error('Изменилась версия внешней дорожки');
    if (!(await probe(chosen.externalFile)).streams?.some(stream => stream.codec_type === 'audio')) {
      throw new Error('В одобренном внешнем файле нет аудио');
    }
  }
  return { expected: playback.audioLanguage, chosen: audioTrackLanguage(chosen) ?? 'und', fallback: playback.audioFallback };
}

let cursor = 0;
const rows = new Array(approved.length);
await Promise.all(Array.from({ length: 2 }, async () => {
  while (cursor < approved.length) {
    const index = cursor++;
    try { rows[index] = await check(approved[index]); }
    catch (error) { rows[index] = { error: error.message }; }
  }
}));
const byTitle = new Map();
for (let i = 0; i < approved.length; i++) {
  const ep = approved[i], item = rows[i], title = ep.filmId ?? ep.showId;
  if (!byTitle.has(title)) byTitle.set(title, { counts: {}, mismatches: [], errors: [] });
  const group = byTitle.get(title);
  const label = ep.kind === 'film' ? 'фильм' : `S${ep.season}E${ep.episode}`;
  if (item.error) { group.errors.push(`${label} (${item.error})`); continue; }
  group.expected = item.expected;
  group.counts[item.chosen] = (group.counts[item.chosen] ?? 0) + 1;
  if ((item.chosen !== 'und' && item.chosen !== item.expected) || item.fallback === 'first') group.mismatches.push(label);
}

const errors = rows.filter(item => item.error).length;
const episodeIds = new Set(catalogue.episodes.map(ep => ep.id));
const orphaned = Object.keys(catalogue.approvals).filter(id => !episodeIds.has(id)).length;
console.log(`Каталог, ревизия ${catalogue.revision}. Проверено ffprobe: ${rows.length - errors} из ${rows.length} одобренных файлов, ${byTitle.size} тайтлов. ` +
  'und — метаданные и правила релиза не подтверждают язык. Содержимое аудио не декодировалось.');
if (orphaned) console.log(`В журнале одобрений ${orphaned} ID без записи о медиа в этом каталоге.`);
console.log('\n| Тайтл | Правило | Выбранная дорожка (файлов) | Отклонения от правила |');
console.log('|---|---|---|---|');
for (const [title, group] of [...byTitle].sort(([a], [b]) => a.localeCompare(b))) {
  const languages = Object.entries(group.counts).sort().map(([lang, count]) => `${lang} ${count}`).join(', ');
  const mismatchCount = group.mismatches.length;
  const mismatches = mismatchCount > 5 ? `${mismatchCount} (${group.mismatches.slice(0, 5).join(', ')} и др.)` : group.mismatches.join(', ');
  console.log(`| ${title} | ${group.expected ?? '—'} | ${languages || '—'} | ${[mismatches, ...group.errors].filter(Boolean).join('; ') || '—'} |`);
}
for (const [title, group] of byTitle) {
  if (group.mismatches.length > 5) console.log(`\n${title} — ${group.mismatches.join(', ')}.`);
}
if (errors) process.exitCode = 1;
