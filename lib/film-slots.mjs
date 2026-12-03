import { FILM_BY_ID } from './films.mjs';

const DAY = 86_400_000;
const SLOT = 5 * 60_000;
const holidayStart = '12-15';
const holidayEnd = '01-07';
const formatters = new Map();

function partsAt(time, timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(time).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) };
}

function dateKey({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDate(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return dateKey({ year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() });
}

function wallTime(date, hour, minute, timeZone) {
  const [year, month, day] = date.split('-').map(Number);
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  let guess = desired;
  for (let i = 0; i < 4; i++) {
    const local = partsAt(guess, timeZone);
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    guess += desired - represented;
  }
  return Math.ceil(guess / SLOT) * SLOT;
}

function inHolidayWindow(date) {
  const mmdd = date.slice(5);
  return mmdd >= holidayStart || mmdd <= holidayEnd;
}

export function distinctFilmEpisodes(episodes) {
  const films = new Map();
  for (const entry of episodes) {
    if (!isFilmEpisode(entry)) continue;
    const id = entry.filmId ?? entry.showId;
    const previous = films.get(id);
    if (!previous || entry.id < previous.id) films.set(id, entry);
  }
  return [...films.values()];
}

function chooseByDate(entries, date, intervalDays = 1) {
  const eligible = entries.filter(ep => {
    const window = FILM_BY_ID[ep.filmId ?? ep.showId]?.holidayWindow;
    if (!window) return true;
    const mmdd = date.slice(5);
    return window.start <= window.end ? mmdd >= window.start && mmdd <= window.end :
      mmdd >= window.start || mmdd <= window.end;
  });
  if (!eligible.length) return null;
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / (DAY * intervalDays));
  return eligible[(day % eligible.length + eligible.length) % eligible.length];
}

/** Build deterministic Rome-local film anchors in a range. Events only use ready films. */
export function filmSlots({ films = [], from, through, timeZone = 'Europe/Rome', specialDays } = {}) {
  const ready = distinctFilmEpisodes(films);
  if ((!ready.length && !specialDays?.active) || !Number.isFinite(from) || !Number.isFinite(through) || through < from) return [];
  const holiday = ready.filter(ep => FILM_BY_ID[ep.filmId ?? ep.showId]?.tags?.includes('holiday'))
    .sort((a, b) => String(a.filmId ?? a.showId).localeCompare(String(b.filmId ?? b.showId)));
  const cinema = ready.filter(ep => ['cinema', 'tie-in'].some(tag => FILM_BY_ID[ep.filmId ?? ep.showId]?.tags?.includes(tag)))
    .sort((a, b) => String(a.filmId ?? a.showId).localeCompare(String(b.filmId ?? b.showId)));
  const family = ready.filter(ep => FILM_BY_ID[ep.filmId ?? ep.showId]?.tags?.includes('family'))
    .sort((a, b) => String(a.filmId ?? a.showId).localeCompare(String(b.filmId ?? b.showId)));
  const arthouse = ready.filter(ep => FILM_BY_ID[ep.filmId ?? ep.showId]?.tags?.includes('arthouse'))
    .sort((a, b) => String(a.filmId ?? a.showId).localeCompare(String(b.filmId ?? b.showId)));
  const loveActually = ready.find(ep => (ep.filmId ?? ep.showId) === 'film-love-actually');
  const bridgetJones = ready.find(ep => (ep.filmId ?? ep.showId) === 'film-bridget-jones-diary');
  let date = addDate(dateKey(partsAt(from, timeZone)), -1);
  const last = addDate(dateKey(partsAt(through, timeZone)), 1);
  const result = [];
  while (date <= last) {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const holidayDate = inHolidayWindow(date);
    const special = specialDays?.filmEvents(date, ready, timeZone) ?? [];
    const add = (hour, minute, film, blockId, blockTitle, maxDelayMinutes = 90) => {
      if (film) result.push({ target: wallTime(date, hour, minute, timeZone), film, blockId, blockTitle, maxDelayMinutes });
    };
    if (!special.length && holidayDate && date.endsWith('-12-31') && holiday.length) {
      const firstFallback = chooseByDate(holiday.filter(ep => ep !== bridgetJones), date);
      const first = loveActually ?? firstFallback ?? bridgetJones;
      const second = bridgetJones && bridgetJones !== first ? bridgetJones :
        chooseByDate(holiday.filter(ep => ep !== first), date);
      add(19, 0, first, 'holiday-new-year', 'Новогодний эфир');
      add(21, 30, second, 'holiday-new-year', 'Новогодний эфир', 150);
    } else if (!special.some(event => event.film)) {
      if (holidayDate) add(19, 0, chooseByDate(holiday, date) ?? chooseByDate(family, date), 'holiday-film', 'Новогоднее кино', 150);
      if (weekday === 5) add(21, 0, chooseByDate(cinema, date, 7), 'friday-film', 'Кино в пятницу');
      if (weekday === 6 && !special.some(event => event.holdUntil)) add(23, 0, chooseByDate(arthouse, date, 7) ?? chooseByDate(ready, date, 7), 'arthouse-film', 'Арт-кино');
      if (weekday === 0) add(15, 0, chooseByDate(family, date, 7), 'sunday-film', 'Семейное кино');
    }
    result.push(...special);
    date = addDate(date, 1);
  }
  return result.filter(slot => slot.target >= from - 2 * DAY && slot.target <= through + 2 * DAY)
    .sort((a, b) => a.target - b.target || a.blockId.localeCompare(b.blockId));
}

export function isFilmEpisode(item) {
  return item?.kind === 'film' && Object.hasOwn(FILM_BY_ID, item.filmId ?? item.showId);
}
