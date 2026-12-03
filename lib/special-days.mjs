import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DAY = 86_400_000;
const MINUTE = 60_000;
const GRID = 5 * MINUTE;
const formats = new Map();
const episodeKey = (show, season, episode) => [show, Number(season), Number(episode)].join('/');
const dateOffset = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);

export function localDate(time, timeZone) {
  if (!formats.has(timeZone)) formats.set(timeZone, new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }));
  const parts = formats.get(timeZone).formatToParts(time);
  const get = type => parts.find(part => part.type === type).value;
  return { date: [get('year'), get('month'), get('day')].join('-'), hour: +get('hour'), minute: +get('minute') };
}

function wallTime(date, clock, timeZone) {
  const [hour, minute] = clock.split(':').map(Number);
  const wanted = Date.parse(date + 'T00:00:00Z') + (hour * 60 + minute) * MINUTE;
  let guess = wanted;
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = localDate(guess, timeZone);
    guess += wanted - (Date.parse(local.date + 'T00:00:00Z') + (local.hour * 60 + local.minute) * MINUTE);
  }
  return guess;
}

export function localDayBounds(time, timeZone = 'Europe/Rome') {
  const { date } = localDate(time, timeZone);
  return { start: wallTime(date, '00:00', timeZone), end: wallTime(dateOffset(date, 1), '00:00', timeZone) };
}

export function createSpecialDays(config = {}, catalogue = []) {
  const days = Array.isArray(config.days) ? config.days : [];
  const ramp = Array.isArray(config.ramp) ? config.ramp : [];
  const holiday = new Map(catalogue.filter(entry => ['verified', 'likely'].includes(entry.confidence) &&
    ['christmas', 'newyear', 'winter'].includes(entry.theme))
    .map(entry => [episodeKey(entry.show, entry.season, entry.episode), entry]));
  const day = date => days.find(special => special.through
    ? date >= special.date && date <= special.through
    : special.date === date || special.date === date.slice(5));
  function rampHours(date) {
    if (date.slice(5, 7) !== '12') return [];
    const dateNumber = Number(date.slice(-2));
    const rule = ramp.find(entry => dateNumber >= entry.from && dateNumber <= entry.to);
    return rule && (dateNumber - rule.from) % rule.every === 0 ? rule.hours : [];
  }
  function holidayTarget(local, state) {
    const special = day(local.date);
    const block = special?.blocks?.find(item => local.hour >= item.from && local.hour < item.to);
    const hours = block?.hours ?? rampHours(local.date);
    const lower = block?.from ?? hours[0];
    const upper = block?.to ?? (hours.at(-1) >= 21 ? 24 : hours.at(-1) + 3);
    const eligible = local.hour >= lower && local.hour < upper && (state?.count ?? 0) < hours.filter(hour => hour <= local.hour).length;
    return { special, block, eligible };
  }
  function lookup(episode) {
    return holiday.get(episodeKey(episode.showId, episode.season, episode.episode ?? episode.number));
  }
  function countdownFor(date, timeZone) {
    const special = day(date);
    const interval = special?.countdown;
    if (!interval) return null;
    return {
      start: wallTime(date, interval.from, timeZone),
      midnight: wallTime(date, interval.midnight, timeZone),
      end: wallTime(date, interval.to, timeZone),
      title: special.title,
    };
  }
  function status(now, timeZone) {
    const { date } = localDate(now, timeZone);
    const tomorrow = dateOffset(date, 1);
    const seen = new Set();
    const banners = [date, tomorrow].flatMap(on => {
      const entry = day(on);
      if (!entry || seen.has(entry.id)) return [];
      seen.add(entry.id);
      return [{ id: entry.id, date: on, title: entry.title, description: entry.description, tomorrow: on === tomorrow }];
    });
    const countdown = countdownFor(date, timeZone) ?? countdownFor(dateOffset(date, -1), timeZone);
    return { banners, countdown: countdown && now >= countdown.start - 5 * MINUTE && now < countdown.end ? countdown : null };
  }
  function filmEvents(date, films, timeZone) {
    const special = day(date);
    if (!special) return [];
    const events = [];
    for (const slot of special.films ?? []) {
      if (slot.date && slot.date !== date) continue;
      const film = slot.ids.map(id => films.find(item => (item.filmId ?? item.showId) === id)).find(Boolean);
      if (!film) continue;
      const target = slot.at ? wallTime(date, slot.at, timeZone) :
        Math.floor((wallTime(date, slot.endsBy, timeZone) - film.duration * 1000) / GRID) * GRID;
      const previous = events.at(-1);
      if (previous && previous.target + previous.film.duration * 1000 > target) continue;
      events.push({ target, film, blockId: 'special-' + special.id, blockTitle: special.title, special: special.title, maxDelayMinutes: 0 });
    }
    const countdown = countdownFor(date, timeZone);
    if (countdown) events.push({ target: countdown.start, holdUntil: countdown.end, maxDelayMinutes: 0, blockId: 'special-countdown' });
    return events;
  }
  return {
    active: Boolean(days.length || (ramp.length && holiday.size)),
    fingerprint: JSON.stringify([config, catalogue]),
    hasHolidayEpisodes: Boolean(holiday.size),
    holidayTarget, lookup, status, filmEvents,
    seasonal: date => date.slice(5) >= '12-01' || date.slice(5) <= '01-13',
  };
}
export async function loadSpecialDays(root) {
  async function read(name, fallback) {
    try { return JSON.parse(await readFile(path.join(root, 'data', name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  }
  const [config, catalogue] = await Promise.all([read('special-days.json', {}), read('holiday-episodes.json', [])]);
  return createSpecialDays(config, catalogue);
}
