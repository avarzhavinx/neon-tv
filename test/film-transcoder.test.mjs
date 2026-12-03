import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PlayoutWarmup } from '../lib/playout.mjs';
import { DEFAULT_CACHE_MAX_BYTES, Transcoder } from '../lib/transcoder.mjs';

test('film forecast warms the next day at low priority and raises near-term films', async t => {
  const now = 1_000_000;
  const films = [
    { id: 'film-near', kind: 'film', filmId: 'near', start: now + 60 * 60 * 1000 },
    { id: 'film-later', kind: 'film', filmId: 'later', start: now + 6 * 60 * 60 * 1000 },
    { id: 'film-outside', kind: 'film', filmId: 'outside', start: now + 25 * 60 * 60 * 1000 },
  ];
  const schedule = { current: { id: 'show-now', start: now }, upcoming: [
    { id: 'show-next', start: now + 60_000 }, ...films,
  ], phase: 'episode' };
  const episodes = [
    { id: 'show-now' }, { id: 'show-next' },
    ...films.map(({ id, filmId }) => ({ id, kind: 'film', filmId })),
  ];
  const prepared = [];
  let args;
  const playout = new PlayoutWarmup({
    channel: { getSchedule: async options => { args = options; return schedule; } },
    library: { getEpisodes: async () => episodes },
    transcoder: { prepare: async (ep, track, options) => { prepared.push({ id: ep.id, track, ...options }); }, setProtectedKeys() {} },
    now: () => now, logger: { warn() {} },
  });
  t.after(() => playout.stop());

  await playout.runOnce();
  assert.deepEqual(args, { count: 3, hours: 24 });
  assert.deepEqual(prepared, [
    { id: 'show-now', track: 0, priority: 20 },
    { id: 'show-next', track: 0, priority: -20 },
    { id: 'film-near', track: 0, priority: -20 },
    { id: 'film-later', track: 0, priority: -100 },
  ]);
});

test('without ready films playout avoids the long forecast query', async t => {
  const calls = [];
  const playout = new PlayoutWarmup({
    channel: { getSchedule: async options => { calls.push(options); return { current: null, upcoming: [], phase: 'bumper' }; } },
    library: { getEpisodes: async () => [{ id: 'show-only' }] },
    transcoder: { prepare: async () => {}, setProtectedKeys() {}, setScheduledKeys() {} },
    logger: { warn() {} },
  });
  t.after(() => playout.stop());
  await playout.runOnce();
  assert.deepEqual(calls, [{ count: 3 }]);
});

test('cache limits and film-only default timeout are validated', () => {
  const base = { cacheDir: 'cache', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
  const transcoder = new Transcoder(base);
  assert.equal(transcoder.timeout, 60 * 60 * 1000);
  assert.equal(transcoder.filmTimeout, 6 * 60 * 60 * 1000);
  assert.equal(new Transcoder({ ...base, timeout: 30_000 }).filmTimeout, 30_000, 'explicit timeout applies to films too');
  for (const maxBytes of [-1, NaN, Infinity]) assert.throws(() => new Transcoder({ ...base, maxBytes }), /maxBytes/);
});

test('cache evicts unscheduled entries first, but active stream pins remain protected under pressure', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-film-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'cache');
  await mkdir(cacheDir);
  const transcoder = new Transcoder({ cacheDir, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', maxBytes: 20, logger: { error() {} } });
  await transcoder.init();
  const filmFile = path.join(cacheDir, 'film-1-1000-a0.mp4');
  const idleFile = path.join(cacheDir, 'idle-1-1000-a0.mp4');
  await writeFile(filmFile, Buffer.alloc(16));
  await writeFile(idleFile, Buffer.alloc(16));
  transcoder.setScheduledKeys(['film/0']);

  await transcoder.trimCache(null);
  assert.ok((await stat(filmFile)).isFile());
  await assert.rejects(stat(idleFile), { code: 'ENOENT' });

  transcoder.maxBytes = 1;
  const film = { id: 'film', file: 'source.mkv', size: 1, mtime: 1000, audio: [{}], duration: 60 };
  const release = transcoder.pin(film, 0);
  await transcoder.trimCache(null);
  assert.ok((await stat(filmFile)).isFile(), 'an active media stream remains pinned even beyond the cache limit');
  release();
  await transcoder.trimCache(null);
  await assert.rejects(stat(filmFile), { code: 'ENOENT' }, 'scheduled files can be evicted when needed to enforce the cache limit');
  await transcoder.close();
});

test('the default cache limit is shared and a queued viewer request preempts a low-priority film encode', async t => {
  const { EventEmitter } = await import('node:events');
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-film-priority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', 1)); };
    launches.push({ command, args, child });
    if (command === 'ffprobe') queueMicrotask(() => { child.stdout.emit('data', Buffer.from('{"format":{"duration":"60"},"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}')); child.emit('close', 0); });
    else if (args.at(-1).includes('film-')) { /* hold the low-priority encode until preempted */ }
    else { child.stdout.emit('data', Buffer.from('out_time_us=60000000\n')); queueMicrotask(() => child.emit('close', 0)); }
    return child;
  };
  const cacheDir = path.join(root, 'cache');
  const transcoder = new Transcoder({ cacheDir, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', concurrency: 1, spawnImpl, timeout: 1000, logger: { error() {} } });
  await transcoder.init();
  const makeEpisode = async (id, kind, content) => {
    const file = path.join(root, `${id}.mkv`); await writeFile(file, content); const info = await stat(file);
    return { id, kind, file, size: info.size, mtime: info.mtimeMs, audio: [{}], duration: 60 };
  };
  const film = await makeEpisode('film', 'film', 'film'), viewer = await makeEpisode('viewer', 'show', 'viewer');
  transcoder.setScheduledKeys(['film/0']);
  await transcoder.prepare(film, 0, { priority: -100 });
  await new Promise(resolve => setImmediate(resolve));
  await transcoder.prepare(viewer, 0, { priority: 100 });
  for (let attempt = 0; attempt < 20 && !launches.some(({ command, args }) => command === 'ffmpeg' && args.at(-1).includes('viewer-')); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(launches[0].command, 'ffmpeg');
  assert.equal(launches[0].child.killed, true, 'the live viewer request takes the slot from the low-priority film');
  assert.equal(transcoder.metrics.preemptions, 1);
  assert.ok(launches.some(({ command, args }) => command === 'ffmpeg' && args.at(-1).includes('viewer-')));
  await transcoder.close();
  assert.equal(DEFAULT_CACHE_MAX_BYTES, 12 * 1024 ** 3);
});
