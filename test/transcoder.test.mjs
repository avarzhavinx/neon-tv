import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transcoder, buildFfmpegArgs } from '../lib/transcoder.mjs';
import { AudioNormalization } from '../lib/audio-normalization.mjs';

async function fixture(t, { spawnImpl, maxBytes = 1024 ** 3, logger = { error() {} }, audioNormalization } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-transcoder-'));
  const src = path.join(root, 'source.avi'); await writeFile(src, 'source-data');
  const sourceInfo = await stat(src);
  const ep = { id: '007', file: src, duration: 100, size: sourceInfo.size, mtime: sourceInfo.mtimeMs, audioTracks: 2 };
  const transcoder = new Transcoder({ cacheDir: path.join(root, 'cache'), ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', maxBytes, logger, spawnImpl, timeout: 1000, audioNormalization });
  await transcoder.init();
  t.after(async () => { await transcoder.close(); await rm(root, { recursive: true, force: true }); });
  return { root, src, ep, transcoder };
}

function fakeSpawn({ onEncode } = {}) {
  const launched = [];
  return Object.assign((command, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', -9, 'SIGTERM')); };
    launched.push({ command, args });
    setImmediate(async () => {
      if (command === 'ffprobe') { child.stdout.emit('data', Buffer.from('{"format":{"duration":"100"}}')); child.emit('close', 0); return; }
      try { await onEncode?.(args, child); await writeFile(args.at(-1), Buffer.alloc(32, 1)); child.stdout.emit('data', Buffer.from('out_time_us=50000000\n')); child.emit('close', 0); }
      catch (error) { child.stderr.emit('data', Buffer.from(error.message)); child.emit('error', error); }
    });
    return child;
  }, { launched });
}

async function waitFor(fn) {
  for (let i = 0; i < 100; i++) { const value = fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('condition timed out');
}

test('retains legacy cache filename and builds bounded, correctly mapped output', async t => {
  const spawnImpl = fakeSpawn(); const { ep, transcoder } = await fixture(t, { spawnImpl });
  const legacy = path.join(transcoder.cacheDir, `007-${ep.size}-${Math.round(ep.mtime)}-a1.mp4`); await writeFile(legacy, 'existing');
  assert.equal(await transcoder.cachedFile(ep, 1), legacy);
  const args = buildFfmpegArgs(ep, 1, 'output.mp4');
  assert.deepEqual([args[args.indexOf('-map') + 1], args[args.indexOf('-map', args.indexOf('-map') + 1) + 1]], ['0:v:0', '0:a:1']);
  assert.match(args[args.indexOf('-vf') + 1], /min\(1280,iw\).*min\(720,ih\).*force_original_aspect_ratio=decrease/);
  assert.ok(args.includes('yuv420p')); assert.ok(args.includes('+faststart'));
});

test('cache keys identify the selected stream after sorting and log the fallback once', async t => {
  const warnings = [];
  const { ep, transcoder } = await fixture(t, {
    spawnImpl: fakeSpawn(),
    logger: { warn: (...args) => warnings.push(args), error() {} },
  });
  const russian = { index: 0, streamIndex: 1, language: 'rus' };
  const english = { index: 1, streamIndex: 2, language: 'eng' };
  const fallback = { ...ep, audioLanguage: 'eng', audioFallback: 'rus', audio: [russian] };
  const chosen = { ...ep, audioLanguage: 'eng', audio: [english, russian] };
  const legacy = await transcoder.fileFor(ep, 0);
  const fallbackFile = await transcoder.fileFor(fallback, 0);
  const englishFile = await transcoder.fileFor(chosen, 0);
  assert.notEqual(fallbackFile, englishFile);
  assert.notEqual(legacy, englishFile);
  await writeFile(legacy, 'legacy track');
  await writeFile(fallbackFile, 'Russian track');
  assert.equal(await transcoder.cachedFile(chosen, 0), null);
  assert.equal((await transcoder.prepare(fallback, 0)).status, 'ready');
  assert.equal((await transcoder.prepare(fallback, 0)).status, 'ready');
  assert.deepEqual(warnings, [['audio.preference.fallback', {
    id: ep.id, showId: undefined, requested: 'eng', fallback: 'rus', streamIndex: 1,
  }]]);
  const args = buildFfmpegArgs(chosen, 0, 'out.mp4');
  assert.ok(args.includes('0:a:1'));
  assert.ok(args.includes('-sn'));
});

test('a same-track legacy cache remains playable while the normalized cache is built lazily', async t => {
  const audioNormalization = new AudioNormalization({ enabled: true });
  let resume;
  audioNormalization.measure = () => new Promise(resolve => { resume = resolve; });
  audioNormalization.verifyOutput = async () => {};
  const spawnImpl = fakeSpawn();
  const { ep, transcoder } = await fixture(t, { audioNormalization, spawnImpl });
  const legacy = path.join(transcoder.cacheDir, `${ep.id}-${ep.size}-${Math.round(ep.mtime)}-a0.mp4`);
  await writeFile(legacy, 'previous encode');
  const normalized = await transcoder.fileFor(ep, 0);
  assert.equal(await transcoder.cachedFile(ep, 0), legacy);
  assert.equal((await transcoder.prepare(ep, 0, { priority: 100 })).status, 'ready');
  await waitFor(() => resume);
  assert.equal(await transcoder.cachedFile(ep, 0), legacy);
  assert.equal(await transcoder.cachedFile(ep, 0, { allowLegacy: false }), null);
  resume({ channels: 2, layout: 'stereo', integrated: -20 });
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  assert.equal(await transcoder.cachedFile(ep, 0), normalized);
  assert.equal((await transcoder.prepare(ep, 0)).status, 'ready');
  const encodes = spawnImpl.launched.filter(item => item.command === 'ffmpeg');
  assert.equal(encodes.length, 1);
  assert.match(encodes[0].args[encodes[0].args.indexOf('-af') + 1], /volume=4\.00dB/);
});

test('deduplicates requests and rejects invalid tracks', async t => {
  let release; const spawnImpl = fakeSpawn({ onEncode: () => new Promise(resolve => { release = resolve; }) });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  const first = await transcoder.prepare(ep, 0); const second = await transcoder.prepare(ep, 0);
  assert.equal(first.status, 'encoding'); assert.equal(second.status, 'encoding');
  assert.equal(spawnImpl.launched.filter(x => x.command === 'ffmpeg').length, 1);
  await assert.rejects(transcoder.prepare(ep, 2), RangeError);
  release(); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
});

test('prioritizes current requests over queued prefetch', async t => {
  let release; const order = [];
  const spawnImpl = fakeSpawn({ onEncode: async args => { order.push(args.at(-1)); if (order.length === 1) await new Promise(resolve => { release = resolve; }); } });
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  await transcoder.prepare(ep, 0, { priority: 0 });
  await waitFor(() => release);
  await transcoder.prepare({ ...ep, id: '008' }, 0, { priority: -1 });
  await transcoder.prepare({ ...ep, id: '009' }, 0, { priority: 10 });
  release(); await waitFor(() => order.length === 3 && transcoder.active.size === 0);
  assert.match(order[1], /009-/); assert.match(order[2], /008-/);
});

test('retries once after spawn failure and exposes terminal failure', async t => {
  let ffmpegCalls = 0;
  const spawnImpl = (command, args) => {
    if (command === 'ffprobe') { const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); setImmediate(() => { child.stdout.emit('data', Buffer.from('{"format":{"duration":"100"}}')); child.emit('close', 0); }); return child; }
    ffmpegCalls++; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    setImmediate(() => child.emit('error', new Error('spawn failure'))); return child;
  };
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error');
  assert.equal(transcoder.jobs.get('007/0').attempts, 1); assert.equal(ffmpegCalls, 1);
  const retry = await transcoder.retry(ep, 0);
  assert.ok(['queued', 'encoding'].includes(retry.status));
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error' && ffmpegCalls === 2);
  assert.equal(transcoder.jobs.get('007/0').attempts, 2);
  await assert.rejects(transcoder.retry(ep, 0), /Retry limit/);
});

test('cleans owned partials at startup and keeps pinned cache entries during eviction', async t => {
  const spawnImpl = fakeSpawn(); const { root, ep, transcoder } = await fixture(t, { spawnImpl, maxBytes: 20 });
  await writeFile(path.join(transcoder.cacheDir, '.007-1-1-a0.deadbeef.partial.mp4'), 'partial');
  await writeFile(path.join(transcoder.cacheDir, 'unrelated.partial.mp4'), 'keep');
  await transcoder.init();
  await writeFile(path.join(transcoder.cacheDir, '007-11-1000-a0.mp4'), Buffer.alloc(16));
  await writeFile(path.join(transcoder.cacheDir, '008-11-1000-a0.mp4'), Buffer.alloc(16));
  transcoder.setProtectedKeys(['007/0']);
  await transcoder.trimCache(null);
  assert.ok(await stat(path.join(transcoder.cacheDir, '007-11-1000-a0.mp4')));
  await assert.rejects(stat(path.join(transcoder.cacheDir, '008-11-1000-a0.mp4')));
  assert.equal((await readFile(path.join(transcoder.cacheDir, 'unrelated.partial.mp4'), 'utf8')), 'keep');
});

test('maps external audio and includes its fingerprint in the cache identity', async t => {
  const spawnImpl = fakeSpawn(); const { root, ep, transcoder } = await fixture(t, { spawnImpl });
  const mka = path.join(root, 'track.mka'); await writeFile(mka, 'audio');
  ep.audio = [{}, { language: 'en', externalFile: mka }];
  const a = await transcoder.fileFor(ep, 1);
  const args = buildFfmpegArgs(ep, 1, 'out.mp4');
  assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-vf')), ['-i', ep.file, '-i', mka, '-map', '0:v:0', '-map', '1:a:0']);
  const future = new Date(Date.now() + 10000); await utimes(mka, future, future);
  assert.notEqual(await transcoder.fileFor(ep, 1), a);
});

test('stream pin releases are independent and idempotent', async t => {
  const { ep, transcoder } = await fixture(t, { maxBytes: 10 });
  transcoder.setProtectedKeys(['007/0']);
  const releaseA = transcoder.pin(ep, 0), releaseB = transcoder.pin(ep, 0);
  releaseA(); releaseA();
  assert.equal(transcoder.streamPins.get('007/0'), 1);
  const f1 = path.join(transcoder.cacheDir, `007-${ep.size}-${Math.round(ep.mtime)}-a0.mp4`);
  const f2 = path.join(transcoder.cacheDir, `008-${ep.size}-${Math.round(ep.mtime)}-a0.mp4`);
  await writeFile(f1, Buffer.alloc(16)); await writeFile(f2, Buffer.alloc(16));
  await transcoder.trimCache(null);
  assert.ok(await stat(f1)); releaseB();
  transcoder.setProtectedKeys([]);
  await transcoder.scheduleTrim();
  await assert.rejects(stat(f1), { code: 'ENOENT' });
});

test('a job evicted from cache is recreated on prepare', async t => {
  const spawnImpl = fakeSpawn(); const { ep, transcoder } = await fixture(t, { spawnImpl, maxBytes: 20 });
  const first = await transcoder.prepare(ep, 0);
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  const file = await transcoder.cachedFile(ep, 0); assert.ok(file);
  await writeFile(path.join(transcoder.cacheDir, `008-${ep.size}-${Math.round(ep.mtime)}-a0.mp4`), Buffer.alloc(100));
  await transcoder.trimCache(null);
  assert.equal(transcoder.jobs.has('007/0'), false);
  const next = await transcoder.prepare(ep, 0);
  assert.ok(['queued', 'encoding'].includes(next.status));
  await waitFor(() => transcoder.jobs.get('007/0')?.status === 'ready');
  assert.notEqual(first.status, 'error');
});

test('repeated prepare cannot reset the retry budget', async t => {
  const spawnImpl = (command) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    setImmediate(() => command === 'ffprobe' ? (child.stdout.emit('data', Buffer.from('{"format":{"duration":"100"}}')), child.emit('close', 0)) : child.emit('error', new Error('spawn failure')));
    return child;
  };
  const { ep, transcoder } = await fixture(t, { spawnImpl });
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error');
  await new Promise(resolve => setTimeout(resolve, 3010));
  await transcoder.prepare(ep, 0); await waitFor(() => transcoder.jobs.get('007/0')?.status === 'error' && transcoder.jobs.get('007/0')?.attempts === 2);
  await new Promise(resolve => setTimeout(resolve, 3010));
  const blocked = await transcoder.prepare(ep, 0);
  assert.equal(blocked.status, 'error'); assert.equal(transcoder.jobs.get('007/0').attempts, 2);
});

test('failed retry fingerprint leaves the job in a retryable error state', async t => {
  const spawnImpl = fakeSpawn({ onEncode: () => { throw new Error('temporary encode failure'); } });
  const { root, ep, transcoder } = await fixture(t, { spawnImpl });
  const sidecar = path.join(root, 'track.mka'); await writeFile(sidecar, 'audio');
  ep.audio = [{ index: 0 }, { index: 1, externalFile: sidecar }];
  await transcoder.prepare(ep, 1);
  await waitFor(() => transcoder.jobs.get('007/1')?.status === 'error');
  const job = transcoder.jobs.get('007/1'); job.attempts = 1;
  await rm(sidecar);
  await assert.rejects(transcoder.retry(ep, 1), { code: 'ENOENT' });
  assert.equal(job.status, 'error');
  assert.ok(!transcoder.queue.some(queued => queued.key === '007/1'));
});

test('failed retry fingerprint does not evict a queued job from a full queue', async t => {
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const spawnImpl=fakeSpawn({onEncode:async args=>{if(args.at(-1).includes('008-'))await gate;}});
  const {ep,transcoder}=await fixture(t,{spawnImpl});transcoder.maxQueue=1;
  const failedEp={...ep,audio:[{index:0},{index:1,externalFile:path.join(path.dirname(ep.file),'missing.mka')}]};
  const failed={ep:failedEp,track:1,key:'007/1',file:'',stamp:'',status:'error',progress:0,attempts:1,priority:100};
  transcoder.jobs.set(failed.key,failed);
  const activeEp={...ep,id:'008'},queuedEp={...ep,id:'009'};
  await transcoder.prepare(activeEp,0,{priority:20});await waitFor(()=>transcoder.jobs.get('008/0')?.status==='encoding');
  await transcoder.prepare(queuedEp,0,{priority:-10});assert.deepEqual(transcoder.queue.map(job=>job.key),['009/0']);
  await assert.rejects(transcoder.retry(failedEp,1),{code:'ENOENT'});
  assert.deepEqual(transcoder.queue.map(job=>job.key),['009/0']);assert.equal(transcoder.jobs.get('009/0')?.status,'queued');assert.equal(failed.status,'error');
  release();await waitFor(()=>transcoder.jobs.get('008/0')?.status==='ready');await waitFor(()=>transcoder.jobs.get('009/0')?.status==='ready');
});

test('concurrent retries enqueue a failed job at most once', async t => {
  const spawnImpl=fakeSpawn();const {ep,transcoder}=await fixture(t,{spawnImpl});
  const job={ep,track:0,key:'007/0',file:'',stamp:'',status:'error',progress:0,attempts:1,priority:0};transcoder.jobs.set(job.key,job);
  const fingerprint=transcoder.externalFingerprint.bind(transcoder);let arrivals=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  transcoder.externalFingerprint=async(...args)=>{if(++arrivals===2)release();await gate;return fingerprint(...args);};
  const results=await Promise.allSettled([transcoder.retry(ep,0),transcoder.retry(ep,0)]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results.filter(result=>result.status==='rejected').length,1);
  assert.equal(transcoder.queue.filter(item=>item.key==='007/0').length+Number(transcoder.active.has('007/0')),1);
  await waitFor(()=>transcoder.jobs.get('007/0')?.status==='ready');
  assert.equal(spawnImpl.launched.filter(item=>item.command==='ffmpeg').length,1);
});

test('uses original audio index after track sorting and includes nostdin', async () => {
  const ep = { id: '010', file: 'episode.avi', size: 1, mtime: 1, audioTracks: 2, audio: [{ index: 1 }, { index: 0 }] };
  const args = buildFfmpegArgs(ep, 0, 'out.mp4');
  assert.deepEqual(args.slice(0, 4), ['-hide_banner', '-nostdin', '-loglevel', 'error']);
  assert.equal(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1], '0:a:1');
});
