import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { HttpError } from './http.mjs';

const execFileAsync = promisify(execFile);
const ID = /^[a-z0-9_-]{1,80}$/i;
const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt']);
const SIDECAR_EXTS = new Set(['.srt', '.ass', '.vtt']);
const SIDECAR_DIRS = ['.', 'Subs', 'RUS Subs'];
const UNSPECIFIED = new Set(['und', 'mul', 'mis', 'zxx', 'unknown']);
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MEMO_LIMIT = 64;
const DEFAULT_TIMEOUT_MS = 60_000;

// 'rus' | 'eng' | '' from a filename/title token (no "other" here).
function langFromName(value) {
  const text = String(value ?? '');
  if (/(?:^|[^a-z0-9])(?:rus|russian|ru)(?:[^a-z0-9]|$)/i.test(text)) return 'rus';
  if (/(?:^|[^a-z0-9])(?:eng|english|en)(?:[^a-z0-9]|$)/i.test(text)) return 'eng';
  return '';
}

// 'rus' | 'eng' | 'other' | '' from a stream language tag.
function normalizeTag(value) {
  const tag = String(value ?? '').trim().toLowerCase();
  if (/^(ru|rus|russian)$/.test(tag)) return 'rus';
  if (/^(en|eng|english)$/.test(tag)) return 'eng';
  if (!tag || UNSPECIFIED.has(tag)) return '';
  return 'other';
}

function decodeText(buffer) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), cp1251: false };
  } catch {
    return { text: new TextDecoder('windows-1251').decode(buffer), cp1251: true };
  }
}

export function srtToVtt(srt) {
  const normalized = String(srt).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const body = normalized
    .split('\n')
    .map(line => (line.includes('-->')
      ? line.replace(/(\d{1,2}:\d{2}:\d{2}|\d{1,2}:\d{2}),(\d{3})/g, '$1.$2')
      : line))
    .join('\n');
  return `WEBVTT\n\n${body}\n`;
}

function runProcess(spawnImpl, command, args, { timeoutMs = 0, onSpawn = null, onExit = null } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnImpl(command, args, { windowsHide: true });
    } catch (error) {
      resolve({ code: -1, error, stderr: '' });
      return;
    }
    let stderr = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onExit?.(child);
      resolve(value);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => { try { child.kill?.(); } catch { /* already gone */ } }, timeoutMs) : null;
    if (timer?.unref) timer.unref();
    onSpawn?.(child);
    child.stderr?.on?.('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8192); });
    child.once?.('error', error => finish({ code: -1, error, stderr }));
    child.once?.('close', code => finish({ code: code ?? -1, stderr }));
  });
}

export class SubtitleManager {
  constructor({ cacheDir, ffmpeg, ffprobe, logger = console, maxBytes = DEFAULT_MAX_BYTES, probe = null, spawnImpl = spawn, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.cacheDir = cacheDir ? path.resolve(cacheDir) : null;
    this.subsDir = this.cacheDir ? path.join(this.cacheDir, 'subs') : null;
    this.ffmpeg = ffmpeg;
    this.ffprobe = ffprobe;
    this.logger = logger;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
    this.probeFn = probe;
    this.spawnImpl = spawnImpl;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.memo = new Map();
    this.trimPromise = null;
    this.pending = new Map();
    this.children = new Set();
    this.closed = false;
  }

  async init() {
    if (this.subsDir) await mkdir(this.subsDir, { recursive: true });
    return this;
  }

  async probeMedia(file) {
    if (this.probeFn) return this.probeFn(file);
    if (!this.ffprobe) throw new Error('ffprobe is not configured');
    const { stdout } = await execFileAsync(this.ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_name,codec_type:stream_tags=language,title', '-of', 'json', file], { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  // Raw tracks: embedded text streams (stream order) then sidecars (same dir, then Subs/, then RUS Subs/).
  async listTracks(ep) {
    if (!ep || !ID.test(String(ep.id ?? ''))) throw new TypeError('Invalid episode id');
    const memoKey = `${ep.id}:${ep.size}:${Math.round(ep.mtime)}`;
    const cached = this.memo.get(memoKey);
    if (cached) return cached;
    const tracks = [];
    if (typeof ep.file === 'string' && ep.file) {
      let probe;
      try { probe = await this.probeMedia(ep.file); }
      catch (error) { this.logger?.warn?.(`subtitle.probe.failed:${error.message}`); probe = null; }
      for (const stream of (probe?.streams ?? [])) {
        if (stream?.codec_type !== 'subtitle') continue;
        if (!TEXT_CODECS.has(String(stream.codec_name ?? '').toLowerCase())) continue;
        const language = normalizeTag(stream.tags?.language ?? stream.tags?.LANGUAGE) || langFromName(stream.tags?.title ?? stream.tags?.TITLE);
        const title = String(stream.tags?.title ?? stream.tags?.TITLE ?? '');
        tracks.push({ kind: 'embedded', streamIndex: Number(stream.index), language, title });
      }
    }
    if (typeof ep.file === 'string' && ep.file) {
      const dir = path.dirname(ep.file);
      const base = path.basename(ep.file, path.extname(ep.file)).toLowerCase();
      const episodeDir = await realpath(dir).catch(() => null);
      for (const subdir of SIDECAR_DIRS) {
        const scanDir = subdir === '.' ? dir : path.join(dir, subdir);
        let entries;
        try { entries = await readdir(scanDir, { withFileTypes: true }); } catch { continue; }
        const found = [];
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          if (!SIDECAR_EXTS.has(path.extname(entry.name).toLowerCase()) || !this.#sidecarMatches(entry.name, base)) continue;
          const sidecarPath = await this.#safeSidecar(episodeDir, path.join(scanDir, entry.name));
          if (!sidecarPath) continue;
          const language = langFromName(entry.name) || (subdir === '.' ? '' : langFromName(subdir));
          found.push({ kind: 'sidecar', sidecarPath, language, title: '' });
        }
        found.sort((a, b) => a.sidecarPath.localeCompare(b.sidecarPath));
        tracks.push(...found);
      }
    }
    this.memo.set(memoKey, tracks);
    while (this.memo.size > MEMO_LIMIT) this.memo.delete(this.memo.keys().next().value);
    return tracks;
  }

  // Public DTO with a stable index, display label and the VTT URL.
  async tracks(ep) {
    const raw = await this.listTracks(ep);
    return raw.map((track, index) => ({
      index,
      language: track.language,
      title: track.title,
      label: this.#label(track, index),
      src: `/subtitles/${ep.id}/${index}.vtt`,
    }));
  }

  #label(track, index) {
    if (track.language === 'rus') return 'Русские';
    if (track.language === 'eng') return 'English';
    if (track.title) return track.title;
    return `Субтитры ${index + 1}`;
  }

  // A sidecar matches when its stem equals the media base name, or the base followed by a
  // separator and a descriptor (e.g. `Show.E01.rus.srt`, `Show.E01.eng.vtt`).
  #sidecarMatches(name, base) {
    const stem = path.basename(name, path.extname(name)).toLowerCase();
    if (stem === base) return true;
    return ['.', '_', '-', ' '].some(sep => stem.startsWith(base + sep));
  }

  // Resolves a sidecar and only accepts it when it is a regular file that still lives
  // inside the episode folder, so a symlink cannot pull reading outside of it.
  async #safeSidecar(episodeDir, sidecarPath) {
    let real;
    try { real = await realpath(sidecarPath); } catch { return null; }
    if (episodeDir && real !== episodeDir && !real.startsWith(episodeDir + path.sep)) return null;
    try { if (!(await stat(real)).isFile()) return null; } catch { return null; }
    return real;
  }

  async #cacheKey(ep, track) {
    if (track.kind === 'embedded') return `${ep.id}-e${track.streamIndex}-${ep.size}-${Math.round(ep.mtime)}`;
    const info = await stat(track.sidecarPath);
    const hash = createHash('sha256').update(`${track.sidecarPath}|${info.size}|${Math.round(info.mtimeMs)}`).digest('hex').slice(0, 12);
    return `${ep.id}-x${hash}`;
  }

  // Resolves (and converts on demand) the UTF-8 WebVTT file for a validated track index.
  async vttFile(ep, index) {
    if (this.closed) throw new HttpError(503, 'Канал перезапускается.');
    if (!this.subsDir) throw new HttpError(404, 'Субтитры недоступны.');
    if (!Number.isInteger(index) || index < 0) throw new HttpError(404, 'Субтитры недоступны.');
    const raw = await this.listTracks(ep);
    const track = raw[index];
    if (!track) throw new HttpError(404, 'Субтитры недоступны.');
    const key = await this.#cacheKey(ep, track);
    const out = path.join(this.subsDir, `${key}.vtt`);
    try {
      const info = await stat(out);
      if (info.isFile() && info.size > 0) return out;
    } catch { /* convert below */ }
    if (this.pending.has(key)) return this.pending.get(key);
    const task = (async () => {
      await this.#convert(ep, track, out);
      void this.#trim();
      return out;
    })();
    this.pending.set(key, task);
    try { return await task; } finally { this.pending.delete(key); }
  }

  async #convert(ep, track, out) {
    const temporary = path.join(path.dirname(out), `.${path.basename(out)}.${randomUUID()}.tmp`);
    const run = args => runProcess(this.spawnImpl, this.ffmpeg, args, {
      timeoutMs: this.timeoutMs,
      onSpawn: child => this.children.add(child),
      onExit: child => this.children.delete(child),
    });
    try {
      if (track.kind === 'embedded') {
        const result = await run(['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', ep.file, '-map', `0:${track.streamIndex}`, '-c:s', 'webvtt', temporary]);
        if (result.code !== 0) throw new HttpError(404, 'Субтитры недоступны.');
        await rename(temporary, out);
        return;
      }
      const buffer = await readFile(track.sidecarPath);
      const { text, cp1251 } = decodeText(buffer);
      const ext = path.extname(track.sidecarPath).toLowerCase();
      if (ext === '.ass') {
        const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
        if (cp1251) args.push('-sub_charenc', 'CP1251');
        args.push('-i', track.sidecarPath, '-c:s', 'webvtt', temporary);
        const result = await run(args);
        if (result.code !== 0) throw new HttpError(404, 'Субтитры недоступны.');
        await rename(temporary, out);
        return;
      }
      if (ext === '.vtt') {
        let vtt = text.replace(/\r\n?/g, '\n');
        if (!/^WEBVTT([ \t]|$)/m.test(vtt)) vtt = `WEBVTT\n\n${vtt}`;
        await writeFile(temporary, vtt, 'utf8');
      } else {
        await writeFile(temporary, srtToVtt(text), 'utf8');
      }
      await rename(temporary, out);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  // Kills any in-flight FFmpeg conversions. Called on server shutdown so a stuck
  // conversion cannot keep the process alive.
  close() {
    this.closed = true;
    for (const child of this.children) { try { child.kill?.(); } catch { /* already gone */ } }
    this.children.clear();
  }

  async #trim() {
    if (!this.subsDir || this.trimPromise) return;
    this.trimPromise = (async () => {
      try {
        const entries = [];
        for (const name of await readdir(this.subsDir)) {
          if (!name.endsWith('.vtt')) continue;
          const file = path.join(this.subsDir, name);
          try { const info = await stat(file); entries.push({ file, size: info.size, mtimeMs: info.mtimeMs }); } catch { /* gone */ }
        }
        let total = entries.reduce((sum, entry) => sum + entry.size, 0);
        if (total <= this.maxBytes) return;
        for (const entry of entries.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
          if (total <= this.maxBytes) break;
          try { await unlink(entry.file); total -= entry.size; } catch { /* busy */ }
        }
      } catch { /* best effort */ }
    })().finally(() => { this.trimPromise = null; });
    return this.trimPromise;
  }
}
