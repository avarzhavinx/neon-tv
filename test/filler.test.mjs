import test from 'node:test';
import assert from 'node:assert/strict';
import { FillerScheduler, currentFiller, normalizeFillerConfig } from '../lib/filler.mjs';
import { PlayoutWarmup } from '../lib/playout.mjs';
import { InterstitialPlayout } from '../lib/interstitial-playout.mjs';

const programme = (id, start, end, extra = {}) => ({ id, title: id, start, end, ...extra });

test('normalizes bounded filler defaults and supports disabling filler', () => {
  assert.deepEqual(normalizeFillerConfig({ shortGapSeconds: -3, identSeconds: 0, nightStartHour: 50 }), {
    enabled: true, minGapSeconds: 3, shortGapSeconds: 0, identSeconds: 1, nextSeconds: 6, promoSeconds: 12,
    stationSeconds: 10, promoFromGapSeconds: 45, nightStartHour: 23, nightEndHour: 6,
    nightMusicMinSeconds: 180, nightMusicMaxSeconds: 300,
  });
  assert.equal(new FillerScheduler({ config: { enabled: false } }).schedule({ programmes: [programme('a', 0, 1), programme('b', 9, 10)] }).length, 0);
});

test('replaces the standard eight-second bumper with one ident at the exact schedule boundary', () => {
  const scheduler = new FillerScheduler();
  const gapStart = Date.parse('2026-01-10T10:00:00Z');
  const nextStart = gapStart + 8_000;
  const segments = scheduler.schedule({
    programmes: [programme('one', gapStart - 60_000, gapStart), programme('two', nextStart, nextStart + 50_000)],
    from: gapStart + 1_000, to: nextStart - 1_000, now: gapStart + 1_000,
  });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].start, gapStart, 'range filtering preserves the full gap start');
  assert.equal(segments[0].end, nextStart - 1_000, 'the seven-second ident does not stretch to the eight-second schedule gap');
  assert.equal(segments[0].media.type, 'ident');
  assert.equal(segments[0].media.variant, 'day');
});

test('long gaps keep a fixed programme start and play ident, next, promo, filler, and closing ident in order', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const nextStart = start + 180_000;
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'ad-1', type: 'ad', title: 'Ad', duration: 20, source: 'C:/ads/ad.mp4' },
    { id: 'song-1', type: 'music', title: 'Song', artist: 'Artist', duration: 90, source: 'C:/music/song.mp4' },
  ] });
  const segments = scheduler.schedule({ programmes: [
    programme('one', start - 60_000, start), programme('two', nextStart, nextStart + 50_000, { showId: 'daria', showTitle: 'Daria' }),
  ], from: start, to: nextStart, now: start });
  assert.deepEqual(segments.slice(0, 3).map(segment => segment.media.type), ['ident', 'next', 'promo']);
  assert.equal(segments[1].media.target.title, 'Дарья · «two»', 'the rendered next bumper uses the catalogue title');
  assert.ok(segments.some(segment => segment.media.id === 'ad-1' || segment.media.id === 'song-1'));
  assert.equal(segments.at(-1).media.type, 'ident');
  assert.equal(segments[0].start, start);
  assert.equal(segments.at(-1).end, nextStart);
  assert.ok(segments.every((segment, index) => index === 0 || segments[index - 1].end <= segment.start));
  assert.ok(segments.some(segment => segment.media.source === 'C:/ads/ad.mp4' || segment.media.source === 'C:/music/song.mp4'));
});

test('overlapping programme forecasts never create overlapping filler', () => {
  const scheduler = new FillerScheduler();
  const segments = scheduler.schedule({ programmes: [
    programme('one', 0, 100_000), programme('overlap', 50_000, 150_000), programme('next', 170_000, 220_000),
  ], from: 0, to: 220_000, now: 0 });
  assert.ok(segments.length);
  assert.equal(segments[0].start, 150_000);
  assert.equal(segments.at(-1).end, 170_000);
});

test('uses New Year idents over the holiday window and returns to evening idents after it', () => {
  const scheduler = new FillerScheduler();
  const variantAt = iso => {
    const start = Date.parse(iso);
    const result = scheduler.schedule({
      programmes: [programme('before', start - 60_000, start), programme('after', start + 8_000, start + 60_000)],
      now: start, timeZone: 'Europe/Rome',
    });
    return result[0]?.media.variant;
  };
  assert.equal(variantAt('2026-12-31T19:00:00Z'), 'newyear'); // 20:00 in Rome
  assert.equal(variantAt('2027-01-08T19:00:00Z'), 'evening'); // outside the holiday window
});

test('introduces the night block before its first programme and gives compilations a longer deterministic slot', () => {
  const start = Date.parse('2026-01-10T21:55:00Z'); // 22:55 in Rome
  const nextStart = start + 1_200_000;
  const clipIndex = [
    { id: 'late-song', type: 'music', title: 'Late Song', artist: 'Artist', duration: 900, source: 'C:/music/late.mp4', randomOffset: true },
  ];
  const scheduler = new FillerScheduler({ clipIndex });
  const programmes = [programme('one', start - 3_600_000, start), programme('two', nextStart, nextStart + 50_000)];
  const args = { programmes, from: start, to: nextStart, now: start, timeZone: 'Europe/Rome' };
  const first = scheduler.schedule(args);
  const second = scheduler.schedule(args);
  assert.equal(first[0].media.type, 'ident');
  assert.equal(first[2].media.type, 'station');
  assert.equal(first[2].media.startsAt, nextStart);
  const music = first.find(segment => segment.media.id === 'late-song');
  assert.ok(music);
  assert.ok(Number.isInteger(music.sourceOffset));
  assert.ok(music.sourceOffset > 0 && music.sourceOffset <= 840);
  assert.equal(music.end-music.start,60_000);
  assert.equal(second.find(segment => segment.media.id === 'late-song').sourceOffset, music.sourceOffset);
  const night = scheduler.schedule({ programmes: [
    programme('before', nextStart, nextStart+60_000), programme('after', nextStart+900_000, nextStart+960_000),
  ], timeZone: 'Europe/Rome' });
  assert.equal(night[0].media.variant, 'night');
  assert.equal(night.some(segment=>segment.media.type==='station'),false);
  const nightMusic = night.find(segment => segment.media.id === 'late-song');
  assert.equal(nightMusic.end-nightMusic.start,300_000);
  assert.ok(nightMusic.sourceOffset <= 600);
});

test('rotates VHS music with filler and limits retro idents and ads to one per break', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ config: { promoFromGapSeconds: 3600 }, clipIndex: [
    { id: 'jools-ad', type: 'ad', title: 'Jools ad', duration: 12, source: 'C:/clips/jools-ad.mp4' },
    { id: 'vhs-song', type: 'music', kind: 'music-video', origin: 'vhs', title: 'VHS song', displayTitle: 'VHS song', duration: 90, source: 'C:/clips/vhs-song.mp4' },
    { id: 'vhs-ident-1', type: 'retro', kind: 'ident', origin: 'vhs', displayTitle: 'VHS ident 1', duration: 7, source: 'C:/clips/vhs-ident-1.mp4' },
    { id: 'vhs-ident-2', type: 'retro', kind: 'ident', origin: 'vhs', displayTitle: 'VHS ident 2', duration: 7, source: 'C:/clips/vhs-ident-2.mp4' },
    { id: 'vhs-ad', type: 'retro', kind: 'ad', origin: 'vhs', displayTitle: 'VHS ad', duration: 12, source: 'C:/clips/vhs-ad.mp4' },
  ] });
  const nextStart = start + 240_000;
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', nextStart, nextStart + 60_000)], now: start });
  const retroInterstitials = segments.filter(segment => segment.media.type === 'retro' && ['ident', 'ad', 'promo'].includes(segment.media.kind));
  assert.equal(retroInterstitials.length, 1);
  assert.ok(segments.some(segment => segment.media.id === 'vhs-song' && segment.media.kind === 'music-video'));
  assert.ok(segments.some(segment => segment.media.id === 'jools-ad'));
});

test('does not reuse a VHS ident or ad within six hours, but allows it after the cooldown', () => {
  const scheduler = new FillerScheduler({ config: { promoFromGapSeconds: 3600 }, clipIndex: [
    { id: 'retro-ident', type: 'retro', kind: 'ident', origin: 'vhs', duration: 6, source: 'C:/clips/retro-ident.mp4' },
  ] });
  const gapAt = (start, id) => scheduler.schedule({ programmes: [
    programme(`${id}-before`, start - 60_000, start), programme(`${id}-after`, start + 120_000, start + 180_000),
  ], now: start });
  const start = Date.parse('2026-06-10T10:00:00Z');
  assert.ok(gapAt(start, 'one').some(segment => segment.media.id === 'retro-ident'));
  assert.equal(gapAt(start + 60 * 60_000, 'two').some(segment => segment.media.id === 'retro-ident'), false);
  assert.ok(gapAt(start + 7 * 60 * 60_000, 'three').some(segment => segment.media.id === 'retro-ident'));
});

test('a lookahead booking survives a repeated gap lookup and a scheduler restart', () => {
  const clipIndex = [{ id: 'retro-promo', type: 'retro', kind: 'promo', duration: 6 }];
  const start = Date.parse('2026-06-10T10:00:00Z');
  const first = [programme('before', start - 60_000, start), programme('after', start + 120_000, start + 180_000)];
  const later = first.map(item => ({ ...item, start: item.start + 3_600_000, end: item.end + 3_600_000 }));
  let saved;
  const scheduler = new FillerScheduler({ clipIndex, saveRetroBookings: bookings => { saved = bookings; } });
  const select = (instance, programmes, now) => instance.schedule({ programmes, now }).find(segment => segment.media.type === 'retro');
  const booked = select(scheduler, later, start);
  assert.equal(booked.media.id, 'retro-promo');
  assert.equal(select(scheduler, first, start), undefined);
  const restored = new FillerScheduler({ clipIndex, retroBookings: saved });
  assert.equal(select(restored, first, start), undefined);
  assert.deepEqual(select(restored, later, start + 3_600_000), booked);
});

test('different retro items are spaced by at least 45 minutes', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'ident', type: 'retro', kind: 'ident', duration: 6 },
    { id: 'promo', type: 'retro', kind: 'promo', duration: 6 },
  ] });
  const gap = offset => scheduler.schedule({ now: start + offset, programmes: [
    programme('before', start + offset - 60_000, start + offset),
    programme('after', start + offset + 120_000, start + offset + 180_000),
  ] }).find(segment => segment.media.type === 'retro');
  const first = gap(0);
  assert.ok(first);
  assert.equal(gap(44 * 60_000), undefined);
  assert.notEqual(gap(45 * 60_000).media.id, first.media.id);
});

test('keeps the fixed short-gap ident boundary when a VHS retro item is available', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'retro-ident', type: 'retro', kind: 'ident', origin: 'vhs', duration: 5, source: 'C:/clips/retro-ident.mp4' },
  ] });
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', start + 8_000, start + 60_000)], now: start });
  assert.deepEqual(segments.map(segment => [segment.start, segment.end, segment.media.type]), [[start, start + 7_000, 'ident']]);
});

test('a music video that fits plays whole and is never trimmed', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'whole-video', type: 'music', kind: 'music-video', duration: 90, source: 'C:/clips/whole.mp4' },
    { id: 'short-ad', type: 'ad', duration: 20, source: 'C:/clips/ad.mp4' },
  ] });
  const nextStart = start + 180_000;
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', nextStart, nextStart + 60_000)], now: start });
  const video = segments.find(segment => segment.media.id === 'whole-video');
  assert.ok(video);
  assert.equal(video.end - video.start, 90_000);
  assert.equal(video.trimmed, undefined);
});

test('a music video that does not fit is skipped and smaller clips fill the break', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'long-video', type: 'music', kind: 'music-video', duration: 300, source: 'C:/clips/long.mp4' },
    { id: 'short-ad', type: 'ad', duration: 20, source: 'C:/clips/ad.mp4' },
  ] });
  const nextStart = start + 100_000;
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', nextStart, nextStart + 60_000)], now: start });
  assert.equal(segments.some(segment => segment.media.id === 'long-video'), false);
  assert.ok(segments.some(segment => segment.media.id === 'short-ad'));
  assert.ok(segments.every(segment => !segment.trimmed));
});

test('music videos longer than the music cap still play in full when they fit', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'epic-video', type: 'music', kind: 'music-video', duration: 350, source: 'C:/clips/epic.mp4' },
  ] });
  const nextStart = start + 420_000;
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', nextStart, nextStart + 60_000)], now: start });
  const video = segments.find(segment => segment.media.id === 'epic-video');
  assert.ok(video);
  assert.equal(video.end - video.start, 350_000);
  assert.equal(video.trimmed, undefined);
});

test('trimming a music video is a flagged last resort only when nothing else exists', () => {
  const start = Date.parse('2026-06-10T10:00:00Z');
  const scheduler = new FillerScheduler({ clipIndex: [
    { id: 'only-video', type: 'music', kind: 'music-video', duration: 300, source: 'C:/clips/only.mp4' },
  ] });
  const nextStart = start + 100_000;
  const segments = scheduler.schedule({ programmes: [programme('before', start - 60_000, start), programme('after', nextStart, nextStart + 60_000)], now: start });
  const video = segments.find(segment => segment.media.id === 'only-video');
  assert.ok(video);
  assert.equal(video.end, nextStart - 7_000, 'the trimmed video fills the body up to the closing ident');
  assert.equal(video.trimmed, true);
  assert.equal(video.lastResort, true);
});

test('on-air exposes the trimmed last-resort music-video flag', () => {
  const playout = new InterstitialPlayout({ config: {}, clipIndex: [], renderer: {}, findEpisode: async () => null, logger: { warn() {} } });
  playout.segments = () => [{ start: 1_000, end: 69_000, trimmed: true, lastResort: true,
    media: { type: 'music', kind: 'music-video', id: 'only-video', title: 'Only', duration: 300, source: 'C:/clips/only.mp4' },
  }];
  const current = playout.current({ phase: 'bumper', now: 2_000, timeZone: 'Europe/Rome' });
  assert.equal(current.trimmed, true);
  assert.equal(current.lastResort, true);
});

test('currentFiller locates a segment at its start and excludes its end', () => {
  const segments = [{ start: 10, end: 20 }, { start: 20, end: 30 }];
  assert.equal(currentFiller(segments, 10), segments[0]);
  assert.equal(currentFiller(segments, 20), segments[1]);
  assert.equal(currentFiller(segments, 30), null);
});

test('warmup invokes optional interstitial preparation without awaiting it, and skips it after stop', async () => {
  const schedule = { current: { id: 'ep0', start: 100 }, upcoming: [{ id: 'ep1', start: 200 }], phase: 'episode' };
  let release;
  const slowInterstitial = new Promise(resolve => { release = resolve; });
  const calls = [];
  const playout = new PlayoutWarmup({
    channel: { getSchedule: async () => schedule },
    library: { getEpisodes: async () => [{ id: 'ep0' }, { id: 'ep1' }] },
    transcoder: { prepare: async () => ({ status: 'queued' }) },
    prepareInterstitials: value => { calls.push(value); return slowInterstitial; },
    logger: { warn() {} }, now: () => 100,
  });
  await playout.runOnce();
  assert.deepEqual(calls, [schedule]);
  await playout.stop();
  release();

  const gate = new Promise(resolve => { release = resolve; });
  let prepareCalls = 0;
  const paused = new PlayoutWarmup({
    channel: { getSchedule: async () => schedule },
    library: { getEpisodes: async () => [{ id: 'ep0' }, { id: 'ep1' }] },
    transcoder: { prepare: () => gate },
    prepareInterstitials: () => { prepareCalls++; },
    logger: { warn() {} }, now: () => 100,
  });
  const running = paused.runOnce();
  await new Promise(setImmediate);
  const stopping = paused.stop();
  release();
  await Promise.all([running, stopping]);
  assert.equal(prepareCalls, 0);
});
