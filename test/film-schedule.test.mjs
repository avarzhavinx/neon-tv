import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DaypartScheduler } from '../lib/dayparts.mjs';
import { filmSlots } from '../lib/film-slots.mjs';
import { ChannelManager } from '../lib/channel.mjs';

const dateAt = (date, time, zone = '+01:00') => Date.parse(`${date}T${time}:00${zone}`);

function film(filmId, id = `ready-${filmId}`) {
  const titles = {
    'film-devil-wears-prada': 'Дьявол носит Prada',
    'film-home-alone': 'Один дома',
    'film-love-actually': 'Реальная любовь',
    'film-bridget-jones-diary': 'Дневник Бриджит Джонс',
    'film-sex-and-the-city-movie': 'Секс в большом городе',
  };
  return { kind: 'film', filmId, showId: filmId, id, title: titles[filmId], showTitle: titles[filmId], duration: 5400 };
}

function series(duration = 600) {
  return Array.from({ length: 100 }, (_, index) => ({
    kind: 'episode', showId: 'totally-spies', showTitle: 'Totally Spies', id: `spy-${index + 1}`,
    number: index + 1, title: `Episode ${index + 1}`, duration,
  }));
}

function formatLocal(time) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(time);
}

test('Friday film starts exactly at the local 21:00 anchor after grid-aligned episodes', () => {
  const epoch = dateAt('2027-01-08', '20:00');
  const scheduler = new DaypartScheduler({ episodes: series(600), films: [film('film-devil-wears-prada')], epoch });
  const result = scheduler.at(epoch, 16);
  const friday = [result.current, ...result.upcoming].find(item => item?.kind === 'film');
  assert.ok(friday);
  assert.equal(friday.filmId, 'film-devil-wears-prada');
  assert.equal(formatLocal(friday.start), '08/01/2027, 21:00');
  assert.equal(friday.blockTitle, 'Кино в пятницу');
});

test('Sunday family film starts exactly at the local 15:00 anchor', () => {
  const epoch = dateAt('2026-12-20', '14:00');
  const scheduler = new DaypartScheduler({ episodes: series(600), films: [film('film-home-alone')], epoch });
  const result = scheduler.at(epoch, 16);
  const sunday = [result.current, ...result.upcoming].find(item => item?.kind === 'film' && item.blockId === 'sunday-film');
  assert.ok(sunday);
  assert.equal(formatLocal(sunday.start), '20/12/2026, 15:00');
  assert.equal(sunday.filmId, 'film-home-alone');
});

test('Saturday arthouse film starts at 23:00 Rome time and prefers the arthouse catalogue', () => {
  const epoch = dateAt('2026-05-02', '22:00');
  const scheduler = new DaypartScheduler({ episodes: [], films: [film('film-in-the-mood-for-love'), film('film-devil-wears-prada')], epoch });
  const result = scheduler.at(epoch, 4);
  const slot = [result.current, ...result.upcoming].find(item => item?.blockId === 'arthouse-film');
  assert.ok(slot);
  assert.equal(slot.filmId, 'film-in-the-mood-for-love');
  assert.equal(formatLocal(slot.start), '02/05/2026, 23:00');
  assert.equal(slot.blockTitle, 'Арт-кино');
});

test('family films outside the holiday window air on Sunday and weekly selection rotates seven titles', () => {
  const titles = ['devil-wears-prada', 'mean-girls', 'legally-blonde', '13-going-on-30', 'princess-diaries', 'shes-the-man', 'clueless'];
  const films = titles.map(id => film('film-' + id));
  const slots = filmSlots({ films, from: dateAt('2026-05-01', '00:00'), through: dateAt('2026-06-17', '00:00') });
  const friday = slots.filter(slot => slot.blockId === 'friday-film');
  assert.equal(new Set(friday.slice(0, 7).map(slot => slot.film.filmId)).size, 7);
  const sunday = slots.find(slot => slot.blockId === 'sunday-film');
  assert.equal(sunday.film.filmId, 'film-princess-diaries');
  assert.match(formatLocal(sunday.target), /15:00$/);
});

test('a future film does not skip a show that can air in an intervening hard window', () => {
  const epoch = dateAt('2027-01-06', '18:00');
  const episodes = series(1200).map(ep => ({ ...ep, showId: 'gossip-girl', showTitle: 'Gossip Girl', season: 2 }));
  const scheduler = new DaypartScheduler({ episodes, films: [film('film-devil-wears-prada')], epoch });
  const result = scheduler.at(epoch, 4);
  assert.equal(result.phase, 'bumper');
  assert.equal(formatLocal(result.upcoming[0].start), '06/01/2027, 21:00');
  assert.equal(result.upcoming[0].showId, 'gossip-girl');
});

test('holiday candidates honor inclusive holidayWindow bounds and are unavailable outside them', () => {
  const homeAlone = film('film-home-alone');
  const onStart = filmSlots({ films: [homeAlone], from: dateAt('2026-12-15', '18:00'), through: dateAt('2026-12-15', '22:00') });
  const onEnd = filmSlots({ films: [homeAlone], from: dateAt('2027-01-07', '18:00'), through: dateAt('2027-01-07', '22:00') });
  const afterEnd = filmSlots({ films: [homeAlone], from: dateAt('2027-01-08', '18:00'), through: dateAt('2027-01-08', '22:00') });
  assert.equal(onStart[0]?.film.id, homeAlone.id);
  assert.equal(onEnd[0]?.film.id, homeAlone.id);
  assert.equal(afterEnd.some(slot => formatLocal(slot.target).startsWith('08/01/2027')), false);
});

test('December 31 prioritizes Love Actually and Bridget Jones in order near midnight', () => {
  const films = [film('film-love-actually'), film('film-bridget-jones-diary')];
  const slots = filmSlots({ films, from: dateAt('2026-12-31', '18:00'), through: dateAt('2026-12-31', '23:59') })
    .filter(slot => formatLocal(slot.target).startsWith('31/12/2026'));
  assert.deepEqual(slots.map(slot => [slot.film.filmId, formatLocal(slot.target)]), [
    ['film-love-actually', '31/12/2026, 19:00'],
    ['film-bridget-jones-diary', '31/12/2026, 21:30'],
  ]);
});

test('December 31 fills a missing special with a distinct approved holiday film', () => {
  const slots = filmSlots({
    films: [film('film-love-actually'), film('film-home-alone')],
    from: dateAt('2026-12-31', '18:00'), through: dateAt('2026-12-31', '23:59'),
  }).filter(slot => formatLocal(slot.target).startsWith('31/12/2026'));
  assert.deepEqual(slots.map(slot => slot.film.filmId), ['film-love-actually', 'film-home-alone']);
});

test('Friday rotation includes tie-ins even when Cinema titles are available', () => {
  const catalogued = [film('film-devil-wears-prada'), film('film-sex-and-the-city-movie')];
  const slots = filmSlots({ films: catalogued, from: dateAt('2027-01-01', '00:00'), through: dateAt('2027-04-01', '00:00') });
  assert.ok(slots.some(slot => slot.blockId === 'friday-film' && slot.film.filmId === 'film-sex-and-the-city-movie'));
});

test('Rome wall-time anchors keep their local hour across a DST change', () => {
  const anchorFilm = film('film-devil-wears-prada');
  const winter = filmSlots({ films: [anchorFilm], from: dateAt('2027-01-08', '00:00'), through: dateAt('2027-01-08', '23:00') });
  const summer = filmSlots({ films: [anchorFilm], from: dateAt('2027-10-29', '00:00', '+02:00'), through: dateAt('2027-10-29', '23:00', '+01:00') });
  assert.equal(formatLocal(winter.find(slot => slot.blockId === 'friday-film').target), '08/01/2027, 21:00');
  assert.equal(formatLocal(summer.find(slot => slot.blockId === 'friday-film').target), '29/10/2027, 21:00');
  assert.equal(summer.find(slot => slot.blockId === 'friday-film').target - winter.find(slot => slot.blockId === 'friday-film').target,
    294 * 24 * 60 * 60_000 - 60 * 60_000);
});

test('film-only dayparts emit a film at its anchor and never overlap the next airing', () => {
  const epoch = dateAt('2027-01-08', '20:58');
  const scheduler = new DaypartScheduler({ episodes: [], films: [film('film-devil-wears-prada')], epoch });
  const result = scheduler.at(epoch, 4);
  assert.equal(result.current, null);
  assert.equal(result.upcoming[0].kind, 'film');
  assert.equal(formatLocal(result.upcoming[0].start), '08/01/2027, 21:00');
  for (let index = 1; index < result.upcoming.length; index++) {
    assert.ok(result.upcoming[index].start >= result.upcoming[index - 1].end);
  }
});

test('film checkpoint resumes with the same future items and zero-film schedules retain their original shape', () => {
  const epoch = dateAt('2027-01-08', '20:00');
  const options = { episodes: series(600), films: [film('film-devil-wears-prada')], epoch };
  const before = new DaypartScheduler(options);
  const future = before.at(epoch, 18).upcoming;
  const checkpoint = before.checkpoint(epoch);
  const resumed = new DaypartScheduler({ ...options, checkpoint });
  assert.equal(resumed.checkpointRestored, true);
  assert.deepEqual(resumed.at(epoch, 18).upcoming, future);

  const legacy = new DaypartScheduler({ episodes: series(600), epoch });
  const item = legacy.at(epoch).current;
  assert.equal(item.kind, undefined);
  assert.deepEqual(Object.keys(item), ['id', 'number', 'title', 'duration', 'start', 'end', 'showId', 'showTitle', 'season', 'episode', 'blockTitle', 'blockId']);
});

test('ChannelManager keeps films out of the legacy rotation mode', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-tv-film-channel-'));
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    const now = dateAt('2027-01-08', '20:58');
    const library = { getEpisodes: async () => [...series(600), film('film-devil-wears-prada')] };
    const manager = new ChannelManager({ root, library, now: () => now, logger: { warn() {} } });
    await manager.init();
    const result = await manager.getSchedule({ now, count: 8 });
    assert.ok([result.current, ...result.upcoming].filter(Boolean).every(item => item.kind !== 'film'));
    await manager.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
