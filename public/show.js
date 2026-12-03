import { artwork, editorialShow, loadEditorial, showFacts } from './editorial-catalogue.js';
import { getShowDetails, listShowDetails } from './show-data.js';
import { displayTitle, displayEpisodeLabel, displayEpisodeName } from './titles.js';
import { createViewScope } from './view-scope.js';
import { FAVOURITE_KEY, readFavourites, toggleFavourite } from './favourites.js';
import { guideAiringUrl } from './airing-link.js';

const PAGE_SIZE = 30;

export function mountView(root = document) {
  const scope = createViewScope(root);
  const $ = selector => root.querySelector(selector);
  const episodeList = $('#show-episode-list');
  if (!episodeList) return scope.dispose;

  const pathParts = location.pathname.split('/').filter(Boolean);
  const showId = root.dataset?.showId || (pathParts.at(-1) === 'show' ? '' : decodeURIComponent(pathParts.at(-1) || ''));
  const detail = getShowDetails(showId);
  const pageError = $('#show-page-error');
  const episodeLoading = $('#show-episodes-loading');
  const episodeError = $('#show-episodes-error');
  const episodeEmpty = $('#show-episodes-empty');
  const seasonSelect = $('#episode-season');
  const episodeSearch = $('#episode-search');
  const params = new URL(location.href).searchParams;

  let detailsPayload = null;
  let episodePayload = null;
  let episodePayloadKey = '';
  let episodeListSignature = '';
  const requestedPage = Number.parseInt(params.get('page') || '1', 10);
  let offset = (Math.max(1, Number.isFinite(requestedPage) ? requestedPage : 1) - 1) * PAGE_SIZE;
  let season = params.get('season') || '';
  let query = params.get('q') || '';
  let episodeGeneration = 0;
  let detailsGeneration = 0;
  let searchTimer = 0;
  let favourites = readFavourites();

  episodeSearch.value = query;
  seasonSelect.value = season;

  function updateQuery() {
    const url = new URL(location.href);
    if (season) url.searchParams.set('season', season);
    else url.searchParams.delete('season');
    if (query) url.searchParams.set('q', query);
    else url.searchParams.delete('q');
    const page = Math.floor(offset / PAGE_SIZE) + 1;
    if (page > 1) url.searchParams.set('page', String(page));
    else url.searchParams.delete('page');
    history.replaceState({ ...history.state }, '', `${url.pathname}${url.search}${url.hash}`);
  }

  function episodeRequestKey() {
    return JSON.stringify([offset, season, query]);
  }

  function applyEpisodeSearch() {
    scope.clearTimeout(searchTimer);
    searchTimer = 0;
    const nextQuery = episodeSearch.value.trim();
    if (nextQuery === query) return;
    query = nextQuery;
    offset = 0;
    updateQuery();
  }

  function escapeText(value = '') {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function episodeNumber(episode) {
    const value = episode.episode ?? episode.number ?? episode.id ?? '—';
    return String(value).padStart(2, '0');
  }

  function timestampOf(value) {
    if (typeof value === 'number') return value < 10_000_000_000 ? value * 1000 : value;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function isOnAir(episode) {
    if (!episode) return false;
    const now = Number(detailsPayload?.now);
    const start = timestampOf(episode.start);
    const end = timestampOf(episode.end);
    return Number.isFinite(now) && Number.isFinite(start) && Number.isFinite(end) && now >= start && now < end;
  }

  function cleanTitle(episode) {
    const entry = { ...episode, showId };
    return displayEpisodeName(entry) || displayTitle(entry);
  }

  function formatTime(value, { date = false } = {}) {
    if (!value) return 'Время уточняется';
    const timestamp = timestampOf(value);
    if (!Number.isFinite(timestamp)) return 'Время уточняется';
    const options = date
      ? { timeZone: detailsPayload?.timeZone || 'Europe/Rome', weekday: 'short', day: 'numeric', month: 'short' }
      : { timeZone: detailsPayload?.timeZone || 'Europe/Rome', hour: '2-digit', minute: '2-digit' };
    return new Intl.DateTimeFormat('ru-RU', options).format(timestamp);
  }

  function airingStart(episode) {
    return episode.start ?? episode.startsAt ?? episode.startAt ?? episode.airAt ?? episode.scheduledAt ?? null;
  }

  function showFavoriteState() {
    const button = $('#show-favorite');
    if (!button || !detail) return;
    const active = favourites.has(showId);
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-label', `${active ? 'Убрать из избранного' : 'Добавить в избранное'}: ${detail.label}`);
    button.innerHTML = `${active ? '★' : '☆'} <span>${active ? 'В избранном' : 'В избранное'}</span>`;
  }

  function applyEditorial() {
    if (!detail) return;
    const editorial = editorialShow(showId);
    document.title = `${detail.label} — NEON TV`;
    $('meta[name="description"]')?.setAttribute('content', detail.description);
    $('#show-breadcrumb-title').textContent = detail.label;
    $('#show-title').textContent = detail.label;
    $('#show-type').textContent = detail.typeLabel.toLocaleUpperCase('ru-RU');
    $('#show-mood').textContent = detail.mood.toLocaleUpperCase('ru-RU');
    $('#show-mark').textContent = detail.mark;
    $('#show-aliases').textContent = detail.aliases.filter(alias => alias !== detail.label).slice(0, 2).join(' · ');
    $('#show-tagline').textContent = detail.teaser;
    $('#show-description').textContent = editorial?.description ?? detail.description;
    const why = editorial?.why;
    const whyEl = $('#show-why');
    whyEl.textContent = why || '';
    whyEl.hidden = !why;
    const facts = $('#show-editorial-facts');
    facts.textContent = editorial ? [editorial.age, showFacts(showId)].filter(Boolean).join(' · ') : '';
    facts.hidden = !editorial;
    $('#show-issue').textContent = `${String(listShowDetails().findIndex(item => item.id === showId) + 1).padStart(2, '0')} / ${listShowDetails().length}`;
    const hero = $('.show-hero');
    hero.style.setProperty('--show-ink', detail.colors.ink);
    hero.style.setProperty('--show-accent', detail.colors.accent);
    hero.style.setProperty('--show-glow', detail.colors.glow);
    const image = $('#show-cover');
    const cover = artwork(showId);
    if (image.getAttribute('src') !== cover) image.src = cover;
    image.alt = `Кадр из шоу «${detail.label}»`;
    $('#show-program-link').href = `/programme?show=${encodeURIComponent(showId)}`;
    $('#show-all-program').href = `/programme?show=${encodeURIComponent(showId)}`;
    showFavoriteState();
  }

  function setPageError(message = '') {
    pageError.hidden = !message;
    if (message) $('#show-page-error-text').textContent = message;
  }

  function renderFacts() {
    if (!detailsPayload?.show) return;
    const show = detailsPayload.show;
    const ready = Number(show.readyCount);
    $('#show-ready-count').textContent = Number.isFinite(ready) ? String(ready) : '—';
    $('#show-ready-note').textContent = ready > 0 ? 'видео учитываются в сетке' : 'пока нет видео в медиатеке';
    const seasons = Array.isArray(show.seasons) ? show.seasons : [];
    $('#show-season-count').textContent = String(seasons.length);
    const seasonKey = JSON.stringify(seasons);
    if (seasonSelect.dataset.key !== seasonKey) {
      seasonSelect.dataset.key = seasonKey;
      seasonSelect.replaceChildren(new Option('Все сезоны', ''));
      for (const item of seasons) {
        const number = typeof item === 'object' ? item.season ?? item.number : item;
        if (number === undefined || number === null) continue;
        const count = typeof item === 'object' && Number.isFinite(Number(item.count)) ? ` · ${item.count}` : '';
        seasonSelect.add(new Option(`Сезон ${number}${count}`, String(number)));
      }
    }
    let seasonWasInvalid = false;
    if (season && !seasons.some(item => String(typeof item === 'object' ? item.season ?? item.number : item) === season)) {
      season = '';
      offset = 0;
      updateQuery();
      seasonWasInvalid = true;
    }
    seasonSelect.value = season;
    renderAirings();
    if (seasonWasInvalid) void refreshEpisodes();
  }

  function renderAirings() {
    const current = isOnAir(detailsPayload?.current) ? detailsPayload.current : null;
    $('#show-live-cta').textContent = current ? 'Смотреть сейчас' : 'К эфиру';
    const scheduleHost = $('.show-schedule');
    const upcomingRows = detailsPayload?.upcoming ?? [];
    const key = JSON.stringify([current?.id, detailsPayload?.current?.id, Boolean(detailsPayload?.current && !current), upcomingRows.map(ep => [ep.id, ep.start, ep.title])]);
    if (scheduleHost.dataset.key === key) return;
    const doc = root.ownerDocument || document;
    const hadFocus = scheduleHost.contains(doc.activeElement);
    const focusHref = hadFocus ? doc.activeElement.getAttribute('href') : null;
    scheduleHost.dataset.key = key;
    const currentBox = $('#show-current');
    currentBox.replaceChildren();
    if (current) {
      const episode = doc.createElement('div');
      episode.className = 'show-current__copy';
      const heading = doc.createElement('strong');
      heading.textContent = detail.label;
      const title = doc.createElement('span');
      title.textContent = displayEpisodeLabel(current);
      episode.append(heading, title);
      const badge = doc.createElement('span');
      badge.className = 'show-current__badge';
      badge.textContent = 'СЕЙЧАС';
      const link = doc.createElement('a');
      link.className = 'show-current__link';
      link.href = '/#air';
      link.setAttribute('data-watch-live', '');
      link.textContent = 'Смотреть эфир →';
      currentBox.append(badge, episode, link);
      currentBox.hidden = false;
      $('#show-air-state').textContent = 'Сейчас в эфире';
      $('#show-air-detail').textContent = `Выпуск ${episodeNumber(current)}`;
    } else {
      currentBox.hidden = true;
      const inBumper = detailsPayload?.current && detailsPayload.phase === 'bumper';
      $('#show-air-state').textContent = inBumper ? 'Заставка' : 'Не в эфире сейчас';
      $('#show-air-detail').textContent = inBumper ? 'Скоро начнётся следующий выпуск' : 'Проверь ближайшие показы ниже';
    }

    const upcoming = Array.isArray(detailsPayload?.upcoming) ? detailsPayload.upcoming : [];
    const list = $('#show-upcoming');
    list.replaceChildren();
    upcoming.slice(0, 6).forEach(item => {
      const row = doc.createElement('article');
      row.className = 'show-airing';
      const time = doc.createElement('time');
      time.className = 'show-airing__time';
      const start = airingStart(item);
      const stamp = timestampOf(start);
      time.dateTime = Number.isFinite(stamp) ? new Date(stamp).toISOString() : '';
      time.innerHTML = `<span>${escapeText(formatTime(start))}</span><small>${escapeText(formatTime(start, { date: true }))}</small>`;
      const body = doc.createElement('div');
      body.className = 'show-airing__body';
      const heading = doc.createElement('strong');
      heading.textContent = detail.label;
      const title = doc.createElement('p');
      title.textContent = displayEpisodeLabel(item);
      const link = doc.createElement('a');
      link.href = guideAiringUrl(item, detailsPayload.timeZone);
      link.textContent = 'Показ в телегиде';
      link.setAttribute('aria-label', `Показ в телегиде: ${detail.label}, ${formatTime(start, { date: true })}, ${formatTime(start)}`);
      title.append(' · ', link);
      body.append(heading, title);
      row.append(time, body);
      list.append(row);
    });
    $('#show-no-airings').hidden = Boolean(current || upcoming.length);
    if (hadFocus) {
      const links = [...scheduleHost.querySelectorAll('a')];
      (links.find(link => link.getAttribute('href') === focusHref) || links[0])?.focus({ preventScroll: true });
    }
  }

  function renderEpisodes() {
    if (!episodePayload) return;
    const episodes = Array.isArray(episodePayload.episodes) ? episodePayload.episodes : [];
    const doc = root.ownerDocument || document;
    const total = Number(episodePayload.total) || 0;
    const currentPage = Math.floor(Number(episodePayload.offset ?? offset) / PAGE_SIZE) + 1;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const signature = JSON.stringify([episodes, total, episodePayload.offset ?? offset, episodePayload.limit ?? PAGE_SIZE]);
    if (signature !== episodeListSignature) {
      episodeList.replaceChildren();
      for (const item of episodes) {
        const row = doc.createElement('li');
        row.className = 'show-episode-row';
        const number = doc.createElement('span');
        number.className = 'show-episode-number';
        number.textContent = displayEpisodeLabel({ season: item.season, episode: item.episode ?? item.number });
        const copy = doc.createElement('span');
        copy.className = 'show-episode-copy';
        const title = doc.createElement('strong');
        title.textContent = cleanTitle(item);
        const meta = doc.createElement('span');
        meta.textContent = item.season ? `Сезон ${item.season} · выпуск ${episodeNumber(item)}` : `Выпуск ${episodeNumber(item)}`;
        copy.append(title, meta);
        const duration = doc.createElement('span');
        duration.className = 'show-episode-duration';
        const seconds = Number(item.duration);
        duration.textContent = Number.isFinite(seconds) && seconds > 0 ? `${Math.round(seconds / 60)} мин` : '';
        row.append(number, copy, duration);
        episodeList.append(row);
      }
      episodeListSignature = signature;
    }
    $('#show-episode-total').textContent = `${total} ${pluralVideos(total)}`;
    $('#episode-page-label').textContent = `Страница ${currentPage} из ${pages}`;
    $('#episode-prev').disabled = Number(episodePayload.offset ?? offset) <= 0;
    $('#episode-next').disabled = Number(episodePayload.offset ?? offset) + Number(episodePayload.limit ?? PAGE_SIZE) >= total;
    $('#show-pagination').hidden = total <= Number(episodePayload.limit ?? PAGE_SIZE);
    episodeEmpty.hidden = total !== 0;
    episodeError.hidden = true;
    episodeLoading.hidden = true;
    episodeList.hidden = false;
    episodeList.setAttribute('aria-busy', 'false');
  }

  function pluralVideos() { return 'видео'; }

  async function refreshDetails() {
    if (!detail) return;
    const generation = ++detailsGeneration;
    try {
      const response = await scope.fetchLatest('show-details', `/api/shows/${encodeURIComponent(showId)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('show details');
      const data = await response.json();
      if (scope.disposed || generation !== detailsGeneration) return;
      if (!data.show || data.show.id !== showId) throw new Error('invalid show');
      detailsPayload = data;
      renderFacts();
      setPageError('');
    } catch {
      if (scope.disposed || generation !== detailsGeneration) return;
      setPageError('Не удалось получить актуальные сведения и программу. Справочная информация остаётся доступна.');
    }
  }

  async function refreshEpisodes({ retry = false } = {}) {
    if (!detail) return;
    const generation = ++episodeGeneration;
    if (retry) episodeError.hidden = true;
    const sameView = Boolean(episodePayload && episodePayloadKey === episodeRequestKey());
    episodeLoading.hidden = sameView;
    episodeList.hidden = !sameView;
    if (!sameView) $('#show-pagination').hidden = true;
    episodeEmpty.hidden = true;
    episodeError.hidden = true;
    episodeList.setAttribute('aria-busy', 'true');
    const request = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    if (season) request.set('season', season);
    if (query) request.set('q', query);
    try {
      const response = await scope.fetchLatest('show-episodes', `/api/shows/${encodeURIComponent(showId)}/episodes?${request}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('episodes');
      const data = await response.json();
      if (scope.disposed || generation !== episodeGeneration) return;
      if (!Array.isArray(data.episodes) || !Number.isInteger(Number(data.total)) || Number(data.total) < 0) throw new Error('invalid episodes');
      const total = Number(data.total);
      const maxOffset = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) * PAGE_SIZE;
      if (offset > maxOffset) {
        offset = maxOffset;
        updateQuery();
        void refreshEpisodes();
        return;
      }
      episodePayload = data;
      episodePayloadKey = episodeRequestKey();
      renderEpisodes();
    } catch {
      if (scope.disposed || generation !== episodeGeneration) return;
      episodeLoading.hidden = true;
      episodeError.hidden = false;
      episodeList.hidden = true;
      $('#show-pagination').hidden = true;
      $('#show-episodes-error-text').textContent = 'Список серий сейчас недоступен. Попробуй ещё раз.';
      episodeList.setAttribute('aria-busy', 'false');
    }
  }

  function initUnknownShow() {
    document.title = 'Шоу не найдено — NEON TV';
    $('#show-title').textContent = 'Шоу не найдено';
    $('#show-mark').textContent = '?';
    $('.show-hero__visual').classList.add('is-image-fallback');
    $('#show-description').textContent = 'Такой страницы нет в коллекции NEON TV. Вернись к каталогу и выбери другое шоу.';
    $('#show-breadcrumb-title').textContent = 'Не найдено';
    $('#show-page-error-text').textContent = 'Проверь адрес страницы или открой коллекцию шоу.';
    pageError.hidden = false;
    $('.show-facts').hidden = true;
    $('.show-schedule').hidden = true;
    $('.show-episodes').hidden = true;
    $('#show-page-retry').hidden = true;
    $('#show-favorite').hidden = true;
    $('#show-program-link').hidden = true;
    $('#show-all-program').hidden = true;
    $('#show-episode-total').textContent = 'Список недоступен';
    episodeLoading.hidden = true;
    episodeList.setAttribute('aria-busy', 'false');
  }

  scope.listen($('#show-cover'), 'error', () => $('.show-hero__visual').classList.add('is-image-fallback'));
  scope.listen($('#show-cover'), 'load', () => $('.show-hero__visual').classList.remove('is-image-fallback'));
  scope.listen($('#show-favorite'), 'click', () => {
    if (!detail) return;
    toggleFavourite(showId);
  });
  scope.listen(window, 'storage', event => {
    if (event.key === FAVOURITE_KEY || event.key === null) { favourites = readFavourites(); showFavoriteState(); }
  });
  scope.listen(window, 'neon:favourites-changed', () => { favourites = readFavourites(); showFavoriteState(); });
  scope.listen($('#show-page-retry'), 'click', () => { void refreshDetails(); void refreshEpisodes({ retry: true }); });
  scope.listen($('#show-episodes-retry'), 'click', () => void refreshEpisodes({ retry: true }));
  scope.listen(seasonSelect, 'change', () => {
    applyEpisodeSearch();
    season = seasonSelect.value;
    offset = 0;
    updateQuery();
    void refreshEpisodes();
  });
  scope.listen(episodeSearch, 'input', () => {
    scope.clearTimeout(searchTimer);
    searchTimer = scope.timeout(() => {
      applyEpisodeSearch();
      void refreshEpisodes();
    }, 220);
  });
  scope.listen($('#episode-prev'), 'click', () => {
    applyEpisodeSearch();
    offset = Math.max(0, offset - PAGE_SIZE);
    updateQuery();
    void refreshEpisodes();
  });
  scope.listen($('#episode-next'), 'click', () => {
    applyEpisodeSearch();
    offset += PAGE_SIZE;
    updateQuery();
    void refreshEpisodes();
  });

  if (detail) {
    applyEditorial();
    void loadEditorial().then(() => { if (!scope.disposed) applyEditorial(); });
    void refreshDetails();
    void refreshEpisodes();
    const visibilityTarget = root.nodeType === 9 ? root : root.ownerDocument;
    scope.interval(() => {
      if (visibilityTarget.hidden) return;
      void refreshDetails();
      if (visibilityTarget.activeElement !== episodeSearch) void refreshEpisodes();
    }, 30_000);
    scope.listen(visibilityTarget, 'visibilitychange', () => {
      if (!visibilityTarget.hidden) { void refreshDetails(); void refreshEpisodes(); }
    });
  } else initUnknownShow();

  return scope.dispose;
}
