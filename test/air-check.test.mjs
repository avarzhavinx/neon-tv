import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createNeonServer } from '../lib/server.mjs';
import { scheduleAt } from '../schedule.mjs';
import { configureLan } from '../lib/lan.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-air-http-'));
  const media = path.join(root, 'sample.mp4');
  await writeFile(media, 'data');
  const ep = [1, 2, 3].map(n => ({ id: String(n).padStart(3, '0'), number: n, episode: n, title: `Episode ${n}`, season: 1, showId: 'totally-spies', showTitle: 'Тотали Спайс!', duration: 60, audioTracks: 1, audio: [{ index: 0, language: 'rus', title: 'Track 1' }], size: 16, mtime: 1, file: media }));
  const state = { clock: Date.now(), revision: 1 };
  const epoch = Date.now() - 10000;
  const plan = { enabledShows: ['totally-spies'], episodesPerShow: 2, pending: null, revision: 1 };
  const channel = {
    getPlan: async () => plan,
    getSchedule: async ({ count = 8 } = {}) => ({ ...scheduleAt(ep, epoch, state.clock, count), revision: state.revision, timeZone: 'Europe/Rome' }),
    updatePlan: async body => ({ ...plan, pending: body }),
  };
  const transcoder = {
    prepare: async () => ({ status: 'ready', progress: 100 }),
    cachedFile: async () => null,
    pin: () => () => {},
    setProtectedKeys() {},
    publicStatus: () => ({ jobs: [], running: 0, queued: 0, cache: { usedBytes: 1, maxBytes: 2, files: 1 }, metrics: { encodes: 3, cacheHits: 1, cacheMisses: 1, cacheHitRate: 0.5 } }),
    close: async () => {},
    retry: async () => ({ status: 'queued' }),
  };
  const library = { getEpisodes: () => ep, publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' }, revision: 1 }), scan: () => ({ status: 'running' }), approve: async () => ({ approvedCount: 3 }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const app = await createNeonServer({ root, config: { port: 0 }, library, channel, transcoder, logger, autoScan: false, autoPlayout: false });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { app, url, port: new URL(url).port };
}

const session = async url => {
  const res = await fetch(url + '/api/session');
  const { csrfToken } = await res.json();
  return { 'X-Neon-Token': csrfToken, 'Cookie': res.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
};
const raw = (url, { method = 'GET', pathname = '/', headers = {} } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const req = http.request({ host: u.hostname, port: u.port, method, path: pathname, headers, agent: false }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
  });
  req.on('error', reject);
  req.end();
});

test('GET /api/air-check exposes the last result and is localhost-only', async t => {
  const { url, port } = await fixture(t);
  const first = await fetch(url + '/api/air-check');
  assert.equal(first.status, 200);
  const empty = await first.json();
  assert.equal(empty.enabled, true);
  assert.equal(empty.last, null);

  assert.equal((await raw(url, { pathname: '/api/air-check', headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/air-check', headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/air-check', headers: { Host: `127.0.0.1:${Number(port) + 1}` } })).status, 403);
});

test('POST /api/air-check/run requires CSRF and updates the last result', async t => {
  const { url } = await fixture(t);
  const noToken = await fetch(url + '/api/air-check/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noToken.status, 403);

  const headers = await session(url);
  const run = await fetch(url + '/api/air-check/run', { method: 'POST', headers, body: '{}' });
  assert.equal(run.status, 200);
  const result = await run.json();
  assert.equal(result.checks.length, 4);
  assert.ok(['ok', 'warn', 'fail'].includes(result.status));

  const after = await (await fetch(url + '/api/air-check')).json();
  assert.equal(after.last.time, result.time);
});

test('POST /api/air-check/run is rate-limited to once per minute', async t => {
  const { url } = await fixture(t);
  const headers = await session(url);
  assert.equal((await fetch(url + '/api/air-check/run', { method: 'POST', headers, body: '{}' })).status, 200);
  const second = await fetch(url + '/api/air-check/run', { method: 'POST', headers, body: '{}' });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).code, 'RATE_LIMITED');
});

test('LAN peers cannot reach the air-check API', () => {
  const lan = configureLan({ enabled: true });
  const get = { socket: { remoteAddress: '192.0.2.23', localAddress: '192.0.2.105' }, headers: { host: '192.0.2.105:8787' }, method: 'GET' };
  assert.equal(lan.allowsRequest(get, '/api/air-check', 8787), false);
  assert.equal(lan.allowsRequest(get, '/api/air-check/run', 8787), false);
});
