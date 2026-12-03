import { getReleaseOverrides } from './release-overrides.mjs';

function entry(id, title, originalTitle, year, patterns, tags, { holidayWindow, audio = 'rus' } = {}) {
  return Object.freeze({
    id: `film-${id}`,
    title,
    originalTitle,
    year,
    audio,
    // Exact localized and original-title aliases. Matching is token based below.
    patterns: Object.freeze(patterns),
    tags: Object.freeze(tags),
    ...(holidayWindow ? { holidayWindow: Object.freeze(holidayWindow) } : {}),
  });
}

const holiday = ['holiday'];
const holidayFamily = ['holiday', 'family'];
const cinema = ['cinema'];
const tieIn = ['tie-in'];
const winter = { holidayWindow: { start: '12-15', end: '01-07' } };
const englishAudio = { audio: 'eng' };

export const FILMS = Object.freeze([
  entry('tokyo-godfathers', 'Токийские крёстные отцы', '東京ゴッドファーザーズ', 2003,
    ['Tokyo Godfathers', 'Токийские крёстные отцы', 'Токийские крестные отцы'], holiday, winter),
  entry('love-actually', 'Реальная любовь', 'Love Actually', 2003,
    ['Love Actually', 'Реальная любовь'], holiday, winter),
  entry('the-holiday', 'Отпуск по обмену', 'The Holiday', 2006,
    ['The Holiday', 'Отпуск по обмену'], holiday, winter),
  entry('bridget-jones-diary', 'Дневник Бриджит Джонс', "Bridget Jones's Diary", 2001,
    ["Bridget Jones's Diary", 'Bridget Jones Diary', 'Дневник Бриджит Джонс'], holiday, winter),
  entry('bridget-jones-edge-of-reason', 'Бриджит Джонс: Грани разумного', 'Bridget Jones: The Edge of Reason', 2004,
    ['Bridget Jones The Edge of Reason', 'Bridget Jones Edge of Reason', 'Bridget Jones 2', 'Грани разумного'], cinema),
  entry('home-alone', 'Один дома', 'Home Alone', 1990,
    ['Home Alone', 'Один дома'], holidayFamily, winter),
  entry('home-alone-2', 'Один дома 2: Затерянный в Нью-Йорке', 'Home Alone 2: Lost in New York', 1992,
    ['Home Alone 2: Lost in New York', 'Home Alone 2', 'Один дома 2: Затерянный в Нью-Йорке', 'Один дома 2'], holidayFamily, winter),
  entry('nightmare-before-christmas', 'Кошмар перед Рождеством', 'The Nightmare Before Christmas', 1993,
    ['The Nightmare Before Christmas', 'Кошмар перед Рождеством'], holidayFamily, winter),
  entry('family-stone', 'Привет семье', 'The Family Stone', 2005,
    ['The Family Stone', 'Привет семье'], holiday, winter),

  entry('devil-wears-prada', 'Дьявол носит Prada', 'The Devil Wears Prada', 2006,
    ['The Devil Wears Prada', 'Дьявол носит Prada', 'Дьявол носит Прада'], cinema, englishAudio),
  entry('devil-wears-prada-2', 'Дьявол носит Prada 2', 'The Devil Wears Prada 2', 2026,
    ['The Devil Wears Prada 2', 'Devil Wears Prada 2', 'Дьявол носит Prada 2'], cinema, englishAudio),
  entry('mean-girls', 'Дрянные девчонки', 'Mean Girls', 2004,
    ['Mean Girls', 'Дрянные девчонки'], cinema, englishAudio),
  entry('legally-blonde', 'Блондинка в законе', 'Legally Blonde', 2001,
    ['Legally Blonde', 'Блондинка в законе'], cinema),
  entry('13-going-on-30', 'Из 13 в 30', '13 Going on 30', 2004,
    ['13 Going on 30', 'Suddenly 30', 'Из 13 в 30'], cinema),
  entry('princess-diaries', 'Как стать принцессой', 'The Princess Diaries', 2001,
    ['The Princess Diaries', 'Princess Diaries', 'Дневники принцессы', 'Как стать принцессой'], [...cinema, 'family']),
  entry('shes-the-man', 'Она — мужчина', "She's the Man", 2006,
    ["She's the Man", 'Shes the Man', 'Она мужчина', 'Это всё она'], cinema),
  entry('clueless', 'Бестолковые', 'Clueless', 1995,
    ['Clueless', 'Бестолковые'], cinema, englishAudio),

  entry('in-the-mood-for-love', 'Любовное настроение', 'In the Mood for Love', 2000,
    ['In the Mood for Love', 'Любовное настроение'], ['arthouse']),
  entry('fallen-angels', 'Падшие ангелы', 'Fallen Angels', 1995,
    ['Fallen Angels', 'Падшие ангелы'], ['arthouse']),
  entry('virgin-suicides', 'Девственницы-самоубийцы', 'The Virgin Suicides', 1999,
    ['The Virgin Suicides', 'Virgin Suicides', 'Девственницы самоубийцы'], ['arthouse'], englishAudio),
  entry('millennium-mambo', 'Миллениум Мамбо', 'Millennium Mambo', 2001,
    ['Millennium Mambo', 'Millenium Mambo', 'Миллениум Мамбо'], ['arthouse']),
  entry('hana-and-alice', 'Хана и Алиса', 'Hana and Alice', 2004,
    ['Hana and Alice', 'Hana Alice', 'Hana&Alice', '花とアリス', 'Хана и Алиса'], ['arthouse']),
  entry('mulholland-drive', 'Малхолланд Драйв', 'Mulholland Drive', 2001,
    ['Mulholland Drive', 'Малхолланд Драйв'], ['arthouse'], englishAudio),

  entry('sex-and-the-city-movie', 'Секс в большом городе', 'Sex and the City', 2008,
    ['Sex and the City', 'Sex and the City The Movie', 'Sex and the City Movie', 'Секс в большом городе', 'Секс в большом городе фильм'], tieIn, englishAudio),
  entry('sex-and-the-city-2', 'Секс в большом городе 2', 'Sex and the City 2', 2010,
    ['Sex and the City 2', 'Секс в большом городе 2'], tieIn, englishAudio),
  entry('nana-movie', 'Нана', 'NANA', 2005,
    ['NANA', 'NANA The Movie', 'NANA Movie', 'Нана', 'Нана Фильм'], tieIn),
  entry('nana-2', 'Нана 2', 'NANA 2', 2006,
    ['NANA 2', 'Нана 2'], tieIn),
  entry('twin-peaks-fire-walk-with-me', 'Твин Пикс: Сквозь огонь', 'Twin Peaks: Fire Walk with Me', 1992,
    ['Twin Peaks Fire Walk with Me', 'Твин Пикс Сквозь огонь', 'Твин Пикс Огонь иди со мной'], tieIn),
  entry('cardcaptor-sakura-movie', 'Сакура — собирательница карт: Фильм', '劇場版カードキャプターさくら', 1999,
    ['Cardcaptor Sakura The Movie', 'Cardcaptors Sakura The Movie', 'Card Captor Sakura Movie', 'Сакура собирательница карт фильм'], [...tieIn, 'family']),
  entry('cardcaptor-sakura-sealed-card', 'Сакура — собирательница карт: Запечатанная карта', '劇場版カードキャプターさくら 封印されたカード', 2000,
    ['Cardcaptor Sakura The Sealed Card', 'Cardcaptors Sakura The Sealed Card', 'Card Captor Sakura Sealed Card', 'Сакура собирательница карт запечатанная карта'], [...tieIn, 'family']),
  entry('sailor-moon-r-movie', 'Сейлор Мун R: Фильм', '劇場版 美少女戦士セーラームーンR', 1993,
    ['Sailor Moon R The Movie', 'Sailor Moon R Promise of the Rose', 'Sailor Moon R Movie', 'Сейлор Мун R фильм', 'Сейлор Мун Р фильм'], [...tieIn, 'family']),
  entry('utena-adolescence', 'Юная революционерка Утэна: Фильм', '少女革命ウテナ アドゥレセンス黙示録', 1999,
    ['Revolutionary Girl Utena The Adolescence of Utena', 'Shoujo Kakumei Utena Adolescence Mokushiroku', 'Utena Adolescence of Utena', 'Юная революционерка Утэна Юность'], tieIn),
  entry('daria-is-it-fall-yet', 'Дарья: Уже осень?', 'Daria: Is It Fall Yet?', 2000,
    ['Daria Is It Fall Yet', 'Is It Fall Yet', 'Дарья Уже осень'], tieIn, englishAudio),
  entry('daria-is-it-college-yet', 'Дарья: Уже колледж?', 'Daria: Is It College Yet?', 2002,
    ['Daria Is It College Yet', 'Is It College Yet', 'Дарья Уже колледж'], tieIn, englishAudio),
]);

export const FILM_BY_ID = Object.freeze(Object.fromEntries(FILMS.map(film => [film.id, film])));

const genericReleaseTokens = (
  '1080p 2160p 720p 576p 480p 1080i 720i 576i 480i 4k 8k uhd hdr hdr10 hdr10plus dolby vision ' +
  'dvdrip bdrip brrip bluray blu ray remux web webrip webdl dl dlrip webdlrip hddvdrip hdtv hdrip ' +
  'dvdscr dvdscreener tv pdtv p2p rip x264 h264 x265 h265 hevc av1 avc aac ac3 dts truehd atmos ' +
  'proper repack limited internal extended unrated remastered edition criterion reencoded rus eng multi dual ' +
  'audio sub subs dubbed dub vostfr amzn nf dsnp hulu 3d cut directors director theatrical open matte ws original tripleaudio by'
).split(/\s+/);
const yearPattern = /^(?:19|20)\d{2}$/;

function normalize(value) {
  return String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ё/giu, 'е')
    .replace(/[’‘`´]/g, "'")
    .toLocaleLowerCase('und')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// Exact release stems whose uploader tags or spellings are unusual are supplied
// through the local release-overrides.json file (see data/release-overrides.example.json).
let cacheKey = null;
let releaseNames = new Map();
let aliases = new Map();
let releaseTokens;

function refreshReleaseData() {
  const overrides = getReleaseOverrides();
  if (overrides === cacheKey) return;
  releaseNames = new Map(Object.entries(overrides.releaseNames)
    .filter(([, id]) => Object.hasOwn(FILM_BY_ID, id))
    .map(([name, id]) => [normalize(name).join(' '), FILM_BY_ID[id]]));
  releaseTokens = new Set([...genericReleaseTokens, ...overrides.filmReleaseTokens.flatMap(normalize)]);
  aliases = new Map(FILMS.map(film => [
    film.id,
    [...film.patterns, ...(overrides.transliteratedAliases[film.id] ?? [])]
      .map(alias => normalize(alias))
      .filter(tokens => tokens.length)
      .sort((a, b) => b.length - a.length),
  ]));
  cacheKey = overrides;
}

function hasBoundaryPrefix(tokens, alias) {
  return alias.length <= tokens.length && alias.every((word, index) => tokens[index] === word);
}

function checkSuffix(film, alias, suffix) {
  const years = suffix.filter(token => yearPattern.test(token));
  if (years.some(year => Number(year) !== film.year)) return false;
  if (suffix.some(token => !releaseTokens.has(token) && !yearPattern.test(token))) return false;

  // Series use the same title as several of these films. Require a release-year
  // or an explicit movie marker to prevent a series root from claiming a film.
  if (film.id === 'film-sex-and-the-city-movie') {
    if (!years.includes('2008') && ![...alias, ...suffix].some(token => ['movie', 'film', 'kino', 'фильм'].includes(token))) return false;
  }
  if (film.id === 'film-nana-movie') {
    if (!years.includes('2005') && ![...alias, ...suffix].some(token => ['movie', 'film', 'фильм'].includes(token))) return false;
  }
  return true;
}

function suffixAfterOptionalDualTitle(film, alias, suffix) {
  if (checkSuffix(film, alias, suffix)) return true;
  for (const otherAlias of aliases.get(film.id)) {
    if (otherAlias.length === alias.length && otherAlias.every((word, i) => word === alias[i])) continue;
    if (hasBoundaryPrefix(suffix, otherAlias) && checkSuffix(film, [...alias, ...otherAlias], suffix.slice(otherAlias.length))) return true;
  }
  return false;
}

function inspectComponent(component, film) {
  let prefixFound = false;
  for (const alias of aliases.get(film.id)) {
    if (!hasBoundaryPrefix(component, alias)) continue;
    prefixFound = true;
    const suffix = component.slice(alias.length);
    if (suffixAfterOptionalDualTitle(film, alias, suffix)) return { matched: true, invalid: false };
    // A bare Nana or Sex and the City filename is ambiguous by itself, but is
    // a harmless generic media name when its parent directory names the film.
    const requiresMovieMarker = ['film-nana-movie', 'film-sex-and-the-city-movie'].includes(film.id);
    if (requiresMovieMarker && suffix.length === 0) prefixFound = false;
  }
  return { matched: false, invalid: prefixFound };
}

function stripReleaseExtension(component) {
  return component.replace(/\.(?:mkv|avi|mp4|m4v|mov|wmv|mpg|mpeg|ts|m2ts|vob|ogv|webm|flv)$/i, '');
}

/** Strictly match a registered feature film from a library-relative path. */
export function matchFilm(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return null;
  refreshReleaseData();
  const components = relativePath.replaceAll('\\', '/').split('/').filter(Boolean);
  const matches = [];
  const invalidTitleComponents = [];

  for (let index = 0; index < components.length; index += 1) {
    const leaf = index === components.length - 1;
    const component = leaf ? stripReleaseExtension(components[index]) : components[index];
    if (/\b(?:trailer|teaser|sample|featurette|extras?|bloopers|promo|preview)\b|трейлер|тизер|ирония[ ._-]+судьбы/iu.test(component)) return null;
    const fullTokens = normalize(component);
    // Some tie-ins put an episode code before the film title.
    const title = leaf ? component.replace(/^s\d{1,2}e(?:p)?(?:\d{1,3}|final)(?:[._ -]+|$)/i, '') : component;
    const tokens = title === component ? fullTokens : normalize(title);
    const knownRelease = releaseNames.get(fullTokens.join(' ')) ?? releaseNames.get(tokens.join(' '));
    if (knownRelease) {
      matches.push({ film: knownRelease, index });
      continue;
    }
    if (!tokens.length) continue;

    const componentMatches = [];
    const invalidFilms = [];
    for (const film of FILMS) {
      const result = inspectComponent(tokens, film);
      if (result.matched) componentMatches.push(film);
      else if (result.invalid) invalidFilms.push(film);
    }
    // A valid specific title in the same component (e.g. Home Alone 2) takes
    // precedence over its shorter franchise prefix (Home Alone).
    if (componentMatches.length) matches.push(...componentMatches.map(film => ({ film, index })));
    else if (invalidFilms.length) invalidTitleComponents.push({ index, films: invalidFilms });
  }

  if (invalidTitleComponents.length) return null;
  if (!matches.length) return null;
  if (new Set(matches.map(match => match.film.id)).size > 1) return null;
  // Prefer the most specific (longest alias) candidate; the later component
  // wins ties so an exact filename can refine a generic collection folder.
  return matches.sort((a, b) => b.index - a.index)[0].film;
}
