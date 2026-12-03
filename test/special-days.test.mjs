import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SHOWS } from '../lib/catalogue.mjs';
import { DaypartScheduler, showAllowedAt } from '../lib/dayparts.mjs';
import { withCountdown } from '../lib/interstitial-playout.mjs';
import { FillerScheduler } from '../lib/filler.mjs';
import { createSpecialDays, localDate } from '../lib/special-days.mjs';

const date = value => Date.parse(value);
const timeZone = 'Europe/Rome';
const epoch = date('2026-11-30T23:00:00Z');
const day = 86_400_000;
const config = JSON.parse(await readFile(new URL('../data/special-days.json', import.meta.url), 'utf8'));
const catalogue = JSON.parse(await readFile(new URL('../data/holiday-episodes.json', import.meta.url), 'utf8'));
const regular = SHOWS.flatMap(({ id }) => Array.from({ length: id === 'over-garden-wall' ? 6 : 24 }, (_, index) => ({
  id: id + '-regular-' + index, showId: id, showTitle: id, season: 1, episode: 200 + index,
  title: id, duration: id === 'over-garden-wall' ? 660 : 22 * 60,
})));
const festive = catalogue.map(({ show, season, episode }) => ({
  id: [show, season, episode].join('-'), showId: show, showTitle: show, season, episode,
  title: `Episode ${episode}`, duration: show === 'over-garden-wall' ? 690 : 23 * 60,
}));
const films = [
  ['home-alone', 103], ['home-alone-2', 120], ['the-holiday', 136], ['love-actually', 135],
  ['bridget-jones-diary', 97], ['nightmare-before-christmas', 76], ['tokyo-godfathers', 92],
].map(([name, minutes]) => ({ kind: 'film', filmId: 'film-' + name, showId: 'film-' + name, id: name, title: name, duration: minutes * 60 }));
const season = createSpecialDays(config, catalogue);
const build = (specialDays = season, extra = {}) => new DaypartScheduler({
  episodes: [...regular, ...festive], epoch, timeZone, films, specialDays, ...extra,
});

test('holiday ramp increases density in natural show slots, with five days between repeats', () => {
  const rows = build().airingsThrough(epoch + 23 * day - 1);
  const airings = rows.filter(ep => ep.holiday);
  const days = new Map();
  const last = new Map();
  for (const ep of airings) {
    const local = localDate(ep.start, timeZone);
    const dayNumber = Number(local.date.slice(-2));
    days.set(dayNumber, (days.get(dayNumber) ?? 0) + 1);
    assert.ok(showAllowedAt(ep.showId, local.hour), ep.id);
    assert.ok(ep.start - (last.get(ep.id) ?? -Infinity) >= 5 * day, ep.id);
    assert.equal(ep.holiday.featured, true);
    assert.equal(ep.title, ep.holiday.title);
    assert.notEqual(ep.holiday.theme, 'thanksgiving-skip');
    last.set(ep.id, ep.start);
  }
  assert.deepEqual([...days].filter(([n]) => n <= 10), [[1, 1], [4, 1], [7, 1], [10, 1]]);
  for (let n = 11; n <= 19; n++) assert.equal(days.get(n), 1, 'December ' + n);
  for (let n = 20; n <= 23; n++) assert.ok(days.get(n) >= 2 && days.get(n) <= 3, 'December ' + n);
});

test('holiday specials only occupy their configured dates and the midnight overlay is gapless', () => {
  const scheduler = build();
  const rows = scheduler.airingsThrough(date('2027-01-14T01:00:00Z'));
  for (let index = 1; index < rows.length; index++) assert.ok(rows[index - 1].end <= rows[index].start, rows[index].id);
  const dateOf = item => localDate(item.start, timeZone).date.slice(5);
  const specialFilms = rows.filter(item => item.kind === 'film' && item.special);
  assert.deepEqual(specialFilms.filter(item => dateOf(item) === '12-24').map(item => item.id), ['home-alone', 'the-holiday']);
  assert.deepEqual(specialFilms.filter(item => dateOf(item) === '12-25').map(item => item.id), ['home-alone-2', 'love-actually', 'nightmare-before-christmas']);
  assert.deepEqual(specialFilms.filter(item => dateOf(item) === '12-31').map(item => item.id), ['bridget-jones-diary', 'love-actually']);
  assert.deepEqual(specialFilms.filter(item => dateOf(item) === '01-06').map(item => item.id), ['tokyo-godfathers']);
  assert.ok(specialFilms.every(item => ['12-24', '12-25', '12-31', '01-06'].includes(dateOf(item))));
  const midnight = date('2026-12-31T23:00:00Z');
  const countdown = season.status(midnight, timeZone).countdown;
  assert.deepEqual([countdown.start, countdown.midnight, countdown.end], [midnight - 300_000, midnight, midnight + 300_000]);
  assert.equal(season.status(midnight - day, timeZone).countdown, null);
  assert.ok(scheduler.at(midnight, 2).current.end <= countdown.start);
  assert.equal(scheduler.at(midnight, 2).upcoming[0].start, countdown.end);
  assert.deepEqual(withCountdown([], countdown).map(item => [item.start, item.end]),
    [[countdown.start, midnight], [midnight, midnight + 1000], [midnight + 1000, countdown.end]]);
  assert.deepEqual(withCountdown([], countdown).map(item => item.media), [
    { type: 'countdown', start: midnight - 300_000, duration: 301, sourceOffset: 0 },
    { type: 'countdown', start: midnight - 300_000, duration: 301, sourceOffset: 300 },
    { type: 'ident', variant: 'newyear' },
  ]);
  const asset = { source: 'C:/NEON/neon-newyear-countdown.mp4', size: 2_000_000, mtimeMs: 42 };
  assert.deepEqual(withCountdown([], countdown, asset)[0].media, {
    type: 'countdown', start: midnight - 300_000, duration: 301, sourceOffset: 0, ...asset,
  });
  assert.ok(season.status(midnight - 1.5 * day, timeZone).banners.some(banner => banner.id === 'new-year-eve' && banner.tomorrow));
});

test('an empty configuration and a ramp without catalogue both preserve the original grid', () => {
  const until = epoch + 2 * day;
  const baseline = build(null).airingsThrough(until);
  assert.deepEqual(build(createSpecialDays()).airingsThrough(until), baseline);
  assert.deepEqual(build(createSpecialDays({ ramp: config.ramp })).airingsThrough(until), baseline);
});

test('a compact checkpoint keeps festive choices and the five-day exclusion', () => {
  const on = date('2026-12-21T20:00:00Z');
  const original = build();
  const checkpoint = original.checkpoint(on);
  const restored = build(season, { checkpoint });
  assert.equal(restored.checkpointRestored, true);
  assert.deepEqual(restored.at(on + 3 * day, 30), original.at(on + 3 * day, 30));
});

test('a special broadcast can fill a long programme gap without any approved clips', () => {
  const from = date('2026-12-24T17:00:00Z');
  const end = from + 180_000;
  const programmes = [{id:'before',start:from-1,end:from}, {id:'after', start:end,end:end+1,special:'Сочельник'}];
  const items = new FillerScheduler().schedule({programmes,from,to:end,timeZone,fillGaps:true});
  assert.equal(items[0].start,from);
  assert.equal(items.at(-1).end,end);
  for(let index=1;index<items.length;index++)assert.equal(items[index].start,items[index-1].end);
  assert.ok(items.some(item=>item.loopSeconds===7&&item.media.variant==='special'));
});
