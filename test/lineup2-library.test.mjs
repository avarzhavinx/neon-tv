import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildRotation } from '../lib/channel.mjs';
import { DaypartScheduler } from '../lib/dayparts.mjs';
import { createLibraryFromConfig } from '../lib/library-shared.mjs';

const probe = async () => ({
  format: { duration: '1200' },
  streams: [
    { index: 0, codec_type: 'video', width: 1920, height: 1080 },
    { index: 1, codec_type: 'audio', tags: { language: 'rus' } },
  ],
});

async function fixture(t, extra = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-lineup2-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const library = path.join(tmp, 'media');
  const incoming = path.join(library, 'incoming');
  const external = path.join(tmp, 'external');
  const config = { library, libraryExtraRoots: [incoming, external, path.join(library, '_clips')], filmLibrary: path.join(tmp, 'movies') };
  const options = { root: path.join(tmp, 'app'), stabilityMs: 0, logger: { error() {} }, probe, ...extra };
  const manager = createLibraryFromConfig(config, options);
  await mkdir(incoming, { recursive: true });
  await mkdir(external);
  await manager.init();
  const media = async (root, relative) => {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'fixture-video');
    return file;
  };
  return { config, options, manager, library, incoming, external, media };
}

async function scan(manager) {
  manager.scan();
  await manager.activeScan;
  assert.equal(manager.publicSummary().scan.status, 'complete');
}

test('nested and separate roots are scanned once, and the main root supersedes duplicate episodes', async t => {
  const probed = [];
  const fx = await fixture(t, { probe: async file => { probed.push(file); return probe(); } });
  const original = await fx.media(fx.incoming, 'Paranoia Agent/Season 1/S01E01.mkv');
  const separate = await fx.media(fx.external, 'Paranoia Agent/Season 1/S01E02.mkv');
  await fx.media(fx.library, '_clips/Example Show/S01E01.mp4');
  await fx.media(fx.incoming, 'Skins/_clips/S01E01.mp4');
  await fx.media(fx.incoming, 'Skins/screens/S01E01.mp4');
  await scan(fx.manager);
  await scan(fx.manager);
  await fx.manager.approve('paranoia-agent', { acknowledgeComplete: true });
  assert.deepEqual([...probed].sort(), [original, separate].sort());
  const originalId = fx.manager.getEpisodes().find(ep => ep.file === original).id;

  const mux = await fx.media(fx.library, 'Paranoia Agent/Paranoia Agent - 01.mkv');
  await scan(fx.manager);
  assert.deepEqual([...probed].sort(), [original, separate, mux].sort());
  assert.deepEqual(fx.manager.getEpisodes({ readyOnly: false }).map(ep => ep.file), [mux, separate]);
  assert.equal(fx.manager.getEpisode(originalId), undefined);
  assert.equal(fx.manager.state.approvals[originalId], undefined);
  assert.deepEqual(fx.manager.getEpisodes().map(ep => ep.file), [separate]);
  await scan(fx.manager);
  await fx.manager.approve('paranoia-agent', { acknowledgeComplete: true });

  await rename(fx.external, `${fx.external}-offline`);
  await scan(fx.manager);
  assert.deepEqual(fx.manager.getEpisodes().map(ep => ep.file), [mux]);
  assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 2);
  await fx.manager.close();
  const reloaded = createLibraryFromConfig(fx.config, fx.options);
  await reloaded.init();
  assert.deepEqual(reloaded.getEpisodes().map(ep => ep.file), [mux]);
  await rename(`${fx.external}-offline`, fx.external);
  await scan(reloaded);
  assert.deepEqual(reloaded.getEpisodes().map(ep => ep.file), [mux, separate]);
  await reloaded.close();
});

test('example defaults allow Gossip Girl S1 and only regular Euphoria seasons', async t => {
  const fx = await fixture(t);
  const actual = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(actual.libraryExtraRoots, ['D:\\Media\\Incoming']);
  assert.ok(!actual.libraryExcludedSeasons?.['gossip-girl']?.includes(1));
  for (const relative of [
    'Gossip Girl/Season 1/S01E01.mp4',
    'Euphoria/Season 1/S01E08.mp4',
    'Euphoria/Season 2/S02E01.mp4',
    'Euphoria/Спецэпизод 1.mp4',
    'Euphoria/S00E02.mp4',
  ]) await fx.media(fx.incoming, relative);
  await scan(fx.manager);
  const library = fx.manager.getEpisodes({ readyOnly: false });
  const rotation = buildRotation(library, { enabledShows: ['euphoria'], episodesPerShow: 1 });
  assert.deepEqual(rotation.map(ep => [ep.season, ep.episode]), [[1, 8], [2, 1]]);
  const lateEpoch = Date.parse('2026-12-02T23:00:00+01:00');
  const euphoria = new DaypartScheduler({ episodes: rotation, epoch: lateEpoch }).at(lateEpoch, 8);
  assert.deepEqual([...new Set([euphoria.current, ...euphoria.upcoming].filter(Boolean).map(ep => ep.id))], rotation.map(ep => ep.id));
  const gossip = library.find(ep => ep.showId === 'gossip-girl');
  assert.equal(gossip?.season, 1);
  const epoch = Date.parse('2026-12-02T21:00:00+01:00');
  const result = new DaypartScheduler({ episodes: [gossip], epoch }).at(epoch, 5);
  assert.ok([result.current, ...result.upcoming].some(item => item?.id === gossip.id));
});

test('saved copies from a single recursive root deduplicate on startup when incoming becomes its own root', async t => {
  const fx = await fixture(t);
  await fx.manager.close();
  const original = await fx.media(fx.incoming, 'Paranoia Agent/Season 1/S01E01.mkv');
  const mux = await fx.media(fx.library, 'Paranoia Agent/Paranoia Agent - 01.mkv');
  const old = createLibraryFromConfig({ ...fx.config, libraryExtraRoots: [] }, fx.options);
  await old.init();
  await scan(old);
  await scan(old);
  await old.approve('paranoia-agent', { acknowledgeComplete: true });
  const IDs = new Map(old.getEpisodes().map(ep => [ep.file, ep.id]));
  assert.equal(IDs.size, 2);
  await old.close();

  const reloaded = createLibraryFromConfig(fx.config, fx.options);
  await reloaded.init();
  assert.deepEqual(reloaded.getEpisodes({ readyOnly: false }).map(ep => ep.file), [mux]);
  assert.ok(reloaded.getReadyEpisode(IDs.get(mux)));
  assert.equal(reloaded.state.approvals[IDs.get(original)], undefined);
  await reloaded.close();
});
