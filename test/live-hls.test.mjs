import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InterstitialPlayout } from '../lib/interstitial-playout.mjs';
import { configureLan, LIVE_PLAYLIST } from '../lib/lan.mjs';
import { LiveHls } from '../lib/live-hls.mjs';
import { remuxArgs, startRemux } from '../lib/live-remux.mjs';
import { liveSource } from '../lib/live-source.mjs';

const logger = { warn(event, error) { assert.fail(event + ': ' + error.message); } };

async function fixture(t, testSource) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neon-hls-test-'));
  let now = 100_000, prepares = 0, releases = 0, kills = 0;
  let job;
  const source = testSource ?? {
    resolve: async from => ({ from, end: from + 78_000, offset: 52, file: 'cached.mp4', release: () => { releases++; } }),
    prewarm: () => { prepares++; },
    reset() {},
  };
  const remux = ({ prefix, source, onSegment, onDone }) => {
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    job = {
      source,
      async add(index, seconds = 6) {
        const name = prefix + '-' + String(index).padStart(6, '0') + '.ts';
        const file = path.join(dir, name);
        await writeFile(file, 'stub');
        const start = source.from + index * 6_000;
        onSegment({ name, path: file, start, end: start + seconds * 1000, duration: seconds });
        return name;
      },
      finish() { onDone(null); finish(); },
    };
    return { done, stop() { kills++; finish(); } };
  };
  const stream = new LiveHls({ logger, dir, source, remux, now: () => now });
  t.after(async () => { await stream.close(); await rm(dir, { recursive: true, force: true }); });
  const start = async () => { await stream.playlist({ waitMs: 0 }); await stream.tick(); };
  return {
    dir, stream, start, get job() { return job; },
    advance(ms) { now += ms; },
    get counters() { return { prepares, releases, kills }; },
  };
}

test('live window advances both HLS sequences at programme boundaries and retains listed TS files', async t => {
  const f = await fixture(t);
  await f.start();
  const first = await f.job.add(0);
  for (let i = 1; i < 13; i++) {
    f.advance(6_000);
    await f.job.add(i);
  }
  const a = await f.stream.playlist({ waitMs: 0 });
  assert.match(a, /#EXT-X-MEDIA-SEQUENCE:2\b/);
  assert.match(a, /#EXT-X-DISCONTINUITY-SEQUENCE:0\b/);
  assert.doesNotMatch(a, /#EXT-X-DISCONTINUITY\n/);
  assert.ok(f.stream.file(first), 'an evicted playlist entry is still downloadable');

  const old = f.job;
  f.advance(6_000);
  f.job.finish();
  for (let i = 0; i < 10 && old === f.job; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.stream.tick();
  }
  assert.notEqual(f.job, old);
  const boundary = await f.job.add(0);
  const b = await f.stream.playlist({ waitMs: 0 });
  assert.match(b, new RegExp('#EXT-X-DISCONTINUITY\\n#EXT-X-PROGRAM-DATE-TIME:[^\\n]+\\n#EXTINF:6.000,\\n/live/seg/' + boundary));
  for (let i = 1; i < 13; i++) await f.job.add(i);
  const c = await f.stream.playlist({ waitMs: 0 });
  assert.match(c, /#EXT-X-MEDIA-SEQUENCE:15\b/);
  assert.match(c, /#EXT-X-DISCONTINUITY-SEQUENCE:1\b/);
  assert.doesNotMatch(c, /#EXT-X-DISCONTINUITY\n|#EXT-X-ENDLIST/);
});

test('one continuous live playlist crosses four programme boundaries including a missing transcode', async t => {
  const items = [
    { id: 'one', start: 100_000, end: 118_000 },
    { id: 'two', start: 124_000, end: 142_000 },
    { id: 'missing', start: 142_000, end: 160_000 },
    { id: 'four', start: 160_000, end: 178_000 },
  ];
  const pinned = new Set();
  const source = liveSource({
    logger, slate: '/slate.mp4',
    channel: {
      async getSchedule({ now }) {
        const upcoming = items.filter(item => item.start > now);
        const current = items.find(item => item.start <= now && now < item.end);
        return { current, upcoming, phase: current ? 'episode' : 'bumper' };
      },
    },
    findEpisode: async id => ({ id, audioTracks: 1 }),
    transcoder: {
      cachedFile: async ({ id }) => id === 'missing' ? null : '/' + id + '.mp4',
      prepare: async () => {},
      pin({ id }) {
        assert.ok(!pinned.has(id));
        pinned.add(id);
        return () => assert.ok(pinned.delete(id));
      },
    },
  });
  const f = await fixture(t, source);
  const expectedSources = [
    [100_000, 118_000, '/one.mp4'],
    [118_000, 124_000, '/slate.mp4'],
    [124_000, 142_000, '/two.mp4'],
    [142_000, 154_000, '/slate.mp4'],
    [154_000, 160_000, '/slate.mp4'],
    [160_000, 178_000, '/four.mp4'],
  ];
  const published = [];
  assert.equal(f.stream.status().state, 'idle');
  await f.start();
  assert.equal(f.stream.status().state, 'warming');
  for (const [from, end, file] of expectedSources) {
    const job = f.job;
    assert.deepEqual([job.source.from, job.source.end, job.source.file], [from, end, file]);
    const first = published.length;
    for (let start = from; start < end; start += 6_000) {
      published.push({ name: await job.add((start - from) / 6_000), start, discontinuity: start === from && first > 0 });
      f.advance(6_000);
    }

    const playlist = await f.stream.playlist({ waitMs: 0 });
    const sequence = Number(playlist.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/m)[1]);
    const listed = published.slice(sequence);
    const entries = [...playlist.matchAll(/(#EXT-X-DISCONTINUITY\n)?#EXT-X-PROGRAM-DATE-TIME:(.+)\n#EXTINF:6\.000,\n\/live\/seg\/(.+)/g)]
      .map(([, boundary, date, name]) => ({ name, start: Date.parse(date), discontinuity: Boolean(boundary) }));
    assert.deepEqual(entries, listed);
    assert.equal(Number(playlist.match(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)$/m)[1]),
      published.slice(0, sequence).filter(entry => entry.discontinuity).length);
    assert.doesNotMatch(playlist, /#EXT-X-ENDLIST/);
    for (const { name } of listed) assert.equal(await readFile(f.stream.file(name), 'utf8'), 'stub');
    assert.equal(f.stream.status().ready, true);
    assert.equal(f.stream.status().slate, file === '/slate.mp4');

    job.finish();
    assert.equal(pinned.size, 0, 'each remux releases its pin, including the cache miss');
    if (end < items.at(-1).end) {
      for (let i = 0; i < 50 && job === f.job; i++) {
        await delay(5);
        await f.stream.tick();
      }
      assert.notEqual(job, f.job, 'next remux begins without resetting the playlist');
    }
  }
});

test('real HLS remux starts a looped ident without DTS errors when tuning in mid-loop', async t => {
  let tools;
  try { tools = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('Local config.json is not present'); throw error; }
  const { ffmpeg, ffprobe } = tools;
  try { await Promise.all([access(ffmpeg), access(ffprobe)]); }
  catch { return t.skip('Configured FFmpeg and FFprobe are unavailable'); }
  const dir = await mkdtemp(path.join(tmpdir(), 'neon-hls-loop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = { from: 100_000, end: 112_000, offset: 2.5, loopSeconds: 6,
    file: fileURLToPath(new URL('../assets/neon-live-slate.mp4', import.meta.url)) };
  const segments = [];
  let failure;
  await startRemux({
    ffmpeg, ffprobe, dir, prefix: '0123456789abcdef', source, readrate: Infinity,
    onSegment: segment => segments.push(segment),
    onDone: error => { failure = error; },
  }).done;
  assert.equal(failure, null);
  assert.ok(segments.length >= 2);
  assert.equal(segments[0].start, source.from);
  assert.ok(segments[1].start > segments[0].start);
  assert.ok(segments.at(-1).end >= source.end);
});

test('real countdown remux starts the celebration at midnight in Rome', async t => {
  let tools;
  try { tools = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('Local config.json is not present'); throw error; }
  const { ffmpeg, ffprobe } = tools;
  try { await Promise.all([access(ffmpeg), access(ffprobe)]); }
  catch { return t.skip('Configured FFmpeg and FFprobe are unavailable'); }
  const dir = await mkdtemp(path.join(tmpdir(), 'neon-hls-countdown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = Date.parse('2026-12-31T23:55:00+01:00');
  const midnight = Date.parse('2027-01-01T00:00:00+01:00');
  const end = midnight + 300_000;
  const interstitials = new InterstitialPlayout({ cacheDir: dir, logger, clipIndex: [], config: {} });
  const sourceProvider = liveSource({
    logger, interstitials,
    channel: { getSchedule: async ({ now }) => ({
      now, timeZone: 'Europe/Rome', phase: 'bumper',
      current: { id: 'before', start: start - 60_000, end: start },
      upcoming: [{ id: 'after', start: end, end: end + 60_000 }],
      specials: { countdown: { start, midnight, end } },
    }) },
  });
  for (const [index, [from, seek, until]] of [
    [midnight - 6_000, 294, midnight], [midnight, 300, midnight + 1_000],
  ].entries()) {
    const source = await sourceProvider.resolve(from);
    assert.equal(source.offset, seek);
    assert.equal(source.end, until);
    const segments = [];
    let failure;
    await startRemux({
      ffmpeg, ffprobe, dir, prefix: String(index).padStart(16, '0'), source, readrate: Infinity,
      onSegment: segment => segments.push(segment),
      onDone: error => { failure = error; },
    }).done;
    assert.equal(failure, null);
    assert.equal(Math.round(segments[0].start), from);
    assert.ok(Math.abs(segments.at(-1).end - until) < 50);
  }
});

test('copy padding does not postpone the next programme date or add a trailing segment', async t => {
  const startsAt = 100_000;
  const boundary = startsAt + 18_000;
  const f = await fixture(t, {
    resolve: async from => ({ from, end: from < boundary ? boundary : from + 18_000, offset: 0 }),
    prewarm() {},
    reset() {},
  });
  await f.start();
  const old = f.job;
  for (let i = 0; i < 4; i++) await old.add(i, i === 2 ? 6.125 : 6);
  f.advance(18_000);
  old.finish();
  for (let i = 0; i < 50 && old === f.job; i++) {
    await delay(5);
    await f.stream.tick();
  }
  assert.notEqual(f.job, old);
  const next = await f.job.add(0);
  const playlist = await f.stream.playlist({ waitMs: 0 });
  assert.equal(playlist.match(/^#EXTINF:6\.000,$/gm).length, 4);
  assert.match(playlist, new RegExp('#EXT-X-DISCONTINUITY\\n#EXT-X-PROGRAM-DATE-TIME:' +
    new Date(boundary).toISOString().replace('.', '\\.') + '\\n#EXTINF:6\\.000,\\n/live/seg/' + next));
});

test('segment reads and status do not prevent idle shutdown, cleanup or restart', async t => {
  const f = await fixture(t);
  await f.start();
  const first = await f.job.add(0);
  f.advance(59_900);
  assert.ok(f.stream.file(first));
  assert.equal(f.stream.status().state, 'stalled');
  assert.equal(f.counters.kills, 0);
  f.advance(100);
  await f.stream.tick();
  assert.equal(f.stream.timer, null);
  assert.equal(f.stream.file(first), undefined);
  assert.equal(f.stream.status().state, 'idle');
  assert.deepEqual(await readdir(f.dir), []);
  assert.equal(f.counters.kills, 1);
  assert.equal(f.counters.releases, 1);

  await f.start();
  await f.job.add(0);
  const restarted = await f.stream.playlist({ waitMs: 0 });
  assert.match(restarted, /#EXT-X-MEDIA-SEQUENCE:1\b/);
  assert.match(restarted, /#EXT-X-DISCONTINUITY\n/);
});

test('live source seeks to the schedule offset and uses a slate to the next item or filler boundary', async () => {
  const current = { id: 'one', start: 5_000, end: 70_000 };
  const next = { id: 'two', start: 78_000, end: 75_000 + 65_000 };
  const filler = { id: 'ident', start: 70_000, end: 77_000, media: { status: 'ready' } };
  const prepared = [];
  const livePriorities = [];
  let releases = 0;
  const stream = liveSource({
    logger, slate: '/slate.mp4',
    channel: { getSchedule: async ({ now }) => ({ now, current, upcoming: [next], phase: now < current.end ? 'episode' : 'bumper' }) },
    findEpisode: async id => ({ id, audioTracks: 1 }),
    transcoder: {
      pin: () => () => { releases++; },
      cachedFile: async () => '/cached.mp4',
      prepare: async (episode, track, options) => { prepared.push({ id: episode.id, track, priority: options?.priority }); },
      setLivePriorities: priorities => { livePriorities.push(new Map(priorities)); },
    },
    interstitials: {
      current: ({ now }) => now < filler.end ? filler : null,
      file: () => '/ident.mp4',
      segments: () => [filler],
      prepare() {},
    },
  });
  const source = await stream.resolve(58_200);
  assert.equal(source.offset, 53.2);
  assert.equal(source.end, 70_000);
  source.release();
  assert.equal(releases, 1);
  assert.deepEqual(await stream.resolve(71_000), {
    file: '/ident.mp4', from: 71_000, end: 77_000, offset: 1, loopSeconds: undefined,
  });
  assert.deepEqual(await stream.resolve(77_000), {
    file: '/slate.mp4', from: 77_000, end: 78_000, offset: 0, loopSeconds: 6, slate: true,
  });
  await stream.prewarm(58_200);
  assert.deepEqual(prepared, [{ id: 'one', track: 0, priority: undefined }, { id: 'two', track: 0, priority: undefined }]);
  assert.deepEqual([...livePriorities[0]], [['one/0', 100], ['two/0', 70]]);
  const args = remuxArgs(source, 'test');
  assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'copy']);
  assert.equal(args[args.indexOf('-ss') + 1], '53.200');
  assert.equal(args[args.indexOf('-t') + 1], '65.000');
});

test('live warm priorities follow the schedule at a slot boundary before the normal warm interval', async () => {
  let current = { id: 'one', start: 0, end: 2_000 };
  const maps = [];
  const stream = liveSource({
    logger, slate: '/slate.mp4',
    channel: { getSchedule: async ({ now }) => ({ now, current, upcoming: current.id === 'one' ? [{ id: 'two', start: 2_000, end: 4_000 }] : [], phase: 'episode' }) },
    findEpisode: async id => ({ id, audioTracks: 1 }),
    transcoder: { prepare: async () => {}, setLivePriorities: roles => maps.push(new Map(roles)) },
    interstitials: { prepare() {} },
  });
  await stream.prewarm(1_000);
  current = { id: 'two', start: 2_000, end: 4_000 };
  await stream.prewarm(2_000);
  assert.deepEqual([...maps[0]], [['one/0', 100], ['two/0', 70]]);
  assert.deepEqual([...maps[1]], [['two/0', 100]]);
  stream.reset();
  assert.deepEqual([...maps[2]], []);
});

test('LAN requires a whitelisted peer and destination, a literal LAN Host and an explicit live GET', () => {
  const lan = configureLan({ enabled: true });
  const get = {
    socket: { remoteAddress: '192.0.2.23', localAddress: '192.0.2.105' },
    headers: { host: '192.0.2.105:8787' },
    method: 'GET',
  };
  const allowed = (pathname, req = get, config = lan) => config.allowsRequest(req, pathname, 8787);
  assert.equal(allowed(LIVE_PLAYLIST), true);
  assert.equal(allowed('/live/seg/0123456789abcdef-000123.ts'), true);
  for (const route of ['/api/health', '/api/cast', '/control', '/', '/media/abc/0', '/live/../control', '/live/seg/foo.ts']) {
    assert.equal(allowed(route), false, route);
  }
  for (const remoteAddress of ['203.0.113.8', '203.0.113.23', '198.51.100.172', '198.51.100.81', '198.51.100.2']) {
    assert.equal(allowed(LIVE_PLAYLIST, { ...get, socket: { ...get.socket, remoteAddress } }), false, remoteAddress);
  }
  for (const method of ['POST', 'HEAD', 'OPTIONS']) assert.equal(allowed(LIVE_PLAYLIST, { ...get, method }), false);
  assert.equal(allowed(LIVE_PLAYLIST, { ...get, headers: { host: 'localhost:8787' } }), false);
  assert.equal(allowed(LIVE_PLAYLIST, get, configureLan()), false);
});
