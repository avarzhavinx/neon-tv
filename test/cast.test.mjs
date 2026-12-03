import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CAST_CONNECTION, CAST_HEARTBEAT, CAST_MEDIA, CAST_RECEIVER, DEFAULT_MEDIA_RECEIVER, IDLE_RECEIVER_APPS,
  CastChannel, decodeCast, encodeCast, inspectCast, sendCast, setCastVolume,
} from '../lib/cast-v2.mjs';
import { createCastControl } from '../lib/cast-control.mjs';

test('CastV2 frames reassemble and answer receiver heartbeats during a request', async () => {
  class MockSocket extends EventEmitter {
    output = [];
    write(frame) { this.output.push(decodeCast(frame.subarray(4))); }
    destroy() { this.emit('close'); }
  }
  const socket = new MockSocket();
  const channel = new CastChannel(socket);
  const pending = channel.request('receiver-0', CAST_RECEIVER, { type: 'GET_STATUS' });
  assert.equal(socket.output[0].payload.requestId, 1);
  const ping = encodeCast('receiver-0', channel.id, CAST_HEARTBEAT, { type: 'PING' });
  const reply = encodeCast('receiver-0', channel.id, CAST_RECEIVER,
    { type: 'RECEIVER_STATUS', requestId: 1, status: { volume: { level: 0.6 } } });
  assert.equal(reply.readUInt32BE(), reply.length - 4);
  socket.emit('data', ping.subarray(0, 3));
  socket.emit('data', Buffer.concat([ping.subarray(3), reply]));
  assert.equal(socket.output[1].payload.type, 'PONG');
  assert.equal((await pending).type, 'RECEIVER_STATUS');
  channel.close();
});

test('Cast starts Default Media Receiver with live HLS and stops only the NEON session', async () => {
  const calls = [];
  const url = 'http://192.0.2.105:8787/live/neon.m3u8';
  const app = { appId: DEFAULT_MEDIA_RECEIVER, sessionId: 'session', transportId: 'app' };
  let loaded = false;
  const channel = {
    send(...args) { calls.push(args); },
    async request(target, ns, body) {
      calls.push([target, ns, body]);
      if (ns === CAST_RECEIVER && body.type === 'GET_STATUS') return { type: 'RECEIVER_STATUS', status: { applications: loaded ? [app] : [] } };
      if (body.type === 'LAUNCH') return { type: 'RECEIVER_STATUS', status: { applications: [app] } };
      if (body.type === 'GET_STATUS') {
        return { type: 'MEDIA_STATUS', status: loaded ? [
          { mediaSessionId: 2, playerState: 'PLAYING', media: { contentId: 'https://other.invalid/live.m3u8' } },
          { mediaSessionId: 3, playerState: 'PLAYING', media: { contentId: url } },
        ] : [] };
      }
      if (body.type === 'LOAD') {
        loaded = true;
        return { type: 'MEDIA_STATUS', status: [{ playerState: 'BUFFERING' }] };
      }
      return { type: 'MEDIA_STATUS', status: [] };
    },
    close() { calls.push(['close']); },
  };
  const options = { url, logo: url.replace('neon.m3u8', 'logo.png'), open: async () => channel };
  assert.equal(await sendCast({}, { ...options, action: 'start' }), true);
  assert.deepEqual(calls[0], ['receiver-0', CAST_CONNECTION, { type: 'CONNECT', connType: 0 }]);
  assert.deepEqual(calls[2], ['receiver-0', CAST_RECEIVER, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER }]);
  const [, namespace, request] = calls.find(([, , item]) => item.type === 'LOAD');
  assert.equal(namespace, CAST_MEDIA);
  assert.equal(request.type, 'LOAD');
  assert.equal(request.media.contentId, url);
  assert.equal(request.media.contentType, 'application/x-mpegURL');
  assert.equal(request.media.streamType, 'LIVE');
  assert.deepEqual(calls.at(-1), ['close']);
  assert.equal(await sendCast({}, { ...options, action: 'stop' }), false);
  assert.deepEqual(calls.at(-2), ['app', CAST_MEDIA, { type: 'STOP', mediaSessionId: 3 }]);
});

test('Cast start refuses to launch over another app or replace a foreign stream', async () => {
  const url = 'http://192.0.2.105:8787/live/neon.m3u8';
  const calls = [];
  const app = { appId: DEFAULT_MEDIA_RECEIVER, sessionId: 'session', transportId: 'app' };
  const channel = {
    send(...args) { calls.push(args); },
    async request(target, ns, body) {
      calls.push([target, ns, body]);
      if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'OTHER_APP', transportId: 'other' }] } };
      if (body.type === 'GET_STATUS') return { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING', media: { contentId: 'https://foreign.invalid/live.m3u8' } }] };
      return { type: 'MEDIA_STATUS', status: [] };
    },
    close() {},
  };
  await assert.rejects(sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel }), /другое приложение/);
  assert.equal(calls.some(call => call[2]?.type === 'LAUNCH' || call[2]?.type === 'LOAD'), false);

  calls.length = 0;
  channel.request = async (target, ns, body) => {
    calls.push([target, ns, body]);
    if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [app] } };
    if (body.type === 'GET_STATUS') return { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING', media: { contentId: 'https://foreign.invalid/live.m3u8' } }] };
    return { type: 'MEDIA_STATUS', status: [] };
  };
  await assert.rejects(sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel }), /другой или неизвестный поток/);
  assert.equal(calls.some(call => call[2]?.type === 'LOAD'), false);

  channel.request = async (_target, ns) => ns === CAST_RECEIVER
    ? { type: 'RECEIVER_STATUS', status: { applications: [app, { appId: 'OTHER_APP', transportId: 'other' }] } }
    : assert.fail('a receiver with another active app must not be loaded');
  await assert.rejects(sendCast({}, { action: 'start', url, forceReload: true, open: async () => channel }), /другое приложение/);
});

test('Cast start treats the Backdrop screensaver as idle and launches the receiver', async () => {
  assert.ok(IDLE_RECEIVER_APPS.has('E8C28D3C'));
  const url = 'http://192.0.2.105:8787/live/neon.m3u8';
  const calls = [];
  const backdrop = { appId: 'E8C28D3C', displayName: 'Backdrop', transportId: 'backdrop' };
  const app = { appId: DEFAULT_MEDIA_RECEIVER, sessionId: 'session', transportId: 'app' };
  const channel = {
    send(...args) { calls.push(args); },
    async request(target, ns, body) {
      calls.push([target, ns, body]);
      if (ns === CAST_RECEIVER && body.type === 'GET_STATUS') return { type: 'RECEIVER_STATUS', status: { applications: [backdrop] } };
      if (body.type === 'LAUNCH') return { type: 'RECEIVER_STATUS', status: { applications: [app] } };
      if (body.type === 'GET_STATUS') return { type: 'MEDIA_STATUS', status: [] };
      if (body.type === 'LOAD') return { type: 'MEDIA_STATUS', status: [{ playerState: 'BUFFERING' }] };
      return { type: 'MEDIA_STATUS', status: [] };
    },
    close() {},
  };
  assert.equal(await sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel }), true);
  assert.ok(calls.some(call => call[2]?.type === 'LAUNCH'), 'LAUNCH must be sent when only Backdrop is running');
  assert.ok(calls.some(call => call[2]?.type === 'LOAD'), 'LOAD must proceed after launching over Backdrop');
});

test('Cast start still refuses a real app even when Backdrop is also running', async () => {
  const url = 'http://192.0.2.105:8787/live/neon.m3u8';
  const backdrop = { appId: 'E8C28D3C', displayName: 'Backdrop', transportId: 'backdrop' };
  const youtube = { appId: 'YouTube', displayName: 'YouTube', transportId: 'tube' };
  const channel = {
    send() {},
    async request(target, ns) {
      if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [backdrop, youtube] } };
      return assert.fail('a busy receiver must not be loaded');
    },
    close() {},
  };
  await assert.rejects(sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel }), /другое приложение/);

  channel.request = async (target, ns) => ns === CAST_RECEIVER
    ? { type: 'RECEIVER_STATUS', status: { applications: [youtube] } }
    : assert.fail('YouTube alone must still be refused');
  await assert.rejects(sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel }), /другое приложение/);
});

test('Cast start retries LOAD once when the first reply is not playing', async () => {
  const url = 'http://192.0.2.105:8787/live/neon.m3u8';
  const app = { appId: DEFAULT_MEDIA_RECEIVER, sessionId: 'session', transportId: 'app' };
  let loads = 0, delays = 0;
  const channel = {
    send() {},
    async request(target, ns, body) {
      if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [app] } };
      if (body.type === 'GET_STATUS') return { type: 'MEDIA_STATUS', status: [] };
      if (body.type === 'LOAD') {
        loads++;
        return loads === 1
          ? { type: 'MEDIA_STATUS', status: [{ playerState: 'IDLE' }] }
          : { type: 'MEDIA_STATUS', status: [{ playerState: 'BUFFERING' }] };
      }
      return { type: 'MEDIA_STATUS', status: [] };
    },
    close() {},
  };
  const delay = async () => { delays++; };
  assert.equal(await sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel, delay }), true);
  assert.equal(loads, 2);
  assert.equal(delays, 1);

  loads = 0; delays = 0;
  channel.request = async (target, ns, body) => {
    if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [app] } };
    if (body.type === 'GET_STATUS') return { type: 'MEDIA_STATUS', status: [] };
    if (body.type === 'LOAD') { loads++; return { type: 'MEDIA_STATUS', status: [{ playerState: 'IDLE' }] }; }
    return { type: 'MEDIA_STATUS', status: [] };
  };
  await assert.rejects(sendCast({}, { action: 'start', url, logo: url + '.png', open: async () => channel, delay }), /не загрузил эфир/);
  assert.equal(loads, 2);
  assert.equal(delays, 1);
});

test('Cast status reads media state and does not connect to another receiver app', async () => {
  const device = { ip: '192.0.2.23', name: 'Living Room TV' };
  const calls = [];
  const channel = {
    send(...args) { calls.push(args); },
    async request(target, ns, body) {
      calls.push([target, ns, body]);
      if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [{ appId: DEFAULT_MEDIA_RECEIVER, displayName: 'Default Media Receiver', transportId: 'app' }] } };
      return { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING', currentTime: 41.5, mediaSessionId: 9, media: { contentId: 'http://tv/live.m3u8' } }] };
    },
    close() {},
  };
  const status = await inspectCast(device, { open: async () => channel });
  assert.deepEqual(status, {
    device, appId: DEFAULT_MEDIA_RECEIVER, appName: 'Default Media Receiver',
    playerState: 'PLAYING', currentTime: 41.5, mediaSessionId: 9, idleReason: null,
    volumeLevel: null, muted: null,
    contentId: 'http://tv/live.m3u8',
  });
  assert.equal(calls.filter(call => call[1] === CAST_MEDIA).length, 1);
  assert.equal(calls.some(call => call[2]?.type === 'LAUNCH' || call[2]?.type === 'LOAD'), false);

  channel.request = async (target, ns) => ns === CAST_RECEIVER
    ? { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'OTHER_APP', displayName: 'Other app', transportId: 'other' }] } }
    : assert.fail('status must not open another app media namespace');
  const other = await inspectCast(device, { open: async () => channel });
  assert.equal(other.appId, 'OTHER_APP');
  assert.equal(other.playerState, null);
});

test('Cast volume uses SET_VOLUME only while the expected NEON media URL is active', async () => {
  const expected = 'http://192.0.2.105:8787/live/neon.m3u8';
  const app = { appId: DEFAULT_MEDIA_RECEIVER, transportId: 'app' };
  const calls = [];
  const channel = {
    send(...args) { calls.push(['send', ...args]); },
    async request(target, ns, body) {
      calls.push([target, ns, body]);
      if (ns === CAST_RECEIVER && body.type === 'GET_STATUS') return { type: 'RECEIVER_STATUS', status: { applications: [app], volume: { level: 0.4, muted: false } } };
      if (ns === CAST_MEDIA) return { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING', media: { contentId: expected } }] };
      if (body.type === 'SET_VOLUME') return { type: 'RECEIVER_STATUS', status: { volume: body.volume } };
      assert.fail(`unexpected CASTV2 request ${body.type}`);
    },
    close() { calls.push(['close']); },
  };
  assert.deepEqual(await setCastVolume({}, 'up', expected, { open: async () => channel }), { level: 0.45, muted: false });
  assert.ok(calls.some(call => call[2]?.type === 'SET_VOLUME' && call[2].volume.level === 0.45));

  calls.length = 0;
  channel.request = async (target, ns, body) => {
    calls.push([target, ns, body]);
    if (ns === CAST_RECEIVER) return { type: 'RECEIVER_STATUS', status: { applications: [app], volume: { level: 0.4, muted: false } } };
    return { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING', media: { contentId: 'https://other.invalid/live.m3u8' } }] };
  };
  await assert.rejects(setCastVolume({}, 'mute', expected, { open: async () => channel }), /другой поток/);
  assert.equal(calls.some(call => call[2]?.type === 'SET_VOLUME'), false);
});

test('Cast recovery is age-gated and never takes over a foreign receiver session', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cast-state.json');
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  const lan = { enabled: true, bind: '0.0.0.0', device: target.ip };
  let clock = 10_000_000;
  let inspected = 0, sent = 0, forceReload = false;
  let observed = { appId: DEFAULT_MEDIA_RECEIVER, playerState: 'PLAYING', contentId: 'https://foreign.invalid/live.m3u8' };
  const inspect = async () => {
    inspected++;
    return observed;
  };
  const control = createCastControl({
    lan, stateFile, now: () => clock, selectDevice: async () => target, inspect,
    send: async (_target, options) => { sent++; forceReload = options.forceReload; return true; },
  });
  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 1000 }));
  await control.recover(8787);
  assert.equal(inspected, 1);
  assert.equal(sent, 0);
  assert.equal(control.status().active, false);
  await assert.rejects(readFile(stateFile, 'utf8'), { code: 'ENOENT' });

  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 6 * 60 * 60 * 1000 - 1 }));
  await control.recover(8787);
  assert.equal(inspected, 1, 'expired recovery state is discarded without querying the receiver');
  observed = { appId: DEFAULT_MEDIA_RECEIVER, playerState: 'PLAYING', contentId: 'http://192.0.2.105:8787/live/neon.m3u8' };
  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 1000 }));
  await control.recover(8787);
  assert.equal(sent, 1);
  assert.equal(forceReload, true, 'a verified NEON stream is reloaded after restart to refresh in-memory HLS');
  assert.equal(control.status().active, true);
  observed = { appId: null, playerState: 'IDLE', contentId: null };
  await control.recover(8787);
  assert.equal(sent, 2);
  assert.equal(forceReload, false, 'an idle receiver starts a fresh session');
  control.close();
  clock++;
});

test('Cast background refresh renews the recovery timestamp while our URL remains active', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cast-state.json');
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  let clock = 20_000_000;
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0' }, stateFile, now: () => clock,
    selectDevice: async () => target,
    send: async () => true,
    inspect: async () => ({ appId: DEFAULT_MEDIA_RECEIVER, playerState: 'PLAYING', contentId: 'http://192.0.2.105:8787/live/neon.m3u8', currentTime: 5 }),
  });
  try {
    await control.command({ action: 'start', device: target.ip }, 8787);
    clock += 7 * 60 * 60 * 1000;
    const status = await control.refresh();
    assert.equal(status.active, true);
    assert.equal(status.playerState, 'PLAYING');
    assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).timestamp, clock);
  } finally { control.close(); }
});

test('Cast start warms the live HLS stream before loading; stop does not', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-warm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  const calls = [];
  const make = () => createCastControl({
    lan: { enabled: true, bind: '0.0.0.0', device: target.ip },
    stateFile: path.join(dir, 'cast-state.json'),
    selectDevice: async () => target,
    send: async (_target, { action }) => { calls.push('send:' + action); return action === 'start'; },
    warmup: async () => { calls.push('warmup'); },
  });
  let control = make();
  await control.command({ action: 'start', device: target.ip }, 8787);
  assert.deepEqual(calls, ['warmup', 'send:start']);
  control.close();

  calls.length = 0;
  control = make();
  await control.command({ action: 'stop', device: target.ip }, 8787);
  assert.deepEqual(calls, ['send:stop']);
  control.close();
});

test('Cast recovery warms the live HLS stream before re-sending start', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-recover-warm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cast-state.json');
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  const clock = 10_000_000;
  const calls = [];
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0', device: target.ip },
    stateFile, now: () => clock,
    selectDevice: async () => target,
    inspect: async () => ({ appId: null, playerState: 'IDLE', contentId: null }),
    send: async () => { calls.push('send'); return true; },
    warmup: async () => { calls.push('warmup'); },
  });
  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 1000 }));
  await control.recover(8787);
  assert.deepEqual(calls, ['warmup', 'send']);
  control.close();
});

test('Cast recovery treats Backdrop as idle and resumes without clearing recovery state', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-backdrop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cast-state.json');
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  const clock = 10_000_000;
  const calls = [];
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0' }, stateFile, now: () => clock,
    selectDevice: async () => target,
    inspect: async () => ({ appId: 'E8C28D3C', appName: 'Backdrop', playerState: null, contentId: null }),
    send: async (_target, options) => { calls.push(options); return true; },
  });
  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 1000 }));
  await control.recover(8787);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'start');
  assert.equal(control.status().active, true);
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).device.ip, target.ip);
  control.close();
});

test('Cast close cancels explicit start after warmup without dispatching LOAD', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-close-start-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  let finishWarmup;
  let notifyWarmupStarted;
  const warmupStarted = new Promise(resolve => { notifyWarmupStarted = resolve; });
  let sendCount = 0;
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0', device: target.ip },
    stateFile: path.join(dir, 'cast-state.json'), selectDevice: async () => target,
    warmup: signal => {
      notifyWarmupStarted();
      assert.equal(signal instanceof AbortSignal, true);
      return new Promise(resolve => { finishWarmup = resolve; });
    },
    send: async () => { sendCount++; return true; },
  });
  const pending = control.command({ action: 'start', device: target.ip }, 8787);
  await warmupStarted;
  control.close();
  await assert.rejects(pending, error => error.status === 503);
  finishWarmup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sendCount, 0);
});

test('Cast close cancels recovery warmup without dispatching a resumed LOAD', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-close-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cast-state.json');
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  const clock = 10_000_000;
  let finishWarmup;
  let notifyWarmupStarted;
  const warmupStarted = new Promise(resolve => { notifyWarmupStarted = resolve; });
  let sendCount = 0;
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0' }, stateFile, now: () => clock,
    selectDevice: async () => target,
    inspect: async () => ({ appId: null, playerState: 'IDLE', contentId: null }),
    warmup: signal => {
      notifyWarmupStarted();
      assert.equal(signal instanceof AbortSignal, true);
      return new Promise(resolve => { finishWarmup = resolve; });
    },
    send: async () => { sendCount++; return true; },
  });
  await writeFile(stateFile, JSON.stringify({ device: { ip: target.ip }, timestamp: clock - 1000 }));
  const pending = control.recover(8787);
  await warmupStarted;
  control.close();
  await pending;
  finishWarmup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sendCount, 0);
  assert.equal(control.status().active, false);
});

test('Cast close cancels the LOAD retry delay before a second LOAD is dispatched', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-cast-close-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = { ip: '192.0.2.23', name: 'Living Room TV', localAddress: '192.0.2.105' };
  let notifyRetryStarted;
  const retryStarted = new Promise(resolve => { notifyRetryStarted = resolve; });
  let loadCount = 0;
  const control = createCastControl({
    lan: { enabled: true, bind: '0.0.0.0', device: target.ip },
    stateFile: path.join(dir, 'cast-state.json'), selectDevice: async () => target,
    send: async (_target, { delay }) => {
      loadCount++;
      notifyRetryStarted();
      await delay(30_000);
      loadCount++;
      return true;
    },
  });
  const pending = control.command({ action: 'start', device: target.ip }, 8787);
  await retryStarted;
  control.close();
  await assert.rejects(pending, error => error.status === 503);
  assert.equal(loadCount, 1, 'the retry is not dispatched after close aborts its delay');
});
