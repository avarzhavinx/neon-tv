import test from 'node:test';
import assert from 'node:assert/strict';
import { isHomeArchiveRelease, parseArchiveEpisode } from '../lib/pokemon-episodes.mjs';
import { setReleaseOverrides } from '../lib/release-overrides.mjs';

setReleaseOverrides({
  pokemonRelease: {
    folderPattern: /^\[SAMPLE-456\]\s*Fictional\s+Series\s+\[Disc,\s*Stream,\s*Archive\]$/i,
    episodePattern: /^\[SAMPLE-456\]\s*Fictional\s+Series\s+(\d{1,2})x(\d{1,3})\s+\((\d{3})\)\s+(.+?)\s+\[(?:Disc|Stream|Archive)\]\.(?:mkv|mp4|avi|m4v|mov|webm)$/i,
    seasonEnds: [82, 107],
  },
});

const release = '[SAMPLE-456] Fictional Series [Disc, Stream, Archive]';

function parse(name, root = release) {
  return parseArchiveEpisode(name, `${root}/${name}`);
}

test('detects only the configured release directory', () => {
  assert.equal(isHomeArchiveRelease(`${release}/episode.mkv`), true);
  assert.equal(isHomeArchiveRelease(`D:/media/${release}/episode.mkv`), true);
  assert.equal(isHomeArchiveRelease('Fictional Series Arc One/episode.mkv'), false);
  assert.equal(isHomeArchiveRelease('[SAMPLE-456] Fictional Series Later [Disc, Stream, Archive]/episode.mkv'), false);
});

test('maps validated global numbering across the first and second arc boundary', () => {
  assert.deepEqual(parse('[SAMPLE-456] Fictional Series 1x01 (001) Fictional Installment One [Disc].mkv'), {
    season: 1, episode: 1, title: 'Fictional Installment One',
  });
  assert.deepEqual(parse('[SAMPLE-456] Fictional Series 1x82 (082) Fictional Installment Eighty-Two [Stream].mkv'), {
    season: 1, episode: 82, title: 'Fictional Installment Eighty-Two',
  });
  assert.deepEqual(parse('[SAMPLE-456] Fictional Series 2x01 (083) Fictional Installment Eighty-Three [Stream].mkv'), {
    season: 2, episode: 1, title: 'Fictional Installment Eighty-Three',
  });
  assert.deepEqual(parse('[SAMPLE-456] Fictional Series 2x25 (107) Fictional Installment One Hundred Seven [Stream].mkv'), {
    season: 2, episode: 25, title: 'Fictional Installment One Hundred Seven',
  });
});

test('keeps the three omitted global numbers as gaps instead of rebasing later episodes', () => {
  const globals = [17, 19, 34, 36, 37, 39];
  const parsed = globals.map(global => {
    const name = `[SAMPLE-456] Fictional Series 1x${String(global).padStart(2, '0')} (${String(global).padStart(3, '0')}) Episode ${global} [Disc].mkv`;
    return parse(name);
  });
  assert.deepEqual(parsed.map(item => item?.episode), globals);
  assert.deepEqual([18, 35, 38].filter(global => parsed.some(item => item?.episode === global)), []);
});

test('rejects incomplete, unsupported, or contradictory episode names', () => {
  assert.equal(parse('[SAMPLE-456] Fictional Series 1x01 (002) Fictional Installment One [Disc].mkv'), null, 'global and local numbers must agree');
  assert.equal(parse('[SAMPLE-456] Fictional Series 2x03 Fictional Installment Three [Stream].mkv'), null, 'the global number is required');
  assert.equal(parse('[SAMPLE-456] Fictional Series 3x01 (108) A New Beginning [Disc].mkv'), null, 'later seasons are not part of this release');
  assert.equal(parse('[SAMPLE-456] Fictional Series 1x83 (083) Fictional Installment Eighty-Three [Stream].mkv'), null, 'season 1 cannot cross the arc boundary');
  assert.equal(parse('[SAMPLE-456] Fictional Series 2x03 (085) Fictional Installment Three [Stream].mkv', 'Fictional Series Arc Two'), null, 'a different release path must not be parsed');
  assert.equal(parse('[SAMPLE-456] Fictional Series 2x03 (085) Fictional Installment Three [Stream].nfo'), null, 'non-video sidecars are rejected');
});
