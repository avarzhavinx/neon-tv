import assert from 'node:assert/strict';
import test from 'node:test';
import { AiringHistory } from '../lib/airing-history.mjs';

test('forecasts do not write the premiere history and distinguish a repeat in the same forecast', () => {
  const history = new AiringHistory();
  const first = { id: 'a', showId: 'twin-peaks', season: 1, episode: 2, start: 100 };
  const repeat = { ...first, id: 'new-edition', start: 200 };
  assert.equal(history.record(first, 99), false);
  const out = history.annotate(null, [first, repeat]);
  assert.deepEqual(out.upcoming.map(item => item.premiere), [true, false]);
  assert.deepEqual(history.toJSON(), {});
});

test('the first broadcast stays a premiere across restarts and film or episode file replacements', () => {
  const show = { id: 'a', showId: 'euphoria', season: 1, episode: 2, start: 100 };
  const film = { id: 'b', kind: 'film', filmId: 'film-home-alone', showId: 'film-home-alone', start: 200 };
  const history = new AiringHistory();
  assert.equal(history.record(show, show.start), true);
  assert.equal(history.record(film, film.start), true);
  const restarted = new AiringHistory(JSON.parse(JSON.stringify(history)));
  const repeatFilm = { ...film, id: 'different-file', start: 300 };
  const repeatShow = { ...show, id: 'different-release', start: 400 };
  assert.equal(restarted.record(repeatFilm, 300), false);
  assert.equal(restarted.annotate(film, [repeatFilm, repeatShow]).current.premiere, true);
  assert.deepEqual(restarted.annotate(null, [repeatFilm, repeatShow]).upcoming.map(item => item.premiere), [false, false]);
});
