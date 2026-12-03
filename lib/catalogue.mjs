import { absoluteEpisodeSlot, getReleaseOverrides } from './release-overrides.mjs';

export const SHOWS = Object.freeze([
  { id: 'totally-spies', title: 'Тотали Спайс!', folderPattern: /totally[ ._-]*sp(?:y|ies)|тотали[ ._-]*спайс/i, maxSeason: 5, description: 'Три подруги совмещают школьную жизнь с секретными миссиями.' },
  { id: 'happy-together', title: 'Счастливы вместе', folderPattern: /happy[ ._-]*together|счастливы[ ._-]*вместе|букины/i, maxSeason: 6, description: 'Семья Букиных живёт в Екатеринбурге, спорит и попадает в комичные ситуации.' },
  { id: 'nana', title: 'Нана', folderPattern: /(?:^|[\\/])nana(?=[ ._/-]|$)|(?:^|[\\/])нана(?=[ ._/-]|$)/i, maxSeason: 1, description: 'Две девушки по имени Нана строят жизнь и дружбу в Токио.' },
  { id: 'paradise-kiss', title: 'Райский поцелуй', folderPattern: /paradise[ ._-]*kiss|райск(?:ий|ого)[ ._-]*поцелуй/i, maxSeason: 1, description: 'Юкария открывает для себя мир моды вместе с дизайнерами Paradise Kiss.' },
  { id: 'gossip-girl', audio: 'eng', title: 'Сплетница', folderPattern: /gossip[ ._-]*girl|сплетниц[ауы]/i, maxSeason: 3, description: 'Старшеклассники Манхэттена разбираются в дружбе, любви и тайнах.' },
  { id: 'sex-and-city', audio: 'eng', title: 'Секс в большом городе', folderPattern: /sex[ ._-]*(?:and|&)[ ._-]*the[ ._-]*city|секс[ ._-]*в[ ._-]*большом[ ._-]*городе/i, maxSeason: 6, description: 'Четыре подруги говорят о любви и жизни в Нью-Йорке.' },
  { id: 'daria', audio: 'eng', title: 'Дарья', folderPattern: /(?:^|[\\/])daria(?=[ ._/-]|$)|(?:^|[\\/])дарья(?=[ ._/-]|$)/i, maxSeason: 5, description: 'Ироничная старшеклассница наблюдает за жизнью пригорода.' },
  { id: 'hey-arnold', title: 'Эй, Арнольд!', folderPattern: /hey[ ._-]*arnold|эй[ ._-]*арнольд/i, maxSeason: 5, description: 'Арнольд и его друзья находят приключения в большом городе.' },
  { id: 'over-garden-wall', title: 'По ту сторону изгороди', folderPattern: /over[ ._-]*the[ ._-]*garden[ ._-]*wall|по[ ._-]*ту[ ._-]*сторону[ ._-]*изгороди/i, maxSeason: 1, description: 'Два брата пытаются выбраться из таинственного леса.' },
  { id: 'sailor-moon', title: 'Сейлор Мун', folderPattern: /sailor[ ._-]*moon|сейлор[ ._-]*мун/i, maxSeason: 3, description: 'Усаги становится защитницей любви и справедливости.' },
  // Appended last: the scanner takes the first matching show, so older shows keep priority.
  { id: 'twin-peaks', audio: 'eng', title: 'Твин Пикс', folderPattern: /twin[ ._-]*peaks|твин[ ._-]*пикс/i, maxSeason: 3, description: 'Агент ФБР расследует загадочное убийство в тихом городке на севере США.' },
  { id: 'pokemon', title: 'Покемон', folderPattern: /pok(?:e|é|é)mon|покемон/i, maxSeason: 2, description: 'Эш и Пикачу отправляются в путешествие, чтобы стать лучшими тренерами покемонов.' },
  { id: 'skins', audio: 'eng', title: 'Молокососы', folderPattern: /(?<![a-z0-9])skins(?![a-z0-9])|молокососы/i, maxSeason: 4, description: 'Подростки из Бристоля живут быстро: вечеринки, дружба, первая любовь и взросление.' },
  { id: 'euphoria', audio: 'eng', title: 'Эйфория', folderPattern: /euphoria|эйфория/i, maxSeason: 2, description: 'Школьники ищут себя среди зависимостей, чувств и соцсетей — без прикрас.' },
  { id: 'utena', title: 'Юная революционерка Утэна', folderPattern: /(?<![a-zа-яё])(?:utena|утэна|утена)(?![a-zа-яё])|shoujo[ ._-]*kakumei/i, maxSeason: 1, description: 'Утэна бросает вызов дуэлянтам академии, чтобы спасти Розовую невесту.' },
  { id: 'paranoia-agent', title: 'Агент паранойи', folderPattern: /paranoia[ ._-]*agent|mousou[ ._-]*dairinin|агент[ ._-]*паранойи/i, maxSeason: 1, description: 'Токийцев пугает мальчик с золотой битой, а полиция идёт по его следу.' },
  { id: 'lain', title: 'Эксперименты Лэйн', folderPattern: /(?<![\p{L}\p{N}])(?:lain|лэйн|эксперименты[ ._-]*л[эе]йн)(?![\p{L}\p{N}])/iu, maxSeason: 1, description: 'Школьница Лэйн погружается в Провод и теряет границу между сетью и жизнью.' },
  { id: 'ugly-betty', title: 'Дурнушка', folderPattern: /ugly[ ._-]*betty|дурнушка/i, maxSeason: 4, description: 'Бетти без пафоса и макияжа пробивается в мире высокой моды.' },
  { id: 'cardcaptor-sakura', title: 'Сакура — собирательница карт', folderPattern: /card[ ._-]*captors?[ ._-]*sakura|(?<![а-яё])сакура(?:$|[ ._—–-]*(?:собирательница[ ._-]*карт|прозрачн[а-яё]*[ ._-]*карт|clear[ ._-]*card))/i, maxSeason: 3, description: 'Школьница Сакура собирает разлетевшиеся волшебные карты Клоу.' },
].map(show => ({ audio: 'rus', ...show })));

export function matchesShowFolder(show, value) {
  const aliases = getReleaseOverrides().seriesAliases[show.id];
  return show.folderPattern.test(value) || Boolean(aliases?.some(({ pattern }) => pattern.test(value)));
}

/**
 * Folder-name hints that decide the season where release names do not.
 * `season` above maxSeason keeps a release out of the lineup (later sagas, remakes).
 * First matching rule wins, so more specific rules come first.
 */
export const SEASON_HINTS = Object.freeze({
  'sailor-moon': Object.freeze([
    { pattern: /(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:\(?\s*)?(?:super[ ._-]*s|supers)(?![a-zа-я0-9])/i, season: 4 },
    { pattern: /(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:\(?\s*)?(?:sailor[ ._-]*)?stars(?![a-zа-я0-9])/i, season: 5 },
    { pattern: /(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:\(?\s*)?r(?![a-zа-я0-9])/i, season: 2 },
    { pattern: /(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:\(?\s*)?s(?![a-zа-я0-9])/i, season: 3 },
  ]),
  pokemon: Object.freeze([
    { pattern: /orange[ ._-]*islands?|оранжевы[ейх][ ._-]*остров/i, season: 2 },
    { pattern: /indigo[ ._-]*league|индиго/i, season: 1 },
    { pattern: /johto|master[ ._-]*quest|advanced|battle[ ._-]*frontier|diamond|black[ ._-]*(?:and|&)[ ._-]*white|(?<![a-z])xyz?(?![a-z])|sun[ ._-]*(?:(?:and|&)[ ._-]*)?moon|journeys|horizons|хоэнн|джото|йохто|алмаз|солнце[ ._-]*(?:и[ ._-]*)?луна/i, season: 99 },
  ]),
  'cardcaptor-sakura': Object.freeze([
    { pattern: /clear[ ._-]*card|прозрачн\p{L}*[ ._-]*карт(?:\p{L}*)/iu, season: 99 },
  ]),
});

export function releasePathParts(relativePath) {
  const folders = String(relativePath).replaceAll('\\', '/').split('/').filter(Boolean);
  const basename = (folders.pop() ?? '').replace(/\.[^.]*$/, '');
  const prefix = basename
    .replace(/(?:^|[^\p{L}\p{N}])(?:S\d{1,2}[ ._-]*E(?:P)?[ ._-]*|\d{1,2}x|(?:episode|ep)[ ._-]*)\d{1,3}(?!\d).*$/iu, '')
    .replace(/(?:^|[^\p{L}\p{N}])\d{1,3}(?:[^\p{L}\p{N}].*)?$/u, '')
    .trim();
  return { folders, prefix };
}

export function seasonHint(showId, relativePath) {
  const { folders, prefix } = releasePathParts(relativePath);
  const parts = prefix ? [...folders, prefix] : folders;
  const text = parts.join('/');
  const override = getReleaseOverrides().seriesSeasonHints[showId]?.find(({ pattern }) => pattern.test(text));
  if (override) return override.season;
  if (showId === 'pokemon') {
    const [orange, indigo, later] = SEASON_HINTS.pokemon;
    if (later.pattern.test(text)) return later.season;
    // Choose the closest folder that names exactly one arc. A combined
    // collection folder is ambiguous, so let its explicit season/file number win.
    for (const part of [...folders].reverse().concat(prefix)) {
      const isOrange = orange.pattern.test(part);
      const isIndigo = indigo.pattern.test(part);
      if (isOrange !== isIndigo) return isOrange ? orange.season : indigo.season;
    }
    return null;
  }
  if (showId === 'sailor-moon') {
    if (/sailor[ ._-]*moon(?:[ ._-]*|\/)crystal|сейлор[ ._-]*мун[ ._-]*кристалл|(?:^|\/)crystal(?:\/|$)/i.test(text)) return 99;
    if (/(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:super[ ._-]*s|supers)|(?:^|\/)(?:super[ ._-]*s|supers)(?:\/|$)/i.test(text)) return 4;
    if (/(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)[ ._-]*(?:sailor[ ._-]*)?stars|(?:^|\/)sailor[ ._-]*stars(?:\/|$)/i.test(text)) return 5;
    const baseIndex = parts.findIndex(part => /(?:sailor[ ._-]*moon|сейлор[ ._-]*мун)/i.test(part));
    if (baseIndex >= 0) {
      for (const part of parts.slice(baseIndex + 1).reverse()) {
        if (/^r$/i.test(part)) return 2;
        if (/^s$/i.test(part)) return 3;
      }
    }
    const rules = SEASON_HINTS[showId];
    return rules.find(rule => rule.pattern.test(text))?.season ?? null;
  }
  if (showId === 'twin-peaks' && parts.some(part => /(?<![\p{L}\p{N}])(?:return|возвращение)(?![\p{L}\p{N}])|^part$/iu.test(part))) return 3;
  const rules = SEASON_HINTS[showId];
  if (!rules) return null;
  return rules.find(rule => rule.pattern.test(text))?.season ?? null;
}

/** Explicit episode numbers for series whose non-standard releases need a stable slot. */
export function seriesEpisode(showId, relativePath) {
  const name = String(relativePath).replaceAll('\\', '/');
  const parts = name.split('/');
  const filename = parts.pop();
  const rule = getReleaseOverrides().seriesEpisodeRules[showId];
  if (rule && (!rule.folderPattern || parts.some(part => rule.folderPattern.test(part)))) {
    const match = filename.match(rule.episodePattern);
    if (match) {
      const slot = absoluteEpisodeSlot(Number(match[1]), rule.seasonEnds);
      const title = match[2]?.trim();
      return slot && title ? { ...slot, title } : slot;
    }
  }
  if (showId === 'utena') {
    const match = filename.match(/utena[ ._-]*-[ ._-]*(\d{1,2})(?=[\[ ._-]|$)/i);
    if (match && Number(match[1]) >= 1 && Number(match[1]) <= 39) return { season: 1, episode: Number(match[1]) };
  }
  if (showId === 'lain') {
    const match = filename.match(/serial[._ -]+experiments[._ -]+lain[._ -]+(\d{1,2})(?=[._ -]|$)/i);
    if (match && Number(match[1]) >= 1 && Number(match[1]) <= 13) return { season: 1, episode: Number(match[1]) };
  }
  return null;
}
