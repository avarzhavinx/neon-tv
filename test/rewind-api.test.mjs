import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createNeonServer } from '../lib/server.mjs';
import { configureLan } from '../lib/lan.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-rewind-api-'));
  const received = [];
  const channel = {
    getPlan: async () => ({ enabledShows: [], episodesPerShow: 1, pending: null, revision: 1 }),
    getSchedule: async () => ({ now: Date.now(), current: null, upcoming: [], phase: 'idle', revision: 1 }),
    rewindShows: async body => { received.push(body); return { revision: 2, effectiveAt: 123, rewoundShows: body.shows ?? [], backup: { status: 'ok' } }; },
  };
  const library = { getEpisodes: () => [], publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' }, revision: 1 }), close: async () => {} };
  const transcoder = { prepare: async () => ({}), close: async () => {}, setProtectedKeys() {}, publicStatus: () => ({ jobs: [], running: 0, queued: 0, cache: { usedBytes: 0, maxBytes: 1, files: 0 }, metrics: {} }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const app = await createNeonServer({ root, config: { port: 0 }, library, channel, transcoder, logger, autoScan: false, autoPlayout: false });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { app, url, received };
}

async function session(url) {
  const response = await fetch(url + '/api/session');
  const { csrfToken } = await response.json();
  return { 'X-Neon-Token': csrfToken, Cookie: response.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
}

function raw(url, headers) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: target.hostname, port: target.port, path: '/api/channel/rewind', method: 'POST', headers, agent: false }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end('{}');
  });
}

test('POST /api/channel/rewind requires a local CSRF session and forwards optional show lists', async t => {
  const { url, received } = await fixture(t);
  const endpoint = url + '/api/channel/rewind';
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

  const headers = await session(url);
  const body = { exceptShows: ['totally-spies'], shows: ['sabrina'] };
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { revision: 2, effectiveAt: 123, rewoundShows: ['sabrina'], backup: { status: 'ok' } });
  assert.deepEqual(received, [body]);
});

test('POST /api/channel/rewind rejects invalid bodies and hostile browser origins', async t => {
  const { url, received } = await fixture(t);
  const headers = await session(url);
  const endpoint = url + '/api/channel/rewind';

  for (const body of [
    { shows: 'sabrina' },
    { exceptShows: ['../outside'] },
    { shows: ['ok'], unexpected: true },
  ]) {
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 400);
  }
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, 'Sec-Fetch-Site': 'same-site' }, body: '{}' })).status, 403);
  assert.deepEqual(received, []);
});

test('loopback Host validation rejects proxy-shaped headers and foreign hosts', async t => {
  const { url } = await fixture(t);
  const headers = await session(url);
  const headersWithBody = { ...headers, 'Content-Length': '2', 'X-Forwarded-For': '127.0.0.1' };
  assert.equal(await raw(url, { ...headersWithBody, Host: 'evil.example' }), 403);
  assert.equal(await raw(url, { ...headersWithBody, Host: `127.0.0.1:${Number(new URL(url).port) + 1}` }), 403);
});

test('rewind remains excluded from LAN access', () => {
  const lan = configureLan({ enabled: true });
  const req = { socket: { remoteAddress: '192.0.2.23', localAddress: '192.0.2.105' }, headers: { host: '192.0.2.105:8787' }, method: 'POST' };
  assert.equal(lan.allowsRequest(req, '/api/channel/rewind', 8787), false);
  assert.equal(lan.allowsRemoteRequest(req, '/api/channel/rewind', 8787), false);
});
