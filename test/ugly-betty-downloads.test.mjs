import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLibraryFromConfig } from '../lib/library-shared.mjs';

const probe = async () => ({
  format: { duration: '1200' },
  streams: [
    { index: 0, codec_type: 'video', width: 1280, height: 720 },
    { index: 1, codec_type: 'audio', tags: { language: 'rus' } },
  ],
});

test('combined S03/S04 release and numbered S03 folder are detected once, preferring 720p pending approval', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-ugly-betty-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const library = path.join(tmp, 'media');
  const incoming = path.join(library, 'incoming');
  const config = { library, libraryExtraRoots: [incoming], filmLibrary: path.join(tmp, 'movies') };
  const manager = createLibraryFromConfig(config, {
    root: path.join(tmp, 'app'), stabilityMs: 0, logger: { error() {} }, probe,
  });
  t.after(() => manager.close());

  const createMedia = async relative => {
    const file = path.join(incoming, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'fixture-video');
    return file;
  };

  const showFolder = 'Ugly Betty';
  const preferred = await createMedia(`${showFolder}/Series.S01-04.720p.GenericGroup/Series.S03E01.720p.mp4`);
  await createMedia(`${showFolder}/Season_03/01. Episode.mp4`);
  const numbered = await createMedia(`${showFolder}/Season_03/02. Episode.mp4`);
  const s03 = await createMedia(`${showFolder}/Series.S01-04.720p.GenericGroup/Series.S03E03.720p.mp4`);
  const s04 = await createMedia(`${showFolder}/Series.S01-04.720p.GenericGroup/Series.S04E20.720p.mp4`);

  await manager.init();
  const scan = async () => {
    manager.scan();
    await manager.activeScan;
    assert.equal(manager.publicSummary().scan.status, 'complete');
  };
  await scan();
  await scan();

  const discovered = manager.getEpisodes({ readyOnly: false });
  assert.deepEqual(discovered.map(ep => [ep.season, ep.episode]).sort((a, b) => a[0] - b[0] || a[1] - b[1]), [
    [3, 1], [3, 2], [3, 3], [4, 20],
  ]);
  assert.equal(discovered.find(ep => ep.season === 3 && ep.episode === 1).file, preferred);
  assert.equal(discovered.find(ep => ep.season === 3 && ep.episode === 2).file, numbered);
  assert.equal(discovered.find(ep => ep.season === 3 && ep.episode === 3).file, s03);
  assert.equal(discovered.find(ep => ep.season === 4 && ep.episode === 20).file, s04);
  assert.deepEqual(manager.getEpisodes(), [], 'newly discovered media remains pending until explicit approval');

  await manager.approve('ugly-betty', { acknowledgeComplete: true });
  assert.equal(manager.getEpisodes().length, 4);
});
