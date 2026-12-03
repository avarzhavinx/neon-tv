import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createNeonServer } from '../lib/server.mjs';
import { SubtitleManager, srtToVtt } from '../lib/subtitles.mjs';
import { configureLan } from '../lib/lan.mjs';
import { scheduleAt } from '../schedule.mjs';

const CP1251 = { '\u0410': 0xC0, '\u0411': 0xC1, '\u0412': 0xC2, '\u041F': 0xCF, '\u0440': 0xF0, '\u0438': 0xE8 };

function cp1251Text(text) {
  return Buffer.from([...text].map(ch => CP1251[ch] ?? ch.charCodeAt(0)));
}

function fakeSpawn(launches, writes = true) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    launches.push({ command, args, child });
    queueMicrotask(async () => {
      if (writes) { try { await writeFile(args.at(-1), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHi\n'); } catch {} }
      child.emit('close', 0);
    });
    return child;
  };
}

// Pure discovery + conversion tests (no server).
test('embedded text subs are discovered and image subs ignored', async () => {
  const probe = () => ({ streams: [
    { index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } },
    { index: 3, codec_name: 'hdmv_pgs_subtitle', codec_type: 'subtitle', tags: { language: 'eng' } },
    { index: 4, codec_name: 'dvd_subtitle', codec_type: 'subtitle', tags: { language: 'eng' } },
    { index: 5, codec_name: 'ass', codec_type: 'subtitle', tags: { language: 'eng', title: 'Full subs' } },
  ] });
  const manager = new SubtitleManager({ cacheDir: null, probe });
  const ep = { id: 'ep001', file: 'x.mkv', size: 1, mtime: 1 };
  const tracks = await manager.listTracks(ep);
  assert.deepEqual(tracks.map(t => [t.kind, t.streamIndex, t.language]), [
    ['embedded', 2, 'rus'],
    ['embedded', 5, 'eng'],
  ]);
  assert.deepEqual(await manager.tracks(ep).then(list => list.map(t => t.language)), ['rus', 'eng']);
});

test('sidecar srt/vtt discovered in same folder and Subs/RUS Subs subfolders', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-side-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = path.join(root, 'Show.E01.mkv');
  await writeFile(media, 'x');
  await mkdir(path.join(root, 'Subs'), { recursive: true });
  await mkdir(path.join(root, 'RUS Subs'), { recursive: true });
  await writeFile(path.join(root, 'Show.E01.rus.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n');
  await writeFile(path.join(root, 'Show.E01.eng.vtt'), 'WEBVTT\n\n');
  await writeFile(path.join(root, 'Show.E01.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n'); // unrelated: different base name? no, same base, no lang
  await writeFile(path.join(root, 'Subs', 'Show.E01.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n');
  await writeFile(path.join(root, 'RUS Subs', 'Show.E01.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n');
  await writeFile(path.join(root, 'Show.E01.jpg'), 'not a sub'); // ignored
  const manager = new SubtitleManager({ cacheDir: null, probe: () => ({ streams: [] }) });
  const ep = { id: 'ep001', file: media, size: 1, mtime: 1 };
  const tracks = await manager.listTracks(ep);
  assert.deepEqual(tracks.map(t => t.kind), ['sidecar', 'sidecar', 'sidecar', 'sidecar', 'sidecar']);
  assert.deepEqual(tracks.map(t => t.language).sort(), ['', '', 'eng', 'rus', 'rus']);
  assert.equal(tracks.every(t => t.kind === 'sidecar'), true);
});

test('_Eng.srt and _Rus.srt film sidecars are offered as English and Russian tracks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-film-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = 'Example.Film.1999';
  const media = path.join(root, `${base}.avi`);
  await writeFile(media, 'x');
  await writeFile(path.join(root, `${base}_Eng.srt`), '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
  await writeFile(path.join(root, `${base}_Rus.srt`), '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
  const manager = new SubtitleManager({ cacheDir: null, probe: () => ({ streams: [] }) });
  const ep = { id: 'film-clueless', file: media, size: 1, mtime: 1 };
  const tracks = await manager.listTracks(ep);
  assert.deepEqual(tracks.map(track => track.kind), ['sidecar', 'sidecar']);
  assert.deepEqual(tracks.map(track => track.language), ['eng', 'rus']);
});

test('cp1251 srt sidecar is decoded to utf-8 webvtt with dot timestamps', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-cp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = path.join(root, 'Show.E01.mkv');
  await writeFile(media, 'x');
  const srt = Buffer.concat([
    Buffer.from('1\n', 'ascii'),
    Buffer.from('00:00:01,000 --> 00:00:03,000\n', 'ascii'),
    cp1251Text('АБВ'),
    Buffer.from('\n', 'ascii'),
  ]);
  await writeFile(path.join(root, 'Show.E01.rus.srt'), srt);
  const manager = new SubtitleManager({ cacheDir: path.join(root, 'cache'), probe: () => ({ streams: [] }) });
  await manager.init();
  const ep = { id: 'ep001', file: media, size: 1, mtime: 1 };
  const file = await manager.vttFile(ep, 0);
  const out = await readFile(file, 'utf8');
  assert.ok(out.includes('WEBVTT'));
  assert.ok(out.includes('00:00:01.000 --> 00:00:03.000'));
  assert.ok(out.includes('\u0410\u0411\u0412'), 'cp1251 decoded to Cyrillic');
});

test('embedded conversion maps the global stream index and writes the vtt file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-emb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  const manager = new SubtitleManager({
    cacheDir: path.join(root, 'cache'),
    ffmpeg: 'ffmpeg',
    probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } }] }),
    spawnImpl: fakeSpawn(launches),
  });
  await manager.init();
  const ep = { id: 'ep001', file: 'x.mkv', size: 10, mtime: 1000 };
  const file = await manager.vttFile(ep, 0);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].command, 'ffmpeg');
  assert.ok(launches[0].args.includes('-map'));
  assert.ok(launches[0].args.includes('0:2'));
  assert.ok(launches[0].args.includes('-c:s'));
  assert.ok(launches[0].args.includes('webvtt'));
  assert.equal(launches[0].args.at(-1).endsWith('.tmp'), true, 'conversion writes to a temp file first');
  assert.equal((await stat(file)).isFile(), true);
  assert.ok((await readFile(file, 'utf8')).includes('WEBVTT'));
});

test('srtToVtt produces a header and converts only timestamp commas', () => {
  const vtt = srtToVtt('1\r\n00:00:01,000 --> 00:00:03,500\r\nHello, world!\r\n');
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.ok(vtt.includes('00:00:01.000 --> 00:00:03.500'));
  assert.ok(vtt.includes('Hello, world!'));
});

test('a directory that looks like a sidecar is ignored', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-dir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = path.join(root, 'Show.E01.mkv');
  await writeFile(media, 'x');
  await mkdir(path.join(root, 'Show.E01.srt'), { recursive: true });
  const manager = new SubtitleManager({ cacheDir: null, probe: () => ({ streams: [] }) });
  const tracks = await manager.listTracks({ id: 'ep001', file: media, size: 1, mtime: 1 });
  assert.deepEqual(tracks, []);
});

test('a sidecar symlink that escapes the episode folder is ignored', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-link-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-out-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const media = path.join(root, 'Show.E01.mkv');
  await writeFile(media, 'x');
  await writeFile(path.join(outside, 'secret.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n');
  await mkdir(path.join(root, 'Subs'), { recursive: true });
  try {
    await symlink(path.join(outside, 'secret.srt'), path.join(root, 'Subs', 'Show.E01.srt'));
  } catch {
    t.skip('symlinks are not supported on this platform');
    return;
  }
  const manager = new SubtitleManager({ cacheDir: null, probe: () => ({ streams: [] }) });
  const tracks = await manager.listTracks({ id: 'ep001', file: media, size: 1, mtime: 1 });
  assert.deepEqual(tracks, []);
});

test('concurrent vttFile requests for the same track run a single conversion', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-dedupe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  const manager = new SubtitleManager({
    cacheDir: path.join(root, 'cache'),
    ffmpeg: 'ffmpeg',
    probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } }] }),
    spawnImpl: fakeSpawn(launches),
  });
  await manager.init();
  const ep = { id: 'ep001', file: 'x.mkv', size: 10, mtime: 1000 };
  const [a, b] = await Promise.all([manager.vttFile(ep, 0), manager.vttFile(ep, 0)]);
  assert.equal(launches.length, 1);
  assert.equal(a, b);
});

test('conversion publishes the vtt atomically without temp artifacts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  const manager = new SubtitleManager({
    cacheDir: path.join(root, 'cache'),
    ffmpeg: 'ffmpeg',
    probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } }] }),
    spawnImpl: fakeSpawn(launches),
  });
  await manager.init();
  const ep = { id: 'ep001', file: 'x.mkv', size: 10, mtime: 1000 };
  const file = await manager.vttFile(ep, 0);
  assert.ok((await readFile(file, 'utf8')).includes('WEBVTT'));
  const names = await readdir(path.join(root, 'cache', 'subs'));
  assert.deepEqual(names.filter(name => !name.endsWith('.vtt')), []);
});

test('a hung conversion times out and kills the child process', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit('close', -1); };
    launches.push({ command, args, child });
    return child;
  };
  const manager = new SubtitleManager({
    cacheDir: path.join(root, 'cache'),
    ffmpeg: 'ffmpeg',
    probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } }] }),
    spawnImpl,
    timeoutMs: 20,
  });
  await manager.init();
  const ep = { id: 'ep001', file: 'x.mkv', size: 10, mtime: 1000 };
  await assert.rejects(manager.vttFile(ep, 0), { status: 404 });
  assert.equal(launches[0].child.killed, true);
});

test('LAN allowlist denies the subtitle routes (localhost-only)', () => {
  const lan = configureLan({ enabled: true, bind: '0.0.0.0', allowlist: ['192.0.2.0/24'] });
  const req = { method: 'GET', socket: { localAddress: '192.0.2.10', remoteAddress: '192.0.2.5' }, headers: { host: '192.0.2.10:8787' } };
  assert.equal(lan.allowsRequest(req, '/subtitles/ep001/0.vtt', 8787), false);
  assert.equal(lan.allowsRequest(req, '/api/subtitles/ep001', 8787), false);
  assert.equal(lan.allowsRequest(req, '/live/neon.m3u8', 8787), true, 'control: live playlist stays allowed');
});

// Server integration.
async function fixture(t, { probe, spawnImpl } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-subs-http-'));
  await mkdir(path.join(root, 'public', 'art'), { recursive: true });
  await writeFile(path.join(root, 'public', 'index.html'), '<!doctype html><title>NEON</title>');
  await writeFile(path.join(root, 'public', 'not-found.html'), '<h1>404</h1>');
  await writeFile(path.join(root, 'public', 'show.html'), '<title>s</title>');
  const media = path.join(root, 'Show.E01.mkv');
  await writeFile(media, Buffer.alloc(1024, 7));
  const ep = [{ id: 'ep001', number: 1, episode: 1, title: 'Episode 1', season: 1, showId: 'totally-spies', showTitle: 'Show', duration: 60, audioTracks: 1, audio: [{ index: 0, language: 'rus', title: 'Track 1' }], size: 16, mtime: 1, file: media }];
  const state = { clock: Date.now(), revision: 1 }, epoch = Date.now() - 10000;
  const plan = { enabledShows: ['totally-spies'], episodesPerShow: 2, pending: null, revision: 1 };
  const channel = { getPlan: async () => plan, getSchedule: async ({ count = 8 } = {}) => ({ ...scheduleAt(ep, epoch, state.clock, count), revision: state.revision, timeZone: 'Europe/Rome' }), updatePlan: async body => ({ ...plan, pending: body }) };
  const transcoder = { prepare: async () => ({ status: 'ready', progress: 100 }), cachedFile: async () => media, pin: () => { let done = false; return () => { if (!done) { done = true; } }; }, setProtectedKeys() {}, publicStatus: () => ({ jobs: [], running: 0, queued: 0, cache: { usedBytes: 1, maxBytes: 2, files: 1 }, metrics: { encodes: 0, cacheHits: 0, cacheMisses: 0 } }), close: async () => {}, retry: async () => ({ status: 'queued' }) };
  const library = { getEpisodes: () => ep, publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' }, revision: 1 }), scan: () => ({ status: 'running' }), approve: async () => ({ approvedCount: 3 }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const subtitles = new SubtitleManager({ cacheDir: path.join(root, 'cache'), ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', probe: probe ?? (() => ({ streams: [] })), spawnImpl: spawnImpl ?? fakeSpawn([]), logger });
  await subtitles.init();
  const app = await createNeonServer({ root, config: { port: 0 }, library, channel, transcoder, subtitles, logger, autoScan: false, autoPlayout: false });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { app, url, port: new URL(url).port, subtitles };
}

const raw = (url, { method = 'GET', pathname = '/', headers = {} } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const req = http.request({ host: u.hostname, port: u.port, method, path: pathname, headers, agent: false }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
  });
  req.on('error', reject);
  req.end();
});

test('GET /api/subtitles/:id lists text tracks with src urls', async t => {
  const { url } = await fixture(t, { probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'eng' } }] }) });
  const res = await fetch(url + '/api/subtitles/ep001');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.tracks.map(t => ({ language: t.language, src: t.src })), [{ language: 'eng', src: '/subtitles/ep001/0.vtt' }]);
});

test('GET /api/subtitles/:id returns 404 for unknown ids and 403 for foreign origins', async t => {
  const { url, port } = await fixture(t);
  assert.equal((await fetch(url + '/api/subtitles/nope')).status, 404);
  for (const headers of [{ Origin: 'http://localhost:9' }, { Origin: 'https://evil.example' }]) {
    assert.equal((await fetch(url + '/api/subtitles/ep001', { headers })).status, 403);
  }
  assert.equal((await raw(url, { pathname: '/api/subtitles/ep001', headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/subtitles/ep001', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/subtitles/ep001', headers: { Host: `127.0.0.1:${Number(port) + 1}` } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/subtitles/ep001', headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await raw(url, { pathname: '/api/subtitles/ep001', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
});

test('GET /subtitles/:id/:index.vtt serves the cached vtt and rejects bad indexes/traversal', async t => {
  const launches = [];
  const { url } = await fixture(t, {
    probe: () => ({ streams: [{ index: 2, codec_name: 'subrip', codec_type: 'subtitle', tags: { language: 'rus' } }] }),
    spawnImpl: fakeSpawn(launches),
  });
  const res = await raw(url, { pathname: '/subtitles/ep001/0.vtt' });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/vtt/);
  assert.ok(res.body.includes('WEBVTT'));
  assert.equal(launches.length, 1, 'converted on demand');

  assert.equal((await raw(url, { pathname: '/subtitles/ep001/9.vtt' })).status, 404, 'out-of-range index');
  assert.equal((await raw(url, { pathname: '/subtitles/ep001/abc.vtt' })).status, 404);
  assert.equal((await raw(url, { pathname: '/subtitles/nope/0.vtt' })).status, 404);
  for (const p of ['/subtitles/..%2f..%2fetc/0.vtt', '/api/subtitles/..%2f..%2fx', '/subtitles/ep001/0.vtt/../secret']) {
    const r = await raw(url, { pathname: p });
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.body.includes('cache') && !r.body.includes('Show.E01.mkv'), 'no filesystem path leaked');
  }
});
