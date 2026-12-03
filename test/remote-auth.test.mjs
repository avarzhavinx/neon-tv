import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRemoteAuth } from '../lib/remote-auth.mjs';

function request(ip = '192.0.2.42', cookie = '') {
  return { headers: { cookie }, socket: { remoteAddress: ip } };
}
function response() {
  return { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
}

test('remote pairing issues a 30-day strict HttpOnly cookie and stores only hashes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'remote-auth.json');
  let now = 100_000;
  const auth = createRemoteAuth({ stateFile, now: () => now, pin: '123456' });
  await auth.init();
  const res = response();
  const result = await auth.pair('123456', request(), res);
  assert.equal(result.paired, true);
  assert.equal(result.expiresAt, now + 30 * 24 * 60 * 60 * 1000);
  assert.match(res.headers['Set-Cookie'], /^neon_remote=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/);
  const cookie = res.headers['Set-Cookie'].match(/neon_remote=([a-f0-9]{64})/)[1];
  assert.equal(auth.authorize(request('192.0.2.42', `neon_remote=${cookie}`)).expiresAt, result.expiresAt);
  const saved = await readFile(stateFile, 'utf8');
  const parsed = JSON.parse(saved, (_key, value) => {
    assert.notEqual(value, '123456');
    assert.notEqual(value, cookie);
    return value;
  });
  assert.match(parsed.pinHash, /^[a-f0-9]{64}$/);
  assert.match(parsed.sessions[0].tokenHash, /^[a-f0-9]{64}$/);
  const restarted = createRemoteAuth({ stateFile, now: () => now, pin: '888222' });
  await restarted.init();
  assert.equal(restarted.authorize(request('192.0.2.42', `neon_remote=${cookie}`)).expiresAt, result.expiresAt);
  now += 30 * 24 * 60 * 60 * 1000;
  assert.throws(() => restarted.authorize(request('192.0.2.42', `neon_remote=${cookie}`)), { code: 'REMOTE_SESSION_EXPIRED' });
});

test('remote pairing limits each peer to five failed attempts per ten minutes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 500_000;
  const auth = createRemoteAuth({ stateFile: path.join(dir, 'remote-auth.json'), now: () => now, pin: '654321' });
  await auth.init();
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(auth.pair('000000', request(), response()), { code: 'PAIR_PIN_INVALID', status: 403 });
  }
  await assert.rejects(auth.pair('654321', request(), response()), { code: 'PAIR_RATE_LIMIT', status: 429 });
  now += 10 * 60 * 1000 + 1;
  assert.equal((await auth.pair('654321', request(), response())).paired, true);
});

test('remote pairing serializes simultaneous attempts and retains each failure', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'remote-auth.json');
  const auth = createRemoteAuth({ stateFile, pin: '111222' });
  await auth.init();
  const outcomes = await Promise.allSettled(Array.from({ length: 6 }, () => auth.pair('000000', request(), response())));
  assert.equal(outcomes.filter(item => item.status === 'rejected' && item.reason.code === 'PAIR_PIN_INVALID').length, 5);
  assert.equal(outcomes.filter(item => item.status === 'rejected' && item.reason.code === 'PAIR_RATE_LIMIT').length, 1);
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.attempts['192.0.2.42'].count, 5);
});

test('a global budget throttles failed PIN attempts across all peers', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-global-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = createRemoteAuth({ stateFile: path.join(dir, 'remote-auth.json'), pin: '111222', maxGlobalAttempts: 3 });
  await auth.init();
  for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
    await assert.rejects(auth.pair('000000', request(ip), response()), { code: 'PAIR_PIN_INVALID', status: 403 });
  }
  await assert.rejects(auth.pair('000000', request('203.0.113.4'), response()), { code: 'PAIR_RATE_LIMIT', status: 429 });
});

test('expired attempt records are purged and the peer budget resets', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-purge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'remote-auth.json');
  let now = 500_000;
  const auth = createRemoteAuth({ stateFile, now: () => now, pin: '654321' });
  await auth.init();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(auth.pair('000000', request(), response()), { code: 'PAIR_PIN_INVALID', status: 403 });
  }
  now += 10 * 60 * 1000 + 1;
  await assert.rejects(auth.pair('000000', request(), response()), { code: 'PAIR_PIN_INVALID', status: 403 });
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.attempts['192.0.2.42'].count, 1);
});

test('the number of active sessions is capped', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-sessions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'remote-auth.json');
  const auth = createRemoteAuth({ stateFile, pin: '111222', maxSessions: 2 });
  await auth.init();
  const cookies = [];
  for (let i = 0; i < 3; i++) {
    const res = response();
    await auth.pair('111222', request(), res);
    cookies.push(res.headers['Set-Cookie'].match(/neon_remote=([a-f0-9]{64})/)[1]);
  }
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.sessions.length, 2);
  assert.throws(() => auth.authorize(request('192.0.2.42', `neon_remote=${cookies[0]}`)), { code: 'REMOTE_SESSION_EXPIRED' });
  assert.ok(auth.authorize(request('192.0.2.42', `neon_remote=${cookies[2]}`)).expiresAt);
});
