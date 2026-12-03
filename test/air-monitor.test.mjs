import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAirMonitor, STATUS, parseMeanVolume } from '../lib/air-monitor.mjs';

const GB = 1024 ** 3;
const SEGMENT = '0123456789abcdef-000123.ts';

function fakeSpawn({ probe, volume, probeCode = 0, volumeCode = 0 } = {}) {
  const launched = [];
  return Object.assign((command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', -9, 'SIGTERM')); };
    launched.push({ command, args });
    setImmediate(() => {
      if (command === 'ffprobe') {
        if (probeCode !== 0) { child.emit('close', probeCode); return; }
        child.stdout.emit('data', Buffer.from(JSON.stringify(probe ?? { streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] })));
        child.emit('close', 0);
      } else {
        child.stderr.emit('data', Buffer.from(volume ?? '[Parsed_volumedetect_0] mean_volume: -20.0 dB'));
        child.emit('close', volumeCode);
      }
    });
    return child;
  }, { launched });
}

function baseFakes(overrides = {}) {
  return {
    channel: { getSchedule: async () => ({ now: 1000, phase: 'episode', current: { id: '001', start: 0, end: 60000 }, upcoming: [{ id: '002', start: 60000, end: 120000 }] }) },
    view: { findReady: async () => ({ id: '002', file: '/x.mp4', size: 1, mtime: 1, duration: 60, audioTracks: 1 }) },
    transcoder: { cachedFile: async () => '/cached.mp4', publicStatus: () => ({ jobs: [] }) },
    live: { status: () => ({ ready: true, state: 'ready', segments: 3, lastSegmentAt: 1000 }) },
    liveDir: 'X:\\live',
    cast: { status: () => ({ enabled: false, active: false, device: null }) },
    config: { airMonitor: { enabled: true } },
    ffmpeg: 'ffmpeg', ffprobe: 'ffprobe',
    now: () => 1000,
    readDirImpl: async () => [SEGMENT],
    statImpl: async () => ({ mtimeMs: 1000 }),
    ...overrides,
  };
}

test('parseMeanVolume reads the volumedetect mean value from stderr', () => {
  assert.equal(parseMeanVolume('[Parsed_volumedetect_0] mean_volume: -42.3 dB'), -42.3);
  assert.equal(parseMeanVolume('mean_volume: -61 dB\nmax_volume: 0 dB'), -61);
  assert.equal(parseMeanVolume('no match'), null);
  assert.equal(parseMeanVolume(null), null);
});

test('schedule check is ok when the current programme and a ready next transcode exist', async () => {
  const monitor = createAirMonitor(baseFakes());
  const result = await monitor.runNow();
  assert.equal(result.checks[0].status, STATUS.OK);
  assert.equal(result.status, STATUS.FAIL, 'overall reflects the (disabled) live check in this fixture');
  await monitor.close();
});

test('schedule check warns when the next transcode is missing and not warming', async () => {
  const monitor = createAirMonitor(baseFakes({
    transcoder: { cachedFile: async () => null, publicStatus: () => ({ jobs: [{ id: '999', track: 0, status: 'queued' }] }) },
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[0].status, STATUS.WARN);
  await monitor.close();
});

test('schedule check reports a warming next episode as ok', async () => {
  const monitor = createAirMonitor(baseFakes({
    view: { findReady: async () => null },
    transcoder: { cachedFile: async () => null, publicStatus: () => ({ jobs: [{ id: '002', track: 0, status: 'encoding' }] }) },
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[0].status, STATUS.OK);
  assert.equal(result.checks[0].detail.nextWarming, true);
  await monitor.close();
});

test('schedule check fails when there is no current programme', async () => {
  const monitor = createAirMonitor(baseFakes({
    channel: { getSchedule: async () => ({ now: 1000, phase: 'bumper', current: null, upcoming: [{ id: '002', start: 0, end: 1 }] }) },
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[0].status, STATUS.FAIL);
  await monitor.close();
});

test('live check is ok with a fresh segment that has video and audio', async () => {
  const monitor = createAirMonitor(baseFakes({ spawnImpl: fakeSpawn() }));
  const result = await monitor.runNow();
  const live = result.checks[1];
  assert.equal(live.status, STATUS.OK);
  assert.equal(live.detail.segment, SEGMENT);
  await monitor.close();
});

test('live check fails when the stream is not ready', async () => {
  const monitor = createAirMonitor(baseFakes({
    live: { status: () => ({ ready: false, state: 'idle', segments: 0, lastSegmentAt: null }) },
    spawnImpl: fakeSpawn(),
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.FAIL);
  await monitor.close();
});

test('live check fails when the latest segment is older than 30 seconds', async () => {
  const monitor = createAirMonitor(baseFakes({
    live: { status: () => ({ ready: true, state: 'ready', segments: 3, lastSegmentAt: 1000 - 31000 }) },
    spawnImpl: fakeSpawn(),
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.FAIL);
  await monitor.close();
});

test('live check fails when ffprobe reports a missing stream', async () => {
  const monitor = createAirMonitor(baseFakes({ spawnImpl: fakeSpawn({ probe: { streams: [{ codec_type: 'video' }] } }) }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.FAIL);
  await monitor.close();
});

test('live check warns when the segment is silent', async () => {
  const monitor = createAirMonitor(baseFakes({ spawnImpl: fakeSpawn({ volume: '[Parsed_volumedetect_0] mean_volume: -60.0 dB' }) }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.WARN);
  await monitor.close();
});

test('live check warns for a slate during the startup and transition grace', async () => {
  const monitor = createAirMonitor(baseFakes({
    live: { status: () => ({ ready: true, state: 'ready', segments: 3, lastSegmentAt: 1000, slate: true }) },
    spawnImpl: fakeSpawn(),
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.WARN);
  assert.equal(result.checks[1].detail.slate, true);
  await monitor.close();
});

test('live check fails when the fresh HLS window has stayed on slate for a minute', async () => {
  const names = ['a', 'b', 'c', 'd'].map((_, index) => `${String(index).repeat(16)}-${String(index).padStart(6, '0')}.ts`);
  const monitor = createAirMonitor(baseFakes({
    live: { status: () => ({ ready: true, state: 'ready', segments: 4, lastSegmentAt: 1000, slate: true }), isSlate: () => true },
    readDirImpl: async () => names,
    statImpl: async file => ({ mtimeMs: 1000 - (names.indexOf(path.basename(file)) * 20_000) }),
    spawnImpl: fakeSpawn(),
  }));
  const result = await monitor.runNow();
  assert.equal(result.checks[1].status, STATUS.FAIL);
  assert.equal(result.checks[1].detail.slateDurationMs, 60_000);
  await monitor.close();
});

test('live check fails when FFmpeg exits unsuccessfully or omits mean volume', async () => {
  for (const spawnImpl of [fakeSpawn({ volumeCode: 1 }), fakeSpawn({ volume: '' })]) {
    const monitor = createAirMonitor(baseFakes({ spawnImpl }));
    const result = await monitor.runNow();
    assert.equal(result.checks[1].status, STATUS.FAIL);
    await monitor.close();
  }
});

test('cast check skips when casting is disabled and reports active and inactive states', async () => {
  const skipped = createAirMonitor(baseFakes({ cast: { status: () => ({ enabled: false }) } }));
  assert.equal((await skipped.runNow()).checks[2].status, STATUS.SKIP);
  await skipped.close();

  const playing = createAirMonitor(baseFakes({ cast: { status: () => ({ enabled: true, active: true, device: { name: 'TV' }, playerState: 'PLAYING' }), refresh: async () => ({ enabled: true, active: true, device: { name: 'TV' }, playerState: 'PLAYING' }) } }));
  assert.equal((await playing.runNow()).checks[2].status, STATUS.OK);
  await playing.close();

  const idle = createAirMonitor(baseFakes({ cast: { status: () => ({ enabled: true, active: false, device: null, busy: false }) } }));
  assert.equal((await idle.runNow()).checks[2].status, STATUS.FAIL);
  await idle.close();
});

test('disk check maps free space to ok, warn and fail', async () => {
  const blocks = gb => Math.floor((gb * GB) / 4096);
  const statfs = freeGb => async () => ({ bsize: 4096, bavail: blocks(freeGb) });

  const ok = createAirMonitor(baseFakes({ diskPaths: ['C:\\'], statfsImpl: statfs(200) }));
  assert.equal((await ok.runNow()).checks[3].status, STATUS.OK);
  await ok.close();

  const warn = createAirMonitor(baseFakes({ diskPaths: ['C:\\'], statfsImpl: statfs(10) }));
  assert.equal((await warn.runNow()).checks[3].status, STATUS.WARN);
  await warn.close();

  const fail = createAirMonitor(baseFakes({ diskPaths: ['C:\\'], statfsImpl: statfs(2) }));
  assert.equal((await fail.runNow()).checks[3].status, STATUS.FAIL);
  await fail.close();
});

test('jsonl rotation keeps only the last N lines', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-air-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const monitor = createAirMonitor(baseFakes({
    stateRoot: root,
    live: { status: () => ({ ready: false, state: 'idle', segments: 0, lastSegmentAt: null }) },
    diskPaths: [],
    manualRateLimitMs: 0,
    keepLines: 5,
  }));
  for (let i = 0; i < 9; i++) await monitor.runNow();
  await monitor.close();
  const lines = (await readFile(path.join(root, 'data', 'logs', 'air-check.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 5);
  assert.ok(lines.every(line => line.startsWith('{"time":')));
});

test('runNow is rate-limited to once per minute', async () => {
  const clock = { v: 0 };
  const monitor = createAirMonitor(baseFakes({ now: () => clock.v, manualRateLimitMs: 60000 }));
  await monitor.runNow();
  await assert.rejects(() => monitor.runNow(), error => error.code === 'RATE_LIMITED');
  clock.v = 60000;
  await monitor.runNow();
  await monitor.close();
});

test('runNow throws DISABLED when airMonitor is off', async () => {
  const monitor = createAirMonitor(baseFakes({ config: { airMonitor: { enabled: false } } }));
  await assert.rejects(() => monitor.runNow(), error => error.code === 'DISABLED');
  await monitor.close();
});

test('scheduled and manual starts share a single tracked run', async () => {
  let scheduleCalls = 0;
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const monitor = createAirMonitor(baseFakes({
    initialDelayMs: 0,
    channel: { getSchedule: async () => { scheduleCalls++; await gate; return { current: { id: '1' }, upcoming: [] }; } },
  }));
  monitor.start();
  await new Promise(resolve => setTimeout(resolve, 10));
  const manual = monitor.runNow();
  assert.equal(scheduleCalls, 1);
  unblock();
  await manual;
  await monitor.close();
  assert.equal(scheduleCalls, 1);
});

test('close aborts the active FFmpeg child and waits for it to exit', async () => {
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const successfulProbe = fakeSpawn();
  const spawnImpl = (command, args) => {
    if (command === 'ffprobe') return successfulProbe(command, args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    notifyStarted(child);
    return child;
  };
  const monitor = createAirMonitor(baseFakes({ spawnImpl }));
  const checking = monitor.runNow();
  const child = await started;
  let closed = false;
  const closing = monitor.close().then(() => { closed = true; });
  assert.equal(child.killed, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  child.emit('close', null, 'SIGTERM');
  await Promise.all([checking, closing]);
  assert.equal(monitor.publicStatus().last, null);
});
