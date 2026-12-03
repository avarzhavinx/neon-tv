import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AudioNormalization, loudnessGain, readEbur128 } from '../lib/audio-normalization.mjs';
import { buildFfmpegArgs } from '../lib/transcoder.mjs';
import { InterstitialMedia } from '../lib/interstitial-media.mjs';
import { remuxArgs } from '../lib/live-remux.mjs';

const audit = JSON.parse(await readFile(process.argv[2], 'utf8'));
const offsets = new Map(process.argv.slice(3).map(option => {
  const [id, offset] = option.split('=');
  if (!id || !Number.isFinite(Number(offset)) || Number(offset) < 0) throw new Error(`Invalid sample: ${option}`);
  return [id, Number(offset)];
}));
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const base = await mkdtemp(path.join(os.tmpdir(), 'neon-audio-smoke-'));
const policy = new AudioNormalization(config.audioNormalization, { file: path.join(base, 'loudness.json') });
const exec = promisify(execFile);
const run = async (kind, args, cwd) => {
  const result = exec(kind === 'probe' ? config.ffprobe : config.ffmpeg, args, {
    cwd, windowsHide: true, timeout: kind === 'probe' ? 30000 : 10 * 60_000, maxBuffer: 4 * 1024 ** 2,
  });
  if (result.child?.pid) {
    try { os.setPriority(result.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  }
  return result;
};
const readPeak = async file => readEbur128((await run('encode', ['-hide_banner', '-nostdin', '-i', file,
  '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-'])).stderr);
const titles = offsets.size ? [...offsets.keys()] : ['nana', 'cardcaptor-sakura', 'film-utena-adolescence',
  'film-13-going-on-30', 'film-mulholland-drive', 'film-family-stone'];

console.log(base);
console.log('| Тайтл | Старт, с | До, LUFS | Gain, dB | После, LUFS | После, dBTP |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const id of titles) {
  const item = audit.results.find(row => row.targetId === id && ['early', 'film'].includes(row.label));
  if (!item) throw new Error(`No reference sample: ${id}`);
  const start = offsets.get(id) ?? Math.round(item.duration * 0.5), duration = 30;
  const source = item.measuredFile;
  const { size, mtimeMs: mtime } = await stat(source);
  const measured = await policy.measure({ file: source, size, mtime, index: item.chosen.ordinal, start, duration }, run);
  const output = path.join(base, `${id}.mp4`);
  const external = item.file !== source;
  const args = buildFfmpegArgs({ id, file: item.file, size, mtime,
    audio: [{ index: item.chosen.ordinal, ...(external ? { externalFile: source } : {}) }] }, 0, output, policy.filter(measured));
  const i = args.indexOf('-i');
  args.splice(i, 0, '-ss', String(start));
  if (external) args.splice(args.lastIndexOf('-i'), 0, '-ss', String(start));
  args.splice(-1, 0, '-t', String(duration));
  await run('encode', args);
  const out = await policy.verifyOutput(output, run);
  console.log(`| ${id} | ${start} | ${measured.integrated} | ${loudnessGain(measured.integrated, policy.targetLufs).toFixed(1)} | ${out.integrated} | ${out.peak} |`);
}

const renderer = new InterstitialMedia({ ffmpeg: config.ffmpeg, ffprobe: config.ffprobe, cacheDir: base,
  logo: path.resolve('assets/NEON-TV.png'), audioNormalization: policy });
try {
  if (!offsets.size) {
    const ident = await renderer.renderIdent();
    const episode = audit.results.find(row => row.targetId === 'cardcaptor-sakura' && row.label === 'early');
    const clip = await renderer.renderClip({ id: 'sample', source: episode.file, sourceOffset: 60, duration: 30 });
    console.log('\nIdent', await readPeak(ident.path));
    console.log('Interstitial clip', await readPeak(clip.path));
    const file = path.join(base, 'film-13-going-on-30.mp4');
    const prefix = 'a5f0017c8d14ab9f';
    await run('encode', remuxArgs({ file, offset: 0, from: 0, end: 30_000 }, prefix), base);
    // The real remux emits a live playlist. Terminate the local copy for offline measurement.
    const playlist = await readFile(path.join(base, `${prefix}.m3u8`), 'utf8');
    const offline = path.join(base, 'offline.m3u8');
    await writeFile(offline, playlist + '#EXT-X-ENDLIST\n');
    console.log('HLS', await readPeak(offline));
  }
} finally {
  await renderer.close();
  await policy.flush();
}
