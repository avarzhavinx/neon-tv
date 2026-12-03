import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadClipIndex } from '../lib/clip-index.mjs';

test('clip index loads available UTF-8 entries, normalizes Windows separators and ignores duplicates', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'neon-clips-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, '_clips');
  const directory = path.join(root, 'processed', 'jools');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'Björk — Hunter.mkv'), 'clip');
  const first = path.join(temp, 'clips-jools.json');
  const second = path.join(temp, 'clips-vhs.json');
  const clip = {
    artist: 'Björk', title: 'Hunter', source: 'processed\\jools\\Björk — Hunter.mkv',
    duration: 236.45, era: '1990s', type: 'music', size: 4,
  };
  await writeFile(first, '\uFEFF' + JSON.stringify([clip]));
  await writeFile(second, JSON.stringify([{ ...clip, source: clip.source.replaceAll('\\', '/') }]));
  const [entry, extra] = await loadClipIndex({ root, manifests: [first, second, path.join(temp, 'missing.json')] });
  assert.equal(extra, undefined);
  assert.equal(entry.artist, 'Björk');
  assert.equal(entry.duration, 236.45);
  assert.equal(entry.source, path.join(directory, 'Björk — Hunter.mkv'));
  assert.equal(entry.size, 4);
  assert.match(entry.id, /^[0-9a-f]{24}$/);
});

test('clip index excludes missing, changed, external and executable-looking sources', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'neon-clips-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, '_clips');
  await mkdir(root);
  await writeFile(path.join(temp, 'external.mp4'), 'external');
  await writeFile(path.join(root, 'changed.mp4'), 'changed');
  await writeFile(path.join(root, 'double.exe.mp4'), 'double');
  const manifest = path.join(temp, 'clips.json');
  const sources = ['../external.mp4', '..\\external.mp4', path.join(temp, 'external.mp4'), 'changed.mp4', 'double.exe.mp4', 'missing.mp4'];
  await writeFile(manifest, JSON.stringify(sources.map(source => ({
    artist: '', title: 'Музыкальная пауза', duration: 100, era: '2000s', type: 'music', source, size: 4, randomOffset: true,
  }))));
  assert.deepEqual(await loadClipIndex({ root, manifests: [manifest] }), []);
  assert.deepEqual(await loadClipIndex({ root: path.join(temp, 'missing-drive'), manifests: [manifest] }), []);
});

test('VHS index requires an approved, airable, validated output and builds a truthful fallback title', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'neon-vhs-clips-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, '_clips');
  const directory = path.join(root, 'processed', 'vhs');
  await mkdir(directory, { recursive: true });
  const source = 'processed/vhs/04-003b.ts';
  const file = path.join(directory, '04-003b.ts');
  await writeFile(file, 'approved-vhs-cut');
  const { size, mtimeMs } = await stat(file);
  const base = {
    sourceId: '04-003b', type: 'retro', kind: 'music-video', origin: 'vhs',
    artist: null, title: null, channel: 'MTV', year: 2001, yearRange: null,
    duration: 172.5, source, approved: true, airable: true, validated: true,
    size, mtimeMs, randomOffset: false, audioNormalized: true,
  };
  const manifest = path.join(temp, 'clips-vhs.json');
  await writeFile(manifest, JSON.stringify([
    { ...base, sourceId: 'pending', validated: false },
    { ...base, sourceId: 'unapproved', approved: false },
    { ...base, sourceId: 'wrong-fingerprint', mtimeMs: mtimeMs - 1 },
    base,
  ]));

  const [clip] = await loadClipIndex({ root, manifests: [manifest] });
  assert.equal(clip.origin, 'vhs');
  assert.equal(clip.sourceId, '04-003b');
  assert.equal(clip.kind, 'music-video');
  assert.equal(clip.type, 'music');
  assert.equal(clip.artist, null);
  assert.equal(clip.title, null);
  assert.equal(clip.displayTitle, 'Клип из архива MTV 2001');
  assert.equal(clip.channel, 'MTV');
  assert.equal(clip.year, 2001);
  assert.equal(clip.duration, 172.5);
  assert.equal(clip.source, file);
  assert.equal(clip.size, size);
  assert.equal(clip.mtimeMs, mtimeMs);
  assert.equal(clip.audioNormalized, true);
});

test('VHS display title joins known artist, title, channel and year', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'neon-vhs-title-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, '_clips');
  const directory = path.join(root, 'processed', 'vhs');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, '12-006.ts');
  await writeFile(file, 'named-vhs-cut');
  const { size, mtimeMs } = await stat(file);
  const manifest = path.join(temp, 'clips-vhs.json');
  await writeFile(manifest, JSON.stringify([{
    sourceId: '12-006', type: 'retro', kind: 'music-video', artist: 'Artist', title: 'Song',
    channel: 'MUZ TV', year: 2005, duration: 132, source: 'processed/vhs/12-006.ts',
    approved: true, airable: true, validated: true, size, mtimeMs, audioNormalized: true,
  }]));

  const [clip] = await loadClipIndex({ root, manifests: [manifest] });
  assert.equal(clip.displayTitle, 'Artist — Song (MUZ TV, 2005)');
});
