import test from 'node:test';
import assert from 'node:assert/strict';
import { editorialSearch, selectTickerItems, teletextPages, teletextRows } from '../public/portal-features.js';
import { teletextAiringRows } from '../public/teletext.js';
import { onAirArchiveClip } from '../public/titles.js';

const now = Date.UTC(2026, 11, 1, 15);

test('global editorial search matches title, original title, aliases and builds local links', () => {
  const data = {
    shows: { spies: { title: 'Тотали Спайс!', aliases: ['Totally Spies!'] } },
    films: { film: { title: 'Реальная любовь', originalTitle: 'Love Actually', aliases: ['Любовь'] } },
  };
  assert.equal(editorialSearch(data, 'totally spies')[0].href, '/shows/spies');
  assert.equal(editorialSearch(data, 'LOVE ACTUALLY')[0].href, '/cinema#film');
  assert.equal(editorialSearch(data, 'любовь')[0].id, 'film');
  assert.deepEqual(editorialSearch(data, '   '), []);
});

test('ticker prioritizes film, premiere, tonight and dated special banners', () => {
  const programme = {
    now,
    timeZone: 'Europe/Rome',
    current: { kind: 'show', showId: 'alpha', showTitle: 'Alpha', start: now - 3600000, end: now + 1000 },
    upcoming: [
      { kind: 'film', title: 'Cinema', start: now + 1000, end: now + 3600000 },
      { kind: 'show', showId: 'sex-and-city', showTitle: 'Sex and the City', season: 1, episode: 5,
        title: '2xRus Eng WEB-DL', premiere: true, start: now + 7 * 3600000, end: now + 8 * 3600000 },
    ],
    specials: { banners: [{ title: 'Special today', date: '2026-12-01' }, { title: 'Special tomorrow', date: '2026-12-02' }] },
  };
  const items = selectTickerItems(programme, now);
  assert.deepEqual(items.map(item => item.type), ['СКОРО В КИНО', 'ПРЕМЬЕРА', 'СЕГОДНЯ НОЧЬЮ', 'СЕГОДНЯ', 'ЗАВТРА']);
  assert.equal(items[1].href, '/shows/sex-and-city');
  assert.equal(items[1].text, 'Секс в большом городе · S01E05');
  assert.equal(items[4].text, 'Special tomorrow');
});

test('ticker marks the 00–06 Rome window as tonight even after midnight', () => {
  const afterMidnight = Date.UTC(2026, 11, 1, 23);
  const items = selectTickerItems({
    now: afterMidnight,
    timeZone: 'Europe/Rome',
    upcoming: [{ kind: 'show', showId: 'night', showTitle: 'Night', start: afterMidnight + 2 * 3600000, end: afterMidnight + 3 * 3600000 }],
  }, afterMidnight);
  assert.equal(items[0].type, 'СЕГОДНЯ НОЧЬЮ');
});

test('teletext offers fixed base pages, show pages from 104, and exactly 24 by 40 cells', () => {
  const shows = Object.fromEntries(Array.from({length: 19}, (_, index) => [`show-${index + 1}`, { title: `Show ${index + 1}` }]));
  const pages = teletextPages({ shows });
  assert.deepEqual(pages.slice(0, 4).map(item => item.number), [100, 101, 102, 103]);
  assert.equal(pages[4].number, 104);
  assert.equal(pages[4].showId, 'show-1');
  assert.equal(pages.filter(item => item.number >= 104 && item.number < 400).length, 19);
  assert.deepEqual(pages.slice(-2).map(item => item.number), [400, 410]);
  const rows = teletextRows(['INDEX', 'A'.repeat(55)]);
  assert.equal(rows.length, 24);
  assert.ok(rows.every(row => row.length === 40));
  assert.equal(rows[1], 'A'.repeat(40));
});

test('teletext wraps long canonical airing labels without losing episode titles', () => {
  const rows = teletextAiringRows({ start: now, showId: 'sex-and-city', showTitle: 'Sex and the City', season: 1, episode: 6,
    title: 'Sex and the City s01e06 Secret Sex' });
  assert.ok(rows.length > 1);
  assert.ok(rows.every(row => [...row].length <= 40));
  assert.match(rows.join(' '), /«Secret Sex»/);
});

test('teletext preserves the archive title and channel during the exact clip interval', () => {
  const clip = { start: now, end: now + 6000, title: 'Artist — Song (MTV, 2001)' };
  const guide = { archiveClips: [clip] };
  assert.equal(onAirArchiveClip(guide, now - 1), null);
  assert.equal(onAirArchiveClip(guide, now), clip);
  assert.equal(onAirArchiveClip(guide, clip.end), null);
  assert.match(teletextAiringRows(clip, 'Europe/Rome', clip.title).join(' '), /Artist — Song \(MTV, 2001\)/);
});
