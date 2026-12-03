import test from 'node:test';
import assert from 'node:assert/strict';
import { premiereBadge, programmeSignature } from '../public/programme.js';

const airing = premiere => ({
  id: 'nana-1',
  kind: 'episode',
  showId: 'nana',
  showTitle: 'Нана',
  title: 'Episode 1',
  number: 1,
  season: 1,
  episode: 1,
  duration: 1440,
  blockId: 'anime-night',
  blockTitle: 'Ночной аниме',
  start: 1_000,
  end: 2_440,
  premiere,
});

test('premiere flag renders ПРЕМЬЕРА, ПОВТОР or no badge', () => {
  assert.deepEqual(premiereBadge(airing(true)), { className: 'programme-premiere', text: 'ПРЕМЬЕРА' });
  assert.deepEqual(premiereBadge(airing(false)), { className: 'programme-repeat', text: 'ПОВТОР' });
  assert.equal(premiereBadge(airing(undefined)), null);
  assert.equal(premiereBadge(airing(null)), null);
  assert.equal(premiereBadge({}), null);
});

test('programme signature changes when the premiere flag flips', () => {
  const signature = flag => programmeSignature([airing(flag)]);
  assert.equal(signature(true), signature(true));
  assert.notEqual(signature(true), signature(false));
  assert.notEqual(signature(true), signature(undefined));
  assert.match(signature(true), /true/);
});
