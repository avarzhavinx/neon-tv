import test from 'node:test';
import assert from 'node:assert/strict';
import { FILMS, FILM_BY_ID, matchFilm } from '../lib/films.mjs';
import { setReleaseOverrides } from '../lib/release-overrides.mjs';

const loveActuallyFilmId = 'film-love-actually';
const homeAloneFilmId = 'film-home-alone';
const meanGirlsFilmId = 'film-mean-girls';
const cluelessFilmId = 'film-clueless';
const virginSuicidesFilmId = 'film-virgin-suicides';
const fallYetFilmId = 'film-daria-is-it-fall-yet';
const collegeYetFilmId = 'film-daria-is-it-college-yet';

setReleaseOverrides({
  releaseNames: {
    'Example Release 2003 Rip': loveActuallyFilmId,
    'Example.Release.2003.Hybrid.BDRip.x264.Rus.Eng-group-example': loveActuallyFilmId,
    'Example.Feature.1990.1080p.x264-GROUP': homeAloneFilmId,
    'Example.Feature.2004.1080p': meanGirlsFilmId,
    'Example Holiday [archive-example] [1080p]': loveActuallyFilmId,
    'Example Feature 1995 [1080p]': cluelessFilmId,
    'Example Series Finale One': fallYetFilmId,
    'Example Series Finale Two': collegeYetFilmId,
  },
  transliteratedAliases: {
    'film-clueless': ['Example Title'],
    'film-virgin-suicides': ['Example Other Title'],
  },
});

test('film catalogue has stable unique prefixed IDs and canonical tags', () => {
  assert.equal(FILMS.length, 34);
  assert.equal(new Set(FILMS.map(film => film.id)).size, FILMS.length);
  assert.ok(FILMS.every(film => film.id.startsWith('film-')));
  for (const film of FILMS) assert.equal(FILM_BY_ID[film.id], film);
  assert.deepEqual(FILM_BY_ID['film-daria-is-it-fall-yet'].tags, ['tie-in']);
  assert.deepEqual(FILM_BY_ID['film-devil-wears-prada'].tags, ['cinema']);
  assert.deepEqual(FILM_BY_ID['film-in-the-mood-for-love'].tags, ['arthouse']);
  for (const film of FILMS.filter(item => item.tags.includes('holiday'))) {
    assert.deepEqual(film.holidayWindow, { start: '12-15', end: '01-07' });
  }
});

test('holiday and Cinema films match English, Russian, and release folder names', () => {
  const examples = [
    ['Tokyo Godfathers (2003)/Tokyo.Godfathers.mp4', 'film-tokyo-godfathers'],
    ['Реальная любовь (2003).mp4', 'film-love-actually'],
    ['Отпуск по обмену/film.mp4', 'film-the-holiday'],
    ["Bridget.Jones's.Diary.2001.mp4", 'film-bridget-jones-diary'],
    ['Один дома (1990)/movie.mp4', 'film-home-alone'],
    ['Home.Alone.2.Lost.in.New.York.1992.mp4', 'film-home-alone-2'],
    ['Кошмар перед Рождеством (1993).mp4', 'film-nightmare-before-christmas'],
    ['The Family Stone (2005)/The.Family.Stone.mp4', 'film-family-stone'],
    ['The.Devil.Wears.Prada.2006.1080p.mp4', 'film-devil-wears-prada'],
    ['Дрянные девчонки (2004).mp4', 'film-mean-girls'],
    ['Блондинка в законе (2001).mp4', 'film-legally-blonde'],
    ['13 Going on 30 (2004).mp4', 'film-13-going-on-30'],
    ['Дневники принцессы (2001).mp4', 'film-princess-diaries'],
    ["She's the Man (2006).mp4", 'film-shes-the-man'],
    ['Clueless (1995).mp4', 'film-clueless'],
  ];
  for (const [path, id] of examples) assert.equal(matchFilm(path)?.id, id, path);
});

test('tie-in films match exact subtitles, including episode-coded specials in a series root', () => {
  const examples = [
    ['Sex.and.the.City.2008.mp4', 'film-sex-and-the-city-movie'],
    ['Sex and the City 2 (2010).mp4', 'film-sex-and-the-city-2'],
    ['NANA (2005)/NANA.mp4', 'film-nana-movie'],
    ['NANA.2.2006.mp4', 'film-nana-2'],
    ['Twin Peaks - Fire Walk with Me (1992).mp4', 'film-twin-peaks-fire-walk-with-me'],
    ['Cardcaptor Sakura The Movie (1999).mp4', 'film-cardcaptor-sakura-movie'],
    ['Cardcaptor Sakura The Sealed Card (2000).mp4', 'film-cardcaptor-sakura-sealed-card'],
    ['Sailor Moon R The Movie (1993).mp4', 'film-sailor-moon-r-movie'],
    ['Revolutionary Girl Utena The Adolescence of Utena (1999).mp4', 'film-utena-adolescence'],
    ['Collection/s04eFinal_Example.Series.Finale.One.mp4', fallYetFilmId],
    ['Collection/s05eFinal_Example.Series.Finale.Two.mp4', collegeYetFilmId],
  ];
  for (const [path, id] of examples) assert.equal(matchFilm(path)?.id, id, path);
  assert.equal(matchFilm('Collection/Season_01/s01e01_Fictional.Episode.One.mp4'), null);
  assert.equal(matchFilm('Daria'), null);
});

test('sequels, remakes, and unrelated near-matches do not claim registered films', () => {
  for (const path of [
    'Home Alone 3 (1997).mp4',
    'Home Alone 4 (2002).mp4',
    'Bridget Jones Baby.mp4',
    'Mean Girls 2 (2011).mp4',
    'Mean Girls (2024).mp4',
    'Princess Diaries 2 Royal Engagement.mp4',
    'Legally Blonde 2.mp4',
    'Sex and the City Season 1/s01e01.mp4',
    'NANA Season 1/s01e01.mp4',
    'Twin Peaks Season 1/s01e01.mp4',
    'Sailor Moon Crystal R.mp4',
    'Totally unrelated.mp4',
    'Ирония судьбы.mp4',
  ]) assert.equal(matchFilm(path), null, path);
  assert.equal(matchFilm('Home Alone 2 Lost in New York (1992).mp4')?.id, 'film-home-alone-2');
});

test('whole-title matching accepts release metadata but rejects suffixes, bad years, and contradictory child files', () => {
  const accepted = [
    ['Example.Feature.1990.1080p.x264-GROUP.mp4', homeAloneFilmId],
    ['The.Holiday.1080p.2006.mp4', 'film-the-holiday'],
    ['Example.Feature.2004.1080p.mp4', meanGirlsFilmId],
    ['Bridget.Jones’s.Diary.2001.1080p.mp4', 'film-bridget-jones-diary'],
    ['folder/The Family Stone 2005/movie.mp4', 'film-family-stone'],
    ['NANA (2005)/NANA.mp4', 'film-nana-movie'],
  ];
  for (const [path, id] of accepted) assert.equal(matchFilm(path)?.id, id, path);

  const rejected = [
    'Home.Alone.5.2012.1080p.mp4',
    'Home Alone II: Lost in New York.mp4',
    'Home Alone (1990)/Home.Alone.3.mp4',
    'Mean.Girls.(2024).1080p.mp4',
    'Mean Girls 2004 Extended Cut With Extra Words.mp4',
    'Legally Blonde II.mp4',
    'The Princess Diaries II Royal Engagement.mp4',
    'The Holiday (2007) 1080p.mp4',
    'Tokyo Godfathers (2002)/movie.mp4',
    'NANA Season 1/s01e01.mp4',
    'Sex and the City Season 1/s01e01.mp4',
    'The Holiday/trailer.mp4',
    'Mean Girls 2004/sample.mp4',
  ];
  for (const path of rejected) assert.equal(matchFilm(path), null, path);
});

test('catalogue titles are Russian display names while originals and IDs stay stable', () => {
  assert.equal(FILM_BY_ID['film-home-alone'].title, 'Один дома');
  assert.equal(FILM_BY_ID['film-home-alone'].originalTitle, 'Home Alone');
  assert.equal(FILM_BY_ID[fallYetFilmId].id, fallYetFilmId);
});

test('folder suffixes remain available for strict year and sequel checks', () => {
  assert.equal(matchFilm('Mean.Girls.2024/video.mp4'), null);
  assert.equal(matchFilm('Home.Alone.3/video.mp4'), null);
  assert.equal(matchFilm('Home.Alone.2/video.mp4')?.id, 'film-home-alone-2');
});

test('dual-title suffixes and bracketed tracker metadata remain matchable', () => {
  assert.equal(matchFilm('Example Holiday [archive-example] [1080p].mp4')?.id, loveActuallyFilmId);
  assert.equal(matchFilm('Example Feature 1995 [1080p].mp4')?.id, cluelessFilmId);
});

test('arthouse films match by title pattern without relying on release names', () => {
  const examples = [
    ['The Virgin Suicides (1999).mp4', 'film-virgin-suicides'],
    ['Hana&Alice/Hana&Alice.mp4', 'film-hana-and-alice'],
    ['Mulholland Drive (2001).mp4', 'film-mulholland-drive'],
    ['Любовное настроение (2000).mp4', 'film-in-the-mood-for-love'],
    ['Миллениум Мамбо (2001).mp4', 'film-millennium-mambo'],
    ['Падшие ангелы (1995).mp4', 'film-fallen-angels'],
  ];
  for (const [path, id] of examples) assert.equal(matchFilm(path)?.id, id, path);
  assert.equal(matchFilm('Ирония судьбы/movie.mp4'), null);
});

test('local release overrides map unusual stems and transliterated aliases', () => {
  assert.equal(matchFilm('Example.Release.2003.Rip.mp4')?.id, loveActuallyFilmId);
  assert.equal(matchFilm('Example.Release.2003.Hybrid.BDRip.x264.Rus.Eng-group-example.mp4')?.id, loveActuallyFilmId);
  assert.equal(matchFilm('Example Title (1995).mp4')?.id, cluelessFilmId);
  assert.equal(matchFilm('Example Other Title (1999).mp4')?.id, virginSuicidesFilmId);
});
