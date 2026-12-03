import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNeonServer } from '../lib/server.mjs';
import { configureLan } from '../lib/lan.mjs';

test('remote admits only configured LAN or tailnet peers, destinations, literal hosts and routes', () => {
  const config = { enabled: true, allowlist: ['192.0.2.0/24', '198.51.100.66/32', '198.51.100.6/32'] };
  const lan = configureLan(config);
  const request = (remoteAddress, localAddress, method = 'POST', host = localAddress + ':8787') => ({
    method, headers: { host }, socket: { remoteAddress, localAddress },
  });
  const pair = req => lan.allowsRemoteRequest(req, '/api/remote/pair', 8787);
  assert.equal(pair(request('192.0.2.20', '192.0.2.105')), true);
  const phone = request('198.51.100.66', '198.51.100.6');
  assert.equal(pair(phone), true);
  assert.equal(pair(request('198.51.100.67', '198.51.100.6')), false);
  assert.equal(pair(request('198.51.100.66', '198.51.100.7')), false);
  assert.equal(pair(request('198.51.100.66', '198.51.100.6', 'POST', 'neon.example:8787')), false);
  assert.equal(pair(request('127.0.0.1', '127.0.0.1')), false);
  assert.equal(pair(request('198.51.100.66', '198.51.100.6', 'GET')), false);
  assert.equal(lan.allowsRemoteRequest(phone, '/api/remote/cast', 8787), true);
  assert.equal(lan.allowsRemoteRequest(phone, '/api/remote/volume', 8787), true);
  assert.equal(lan.allowsRemoteRequest({ ...phone, method: 'GET' }, '/api/remote/status', 8787), true);
  assert.equal(lan.allowsRemoteRequest(phone, '/api/library/scan', 8787), false);
  assert.equal(lan.allowsRemoteRequest({ ...phone, method: 'GET' }, '/api/remote/pairing', 8787), false);
  assert.equal(configureLan({ ...config, enabled: false }).allowsRemoteRequest(phone, '/api/remote/pair', 8787), false);
});

test('remote page and PIN display are local, while phone pairing cannot be bypassed through loopback', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-remote-server-'));
  await mkdir(path.join(root, 'public'), { recursive: true });
  await writeFile(path.join(root, 'public', 'remote.html'), '<!doctype html><title>phone remote</title>');
  await writeFile(path.join(root, 'public', 'remote.js'), 'export {};');
  await writeFile(path.join(root, 'public', 'remote.css'), 'body{}');
  const library = { state: { revision: 1 }, getEpisodes: async () => [], publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' } }), close: async () => {} };
  const channel = { getSchedule: async () => ({ now: Date.now(), current: null, upcoming: [], timeZone: 'Europe/Rome' }), close: async () => {} };
  const transcoder = { close: async () => {}, prepare: async () => {}, setProtectedKeys() {}, publicStatus: () => ({ jobs: [], metrics: {} }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const app = await createNeonServer({
    root,
    config: { port: 0, lan: { enabled: true, bind: '0.0.0.0', allowlist: ['192.0.2.0/24'] } },
    library, channel, transcoder, logger, autoScan: false, autoPlayout: false,
  });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

  const page = await fetch(url + '/remote');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /phone remote/);
  const pairing = await fetch(url + '/api/remote/pairing');
  assert.equal(pairing.status, 200);
  const { pin } = await pairing.json();
  assert.match(pin, /^\d{6}$/);
  const authData = await readFile(path.join(root, 'data', 'remote-auth.json'), 'utf8');
  assert.equal(authData.includes(pin), false);

  const unauthorized = await fetch(url + '/api/remote/status');
  assert.equal(unauthorized.status, 401);
  const bypass = await fetch(url + '/api/remote/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }),
  });
  assert.equal(bypass.status, 403, 'a localhost request cannot claim a phone pairing session');
});
