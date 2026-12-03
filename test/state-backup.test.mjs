import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import {
  backupStatus, createBackup, createStateBackup, isPortInUse, listBackups,
  nextBackupDelay, restoreBackup,
} from '../lib/state-backup.mjs';
import { createNeonServer } from '../lib/server.mjs';
import { configureLan } from '../lib/lan.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-backup-'));
  await mkdir(path.join(root, 'data', 'logs'), { recursive: true });
  await mkdir(path.join(root, 'public', 'art', 'v2'), { recursive: true });
  await writeFile(path.join(root, 'config.json'), '{"port":8787}\n');
  await writeFile(path.join(root, 'data', 'catalogue.json'), '{"episodes":[]}\n');
  await writeFile(path.join(root, 'data', 'channel.json'), '{"revision":1}\n');
  await writeFile(path.join(root, 'data', 'editorial.json'), '{"shows":{}}\n');
  await writeFile(path.join(root, 'data', 'clips-jools-approved.json'), '[]\n');
  await writeFile(path.join(root, 'data', 'logs', 'channel.log'), 'not state\n');
  await writeFile(path.join(root, 'public', 'art', 'v2', 'manifest.json'), '{"art":{}}\n');
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, dir: path.join(root, 'backups') };
}

const at = iso => () => Date.parse(iso);

test('creates an atomic dated backup with only durable state files', async t => {
  const { root, dir } = await fixture(t);
  const result = await createBackup({ root, dir, now: at('2026-03-04T03:10:00Z'), timeZone: 'UTC', logger: { info() {} } });
  assert.equal(result.skipped, false);
  assert.equal(path.basename(result.dir), '2026-03-04_0310');

  const names = (await readdir(result.dir)).sort();
  assert.deepEqual(names, ['config.json', 'data', 'manifest.json', 'public']);
  const dataFiles = (await readdir(path.join(result.dir, 'data'))).sort();
  assert.deepEqual(dataFiles, ['catalogue.json', 'channel.json', 'clips-jools-approved.json', 'editorial.json']);
  assert.equal(await readFile(path.join(result.dir, 'data', 'logs'), 'utf8').catch(error => error.code), 'ENOENT');

  const manifest = JSON.parse(await readFile(path.join(result.dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.hash, result.hash);
  assert.ok(manifest.files.some(file => file.name === 'public/art/v2/manifest.json'));
  assert.equal(manifest.files.some(file => file.name.includes('logs')), false);

  const again = await createBackup({ root, dir, now: at('2026-03-04T04:10:00Z'), timeZone: 'UTC', logger: { info() {} } });
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'unchanged');
});

test('a changed state makes a new backup and rotation keeps the newest N', async t => {
  const { root, dir } = await fixture(t);
  const logger = { info() {} };
  for (const [index, iso] of ['2026-03-04T03:10:00Z', '2026-03-05T03:10:00Z', '2026-03-06T03:10:00Z'].entries()) {
    await writeFile(path.join(root, 'data', 'channel.json'), `{"revision":${index + 1}}\n`);
    const result = await createBackup({ root, dir, keep: 2, now: at(iso), timeZone: 'UTC', logger });
    assert.equal(result.skipped, false);
  }
  const backups = await listBackups(dir);
  assert.equal(backups.length, 2);
  assert.deepEqual(backups.map(item => item.name), ['2026-03-06_0310', '2026-03-05_0310']);
  const status = await backupStatus({ dir });
  assert.equal(status.copies, 2);
  assert.equal(status.last.name, '2026-03-06_0310');
});

test('the daily slot is 04:10 in the configured time zone', () => {
  assert.equal(nextBackupDelay(Date.parse('2026-03-01T02:00:00Z'), 'Europe/Rome'), 70 * 60_000);
  assert.equal(nextBackupDelay(Date.parse('2026-03-01T03:10:00Z'), 'Europe/Rome'), 24 * 60 * 60_000);
});

test('restore first snapshots current state and then restores the backup', async t => {
  const { root, dir } = await fixture(t);
  const logger = { info() {} };
  await createBackup({ root, dir, now: at('2026-03-04T03:10:00Z'), timeZone: 'UTC', logger });
  const [backup] = await listBackups(dir);
  await writeFile(path.join(root, 'config.json'), '{"port":9999}\n');
  await writeFile(path.join(root, 'data', 'channel.json'), '{"revision":9}\n');

  const result = await restoreBackup({ backupDir: backup.dir, root, snapshotDir: path.join(root, 'snapshots'), now: at('2026-03-04T05:00:00Z'), timeZone: 'UTC', logger });
  assert.ok(result.snapshot.dir.includes(path.join('snapshots', '2026-03-04_0500')));
  assert.equal(JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')).port, 8787);
  assert.deepEqual(result.restored.sort(), ['config.json', 'data/catalogue.json', 'data/channel.json', 'data/clips-jools-approved.json', 'data/editorial.json', 'public/art/v2/manifest.json']);
});

test('detects a busy port without touching port 8787', async t => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(await isPortInUse(port), true);
});

test('createStateBackup respects the config switch and schedules a run', async t => {
  const { root, dir } = await fixture(t);
  const disabled = createStateBackup({ root, config: {} });
  assert.equal(disabled.isEnabled(), false);
  assert.equal((await disabled.start()).reason, 'disabled');

  const enabled = createStateBackup({ root, config: { timeZone: 'UTC', backup: { enabled: true, dir, keep: 3 } }, now: at('2026-03-04T03:10:00Z'), logger: { info() {} } });
  t.after(() => enabled.close());
  assert.equal(enabled.isEnabled(), true);
  const result = await enabled.start();
  assert.equal(result.skipped, false);
  const status = await enabled.status();
  assert.equal(status.enabled, true);
  assert.equal(status.copies, 1);
});

test('GET /api/backup is localhost-only and reports the status shape', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-backup-http-'));
  const ep = [];
  const channel = {
    getPlan: async () => ({ enabledShows: [], episodesPerShow: 2, pending: null, revision: 1 }),
    getSchedule: async () => ({ current: null, upcoming: [], revision: 1, timeZone: 'Europe/Rome', now: Date.now() }),
    updatePlan: async body => body,
  };
  const transcoder = {
    prepare: async () => ({ status: 'ready', progress: 100 }), cachedFile: async () => null,
    pin: () => () => {}, setProtectedKeys() {}, publicStatus: () => ({ jobs: [], running: 0, queued: 0, cache: {}, metrics: {} }),
    close: async () => {}, retry: async () => ({}),
  };
  const library = { state: { revision: 1 }, getEpisodes: () => ep, publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' }, revision: 1 }), scan: () => ({ status: 'running' }), approve: async () => ({ approvedCount: 0 }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const app = await createNeonServer({ root, config: { port: 0 }, library, channel, transcoder, logger, autoScan: false, autoPlayout: false });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

  const response = await fetch(url + '/api/backup');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.enabled, false);
  assert.equal(body.copies, 0);
  assert.equal(body.last, null);

  const port = new URL(url).port;
  const raw = headers => new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ host: target.hostname, port: target.port, path: '/api/backup', headers, agent: false }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await raw({ Origin: 'https://evil.example' }), 403);
  assert.equal(await raw({ Host: `127.0.0.1:${Number(port) + 1}` }), 403);

  const lan = configureLan({ enabled: true });
  const get = { socket: { remoteAddress: '192.0.2.23', localAddress: '192.0.2.105' }, headers: { host: '192.0.2.105:8787' }, method: 'GET' };
  assert.equal(lan.allowsRequest(get, '/api/backup', 8787), false);
});

test('restore fails when a file is missing from the chosen backup', async t => {
  const { root, dir } = await fixture(t);
  const logger = { info() {} };
  await createBackup({ root, dir, now: at('2026-03-04T03:10:00Z'), timeZone: 'UTC', logger });
  const [backup] = await listBackups(dir);
  await rm(path.join(backup.dir, 'data', 'channel.json'));
  await assert.rejects(
    restoreBackup({ backupDir: backup.dir, root, snapshotDir: path.join(root, 'snapshots'), now: at('2026-03-04T05:00:00Z'), timeZone: 'UTC', logger }),
    /отсутствует файл/,
  );
});

test('restore fails when a file size or hash mismatches the manifest', async t => {
  const { root, dir } = await fixture(t);
  const logger = { info() {} };
  await createBackup({ root, dir, now: at('2026-03-04T03:10:00Z'), timeZone: 'UTC', logger });
  const [backup] = await listBackups(dir);
  await writeFile(path.join(backup.dir, 'data', 'channel.json'), '{"revision":"tampered"}\n');
  await assert.rejects(
    restoreBackup({ backupDir: backup.dir, root, snapshotDir: path.join(root, 'snapshots'), now: at('2026-03-04T05:00:00Z'), timeZone: 'UTC', logger }),
    /повреждён/,
  );
});

test('restore protects the chosen backup from snapshot rotation', async t => {
  const { root, dir } = await fixture(t);
  const logger = { info() {} };
  for (const [index, iso] of ['2026-03-04T03:10:00Z', '2026-03-05T03:10:00Z', '2026-03-06T03:10:00Z'].entries()) {
    await writeFile(path.join(root, 'data', 'channel.json'), `{"revision":${index}}\n`);
    await createBackup({ root, dir, keep: 3, now: at(iso), timeZone: 'UTC', logger });
  }
  const backups = await listBackups(dir);
  const oldest = backups.at(-1);
  await restoreBackup({ backupDir: oldest.dir, root, snapshotDir: dir, snapshotKeep: 1, now: at('2026-03-07T05:00:00Z'), timeZone: 'UTC', logger });
  assert.equal(await readFile(path.join(oldest.dir, 'manifest.json')).then(() => true).catch(() => false), true, 'chosen backup survives rotation');
});

test('restore writes state files into NEON_STATE_ROOT and static files into root', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-restore-roots-'));
  const stateRoot = path.join(root, 'state');
  await mkdir(path.join(root, 'data'), { recursive: true });
  await mkdir(path.join(stateRoot, 'data'), { recursive: true });
  await mkdir(path.join(root, 'public', 'art', 'v2'), { recursive: true });
  await writeFile(path.join(root, 'config.json'), '{"port":8787}\n');
  await writeFile(path.join(root, 'data', 'editorial.json'), '{"shows":{}}\n');
  await writeFile(path.join(root, 'data', 'clips-jools-approved.json'), '[]\n');
  await writeFile(path.join(root, 'public', 'art', 'v2', 'manifest.json'), '{"art":{}}\n');
  await writeFile(path.join(stateRoot, 'data', 'catalogue.json'), '{"episodes":[]}\n');
  await writeFile(path.join(stateRoot, 'data', 'channel.json'), '{"revision":1}\n');
  await writeFile(path.join(stateRoot, 'data', 'state.json'), '{"clock":1}\n');
  await writeFile(path.join(stateRoot, 'data', 'library.json'), '{"revision":1}\n');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'backups');
  const logger = { info() {} };
  const backup = await createBackup({ root, stateRoot, dir, now: at('2026-03-04T03:10:00Z'), timeZone: 'UTC', logger });

  await writeFile(path.join(root, 'config.json'), '{"port":9999}\n');
  await writeFile(path.join(stateRoot, 'data', 'channel.json'), '{"revision":9}\n');

  const result = await restoreBackup({ backupDir: backup.dir, root, stateRoot, snapshotDir: path.join(root, 'snapshots'), now: at('2026-03-04T05:00:00Z'), timeZone: 'UTC', logger });
  assert.equal(JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')).port, 8787);
  assert.equal(JSON.parse(await readFile(path.join(stateRoot, 'data', 'channel.json'), 'utf8')).revision, 1);
  assert.equal(JSON.parse(await readFile(path.join(stateRoot, 'data', 'catalogue.json'), 'utf8')).episodes.length, 0);
  assert.deepEqual(result.restored.sort(), ['config.json', 'data/catalogue.json', 'data/channel.json', 'data/clips-jools-approved.json', 'data/editorial.json', 'data/library.json', 'data/state.json', 'public/art/v2/manifest.json']);
});
