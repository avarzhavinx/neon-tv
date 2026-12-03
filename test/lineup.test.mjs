import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SHOWS, seasonHint } from '../lib/catalogue.mjs';
import { DEFAULT_DAYPARTS, DaypartScheduler, HARD_SHOW_WINDOWS, eligibleDaypartEpisode, showAllowedAt } from '../lib/dayparts.mjs';
import { LibraryManager } from '../lib/library.mjs';

const showFor = relative => SHOWS.find(show => show.folderPattern.test(relative))?.id;
const NEW_SHOWS = ['twin-peaks', 'pokemon', 'skins', 'euphoria', 'utena', 'paranoia-agent', 'lain', 'ugly-betty', 'cardcaptor-sakura'];
const OLD_SHOWS = ['totally-spies', 'happy-together', 'nana', 'paradise-kiss', 'gossip-girl', 'sex-and-city', 'daria', 'hey-arnold', 'over-garden-wall', 'sailor-moon'];

test('registry has the new shows with the requested season limits', () => {
  const limits = Object.fromEntries(SHOWS.map(show => [show.id, show.maxSeason]));
  assert.deepEqual(NEW_SHOWS.map(id => limits[id]), [3, 2, 4, 2, 1, 1, 1, 4, 3]);
  assert.equal(limits['sailor-moon'], 3);
  assert.equal(new Set(SHOWS.map(show => show.id)).size, SHOWS.length);
  for (const show of SHOWS) assert.ok(show.title && show.description, show.id);
});

test('folder patterns match typical English and Russian torrent folder names', () => {
  const cases = {
    'twin-peaks': ['Twin Peaks (1990-1991)', 'Twin.Peaks.S01', 'Твин Пикс 1-2 сезоны', 'twin_peaks/Season 1/x.mp4'],
    pokemon: ['Pokemon Indigo League', 'Pokémon - Orange Islands', 'Pokemoń S01', 'Покемон 1 сезон', 'Pokemon.S02.Adventures.in.the.Orange.Islands'],
    skins: ['Skins (UK) Season 1', 'Skins.S03', 'Skins 2007', 'skins/S01E01.mp4', 'Молокососы 1-7 сезоны'],
    euphoria: ['Euphoria (2019) S01', 'Euphoria.US.S02', 'Эйфория / Euphoria'],
    utena: ['Revolutionary Girl Utena', 'Shoujo Kakumei Utena', 'Юная революционерка Утэна', 'Революционная девушка Утена', 'Utena'],
    'paranoia-agent': ['Paranoia Agent', 'Mousou Dairinin', 'Paranoia.Agent.2004', 'Агент паранойи'],
    lain: ['Serial Experiments Lain', 'Serial.Experiments.Lain.1998', 'Lain', 'Лэйн', 'Эксперименты Лэйн', 'Эксперименты Лейн'],
    'ugly-betty': ['Ugly Betty S01-S04', 'Ugly.Betty.S02E05', 'Дурнушка (Ugly Betty)'],
    'cardcaptor-sakura': ['Cardcaptor Sakura', 'Card Captor Sakura 1998', 'Cardcaptor.Sakura.S02', 'Сакура - собирательница карт', 'Сакура собирательница карт', 'Сакура — собирательница карт'],
  };
  for (const [id, folders] of Object.entries(cases)) for (const folder of folders) assert.equal(showFor(`${folder}/01.mp4`), id, folder);
});

test('new patterns do not steal other folders and old shows keep priority', () => {
  for (const folder of ['Skinsuit Diaries', 'Hot Skinsuit', 'Routena', 'Постер Сакура', 'Сакура Wars', 'Sakura Wars', 'Betty La Fea', 'Lainie', 'Serial Killers', 'Poke Park']) {
    assert.equal(showFor(`${folder}/01.mp4`), undefined, folder);
  }
  assert.equal(showFor('Sailor Moon R/Sailor Moon R - 01.mp4'), 'sailor-moon');
  assert.equal(showFor('Totally Spies/S01E05 Euphoria.mp4'), 'totally-spies');
  assert.equal(showFor('Gossip Girl/S02E01 Skins and Bones.mp4'), 'gossip-girl');
  assert.equal(showFor('Daria/Season 1/01 Pilot.mp4'), 'daria');
  assert.equal(showFor('Hey Arnold/S01E01.mp4'), 'hey-arnold');
  assert.equal(showFor('NANA/S01E01.mp4'), 'nana');
  assert.equal(showFor('Sex and the City/S01E01.mp4'), 'sex-and-city');
  assert.equal(showFor('Счастливы вместе/1 Сезон/01.mp4'), 'happy-together');
});

test('season hints map Sailor Moon R/S and Pokemon sagas, and push later sagas out', () => {
  const hint = (id, rel) => seasonHint(id, rel);
  assert.equal(hint('sailor-moon', 'Sailor Moon R/Sailor Moon R - 01.mp4'), 2);
  assert.equal(hint('sailor-moon', 'Sailor Moon S (1994)/01.mp4'), 3);
  assert.equal(hint('sailor-moon', 'Sailor.Moon.R.S01E05.mp4'), 2);
  assert.equal(hint('sailor-moon', 'Сейлор Мун R/01.mp4'), 2);
  assert.equal(hint('sailor-moon', 'Сейлор Мун S/01.mp4'), 3);
  assert.equal(hint('sailor-moon', 'Sailor Moon SuperS/01.mp4'), 4);
  assert.equal(hint('sailor-moon', 'Sailor Moon Sailor Stars/01.mp4'), 5);
  for (const plain of ['Sailor Moon/Sailor Moon - 01.mp4', 'Sailor Moon/Sailor.Moon.S01E01.mp4', 'Sailor Moon Remastered/01.mp4', 'Sailor Moon Season 1/01.mp4']) {
    assert.equal(hint('sailor-moon', plain), null, plain);
  }
  assert.equal(hint('pokemon', 'Pokemon Indigo League/01.mp4'), 1);
  assert.equal(hint('pokemon', 'Pokemon - Orange Islands/01.mp4'), 2);
  assert.equal(hint('pokemon', 'Покемон Оранжевые острова/01.mp4'), 2);
  assert.equal(hint('pokemon', 'Pokemon Johto Journeys/01.mp4'), 99);
  assert.equal(hint('pokemon', 'Pokemon XY/01.mp4'), 99);
  assert.equal(hint('pokemon', 'Pokemon XYZ/01.mp4'), 99);
  assert.equal(hint('pokemon', 'Покемон Солнце и Луна/01.mp4'), 99);
  assert.equal(hint('pokemon', 'Pokemon/Season 2/01.mp4'), null);
  assert.equal(hint('pokemon', 'Pokemon/Season 1/01.mp4'), null);
  assert.equal(hint('cardcaptor-sakura', 'Cardcaptor Sakura Clear Card/01.mp4'), 99);
  for (const late of ['Сакура - Прозрачные карты/01.mp4', 'Сакура - Прозрачнейшие карточки/01.mp4', 'Cardcaptor Sakura - Clear Card/01.mp4']) assert.equal(hint('cardcaptor-sakura', late), 99, late);
  assert.equal(hint('cardcaptor-sakura', 'Cardcaptor Sakura/01.mp4'), null);
  assert.equal(hint('twin-peaks', 'Twin Peaks The Return/Part.01.mp4'), 3);
  assert.equal(hint('twin-peaks', 'Twin Peaks/Season 2/S02E01 - Return.mp4'), null);
  assert.equal(hint('sailor-moon', 'Sailor Moon Crystal/S02E01.mp4'), 99);
  assert.equal(hint('sailor-moon', 'Sailor Moon/Season 2/S02E01 - Crystal.mp4'), null);
  assert.equal(hint('daria', 'Daria R/01.mp4'), null);
});

const goodProbe = async () => ({ format: { duration: '1300' }, streams: [
  { index: 0, codec_type: 'video', width: 720, height: 480 }, { index: 1, codec_type: 'audio', tags: { language: 'rus' } },
] });

test('a library scan puts R/S, Orange Islands and out-of-range seasons where they belong', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-lineup-'));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true });
  const files = [
    'Sailor Moon/Sailor Moon - 01.mp4', 'Sailor Moon R/Sailor Moon R - 02.mp4', 'Sailor Moon S/Sailor Moon S - 03.mp4',
    'Sailor Moon SuperS/Sailor Moon SuperS - 04.mp4', 'Sailor Moon Sailor Stars/Sailor Moon Sailor Stars - 05.mp4',
    'Pokemon Indigo League/01 Pokemon.mp4', 'Покемон Оранжевые острова/02 Покемон.mp4', 'Pokemon Johto Journeys/03 Pokemon.mp4',
    'Euphoria/Season 2/Euphoria - S02E04.mp4', 'Euphoria/Season 3/Euphoria - S03E01.mp4',
    'Twin Peaks/Season 2/Twin.Peaks.S02E05.mp4', 'Twin Peaks/The Return/Twin.Peaks.S03E06.mp4',
    'Skins/Skins.S04E02.mp4', 'Skins/Skins.S05E01.mp4', 'Skins/Skins.S07E02.mp4', 'Skins/Skins.S08E01.mp4', 'Ugly Betty/Ugly.Betty.S04E03.mp4',
    'Serial Experiments Lain/Lain - 07.mp4', 'Cardcaptor Sakura/Cardcaptor Sakura - 08.mp4', 'Cardcaptor Sakura Clear Card/Clear Card - 09.mp4',
    'Utena/Utena - 10.mp4', 'Paranoia Agent/Paranoia Agent - 11.mp4',
  ];
  for (const rel of files) { const file = path.join(libraryRoot, rel); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'x'); }
  const manager = new LibraryManager({ root, libraryRoot, ffprobe: 'unused', stabilityMs: 0, probe: goodProbe, logger: { info() {}, error() {} } });
  await manager.init(); manager.scan(); await manager.activeScan;
  const found = manager.getEpisodes({ readyOnly: false }).map(ep => `${ep.showId}:${ep.season}:${ep.episode}`).sort();
  assert.deepEqual(found, [
    'cardcaptor-sakura:1:8', 'euphoria:2:4', 'lain:1:7', 'paranoia-agent:1:11', 'pokemon:1:1', 'pokemon:2:2',
    'sailor-moon:1:1', 'sailor-moon:2:2', 'sailor-moon:3:3', 'skins:4:2', 'twin-peaks:2:5', 'twin-peaks:3:6', 'ugly-betty:4:3', 'utena:1:10',
  ].sort());
  assert.ok(manager.isEligible({ showId: 'sailor-moon', season: 3 }));
  assert.ok(!manager.isEligible({ showId: 'sailor-moon', season: 4 }));
  assert.ok(eligibleDaypartEpisode({ showId: 'sailor-moon', season: 2 }));
  assert.ok(!eligibleDaypartEpisode({ showId: 'sailor-moon', season: 4 }));
});

test('a library scan resolves ambiguous franchise folders and rejects false matches', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-lineup-review-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true });
  const files = [
    'Pokemon Indigo League/01.mp4',
    'Pokemon - Orange Islands/Season 1/S01E01.mp4',
    'Pokemon Indigo League + Orange Islands/Season 1/S01E01.mp4',
    'Pokemon Collection/Orange Islands/Season 1/S01E02.mp4',
    'Pokemon.S02/01.mp4',
    'Pokemon XYZ/01.mp4',
    'Покемон Солнце и Луна/01.mp4',
    'Pokemon Diamond and Pearl/01.mp4',
    'Sailor Moon/01.mp4',
    'Sailor Moon R/01.mp4',
    'Sailor Moon S/01.mp4',
    'Sailor Moon/R/01.mp4',
    'Sailor Moon/S/01.mp4',
    'Sailor Moon SuperS/01.mp4',
    'Sailor Moon Sailor Stars/01.mp4',
    'Sailor Moon Crystal/S02E01.mp4',
    'Sailor Moon/SuperS/01.mp4',
    'Sailor Moon/Sailor Stars/01.mp4',
    'Sailor Moon/Crystal/S02E01.mp4',
    'Cardcaptor Sakura/01.mp4',
    'Сакура - собирательница карт/01.mp4',
    'Cardcaptor Sakura Clear Card/01.mp4',
    'Сакура - собирательница карт. Прозрачные карты/01.mp4',
    'Сакура — собирательница карт — Прозрачнейшие карточки/01.mp4',
    'House M.D./Season 2/S02E20 - Euphoria (1).mp4',
    'House M.D./Season 2/[S02E20] - Euphoria (1).mp4',
    'Euphoria - S01E01.mp4',
    'Euphoria - S02E01.mp4',
    'Euphoria.S02/01.mp4',
    'Euphoria.S03/01.mp4',
    'Euphoria.S01/S03E01.mp4',
    'Twin Peaks/Season 1/S01E01.mp4',
    'Twin Peaks/Season 2/S02E01.mp4',
    'Twin.Peaks.S02/01.mp4',
    'Twin.Peaks.S03/01.mp4',
    'Twin Peaks The Return/Part.01.mp4',
    'Twin Peaks The Return.S01/Part.01.mp4',
    'Twin Peaks [The Return]/S01E01.mp4',
    'Skins.US.S01/S01E01.mp4',
    'Skins.US.S01E01.mp4',
    'Skins/Season 1/S01E01.mp4',
    'Skins/Skins.US.S01/S01E01.mp4',
    'Skins [US]/S01E01.mp4',
    'Lain/01.mp4',
    'Лэйн/02.mp4',
    'Lainie/01.mp4',
    'Serial Killers/01.mp4',
  ];
  for (const rel of files) { const file = path.join(libraryRoot, rel); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'x'); }
  const manager = new LibraryManager({ root, libraryRoot, ffprobe: 'unused', stabilityMs: 0, probe: goodProbe, logger: { info() {}, error() {} } });
  await manager.init(); manager.scan(); await manager.activeScan;
  const episodes = manager.getEpisodes({ readyOnly: false });
  const byFile = new Map(episodes.map(ep => [path.relative(libraryRoot, ep.file).split(path.sep).join('/'), ep]));

  assert.deepEqual(
    ['Pokemon Indigo League/01.mp4', 'Pokemon - Orange Islands/Season 1/S01E01.mp4', 'Pokemon Indigo League + Orange Islands/Season 1/S01E01.mp4', 'Pokemon Collection/Orange Islands/Season 1/S01E02.mp4', 'Pokemon.S02/01.mp4']
      .map(file => [file, byFile.get(file)?.season]),
    [['Pokemon Indigo League/01.mp4', 1], ['Pokemon - Orange Islands/Season 1/S01E01.mp4', 2], ['Pokemon Indigo League + Orange Islands/Season 1/S01E01.mp4', 1], ['Pokemon Collection/Orange Islands/Season 1/S01E02.mp4', 2], ['Pokemon.S02/01.mp4', 2]],
    'the nearest unambiguous Pokemon arc selects its season, ahead of generic season folders and episode numbering',
  );
  for (const file of ['Pokemon XYZ/01.mp4', 'Покемон Солнце и Луна/01.mp4', 'Pokemon Diamond and Pearl/01.mp4']) assert.equal(byFile.has(file), false, file);

  assert.deepEqual(
    ['Sailor Moon/01.mp4', 'Sailor Moon R/01.mp4', 'Sailor Moon S/01.mp4', 'Sailor Moon/R/01.mp4', 'Sailor Moon/S/01.mp4'].map(file => byFile.get(file)?.season),
    [1, 2, 3, 2, 3],
    'the original series and R/S arcs stay within the owned first three seasons',
  );
  for (const file of ['Sailor Moon SuperS/01.mp4', 'Sailor Moon Sailor Stars/01.mp4', 'Sailor Moon Crystal/S02E01.mp4', 'Sailor Moon/SuperS/01.mp4', 'Sailor Moon/Sailor Stars/01.mp4', 'Sailor Moon/Crystal/S02E01.mp4']) assert.equal(byFile.has(file), false, file);

  assert.deepEqual(['Cardcaptor Sakura/01.mp4', 'Сакура - собирательница карт/01.mp4'].map(file => byFile.get(file)?.showId), ['cardcaptor-sakura', 'cardcaptor-sakura']);
  for (const file of ['Cardcaptor Sakura Clear Card/01.mp4', 'Сакура - собирательница карт. Прозрачные карты/01.mp4', 'Сакура — собирательница карт — Прозрачнейшие карточки/01.mp4']) assert.equal(byFile.has(file), false, file);

  assert.equal(byFile.has('House M.D./Season 2/S02E20 - Euphoria (1).mp4'), false, 'an episode title inside another show cannot claim the file');
  assert.equal(byFile.has('House M.D./Season 2/[S02E20] - Euphoria (1).mp4'), false);
  assert.deepEqual(['Euphoria - S01E01.mp4', 'Euphoria - S02E01.mp4'].map(file => byFile.get(file)?.showId), ['euphoria', 'euphoria'], 'loose files are classified using the series prefix before the episode number');
  assert.deepEqual(['Euphoria.S02/01.mp4'].map(file => byFile.get(file)?.season), [2]);
  assert.equal(byFile.has('Euphoria.S03/01.mp4'), false);
  assert.equal(byFile.has('Euphoria.S01/S03E01.mp4'), false);
  assert.deepEqual(
    ['Twin Peaks/Season 1/S01E01.mp4', 'Twin Peaks/Season 2/S02E01.mp4', 'Twin.Peaks.S02/01.mp4'].map(file => byFile.get(file)?.season),
    [1, 2, 2],
    'both owned Twin Peaks seasons stay discoverable',
  );
  for (const file of ['Twin Peaks The Return/Part.01.mp4', 'Twin Peaks The Return.S01/Part.01.mp4',
    'Twin Peaks [The Return]/S01E01.mp4', 'Twin.Peaks.S03/01.mp4']) {
    assert.equal(byFile.get(file)?.season, 3, file);
  }
  for (const file of ['Skins.US.S01/S01E01.mp4', 'Skins.US.S01E01.mp4', 'Skins/Skins.US.S01/S01E01.mp4', 'Skins [US]/S01E01.mp4']) assert.equal(byFile.has(file), false, `US Skins is outside the owned UK series: ${file}`);
  assert.equal(byFile.get('Skins/Season 1/S01E01.mp4')?.season, 1, 'the UK series remains owned');

  assert.deepEqual(['Lain/01.mp4', 'Лэйн/02.mp4'].map(file => byFile.get(file)?.showId), ['lain', 'lain']);
  for (const file of ['Lainie/01.mp4', 'Serial Killers/01.mp4']) assert.equal(byFile.has(file), false, file);
});

test('startup drops invalid cached approvals and retains valid episode metadata and IDs', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-lineup-cache-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true });
  const validRelative = 'Euphoria/Season 2/S02E20.mp4';
  const falseRelative = 'House M.D./Season 2/S02E20 - Euphoria (1).mp4';
  const rows = [];
  for (const [relative, title] of [[validRelative, 'Cached valid Euphoria title'], [falseRelative, 'False cached title']]) {
    const file = path.join(libraryRoot, relative); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'cached-video');
    const info = await stat(file);
    const id = `euphoria-${relative.replaceAll(/[\\/. ]+/g, '-')}`;
    rows.push({ id, number: 20, title, file, duration: 1234, audioTracks: 1,
      audio: [{ index: 0, streamIndex: 1, language: 'eng', title: 'English' }], size: info.size, mtime: info.mtimeMs,
      showId: 'euphoria', showTitle: 'Euphoria', season: 2, episode: 20, metadataValid: true });
  }
  const [valid, falseMatch] = rows;
  const cacheFingerprint = ep => `${ep.size}:${ep.mtime}|`;
  const approvals = Object.fromEntries(rows.map(ep => [ep.id, cacheFingerprint(ep)]));
  const observations = Object.fromEntries(rows.map(ep => [ep.id, { count: 2, firstSeenAt: 1, lastSeenAt: 2, fingerprint: approvals[ep.id] }]));
  await writeFile(path.join(root, 'data', 'catalogue.json'), JSON.stringify({ version: 1, revision: 4, episodes: rows,
    observations, approvals, errors: {}, scan: { status: 'complete' }, importedLegacy: true }));

  const manager = new LibraryManager({ root, libraryRoot, ffprobe: 'unused', stabilityMs: 0, probe: goodProbe, logger: { info() {}, error() {} } });
  await manager.init();
  assert.deepEqual(manager.getEpisodes().map(ep => ep.id), [valid.id], 'a cached episode title cannot claim an unrelated episode path');
  const kept = manager.getEpisode(valid.id);
  assert.equal(kept.title, 'Cached valid Euphoria title');
  assert.equal(kept.duration, 1234);
  assert.deepEqual(kept.audio, valid.audio);
  assert.equal(manager.getEpisode(falseMatch.id).metadataValid, false);
  assert.equal(manager.state.approvals[falseMatch.id], undefined);
});

test('hard windows wrap past midnight and gossip-girl is unchanged', () => {
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const allowed = id => hours.filter(hour => showAllowedAt(id, hour));
  assert.deepEqual(allowed('gossip-girl'), [21, 22, 23]);
  assert.deepEqual(allowed('twin-peaks'), [0, 1, 2, 3, 4, 5, 23]);
  assert.deepEqual(allowed('euphoria'), [0, 1, 2, 3, 4, 5, 22, 23]);
  assert.deepEqual(allowed('skins'), [0, 1, 2, 3, 4, 5, 21, 22, 23]);
  assert.deepEqual(allowed('paranoia-agent'), [0, 1, 2, 3, 4, 5, 23]);
  assert.deepEqual(allowed('lain'), [0, 1, 2, 3, 4, 5, 23]);
  assert.deepEqual(allowed('daria'), hours);
  assert.deepEqual(HARD_SHOW_WINDOWS['gossip-girl'], { fromHour: 21 });
});

test('the new grid is valid and every block show is a known show', () => {
  const known = new Set(SHOWS.map(show => show.id));
  for (const kind of ['weekday', 'weekend']) {
    for (const part of DEFAULT_DAYPARTS[kind]) for (const id of part.shows) assert.ok(known.has(id), `${part.id}: ${id}`);
    assert.deepEqual(DEFAULT_DAYPARTS[kind].map(part => part.startHour), kind === 'weekday' ? [0, 2, 6, 10, 14, 18, 21, 23] : [0, 2, 7, 11, 16, 18, 21, 23]);
    assert.equal(DEFAULT_DAYPARTS[kind].at(-1).title, 'Ночной гость');
  }
  const byId = id => [...DEFAULT_DAYPARTS.weekday, ...DEFAULT_DAYPARTS.weekend].find(part => part.id === id).shows;
  assert.deepEqual(byId('weekday-night-guest'), ['twin-peaks', 'euphoria', 'skins']);
  assert.deepEqual(byId('weekend-night-guest'), ['twin-peaks', 'twin-peaks', 'euphoria']);
  assert.deepEqual(byId('weekend-morning'), ['pokemon', 'pokemon', 'sailor-moon', 'cardcaptor-sakura', 'hey-arnold']);
  assert.deepEqual(byId('weekday-prime'), ['skins', 'gossip-girl', 'nana', 'paradise-kiss', 'ugly-betty', 'euphoria']);
});

const romeHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' });
const hourOf = time => Number(romeHour.format(time));
const lineup = ids => ids.flatMap((showId, index) => Array.from({ length: 30 }, (_, i) => ({
  id: `${showId}-${String(i + 1).padStart(3, '0')}`, number: i + 1, episode: i + 1, season: showId === 'gossip-girl' ? 2 : 1,
  title: `Episode ${i + 1}`, duration: 1200 + ((index * 7 + i * 13) % 5) * 300, showId, showTitle: showId,
})));

function assertWindowsHold(items) {
  for (const item of items) assert.ok(showAllowedAt(item.showId, hourOf(item.start)), `${item.showId} at hour ${hourOf(item.start)}`);
}

for (const [name, ids] of [['only the current 10 shows', OLD_SHOWS], ['all 19 shows', [...OLD_SHOWS, ...NEW_SHOWS]]]) {
  test(`schedule with ${name} generates normally and respects every window`, () => {
    const epoch = Date.parse('2026-12-07T00:00:00+01:00');
    const result = new DaypartScheduler({ episodes: lineup(ids), epoch }).at(epoch, 1024);
    const items = [result.current ?? result.upcoming[0], ...result.upcoming].filter(Boolean);
    assert.ok(items.at(-1).start - epoch >= 7 * 24 * 3_600_000, 'covers a week');
    assertWindowsHold(items);
    assert.ok(items.every(item => ids.includes(item.showId)));
    const gaps = items.slice(1).map((item, index) => item.start - items[index].end);
    assert.ok(Math.min(...gaps) >= 0);
    assert.ok(Math.max(...gaps) <= 10 * 60_000);
    assert.ok(items.some(item => item.blockId === 'weekday-night-guest') && items.some(item => item.blockId === 'weekend-night-guest'));
    assert.ok(items.some(item => item.showId === 'gossip-girl' && hourOf(item.start) >= 21));
    if (ids.length === 19) for (const id of NEW_SHOWS) assert.ok(items.some(item => item.showId === id), `${id} airs`);
  });
}

test('wrap windows survive a lineup that holds only night shows or only a barred show', () => {
  const epoch = Date.parse('2026-12-07T10:00:00+01:00');
  const onlyNight = new DaypartScheduler({ episodes: lineup(['twin-peaks', 'euphoria']), epoch }).at(epoch, 300);
  assertWindowsHold([onlyNight.current ?? onlyNight.upcoming[0], ...onlyNight.upcoming].filter(Boolean));
  const barred = new DaypartScheduler({ episodes: lineup(['daria', 'lain']), epoch }).at(epoch, 300);
  const items = [barred.current ?? barred.upcoming[0], ...barred.upcoming].filter(Boolean);
  assertWindowsHold(items);
  assert.ok(items.some(item => item.showId === 'lain'));
});

test('a checkpoint from the old grid is rejected but its on-air episode is kept on rebuild', () => {
  const oldBlock = (id, title, startHour, endHour, shows) => ({ id, title, startHour, endHour, shows });
  const oldProfile = {
    weekday: [
      oldBlock('weekday-late-night', 'Город после полуночи', 0, 2, ['sex-and-city', 'daria']),
      oldBlock('weekday-overnight', 'Тихая частота', 2, 6, ['over-garden-wall', 'hey-arnold', 'sailor-moon']),
      oldBlock('weekday-morning', 'Мультбудильник', 6, 10, ['sailor-moon', 'hey-arnold', 'totally-spies']),
      oldBlock('weekday-late-morning', 'Дневная волна', 10, 14, ['happy-together', 'daria', 'totally-spies']),
      oldBlock('weekday-afternoon', 'После уроков', 14, 18, ['totally-spies', 'hey-arnold', 'sailor-moon', 'daria']),
      oldBlock('weekday-evening', 'Домой к Букиным', 18, 21, ['happy-together', 'happy-together', 'daria', 'totally-spies']),
      oldBlock('weekday-prime', 'Неоновые истории', 21, 24, ['nana', 'paradise-kiss', 'gossip-girl']),
    ],
    weekend: DEFAULT_DAYPARTS.weekend,
  };
  const source = lineup(OLD_SHOWS);
  const epoch = Date.parse('2026-12-07T00:00:00+01:00');
  const now = Date.parse('2026-12-08T22:12:00+01:00');
  const old = new DaypartScheduler({ episodes: source, epoch, profile: oldProfile });
  const onAir = old.at(now, 1).current;
  const checkpoint = JSON.parse(JSON.stringify(old.checkpoint(now)));
  const stale = new DaypartScheduler({ episodes: source, epoch, checkpoint });
  assert.equal(stale.checkpointRestored, undefined);
  const history = [...checkpoint.history, ...checkpoint.items].filter(item => item.start <= now);
  const rebuilt = new DaypartScheduler({ episodes: source, epoch, history, resumeAt: Math.max(epoch, now + 1) });
  const after = rebuilt.at(now, 40);
  assert.equal(after.current.id, onAir.id);
  assert.equal(after.current.start, onAir.start);
  assertWindowsHold([after.current, ...after.upcoming]);
});
