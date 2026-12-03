import test from 'node:test';
import assert from 'node:assert/strict';
import { displayTitle, displayAiringTitle } from '../public/titles.js';
import { publicPlaybackEpisode } from '../lib/http-dto.mjs';

test('release tags and show prefixes do not become fabricated episode titles', () => {
  assert.equal(displayTitle({ showTitle: 'Fixture Show', title: 'Fixture.Show 720p Russia WEB-DL', episode: 1 }), 'Серия 1');
  assert.equal(displayTitle({ showTitle: 'Fixture Cartoon', title: 'Fixture Cartoon s01e13 SATRip', episode: 13 }), 'Серия 13');
  assert.equal(displayTitle({ showTitle: 'Fixture Drama', title: 'Fixture Drama 2xRus Eng 1080p', episode: 4 }), 'Серия 4');
  assert.equal(displayTitle({ showTitle: 'Fixture Anime', title: 'Fixture Anime 720p', episode: 7 }), 'Серия 7');
});

test('playback DTOs prefer meaningful embedded or verified guide titles and otherwise use numbered series labels', () => {
  assert.deepEqual(publicPlaybackEpisode({ showId: 'nana', season: 1, episode: 7, number: 7,
    title: 'NANA' }, { embeddedTitle: 'The Room' }), {
    showId: 'nana', showTitle: 'Нана', season: 1, episode: 7, number: 7, title: 'The Room',
  });
  for (const [showId, title, episode] of [
    ['nana', 'NANA', 7],
    ['fixture-show', 'Fixture Show 720p Russia WEB-DL', 3],
    ['daria', 'The Big House', 10],
  ]) {
    const body = publicPlaybackEpisode({ showId, showTitle: 'Fixture Show', season: 2, episode, title }, { title, season: 2, episode });
    assert.equal(body.title, `Серия ${episode}`);
    assert.equal(body.season, 2);
    assert.equal(body.episode, episode);
    assert.equal(Object.hasOwn(body, 'embeddedTitle'), false);
  }
  const holiday = publicPlaybackEpisode({ showId: 'gossip-girl', showTitle: 'Fixture Show', season: 1, episode: 11,
    title: 'Fixture Show WEB-DL', holiday: { title: 'Римские каникулы', confidence: 'verified' } }, {});
  assert.equal(holiday.title, 'Римские каникулы');
  const unverified = publicPlaybackEpisode({ showId: 'gossip-girl', showTitle: 'Fixture Show', season: 1, episode: 12,
    title: 'Fixture Show WEB-DL', holiday: { title: 'Снежный бал', confidence: 'likely' } }, {});
  assert.equal(unverified.title, 'Серия 12');
});

test('real episode titles survive release cleanup without translation', () => {
  assert.equal(displayTitle({ title: 's04e03 A Tree Grows in Lawndale' }), 'A Tree Grows in Lawndale');
  assert.equal(displayTitle({ showTitle: 'Fixture Show', title: 'Fixture Show Into the Unknown 2xRus 3xEng Subs 1080p', episode: 1 }), 'Into the Unknown');
  assert.equal(displayTitle({ showTitle: 'Fixture Anime', title: 'Fixture Anime Stage', episode: 1 }), 'Stage');
});

test('raw episode title remains available for searching', () => {
  const episode = { title: 'S01E01 WEB-DL XviD', episode: 1 };
  assert.equal(displayTitle(episode), 'Серия 1');
  assert.equal(episode.title, 'S01E01 WEB-DL XviD');
});

test('show titles are stripped from metadata and with filename punctuation', () => {
  assert.equal(displayTitle({ showId: 'totally-spies', title: 'S01E04 Totally.Spies!: A Thing for Musicians' }), 'A Thing for Musicians');
  assert.equal(displayTitle({ showTitle: 'Made Up Show', title: 'Made.Up.Show: A Proper Episode' }), 'A Proper Episode');
});

test('release cleanup keeps legitimate title words and rejects punctuation residue', () => {
  assert.equal(displayTitle({ title: 'From Russia with Love' }), 'From Russia with Love');
  assert.equal(displayTitle({ title: 'S01E09 ...', id: 33 }), 'Серия 9');
  assert.equal(displayTitle({ showTitle: 'Fixture Show', title: 'Fixture Show Russia', episode: 3 }), 'Серия 3');
  assert.equal(displayTitle({ showId: 'daria', title: 'S01E10_Daria_The Big House!' }), 'The Big House!');
});

test('episode code supplies fallback number when explicit numbering is absent', () => {
  assert.equal(displayTitle({ title: 's02e05 SATRip' }), 'Серия 5');
  assert.equal(displayTitle({ title: 's02e05 ...', id: 33 }), 'Серия 5');
});

test('on-air labels use the Russian catalogue title and season/episode code', () => {
  assert.equal(displayAiringTitle({ showId: 'sex-and-city', showTitle: 'Fixture Show', season: 1, episode: 5,
    title: 'Fixture Show 2xRus Eng WEB-DL' }), 'Секс в большом городе · S01E05');
  assert.equal(displayAiringTitle({ showId: 'daria', showTitle: 'Daria', season: 4, episode: 3,
    title: 's04e03 A Tree Grows in Lawndale' }), 'Дарья · S04E03 «A Tree Grows in Lawndale»');
});

test('premiere and bumper labels retain a clean known episode title', () => {
  const episode = { showId: 'totally-spies', showTitle: 'Fixture Show', season: 1, episode: 4,
    title: 'S01E04 Fixture.Show: A Thing for Musicians WEB-DLRip Rus' };
  assert.equal(displayAiringTitle(episode), 'Тотали Спайс! · S01E04 «A Thing for Musicians»');
  assert.equal(displayAiringTitle({ showId: 'gossip-girl', season: 1, episode: 11,
    title: 'Gossip Girl Rus Eng', holiday: { title: 'Римские каникулы' } }), 'Сплетница · S01E11 «Римские каникулы»');
});

test('known release names and placeholder episode titles fall back to episode code', () => {
  assert.equal(displayAiringTitle({ showId: 'skins', showTitle: 'Fixture Show', season: 1, episode: 2,
    title: 'Fixture Show Tony AMZN DDP2 H 264' }), 'Молокососы · S01E02 «Tony»');
  assert.equal(displayAiringTitle({ showId: 'twin-peaks', showTitle: 'Twin Peaks', season: 1, episode: 1,
    title: 's01e01 AMZN' }), 'Твин Пикс · S01E01');
  assert.equal(displayAiringTitle({ showId: 'ugly-betty', showTitle: 'Fixture Series', season: 1, episode: 2,
    title: 'Fixture Series Rus WEB-DL' }), 'Дурнушка · S01E02');
  assert.equal(displayAiringTitle({ showId: 'sailor-moon', showTitle: 'Fixture Anime', season: 2, episode: 5,
    title: 'Fixture Anime S02E05 WEB-DL' }), 'Сейлор Мун · S02E05');
  assert.equal(displayAiringTitle({ showId: 'lain', season: 1, episode: 1,
    title: 'Serial Experiments Lain Episode 1' }), 'Эксперименты Лэйн · S01E01');
  assert.equal(displayAiringTitle({ showId: 'utena', season: 1, episode: 1,
    title: 'Shoujo Kakumei Utena Episode 1' }), 'Юная революционерка Утэна · S01E01');
});
