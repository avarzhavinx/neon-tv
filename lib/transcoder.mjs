import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { AUDIO_PROCESS_TIMEOUT } from './audio-normalization.mjs';

const MAX_QUEUE = 24;
const MAX_ATTEMPTS = 2;
export const DEFAULT_CACHE_MAX_BYTES = 12 * 1024 ** 3;
const TIMEOUT_MS = 60 * 60 * 1000;
const FILM_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const ON_AIR_PRIORITY = 50;
const STALE_PENALTY = 1000;
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const ownPartialPattern = /^\.[A-Za-z0-9_-]+-\d+-\d+-a\d+\.[a-f0-9]+\.partial\.mp4$/;
const cacheNamePattern = /^(.+)-\d+-\d+-a(\d+)(?:-s\d+)?(?:-n[a-f0-9]{12})?(?:-x[^/\\]+)?\.mp4$/;
const PREEMPTED = Symbol('preempted');
const busyCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);

function setProcessPriority(child, priority) {
  if (!Number.isInteger(child?.pid) || child.pid <= 0) return;
  try { os.setPriority(child.pid, priority); } catch { /* best effort; Windows may deny priority changes */ }
}

function sameKeys(left, right) {
  return left.size === right.size && [...left].every(key => right.has(key));
}

function validEpisode(ep, track) {
  if (!ep || typeof ep !== 'object' || !idPattern.test(String(ep.id ?? ''))) throw new TypeError('Invalid episode id');
  if (!Number.isInteger(track) || track < 0) throw new RangeError('Invalid audio track');
  if (!Number.isFinite(ep.size) || !Number.isFinite(ep.mtime) || typeof ep.file !== 'string' || !ep.file) throw new TypeError('Invalid episode source');
}

function externalTrack(ep, track) {
  const value = ep.audio?.[track];
  return typeof value === 'string' ? value : value?.externalFile;
}

export function buildFfmpegArgs(ep, track, output, audioFilter) {
  validEpisode(ep, track);
  const external = externalTrack(ep, track);
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', ep.file];
  if (external) args.push('-i', external);
  args.push('-map', '0:v:0', '-map', external ? '1:a:0' : `0:a:${ep.audio?.[track]?.index ?? track}`,
    '-vf', "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '6',
    ...(audioFilter ? ['-af', audioFilter] : []),
    '-c:a', 'aac', '-b:a', '128k', '-sn', '-movflags', '+faststart', '-progress', 'pipe:1', output);
  return args;
}

function processOnce(spawnImpl, command, args, options, { timeout = TIMEOUT_MS, onProgress, onStderr } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stdoutBuffer = '';
    let stdoutAll = '';
    let stderrTail = '';
    let timer, killTimer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killTimer);
      resolve({ ...result, stderr: stderrTail });
    };
    try {
      child = spawnImpl(command, args, options);
      timer = setTimeout(() => {
        child.kill?.();
        killTimer = setTimeout(() => finish({ code: -1, error: new Error('Process timed out') }), 3000);
        killTimer.unref?.();
      }, timeout);
      timer.unref?.();
      child.stdout?.on('data', chunk => {
        stdoutAll = (stdoutAll + chunk.toString()).slice(-65536);
        stdoutBuffer += chunk.toString();
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (match) onProgress?.(Number(match[1]) / 1e6);
        }
      });
      child.stderr?.on('data', chunk => {
        stderrTail = (stderrTail + chunk.toString()).slice(-8192);
        onStderr?.(stderrTail);
      });
      child.once('error', error => finish({ code: -1, error, stdout: stdoutAll }));
      child.once('close', (code, signal) => finish({ code: code ?? -1, signal, stdout: stdoutAll, ...(killTimer ? { error: new Error('Process timed out') } : {}) }));
    } catch (error) { finish({ code: -1, error }); }
  });
}

export class Transcoder {
  constructor({ cacheDir, ffmpeg, ffprobe, maxBytes = DEFAULT_CACHE_MAX_BYTES, logger = console, concurrency = 1, spawnImpl = spawn, maxQueue = MAX_QUEUE, timeout, trimRetryMs = 30000, audioNormalization } = {}) {
    if (!cacheDir || !ffmpeg || !ffprobe) throw new TypeError('cacheDir, ffmpeg and ffprobe are required');
    if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes must be a finite nonnegative number');
    this.cacheDir = path.resolve(cacheDir); this.ffmpeg = ffmpeg; this.ffprobe = ffprobe;
    this.audioNormalization = audioNormalization;
    this.maxBytes = maxBytes; this.logger = logger; this.concurrency = Math.max(1, Math.floor(concurrency));
    this.spawnImpl = spawnImpl; this.maxQueue = maxQueue; this.timeout = timeout ?? TIMEOUT_MS; this.filmTimeout = timeout ?? FILM_TIMEOUT_MS;
    this.jobs = new Map(); this.queue = []; this.active = new Map(); this.protectedKeys = new Set(); this.scheduledKeys = new Set(); this.livePriorities = new Map(); this.streamPins = new Map(); this.ownedChildren = new Set(); this.closed = false;
    this.cacheUsedBytes = 0; this.cacheFiles = 0;
    this.pinFiles = new Map(); this.validated = new Map(); this.validating = new Map(); this.trimPromise = null; this.trimTimer = null; this.trimRetryMs = trimRetryMs;
    this.loggedAudioFallbacks = new Map();
    this.metrics = { cacheHits: 0, cacheMisses: 0, encodes: 0, preemptions: 0, queueWaitMsTotal: 0, queueWaitMsLast: 0, queueWaitMsMax: 0, encodeMsTotal: 0, encodeMsLast: 0, encodeMsMax: 0 };
  }

  key(ep, track) { return `${ep.id}/${track}`; }
  sourceStamp(ep, track, externalFingerprint = '', profile = this.audioNormalization?.profile) {
    const extra = externalTrack(ep, track);
    // A viewer track number can now select a different stream after sorting.
    const index = ep.audio?.[track]?.index ?? track;
    const selected = profile || (ep.audioLanguage && (!ep.legacyTrusted || index !== track)) ? `-s${index}` : '';
    const externalId = selected && extra ? `-${createHash('sha256').update(String(extra)).digest('hex').slice(0, 12)}` : '';
    return `${ep.size}-${Math.round(ep.mtime)}-a${track}${selected}${profile ? `-n${profile}` : ''}${extra ? `-x${externalFingerprint || extra}${externalId}` : ''}`;
  }
  async externalFingerprint(ep, track) {
    const external = externalTrack(ep, track);
    if (!external) return '';
    const info = await stat(external);
    return `${info.size}-${Math.round(info.mtimeMs)}`;
  }
  // The external track must still be the version that was approved in the library.
  async approvedExternalFingerprint(ep, track) {
    const fingerprint = await this.externalFingerprint(ep, track);
    const entry = ep.audio?.[track];
    if (fingerprint && entry && typeof entry === 'object' && Number.isFinite(entry.size) && Number.isFinite(entry.mtime) && fingerprint !== `${entry.size}-${Math.round(entry.mtime)}`) {
      const error = new Error('Внешняя звуковая дорожка изменилась, требуется повторное одобрение.'); error.code = 'REAPPROVAL_REQUIRED'; throw error;
    }
    return fingerprint;
  }
  async fileFor(ep, track) { return path.join(this.cacheDir, `${ep.id}-${this.sourceStamp(ep, track, await this.externalFingerprint(ep, track))}.mp4`); }
  async init() {
    await mkdir(this.cacheDir, { recursive: true });
    for (const name of await readdir(this.cacheDir)) if (ownPartialPattern.test(name)) await unlink(path.join(this.cacheDir, name)).catch(() => {});
    await this.scanCacheStats();
    return this;
  }
  async cachedFile(ep, track, { allowLegacy = true } = {}) {
    validEpisode(ep, track);
    let fingerprint;
    try { fingerprint = await this.approvedExternalFingerprint(ep, track); } catch (error) { if (error.code === 'REAPPROVAL_REQUIRED') return null; throw error; }
    const stamp = this.sourceStamp(ep, track, fingerprint);
    if ((await this.currentSourceStamp(ep, track)) !== stamp) return null;
    const stamps = [stamp];
    // Keep streaming the previously cached, same track during a lazy upgrade.
    if (allowLegacy && this.audioNormalization?.profile) stamps.push(this.sourceStamp(ep, track, fingerprint, ''));
    for (const version of stamps) {
      const file = path.join(this.cacheDir, `${ep.id}-${version}.mp4`);
      let info;
      try { info = await stat(file); } catch { continue; }
      if (!info.isFile() || info.size <= 0 || !(await this.validateCached(file, info, ep))) continue;
      this.pinFiles.get(this.key(ep, track))?.add(file);
      return file;
    }
    return null;
  }
  // ffprobe once per file version; a corrupt file is removed so that it is rebuilt once.
  async validateCached(file, info, ep) {
    const memo = this.validated.get(file);
    if (memo && memo.size === info.size && memo.mtimeMs === info.mtimeMs) return true;
    const pending = this.validating.get(file);
    if (pending) return pending;
    const task = (async () => {
      try {
        await this.checkEncoded(file, ep);
        this.validated.set(file, { size: info.size, mtimeMs: info.mtimeMs });
        return true;
      } catch (error) {
        if (error?.code === 'ENOENT' && error.syscall?.startsWith('spawn')) return true; // ffprobe unavailable: cannot judge
        this.validated.delete(file);
        this.logger?.error?.(`Cached file rejected ${path.basename(file)}: ${error.message}`);
        await unlink(file).catch(() => {});
        this.scanCacheStats().catch(() => {});
        for (const [key, job] of this.jobs) if (job.file === file && job.status === 'ready') this.jobs.delete(key);
        return false;
      } finally { this.validating.delete(file); }
    })();
    this.validating.set(file, task);
    return task;
  }
  async checkEncoded(file, ep) {
    const probe = await this.probe(file);
    const duration = Number(probe?.format?.duration ?? probe?.duration);
    const expected = Number(ep.duration);
    if (!(await stat(file)).size || !Number.isFinite(duration)) throw new Error('Encoded file validation failed');
    if (expected > 0 && Math.abs(duration - expected) > Math.max(30, expected * 0.1)) throw new Error('Encoded file validation failed');
    if (Array.isArray(probe?.streams)) {
      const types = probe.streams.map(s => s.codec_type);
      if (!types.includes('video') || !types.includes('audio')) throw new Error('Encoded file has no video or audio stream');
    }
  }
  setProtected(keys = []) {
    this.protectedKeys = new Set(keys);
    this.sortQueue(); this.preemptIfNeeded();
    this.scheduleTrim();
  }
  setProtectedKeys(keys = []) { this.setProtected(keys); }
  // HLS roles expire with the schedule while caller-requested priorities stay with each job.
  setLivePriorities(priorities = new Map()) {
    const next = new Map(priorities);
    if (next.size === this.livePriorities.size && [...next].every(([key, value]) => this.livePriorities.get(key) === value)) return;
    this.livePriorities = next;
    this.sortQueue(); this.preemptIfNeeded();
  }
  setScheduledKeys(keys = []) {
    const next = new Set(keys);
    if (sameKeys(this.scheduledKeys, next)) return;
    this.scheduledKeys = next;
    this.sortQueue(); this.preemptIfNeeded();
    this.scheduleTrim();
  }
  pin(ep, track = 0) {
    validEpisode(ep, track); const key = this.key(ep, track);
    this.streamPins.set(key, (this.streamPins.get(key) ?? 0) + 1);
    if (!this.pinFiles.has(key)) this.pinFiles.set(key, new Set());
    let released = false;
    return () => { if (released) return; released = true; this.#drop(key); };
  }
  #drop(key) {
    const count = this.streamPins.get(key);
    if (!count) return;
    if (count <= 1) { this.streamPins.delete(key); this.pinFiles.delete(key); } else this.streamPins.set(key, count - 1);
    this.scheduleTrim();
  }
  // Runs one cleanup pass when the cache is over its limit; retried later if files are busy.
  scheduleTrim() {
    if (this.closed || this.trimPromise) return this.trimPromise;
    if (this.cacheUsedBytes <= this.maxBytes) return null;
    this.trimPromise = this.trimCache(null).catch(() => {}).finally(() => { this.trimPromise = null; });
    return this.trimPromise;
  }
  publicJob(job) {
    const out = { status: job.status, url: `/media/${job.ep.id}/${job.track}`, progress: job.progress ?? 0 };
    if (job.message) out.message = job.message;
    if (job.attempts != null) out.attempts = job.attempts;
    return out;
  }
  async prepare(ep, track = 0, { priority = 0 } = {}) {
    if (this.closed) throw new Error('Transcoder is closed');
    validEpisode(ep, track);
    const external = externalTrack(ep, track);
    const trackCount = Array.isArray(ep.audio) ? ep.audio.length : ep.audioTracks;
    if (!Number.isInteger(trackCount) || track >= trackCount || (external && typeof external !== 'string' && typeof external !== 'object')) throw new RangeError('Invalid audio track');
    const key = this.key(ep, track), fingerprint = await this.approvedExternalFingerprint(ep, track);
    const stamp = this.sourceStamp(ep, track, fingerprint);
    const file = path.join(this.cacheDir, `${ep.id}-${stamp}.mp4`);
    if ((await this.currentSourceStamp(ep, track)) !== stamp) throw new Error('Episode source changed since library scan');
    if (track === 0 && ep.audioFallback && this.loggedAudioFallbacks.get(ep.id) !== stamp) {
      this.loggedAudioFallbacks.set(ep.id, stamp);
      this.logger?.warn?.('audio.preference.fallback', {
        id: ep.id, showId: ep.filmId ?? ep.showId, requested: ep.audioLanguage,
        fallback: ep.audioFallback, streamIndex: ep.audio?.[0]?.streamIndex,
      });
    }
    const cached = await this.cachedFile(ep, track);
    if (cached === file) {
      this.metrics.cacheHits++;
      const prev = this.jobs.get(key) ?? { ep, track, progress: 100, attempts: 0 };
      Object.assign(prev, { ep, track, key, file, stamp, status: 'ready', progress: 100, message: undefined }); this.jobs.set(key, prev);
      return this.publicJob(prev);
    }
    const legacy = cached && { status: 'ready', url: `/media/${ep.id}/${track}`, progress: 100 };
    let job = this.jobs.get(key);
    if (job?.status === 'ready') { this.jobs.delete(key); job = null; }
    // A different source version (video, external audio or profile) starts with a clean slate.
    if (job && job.stamp !== stamp) { this.supersede(job); job = null; }
    if (job && ['queued', 'encoding'].includes(job.status)) {
      if (priority > job.priority) {
        job.priority = priority;
        if (job.status === 'queued') this.sortQueue();
        else if (job.ep.kind === 'film' && priority >= 0 && !job.runState?.measuring) setProcessPriority(job.runState?.child, os.constants.priority.PRIORITY_NORMAL);
        this.preemptIfNeeded();
      }
      return legacy || this.publicJob(job);
    }
    if (job?.status === 'error' && (Date.now() < (job.retryAt ?? 0) || job.attempts >= MAX_ATTEMPTS)) return legacy || this.publicJob(job);
    this.metrics.cacheMisses++;
    if (this.queue.length >= this.maxQueue) {
      const requestedPriority = this.rawPriority({ key, priority: Number(priority) || 0 });
      const lowest = [...this.queue].sort((a, b) => this.rawPriority(a) - this.rawPriority(b) || b.order - a.order)[0];
      if (!lowest || requestedPriority <= this.rawPriority(lowest)) return legacy || { status: 'error', url: `/media/${ep.id}/${track}`, progress: 0, message: 'Очередь подготовки видео заполнена.' };
      this.queue.splice(this.queue.indexOf(lowest), 1); this.jobs.delete(lowest.key); lowest.status = 'error'; lowest.message = 'Удалено из очереди ради текущего видео.';
    }
    const attempts = job?.attempts ?? 0;
    job = { ...job, ep, track, key, file, legacyFile: cached, status: 'queued', progress: 0, attempts, priority: Number(priority) || 0, stamp, order: Date.now() + Math.random(), queuedAt: Date.now() };
    this.jobs.set(key, job); this.queue.push(job); this.sortQueue(); this.pump(); this.preemptIfNeeded();
    return legacy || this.publicJob(job);
  }
  // Drops an outdated job of the same episode/track (queued or running).
  supersede(job) {
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    if (job.status === 'encoding') { job.superseded = true; job.runState?.child?.kill?.(); }
    job.status = 'error'; job.message = 'Источник изменился.';
  }
  sortQueue() { this.queue.sort((a, b) => this.effectivePriority(b) - this.effectivePriority(a) || a.order - b.order); }
  rawPriority(job) { return Math.max(job.priority, this.livePriorities.get(job.key) ?? -Infinity); }
  effectivePriority(job) {
    const priority = this.rawPriority(job);
    if (priority >= ON_AIR_PRIORITY) return priority;
    return this.protectedKeys.has(job.key) || this.scheduledKeys.has(job.key) || this.streamPins.has(job.key) ? priority : priority - STALE_PENALTY;
  }
  // The on-air job (or any job that outranks a stale warmup) takes the slot from a lower-ranked running job.
  preemptIfNeeded() {
    if (this.closed || this.active.size < this.concurrency || !this.queue.length) return;
    const best = this.queue.reduce((a, b) => (this.effectivePriority(b) > this.effectivePriority(a) ? b : a));
    const bestScore = this.effectivePriority(best);
    const victims = [...this.active.values()].filter(j => !j.preempted && !j.superseded && j.status === 'encoding');
    if (!victims.length) return;
    const victim = victims.reduce((a, b) => (this.effectivePriority(b) < this.effectivePriority(a) ? b : a));
    const victimScore = this.effectivePriority(victim);
    if (victimScore >= bestScore) return;
    const liveWorkPreemptsFilm = victim.ep.kind === 'film' && this.rawPriority(best) > this.rawPriority(victim);
    if (!(bestScore >= ON_AIR_PRIORITY || liveWorkPreemptsFilm || (victimScore <= -STALE_PENALTY / 2 && bestScore > -STALE_PENALTY / 2))) return;
    victim.preempted = true; this.metrics.preemptions++;
    victim.runState?.child?.kill?.();
  }
  pump() {
    if (this.closed) return;
    while (this.active.size < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      if (this.jobs.get(job.key) !== job) continue;
      job.order ??= Date.now() + Math.random();
      if (this.active.has(job.key)) { this.queue.unshift(job); break; } // previous version of this entry is still stopping
      job.status = 'encoding'; const slot = job.key; this.active.set(slot, job);
      const wait = Date.now() - (job.queuedAt ?? Date.now());
      Object.assign(this.metrics, { queueWaitMsLast: wait, queueWaitMsMax: Math.max(this.metrics.queueWaitMsMax, wait), queueWaitMsTotal: this.metrics.queueWaitMsTotal + wait });
      job.done = this.run(job).finally(() => { if (this.active.get(slot) === job) this.active.delete(slot); this.pump(); });
    }
  }
  async run(job) {
    const ext = `${process.pid}-${Date.now()}-a${job.track}.${Math.random().toString(16).slice(2)}`;
    const temp = path.join(this.cacheDir, `.${job.ep.id}-${ext}.partial.mp4`);
    const runState = { child: null, temp }; job.runState = runState;
    const startedAt = Date.now();
    const runProcess = (command, args, { lowPriority, ...options } = {}) => processOnce((...callArgs) => {
      const child = this.spawnImpl(...callArgs);
      runState.child = child; this.ownedChildren.add(child);
      child.once?.('close', () => this.ownedChildren.delete(child));
      child.once?.('error', () => this.ownedChildren.delete(child));
      if (lowPriority) setProcessPriority(child, os.constants.priority.PRIORITY_BELOW_NORMAL);
      if (job.preempted || job.superseded || this.closed) child.kill?.();
      return child;
    }, command, args, { windowsHide: true }, options);
    const runAudio = async (kind, args) => {
      if (job.preempted) throw PREEMPTED;
      if (job.superseded || this.closed) throw new Error('Transcode stopped');
      const result = await runProcess(kind === 'probe' ? this.ffprobe : this.ffmpeg, args,
        { lowPriority: true, timeout: kind === 'probe' ? 30000 : AUDIO_PROCESS_TIMEOUT });
      if (result.code !== 0) throw result.error ?? new Error(`Loudness ${kind} exited ${result.code}: ${result.stderr.slice(-600)}`);
      return result;
    };
    try {
      while (job.attempts < MAX_ATTEMPTS) {
        if (job.preempted) throw PREEMPTED;
        job.attempts++; job.progress = 0;
        const beforeStamp = await this.currentSourceStamp(job.ep, job.track);
        if (beforeStamp !== job.stamp) throw new Error('Source changed before encoding');
        if (job.preempted) throw PREEMPTED;
        const timeout = job.ep.kind === 'film' ? this.filmTimeout : this.timeout;
        let audioFilter;
        if (this.audioNormalization?.profile) {
          const source = job.ep.audio?.[job.track];
          const external = externalTrack(job.ep, job.track);
          const info = external ? await stat(external) : null;
          runState.measuring = true;
          const measured = await this.audioNormalization.measure(external
            ? { file: external, size: info.size, mtime: info.mtimeMs }
            : { file: job.ep.file, size: job.ep.size, mtime: job.ep.mtime, index: source?.index ?? job.track }, runAudio);
          runState.measuring = false;
          if (job.preempted) throw PREEMPTED;
          if ((await this.currentSourceStamp(job.ep, job.track)) !== job.stamp) throw new Error('Source changed during loudness measurement');
          audioFilter = this.audioNormalization.filter(measured);
        }
        const args = buildFfmpegArgs(job.ep, job.track, temp, audioFilter);
        const result = await runProcess(this.ffmpeg, args, {
          timeout, lowPriority: job.ep.kind === 'film' && job.priority < 0,
          onProgress: seconds => { const duration = Number(job.ep.duration); if (duration > 0) job.progress = Math.max(job.progress, Math.min(99, Math.round(seconds / duration * 100))); },
          onStderr: tail => { job.stderr = tail; }
        });
        runState.child = null;
        if (job.preempted) throw PREEMPTED;
        if (result.code !== 0) throw result.error ?? new Error(`ffmpeg exited ${result.code}`);
        if (audioFilter) {
          runState.measuring = true;
          await this.audioNormalization.verifyOutput(temp, runAudio);
          runState.measuring = false;
          if (job.preempted) throw PREEMPTED;
        }
        const currentStamp = await this.currentSourceStamp(job.ep, job.track);
        if (currentStamp !== job.stamp) throw new Error('Source changed during encoding');
        await this.checkEncoded(temp, job.ep);
        if (job.superseded) throw new Error('Source superseded');
        await rename(temp, job.file);
        try { const info = await stat(job.file); this.validated.set(job.file, { size: info.size, mtimeMs: info.mtimeMs }); } catch {}
        job.status = 'ready'; job.progress = 100; job.message = undefined; job.stderr = undefined;
        const took = Date.now() - startedAt;
        Object.assign(this.metrics, { encodes: this.metrics.encodes + 1, encodeMsLast: took, encodeMsMax: Math.max(this.metrics.encodeMsMax, took), encodeMsTotal: this.metrics.encodeMsTotal + took });
        await this.trimCache(job.file);
        return;
      }
      throw new Error('Retry limit reached');
    } catch (error) {
      await unlink(temp).catch(() => {});
      if ((error === PREEMPTED || job.preempted) && !this.closed && !job.superseded && this.jobs.get(job.key) === job) {
        // Give the slot away without burning a retry attempt, and wait again at the back of the line.
        job.preempted = false; job.attempts = Math.max(0, job.attempts - 1); job.progress = 0; job.status = 'queued'; job.queuedAt = Date.now();
        this.queue.push(job); this.sortQueue();
        return;
      }
      job.status = 'error'; job.progress = 0; job.message = job.superseded ? 'Источник изменился.' : 'Не удалось подготовить видео. Повторите попытку позже.';
      job.retryAt = Date.now() + 3000;
      if (!job.superseded && error !== PREEMPTED) this.logger?.error?.(`Transcode ${job.key}: ${error.message}${job.stderr ? ` | ${job.stderr.slice(-1200)}` : ''}`);
    } finally { job.runState = null; }
  }
  async currentSourceStamp(ep, track) {
    const source = await stat(ep.file);
    let extra = '';
    const external = externalTrack(ep, track);
    if (external) { const info = await stat(external); extra = `${info.size}-${Math.round(info.mtimeMs)}`; }
    return this.sourceStamp({ ...ep, size: source.size, mtime: source.mtimeMs }, track, extra);
  }
  async probe(file) {
    const args = ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file];
    const result = await processOnce((...callArgs) => { const child = this.spawnImpl(...callArgs); this.ownedChildren.add(child); child.once?.('close', () => this.ownedChildren.delete(child)); child.once?.('error', () => this.ownedChildren.delete(child)); return child; }, this.ffprobe, args, { windowsHide: true }, { timeout: 30000 });
    if (result.code !== 0) throw result.error ?? new Error('ffprobe failed');
    // Injected children may expose stdout as a buffered test value.
    const output = result.stdout;
    if (output) return JSON.parse(output);
    return result.probe ?? null;
  }
  async retry(ep, track = 0) {
    if (this.closed) throw new Error('Transcoder is closed');
    validEpisode(ep, track);
    const key=this.key(ep,track),job = this.jobs.get(key);
    if (!job || job.status !== 'error') throw new Error('Only failed jobs can be retried');
    // Resolve fallible filesystem dependencies before changing either job or
    // queue state. Recheck after the await because another retry may have won.
    const fingerprint = await this.approvedExternalFingerprint(ep, track);
    const stamp = this.sourceStamp(ep, track, fingerprint);
    const file = path.join(this.cacheDir, `${ep.id}-${stamp}.mp4`);
    if (this.closed) throw new Error('Transcoder is closed');
    if (this.jobs.get(key)!==job||job.status!=='error') throw new Error('Only failed jobs can be retried');
    // A fixed (changed) source version gets its own attempts.
    const newVersion = job.stamp !== stamp;
    if (!newVersion && job.attempts >= MAX_ATTEMPTS) throw new Error('Retry limit reached');
    let evicted=null;
    if (this.queue.length >= this.maxQueue) {
      evicted = [...this.queue].sort((a, b) => this.rawPriority(a) - this.rawPriority(b) || b.order - a.order)[0];
      if (!evicted || this.rawPriority(job) <= this.rawPriority(evicted)) throw new Error('Transcode queue is full');
    }
    // No await from here through enqueue: queue capacity and job identity stay
    // valid while applying the retry atomically on the JS event loop.
    if(evicted){this.queue.splice(this.queue.indexOf(evicted),1);this.jobs.delete(evicted.key);evicted.status='error';evicted.message='Удалено из очереди ради текущего видео.';}
    if (newVersion) job.attempts = 0;
    job.status = 'queued'; job.progress = 0; job.message = undefined; job.retryAt = 0; job.ep = ep; job.file = file; job.stamp = stamp; job.queuedAt = Date.now();
    this.queue.push(job); this.sortQueue(); this.pump(); return this.publicJob(job);
  }
  #isProtected(item, job) {
    const key = `${item.id}/${item.track}`;
    if (job && ['queued', 'encoding'].includes(job.status)) return true;
    // Only the file that is actually open is held by a stream pin (all versions if unknown).
    if (this.streamPins.has(key)) { const files = this.pinFiles.get(key); if (!files?.size || files.has(item.file)) return true; }
    // Current and near-term viewer/warmup entries retain their existing hard
    // protection. Forecast-only films use scheduledKeys and remain evictable.
    if (this.protectedKeys.has(key)) {
      const current = this.jobs.get(key);
      if (!current?.file || current.file === item.file || (current.status !== 'ready' && current.legacyFile === item.file)) return true;
    }
    return false;
  }
  #isPreferred(item) {
    const key = `${item.id}/${item.track}`;
    if (!this.scheduledKeys.has(key)) return false;
    // Scheduled film keys are the second eviction tier. Hard current/next keys
    // and active stream pins are handled separately by #isProtected.
    const current = this.jobs.get(key);
    return !current?.file || current.file === item.file;
  }
  async trimCache(keep) {
    const entries = [];
    for (const name of await readdir(this.cacheDir)) {
      const match = cacheNamePattern.exec(name);
      if (!match) continue;
      const file = path.join(this.cacheDir, name);
      try { const info = await stat(file); entries.push({ file, name, size: info.size, mtimeMs: info.mtimeMs, id: match[1], track: match[2] }); } catch {}
    }
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    let busy = false;
    for (const item of entries.sort((a, b) => Number(this.#isPreferred(a)) - Number(this.#isPreferred(b)) || a.mtimeMs - b.mtimeMs)) {
      if (total <= this.maxBytes) break;
      const job = [...this.jobs.values()].find(j => j.file === item.file);
      if (item.file === keep || this.#isProtected(item, job)) continue;
      try { await unlink(item.file); total -= item.size; this.validated.delete(item.file); if (job?.status === 'ready') this.jobs.delete(job.key); }
      catch (error) { if (busyCodes.has(error?.code)) busy = true; }
    }
    await this.scanCacheStats();
    // Windows cannot delete files that are still open; try again later.
    if (busy && !this.closed && !this.trimTimer) {
      this.trimTimer = setTimeout(() => { this.trimTimer = null; this.scheduleTrim(); }, this.trimRetryMs); this.trimTimer.unref?.();
    }
  }
  async scanCacheStats() {
    let bytes = 0, files = 0;
    for (const name of await readdir(this.cacheDir)) if (cacheNamePattern.test(name)) {
      try { const info = await stat(path.join(this.cacheDir, name)); bytes += info.size; files++; } catch {}
    }
    this.cacheUsedBytes = bytes; this.cacheFiles = files;
  }
  publicStatus() {
    const jobs = [...this.jobs.values()];
    const m = this.metrics, lookups = m.cacheHits + m.cacheMisses;
    return { jobs: jobs.map(j => ({ id: j.ep.id, track: j.track, status: j.status, progress: j.progress, attempts: j.attempts, ...(j.message ? { message: j.message } : {}) })), cache: { usedBytes: this.cacheUsedBytes, maxBytes: this.maxBytes, files: this.cacheFiles }, running: this.active.size, queued: this.queue.length,
      metrics: { ...m, cacheHitRate: lookups ? m.cacheHits / lookups : null, queueWaitMsAvg: m.encodes ? Math.round(m.queueWaitMsTotal / Math.max(1, m.encodes)) : 0, encodeMsAvg: m.encodes ? Math.round(m.encodeMsTotal / m.encodes) : 0 } };
  }
  async close() {
    this.closed = true;
    clearTimeout(this.trimTimer); this.trimTimer = null;
    this.queue.splice(0).forEach(job => { if (job.status === 'queued') { job.status = 'error'; job.message = 'Подготовка остановлена.'; } });
    const current = [...this.active.values()];
    for (const child of this.ownedChildren) child.kill?.();
    for (const job of current) job.runState?.child?.kill?.();
    await Promise.all(current.map(job => job.done).filter(Boolean));
    await Promise.all(current.map(job => job.runState?.temp && unlink(job.runState.temp).catch(() => {})));
  }
}
