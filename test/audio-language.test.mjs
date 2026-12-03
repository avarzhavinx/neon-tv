import test from 'node:test';
import assert from 'node:assert/strict';
import { audioTrackLanguage, selectAudioTrack } from '../lib/audio-language.mjs';
import { audioForRelease } from '../lib/audio-releases.mjs';
import { setReleaseOverrides } from '../lib/release-overrides.mjs';
import { SHOWS } from '../lib/catalogue.mjs';
import { FILMS } from '../lib/films.mjs';

const order = (pattern, languages) => ({ pattern: pattern.source, flags: pattern.flags, languages });
const mislabeled = pattern => ({ pattern: pattern.source, flags: pattern.flags });

setReleaseOverrides({
  audioTrackOrders: [
    order(/\/Example\.Drama\.S0[12]E\d{2}\.WEB-DLRip\.releasehub\.\[team-cedar\]\.avi$/i, ['rus', 'eng']),
    order(/\/Example\.Drama\.S01\.WEB-DLRip - group-slate\/Example\.Drama\.S01E\d{2}\.WEB-DLRip\.avi$/i, ['rus', 'eng']),
    order(/\/Example\.Drama\.S02\.XviD\.HDRip\.Rus\.-group-maple\/Example\.Drama\.S02E\d{2}\.XviD\.HDRip\.Rus(?:\.group-amber)?\.-group-maple\.avi$/i, ['rus']),
    order(/\/Example\.Drama\.S03\.WEB-DLRip\.Russia\.-group-maple\/Example\.Drama\.S03E\d{2}\.WEB-DLRip\.Russia\.-group-maple\.avi$/i, ['rus', 'eng']),
    order(/\/Example Drama(?:-[23])?\/Example\.Drama\.s0[123]e\d{2}_rip by_group-elm\.mkv$/i, ['rus']),
    order(/\/Example\.Drama\.1997-2002\.dvdrip_\[archive-team-pine\]\/Season_0[1-5]\/s0[1-5]e\d{2}[^/]*\.avi$/i, ['rus', 'rus', 'eng']),
    order(/\/Example\.Drama\.1997-2002\.dvdrip_\[archive-team-pine\]\/(?:Season_05\/s05e12[^/]*|s0[45]eFinal_Series\.Finale)\.avi$/i, ['rus', 'eng']),
    order(/\/Example\.Movie_\(1999\)\.HDRip\.DVO\.AVO\.ENG_\[team-lantern\]\[RG\]\.avi$/i, ['rus', 'rus', 'eng']),
  ],
  mislabeledEnglishReleases: [
    mislabeled(/\/Example Show 1-6 Seasons\/[1-6] Season\/\d{1,3}(?:-\d{1,3})*[ ._-][^/]+\.mkv$/iu),
  ],
});

test('catalogue declares exactly the requested English programmes', () => {
  const expected = [
    'skins', 'euphoria', 'twin-peaks', 'gossip-girl', 'sex-and-city', 'daria',
    'film-sex-and-the-city-movie', 'film-sex-and-the-city-2',
    'film-daria-is-it-fall-yet', 'film-daria-is-it-college-yet',
    'film-mulholland-drive', 'film-virgin-suicides', 'film-mean-girls', 'film-clueless',
    'film-devil-wears-prada', 'film-devil-wears-prada-2',
  ].sort();
  const entries = [...SHOWS, ...FILMS];
  assert.deepEqual(entries.filter(entry => entry.audio === 'eng').map(entry => entry.id).sort(), expected);
  assert.ok(entries.filter(entry => !expected.includes(entry.id)).every(entry => entry.audio === 'rus'));
});

test('prefers explicit language tags, and uses title hints for unspecified languages', () => {
  for (const title of ['Original', 'English [5.1]', 'Original Eng']) {
    assert.equal(audioTrackLanguage({ language: 'und', title }), 'eng');
  }
  for (const title of ['Dub', 'MVO NTV', 'Rus 2.0', 'Russian', 'Многоголосый закадровый']) {
    assert.equal(audioTrackLanguage({ title }), 'rus');
  }
  assert.equal(audioTrackLanguage({ language: 'ru-RU', title: 'Original' }), 'rus');
  assert.equal(audioTrackLanguage({ language: 'jpn', title: 'Original' }), null);
  assert.equal(audioTrackLanguage({ title: 'English Dub' }), 'eng');
  assert.equal(audioTrackLanguage({ title: 'Dublin commentary' }), null);
  assert.deepEqual(selectAudioTrack([{ title: 'Original' }, { language: 'en-US' }], 'eng'),
    { index: 1, fallback: null });
});

test('English defaults to Russian and then the first track, while Russian is the programme default', () => {
  const tracks = [{ language: 'fra' }, { title: 'Многоголосый' }, { title: 'Original' }];
  assert.deepEqual(selectAudioTrack(tracks, 'eng'), { index: 2, fallback: null });
  assert.deepEqual(selectAudioTrack(tracks.slice(0, 2), 'eng'), { index: 1, fallback: 'rus' });
  assert.deepEqual(selectAudioTrack(tracks.slice(0, 1), 'eng'), { index: 0, fallback: 'first' });
  assert.deepEqual(selectAudioTrack(tracks), { index: 1, fallback: null });
  assert.deepEqual(selectAudioTrack(tracks.slice(0, 1)), { index: 0, fallback: null });
});

test('untagged releases retain the verified physical stream order', () => {
  const samples = [
    ['Example Drama/Example.Drama.S02E01.WEB-DLRip.releasehub.[team-cedar].avi', ['rus', 'eng']],
    ['Example.Drama.S01.WEB-DLRip - group-slate/Example.Drama.S01E03.WEB-DLRip.avi', ['rus', 'eng']],
    ['Example.Drama.S02.XviD.HDRip.Rus.-group-maple/Example.Drama.S02E01.XviD.HDRip.Rus.-group-maple.avi', ['rus']],
    ['Example.Drama.S02.XviD.HDRip.Rus.-group-maple/Example.Drama.S02E05.XviD.HDRip.Rus.group-amber.-group-maple.avi', ['rus']],
    ['Example.Drama.S03.WEB-DLRip.Russia.-group-maple/Example.Drama.S03E01.WEB-DLRip.Russia.-group-maple.avi', ['rus', 'eng']],
    ['Example Drama-3/Example.Drama.s03e01_rip by_group-elm.mkv', ['rus']],
    ['Example.Drama.1997-2002.dvdrip_[archive-team-pine]/Season_01/s01e01_Fictional.Episode.One.avi', ['rus', 'rus', 'eng']],
    ["Example.Drama.1997-2002.dvdrip_[archive-team-pine]/Season_05/s05e12_Sample.Episode.Twelve.avi", ['rus', 'eng']],
    ['Example.Drama.1997-2002.dvdrip_[archive-team-pine]/s05eFinal_Series.Finale.avi', ['rus', 'eng']],
  ];
  for (const [file, languages] of samples) {
    const tracks = languages.map((_, index) => ({ index, streamIndex: index + 1, language: '', title: '' }));
    const mapped = audioForRelease(`D:/Media/Shows/${file}`, tracks);
    assert.deepEqual(mapped.map(track => track.language), languages, file);
    assert.deepEqual(mapped.map(track => track.streamIndex), tracks.map(track => track.streamIndex), file);
    assert.ok(tracks.every(track => !track.language), 'the cached probe metadata is untouched');
  }
  const file = 'D:/Media/Shows/Example Drama/Example.Drama.s01e01_rip by_group-elm.mkv';
  assert.equal(audioForRelease(file, [{ index: 0, language: 'eng' }])[0].language, 'eng');
  assert.equal(audioForRelease(file, [{ index: 0 }, { index: 1 }])[0].language, undefined);
  assert.equal(audioForRelease('D:/Media/Shows/Example Drama/S01E01.mkv', [{ index: 0 }])[0].language, undefined);
});

test('a three-stream film release maps its DVO, AVO and ENG streams and selects English', () => {
  const file = 'D:/Media/Films/Example.Movie_(1999).HDRip/Example.Movie_(1999).HDRip.DVO.AVO.ENG_[team-lantern][RG].avi';
  const tracks = [
    { index: 0, streamIndex: 1, language: '', title: '' },
    { index: 1, streamIndex: 2, language: '', title: '' },
    { index: 2, streamIndex: 3, language: '', title: '' },
  ];
  const mapped = audioForRelease(file, tracks);
  assert.deepEqual(mapped.map(track => track.language), ['rus', 'rus', 'eng']);
  assert.deepEqual(mapped.map(track => track.streamIndex), [1, 2, 3]);
  assert.deepEqual(selectAudioTrack(mapped, 'eng'), { index: 2, fallback: null });
  assert.ok(tracks.every(track => !track.language), 'the cached probe metadata is untouched');
  assert.deepEqual(audioForRelease(file, tracks.slice(0, 2)).map(track => track.language), ['', ''],
    'the order only applies at the observed three-track count');
  const withExternal = audioForRelease(file, [...tracks, { index: 0, externalFile: 'P.V.ac3', language: 'rus' }]);
  assert.deepEqual(withExternal.map(track => track.language), ['rus', 'rus', 'eng', 'rus'],
    'the external P.V. Russian track is preserved');
});

test('single-track releases keep verified Russian fallback and select English when supplied', () => {
  const english = { index: 0, externalFile: 'English.ac3', language: 'eng' };
  const files = [
    'Example Drama/Example.Drama.s01e01_rip by_group-elm.mkv',
    'Example Drama-2/Example.Drama.s02e17_rip by_group-elm.mkv',
    'Example Drama-3/Example.Drama.s03e18_rip by_group-elm.mkv',
    'Example.Drama.S02.XviD.HDRip.Rus.-group-maple/Example.Drama.S02E20.XviD.HDRip.Rus.-group-maple.avi',
  ];
  for (const file of files) {
    const media = `D:/Media/Shows/${file}`;
    const tracks = [{ index: 0, language: 'und', title: 'Stereo' }];
    assert.deepEqual(selectAudioTrack(audioForRelease(media, tracks), 'eng'), { index: 0, fallback: 'rus' });
    const withExternal = audioForRelease(media, [...tracks, english]);
    assert.equal(withExternal[0].language, 'rus');
    assert.deepEqual(selectAudioTrack(withExternal, 'eng'), { index: 1, fallback: null });
    const withEmbedded = audioForRelease(media, [...tracks, { index: 1, language: 'eng' }]);
    assert.deepEqual(selectAudioTrack(withEmbedded, 'eng'), { index: 1, fallback: null });
  }
});

test('a mislabeled release fingerprint corrects misleading tags without changing probe metadata', () => {
  const input = [{ index: 0, streamIndex: 1, language: 'eng', title: 'Mono' }];
  const release = 'D:/Media/Shows/Example Show 1-6 Seasons/6 Season';
  const mapped = audioForRelease(`${release}/363. A Fictional Episode.mkv`, input);
  assert.equal(audioTrackLanguage(mapped[0]), 'rus');
  assert.equal(mapped[0].streamIndex, 1);
  assert.equal(input[0].language, 'eng');
  assert.equal(audioForRelease(`${release}/360. Another Fictional Episode.mkv`, [{ ...input[0], title: 'Stereo' }])[0].language, 'rus');
  assert.equal(audioForRelease('D:/Media/Shows/Fictional Together/S06E363.mkv', input)[0].language, 'eng');
});
