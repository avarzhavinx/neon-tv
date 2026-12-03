import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {computeStats} from '../lib/stats.mjs';
import {createNeonServer} from '../lib/server.mjs';

const NOW = 1_000_000_000_000;
const WEEK = 7 * 86_400_000;

function airing(overrides = {}) {
  const {start = 1000, end = 2000, duration = 1000, ...rest} = overrides;
  return {showId: 'show-a', showTitle: 'Шоу А', title: 'Серия 1', season: 1, episode: 1, id: 'a-1', start, end, duration, ...rest};
}

test('an empty history yields zeros and nulls, with no marathon or on-this-day', () => {
  const stats = computeStats([], {now: NOW});
  assert.equal(stats.totalAirings, 0);
  assert.equal(stats.premieres, 0);
  assert.equal(stats.repeats, 0);
  assert.equal(stats.premiereRatio, null);
  assert.deepEqual(stats.topShows, []);
  assert.deepEqual(stats.rotationProgress, []);
  assert.equal(stats.longestMarathon, null);
  assert.equal(stats.onThisDay, null);
  assert.equal(stats.films.count, 0);
  assert.deepEqual(stats.films.films, []);
});

test('premieres are first airings per identity; repeats and ratio follow', () => {
  const items = [
    airing({id: 'a-1', season: 1, episode: 1, start: 1000, end: 2000}),
    airing({id: 'a-2', season: 1, episode: 2, start: 2000, end: 3000}),
    airing({id: 'a-1b', season: 1, episode: 1, start: 3000, end: 4000}),
    {showId: 'film-f', filmId: 'film-f', kind: 'film', title: 'Фильм', start: 4000, end: 5000, duration: 1000},
    {showId: 'film-f', filmId: 'film-f', kind: 'film', title: 'Фильм', start: 5000, end: 6000, duration: 1000},
  ];
  const stats = computeStats(items, {now: 6000});
  assert.equal(stats.totalAirings, 5);
  assert.equal(stats.premieres, 3);
  assert.equal(stats.repeats, 2);
  assert.equal(stats.premiereRatio, 3 / 5);
});

test('a repeat outside the window stays a repeat when the first-aired date is known', () => {
  const items = [
    airing({id: 'a-1b', season: 1, episode: 1, start: 5000, end: 6000}),
    airing({id: 'a-1c', season: 1, episode: 1, start: 6000, end: 7000}),
  ];
  const firstAiredAt = item => (item.episode === 1 ? 1000 : undefined);
  const stats = computeStats(items, {now: 8000, firstAiredAt});
  assert.equal(stats.premieres, 0);
  assert.equal(stats.repeats, 2);
  assert.equal(stats.premiereRatio, 0);
});

test('hours per show are summed from durations and split between all-time and this week', () => {
  const items = [
    airing({id: 'a-old', start: NOW - 2 * WEEK, end: NOW - 2 * WEEK + 3_600_000, duration: 3600}),
    airing({id: 'a-new', start: NOW - 1_800_000, end: NOW - 1_800_000 + 1_800_000, duration: 1800}),
  ];
  const stats = computeStats(items, {now: NOW});
  const all = stats.hoursByShow.find(row => row.showId === 'show-a');
  assert.equal(all.hours, 1.5);
  assert.equal(all.airings, 2);
  const week = stats.weekHoursByShow.find(row => row.showId === 'show-a');
  assert.equal(week.hours, 0.5);
  assert.equal(week.airings, 1);
});

test('top shows are ordered by hours and capped at topCount', () => {
  const items = [
    airing({showId: 'x', showTitle: 'X', id: 'x-1', duration: 3600, start: 1000, end: 4600}),
    airing({showId: 'y', showTitle: 'Y', id: 'y-1', duration: 7200, start: 5000, end: 12200}),
    airing({showId: 'z', showTitle: 'Z', id: 'z-1', duration: 5400, start: 13000, end: 18400}),
  ];
  const stats = computeStats(items, {now: 20000, topCount: 2});
  assert.deepEqual(stats.topShows.map(row => row.showId), ['y', 'z']);
  assert.equal(stats.hoursByShow[0].showId, 'y');
});

test('the longest marathon is a run of the same show, broken by a film', () => {
  const items = [
    airing({id: 'x-1', showId: 'x', showTitle: 'X', episode: 1, start: 0, end: 1000, duration: 1000}),
    airing({id: 'x-2', showId: 'x', showTitle: 'X', episode: 2, start: 1000, end: 2000, duration: 1000}),
    {showId: 'film-f', filmId: 'film-f', kind: 'film', title: 'Фильм', start: 2000, end: 3000, duration: 1000},
    airing({id: 'x-3', showId: 'x', showTitle: 'X', episode: 3, start: 3000, end: 4000, duration: 1000}),
    airing({id: 'y-1', showId: 'y', showTitle: 'Y', episode: 1, start: 4000, end: 5000, duration: 1000}),
  ];
  const stats = computeStats(items, {now: 6000});
  assert.equal(stats.longestMarathon.showId, 'x');
  assert.equal(stats.longestMarathon.count, 2);
});

test('rotation progress counts distinct episodes in the current circle and the remainder', () => {
  const episodesByShow = new Map([['show-a', [{id: 'a-1'}, {id: 'a-2'}, {id: 'a-3'}]]]);
  const items = [
    airing({id: 'a-1', episode: 1, start: 0, end: 1000}),
    airing({id: 'a-2', episode: 2, start: 1000, end: 2000}),
    airing({id: 'a-3', episode: 3, start: 2000, end: 3000}),
    airing({id: 'a-1', episode: 1, start: 3000, end: 4000}),
  ];
  const stats = computeStats(items, {now: 5000, enabledShows: ['show-a'], episodesByShow});
  assert.equal(stats.rotationProgress.length, 1);
  assert.equal(stats.rotationProgress[0].aired, 1);
  assert.equal(stats.rotationProgress[0].total, 3);
  assert.equal(stats.rotationProgress[0].remaining, 2);
});

test('films are counted and listed with their airing totals', () => {
  const items = [
    {showId: 'film-f', filmId: 'film-f', kind: 'film', title: 'Фильм Ф', start: 1000, end: 2000, duration: 1000},
    {showId: 'film-f', filmId: 'film-f', kind: 'film', title: 'Фильм Ф', start: 2000, end: 3000, duration: 1000},
    {showId: 'film-g', filmId: 'film-g', kind: 'film', title: 'Фильм Г', start: 3000, end: 4000, duration: 1000},
  ];
  const stats = computeStats(items, {now: 5000});
  assert.equal(stats.films.count, 3);
  assert.deepEqual(stats.films.films.map(film => film.filmId), ['film-f', 'film-g']);
  assert.equal(stats.films.films[0].airings, 2);
});

test('onThisDay resolves the airing that was on exactly seven days earlier', () => {
  const target = NOW - WEEK;
  const items = [
    airing({id: 'a-1', start: target - 5000, end: target + 5000}),
  ];
  const stats = computeStats(items, {now: NOW});
  assert.equal(stats.onThisDay.id, 'a-1');
});

test('/api/stats serves a computed snapshot from the channel airing history', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-stats-'));
  await mkdir(path.join(root, 'public', 'art', 'films'), {recursive: true});
  await writeFile(path.join(root, 'public', 'index.html'), '<title>NEON</title>');
  const media = path.join(root, 'sample.mp4');
  await writeFile(media, '0123456789');
  const episodes = [{id: '001', number: 1, title: 'E1', season: 1, episode: 1, showId: 'totally-spies', showTitle: 'Тотали Спайс!', duration: 60}];
  const library = {
    state: {revision: 1},
    getEpisodes: async () => episodes,
    publicSummary: () => ({shows: [], totals: {readyCount: 0, discoveredCount: 0}, scan: {status: 'idle'}, revision: 1}),
    scan: () => ({status: 'running'}),
    approve: async () => ({}),
  };
  const plan = {enabledShows: ['totally-spies'], episodesPerShow: 2, pending: null, revision: 1};
  const channel = {
    state: plan,
    timeZone: 'Europe/Rome',
    now: () => Date.now(),
    airings: () => [{id: '001', showId: 'totally-spies', showTitle: 'Тотали Спайс!', season: 1, episode: 1, duration: 3600, start: 1_000_000_000, end: 1_000_003_600}],
    getPlan: async () => plan,
    getSchedule: async () => ({now: Date.now(), current: null, upcoming: [], revision: 1, timeZone: 'Europe/Rome'}),
    updatePlan: async () => plan,
  };
  const transcoder = {publicStatus: () => ({jobs: [], running: 0, queued: 0, cache: {}}), close: async () => {}, prepare: async () => ({status: 'ready'}), cachedFile: async () => null, pin: () => () => {}, retry: async () => ({})};
  const logger = {info() {}, warn() {}, error() {}, close: async () => {}};
  const app = await createNeonServer({root, config: {port: 0}, library, channel, transcoder, logger, autoScan: false, autoPlayout: false});
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, {recursive: true, force: true}); });
  const response = await fetch(url + '/api/stats');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.totalAirings, 1);
  assert.equal(body.premieres, 1);
  assert.equal(body.repeats, 0);
  assert.equal(body.hoursByShow[0].showId, 'totally-spies');
  assert.equal(body.rotationProgress[0].total, 1);
  assert.equal(body.rotationProgress[0].remaining, 0);
});

test('/api/stats classifies a repeat from the channel first-aired date, not the window', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-stats-first-'));
  await mkdir(path.join(root, 'public', 'art', 'films'), { recursive: true });
  await writeFile(path.join(root, 'public', 'index.html'), '<title>NEON</title>');
  const episodes = [{id: '001', number: 1, title: 'E1', season: 1, episode: 1, showId: 'totally-spies', showTitle: 'Тотали Спайс!', duration: 60}];
  const library = {
    state: {revision: 1},
    getEpisodes: async () => episodes,
    publicSummary: () => ({shows: [], totals: {readyCount: 0, discoveredCount: 0}, scan: {status: 'idle'}, revision: 1}),
    scan: () => ({status: 'running'}),
    approve: async () => ({}),
  };
  const plan = {enabledShows: ['totally-spies'], episodesPerShow: 2, pending: null, revision: 1};
  const firstStart = 1_000_000_000;
  const channel = {
    state: plan,
    timeZone: 'Europe/Rome',
    now: () => Date.now(),
    airings: () => [
      {id: '001', showId: 'totally-spies', showTitle: 'Тотали Спайс!', season: 1, episode: 1, duration: 3600, start: firstStart + 1000, end: firstStart + 4600},
      {id: '001', showId: 'totally-spies', showTitle: 'Тотали Спайс!', season: 1, episode: 1, duration: 3600, start: firstStart + 5000, end: firstStart + 8600},
    ],
    firstAiredAt: item => (item.showId === 'totally-spies' ? firstStart : undefined),
    getPlan: async () => plan,
    getSchedule: async () => ({now: Date.now(), current: null, upcoming: [], revision: 1, timeZone: 'Europe/Rome'}),
    updatePlan: async () => plan,
  };
  const transcoder = {publicStatus: () => ({jobs: [], running: 0, queued: 0, cache: {}}), close: async () => {}, prepare: async () => ({status: 'ready'}), cachedFile: async () => null, pin: () => () => {}, retry: async () => ({})};
  const logger = {info() {}, warn() {}, error() {}, close: async () => {}};
  const app = await createNeonServer({root, config: {port: 0}, library, channel, transcoder, logger, autoScan: false, autoPlayout: false});
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, {recursive: true, force: true}); });
  const response = await fetch(url + '/api/stats');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.totalAirings, 2);
  assert.equal(body.premieres, 0);
  assert.equal(body.repeats, 2);
});
