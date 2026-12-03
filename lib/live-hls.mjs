import { randomBytes } from 'node:crypto';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { startRemux } from './live-remux.mjs';

const TARGET_SECONDS = 18;
const WINDOW_MS = 60_000;
const RETENTION_MS = 95_000;
const MAX_WINDOW_FILES = 32;
const MAX_FILES = 160;
const LOOKAHEAD_MS = 8_000;
const TICK_MS = 250;
const MIN_READY_SEGMENTS = 3;
const STALE_MS = 2 * TARGET_SECONDS * 1000;
const OWN_FILE = /^[a-f0-9]{16}(?:-\d{6}\.ts|\.m3u8)(?:\.tmp)?$/;

export function formatPlaylist(segments) {
  const first = segments[0];
  const lines = [
    '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-TARGETDURATION:' + TARGET_SECONDS,
    '#EXT-X-MEDIA-SEQUENCE:' + first.sequence,
    '#EXT-X-DISCONTINUITY-SEQUENCE:' + first.discontinuitiesBefore,
  ];
  for (const segment of segments) {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
    lines.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(segment.start).toISOString(),
      '#EXTINF:' + segment.duration.toFixed(3) + ',', '/live/seg/' + segment.name);
  }
  return lines.join('\n') + '\n';
}

export class LiveHls {
  constructor({ dir, ffmpeg, ffprobe, source, logger = console, now = Date.now, idleMs = 60_000, remux = startRemux, readrate = 1 }) {
    Object.assign(this, { dir, ffmpeg, ffprobe, source, logger, now, idleMs, remux, readrate });
    this.window = [];
    this.files = new Map();
    this.sequence = 0;
    this.discontinuities = 0;
    this.lastRequest = -Infinity;
    this.startedAt = null;
    this.nextStart = null;
    this.timer = null;
    this.current = null;
    this.pending = null;
    this.warming = null;
    this.retiring = null;
    this.waiters = new Set();
    this.closed = false;
    this.retryAt = 0;
  }

  async playlist({ waitMs = 5_000 } = {}) {
    if (this.closed) return null;
    this.lastRequest = this.now();
    await this.retiring;
    if (this.closed) return null;
    if (!this.timer) {
      this.startedAt = this.now();
      this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
      this.timer.unref();
    }
    const waiting = new Promise(resolve => {
      if (this.window.length >= MIN_READY_SEGMENTS || !waitMs) return resolve();
      const notify = () => {
        clearTimeout(timeout);
        this.waiters.delete(notify);
        resolve();
      };
      const timeout = setTimeout(notify, waitMs);
      this.waiters.add(notify);
    });
    void this.tick();
    await waiting;
    return this.window.length ? formatPlaylist(this.window) : null;
  }

  file(name) {
    return this.files.get(name)?.path;
  }

  isSlate(name) {
    return this.files.get(name)?.slate;
  }

  status() {
    const segments = this.window.length;
    const last = this.window.at(-1);
    const stale = this.now() - (last?.publishedAt ?? this.startedAt) >= STALE_MS;
    const state = !this.timer ? 'idle' : stale ? 'stalled' :
      segments >= MIN_READY_SEGMENTS ? 'ready' : 'warming';
    return {
      state, ready: state === 'ready', segments,
      lastSegmentAt: last?.publishedAt ?? null, slate: last?.slate ?? null,
    };
  }

  #notify() {
    for (const resolve of this.waiters) resolve();
  }

  async tick() {
    if (this.closed || !this.timer) return;
    const now = this.now();
    if (now - this.lastRequest >= this.idleMs) return this.stop();
    if (!this.warming) {
      this.warming = Promise.resolve(this.source.prewarm(now)).finally(() => { this.warming = null; });
      void this.warming.catch(error => this.logger.warn('live.prewarm.failed', error));
    }
    if (this.pending) return this.pending;
    if (this.current) {
      if (!this.current.finishing && now - this.current.lastOutput > 45_000) {
        this.current.process.stop();
        this.#finish(this.current, new Error('No HLS segment produced for 45 seconds'));
      }
      return;
    }
    if (this.nextStart > now + LOOKAHEAD_MS || now < this.retryAt) return;
    this.pending = this.#start(now).catch(error => {
      this.logger.warn('live.start.failed', error);
      this.#notify();
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  async #start(now) {
    if (this.nextStart === null) {
      await mkdir(this.dir, { recursive: true });
      await this.#removeUnused();
      this.nextStart = now;
    }
    // A long sleep can leave the encoder and the wall clock on different airings.
    const from = Math.max(this.nextStart, now - 30_000);
    const slateOnly = this.forceSlateUntil > from;
    let source;
    try {
      source = await this.source.resolve(from, { slateOnly });
    } catch (error) {
      this.logger.warn('live.source.failed', error);
      source = this.source.fallback(from);
    }
    if (!this.timer || this.closed) return source.release?.();
    const prefix = randomBytes(8).toString('hex');
    const current = { source, coverageEnd: from, added: 0, lastOutput: now };
    try {
      current.process = this.remux({
        ffmpeg: this.ffmpeg, ffprobe: this.ffprobe, dir: this.dir, prefix, source, readrate: this.readrate,
        onSegment: segment => this.#append(current, segment),
        onDone: error => this.#finish(current, error),
      });
      this.current = current;
    } catch (error) {
      source.release?.();
      throw error;
    }
  }

  #append(current, segment) {
    if (current !== this.current) return;
    current.lastOutput = this.now();
    if (segment.duration >= TARGET_SECONDS + 0.5) {
      current.process.stop();
      this.#finish(current, new Error('Source keyframes are too far apart for HLS'));
      return;
    }
    if (segment.duration < 0.001 || segment.start >= current.source.end) return;
    current.coverageEnd = Math.max(current.coverageEnd, segment.end);
    const previous = this.window.at(-1);
    // A copy seek can include pre-roll from the preceding keyframe. Dates
    // must still advance monotonically where two input timelines meet.
    const first = current.added === 0;
    const start = Math.round(previous
      ? Math.max(first ? segment.start : -Infinity, previous.start + previous.duration * 1000)
      : segment.start);
    // A copy cut can include trailing frames or AAC padding past the slot.
    // Keep that padding out of the playlist's clock at the next boundary.
    const durationMs = Math.min(Math.round(segment.duration * 1000), Math.round(current.source.end) - start);
    if (durationMs <= 0) return;
    current.added++;
    const discontinuity = first && this.sequence > 0;
    const entry = {
      ...segment, start, duration: durationMs / 1000, publishedAt: current.lastOutput, slate: current.source.slate === true,
      sequence: this.sequence++, discontinuity, discontinuitiesBefore: this.discontinuities,
    };
    if (discontinuity) this.discontinuities++;
    this.window.push(entry);
    this.files.set(entry.name, entry);
    while (this.window.length > MAX_WINDOW_FILES ||
      (this.window.length > MIN_READY_SEGMENTS && start - this.window[1].start >= WINDOW_MS)) {
      this.window.shift().expires = this.now() + RETENTION_MS;
    }
    for (const [name, file] of this.files) {
      if (file.expires && (file.expires <= this.now() || this.files.size > MAX_FILES)) {
        this.files.delete(name);
        void this.#unlink(name);
      }
    }
    if (this.window.length >= MIN_READY_SEGMENTS) this.#notify();
  }

  #finish(current, error) {
    if (current !== this.current || current.finishing) return;
    current.finishing = true;
    current.source.release?.();
    if (error) {
      this.logger.warn('live.remux.failed', error);
      if (current.source.slate && !current.added) this.retryAt = this.now() + 1_000;
    }
    const covered = !error && current.added && current.coverageEnd + 450 >= current.source.end;
    this.nextStart = covered ? current.source.end : Math.min(current.source.end, current.coverageEnd);
    if (!covered) this.forceSlateUntil = Math.min(current.source.end, this.nextStart + 12_000);
    // A child being killed can still have an open partial TS file.
    current.cleanup = current.process.done.then(async () => {
      await this.#removeUnused();
      if (this.current === current) {
        this.current = null;
        void this.tick();
      }
    });
  }

  async #unlink(name) {
    try { await unlink(path.join(this.dir, name)); }
    catch (error) { if (error.code !== 'ENOENT') this.logger.warn('live.cleanup.failed', error); }
  }

  async #removeUnused() {
    try {
      const names = await readdir(this.dir);
      await Promise.all(names.filter(name => OWN_FILE.test(name) && !this.files.has(name))
        .map(name => this.#unlink(name)));
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.warn('live.cleanup.failed', error);
    }
  }

  stop() {
    if (this.retiring) return this.retiring;
    clearInterval(this.timer);
    this.timer = null;
    this.startedAt = null;
    const current = this.current;
    this.current = null;
    if (current && !current.finishing) {
      current.process.stop();
      current.source.release?.();
    }
    this.nextStart = null;
    this.forceSlateUntil = 0;
    this.retryAt = 0;
    this.window = [];
    this.files.clear();
    this.source.reset();
    this.#notify();
    this.retiring = Promise.allSettled([this.pending, current?.cleanup ?? current?.process.done, this.warming])
      .then(() => this.#removeUnused())
      .finally(() => { this.nextStart = null; this.retiring = null; });
    return this.retiring;
  }

  close() {
    this.closed = true;
    return this.stop();
  }
}
