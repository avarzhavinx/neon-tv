// Stage 1 of the "vhs" task: segment the 2000s TV-recording compilation into
// candidate clips and emit contact sheets for a later human/vision review.
//
// Signals (per file): ffmpeg scene detection, blackdetect and silencedetect.
// Those are combined by lib/segment-boundaries.mjs into candidate segments.
// For every segment we also measure EBU R128 loudness and render a 6-frame
// contact sheet with the segment id burned in.
//
// Outputs (all outside the repo, in the scratchpad):
//   <out>/sheets/<id>.png   contact sheets
//   <out>/candidates.json   segment list
//   <out>/candidates.md     human-readable summary
//
// The source media on D: is treated as read-only; nothing is written there and
// no clip files are encoded in this stage.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { segmentFile } from '../lib/segment-boundaries.mjs';
import { readEbur128 } from '../lib/audio-normalization.mjs';
import { scanZeroRanges, parsePacketPositions, rangesToTimeRanges, markDamagedSegments, DEFAULT_HOLE_MARGIN_SECONDS } from '../lib/vhs-holes.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_SOURCE = 'D:\\Media\\Clips\\TV compilation 1996-2005';
const DEFAULT_OUT = 'D:\\Media\\Clips\\segments';
const FONT = 'C\\:/Windows/Fonts/arial.ttf';
const DETECT_TIMEOUT = 20 * 60_000;
const LOUDNESS_TIMEOUT = 15 * 60_000;
const SHEET_TIMEOUT = 5 * 60_000;

function usage() {
  return [
    'Usage: node scripts/segment-vhs.mjs [options]',
    '  --source <dir>       input directory (default: the MUZ TV/MTV compilation)',
    '  --out <dir>          output directory (default: scratchpad/vhs)',
    '  --limit <n>          process only the first n readable files',
    '  --files <names>      comma-separated filename list (default: every *.mp4)',
    '  --concurrency <n>    max concurrent ffmpeg processes (default 3)',
    '  --no-loudness        skip per-segment EBU R128 measurement',
    '  --no-sheets          skip contact-sheet generation',
  ].join('\n');
}

function argsFrom(argv) {
  const options = { source: DEFAULT_SOURCE, out: DEFAULT_OUT, concurrency: 3 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (key === '--no-loudness') { options.loudness = false; continue; }
    if (key === '--no-sheets') { options.sheets = false; continue; }
    if (!['--source', '--out', '--limit', '--files', '--concurrency'].includes(key) || !argv[i + 1]) {
      throw new Error(`Unknown or incomplete option: ${key}`);
    }
    options[key.slice(2)] = argv[++i];
  }
  if (options.limit !== undefined) options.limit = Number(options.limit);
  if (options.concurrency !== undefined) options.concurrency = Number(options.concurrency);
  return options;
}

/** Global ffmpeg concurrency limiter. */
class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.limit) await new Promise(resolve => this.queue.push(resolve));
    this.active += 1;
    try { return await fn(); } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const round = (value, digits) => Number(value.toFixed(digits));

function issueNumber(name) {
  const match = /Выпуск[_\s]*(\d+)/i.exec(name);
  return match ? Number(match[1]) : null;
}

function parseFrameRate(value) {
  const [num, den] = String(value ?? '').split('/').map(Number);
  return num && den ? num / den : Number.isFinite(num) ? num : 25;
}

function parseSceneTimes(stderr) {
  const times = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    const match = /pts_time:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (match) times.push(Number(match[1]));
  }
  return times;
}

function parseBlack(stderr) {
  const intervals = [];
  const regex = /black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)\s+black_duration:(\d+(?:\.\d+)?)/g;
  let match;
  while ((match = regex.exec(stderr))) {
    intervals.push({ start: Number(match[1]), end: Number(match[2]), duration: Number(match[3]) });
  }
  return intervals;
}

function parseSilence(stderr) {
  const intervals = [];
  let pending = null;
  for (const line of String(stderr).split(/\r?\n/)) {
    const start = /silence_start:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (start && pending === null) pending = Number(start[1]);
    const end = /silence_end:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (end && pending !== null) {
      const startTime = pending;
      pending = null;
      intervals.push({ start: startTime, end: Number(end[1]), duration: Number(end[1]) - startTime });
    }
  }
  if (pending !== null) intervals.push({ start: pending, end: Infinity, duration: Infinity });
  return intervals;
}

async function probe(ffprobe, file) {
  try {
    const { stdout } = await execFileAsync(ffprobe, ['-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', file],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const meta = JSON.parse(stdout);
    const duration = Number(meta.format?.duration);
    const video = (meta.streams ?? []).find(stream => stream.codec_type === 'video');
    const audio = (meta.streams ?? []).find(stream => stream.codec_type === 'audio');
    if (!Number.isFinite(duration) || duration <= 0 || !video) return null;
    return { duration, fps: parseFrameRate(video.r_frame_rate), hasAudio: Boolean(audio) };
  } catch {
    return null;
  }
}

/** Reads the video packet (pts_time, pos) map for a file via ffprobe. */
async function probePacketPositions(ffprobe, file) {
  try {
    const { stdout } = await execFileAsync(ffprobe, ['-v', 'error', '-select_streams', 'v',
      '-show_entries', 'packet=pts_time,pos', '-of', 'csv=p=0', file],
      { windowsHide: true, maxBuffer: 512 * 1024 * 1024 });
    return parsePacketPositions(stdout);
  } catch {
    return [];
  }
}

/** Finds zero-filled byte ranges and maps them to time ranges. */
async function detectHoles(ffprobe, file) {
  const { size, ranges } = scanZeroRanges(file);
  if (ranges.length === 0) return { size, byteRanges: [], timeRanges: [] };
  const packets = await probePacketPositions(ffprobe, file);
  return { size, byteRanges: ranges, timeRanges: rangesToTimeRanges(ranges, packets) };
}

function makeSheetId(fileIndex, segmentIndex) {
  return `${String(fileIndex).padStart(2, '0')}-${String(segmentIndex + 1).padStart(3, '0')}`;
}

const main = async () => {
  const options = argsFrom(process.argv.slice(2));
  if (options.help) { console.log(usage()); return; }
  const project = process.cwd();
  const config = JSON.parse(await readFile(path.join(project, 'config.json'), 'utf8'));
  const ffmpeg = config.ffmpeg;
  const ffprobe = config.ffprobe;
  if (!ffmpeg || !ffprobe) throw new Error('Set ffmpeg and ffprobe in config.json');
  const semaphore = new Semaphore(options.concurrency);
  const outDir = path.resolve(options.out);
  const sheetsDir = path.join(outDir, 'sheets');
  await mkdir(sheetsDir, { recursive: true });

  const run = (args, { timeout = DETECT_TIMEOUT } = {}) => semaphore.run(async () => {
    try {
      const { stdout, stderr } = await execFileAsync(ffmpeg, ['-hide_banner', '-nostdin', ...args],
        { windowsHide: true, maxBuffer: 512 * 1024 * 1024, timeout });
      return { ok: true, stdout, stderr };
    } catch (error) {
      return { ok: false, stdout: error.stdout ?? '', stderr: error.stderr ?? '', message: error.message };
    }
  });

  const names = (await readdir(options.source)).filter(name => /\.mp4$/i.test(name));
  names.sort((a, b) => (issueNumber(a) ?? 0) - (issueNumber(b) ?? 0) || a.localeCompare(b));
  const selected = options.files ? options.files.split(',').map(name => name.trim()) : names;

  const files = [];
  const unreadable = [];
  for (const name of selected) {
    const file = path.join(options.source, name);
    const info = await probe(ffprobe, file);
    if (!info) { unreadable.push({ name, reason: 'ffprobe could not read a usable video stream/duration' }); continue; }
    files.push({ name, file, ...info, fileIndex: issueNumber(name) ?? (files.length + 1) });
    if (options.limit && files.length >= options.limit) break;
  }

  const candidates = [];
  const perFile = [];
  let sceneCount = 0;
  let blackCount = 0;
  let silenceCount = 0;

  for (const entry of files) {
    const { file, name, fileIndex, duration, hasAudio } = entry;
    const holeInfo = await detectHoles(ffprobe, file);
    const [scene, black, silence] = await Promise.all([
      run(['-loglevel', 'info', '-i', file, '-vf', "select='gt(scene,0.35)',showinfo", '-an', '-f', 'null', 'NUL']),
      run(['-loglevel', 'info', '-i', file, '-vf', 'blackdetect=d=0.4:pix_th=0.10', '-an', '-f', 'null', 'NUL']),
      run(['-loglevel', 'info', '-i', file, '-af', 'silencedetect=noise=-35dB:d=0.4', '-vn', '-f', 'null', 'NUL']),
    ]);

    const sceneTimes = scene.ok ? parseSceneTimes(scene.stderr) : [];
    const blackIntervals = black.ok ? parseBlack(black.stderr) : [];
    const silenceIntervals = silence.ok ? parseSilence(silence.stderr) : [];
    sceneCount += sceneTimes.length;
    blackCount += blackIntervals.length;
    silenceCount += silenceIntervals.length;

    const { boundaries, segments } = segmentFile({
      sceneTimes, blackIntervals, silenceIntervals, duration,
    });

    const marked = markDamagedSegments(segments, holeInfo.timeRanges, DEFAULT_HOLE_MARGIN_SECONDS);

    const loudness = hasAudio && options.loudness !== false
      ? await mapLimit(marked, options.concurrency, segment => segment.damaged ? null : measureLoudness(run, file, segment))
      : marked.map(() => null);

    const sheets = options.sheets !== false
      ? await mapLimit(marked, options.concurrency, (segment, index) =>
        segment.damaged ? null : makeContactSheet(run, file, segment, makeSheetId(fileIndex, index), sheetsDir, duration))
      : marked.map(() => null);

    const records = marked.map((segment, index) => ({
      id: makeSheetId(fileIndex, index),
      file: name,
      fileIndex,
      start: round(segment.start, 2),
      end: round(segment.end, 2),
      duration: round(segment.duration, 2),
      type: segment.type,
      confidence: round(segment.confidence, 3),
      damaged: segment.damaged === true,
      loudness: loudness[index] ? { integrated: round(loudness[index].integrated, 1), peak: loudness[index].peak == null ? null : round(loudness[index].peak, 1) } : null,
      sheet: sheets[index] ? `sheets/${path.basename(sheets[index])}` : null,
    }));
    candidates.push(...records);
    const holesBytes = holeInfo.byteRanges.reduce((sum, range) => sum + range.size, 0);
    perFile.push({ file: name, fileIndex, duration: round(duration, 1), segments: records.length, boundaries: boundaries.length, damaged: records.filter(r => r.damaged).length, holesBytes });

    const typeCounts = {};
    for (const record of records) typeCounts[record.type] = (typeCounts[record.type] ?? 0) + 1;
    const holeNote = holeInfo.timeRanges.length ? ` holes=${holeInfo.timeRanges.length}` : '';
    console.log(`[segment-vhs] ${name}: ${records.length} segments (${Object.entries(typeCounts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'})${holeNote}, ${records.filter(r => r.damaged).length} damaged`);
  }

  await writeFile(path.join(outDir, 'candidates.json'), `${JSON.stringify(candidates, null, 2)}\n`, 'utf8');
  await writeFile(path.join(outDir, 'candidates.md'), buildSummary({ files, perFile, unreadable, candidates, sceneCount, blackCount, silenceCount }), 'utf8');

  const totalMinutes = candidates.reduce((sum, c) => sum + c.duration, 0) / 60;
  const damagedMinutes = candidates.filter(c => c.damaged).reduce((sum, c) => sum + c.duration, 0) / 60;
  console.log(`[segment-vhs] done: ${files.length} files, ${candidates.length} segments, ${totalMinutes.toFixed(1)} min (${damagedMinutes.toFixed(1)} damaged); ${unreadable.length} unreadable file(s); scenes=${sceneCount} black=${blackCount} silence=${silenceCount}`);
};

async function measureLoudness(run, file, segment) {
  const { ok, stderr } = await run(['-loglevel', 'info', '-threads', '1', '-filter_threads', '1',
    '-ss', String(round(segment.start, 3)), '-t', String(round(segment.duration, 3)),
    '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', 'NUL'],
    { timeout: LOUDNESS_TIMEOUT });
  if (!ok) return null;
  try { return readEbur128(stderr); } catch { return null; }
}

async function makeContactSheet(run, file, segment, id, sheetsDir, fileDuration) {
  const out = path.join(sheetsDir, `${id}.jpg`);
  if (existsSync(out)) return out;
  const tmp = path.join(sheetsDir, '.tmp', id);
  await mkdir(tmp, { recursive: true });
  const frames = [];
  try {
    const count = 6;
    const low = Math.min(segment.end - 0.05, (Number.isFinite(fileDuration) ? fileDuration : Infinity) - 0.5);
    for (let i = 0; i < count; i++) {
      const ideal = segment.start + ((i + 0.5) / count) * segment.duration;
      const position = round(Math.max(segment.start + 0.05, Math.min(ideal, low)), 3);
      const frame = path.join(tmp, `f${i}.jpg`);
      const ok = await extractFrame(run, file, frame, [position, round(segment.start, 3), round(segment.start + 0.2, 3)]);
      if (!ok) throw new Error(`frame extraction failed for ${id}`);
      frames.push(frame);
    }
    const filter = `[0][1][2][3][4][5]xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0` +
      `,drawtext=fontfile='${FONT}':text='${id}':fontsize=16:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=6:x=8:y=8`;
    const result = await run(['-loglevel', 'error', ...frames.flatMap(f => ['-i', f]), '-filter_complex', filter, '-frames:v', '1', '-y', out], { timeout: SHEET_TIMEOUT });
    if (!result.ok || !existsSync(out)) throw new Error(`sheet composition failed for ${id}`);
    return out;
  } catch {
    return null;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function extractFrame(run, file, frame, positions) {
  for (const position of positions) {
    if (!Number.isFinite(position) || position < 0) continue;
    const result = await run(['-loglevel', 'error', '-ss', String(position), '-i', file,
      '-frames:v', '1', '-vf', 'scale=320:-2', '-y', frame], { timeout: SHEET_TIMEOUT });
    if (result.ok && existsSync(frame)) return true;
  }
  return false;
}

function buildSummary({ files, perFile, unreadable, candidates, sceneCount, blackCount, silenceCount }) {
  const lines = [];
  const totalMinutes = candidates.reduce((sum, c) => sum + c.duration, 0) / 60;
  const damagedMinutes = candidates.filter(c => c.damaged).reduce((sum, c) => sum + c.duration, 0) / 60;
  const damaged = candidates.filter(c => c.damaged);
  lines.push('# NEON TV — VHS segmentation candidates (stage 1)');
  lines.push('');
  lines.push(`Generated ${new Date().toISOString()}.`);
  lines.push('');
  lines.push(`- Readable files: ${files.length}`);
  lines.push(`- Unreadable files: ${unreadable.length}`);
  lines.push(`- Candidate segments: ${candidates.length}`);
  lines.push(`- Total candidate duration: ${totalMinutes.toFixed(1)} min`);
  lines.push(`- Usable duration: ${(totalMinutes - damagedMinutes).toFixed(1)} min`);
  lines.push(`- Damaged (never aired): ${damaged.length} segments, ${damagedMinutes.toFixed(1)} min`);
  lines.push(`- Signals: ${sceneCount} scene changes, ${blackCount} black gaps, ${silenceCount} silence gaps`);
  lines.push('');
  lines.push('## Per file');
  lines.push('');
  lines.push('| File | Duration | Segments | Damaged | Holes (MiB) |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const row of perFile) {
    const holesMiB = row.holesBytes ? `${Math.round(row.holesBytes / (1024 * 1024))}` : '0';
    lines.push(`| ${row.file} | ${row.duration}s | ${row.segments} | ${row.damaged} | ${holesMiB} |`);
  }
  if (unreadable.length) {
    lines.push('');
    lines.push('## Unreadable (skipped)');
    lines.push('');
    for (const row of unreadable) lines.push(`- ${row.name} — ${row.reason}`);
  }
  lines.push('');
  lines.push('## Type counts (heuristic)');
  lines.push('');
  const counts = {};
  for (const record of candidates) counts[record.type] = (counts[record.type] ?? 0) + 1;
  const damagedCounts = {};
  for (const record of damaged) damagedCounts[record.type] = (damagedCounts[record.type] ?? 0) + 1;
  for (const [type, count] of Object.entries(counts)) {
    const damagedForType = damagedCounts[type] ?? 0;
    lines.push(`- ${type}: ${count} (${damagedForType} damaged)`);
  }
  lines.push('');
  lines.push('Types are duration-based guesses only: idents 3–15 s, ads 15–60 s, music-video 60–330 s, other otherwise. A vision reviewer must classify these next (stage 2). Segments overlapping a torrent hole (zero-filled bytes) are marked damaged and are never aired.');
  lines.push('');
  return lines.join('\n');
}

main().catch(error => { console.error(error.stack ?? error.message); process.exitCode = 1; });
