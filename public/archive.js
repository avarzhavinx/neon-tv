import {createViewScope,formatClock} from './view-scope.js';
import {localDateKey} from './portal-features.js';
import {premiereBadge} from './programme.js';
import {displayShowTitle,displayEpisodeLabel} from './titles.js';

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 14;

export function dayKeyOffset(dateKey, offsetDays) {
  const stamp = Date.parse(`${dateKey}T12:00:00Z`);
  if (!Number.isFinite(stamp)) return null;
  return new Date(stamp + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

export function mountView(root = document) {
  const scope = createViewScope(root);
  const list = root.querySelector('#archive-list');
  if (!list) return scope.dispose;
  const dateNode = root.querySelector('#archive-date');
  const prevButton = root.querySelector('#archive-prev');
  const nextButton = root.querySelector('#archive-next');
  const yesterdayButton = root.querySelector('#archive-yesterday');
  const doc = root.ownerDocument || document;

  const state = { timeZone: 'Europe/Rome', todayKey: null, currentKey: null };

  const dayLabel = dateKey => new Intl.DateTimeFormat('ru-RU', { timeZone: state.timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(Date.parse(`${dateKey}T12:00:00Z`));
  const resolvedKey = () => state.currentKey ?? (state.todayKey ? dayKeyOffset(state.todayKey, -1) : null);

  function watchHref(entry) {
    if (entry.kind === 'film') return '/cinema#' + encodeURIComponent(entry.filmId || entry.id || '');
    return entry.showId ? '/shows/' + encodeURIComponent(entry.showId) : '/programme';
  }

  function updateNav() {
    const min = state.todayKey ? dayKeyOffset(state.todayKey, -LOOKBACK_DAYS) : null;
    const max = state.todayKey ? dayKeyOffset(state.todayKey, -1) : null;
    const current = resolvedKey();
    if (prevButton) prevButton.disabled = !min || !current || current <= min;
    if (nextButton) nextButton.disabled = !max || !current || current >= max;
    if (yesterdayButton) yesterdayButton.disabled = state.currentKey === null;
  }

  function render(payload) {
    state.timeZone = payload.timeZone || state.timeZone;
    if (!state.todayKey && Number.isFinite(payload.now)) state.todayKey = localDateKey(payload.now, state.timeZone);
    const dateKey = resolvedKey();
    if (dateKey && dateNode) dateNode.textContent = dayLabel(dateKey);
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    list.replaceChildren();
    if (!entries.length) {
      const empty = doc.createElement('p');
      empty.className = 'archive-empty';
      empty.textContent = 'Показов в архиве нет.';
      list.append(empty);
      updateNav();
      return;
    }
    for (const entry of entries) {
      const row = doc.createElement('article');
      row.className = 'archive-entry';
      const time = doc.createElement('time');
      time.textContent = formatClock(entry.start, state.timeZone);
      const body = doc.createElement('div');
      body.className = 'archive-entry__copy';
      const title = doc.createElement('strong');
      title.textContent = displayShowTitle(entry);
      const episode = doc.createElement('span');
      episode.textContent = displayEpisodeLabel(entry);
      body.append(title, episode);
      const badge = premiereBadge(entry);
      if (badge) {
        const mark = doc.createElement('span');
        mark.className = badge.className;
        mark.textContent = badge.text;
        body.append(mark);
      }
      const watch = doc.createElement('a');
      watch.className = 'archive-watch';
      watch.href = watchHref(entry);
      watch.textContent = 'Смотреть';
      watch.setAttribute('aria-label', `Смотреть: ${displayShowTitle(entry)}${displayEpisodeLabel(entry) ? ' · ' + displayEpisodeLabel(entry) : ''}`);
      row.append(time, body, watch);
      list.append(row);
    }
    updateNav();
  }

  async function loadDay(dateKey) {
    const query = dateKey ? `day=${encodeURIComponent(dateKey)}` : '';
    const response = await scope.fetch(`/api/archive${query ? '?' + query : ''}`, { cache: 'no-store' });
    if (!response.ok) throw Error('archive');
    return response.json();
  }

  async function refresh() {
    try {
      const payload = await loadDay(state.currentKey);
      if (scope.disposed) return;
      render(payload);
    } catch {
      if (scope.disposed) return;
      dateNode.textContent = 'Архив временно недоступен';
      list.replaceChildren();
      const error = doc.createElement('p');
      error.className = 'archive-error';
      error.textContent = 'Не удалось получить архив. Обнови страницу, чтобы попробовать ещё раз.';
      list.append(error);
    }
  }

  scope.listen(prevButton, 'click', () => { state.currentKey = dayKeyOffset(resolvedKey(), -1); void refresh(); });
  scope.listen(nextButton, 'click', () => { state.currentKey = dayKeyOffset(resolvedKey(), +1); void refresh(); });
  scope.listen(yesterdayButton, 'click', () => { state.currentKey = null; void refresh(); });

  void refresh();
  return scope.dispose;
}
