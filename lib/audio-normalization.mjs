import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MEASUREMENT_PROFILE = 'stereo-ebur128-v1';
const ENCODE_PROFILE = 'stereo-true-peak-v2';
export const AUDIO_PROCESS_TIMEOUT = 10 * 60_000;
const MAX_BOOST_DB = 15;
const MAX_LOUDNESS_ENTRIES = 1000;

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function stereoFilter({ channels, layout } = {}) {
  const filters = ['aformat=sample_fmts=fltp'];
  if (channels === 1) {
    filters.push('pan=stereo|FL=0.7071*c0|FR=0.7071*c0');
  } else if (channels === 6 && ['5.1', '5.1(side)'].includes(layout)) {
    const [left, right] = layout === '5.1(side)' ? ['SL', 'SR'] : ['BL', 'BR'];
    filters.push(`pan=stereo|FL=0.80*FL+0.95*FC+0.45*${left}|FR=0.80*FR+0.95*FC+0.45*${right}`);
  }
  filters.push('aresample=48000:ochl=stereo:osf=fltp:clev=0.95:slev=0.45');
  return filters.join(',');
}

export function loudnessGain(integrated, targetLufs) {
  // EBU R128 reports -70 for silence. Keep silent assets silent.
  return Number.isFinite(integrated) && integrated > -70 ? Math.min(MAX_BOOST_DB, targetLufs - integrated) : 0;
}

export function normalizationFilter(measurement, { targetLufs, truePeak }) {
  const gain = loudnessGain(measurement.integrated, targetLufs);
  // Four-times oversampling lets the lookahead limiter catch intersample peaks.
  // Leave 1 dB for the subsequent resampling and lossy AAC encode.
  const ceiling = 10 ** ((truePeak - 1) / 20);
  return `${stereoFilter(measurement)},volume=${gain.toFixed(2)}dB,aresample=192000,alimiter=limit=${ceiling.toFixed(8)}:attack=5:release=50:level=0:latency=1,aresample=48000`;
}

export function readEbur128(stderr) {
  const number = '(-?(?:\\d+(?:\\.\\d+)?|inf))';
  const summary = stderr.slice(stderr.lastIndexOf('Integrated loudness:'));
  const integrated = new RegExp(`\\bI:\\s*${number}\\s+LUFS`, 'i').exec(summary)?.[1];
  const peak = new RegExp(`\\bPeak:\\s*${number}\\s+dBFS`, 'i').exec(summary)?.[1];
  if (!Number.isFinite(Number(integrated)) || peak === undefined) throw new Error('FFmpeg returned no EBU R128 summary');
  return { integrated: Number(integrated), peak: peak === '-inf' ? null : Number(peak) };
}

/** Cache input measurements independently of the target used for encoding. */
export class AudioNormalization {
  constructor({ enabled = false, targetLufs = -16, truePeak = -1.5 } = {}, { file, logger = console, maxEntries = MAX_LOUDNESS_ENTRIES } = {}) {
    if (typeof enabled !== 'boolean' || !Number.isFinite(targetLufs) || targetLufs < -40 || targetLufs > -5 ||
        !Number.isFinite(truePeak) || truePeak < -12 || truePeak > 0) {
      throw new TypeError('Invalid audioNormalization settings');
    }
    this.targetLufs = targetLufs;
    this.truePeak = truePeak;
    this.profile = enabled ? digest([MEASUREMENT_PROFILE, ENCODE_PROFILE, targetLufs, truePeak]).slice(0, 12) : '';
    this.file = file;
    this.logger = logger;
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_LOUDNESS_ENTRIES;
    this.entries = {};
    this.order = [];
    this.pending = new Map();
    this.saveTail = Promise.resolve();
    this.dirty = false;
  }

  async init() {
    if (!this.profile || !this.file) return;
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.version === MEASUREMENT_PROFILE && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
        this.entries = data.entries;
        this.order = Object.keys(this.entries);
        this.#enforceBound();
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.warn?.('audio.loudness.cache.read', error);
    }
  }

  #touch(key) {
    const index = this.order.indexOf(key);
    if (index >= 0) this.order.splice(index, 1);
    this.order.push(key);
  }

  #enforceBound() {
    while (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      delete this.entries[oldest];
    }
  }

  #scheduleSave() {
    this.dirty = true;
    this.saveTail = this.saveTail.then(() => this.#flushSave()).catch(error => this.logger.warn?.('audio.loudness.cache.write', error));
  }

  async #flushSave() {
    if (!this.dirty) return;
    this.dirty = false;
    const snapshot = { ...this.entries };
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: MEASUREMENT_PROFILE, entries: snapshot }) + '\n');
      await rename(temp, this.file);
    } finally {
      await unlink(temp).catch(() => {});
    }
    if (this.dirty) return this.#flushSave();
  }

  async measure({ file, size, mtime, index = 0, start, duration, input }, run) {
    const key = digest([file, size, mtime, index, start, duration, input]);
    const cached = this.entries[key];
    if (cached && Number.isFinite(cached.integrated) && Number.isInteger(cached.channels)) {
      this.#touch(key);
      return cached;
    }
    if (this.pending.has(key)) return this.pending.get(key);
    const task = (async () => {
      let channels = 2, layout = 'stereo';
      if (!input) {
        const { stdout } = await run('probe', ['-v', 'error', '-select_streams', `a:${index}`,
          '-show_entries', 'stream=channels,channel_layout', '-of', 'json', file]);
        const stream = JSON.parse(stdout).streams?.[0];
        if (!stream?.channels) throw new Error(`Audio stream ${index} is unavailable for loudness measurement`);
        channels = stream.channels;
        layout = stream.channel_layout ?? '';
      }
      const args = ['-hide_banner', '-nostdin', '-loglevel', 'info', '-threads', '1', '-filter_threads', '1',
        ...(input ?? [...(start > 0 ? ['-ss', String(start)] : []), '-i', file]),
        ...(duration == null ? [] : ['-t', String(duration)]),
        '-map', `0:a:${index}`, '-af', `${stereoFilter({ channels, layout })},ebur128=peak=true:framelog=verbose`, '-f', 'null', '-'];
      const { stderr } = await run('encode', args);
      const value = { ...readEbur128(stderr), channels, layout };
      this.entries[key] = value;
      this.#touch(key);
      this.#enforceBound();
      if (this.file) this.#scheduleSave();
      return value;
    })();
    this.pending.set(key, task);
    try { return await task; } finally { this.pending.delete(key); }
  }

  filter(measurement) { return normalizationFilter(measurement, this); }

  async verifyOutput(file, run) {
    const corrected = file.replace(/\.[^.]+\.partial\.mp4$/, `.${randomUUID().replaceAll('-', '')}.partial.mp4`);
    const destination = corrected === file ? `${file}.peak.partial.mp4` : corrected;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const { stderr } = await run('encode', ['-hide_banner', '-nostdin', '-loglevel', 'info', '-threads', '1',
          '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-']);
        const levels = readEbur128(stderr);
        // The ebur128 summary rounds to one decimal place.
        if (levels.peak === null || levels.peak <= this.truePeak - 0.05) return levels;
        if (attempt === 2) break;
        const gain = this.truePeak - levels.peak - 1;
        // Keep the encoded video and attenuate the decoded AAC if it overshoots.
        await run('encode', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-threads', '1', '-i', file,
          '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', `volume=${(gain - attempt).toFixed(2)}dB`,
          '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', destination]);
        await rename(destination, file);
      }
      throw new Error('AAC audio exceeds the configured true peak');
    } finally {
      await unlink(destination).catch(() => {});
    }
  }

  flush() { return this.saveTail; }
}
