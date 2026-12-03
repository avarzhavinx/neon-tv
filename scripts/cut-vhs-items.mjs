// Stage 4 of the VHS recovery: render the explicitly airable rows from the
// reviewed item list as normalized, broadcast-ready MPEG-TS clips.
// Sources are read-only. Output is written only to the directory passed by the
// caller, with an atomic status file so interrupted runs can be resumed.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AudioNormalization, readEbur128 } from '../lib/audio-normalization.mjs';

const execFileAsync = promisify(execFile);
const exec = (command, args, options = {}) => execFileAsync(command, args, {
  windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 15 * 60_000, ...options,
});
const PROFILE = 'vhs-ts-mpeg2-ac3-4x3-pillarbox-v3';
const DEFAULT_ITEMS = 'data/clips-vhs.json';
const DEFAULT_SOURCE = 'D:\\Media\\Clips\\TV compilation 1996-2005';
const DEFAULT_OUT = 'D:\\Media\\Clips\\processed\\vhs';
const KINDS = new Set(['music-video', 'ident', 'ad', 'promo']);

function usage() {
  return [
    'Usage: node scripts/cut-vhs-items.mjs [options]',
    '  --items <json>       reviewed VHS items or the committed VHS manifest (default: data/clips-vhs.json)',
    '  --source <dir>       read-only source root (default: D:\\Media\\Clips\\TV compilation 1996-2005)',
    '  --out <dir>          output directory (default: D:\\Media\\Clips\\processed\\vhs)',
    '  --status <json>      resumable status file (default: <out>/vhs-cut-status.json)',
    '  --manifest <json>    publish verified results from a complete run in the production output directory',
    '  --limit <n>          process only the first n airable rows',
    '  --ids <id,...>       process only these airable row IDs',
    '  --concurrency <n>    FFmpeg worker limit, 1-3 (default 3)',
    '  --help               show this help',
  ].join('\n');
}

function argsFrom(argv) {
  const options = { items: DEFAULT_ITEMS, source: DEFAULT_SOURCE, out: DEFAULT_OUT, concurrency: 3 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (!['--items', '--source', '--out', '--status', '--manifest', '--limit', '--ids', '--concurrency'].includes(key) || !argv[i + 1]) {
      throw new Error(`Unknown or incomplete option: ${key}`);
    }
    options[key.slice(2)] = argv[++i];
  }
  if (options.limit !== undefined) options.limit = Number(options.limit);
  options.concurrency = Number(options.concurrency);
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) throw new Error('--limit must be a positive integer');
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 3) throw new Error('--concurrency must be between 1 and 3');
  options.ids = options.ids === undefined ? null : new Set(options.ids.split(',').map(id => id.trim()).filter(Boolean));
  if (options.ids && !options.ids.size) throw new Error('--ids must include at least one ID');
  return options;
}

function sha(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

/** Pure planner: stable IDs, paths and fingerprints are derived from reviewed
 * row data and caller-supplied source signatures. It never reads or writes. */
export function planVhsCuts(items, { sourceRoot, outputDir, sourceSignatures = {}, profile = PROFILE,
  previous = new Map(), outputStats = new Map() } = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const root = path.resolve(sourceRoot ?? '.');
  const out = path.resolve(outputDir ?? '.');
  const selected = items.filter(item => item?.airable === true);
  const ids = new Set();
  return selected.map(item => {
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(item.id) || ids.has(item.id)) {
      throw new Error(`Invalid or duplicate airable item ID: ${item.id}`);
    }
    ids.add(item.id);
    if (typeof item.file !== 'string' || !/^[^\\/:\0]+\.mp4$/i.test(item.file)) {
      throw new Error(`Unsafe source filename for ${item.id}`);
    }
    if (!KINDS.has(item.type)) throw new Error(`Unsupported VHS type for ${item.id}: ${item.type}`);
    if (!Number.isFinite(item.start) || item.start < 0 || !Number.isFinite(item.end) || item.end <= item.start || item.end - item.start <= 0.8) {
      throw new Error(`Invalid cut interval for ${item.id}`);
    }
    const signature = sourceSignatures[item.file] ?? 'unprobed';
    const inputFile = path.resolve(root, item.file);
    const fingerprint = sha([PROFILE, profile, item.id, inputFile, signature, item.start, item.end, item.type]);
    const old = previous.get(item.id);
    const output = outputStats.get(item.id);
    const skip = old?.status === 'completed' && old.audioNormalized === true && Number.isFinite(old.duration) && old.duration > 0 &&
      old.fingerprint === fingerprint && old.size > 0 &&
      output?.size === old.size && output.mtimeMs === old.mtimeMs;
    return { ...item, inputFile, outputFile: path.join(out, `${item.id}.ts`), manifestSource: `processed/vhs/${item.id}.ts`, fingerprint, skip };
  });
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function atomicJson(file, value) {
  const temp = `${file}.${process.pid}.partial`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function reviewedItem(row) {
  if (row?.type !== 'retro') return row;
  return { ...row, id: row.sourceId, file: row.sourceFile, type: row.kind };
}

function manifestRow(item, record) {
  const dates = [...item.file.matchAll(/\b(?:199[6-9]|200[0-5])\b/g)].map(match => Number(match[0]));
  return {
    sourceId: item.id,
    sourceFile: item.file,
    start: item.start,
    end: item.end,
    type: 'retro',
    kind: item.type,
    artist: item.artist?.trim() || null,
    title: item.title?.trim() || null,
    channel: item.channel?.trim() || null,
    year: dates.length === 1 ? dates[0] : null,
    yearRange: dates.length > 1 ? dates : null,
    duration: record.duration,
    source: item.manifestSource,
    approved: true,
    airable: true,
    validated: true,
    audioNormalized: record.audioNormalized,
    size: record.size,
    mtimeMs: record.mtimeMs,
  };
}

async function probe(ffprobe, file) {
  const { stdout } = await exec(ffprobe, ['-v', 'error', '-show_entries',
    'format=duration:stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,display_aspect_ratio,r_frame_rate,channels,channel_layout,sample_rate', '-of', 'json', file]);
  return JSON.parse(stdout);
}

async function verify(ffmpeg, ffprobe, file, expectedDuration, truePeak) {
  const info = await probe(ffprobe, file);
  const streams = info.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const duration = Number(info.format?.duration);
  if (!video || !audio || video.codec_name !== 'mpeg2video' || video.width !== 720 || video.height !== 576 ||
      video.sample_aspect_ratio !== '64:45' || video.r_frame_rate !== '25/1' || audio.codec_name !== 'ac3' || audio.channels !== 2 || audio.sample_rate !== '48000' ||
      !Number.isFinite(duration) || Math.abs(duration - expectedDuration) > 0.8) {
    throw new Error(`Output metadata mismatch for ${path.basename(file)} (${duration}s)`);
  }
  const { stderr } = await exec(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'info', '-xerror', '-threads', '1', '-i', file,
    '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-']);
  const levels = readEbur128(stderr);
  if (levels.peak !== null && levels.peak > truePeak) throw new Error(`Audio true peak is above ${truePeak} dBTP (${levels.peak} dBFS)`);
  await exec(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-threads', '2', '-i', file,
    '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-']);
  const fileInfo = await stat(file);
  if (!fileInfo.isFile() || fileInfo.size === 0) throw new Error(`Output is empty: ${file}`);
  return { duration, size: fileInfo.size, mtimeMs: fileInfo.mtimeMs, audio: levels, audioNormalized: true };
}

function buildVideoFilter(duration) {
  // Fit in display coordinates, then store the image as anamorphic PAL pixels.
  // For a 4:3 source this is 540x576 active pixels and a 90px bar on each side.
  const ratio = '(dar*45/64)';
  const out = Math.max(0, duration - 0.4).toFixed(3);
  return `scale=w='trunc(min(540,576*${ratio})/2)*2':h='trunc(min(576,540/${ratio})/2)*2',pad=720:576:(ow-iw)/2:(oh-ih)/2:black,setsar=64/45,format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=${out}:d=0.4`;
}

async function render({ ffmpeg, ffprobe, normalization, item, input, output, expectedDuration }) {
  const partial = `${output}.${process.pid}.partial.ts`;
  await unlink(partial).catch(() => {});
  try {
    const run = (kind, args) => exec(kind === 'probe' ? ffprobe : ffmpeg, args);
    const measurement = await normalization.measure({ file: input.file, size: input.info.size,
      mtime: input.info.mtimeMs, index: 0, start: item.start, duration: expectedDuration }, run);
    const audioFilter = `${normalization.filter(measurement)},asetpts=N/SR/TB,afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0, expectedDuration - 0.4).toFixed(3)}:d=0.4`;
    await exec(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-y',
      '-filter_threads', '1', '-threads', '2', '-ss', String(item.start), '-i', input.file, '-t', String(expectedDuration), '-map', '0:v:0', '-map', '0:a:0',
      '-vf', buildVideoFilter(expectedDuration), '-af', audioFilter,
      '-r', '25', '-c:v', 'mpeg2video', '-b:v', '4500k', '-maxrate', '6000k', '-bufsize', '1835k',
      '-g', '15', '-bf', '2', '-threads', '2', '-aspect', '16:9', '-pix_fmt', 'yuv420p',
      '-c:a', 'ac3', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-muxdelay', '0', '-f', 'mpegts', partial]);
    const result = await verify(ffmpeg, ffprobe, partial, expectedDuration, normalization.truePeak);
    const after = await stat(input.file);
    if (after.size !== input.info.size || after.mtimeMs !== input.info.mtimeMs) throw new Error(`Source changed during processing: ${item.file}`);
    await rename(partial, output);
    const final = await stat(output);
    return { ...result, size: final.size, mtimeMs: final.mtimeMs };
  } catch (error) {
    await unlink(partial).catch(() => {});
    throw error;
  }
}

async function mapLimit(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

async function main() {
  const options = argsFrom(process.argv.slice(2));
  if (options.help) { console.log(usage()); return; }
  const configPath = path.join(process.cwd(), 'config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!config.ffmpeg || !config.ffprobe) throw new Error('Set ffmpeg and ffprobe in config.json');
  const [sourceRoot, itemsText] = await Promise.all([realpath(options.source), readFile(options.items, 'utf8')]);
  const items = JSON.parse(itemsText.replace(/^\uFEFF/, ''));
  if (!Array.isArray(items)) throw new Error('Items JSON must contain an array');
  const airable = items.filter(item => item?.airable === true).map(reviewedItem);
  let selected = airable;
  if (options.ids) {
    const unknown = [...options.ids].filter(id => !airable.some(item => item.id === id));
    if (unknown.length) throw new Error(`Unknown or non-airable IDs: ${unknown.join(', ')}`);
    selected = airable.filter(item => options.ids.has(item.id));
  }
  if (options.limit !== undefined) selected = selected.slice(0, options.limit);
  const outDir = path.resolve(options.out);
  if (options.manifest && (options.ids || options.limit !== undefined || outDir.toLowerCase() !== path.resolve(DEFAULT_OUT).toLowerCase())) {
    throw new Error('--manifest requires a complete run in the production output directory');
  }
  const statusFile = path.resolve(options.status ?? path.join(outDir, 'vhs-cut-status.json'));
  const preflight = planVhsCuts(selected, { sourceRoot, outputDir: outDir });
  await mkdir(outDir, { recursive: true });
  const signatures = {};
  const inputs = new Map();
  for (const item of preflight) {
    if (inputs.has(item.file)) continue;
    const input = await realpath(item.inputFile);
    if (!isInside(sourceRoot, input)) throw new Error(`Source escapes the read-only source root: ${item.file}`);
    const info = await stat(input);
    if (!info.isFile() || !info.size) throw new Error(`Source is empty or not a file: ${item.file}`);
    signatures[item.file] = `${info.size}:${info.mtimeMs}`;
    inputs.set(item.file, { file: input, info });
  }
  const previous = JSON.parse(await readFile(statusFile, 'utf8').catch(error => error.code === 'ENOENT' ? '{"items":[]}' : Promise.reject(error)));
  if (!previous || !Array.isArray(previous.items)) throw new Error('Status JSON must contain an items array');
  const records = new Map(previous.items.map(record => [record.id, record]));
  const normalization = new AudioNormalization({ enabled: true, ...config.audioNormalization },
    { file: path.join(outDir, '.audio-loudness-cache.json') });
  if (!normalization.profile) throw new Error('Enable audioNormalization in config.json to cut VHS clips');
  await normalization.init();
  const outputStats = new Map();
  for (const item of preflight) {
    const info = await stat(item.outputFile).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (info?.isFile()) outputStats.set(item.id, info);
  }
  const plan = planVhsCuts(selected, { sourceRoot, outputDir: outDir, sourceSignatures: signatures,
    profile: normalization.profile, previous: records, outputStats });
  let writeTail = Promise.resolve();
  const persist = () => {
    writeTail = writeTail.then(() => atomicJson(statusFile, { version: 1, profile: PROFILE,
      updatedAt: new Date().toISOString(), completed: [...records.values()].filter(item => item.status === 'completed').length,
      failed: [...records.values()].filter(item => item.status === 'failed').length,
      planned: selected.length, items: [...records.values()] }));
    return writeTail;
  };
  await mapLimit(plan, options.concurrency, async item => {
    if (item.skip) return;
    const input = inputs.get(item.file);
    const output = item.outputFile;
    records.set(item.id, { ...item, outputFile: output, status: 'processing', size: null, mtimeMs: null });
    await persist();
    try {
      const result = await render({ ffmpeg: config.ffmpeg, ffprobe: config.ffprobe, normalization, item,
        input, output, expectedDuration: item.end - item.start });
      records.set(item.id, { ...item, outputFile: output, status: 'completed', ...result });
    } catch (error) {
      const message = error.stderr?.trim() || error.message;
      records.set(item.id, { ...item, outputFile: output, status: 'failed', error: message, size: null, mtimeMs: null });
      console.error(`${item.id}: ${message}`);
    }
    await persist();
  });
  await normalization.flush();
  const complete = plan.filter(item => records.get(item.id)?.status === 'completed');
  const failed = plan.length - complete.length;
  const skipped = plan.filter(item => item.skip).length;
  const minutes = complete.reduce((sum, item) => sum + records.get(item.id).duration, 0) / 60;
  console.log(`VHS cuts: ${complete.length - skipped} cut, ${skipped} skipped, ${failed} failed of ${plan.length}; ${minutes.toFixed(2)} min; status: ${statusFile}`);
  if (options.manifest && !failed) {
    await atomicJson(path.resolve(options.manifest), complete.map(item => manifestRow(item, records.get(item.id))));
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
