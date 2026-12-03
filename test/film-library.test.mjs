import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryManager } from '../lib/library.mjs';
import { setReleaseOverrides } from '../lib/release-overrides.mjs';

const dariaFilmId = 'film-daria-is-it-fall-yet';

setReleaseOverrides({
  releaseNames: {
    'Example Feature One 1990': 'film-home-alone',
    'Example Feature Four 2004': 'film-mean-girls',
    'Example Series Finale One': dariaFilmId,
  },
  filmEnglishSidecars: {
    'film-virgin-suicides': { video: 'Example.Film.1999.mp4', audio: 'Example.Film.1999.Original.Eng.ac3' },
  },
  transliteratedAliases: {
    'film-virgin-suicides': ['Example Film'],
  },
});

const logger = { info() {}, error() {} };
const movieId = 'film-home-alone';
const dariaId = dariaFilmId;
const probe = async file => ({
  format: { duration: /S01E01|sample/i.test(file) ? 1200 : 4300 },
  streams: [
    { index: 0, codec_type: 'video', width: 720, height: 480 },
    { index: 1, codec_type: 'audio', tags: { language: 'eng' } },
  ],
});

async function fixture(t, probeMedia = probe) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-films-'));
  const options = { root: path.join(tmp, 'app'), libraryRoot: path.join(tmp, 'series'),
    filmLibraryRoot: path.join(tmp, 'movies'), stabilityMs: 0, probe: probeMedia, logger };
  const managers = [];
  t.after(async () => {
    await Promise.all(managers.map(manager => manager.close()));
    await rm(tmp, { recursive: true, force: true });
  });
  await Promise.all([options.libraryRoot, options.filmLibraryRoot].map(dir => mkdir(dir)));
  const start = async () => {
    const manager = new LibraryManager(options);
    managers.push(manager);
    return manager.init();
  };
  return { ...options, start };
}

async function media(root, relative) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'test content');
  return file;
}

async function scan(manager) {
  manager.scan({ force: true });
  await manager.activeScan;
}

test('both libraries use the same stability and approval flow for films, with separate content metadata', async t => {
  const fx = await fixture(t);
  await media(fx.filmLibraryRoot, 'Example Feature One 1990.mkv');
  await media(fx.filmLibraryRoot, 'Example Unmatched Feature 1997.mp4');
  await media(fx.filmLibraryRoot, 'Example Feature Four 2004/sample.mp4');
  await media(fx.libraryRoot, 'Daria/s04eFinal_Example.Series.Finale.One.m4v');
  await media(fx.libraryRoot, 'Daria/Season_01/S01E01.m4v');
  const manager = await fx.start();
  await scan(manager);
  assert.deepEqual(manager.getEpisodes({ readyOnly: false }).map(ep => ep.showId).sort(), ['daria', dariaId, movieId].sort());
  await assert.rejects(manager.approve(movieId, { acknowledgeComplete: true }));
  await scan(manager);
  const summary = manager.publicSummary();
  assert.equal(summary.shows.find(row => row.id === 'daria').discoveredCount, 1);
  assert.equal(summary.films.find(row => row.id === dariaId).canApprove, true);
  assert.deepEqual(manager.getEpisodes(), []);
  for (const filmId of [movieId, dariaId]) {
    const approval = await manager.approve(filmId, { acknowledgeComplete: true });
    assert.equal(approval.filmId, filmId);
    assert.equal(approval.approvedCount, 1);
  }
  await manager.close();
  const afterRestart = await fx.start();
  const episodes = afterRestart.getEpisodes();
  assert.equal(episodes.length, 2);
  for (const film of episodes) {
    assert.equal(film.kind, 'film');
    assert.equal(film.filmId, film.showId);
    assert.equal(film.season, undefined);
    assert.equal(afterRestart.getReadyEpisode(film.id)?.id, film.id);
  }
});

test('short videos matching a film title cannot be approved', async t => {
  const fx = await fixture(t);
  await media(fx.filmLibraryRoot, 'Example Feature One 1990.mp4');
  const manager = new LibraryManager({ ...fx, probe: async file => ({
    ...await probe(file), format: { duration: 1200 },
  }) });
  t.after(() => manager.close());
  await manager.init();
  await scan(manager); await scan(manager);
  assert.equal(manager.getEpisodes({ readyOnly: false }).length, 0);
  assert.equal(manager.publicSummary().films.find(row => row.id === movieId).errorCount, 1);
  await assert.rejects(manager.approve(movieId, { acknowledgeComplete: true }));
});

test('a matched English AC3 sidecar is selected first and participates in approval', async t => {
  const fx = await fixture(t, async file => path.extname(file) === '.ac3'
    ? { format: { duration: 4300.5 }, streams: [{ index: 0, codec_type: 'audio' }] }
    : {
      format: { duration: 4300 },
      streams: [
        { index: 0, codec_type: 'video', width: 720, height: 480 },
        { index: 1, codec_type: 'audio', tags: { title: 'Russian Dub' } },
      ],
    });
  await media(fx.filmLibraryRoot, 'Example.Film.1999/Example.Film.1999.mp4');
  const sidecar = await media(fx.filmLibraryRoot, 'Example.Film.1999/Example.Film.1999.Original.Eng.ac3');
  const manager = await fx.start();
  await scan(manager);
  await scan(manager);
  await manager.approve('film-virgin-suicides', { acknowledgeComplete: true });
  const [item] = manager.getEpisodes();
  assert.equal(item.audioLanguage, 'eng');
  assert.equal(item.audio[0].externalFile, sidecar);
  assert.equal(item.audio[0].streamIndex, 0);
  assert.equal(item.audio[1].streamIndex, 1);
  await manager.close();

  const restored = await fx.start();
  assert.equal(restored.getReadyEpisode(item.id).audio[0].externalFile, sidecar);
  await writeFile(sidecar, 'sidecar changed');
  await scan(restored);
  assert.equal(restored.getReadyEpisode(item.id), undefined);
});

test('an unavailable film root leaves series ready and preserves the film index; changed media loses approval', async t => {
  const fx = await fixture(t);
  const movie = await media(fx.filmLibraryRoot, 'Example Feature One 1990.mp4');
  await media(fx.libraryRoot, 'Daria/Season_01/S01E01.m4v');
  const manager = await fx.start();
  await scan(manager); await scan(manager);
  await manager.approve(movieId, { acknowledgeComplete: true });
  await manager.approve('daria', { acknowledgeComplete: true });
  const film = manager.getEpisodes().find(ep => ep.filmId === movieId);
  try {
    await rename(fx.filmLibraryRoot, fx.filmLibraryRoot + '-offline');
    await scan(manager);
    assert.equal(manager.publicSummary().scan.status, 'complete');
    assert.equal(manager.publicSummary().scan.filmsUnavailable, true);
    assert.equal(manager.getReadyEpisode(film.id), undefined);
    assert.ok(manager.getEpisode(film.id));
    assert.deepEqual(manager.getEpisodes().map(ep => ep.showId), ['daria']);
  } finally {
    await rename(fx.filmLibraryRoot + '-offline', fx.filmLibraryRoot);
  }
  await scan(manager);
  assert.ok(manager.getReadyEpisode(film.id));
  await writeFile(movie, 'changed test content');
  await scan(manager); await scan(manager);
  assert.equal(manager.getReadyEpisode(film.id), undefined);
  assert.equal(manager.publicSummary().films.find(row => row.id === movieId).canApprove, true);
});
