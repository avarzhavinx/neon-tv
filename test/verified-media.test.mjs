import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LibraryManager, safeEpisodeId } from '../lib/library.mjs';
import { setReleaseOverrides } from '../lib/release-overrides.mjs';

const probe = async () => ({
  format: { duration: '2562.4' },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
    { index: 1, codec_type: 'audio', tags: { language: 'rus', title: 'RUS 2.0 (Russia)' } },
    { index: 2, codec_type: 'audio', tags: { language: 'eng', title: 'ENG 5.1' } },
  ],
});

const relativePath = 'incoming/Example Series/Season 1/Example.Series.S01E11.720p.mp4';

setReleaseOverrides({
  seriesAliases: {
    'gossip-girl': [{ pattern: '^Example Series$', flags: 'i' }],
  },
  verifiedMediaSeeds: [{ showId: 'gossip-girl', season: 1, episode: 11, relativePath }],
});

async function fixture(t, { changeFile = false, changePath = false, excludedSeasons = {} } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-verified-media-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'app');
  const libraryRoot = path.join(tmp, 'Shows');
  const incoming = path.join(libraryRoot, 'incoming');
  const file = path.join(libraryRoot, ...relativePath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'fixture-video');
  const info = await stat(file);
  const currentPath = changePath ? relativePath.replace('S01E11', 'S01E10') : relativePath;
  const relativeFile = path.resolve(libraryRoot, ...currentPath.split('/'));
  const idPath = relativePath.replaceAll('\\', '/');
  const id = safeEpisodeId('gossip-girl', idPath);
  const fingerprint = `${info.size}:${info.mtimeMs}|`;
  const now = Date.now();
  const manifest = {
    version: 1,
    episodes: [{
      id, showId: 'gossip-girl', season: 1, episode: 11, number: 11,
      libraryRoot, relativePath: currentPath, file: relativeFile,
      title: 'Example Series Rus Eng', titleInspected: true,
      size: info.size, mtime: info.mtimeMs, duration: 2562.4,
      video: { codec: 'h264', width: 1280, height: 720 },
      audioTracks: 2,
      audio: [
        { index: 0, streamIndex: 1, language: 'rus', title: 'RUS 2.0 (Russia)' },
        { index: 1, streamIndex: 2, language: 'eng', title: 'ENG 5.1' },
      ],
      observation: { count: 2, firstSeenAt: now - 40_000, lastSeenAt: now - 10_000, size: info.size, mtime: info.mtimeMs, fingerprint },
      approval: fingerprint, approvedAt: now - 5_000,
      evidence: { fullDecode: { exitCode: 0, xerror: true } },
    }],
  };
  const verifiedMediaFile = path.join(root, 'data', 'verified-media.json');
  await mkdir(path.dirname(verifiedMediaFile), { recursive: true });
  await writeFile(verifiedMediaFile, JSON.stringify(manifest));
  if (changeFile) await writeFile(file, 'fixture-changed');
  const stateFile = path.join(root, 'data', 'catalogue.json');
  const priorState = {
    version: 1, revision: 27, episodes: [], observations: { preserved: { count: 4 } },
    approvals: { preserved: 'prior-fingerprint' }, errors: { preserved: 'prior-error' },
    importedLegacy: true, scan: { status: 'complete' },
  };
  await writeFile(stateFile, JSON.stringify(priorState));
  const manager = new LibraryManager({
    root, libraryRoot, extraLibraryRoots: [incoming], ffprobe: 'unused', stabilityMs: 30_000,
    probe, excludedSeasons, verifiedMediaFile, logger: { info() {}, error() {} },
  });
  t.after(() => manager.close());
  return { manager, id, stateFile, priorState, file };
}

test('verified single episode merges additively and survives the next normal scan', async t => {
  const fx = await fixture(t);
  await fx.manager.init();
  assert.deepEqual(fx.manager.getEpisodes().map(ep => ep.id), [fx.id]);
  assert.equal(fx.manager.state.episodes.length, 1);

  const persisted = JSON.parse(await readFile(fx.stateFile, 'utf8'));
  assert.equal(persisted.revision, fx.priorState.revision + 1);
  assert.deepEqual(persisted.errors, fx.priorState.errors);
  assert.deepEqual(persisted.observations.preserved, fx.priorState.observations.preserved);
  assert.equal(persisted.approvals.preserved, fx.priorState.approvals.preserved);
  assert.equal(persisted.episodes.length, 1);

  fx.manager.scan();
  await fx.manager.activeScan;
  assert.equal(fx.manager.getEpisodes().length, 1);
  assert.equal(fx.manager.state.observations[fx.id].count, 3);
});

test('changed file version, mismatched path and excluded season cannot inherit the seed approval', async t => {
  for (const options of [{ changeFile: true }, { changePath: true }, { excludedSeasons: { 'gossip-girl': [1] } }]) {
    const fx = await fixture(t, options);
    await fx.manager.init();
    assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 0, JSON.stringify(options));
    assert.equal(fx.manager.state.approvals[fx.id], undefined, JSON.stringify(options));
    assert.equal(fx.manager.state.episodes.some(ep => ep.id === fx.id), false, JSON.stringify(options));
  }
});
