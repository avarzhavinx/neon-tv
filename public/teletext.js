import {createViewScope} from './view-scope.js';
import {teletextPages,teletextRows} from './portal-features.js';
import {displayAiringTitle,onAirArchiveClip} from './titles.js';

const safe = value => String(value ?? '').replace(/[\r\n\t]/g, ' ').trim();
const fit = (value, length = 40) => [...safe(value)].slice(0, length).join('');
const wrap = (value, length = 40) => {
  const words = safe(value).split(/\s+/).filter(Boolean), lines = [];
  let line = '';
  for (const word of words) {
    if (word.length > length) {
      if (line) lines.push(line);
      for (let index = 0; index < word.length; index += length) lines.push(word.slice(index, index + length));
      line = '';
    } else if (!line) line = word;
    else if (`${line} ${word}`.length <= length) line += ` ${word}`;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines;
};
const clock = (time, zone = 'Europe/Rome') => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(time);
const dayName = (dateKey, zone = 'Europe/Rome') => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, weekday: 'short'}).format(new Date(`${dateKey}T12:00:00`));
const deg = value => (value === null || value === undefined || !Number.isFinite(value)) ? '—' : `${Math.round(value)}°`;
export function teletextAiringRows(item, zone = 'Europe/Rome', title = displayAiringTitle(item)) {
  const prefix = `${clock(item.start, zone)}  `;
  const indent = ' '.repeat(prefix.length);
  return wrap(title, 40 - prefix.length).map((line, index) => `${index ? indent : prefix}${line}`);
}

export function mountView(root) {
  const scope = createViewScope(root);
  const screen = root.querySelector('#teletext-screen');
  if (!screen) return scope.dispose;
  const numberInput = root.querySelector('#teletext-number');
  const pageButtons = root.querySelector('#teletext-pages');
  let editorial = {shows: {}};
  let programme = {};
  let programmeReceivedAt = performance.now();
  const airClock = () => Number.isFinite(programme.now) ? programme.now + performance.now() - programmeReceivedAt : Date.now();
  let weather = null;
  let horoscope = null;
  let pages = teletextPages(editorial);
  let pageNumber = Number(new URL(location.href).searchParams.get('page')) || 100;
  let subpage = Math.max(0, (Number(new URL(location.href).searchParams.get('sub')) || 1) - 1);
  let subpages = 1;
  let digitBuffer = '';
  let displayedAiring;
  const set = lines => {
    screen.replaceChildren(...teletextRows(lines).flatMap((line, index) => {
      const row = document.createElement('span');
      if (index < 3) row.className = 'teletext-heading';
      row.textContent = line;
      return index < 23 ? [row, '\n'] : [row];
    }));
  };
  const numbered = (label, number) => fit(label, 37).padEnd(37) + String(number);
  const entries = now => [programme.current, ...(programme.upcoming || [])].filter(item => item && Number(item.end) > now);
  const currentAiring = now => onAirArchiveClip(programme, now) ?? entries(now).find(item => item.start <= now);
  function pageLines(page) {
    const now = airClock(), zone = programme.timeZone || 'Europe/Rome';
    const items = entries(now);
    const rows = [numbered('NEON TV  /  ТЕЛЕТЕКСТ', page.number), '────────────────────────────────────────'];
    subpages = 1;
    if (page.number === 100) {
      rows.push(numbered('Содержание', 100), numbered('СЕЙЧАС В ЭФИРЕ', 101), numbered('СЛЕДУЮЩИЕ ПЕРЕДАЧИ', 102), numbered('КИНО', 103), numbered('ПОГОДА', 400), numbered('ГОРОСКОП', 410), '');
      const shows = pages.filter(item => item.showId), perPage = 12;
      subpages = Math.max(1, Math.ceil(shows.length / perPage));
      subpage = Math.min(subpage, subpages - 1);
      rows.push(`СТРАНИЦЫ ШОУ  ${subpage + 1}/${subpages}`);
      for (const show of shows.slice(subpage * perPage, (subpage + 1) * perPage)) rows.push(numbered(show.label, show.number));
      rows.push('← → ЛИСТАТЬ  ·  ВВЕДИ НОМЕР СТРАНИЦЫ');
    } else if (page.number === 101) {
      const clip = onAirArchiveClip(programme, now);
      displayedAiring = clip ?? items.find(item => item.start <= now);
      rows.push('СЕЙЧАС В ЭФИРЕ', '', ...(displayedAiring ? teletextAiringRows(displayedAiring, zone, clip?.title)
        : [programme.now ? 'Скоро в эфире' : 'Уточняем программу эфира']));
      rows.push(...items.filter(item => item.start > now).slice(0, 3).flatMap(item => teletextAiringRows(item, zone)));
      rows.push('', 'ПОЛНАЯ СЕТКА: /PROGRAMME');
    } else if (page.number === 102) {
      rows.push('СЛЕДУЮЩИЕ ПЕРЕДАЧИ', '');
      items.filter(item => Number(item.start) > now).slice(0, 15).forEach(item => rows.push(...teletextAiringRows(item, zone)));
      if (!items.some(item => Number(item.start) > now)) rows.push('Новых передач пока нет');
      rows.push('', 'ВРЕМЯ УКАЗАНО ПО РИМУ');
    } else if (page.number === 103) {
      rows.push('КИНО NEON TV', '');
      const films = items.filter(item => item.kind === 'film');
      films.slice(0, 15).forEach(item => rows.push(...teletextAiringRows(item, zone)));
      if (!films.length) rows.push('Следующий кинопоказ пока не найден');
      rows.push('', 'ПЕРЕЙТИ: /CINEMA');
    } else if (page.showId) {
      const show = editorial.shows?.[page.showId] || {};
      rows.push(...wrap(`ШОУ: ${show.title || page.label}`), '', ...wrap(show.originalTitle || ''), ...wrap(show.description || 'Информация о передаче.'), '', 'БЛИЖАЙШИЕ ПОКАЗЫ');
      const showEntries = items.filter(item => item.showId === page.showId).slice(0, 12);
      showEntries.forEach(item => rows.push(...teletextAiringRows(item, zone)));
      if (!showEntries.length) rows.push('В эфирной сетке ближайших показов нет');
      rows.push('', `СТРАНИЦА ШОУ: /shows/${page.showId}`);
    } else if (page.number === 400) {
      rows.push('ПОГОДА · ТУРИН', '');
      if (!weather?.available) {
        rows.push(weather?.message ?? 'Нет связи с метеостанцией');
        rows.push('', 'ПРОВЕРЬ СВЯЗЬ И ОБНОВИ СТРАНИЦУ');
      } else {
        const c = weather.current ?? {};
        rows.push(`ТЕМПЕРАТУРА   ${deg(c.temperature)}`);
        rows.push(`ОЩУЩАЕТСЯ     ${deg(c.feelsLike)}`);
        rows.push(`ВЕТЕР         ${c.wind === null || c.wind === undefined ? '—' : `${c.wind} км/ч`}`);
        rows.push(`ОСАДКИ        ${c.precipitation === null || c.precipitation === undefined ? '—' : `${c.precipitation} мм`}`);
        rows.push(`НЕБО          ${c.text ?? '—'}`);
        rows.push('', 'ПРОГНОЗ НА 3 ДНЯ');
        for (const d of (weather.daily ?? [])) rows.push(`${dayName(d.date, zone).padEnd(4)} ${deg(d.min)}..${deg(d.max)}  ${d.text ?? ''}`);
      }
    } else if (page.number === 410) {
      const signs = horoscope?.signs ?? [];
      subpages = Math.max(1, signs.length);
      subpage = Math.min(subpage, subpages - 1);
      const sign = signs[subpage];
      rows.push(`ГОРОСКОП · ${horoscope?.date ?? 'СЕГОДНЯ'}`, '');
      if (!sign) {
        rows.push('Гороскоп готовится…');
      } else {
        rows.push(`— ${sign.name} — · ЗНАК ${subpage + 1}/${subpages} · ← →`, '');
        rows.push(...wrap(sign.mood));
        rows.push('', 'ЛЮБОВЬ', ...wrap(sign.love));
        rows.push('', 'РАБОТА', ...wrap(sign.work));
        rows.push('', 'ЗДОРОВЬЕ', ...wrap(sign.health));
        rows.push('', 'СОВЕТ', ...wrap(sign.tip));
      }
    }
    rows.length = Math.min(rows.length, 23);
    while (rows.length < 23) rows.push('');
    rows.push(numbered(`NEON TV · ${clock(now, zone)}`, page.number));
    return rows;
  }
  function render(loading = false) {
    pages = teletextPages(editorial);
    if (loading && pageNumber >= 104) { set(['NEON TV  /  ТЕЛЕТЕКСТ', '', 'ЗАГРУЖАЕМ КАТАЛОГ…']); return; }
    if (!pages.some(item => item.number === pageNumber)) pageNumber = 100;
    const page = pages.find(item => item.number === pageNumber);
    set(pageLines(page));
    numberInput.value = String(pageNumber);
    pageButtons.replaceChildren();
    pages.forEach(item => {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = String(item.number); button.setAttribute('aria-current', String(item.number === pageNumber)); button.title = item.label;
      button.addEventListener('click', () => select(item.number), {once: true}); pageButtons.append(button);
    });
    const url = new URL(location.href);
    url.searchParams.set('page', String(pageNumber));
    if (subpage && subpages > 1) url.searchParams.set('sub', String(subpage + 1));
    else url.searchParams.delete('sub');
    history.replaceState({...history.state}, '', url.pathname + url.search + url.hash);
  }
  function select(number) { pageNumber = Number(number); subpage = 0; render(); }
  function step(delta) {
    if (subpages > 1) { subpage = (subpage + delta + subpages) % subpages; render(); return; }
    const index = Math.max(0, pages.findIndex(item => item.number === pageNumber));
    select(pages[(index + delta + pages.length) % pages.length].number);
  }
  const keydown = event => {
    if (event.target?.matches?.('input,textarea,select,[contenteditable="true"]')) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); step(1); }
    else if (/^\d$/.test(event.key)) { digitBuffer = (digitBuffer + event.key).slice(-3); if (digitBuffer.length === 3 && pages.some(item => item.number === Number(digitBuffer))) { select(Number(digitBuffer)); digitBuffer = ''; } }
  };
  scope.listen(document, 'keydown', keydown);
  scope.listen(root, 'click', event => { const button = event.target.closest('[data-page-step]'); if (button) step(Number(button.dataset.pageStep)); });
  scope.listen(numberInput, 'input', () => { if (numberInput.value.length === 3) select(numberInput.value); });
  async function refreshProgramme() {
    try {
      const response = await scope.fetchLatest('teletext-programme', '/api/programme?hours=24', {cache: 'no-store'});
      if (!response.ok) return;
      const data = await response.json();
      if (scope.disposed) return;
      programme = data;
      programmeReceivedAt = performance.now();
      const page = pages.find(item => item.number === pageNumber);
      if (page?.showId || [101, 102, 103].includes(page?.number)) set(pageLines(page));
    } catch { /* Keep the last available programme. */ }
  }
  async function refresh() {
    const [editorialResult, weatherResult, horoscopeResult] = await Promise.allSettled([
      scope.fetch('/api/editorial', {cache: 'no-store'}).then(response => { if (!response.ok) throw Error(); return response.json(); }),
      scope.fetch('/api/weather', {cache: 'no-store'}).then(response => { if (!response.ok) throw Error(); return response.json(); }),
      scope.fetch('/api/horoscope', {cache: 'no-store'}).then(response => { if (!response.ok) throw Error(); return response.json(); }),
    ]);
    if (scope.disposed) return;
    if (editorialResult.status === 'fulfilled') editorial = editorialResult.value;
    if (weatherResult.status === 'fulfilled') weather = weatherResult.value;
    if (horoscopeResult.status === 'fulfilled') horoscope = horoscopeResult.value;
    pages = teletextPages(editorial); render();
  }
  render(true);
  void refresh();
  void refreshProgramme();
  scope.interval(() => { if (!document.hidden) void refresh(); }, 600000);
  scope.interval(() => { if (!document.hidden) void refreshProgramme(); }, 30000);
  scope.interval(() => {
    if (!document.hidden && pageNumber === 101 && currentAiring(airClock()) !== displayedAiring) set(pageLines(pages.find(item => item.number === 101)));
  }, 1000);
  scope.listen(document, 'visibilitychange', () => { if (!document.hidden) void refreshProgramme(); });
  return scope.dispose;
}
