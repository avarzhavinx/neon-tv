import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { emptyReleaseOverrides, readReleaseOverrides } from '../lib/release-overrides.mjs';

test('startup loads only a supplied local release override file', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'neon-release-rules-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await Promise.all(['data', 'lib'].map(dir => mkdir(path.join(root, dir))));
  const loader = path.join(root, 'lib', 'release-overrides.mjs');
  await copyFile(new URL('../lib/release-overrides.mjs', import.meta.url), loader);
  const example = new URL('../data/release-overrides.example.json', import.meta.url);
  await copyFile(example, path.join(root, 'data', 'release-overrides.example.json'));

  const missing = await import(pathToFileURL(loader).href);
  assert.deepEqual(missing.getReleaseOverrides(), emptyReleaseOverrides());

  const overrideFile = path.join(root, 'data', 'release-overrides.json');
  await writeFile(overrideFile, '\uFEFF' + JSON.stringify({
    audioTrackOrders: [
      { pattern: 'Example\\.Series\\.S01E\\d+\\.mkv$', flags: 'i', languages: ['rus', 'eng'] },
    ],
  }));
  const supplied = await import(pathToFileURL(loader).href + '?with-overrides');
  const rules = supplied.getReleaseOverrides();
  assert.deepEqual(rules.audioTrackOrders[0].languages, ['rus', 'eng']);
  assert.ok(rules.audioTrackOrders[0].pattern.test('example.series.s01e01.mkv'));
  assert.deepEqual(rules.releaseNames, {});
});

test('the example is valid and an invalid pattern surfaces the local filename', async t => {
  const example = readReleaseOverrides(new URL('../data/release-overrides.example.json', import.meta.url));
  assert.ok(example.audioTrackOrders[0].pattern.test('Example.Series.S01E01.1080p.mkv'));

  const root = await mkdtemp(path.join(tmpdir(), 'neon-release-rules-invalid-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, 'release-overrides.json');
  await writeFile(file, JSON.stringify({ audioTrackOrders: [{ pattern: '[' }] }));
  assert.throws(() => readReleaseOverrides(file), /Invalid release overrides in .+release-overrides\.json/);
});
