import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalEpisodeTitles, publicEpisode, publicPlaybackEpisode } from '../lib/http-dto.mjs';
import { FILM_BY_ID } from '../lib/films.mjs';
import { resetReleaseOverrides, setReleaseOverrides } from '../lib/release-overrides.mjs';

test('public film schedules always use the canonical catalogue title', () => {
  const filmId = 'film-sex-and-the-city-2';
  const result = publicEpisode({ kind: 'film', filmId, showId: filmId, title: 'Fixture Film 2xRus Eng', start: 10 });
  assert.equal(result.title, FILM_BY_ID[filmId].title);
  assert.equal(result.start, 10);
});

test('playback show titles fall back to a numbered series label when embedded metadata is absent', () => {
  const result = publicPlaybackEpisode({ kind: 'show', showId: 'nana', showTitle: 'NANA', title: 'Unverified fixture title', season: 1, episode: 3 },
    { id: 'nana-1-3', title: 'Unverified fixture title', season: 1, episode: 3 });
  assert.equal(result.showTitle, 'Нана');
  assert.equal(result.title, 'Серия 3');
  assert.equal(result.season, 1);
});

test('playback ignores placeholder metadata and unverified guide titles', () => {
  const airing = { showId: 'nana', episode: 3, holiday: { title: 'Unconfirmed', confidence: 'likely' } };
  const withoutTitle = publicPlaybackEpisode(airing, { embeddedTitle: 'Main video' });
  assert.equal(withoutTitle.title, 'Серия 3');
  assert.equal(withoutTitle.holiday.title, undefined);
  const embedded = publicPlaybackEpisode(airing, { embeddedTitle: 'The Porcelain Signal Blu-Ray 720p' });
  assert.equal(embedded.title, 'The Porcelain Signal');
});

test('local title markers trim release metadata from public schedule and playback titles', t => {
  setReleaseOverrides({ titleReleaseMarkers: [{ pattern: '\\bExampleGroup\\b', flags: 'i' }] });
  t.after(resetReleaseOverrides);
  const title = 'The Porcelain Signal_ExampleGroup_Archive';
  const airing = { showId: 'fixture-show', episode: 3, title };
  assert.equal(publicEpisode(airing).title, 'The Porcelain Signal');
  assert.equal(publicPlaybackEpisode(airing, { embeddedTitle: title }).title, 'The Porcelain Signal');
  assert.equal(airing.title, title);
});

test('programme title canonicalization preserves forecast fields and film anchors', () => {
  const entry = canonicalEpisodeTitles({ kind: 'film', filmId: 'film-sex-and-the-city-2', showId: 'film-sex-and-the-city-2',
    title: 'Fixture Film 2xRus Eng', showTitle: 'Sex and the City', filmAnchor: 'weekend-premiere', start: 10 });
  assert.equal(entry.title, FILM_BY_ID['film-sex-and-the-city-2'].title);
  assert.equal(entry.showTitle, entry.title);
  assert.equal(entry.filmAnchor, 'weekend-premiere');
  assert.equal(entry.start, 10);
});
