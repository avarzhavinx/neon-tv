import { createViewScope } from './view-scope.js';
import { guideAiringUrl } from './airing-link.js';
import { displayShowTitle } from './titles.js';
import { artwork, editorialFilm, loadEditorial } from './editorial-catalogue.js';

export function mountView(root = document) {
  const scope = createViewScope(root);
  const $ = selector => root.querySelector(selector);
  const grid = $('#cinema-grid');
  if (!grid) return scope.dispose;
  let data = null;
  let serverClock = { epoch: Date.now(), performance: performance.now() };
  let timeZone = 'Europe/Rome';
  const cardRows = new Map();

  const el = (tag, className, text) => {
    const item = (root.ownerDocument || document).createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };
  const now = () => serverClock.epoch + performance.now() - serverClock.performance;
  const clock = value => new Intl.DateTimeFormat('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(value);
  const date = value => new Intl.DateTimeFormat('ru-RU', { timeZone, day: 'numeric', month: 'short' }).format(value);
  const duration = value => Number.isFinite(Number(value)) ? `${Math.max(1, Math.round(Number(value) / 60))} мин` : '';
  const tagLabels = new Map([['holiday', 'Праздничный фильм'], ['family', 'Семейный'], ['holiday-special', 'Праздничный спецвыпуск'], ['tie-in', 'По мотивам сериала'], ['daria-movie', 'Фильм о Дарье'], ['arthouse', 'Арт-кино']]);

  function status(text, state = 'loading', retry = false) {
    const host = $('#cinema-status');
    host.dataset.state = state;
    $('#cinema-status-text').textContent = text;
    $('#cinema-retry').hidden = !retry;
  }

  function setMiniPoster(id, film, scheduleEntry) {
    const poster = $(id);
    const title = film?.title || (scheduleEntry ? displayShowTitle(scheduleEntry) : 'NEON TV');
    poster.replaceChildren(el('span', '', title));
    const year = film?.year;
    if (year) poster.append(el('small', '', String(year)));
  }

  function renderAirings() {
    if (!data) return;
    timeZone = data.timeZone || 'Europe/Rome';
    const current = data.current;
    const upcoming = Array.isArray(data.upcoming) ? data.upcoming.filter(item => item?.kind === 'film') : [];
    const nowAt = now();
    const live = current?.kind === 'film' && Number(current.start) <= nowAt && Number(current.end) > nowAt ? current : null;
    const next = upcoming.find(item => Number(item.start) > nowAt && Number(item.end) > nowAt) || null;
    $('#film-current-time').textContent = clock(nowAt);
    $('#film-current-title').textContent = live ? displayShowTitle(live) : 'Сейчас фильма нет';
    $('#film-current-detail').textContent = live ? `Сеанс начался в ${clock(live.start)}` : 'Следующий сеанс появится в расписании.';
    setMiniPoster('#film-current-poster', live && data.films?.find(film => film.id === live.filmId), live);
    const percent = live ? Math.max(0, Math.min(100, (nowAt - live.start) / (live.end - live.start) * 100)) : 0;
    const progress = $('#film-current-progress');
    progress.setAttribute('aria-valuenow', String(Math.round(percent)));
    progress.firstElementChild.style.width = `${percent}%`;
    $('#film-current-remaining').textContent = live ? `До конца фильма · ${duration(Math.max(0, live.end - nowAt) / 1000)}` : 'Кино NEON TV';
    $('#film-next-time').textContent = next ? clock(next.start) : '--:--';
    $('#film-next-title').textContent = next ? displayShowTitle(next) : 'Скоро в эфире';
    $('#film-next-detail').textContent = next ? date(next.start) : 'Здесь появится следующий фильм';
    $('#film-next-duration').textContent = next ? duration(next.duration) : 'Кино NEON TV';
    setMiniPoster('#film-next-poster', next && data.films?.find(film => film.id === next.filmId), next);

    const host = $('#cinema-schedule-list');
    const items = [live, ...upcoming.filter(item => item !== live && Number(item.start) > nowAt && Number(item.end) > nowAt)].filter(Boolean).slice(0, 6);
    const signature = JSON.stringify(items.map(item => [item.id, item.start, item.end, item.title, item.filmId, item.start <= nowAt && item.end > nowAt]));
    if (host.dataset.signature === signature) return;
    host.dataset.signature = signature;
    if (!items.length) {
      host.replaceChildren(el('p', '', 'Пока нет запланированных сеансов.'));
      return;
    }
    const fragment = (root.ownerDocument || document).createDocumentFragment();
    for (const entry of items) {
      const link = el('a', 'cinema-showtime');
      link.href = guideAiringUrl(entry, timeZone);
      const time = el('time', '', clock(entry.start));
      time.dateTime = new Date(entry.start).toISOString();
      const copy = el('span');
      copy.append(el('strong', '', displayShowTitle(entry)));
      copy.append(el('small', '', `${entry.start <= nowAt && entry.end > nowAt ? 'Сейчас в эфире' : date(entry.start)} · ${duration(entry.duration)}`));
      link.append(time, copy);
      fragment.append(link);
    }
    host.replaceChildren(fragment);
  }

  function filmState(film, liveIds) {
    if (liveIds.has(film.id)) return ['live', 'Сейчас в эфире'];
    if (film.ready === true || film.status === 'ready') return ['ready', 'Готово к эфиру'];
    if (film.status === 'unavailable') return ['pending', 'Файл недоступен'];
    if (film.status === 'discovered' || film.status === 'pending') return ['pending', 'Проверяется'];
    return ['pending', 'Скоро на NEON TV'];
  }

  function createFilmCard(film) {
    const card = el('article', 'cinema-film');
    const poster = el('a', 'cinema-film__poster');
    const fallback = el('span', 'cinema-film__placeholder');
    fallback.append(el('span', '', 'КИНО · NEON TV'), el('b', '', film.title || 'Фильм'));
    poster.append(fallback);
    const art = artwork(film.id, film.poster || '');
    if (art) {
      const image = el('img');
      image.alt = '';
      image.width = 400;
      image.height = 560;
      image.loading = 'lazy';
      image.decoding = 'async';
      image.addEventListener('load', () => fallback.remove(), { once: true });
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = art;
      poster.append(image);
    }
    const year = el('span', 'cinema-film__year');
    poster.append(year);
    const body = el('div', 'cinema-film__body');
    const tags = el('div', 'cinema-film__tags');
    const title = el('h3');
    const original = el('p', 'cinema-film__original');
    const description = el('p', 'cinema-film__description');
    const facts = el('p', 'cinema-film__original');
    const tagline = el('p', 'cinema-film__tagline');
    const why = el('p', 'cinema-film__why');
    const state = el('div', 'cinema-film__state');
    const stateText = el('span');
    state.append(el('i'), stateText);
    const airing = el('a', 'cinema-film__airing');
    body.append(tags, title, original, facts, tagline, description, why, state, airing);
    card.append(poster, body);
    grid.append(card);
    const entry = { card, poster, fallbackTitle: fallback.lastElementChild, year, tags, title, original, facts, tagline, description, why, stateText, airing };
    cardRows.set(film.id, entry);
    return entry;
  }

  function updateFilmCard(entry, film, airing, state, label) {
    const editorial = editorialFilm(film.id);
    const title = film.title || 'Фильм';
    entry.card.dataset.state = state;
    entry.fallbackTitle.textContent = title;
    entry.title.textContent = title;
    entry.original.textContent = film.originalTitle || '';
    entry.original.hidden = !film.originalTitle;
    entry.year.textContent = film.year ? String(film.year) : '';
    entry.year.hidden = !film.year;
    entry.facts.textContent = editorial ? [editorial.director, editorial.audioLabel].filter(Boolean).join(' · ') : '';
    entry.description.textContent = editorial?.description ?? '';
    entry.tagline.textContent = editorial?.tagline ?? '';
    entry.tagline.hidden = !editorial?.tagline;
    entry.why.textContent = editorial?.why ?? '';
    entry.why.hidden = !editorial?.why;
    entry.card.id = film.id;
    const labels = editorial?.category ? [editorial.category] :
      [...new Set((film.tags || []).map(tag => tagLabels.get(String(tag).toLowerCase())).filter(Boolean))].slice(0, 2);
    const tagSignature = labels.join('|');
    if (entry.tags.dataset.signature !== tagSignature) {
      entry.tags.dataset.signature = tagSignature;
      entry.tags.replaceChildren(...labels.map(value => el('span', '', value)));
    }
    entry.stateText.textContent = label;
    if (airing) entry.poster.href = guideAiringUrl(airing, timeZone);
    else entry.poster.removeAttribute('href');
    entry.poster.setAttribute('aria-label', airing ? `Смотреть расписание фильма «${title}»` : `Фильм «${title}»`);
    entry.airing.hidden = !airing;
    if (airing) {
      entry.airing.href = guideAiringUrl(airing, timeZone);
      entry.airing.textContent = airing.start <= now() && airing.end > now()
        ? `Сейчас в эфире · до ${clock(airing.end)} →`
        : `Следующий показ · ${date(airing.start)} в ${clock(airing.start)} →`;
    }
  }

  function renderCatalogue() {
    const films = Array.isArray(data?.films) ? data.films : [];
    const entries = [data?.current, ...(data?.upcoming || [])].filter(Boolean);
    const nowAt = now();
    const liveIds = new Set(entries.filter(entry => entry.kind === 'film' && entry.start <= nowAt && entry.end > nowAt).map(entry => entry.filmId));
    const nextByFilm = new Map();
    for (const entry of entries.filter(item => item.kind === 'film').sort((a, b) => a.start - b.start)) {
      if (!nextByFilm.has(entry.filmId) && entry.end > nowAt) nextByFilm.set(entry.filmId, entry);
    }
    $('#cinema-count').textContent = films.length === 1 ? '1 фильм' : `${films.length} фильмов`;
    $('#cinema-empty').hidden = films.length > 0;
    if (!films.length) {
      grid.replaceChildren();
      cardRows.clear();
      return;
    }
    const retained = new Set(films.map(film => film.id));
    for (const [id, entry] of cardRows) {
      if (!retained.has(id)) {
        entry.card.remove();
        cardRows.delete(id);
      }
    }
    for (const film of films) {
      const [state, label] = filmState(film, liveIds);
      const entry = cardRows.get(film.id) || createFilmCard(film);
      updateFilmCard(entry, film, nextByFilm.get(film.id), state, label);
    }
    films.forEach((film, index) => {
      const card = cardRows.get(film.id).card;
      if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index] || null);
    });
    grid.setAttribute('aria-busy', 'false');
    const fragment = location.hash.slice(1);
    if (fragment && !grid.dataset.initialAnchorDone && cardRows.has(fragment)) {
      grid.dataset.initialAnchorDone = 'true';
      cardRows.get(fragment).card.scrollIntoView();
    }
  }

  function render() {
    renderAirings();
    renderCatalogue();
  }

  async function refresh() {
    try {
      const [response] = await Promise.all([scope.fetchLatest('films', '/api/films', { cache: 'no-store' }), loadEditorial()]);
      if (!response.ok) throw new Error('Не удалось загрузить кино. Проверь соединение и повтори попытку.');
      const payload = await response.json();
      if (!Array.isArray(payload.films) || !Array.isArray(payload.upcoming)) throw new Error('Сервер прислал неполное расписание фильмов.');
      data = payload;
      serverClock = { epoch: Number.isFinite(payload.now) ? payload.now : Date.now(), performance: performance.now() };
      timeZone = payload.timeZone || 'Europe/Rome';
      render();
      status(`${payload.films.length} фильмов в каталоге · время эфира ${timeZone}`, 'ready');
    } catch (error) {
      if (!data) status(error.message, 'error', true);
      else status('Не удалось обновить кино. Показаны последние загруженные данные.', 'error', true);
    }
  }

  scope.listen($('#cinema-retry'), 'click', () => void refresh());
  const visibilityTarget = root.nodeType === 9 ? root : root.ownerDocument;
  scope.listen(visibilityTarget, 'visibilitychange', () => { if (!visibilityTarget.hidden) void refresh(); });
  scope.interval(() => {
    if (data) renderAirings();
    if (!visibilityTarget.hidden) void refresh();
  }, 30_000);
  void refresh();
  return scope.dispose;
}
