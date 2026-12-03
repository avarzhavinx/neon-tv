import { displayAiringTitle } from './titles.js';

const clean = value => String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').trim();

export function editorialSearch(data = {}, query = '') {
  const needle = clean(query);
  if (!needle) return [];
  const results = [];
  for (const [kind, records] of [['show', data.shows], ['film', data.films]]) {
    if (!records || typeof records !== 'object') continue;
    for (const [id, record] of Object.entries(records)) {
      const title = record?.title || id;
      const aliases = Array.isArray(record?.aliases) ? record.aliases : [];
      const originalTitle = record?.originalTitle || '';
      const haystack = clean([title, originalTitle, ...aliases, id].join(' '));
      if (!haystack.includes(needle)) continue;
      results.push({ kind, id, title, originalTitle, href: kind === 'show' ? `/shows/${encodeURIComponent(id)}` : `/cinema#${encodeURIComponent(id)}` });
    }
  }
  return results.slice(0, 10);
}

export function localDateKey(timestamp, timeZone = 'Europe/Rome') {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(timestamp);
  const part = name => parts.find(item => item.type === name)?.value || '00';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function selectTickerItems(programme = {}, now = Date.now()) {
  const entries = [programme.current, ...(programme.upcoming || [])].filter(item => item && Number.isFinite(Number(item.start)));
  const upcoming = entries.filter(item => Number(item.end) > now && Number(item.start) >= now).sort((a, b) => a.start - b.start);
  const current = entries.find(item => Number(item.start) <= now && Number(item.end) > now) || programme.current;
  const today = localDateKey(now, programme.timeZone || 'Europe/Rome');
  const tomorrowDate = localDateKey(now + 86400000, programme.timeZone || 'Europe/Rome');
  const specialItems = (programme.specials?.banners || []).map(banner => ({
    type: banner.tomorrow || banner.date === tomorrowDate ? 'ЗАВТРА' : 'СЕГОДНЯ',
    text: [banner.title, banner.description].filter(Boolean).join(' · '),
    href: '/programme',
  }));
  const items = [];
  const film = upcoming.find(item => item.kind === 'film');
  if (film) items.push({ type: 'СКОРО В КИНО', text: displayAiringTitle(film), href: '/cinema' });
  const premiere = upcoming.find(item => item.premiere === true);
  if (premiere) items.push({ type: 'ПРЕМЬЕРА', text: displayAiringTitle(premiere), href: premiere.kind === 'film' ? '/cinema' : `/shows/${encodeURIComponent(premiere.showId || '')}` });
  const tonight = upcoming.find(item => {
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: programme.timeZone || 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' }).format(item.start));
    const date = localDateKey(item.start, programme.timeZone || 'Europe/Rome');
    return date === today && hour >= 23 || (date === today || date === tomorrowDate) && hour >= 0 && hour < 6;
  });
  if (tonight) items.push({ type: 'СЕГОДНЯ НОЧЬЮ', text: displayAiringTitle(tonight), href: tonight.kind === 'film' ? '/cinema' : `/shows/${encodeURIComponent(tonight.showId || '')}` });
  items.push(...specialItems);
  if (!items.length && current) items.push({ type: 'СЕЙЧАС В ЭФИРЕ', text: displayAiringTitle(current), href: current.kind === 'film' ? '/cinema' : current.showId ? `/shows/${encodeURIComponent(current.showId)}` : '/programme' });
  return items;
}

export function teletextPages(editorial = {}) {
  const shows = Object.entries(editorial.shows || {}).map(([id, item]) => ({ id, title: item?.title || id }));
  return [
    { number: 100, label: 'Содержание' },
    { number: 101, label: 'СЕЙЧАС' },
    { number: 102, label: 'ДАЛЕЕ' },
    { number: 103, label: 'КИНО' },
    ...shows.map((show, index) => ({ number: 104 + index, label: show.title, showId: show.id })),
    { number: 400, label: 'ПОГОДА' },
    { number: 410, label: 'ГОРОСКОП' },
  ];
}

export function teletextRows(lines = []) {
  return Array.from({ length: 24 }, (_, index) => String(lines[index] ?? '').slice(0, 40).padEnd(40, ' '));
}
