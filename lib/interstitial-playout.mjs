import { createHash, randomUUID } from 'node:crypto';
import { readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentFiller, FillerScheduler } from './filler.mjs';

const lookahead = 5 * 60_000;
const retryDelay = 60_000;
const maxCacheAge = 3 * 24 * 60 * 60_000;
const maxCacheBytes = 1024 ** 3;
const titles = { ident: 'NEON TV', next: 'Далее', promo: 'Скоро в эфире', station: 'Ночной эфир', music: 'Музыкальная пауза', ad: 'Реклама', countdown: 'Новогодний отсчёт' };

export function withCountdown(segments, countdown, asset = null, holidayIdent = null) {
  if (!countdown) return segments;
  const { start, midnight, end } = countdown;
  const midnightSeconds = Math.min(1, Math.max(0, (end - midnight) / 1000));
  return [
    ...segments.filter(item => item.start < start).map(item => ({...item,end:Math.min(item.end,start)})),
    { start, end: midnight, media: { type: 'countdown', start, duration: (midnight - start + midnightSeconds * 1000) / 1000, sourceOffset: 0, ...(asset ?? {}) } },
    ...(midnightSeconds > 0 ? [{ start: midnight, end: midnight + midnightSeconds * 1000, sourceOffset: (midnight - start) / 1000,
      media: { type: 'countdown', start, duration: (midnight - start + midnightSeconds * 1000) / 1000, sourceOffset: (midnight - start) / 1000, ...(asset ?? {}) } }] : []),
    { start: midnight + midnightSeconds * 1000, end, loopSeconds: 7, media: { type: 'ident', variant: 'newyear', ...(holidayIdent ?? {}) } },
    ...segments.filter(item => item.end > end).map(item => {
      if(item.start>=end)return item;
      const sourceOffset=(item.sourceOffset??0)+(end-item.start)/1000;
      return {...item,start:end,...(item.media.source?{sourceOffset}:{})};
    }),
  ];
}

function withShortGapIdents(segments, schedule, timeZone, minGapSeconds, holidayIdent = null) {
  const programmes = [schedule.current, ...(schedule.upcoming ?? [])]
    .filter(item => Number.isFinite(item?.start) && Number.isFinite(item?.end) && item.end > item.start)
    .sort((a, b) => a.start - b.start);
  if (programmes.length < 2) return segments;
  const result = [...segments];
  for (let index = 1; index < programmes.length; index++) {
    const previous = programmes[index - 1], next = programmes[index];
    const start = previous.end, end = next.start;
    if (end <= start || end - start >= minGapSeconds * 1000) continue;
    if (schedule.specials?.countdown && end > schedule.specials.countdown.start && start < schedule.specials.countdown.end) continue;
    const local = new Intl.DateTimeFormat('en-CA', { timeZone, month: '2-digit', day: '2-digit' }).format(start);
    const holidayWindow = local >= '12-01' || local <= '01-14';
    const variant = previous.special || next.special ? 'special' : holidayWindow ? 'newyear' : 'day';
    result.push({ start, end, media: { type: 'ident', variant,
      ...(holidayWindow && holidayIdent ? holidayIdent : {}) } });
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

function requestFor(segment, timeZone) {
  const { media } = segment;
  let method, options;
  if (media.source && ['countdown', 'ident'].includes(media.type)) {
    method = 'asset';
    options = {};
  } else if (media.type === 'countdown') {
    method = 'renderCountdown';
    options = { start: media.start, duration: media.duration };
  } else if (media.source) {
    method = 'renderClip';
    options = {
      id: media.id,
      sourceOffset: segment.sourceOffset ?? 0,
      duration: Math.min(media.duration - (segment.sourceOffset ?? 0), (segment.end - segment.start) / 1000),
      ...(media.audioNormalized === true ? { audioNormalized: true } : {}),
    };
  } else if (media.type === 'ident') {
    method = 'renderIdent';
    options = { variant: media.variant };
  } else if (media.type === 'station') {
    method = 'renderStationCard';
    const time = new Intl.DateTimeFormat('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' }).format(media.startsAt ?? segment.start);
    options = { time, label: 'Ночной эфир' };
  } else {
    method = media.type === 'promo' ? 'renderPromo' : 'renderNext';
    const { target } = media;
    options = { title: target.title, startsAt: target.startsAt, timeZone };
    if (media.type === 'promo') {
      const date = new Intl.DateTimeFormat('ru-RU', { timeZone, day: 'numeric', month: 'numeric', year: 'numeric' });
      const time = new Intl.DateTimeFormat('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' });
      options.label = date.format(segment.start) === date.format(target.startsAt) ? `Сегодня в ${time.format(target.startsAt)}` : 'Скоро в эфире';
    }
  }
  const key = createHash('sha256').update(JSON.stringify([method, options, media.target?.id, media.size, media.mtimeMs])).digest('hex').slice(0, 32);
  return { key, media, method, options: method === 'renderIdent' ? options : { ...options, id: key } };
}

export class InterstitialPlayout {
  constructor({ config, clipIndex, renderer, cacheDir, findEpisode, logger, countdownAsset, holidayIdentAsset, retroStateFile } = {}) {
    this.retroStateTail = Promise.resolve();
    let retroBookings = [];
    if (retroStateFile) {
      try {
        const saved = JSON.parse(readFileSync(retroStateFile, 'utf8'));
        if (Array.isArray(saved)) retroBookings = saved;
      } catch (error) {
        if (error.code !== 'ENOENT') logger?.warn('interstitial.retro-state.read', error);
      }
    }
    this.scheduler = new FillerScheduler({ clipIndex, config, retroBookings,
      saveRetroBookings: retroStateFile ? bookings => {
        this.retroStateTail = this.retroStateTail.then(async () => {
          const temp = `${retroStateFile}.${randomUUID()}.tmp`;
          try {
            await writeFile(temp, `${JSON.stringify(bookings)}\n`);
            await rename(temp, retroStateFile);
          } finally { await unlink(temp).catch(() => {}); }
        }).catch(error => logger?.warn('interstitial.retro-state.write', error));
      } : undefined,
    });
    this.renderer = renderer;
    this.cacheDir = cacheDir;
    this.findEpisode = findEpisode;
    this.logger = logger;
    this.ready = new Map();
    this.retryAt = new Map();
    this.pending = [];
    this.running = null;
    this.activeKey = null;
    this.nextPrune = 0;
    this.closed = false;
    this.countdownAsset = path.resolve(countdownAsset ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'neon-newyear-countdown.mp4'));
    this.holidayIdentAsset = path.resolve(holidayIdentAsset ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'neon-newyear-ident.mp4'));
    try { const info = statSync(this.countdownAsset); this.countdownAssetInfo = info.isFile() ? info : null; }
    catch { this.countdownAssetInfo = null; }
    try { const info = statSync(this.holidayIdentAsset); this.holidayIdentInfo = info.isFile() ? info : null; }
    catch { this.holidayIdentInfo = null; }
  }

  segments(schedule) {
    const timeZone = schedule.timeZone || 'Europe/Rome';
    const { now } = schedule;
    const segments = withCountdown(this.scheduler.schedule({
      programmes: [schedule.current, ...(schedule.upcoming ?? [])].filter(Boolean),
      from: now, to: now + lookahead, now, timeZone,
      fillGaps: schedule.specials?.banners?.some(banner=>!banner.tomorrow),
    }), schedule.specials?.countdown, this.countdownAssetInfo ? {
      source: this.countdownAsset, size: this.countdownAssetInfo.size, mtimeMs: this.countdownAssetInfo.mtimeMs,
    } : null, this.holidayIdentInfo ? {
      source: this.holidayIdentAsset, size: this.holidayIdentInfo.size, mtimeMs: this.holidayIdentInfo.mtimeMs,
    } : null);
    return withShortGapIdents(segments, schedule, timeZone, this.scheduler.config.minGapSeconds,
      this.holidayIdentInfo ? { source: this.holidayIdentAsset, size: this.holidayIdentInfo.size, mtimeMs: this.holidayIdentInfo.mtimeMs } : null);
  }

  current(schedule) {
    if (schedule.phase !== 'bumper') return null;
    const segment = currentFiller(this.segments(schedule), schedule.now);
    if (!segment) return null;
    const { key, media } = requestFor(segment, schedule.timeZone || 'Europe/Rome');
    if (media.source && ['countdown', 'ident'].includes(media.type)) this.ready.set(key, media.source);
    const ready = this.ready.has(key);
    // Other clips are rendered from their source offset into standalone files.
    const sourceOffset = media.type === 'countdown' ? segment.sourceOffset ?? 0 : 0;
    return {
      id: key,
      type: media.type,
      title: media.displayTitle || [media.artist, media.title].filter(Boolean).join(' — ') || titles[media.type],
      ...(media.kind ? { kind: media.kind } : {}),
      ...(media.origin ? { origin: media.origin } : {}),
      ...(media.displayTitle ? { displayTitle: media.displayTitle } : {}),
      ...(media.variant ? { variant: media.variant } : {}),
      ...(segment.loopSeconds ? { loopSeconds: segment.loopSeconds } : {}),
      ...(segment.trimmed ? { trimmed: true } : {}),
      ...(segment.lastResort ? { lastResort: true } : {}),
      start: segment.start,
      end: segment.end,
      ...(sourceOffset ? { sourceOffset } : {}),
      offset: sourceOffset + (schedule.now - segment.start) / 1000,
      media: { status: ready ? 'ready' : 'queued', ...(ready ? { url: `/media/interstitial/${key}` } : {}) },
    };
  }

  prepare(schedule) {
    if (this.closed) return;
    const now = Date.now();
    const timeZone = schedule.timeZone || 'Europe/Rome';
    const wanted = new Map();
    const segments = this.segments(schedule).sort((a, b) => Number(b.media?.type === 'countdown') - Number(a.media?.type === 'countdown') || a.start - b.start);
    for (const segment of segments) {
      if (segment.end <= schedule.now || segment.start > schedule.now + lookahead) continue;
      const request = requestFor(segment, timeZone);
      if (this.ready.has(request.key) || request.key === this.activeKey || (this.retryAt.get(request.key) ?? 0) > now) continue;
      wanted.set(request.key, request);
      if (wanted.size >= 8) break;
    }
    for (const [key, at] of this.retryAt) if (at <= now) this.retryAt.delete(key);
    this.pending = [...wanted.values()];
    if (!this.running && this.pending.length) {
      this.running = this.renderPending().finally(() => { this.running = null; });
    }
  }

  async renderPending() {
    while (!this.closed && this.pending.length) {
      const { key, method, options, media } = this.pending.shift();
      this.activeKey = key;
      try {
        if (media.source && ['countdown', 'ident'].includes(media.type)) {
          const source = await stat(media.source);
          if (source.size !== media.size || source.mtimeMs !== media.mtimeMs) throw new Error('Countdown asset changed since startup');
        } else if (media.source) {
          const source = await stat(media.source);
          if (source.size !== media.size || source.mtimeMs !== media.mtimeMs) throw new Error('Indexed clip changed since startup');
          options.source = media.source;
        } else if (media.target) {
          const episode = await this.findEpisode(media.target.id);
          if (!episode?.file) throw new Error('Promo source is unavailable');
          options.source = episode.file;
          if (Number.isFinite(episode.duration)) options.sourceAt = episode.duration * 0.17;
        }
        if (this.closed) break;
        const result = media.source && ['countdown', 'ident'].includes(media.type) ? { path: media.source } : await this.renderer[method](options);
        if (result.path) {
          this.ready.set(key, result.path);
          if (this.ready.size > 256) this.ready.delete(this.ready.keys().next().value);
        }
        if (Date.now() >= this.nextPrune) await this.prune();
      } catch (error) {
        this.retryAt.set(key, Date.now() + retryDelay);
        if (!this.closed) this.logger.warn('interstitial.render.failed', error);
      } finally {
        this.activeKey = null;
      }
    }
  }

  async prune() {
    const now = Date.now();
    this.nextPrune = now + 15 * 60_000;
    try {
      const names = await readdir(this.cacheDir, { withFileTypes: true });
      const files = await Promise.all(names.filter(entry => entry.isFile() && /^interstitial-[\w-]+\.mp4$/.test(entry.name)).map(async ({ name }) => {
        const file = path.join(this.cacheDir, name);
        return { file, ...(await stat(file)) };
      }));
      let bytes = 0;
      for (const file of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        bytes += file.size;
        // Leave recently rendered and advertised media available for ongoing range requests.
        if (now - file.mtimeMs < lookahead || (bytes <= maxCacheBytes && now - file.mtimeMs < maxCacheAge)) continue;
        try { await unlink(file.file); }
        catch (error) { if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) continue; if (error.code !== 'ENOENT') throw error; }
        for (const [key, ready] of this.ready) if (ready === file.file) this.ready.delete(key);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.warn('interstitial.cache.prune.failed', error);
    }
  }

  file(key) { return this.ready.get(key); }

  async close() {
    this.closed = true;
    this.pending = [];
    await this.renderer?.close?.();
    await this.running;
    await this.retroStateTail;
  }
}
