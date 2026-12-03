import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const AIRING_LOG_KEEP_DAYS = 60;
const DAY_MS = 86_400_000;
// Rewrite the file once this many records have fallen out of the window, so the
// append-only log stays bounded instead of growing without limit.
const COMPACT_EVERY = 2048;

export function isAiring(item) {
  return Boolean(item && typeof item.id === 'string' && typeof item.showId === 'string' &&
    Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start);
}

/**
 * Append-only, bounded record of actually aired items (one JSON object per
 * line). Enough depth for the archive and the stats to classify premieres and
 * repeats without recomputing the past from the current grid.
 */
export class AiringLog {
  constructor({ file, now = () => Date.now(), keepDays = AIRING_LOG_KEEP_DAYS, logger = console } = {}) {
    if (!file) throw new TypeError('AiringLog requires a file path');
    this.file = file;
    this.now = now;
    this.keepMs = keepDays * DAY_MS;
    this.logger = logger;
    this.items = [];
    this.dropped = 0;
    this.saveChain = Promise.resolve();
  }

  async init() {
    await mkdir(path.dirname(this.file), { recursive: true });
    let text = '';
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parsed = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed);
        if (isAiring(item)) parsed.push(item);
      } catch { /* skip a torn or corrupt line */ }
    }
    parsed.sort((a, b) => a.start - b.start);
    this.items = parsed;
    this.#trim(this.now());
    if (this.dropped > 0) await this.compact();
    return this;
  }

  #cutoff(now) {
    return now - this.keepMs;
  }

  #trim(now) {
    const cutoff = this.#cutoff(now);
    const firstKept = this.items.findIndex(item => item.start >= cutoff);
    if (firstKept > 0) {
      this.dropped += firstKept;
      this.items.splice(0, firstKept);
    }
  }

  /** Records one aired item, appending it to disk. Idempotent for an unchanged start. */
  async record(item, now = this.now()) {
    if (!isAiring(item) || item.start > now) return false;
    const last = this.items.at(-1);
    if (last && item.start <= last.start) return false;
    this.items.push({ ...item });
    this.#trim(now);
    await this.#append(item);
    if (this.dropped >= COMPACT_EVERY) await this.compact(now);
    return true;
  }

  /** Bulk import of already aired items at startup (e.g. the persisted checkpoint). */
  async importMany(items, now = this.now()) {
    const candidates = (Array.isArray(items) ? items : [])
      .filter(isAiring)
      .filter(item => item.start <= now)
      .sort((a, b) => a.start - b.start);
    let added = false;
    for (const item of candidates) {
      const last = this.items.at(-1);
      if (last && item.start <= last.start) continue;
      this.items.push({ ...item });
      added = true;
    }
    if (!added) return false;
    this.#trim(now);
    await this.compact(now);
    return true;
  }

  #append(item) {
    const line = `${JSON.stringify(item)}\n`;
    const run = this.saveChain.catch(() => {}).then(async () => {
      try {
        await appendFile(this.file, line, 'utf8');
      } catch (error) {
        this.logger?.warn?.(`Airing log was not saved: ${error.message}`);
      }
    });
    this.saveChain = run.catch(() => {});
    return run;
  }

  /** Atomically rewrite the file with only the kept window. */
  async compact(now = this.now()) {
    const lines = this.items.map(item => JSON.stringify(item)).join('\n') + (this.items.length ? '\n' : '');
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const run = this.saveChain.catch(() => {}).then(async () => {
      try {
        await writeFile(temp, lines, 'utf8');
        await rename(temp, this.file);
        this.dropped = 0;
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        this.logger?.warn?.(`Airing log could not be compacted: ${error.message}`);
      }
    });
    this.saveChain = run.catch(() => {});
    return run;
  }

  /** Aired items that started by `now`, in chronological order. */
  airings(now = this.now()) {
    return this.items.filter(item => item.start <= now).map(item => ({ ...item }));
  }

  /** Aired items that overlap the half-open window [from, until). */
  between(from, until) {
    return this.items.filter(item => item.start < until && item.end > from).map(item => ({ ...item }));
  }

  toJSON() {
    return this.items;
  }
}
