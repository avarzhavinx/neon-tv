import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryManager } from '../lib/library.mjs';

test('media exclusions match exact source path and fingerprint, and release changed replacements', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-media-exclusions-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const appRoot = path.join(tmp, 'app');
  const libraryRoot = path.join(tmp, 'media');
  const relativePath = 'incoming/Example Drama (Season 1)/Example.Drama.S01E01.mp4';
  const file = path.join(libraryRoot, ...relativePath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(path.join(appRoot, 'data'), { recursive: true });
  await writeFile(file, 'damaged fixture media');
  const info = await stat(file);
  await writeFile(path.join(appRoot, 'data', 'media-exclusions.json'), JSON.stringify({
    version: 1,
    exclusions: [{ path: relativePath, size: info.size, mtimeMs: info.mtimeMs, showId: 'euphoria', season: 1, episode: 1 }],
  }));

  const manager = new LibraryManager({ root: appRoot, libraryRoot, logger: { error() {} } });
  await manager.loadMediaExclusions();
  manager.seriesSources = [{ root: libraryRoot, realRoot: libraryRoot, priority: 0 }];
  manager.sourceAvailable = true;
  manager.sourceValidated = true;

  const isReady = overrides => {
    const episode = { id: 'euphoria-s01e01', file, size: info.size, mtime: info.mtimeMs,
      showId: 'euphoria', season: 1, episode: 1, duration: 1200, metadataValid: true, legacyTrusted: true, ...overrides };
    manager.state.approvals[episode.id] = `${episode.size}:${episode.mtime}|`;
    return manager.isReady(episode);
  };

  assert.equal(isReady({}), false, 'the audited source version is excluded');
  assert.equal(isReady({ file: path.join(libraryRoot, 'incoming', 'Example Drama (Season 1)', 'renamed-copy.mp4') }), true,
    'a different source path is not excluded');
  assert.equal(isReady({ size: info.size + 1 }), true, 'a replacement with a different size is eligible');
  assert.equal(isReady({ mtime: info.mtimeMs + 1 }), true, 'a replacement with a different mtime is eligible');
  assert.equal(isReady({ episode: 2 }), true, 'another episode number is not excluded');
});
