import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transcoder } from '../lib/transcoder.mjs';

function fakeSpawn({ onEncode, probe } = {}) {
  const launched = [];
  return Object.assign((command, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', -9, 'SIGTERM')); };
    launched.push({ command, args, child });
    setImmediate(async () => {
      if (command === 'ffprobe') {
        const out = probe ? probe(args.at(-1)) : { format: { duration: '100' }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] };
        if (out === null) { child.emit('close', 1); return; }
        child.stdout.emit('data', Buffer.from(JSON.stringify(out))); child.emit('close', 0); return;
      }
      try { await onEncode?.(args, child); if (child.killed) return; await writeFile(args.at(-1), Buffer.alloc(32, 1)); child.emit('close', 0); }
      catch (error) { child.stderr.emit('data', Buffer.from(error.message)); child.emit('error', error); }
    });
    return child;
  }, { launched });
}

async function fixture(t, { spawnImpl, maxBytes = 1024 ** 3 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-tc-cache-'));
  const src = path.join(root, 'source.avi'); await writeFile(src, 'source-data');
  const info = await stat(src);
  const ep = { id: '007', file: src, duration: 100, size: info.size, mtime: info.mtimeMs, audioTracks: 2 };
  const transcoder = new Transcoder({ cacheDir: path.join(root, 'cache'), ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', maxBytes, logger: { error() {} }, spawnImpl, timeout: 1000 });
  await transcoder.init();
  t.after(async () => { await transcoder.close(); await rm(root, { recursive: true, force: true }); });
  return { root, src, ep, transcoder };
}
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('condition timed out');
}
const cacheName = (ep, track = 0) => `${ep.id}-${ep.size}-${Math.round(ep.mtime)}-a${track}.mp4`;
async function bump(ep, ms) { const d = new Date(Date.now() + ms); await utimes(ep.file, d, d); const info = await stat(ep.file); return { ...ep, size: info.size, mtime: info.mtimeMs }; }
async function exists(file) { try { await stat(file); return true; } catch { return false; } }

test('a fixed source version gets fresh attempts and is not blocked by the old failure', async t => {
  const spawnImpl = fakeSpawn({ onEncode: () => { throw new Error('boom'); } });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error');
  assert.equal(transcoder.jobs.get('007/0').attempts, 1);
  const fixed = await bump(ep, 60000);
  const result = await transcoder.prepare(fixed, 0); // still inside the 3s retry cool-down of the old version
  assert.ok(['queued', 'encoding'].includes(result.status));
  assert.equal(transcoder.jobs.get('007/0').stamp.startsWith(`${fixed.size}-${Math.round(fixed.mtime)}`), true);
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error');
  assert.equal(transcoder.jobs.get('007/0').attempts, 1);
});

test('queued job for an old version is replaced rather than deduplicated', async t => {
  let release; const spawnImpl = fakeSpawn({ onEncode: args => args.at(-1).includes('008-') ? new Promise(r => { release = r; }) : undefined });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  await transcoder.prepare({ ...ep, id: '008' }, 0); await waitFor(() => release);
  await transcoder.prepare(ep, 0); assert.equal(transcoder.queue.length, 1);
  const fixed = await bump(ep, 60000); await transcoder.prepare(fixed, 0);
  assert.equal(transcoder.queue.length, 1); assert.equal(transcoder.queue[0].ep.mtime, fixed.mtime);
  release();
});

test('changed external audio requires re-approval', async t => {
  const { root, ep, transcoder } = await fixture(t, { spawnImpl: fakeSpawn() });
  const mka = path.join(root, 'track.mka'); await writeFile(mka, 'audio');
  const info = await stat(mka);
  ep.audio = [{ index: 0 }, { index: 0, externalFile: mka, size: info.size, mtime: info.mtimeMs }];
  assert.ok(['queued', 'encoding', 'ready'].includes((await transcoder.prepare(ep, 1)).status));
  await waitFor(() => transcoder.jobs.get('007/1')?.status === 'ready');
  await writeFile(mka, 'replaced-audio-longer');
  await assert.rejects(transcoder.prepare(ep, 1), { code: 'REAPPROVAL_REQUIRED' });
  assert.equal(await transcoder.cachedFile(ep, 1), null);
});

test('existing cache file is validated once per version and corrupt files are rebuilt once', async t => {
  let good = false;
  const spawnImpl = fakeSpawn({ probe: () => good ? { format: { duration: '100' }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] } : null });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  const file = path.join(transcoder.cacheDir, cacheName(ep));
  await writeFile(file, 'garbage');
  assert.equal(await transcoder.cachedFile(ep, 0), null);
  assert.equal(await exists(file), false);
  good = true;
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  const probes = () => spawnImpl.launched.filter(x => x.command === 'ffprobe').length;
  const before = probes();
  assert.equal(await transcoder.cachedFile(ep, 0), file); assert.equal(await transcoder.cachedFile(ep, 0), file);
  assert.equal(probes(), before); // validated memo, no repeated ffprobe
});

test('cached file without an audio stream or with wrong duration is rejected', async t => {
  let result = { format: { duration: '100' }, streams: [{ codec_type: 'video' }] };
  const { ep, transcoder } = await fixture(t, { spawnImpl: fakeSpawn({ probe: () => result }) });
  const file = path.join(transcoder.cacheDir, cacheName(ep));
  await writeFile(file, 'data'); assert.equal(await transcoder.cachedFile(ep, 0), null);
  result = { format: { duration: '5' }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] };
  await writeFile(file, 'data'); assert.equal(await transcoder.cachedFile(ep, 0), null);
});

test('eviction spares only the open file and releasing the pin triggers cleanup', async t => {
  const { ep, transcoder } = await fixture(t, { spawnImpl: fakeSpawn(), maxBytes: 20 });
  const oldVersion = path.join(transcoder.cacheDir, `007-1-1000-a0.mp4`);
  const open = path.join(transcoder.cacheDir, cacheName(ep));
  await writeFile(oldVersion, Buffer.alloc(16)); await writeFile(open, Buffer.alloc(16));
  await utimes(oldVersion, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const release = transcoder.pin(ep, 0);
  assert.equal(await transcoder.cachedFile(ep, 0), open);
  await transcoder.scanCacheStats(); await transcoder.trimCache(null);
  assert.equal(await exists(oldVersion), false, 'other version of the same episode is evictable');
  assert.equal(await exists(open), true, 'open file survives');
  await writeFile(path.join(transcoder.cacheDir, '008-1-1000-a0.mp4'), Buffer.alloc(16)); await transcoder.scanCacheStats();
  release();
  await waitFor(async () => !(await exists(open)) || !(await exists(path.join(transcoder.cacheDir, '008-1-1000-a0.mp4'))));
  await waitFor(() => transcoder.cacheUsedBytes <= 20);
});

test('stale warmup is preempted by the on-air job and resumes without losing an attempt', async t => {
  const spawnImpl = fakeSpawn({ onEncode: args => args.at(-1).includes('008-') ? new Promise(() => {}) : undefined });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  const stale = { ...ep, id: '008' };
  transcoder.setProtectedKeys(['008/0']);
  await transcoder.prepare(stale, 0, { priority: 20 });
  await waitFor(() => spawnImpl.launched.some(x => x.command === 'ffmpeg'));
  transcoder.setProtectedKeys([]); // warmup moved on, 008 is no longer wanted
  await transcoder.prepare(ep, 0, { priority: 100 });
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  const first = spawnImpl.launched.find(x => x.command === 'ffmpeg');
  assert.equal(first.child.killed, true);
  assert.equal(transcoder.metrics.preemptions, 1);
  assert.equal(transcoder.jobs.get('008/0').attempts <= 1, true);
});

test('a new live slot preempts a formerly current HLS encode', async t => {
  const spawnImpl = fakeSpawn({ onEncode: args => args.at(-1).includes('008-') ? new Promise(() => {}) : undefined });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  const previous = { ...ep, id: '008' };
  transcoder.setLivePriorities(new Map([['008/0', 100]]));
  await transcoder.prepare(previous, 0);
  await waitFor(() => spawnImpl.launched.some(x => x.command === 'ffmpeg'));

  transcoder.setLivePriorities(new Map([['007/0', 100]]));
  await transcoder.prepare(ep, 0);
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');

  const previousEncode = spawnImpl.launched.find(x => x.command === 'ffmpeg');
  assert.equal(previousEncode.child.killed, true);
  assert.equal(transcoder.metrics.preemptions, 1);
  assert.equal(transcoder.jobs.get('008/0').attempts <= 1, true);
});

test('clearing an HLS role preserves priority requested by another caller', async t => {
  const { ep, transcoder } = await fixture(t, { spawnImpl: fakeSpawn() });
  transcoder.setLivePriorities(new Map([['007/0', 100]]));
  await transcoder.prepare(ep, 0, { priority: 90 });
  transcoder.setLivePriorities(new Map());
  const job = transcoder.jobs.get('007/0');
  assert.equal(job.priority, 90);
  assert.equal(transcoder.effectivePriority(job), 90);
  await waitFor(() => job.status === 'ready');
});

test('status exposes queue wait, encode duration and cache hit/miss metrics', async t => {
  const { ep, transcoder } = await fixture(t, { spawnImpl: fakeSpawn() });
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  await transcoder.prepare(ep, 0);
  const m = transcoder.publicStatus().metrics;
  assert.equal(m.cacheMisses, 1); assert.equal(m.cacheHits, 1); assert.equal(m.encodes, 1);
  assert.ok(m.queueWaitMsLast >= 0 && m.encodeMsLast >= 0);
});
