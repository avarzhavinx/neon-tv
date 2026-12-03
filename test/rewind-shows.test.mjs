import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChannelManager } from '../lib/channel.mjs';
import { createSpecialDays } from '../lib/special-days.mjs';
import { listBackups } from '../lib/state-backup.mjs';

const episode = (showId, number, duration = 60) => ({
  id: `${showId}-${number}`, showId, season: 1, episode: number, number,
  title: `Episode ${number}`, duration,
});

async function fixture(t, { extras = [], specialDays, backupChannelState } = {}) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'neon-rewind-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'state');
  await mkdir(path.join(root, 'data'), { recursive: true });
  const epoch = Date.parse('2026-12-02T12:00:00Z');
  const state = {
    revision: 7, mode: 'dayparts', timeZone: 'Europe/Rome', epoch,
    enabledShows: ['totally-spies', 'daria', 'pokemon'], episodesPerShow: 1,
    startEpisodes: {}, pending: null,
  };
  await writeFile(path.join(root, 'data', 'channel.json'), JSON.stringify(state));
  const episodes = ['totally-spies', 'daria', 'pokemon'].flatMap(showId =>
    Array.from({ length: 4 }, (_, index) => episode(showId, index + 1)));
  episodes.push(...extras);
  const library = { getEpisodes: () => episodes };
  let now = epoch + 5_000;
  const make = () => new ChannelManager({ root, library, logger: { warn() {} }, now: () => now, specialDays, backupChannelState });
  const manager = await make().init();
  t.after(() => manager.close());
  return { parent, root, state, episodes, make, manager, setTime: value => { now = value; } };
}

test('rewinds chosen shows at the next programme while preserving excluded progress and elapsed history', async t => {
  const { parent, root, state, make, manager, setTime } = await fixture(t);
  const original = await manager.getSchedule({ now: state.epoch, count: 128 });
  const aired = [original.current, ...original.upcoming].filter(item => item.start < state.epoch + 60 * 60_000);
  assert.ok(aired.length >= 2);
  const now = Math.max(state.epoch + 5_000, aired.at(-1).start + 5_000);
  setTime(now);
  for (const item of aired) await manager.recordAiring(item);

  const liveBefore = await manager.getSchedule({ now, count: 128 });
  const nextExcludedBefore = liveBefore.upcoming.find(item => item.showId === 'totally-spies');
  assert.ok(nextExcludedBefore);
  const beforePlan = await manager.getPlan();
  const result = await manager.rewindShows({
    shows: ['totally-spies', 'daria', 'pokemon'],
    exceptShows: ['totally-spies'],
  });

  assert.deepEqual((await manager.getSchedule({ now, count: 1 })).current, liveBefore.current,
    'the episode already on air stays current');
  assert.equal(result.effectiveAt, liveBefore.upcoming[0].start,
    'the rewind starts at the next planner slot');
  assert.deepEqual(result.rewoundShows, ['daria', 'pokemon'], 'exclusions win over the requested list');
  assert.ok(result.revision > beforePlan.revision);
  assert.equal((await manager.getPlan()).revision, result.revision);

  const atBoundary = await manager.getSchedule({ now: result.effectiveAt, count: 20 });
  assert.equal(atBoundary.current.start, result.effectiveAt);
  const following = [atBoundary.current, ...atBoundary.upcoming];
  assert.equal(following.find(item => item.showId === 'totally-spies')?.id, nextExcludedBefore.id,
    'the excluded show keeps its exact next episode');
  assert.equal(following.find(item => item.showId === 'daria')?.id, 'daria-1');
  assert.equal(following.find(item => item.showId === 'pokemon')?.id, 'pokemon-1');

  const expectedHistory = aired.map(item => item.id);
  assert.deepEqual(manager.airings(now).map(item => item.id), expectedHistory,
    'rewinding the future does not rewrite the actual chronological airing log');
  const firstDaria = aired.find(item => item.id === 'daria-1');
  assert.equal(manager.firstAiredAt(firstDaria), firstDaria.start);
  const replay = following.find(item => item.id === 'daria-1');
  assert.equal(manager.annotateArchive([replay])[0].premiere, false,
    'replayed episode remains classified as a repeat');

  const [backup] = await listBackups(path.join(parent, 'neon-tv-backups'));
  assert.ok(backup, 'a pre-rewind state backup is created');
  const backedUpState = JSON.parse(await readFile(path.join(backup.dir, 'data', 'channel.json'), 'utf8'));
  assert.equal(backedUpState.revision, beforePlan.revision);
  assert.deepEqual(backedUpState.enabledShows, state.enabledShows);

  await manager.close();
  const restarted = await make().init();
  t.after(() => restarted.close());
  const afterRestart = await restarted.getSchedule({ now: result.effectiveAt, count: 20 });
  assert.equal(afterRestart.current.id, atBoundary.current.id);
  assert.equal(afterRestart.current.start, atBoundary.current.start);
  assert.deepEqual(afterRestart.upcoming.map(item => [item.id, item.start]),
    atBoundary.upcoming.map(item => [item.id, item.start]),
    'rewind progression survives a process restart');
  assert.equal(restarted.firstAiredAt(firstDaria), firstDaria.start);
});

test('default rewind skips films and featured holidays resume after the first episode', async t => {
  const film = { kind: 'film', id: 'home-alone', filmId: 'film-home-alone', showId: 'film-home-alone', title: 'Home Alone', duration: 3600 };
  const specialDays = createSpecialDays({
    ramp: [{ from: 2, to: 2, every: 1, hours: [14] }],
    days: [{ id: 'special', date: '12-02', title: 'Special', films: [{ at: '16:30', ids: [film.filmId] }] }],
  }, [{ show: 'pokemon', season: 1, episode: 4, title: 'Winter', theme: 'winter', confidence: 'verified' }]);
  const { state, manager, setTime } = await fixture(t, { extras: [film], specialDays });
  const now = state.epoch + 56 * 60_000;
  setTime(now);
  const before = await manager.getSchedule({ now, hours: 6 });
  const result = await manager.rewindShows({ exceptShows: ['totally-spies'] });
  const after = await manager.getSchedule({ now, hours: 6 });
  assert.deepEqual(result.rewoundShows, ['daria', 'pokemon']);
  const pokemon = after.upcoming.filter(item => item.showId === 'pokemon');
  assert.equal(pokemon[0]?.id, 'pokemon-1');
  assert.equal(pokemon.find(item => item.holiday?.featured)?.id, 'pokemon-4');
  const beforeFilm = before.upcoming.find(item => item.kind === 'film');
  assert.ok(beforeFilm);
  assert.deepEqual(after.upcoming.find(item => item.kind === 'film'), beforeFilm);
});

test('a backup failure leaves the persisted state and forecast intact', async t => {
  const { root, manager } = await fixture(t, {
    backupChannelState: async () => { throw new Error('Backup destination unavailable'); },
  });
  const file = path.join(root, 'data', 'channel.json');
  const before = await manager.getSchedule();
  const persisted = await readFile(file, 'utf8');
  await assert.rejects(manager.rewindShows(), { code: 'STORAGE_ERROR' });
  assert.equal(await readFile(file, 'utf8'), persisted);
  assert.deepEqual(await manager.getSchedule(), before);
});
