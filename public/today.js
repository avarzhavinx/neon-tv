import {createViewScope} from './view-scope.js';
import {localDateKey} from './portal-features.js';
import {displayAiringTitle} from './titles.js';

const DAY_MS = 86_400_000;
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const clock = (time, zone) => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(time);
const title = item => displayAiringTitle(item);

/** Shift an ISO date key by whole calendar days; pure date-string arithmetic, so DST-safe. */
export function dayKeyOffset(dateKey, offsetDays) {
  const stamp = Date.parse(`${dateKey}T12:00:00Z`);
  if (!Number.isFinite(stamp)) return null;
  return new Date(stamp + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** The `count` consecutive date keys starting at `todayKey`. */
export function weekDateKeys(todayKey, count = 7) {
  return Array.from({length: count}, (_, index) => dayKeyOffset(todayKey, index));
}

/** Sorted, de-duplicated entries that actually air inside the day described by a programme payload. */
export function entriesForDay(programme = {}, zone = 'Europe/Rome') {
  const scheduleEntries = Array.isArray(programme.entries) ? programme.entries : [programme.current, ...(programme.upcoming || [])];
  const items = scheduleEntries.filter(item => item && (Number.isFinite(programme.dayStart)
    ? item.start < programme.until && item.end > programme.dayStart
    : localDateKey(item.start, zone) === localDateKey(programme.now ?? Date.now(), zone)));
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.id || item.showId || item.title}:${item.start}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.start - b.start);
}

const dayHeading = (dateKey, zone) => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, weekday: 'short', day: 'numeric', month: 'short'}).format(Date.parse(`${dateKey}T12:00:00Z`));
const dayLabel = (dateKey, zone) => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'}).format(Date.parse(`${dateKey}T12:00:00Z`));

/** Compact per-day columns: time + show + episode title. */
export function renderWeek(days, zone = 'Europe/Rome') {
  return days.map(({dateKey, programme}) => {
    const entries = programme ? entriesForDay(programme, zone) : [];
    const rows = entries.map(item => `<li><time>${escape(clock(item.start, zone))}</time><span>${escape(title(item))}</span></li>`).join('');
    return `<section class="week-day"><h3>${escape(dayHeading(dateKey, zone))}</h3>${rows ? `<ol>${rows}</ol>` : '<p class="today-empty">Показов нет.</p>'}</section>`;
  }).join('');
}

export function mountView(root) {
  const scope = createViewScope(root);
  const edition = root.querySelector('#today-editions'), weekNode = root.querySelector('#today-week'), weekToggle = root.querySelector('#today-week-toggle'), dateNode = root.querySelector('#today-date');
  if (!edition) return scope.dispose;
  scope.listen(root.querySelector('#today-print'), 'click', () => window.print());

  const state = { zone: 'Europe/Rome', todayKey: null, currentKey: null };

  async function loadDay(dateKey) {
    const query = dateKey ? `day=${encodeURIComponent(dateKey)}` : 'day=today';
    const response = await scope.fetch(`/api/programme?${query}`, {cache: 'no-store'});
    if (!response.ok) throw Error('programme');
    return response.json();
  }

  const renderDay = programme => {
    const zone = programme.timeZone || state.zone;
    state.zone = zone;
    const entries = entriesForDay(programme, zone);
    const highlights = entries.filter(item => item.kind === 'film' || item.special || item.holiday || item.premiere).slice(0, 5);
    const section = (heading, collection) => `<section class="today-section"><h2>${escape(heading)}</h2>${collection.length ? collection.map(item => { const href = item.kind === 'film' ? '/cinema#' + encodeURIComponent(item.filmId || item.id || '') : item.showId ? '/shows/' + encodeURIComponent(item.showId) : '/programme'; return `<article class="today-entry"><time>${escape(clock(item.start, zone))}</time><div><a href="${href}">${escape(title(item))}</a><small>${escape(item.special || (item.holiday ? '❄ Праздничный выпуск' : item.premiere ? 'Премьера' : item.blockTitle || 'Кино'))}</small></div></article>`; }).join('') : '<p class="today-empty">Показов пока нет.</p>'}</section>`;
    const specials = (programme.specials?.banners || []).filter(banner => !banner.tomorrow);
    const special = specials.length ? '<section class="today-section"><h2>Спецэфир</h2>' + specials.map(banner => `<p><b>${escape(banner.title)}</b> · ${escape(banner.description)}</p>`).join('') + '</section>' : '';
    edition.innerHTML = `<div>${section('Главное сегодня', highlights.length ? highlights : entries.slice(0, 4))}${special}</div><div>${section('Сетка эфира', entries)}</div>`;
  };

  const renderWeekView = days => {
    weekNode.innerHTML = renderWeek(days, state.zone);
    const range = root.querySelector('#print-week-range');
    if (range && days.length) range.textContent = `${dayLabel(days[0].dateKey, state.zone)} — ${dayLabel(days.at(-1).dateKey, state.zone)}`;
  };

  function updateNav() {
    const min = dayKeyOffset(state.todayKey, -1), max = dayKeyOffset(state.todayKey, 7);
    const current = state.currentKey ?? state.todayKey;
    const prev = root.querySelector('#today-prev'), next = root.querySelector('#today-next'), today = root.querySelector('#today-today');
    if (prev) prev.disabled = !min || current <= min;
    if (next) next.disabled = !max || current >= max;
    if (today) today.disabled = state.currentKey === null;
  }

  async function refreshDay() {
    try {
      const programme = await loadDay(state.currentKey);
      if (scope.disposed) return;
      state.zone = programme.timeZone || state.zone;
      state.todayKey ??= localDateKey(Number(programme.now) || Date.now(), state.zone);
      const dateKey = state.currentKey ?? state.todayKey;
      dateNode.textContent = dayLabel(dateKey, state.zone);
      renderDay(programme);
      updateNav();
    } catch {
      if (scope.disposed) return;
      dateNode.textContent = 'Расписание временно недоступно';
      edition.innerHTML = '<p class="today-error">Не удалось получить программу. Обнови страницу, чтобы попробовать ещё раз.</p>';
    }
  }

  async function refreshWeek() {
    try {
      const live = await loadDay(null);
      const zone = live.timeZone || state.zone;
      state.zone = zone;
      state.todayKey ??= localDateKey(Number(live.now) || Date.now(), zone);
      const days = await Promise.all(weekDateKeys(state.todayKey, 7).map(async dateKey => {
        try { return {dateKey, programme: await loadDay(dateKey)}; }
        catch { return {dateKey, programme: null}; }
      }));
      if (scope.disposed) return;
      renderWeekView(days);
    } catch {
      if (scope.disposed) return;
    }
  }

  scope.listen(root.querySelector('#today-prev'), 'click', () => {
    state.currentKey = dayKeyOffset(state.currentKey ?? state.todayKey, -1);
    void refreshDay();
  });
  scope.listen(root.querySelector('#today-next'), 'click', () => {
    state.currentKey = dayKeyOffset(state.currentKey ?? state.todayKey, +1);
    void refreshDay();
  });
  scope.listen(root.querySelector('#today-today'), 'click', () => {
    state.currentKey = null;
    void refreshDay();
  });
  scope.listen(weekToggle, 'click', () => {
    const active = document.body.classList.toggle('today-week');
    weekToggle.setAttribute('aria-pressed', String(active));
  });

  void refreshDay();
  void refreshWeek();
  scope.listen(document, 'visibilitychange', () => { if (!document.hidden) void refreshDay(); });
  scope.interval(() => { if (!document.hidden) void refreshDay(); }, 600000);
  return scope.dispose;
}
