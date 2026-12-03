import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';

export const SEGMENT_SECONDS = 6;
const run = promisify(execFile);

function seekOf(source) {
  // FFmpeg repeats the seek-adjusted timestamps on the next loop when an
  // input seek is combined with stream_loop. Start repeating idents at frame 0.
  return source.loopSeconds ? 0 : source.offset;
}

export function remuxArgs(source, prefix, { readrate = 1 } = {}) {
  const seek = seekOf(source);
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-copyts',
    ...(Number.isFinite(readrate) ? ['-readrate', String(readrate), '-readrate_initial_burst', '20'] : []),
    ...(source.loopSeconds ? ['-stream_loop', '-1'] : []),
    '-ss', seek.toFixed(3), '-i', source.file,
    '-t', (seek + (source.end - source.from) / 1000).toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy',
    '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_list_size', readrate === 1 ? '8' : '0',
    '-hls_flags', 'temp_file+omit_endlist', '-hls_segment_options', 'mpegts_copyts=1',
    '-hls_segment_filename', prefix + '-%06d.ts', prefix + '.m3u8',
  ];
}

async function firstVideoTime(ffprobe, file) {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=start_time', '-of', 'json', file], { windowsHide: true, timeout: 4_000 });
  const timestamp = Number(JSON.parse(stdout).streams?.[0]?.start_time);
  if (!Number.isFinite(timestamp)) throw new Error('Remuxed segment has no video timestamp');
  return timestamp;
}

/** FFmpeg atomically publishes its private playlist after each completed segment. */
export function startRemux({ ffmpeg, ffprobe, dir, prefix, source, onSegment, onDone, readrate = 1 }) {
  const child = spawn(ffmpeg, remuxArgs(source, prefix, { readrate }), {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const seek = seekOf(source);
  let shift = source.from - seek * 1000;
  let stderr = '', failure, count = 0, timestamp, stopped = false, reading = null;

  async function collect() {
    const playlist = await readFile(path.join(dir, prefix + '.m3u8'), 'utf8').catch(error => {
      if (['ENOENT', 'EPERM', 'EBUSY'].includes(error.code)) return '';
      throw error;
    });
    const entries = playlist.matchAll(/^#EXTINF:([\d.]+),[^\r\n]*\r?\n([a-f0-9]{16}-(\d{6})\.ts)\r?$/gm);
    for (const [, value, name, sequence] of entries) {
      if (stopped) return;
      const index = Number(sequence);
      if (index < count) continue;
      if (index !== count || !name.startsWith(prefix + '-')) throw new Error('FFmpeg staging playlist skipped a segment');
      const file = path.join(dir, name);
      if (timestamp === undefined) {
        timestamp = await firstVideoTime(ffprobe, file);
        // A muxer offset for B-frames or AAC priming is not a change to the
        // scheduled start when the first frame of the clip is on air.
        if (seek === 0) shift -= timestamp * 1000;
      }
      if (stopped) return;
      const duration = Number(value);
      if (!(duration > 0)) throw new Error('Invalid HLS segment duration');
      const start = shift + timestamp * 1000;
      timestamp += duration;
      count++;
      onSegment({ name, path: file, start, end: shift + timestamp * 1000, duration });
    }
  }

  function readPlaylist() {
    if (stopped || failure) return;
    reading ??= collect().catch(error => {
      failure = error;
      child.kill();
    }).finally(() => { reading = null; });
    return reading;
  }

  const timer = setInterval(readPlaylist, 150);
  timer.unref();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  child.once('error', error => { failure = error; });
  const done = new Promise(resolve => {
    child.once('close', async code => {
      clearInterval(timer);
      await reading;
      await readPlaylist();
      if (!stopped) onDone(failure ?? (code === 0 && count ? null : new Error('HLS remux failed: ' + (stderr || code))));
      resolve();
    });
  });
  return { done, stop() { stopped = true; child.kill(); } };
}
