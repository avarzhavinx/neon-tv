import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InterstitialPlayout } from '../lib/interstitial-playout.mjs';

const logger = { warn() {} };

test('a bundled countdown asset is immediately available and keeps the Rome wall-clock offset', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-countdown-playout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const asset = path.join(root, 'countdown.mp4');
  await writeFile(asset, Buffer.alloc(1024, 1));
  const start = Date.parse('2026-12-31T23:55:00+01:00');
  const midnight = Date.parse('2027-01-01T00:00:00+01:00');
  const playout = new InterstitialPlayout({ config: {}, clipIndex: [], renderer: {}, cacheDir: root,
    findEpisode: async () => null, logger, countdownAsset: asset });
  t.after(() => playout.close());
  const schedule = {
    now: start + 120_000, phase: 'bumper', timeZone: 'Europe/Rome',
    current: { id: 'before', start: start - 60_000, end: start },
    upcoming: [{ id: 'after', start: midnight + 300_000, end: midnight + 3_900_000 }],
    specials: { countdown: { start, midnight, end: midnight + 300_000 } },
  };
  const current = playout.current(schedule);
  assert.equal(current.media.status, 'ready');
  assert.equal(playout.file(current.id), asset);
  assert.equal(current.start, start);
  assert.equal(current.end, midnight);
  const midnightFrame = playout.current({ ...schedule, now: midnight });
  assert.equal(midnightFrame.start, midnight);
  assert.equal(midnightFrame.end, midnight + 1000);
  assert.equal(midnightFrame.offset, 300);
  assert.equal(midnightFrame.sourceOffset, 300);
  assert.equal(midnightFrame.id, current.id);
  assert.equal(playout.file(midnightFrame.id), asset);
});

test('sub-minimum programme gaps use an exact-boundary NEON ident', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-short-ident-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const holidayIdent = path.join(root, 'newyear-ident.mp4');
  await writeFile(holidayIdent, Buffer.alloc(1024, 2));
  const playout = new InterstitialPlayout({ config: { minGapSeconds: 3 }, clipIndex: [],
    renderer: { renderIdent: async () => ({ path: path.join(root, 'ident.mp4') }) }, cacheDir: root,
    holidayIdentAsset: holidayIdent,
    findEpisode: async () => null, logger });
  t.after(() => playout.close());
  const schedule = {
    now: 100_000, phase: 'bumper', timeZone: 'Europe/Rome',
    current: { id: 'before', start: 40_000, end: 100_000 },
    upcoming: [{ id: 'after', start: 101_058, end: 181_058 }],
    specials: {},
  };
  const segment = playout.segments(schedule).find(item => item.start === 100_000);
  assert.deepEqual([segment.start, segment.end, segment.media.type], [100_000, 101_058, 'ident']);
  assert.equal(segment.media.source, holidayIdent);
  playout.prepare(schedule);
  await playout.running;
  const current = playout.current(schedule);
  assert.equal(current.media.status, 'ready');
  assert.equal(current.end, 101_058);
});

test('a rendered clip plays from its prepared start without applying the source trim twice', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-trimmed-clip-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'music.mp4');
  const rendered = path.join(root, 'excerpt.mp4');
  await writeFile(source, 'fixture');
  const { size, mtimeMs } = await stat(source);
  const playout = new InterstitialPlayout({ config: {}, cacheDir: root, logger,
    renderer: { async renderClip(options) {
      assert.equal(options.sourceOffset, 30);
      assert.equal(options.audioNormalized, true);
      return { path: rendered };
    } },
  });
  t.after(() => playout.close());
  playout.segments = () => [{ start: 100_000, end: 110_000, sourceOffset: 30,
    media: { id: 'music', source, size, mtimeMs, duration: 60, type: 'music', kind: 'music-video', origin: 'vhs', displayTitle: 'Approved VHS video', audioNormalized: true },
  }];
  const schedule = { phase: 'bumper', now: 102_000 };
  playout.prepare(schedule);
  await playout.running;
  const clip = playout.current(schedule);
  assert.equal(clip.media.status, 'ready');
  assert.equal(clip.sourceOffset, undefined);
  assert.equal(clip.offset, 2);
  assert.equal(clip.type, 'music');
  assert.equal(clip.kind, 'music-video');
  assert.equal(clip.origin, 'vhs');
  assert.equal(clip.displayTitle, 'Approved VHS video');
  assert.equal(clip.title, 'Approved VHS video');
  assert.equal(playout.file(clip.id), rendered);
});
