import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, appendFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LibraryManager } from '../lib/library.mjs';
import { acquireLock, lockPathFor } from '../lib/library-lock.mjs';
import { runStandaloneScan } from '../lib/library-shared.mjs';

const goodProbe = async () => ({ format: { duration: '1234.5' }, streams: [
  { index: 0, codec_type: 'video', width: 720, height: 480 },
  { index: 1, codec_type: 'audio', tags: { language: 'jpn', title: 'Japanese' } },
] });
const quiet = { info() {}, error() {} };
const NANA = 'Nana/Nana - S01E0';

async function fixture({ probe = goodProbe, Manager = LibraryManager } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-own-'));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true }); await mkdir(libraryRoot, { recursive: true });
  const make = () => new Manager({ root, libraryRoot, ffprobe: 'unused', stabilityMs: 0, probe, logger: quiet });
  const manager = make(); await manager.init();
  return { tmp, root, libraryRoot, manager, make };
}
async function media(fx, rel) { const f = path.join(fx.libraryRoot, rel); await mkdir(path.dirname(f), { recursive: true }); await writeFile(f, 'fixture-video-content'); return f; }
async function scan(m) { m.scan(); await m.activeScan; }
async function scanTwice(m) { await scan(m); await scan(m); }

test('lock: second owner is refused, stale lock of a dead pid is replaced, release frees it', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-lock-'));
  const file = lockPathFor(tmp);
  const first = await acquireLock(file);
  await assert.rejects(acquireLock(file), err => err.code === 'ELOCKED' && err.pid === process.pid);
  await first.release();
  const dead = await acquireLock(file, { pid: 999999 });
  const taken = await acquireLock(file, { isAlive: () => false });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid);
  await dead.release(); // must not remove somebody else's lock
  await assert.rejects(acquireLock(file), { code: 'ELOCKED' });
  await taken.release();
  await (await acquireLock(file)).release();
});

test('scan.mjs refuses to run (exit 1, no catalogue written) while another process owns the state', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-scancli-'));
  const lock = await acquireLock(lockPathFor(tmp));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scan.mjs');
  const run = spawnSync(process.execPath, [script], { env: { ...process.env, NEON_STATE_ROOT: tmp }, encoding: 'utf8' });
  await lock.release();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /pid/);
  await assert.rejects(readFile(path.join(tmp, 'data', 'catalogue.json')), { code: 'ENOENT' });
});

test('standalone scan applies libraryExcludedSeasons through shared server code', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-standalone-'));
  const libraryRoot = path.join(tmp, 'media'); await mkdir(path.join(tmp, 'app', 'data'), { recursive: true });
  for (const rel of ['Gossip Girl/Gossip.Girl.S01E01.mp4', 'Gossip Girl/Gossip.Girl.S02E01.mp4']) {
    await mkdir(path.dirname(path.join(libraryRoot, rel)), { recursive: true }); await writeFile(path.join(libraryRoot, rel), 'fixture-video-content');
  }
  const summary = await runStandaloneScan({ library: libraryRoot, ffprobe: 'unused', libraryExcludedSeasons: { 'gossip-girl': [1] } }, { root: path.join(tmp, 'app'), logger: quiet, probe: goodProbe, stabilityMs: 0 });
  const gossip = summary.shows.find(s => s.id === 'gossip-girl');
  assert.equal(gossip.discoveredCount, 1);
  assert.equal(gossip.excludedCount, 1);
});

test('failed catalogue write leaves approval unpublished in memory; retry succeeds', async () => {
  const fx = await fixture();
  await media(fx, `${NANA}1.mp4`); await scanTwice(fx.manager);
  const before = fx.manager.publicSummary();
  const realPersist = fx.manager.persist.bind(fx.manager);
  fx.manager.persist = async () => { throw new Error('disk full'); };
  await assert.rejects(fx.manager.approve('nana', { acknowledgeComplete: true }), /disk full/);
  assert.equal(fx.manager.getEpisodes().length, 0, 'rejected approval must not make the episode ready');
  assert.equal(fx.manager.publicSummary().revision, before.revision);
  fx.manager.persist = realPersist;
  await fx.manager.approve('nana', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
});

test('real rename failure leaves memory and the file untouched', async () => {
  const fx = await fixture();
  await media(fx, `${NANA}1.mp4`); await scanTwice(fx.manager);
  const onDisk = await readFile(fx.manager.file, 'utf8');
  // A directory in place of the target makes rename fail for real.
  const tmpFile = fx.manager.file; fx.manager.file = path.join(fx.root, 'data', 'blocked'); await mkdir(path.join(fx.manager.file, 'x'), { recursive: true });
  await assert.rejects(fx.manager.approve('nana', { acknowledgeComplete: true }));
  assert.equal(fx.manager.getEpisodes().length, 0);
  fx.manager.file = tmpFile;
  assert.equal(await readFile(fx.manager.file, 'utf8'), onDisk);
});

test('corrupt catalogue.json is recovered from the last known good backup', async () => {
  const fx = await fixture();
  await media(fx, `${NANA}1.mp4`); await scanTwice(fx.manager);
  await fx.manager.approve('nana', { acknowledgeComplete: true });
  await writeFile(fx.manager.file, '{"episodes": [trunc');
  const again = fx.make(); await again.init();
  assert.equal(again.getEpisodes().length, 1);
  assert.equal(again.getReadyEpisode(again.getEpisodes()[0].id)?.showId, 'nana');
  assert.equal(again.getReadyEpisode('missing'), undefined);
});

test('concurrent scan and approval both survive', async () => {
  const fx = await fixture();
  await media(fx, `${NANA}1.mp4`); await scanTwice(fx.manager);
  fx.manager.scan();
  const approval = fx.manager.approve('nana', { acknowledgeComplete: true });
  const [, approved] = await Promise.all([fx.manager.activeScan, approval]);
  assert.equal(approved.approvedCount, 1);
  const reloaded = fx.make(); await reloaded.init();
  assert.equal(reloaded.getEpisodes().length, 1, 'approval persisted alongside the scan');
  assert.equal(reloaded.publicSummary().scan.status, 'complete');
});

class BlindDirManager extends LibraryManager {
  async walkMedia() {
    const files = await super.walkMedia();
    const hidden = path.join(this.libraryRoot, 'Nana', 'Locked');
    this.incompleteDirs.push(hidden);
    return files.filter(f => !f.startsWith(hidden));
  }
}

test('unreadable subfolder keeps its episodes but takes them off the air', async () => {
  const fx = await fixture({ Manager: BlindDirManager });
  await media(fx, `${NANA}1.mp4`); await media(fx, 'Nana/Locked/Nana - S01E02.mp4'); await media(fx, 'Nana/Locked/Nana - S01E03.mp4');
  // First two scans see everything: hide nothing by using a plain manager on the same dirs.
  const plain = new LibraryManager({ root: fx.root, libraryRoot: fx.libraryRoot, ffprobe: 'x', stabilityMs: 0, probe: goodProbe, logger: quiet }); await plain.init();
  await scanTwice(plain); await plain.approve('nana', { acknowledgeComplete: true });
  assert.equal(plain.getEpisodes().length, 3);
  await plain.close();
  const blind = fx.make(); await blind.init();
  await scan(blind);
  const all = blind.getEpisodes({ readyOnly: false });
  assert.equal(all.length, 3, 'episodes of the unreadable folder were not erased');
  assert.equal(all.filter(e => e.unavailable).length, 2);
  assert.equal(blind.getEpisodes().length, 1, 'only the readable episode stays on the air');
  assert.equal(blind.publicSummary().scan.partial, true);
  // folder readable again: episodes return without re-approval
  const healthy = new LibraryManager({ root: fx.root, libraryRoot: fx.libraryRoot, ffprobe: 'x', stabilityMs: 0, probe: goodProbe, logger: quiet }); await healthy.init();
  await scan(healthy);
  assert.equal(healthy.getEpisodes().length, 3);
});

test('file replaced while ffprobe runs: metadata is discarded, next scan accepts the new version', async () => {
  let swap = true;
  const fx = await fixture({ probe: async file => { if (swap) { swap = false; await appendFile(file, '-replaced-during-probe'); } return goodProbe(); } });
  const file = await media(fx, `${NANA}1.mp4`);
  await scan(fx.manager);
  assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 0);
  assert.match(JSON.stringify(fx.manager.publicSummary()), /"errorCount":1/);
  await scanTwice(fx.manager);
  const [ep] = fx.manager.getEpisodes({ readyOnly: false });
  assert.equal(ep.size, (await readFile(file)).length);
});

test('a lock written before the last OS boot is stale even if its pid is alive again', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-lock-boot-'));
  const file = path.join(dir, 'neon.lock');
  await writeFile(file, JSON.stringify({ pid: process.pid, token: 'old', startedAt: 1 }));
  const lock = await acquireLock(file, { isAlive: () => true });
  assert.notEqual(lock.token, 'old');
  await lock.release();
});
