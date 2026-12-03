import test from 'node:test';
import assert from 'node:assert/strict';
import { SHOWS, matchesShowFolder, seasonHint, seriesEpisode } from '../lib/catalogue.mjs';
import { resetReleaseOverrides, setReleaseOverrides } from '../lib/release-overrides.mjs';

const show = id => SHOWS.find(item => item.id === id);

test('lineup caps include Twin Peaks The Return and stop Skins after season four', () => {
  assert.equal(show('twin-peaks').maxSeason, 3);
  assert.equal(seasonHint('twin-peaks', 'Twin Peaks-3/S03E01.mp4'), null);
  assert.equal(seasonHint('twin-peaks', 'Twin Peaks/The Return/Part 01.mp4'), 3);
  assert.equal(show('skins').maxSeason, 4);
});

test('Twin Peaks numbered folders and SxxE filenames keep regular seasons in range', () => {
  assert.equal(seasonHint('twin-peaks', 'Twin Peaks-2/Twin.Peaks.s02e01.mp4'), null);
  assert.equal(seasonHint('twin-peaks', 'Twin Peaks-3/Twin.Peaks.s03e01.mp4'), null);
  assert.equal(seasonHint('twin-peaks', 'Twin Peaks-3/The Return/Part 01.mp4'), 3);
});

test('configured sample alias maps release folders to Sailor Moon seasons R and S', t => {
  setReleaseOverrides({
    seriesAliases: { 'sailor-moon': [{ pattern: 'example[ ._-]*alias', flags: 'i' }] },
    seriesSeasonHints: { 'sailor-moon': [
      { pattern: 'example[ ._-]*alias[ ._-]*r\\b', flags: 'i', season: 2 },
      { pattern: 'example[ ._-]*alias[ ._-]*s\\b', flags: 'i', season: 3 },
    ] },
  });
  t.after(() => resetReleaseOverrides());
  assert.ok(matchesShowFolder(show('sailor-moon'), 'Example_Alias.R.(Season 2)'));
  assert.equal(seasonHint('sailor-moon', 'Example_Alias.R/01.mp4'), 2);
  assert.equal(seasonHint('sailor-moon', 'Example Alias S/01.mp4'), 3);
});

test('numbered Utena and Lain episodes receive their season slots', () => {
  assert.deepEqual(seriesEpisode('utena', 'Utena - 01.mp4'), { season: 1, episode: 1 });
  assert.deepEqual(seriesEpisode('utena', 'Utena - 39.mp4'), { season: 1, episode: 39 });
  assert.deepEqual(seriesEpisode('lain', 'Serial_Experiments_Lain_01.mkv'), { season: 1, episode: 1 });
});

test('configured sample collection maps absolute Cardcaptor Sakura episode numbers to seasons', t => {
  setReleaseOverrides({ seriesEpisodeRules: {
    'cardcaptor-sakura': {
      folderPattern: '^Example Collection$',
      episodePattern: '^(\\d{1,2})\\. .+\\.[^.]+$',
      seasonEnds: [35, 46, 70],
    },
  } });
  t.after(() => resetReleaseOverrides());
  assert.deepEqual(seriesEpisode('cardcaptor-sakura', 'Example Collection/36. Episode Title.mp4'), { season: 2, episode: 1 });
  assert.deepEqual(seriesEpisode('cardcaptor-sakura', 'Example Collection/47. Episode.mp4'), { season: 3, episode: 1 });
});
