import { artwork, editorialShow, loadEditorial, showFacts } from './editorial-catalogue.js';
import { SHOW_DETAILS, listShowDetails } from './show-data.js';
import { createViewScope } from './view-scope.js';
import { FAVOURITE_KEY, readFavourites, toggleFavourite } from './favourites.js';

const FILTERS = new Set(['all', 'favorites', 'anime', 'cartoons', 'series']);

export function mountView(root = document) {
  const scope = createViewScope(root);
  const $ = selector => root.querySelector(selector);
  const grid = $('#collection-grid');
  if (!grid) return scope.dispose;

  const searchInput = $('#collection-search');
  const clearSearch = $('#collection-search-clear');
  const resultCount = $('#collection-result-count');
  const statusSummary = $('#collection-status-summary');
  const liveLabel = $('#collection-live-label');
  const loading = $('#collection-loading');
  const errorPanel = $('#collection-error');
  const errorText = $('#collection-error-text');
  const emptyPanel = $('#collection-empty');
  const filters = [...root.querySelectorAll('[data-filter]')];
  const url = new URL(location.href);
  const requestedFilter = url.searchParams.get('filter');
  const normalizedFilter = String(requestedFilter || '').toLocaleLowerCase('ru-RU');
  let selectedFilter = ['favourites', 'favorite', 'favourite', 'избранное'].includes(normalizedFilter)
    ? 'favorites'
    : FILTERS.has(normalizedFilter) ? normalizedFilter : 'all';
  let catalogue = null;
  let liveShowId = null;
  let isLoading = true;
  let hasError = false;
  let renderedCardSignature = null;
  let favourites = readFavourites();

  function updateQuery() {
    const next = new URL(location.href);
    const query = searchInput.value.trim();
    if (query) next.searchParams.set('q', query);
    else next.searchParams.delete('q');
    if (selectedFilter === 'favorites') next.searchParams.set('filter', 'favourites');
    else if (selectedFilter !== 'all') next.searchParams.set('filter', selectedFilter);
    else next.searchParams.delete('filter');
    history.replaceState({ ...history.state }, '', `${next.pathname}${next.search}${next.hash}`);
  }

  searchInput.value = url.searchParams.get('q') || '';

  function escapeText(value = '') {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function normalize(value = '') {
    return String(value).toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim();
  }

  function detailsSearchText(show) {
    return normalize([show.title, show.label, show.id, ...(show.aliases || []), show.mood, show.typeLabel].join(' '));
  }

  function updateStatusMessage() {
    const shows = listShowDetails();
    const readyCount = catalogue?.shows?.filter(show => Number(show.readyCount) > 0).length;
    const scheduledCount = catalogue?.shows?.filter(show => show.enabled).length;
    if (hasError && !catalogue) {
      liveLabel.textContent = 'Статус эфира недоступен';
      statusSummary.textContent = 'Показываем справочник шоу; готовность появится после подключения.';
    } else if (catalogue) {
      liveLabel.textContent = liveShowId ? `Сейчас в эфире: ${SHOW_DETAILS[liveShowId]?.label || 'шоу NEON TV'}` : 'Сетка обновлена';
      const liveDot = $('.collection-live-dot');
      if (liveDot) liveDot.dataset.live = String(Boolean(liveShowId));
      statusSummary.textContent = `${readyCount ?? 0} готово к эфиру · ${scheduledCount ?? 0} в программе`;
    } else {
      liveLabel.textContent = 'Сверяем сетку эфира…';
      statusSummary.textContent = `${shows.length} шоу в каталоге`;
    }
  }

  function showState(show) {
    if (!catalogue) return { state: 'loading', label: 'Статус обновляется' };
    const data = catalogue.shows?.find(item => item.id === show.id);
    if (liveShowId === show.id) return { state: 'live', label: '● Сейчас в эфире' };
    if (Number(data?.readyCount) > 0) return { state: 'ready', label: `${Number(data.readyCount)} готово к эфиру` };
    if (data?.enabled) return { state: 'soon', label: 'В программе · готовится' };
    if (Number(data?.discoveredCount) > 0) return { state: 'soon', label: 'Ожидает проверки' };
    return { state: 'soon', label: 'Скоро на NEON TV' };
  }

  function cardMarkup(show, index) {
    const state = showState(show);
    const editorial = editorialShow(show.id);
    const favorite = favourites.has(show.id);
    const aliases = (show.aliases || []).filter(alias => alias !== show.title).slice(0, 2).join(' · ');
    const imageAlt = `${show.label} — кадр из шоу`;
    return `<article class="collection-card" data-show-id="${escapeText(show.id)}" data-state="${state.state}" style="--show-ink:${escapeText(show.colors.ink)};--show-accent:${escapeText(show.colors.accent)};--show-glow:${escapeText(show.colors.glow)}">
      <a class="collection-card__media" href="/shows/${encodeURIComponent(show.id)}" aria-label="Открыть страницу «${escapeText(show.label)}»">
        <span class="collection-card__fallback" aria-hidden="true">${escapeText(show.mark)}</span>
        <img src="${escapeText(artwork(show.id))}" alt="${escapeText(imageAlt)}" width="640" height="450" loading="lazy" decoding="async">
        <span class="collection-card__number">${String(index + 1).padStart(2, '0')} / ${listShowDetails().length}</span>
        <span class="collection-card__air" data-card-status>${escapeText(state.label)}</span>
      </a>
      <button class="collection-card__favorite" type="button" data-favorite="${escapeText(show.id)}" aria-pressed="${favorite}" aria-label="${favorite ? 'Убрать из избранного' : 'Добавить в избранное'}: ${escapeText(show.label)}" title="${favorite ? 'Убрать из избранного' : 'Добавить в избранное'}">${favorite ? '★' : '☆'}</button>
      <div class="collection-card__body">
        <p class="collection-card__type">${escapeText(show.typeLabel)} · ${escapeText(show.mood)} ${editorial?.age ? `<b class="editorial-age">${escapeText(editorial.age)}</b>` : ''}</p>
        <h2 class="collection-card__title">${escapeText(show.label)}</h2>
        ${aliases ? `<p class="collection-card__aliases">${escapeText(aliases)}</p>` : ''}
        <p class="collection-card__description">${escapeText(editorial?.description ?? show.teaser)}</p>
        <p class="collection-card__aliases">${escapeText(showFacts(show.id))}</p>
        <div class="collection-card__footer"><span>${escapeText(show.collectionLabel)}</span><a class="collection-card__open" href="/shows/${encodeURIComponent(show.id)}">Смотреть детали →</a></div>
      </div>
    </article>`;
  }

  function matchesFilter(show) {
    if (selectedFilter === 'favorites') return favourites.has(show.id);
    if (selectedFilter === 'anime') return show.type === 'anime';
    if (selectedFilter === 'cartoons') return show.type === 'cartoon';
    if (selectedFilter === 'series') return show.type === 'series';
    return true;
  }

  function captureGridFocus() {
    const active = (root.ownerDocument || document).activeElement;
    if (!(active instanceof HTMLElement) || !grid.contains(active)) return null;
    const card = active.closest('.collection-card');
    if (!card) return null;
    const index = [...grid.querySelectorAll('.collection-card')].indexOf(card);
    const favorite = active.closest('[data-favorite]');
    if (favorite) return { type: 'favorite', id: favorite.dataset.favorite, index };
    const link = active.closest('a[href]');
    if (link) return { type: 'link', id: card.dataset.showId, href: link.getAttribute('href'), index };
    return { type: 'card', id: card.dataset.showId, index };
  }

  function restoreGridFocus(saved) {
    if (!saved) return;
    let target = null;
    const cards = [...grid.querySelectorAll('.collection-card')];
    const cardFor = id => cards.find(card => card.dataset.showId === id);
    if (saved.type === 'favorite') target = cardFor(saved.id)?.querySelector('[data-favorite]') || null;
    if (!target && saved.type === 'link') {
      const card = cardFor(saved.id);
      target = card && [...card.querySelectorAll('a[href]')].find(link => link.getAttribute('href') === saved.href);
    }
    if (!target && cards.length) {
      const nextCard = cards[Math.min(Math.max(saved.index, 0), cards.length - 1)];
      target = saved.type === 'favorite' ? nextCard.querySelector('[data-favorite]') : nextCard.querySelector('.collection-card__open');
    }
    if (!target) target = filters.find(button => button.dataset.filter === 'favorites');
    target?.focus({ preventScroll: true });
  }

  function render() {
    const query = normalize(searchInput.value);
    const shows = listShowDetails();
    const visible = shows.filter(show => matchesFilter(show) && (!query || detailsSearchText(show).includes(query)));
    $('#collection-favourite-guide').hidden = selectedFilter !== 'favorites' || !favourites.size;
    filters.forEach(button => {
      const active = button.dataset.filter === selectedFilter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    const cardSignature = JSON.stringify(visible.map(show => {
      const state = showState(show);
      const apiShow = catalogue?.shows?.find(item => item.id === show.id);
      return [show.id, state.state, state.label, apiShow?.readyCount ?? null, Boolean(apiShow?.enabled), apiShow?.discoveredCount ?? null, favourites.has(show.id), Boolean(editorialShow(show.id))];
    }));
    if (cardSignature !== renderedCardSignature) {
      const savedFocus = captureGridFocus();
      grid.innerHTML = visible.map(show => cardMarkup(show, shows.findIndex(item => item.id === show.id))).join('');
      renderedCardSignature = cardSignature;
      if (savedFocus) restoreGridFocus(savedFocus);
    }
    grid.setAttribute('aria-busy', String(isLoading));
    resultCount.textContent = visible.length === shows.length ? `Все ${visible.length} шоу` : `${visible.length} из ${shows.length} шоу`;
    emptyPanel.hidden = visible.length !== 0 || isLoading;
    if (visible.length === 0 && !isLoading) {
      const title = emptyPanel.querySelector('h2');
      const copy = emptyPanel.querySelector('p');
      const reset = $('#collection-reset');
      if (selectedFilter === 'favorites' && !query) {
        title.textContent = 'В избранном пока пусто';
        copy.textContent = 'Нажми звёздочку рядом с шоу, чтобы сохранить его здесь.';
        reset.textContent = 'Посмотреть всю коллекцию';
      } else if (selectedFilter === 'favorites') {
        title.textContent = 'В избранном ничего не найдено';
        copy.textContent = 'Измени запрос или вернись к сохранённым шоу.';
        reset.textContent = 'Сбросить поиск';
      } else {
        title.textContent = query ? 'Пока ничего не найдено' : 'В этом разделе пока пусто';
        copy.textContent = query ? 'Попробуй другое название или выбери другой фильтр.' : 'Выбери другой жанр или вернись ко всем историям.';
        reset.textContent = query ? 'Сбросить поиск' : 'Показать все шоу';
      }
    }
    errorPanel.hidden = !hasError;
    loading.hidden = !isLoading || Boolean(catalogue);
    clearSearch.hidden = !searchInput.value;
    const counts = {
      all: shows.length,
      anime: shows.filter(show => show.type === 'anime').length,
      cartoons: shows.filter(show => show.type === 'cartoon').length,
      series: shows.filter(show => show.type === 'series').length,
      favorites: favourites.size,
    };
    for (const filter of Object.keys(counts)) {
      const counter = $(`[data-filter-count="${filter}"]`);
      if (counter) counter.textContent = String(counts[filter]);
    }
    updateStatusMessage();
  }

  async function refreshData() {
    const generation = scope.nextGeneration();
    isLoading = true;
    hasError = false;
    render();
    const [catalogueResult, scheduleResult] = await Promise.allSettled([
      scope.fetchLatest('catalogue', '/api/catalogue', { cache: 'no-store' }).then(response => { if (!response.ok) throw new Error('catalogue'); return response.json(); }),
      scope.fetchLatest('on-air', '/api/on-air', { cache: 'no-store' }).then(response => { if (!response.ok) throw new Error('on-air'); return response.json(); }),
    ]);
    if (!scope.isCurrent(generation)) return;
    isLoading = false;
    if (catalogueResult.status === 'fulfilled' && Array.isArray(catalogueResult.value.shows)) catalogue = catalogueResult.value;
    else {
      hasError = true;
      errorText.textContent = 'Не удалось загрузить свежие данные каталога. Справочник остаётся доступен, попробуй обновить ещё раз.';
    }
    if (scheduleResult.status === 'fulfilled') {
      const live = scheduleResult.value.current;
      const now = Number(scheduleResult.value.now);
      const end = Number(live?.end);
      liveShowId = live?.showId && Number.isFinite(now) && Number.isFinite(end) && now < end ? live.showId : null;
    } else {
      liveShowId = null;
      if (!hasError) {
        hasError = true;
        errorText.textContent = 'Каталог загружен, но текущий эфир не ответил. Статусы готовности будут показаны отдельно.';
      }
    }
    render();
  }

  scope.listen(searchInput, 'input', () => { updateQuery(); render(); });
  scope.listen(clearSearch, 'click', () => { searchInput.value = ''; updateQuery(); searchInput.focus(); render(); });
  filters.forEach(button => scope.listen(button, 'click', () => {
    selectedFilter = button.dataset.filter;
    updateQuery();
    filters.forEach(item => {
      const active = item === button;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-pressed', String(active));
    });
    render();
  }));
  scope.listen(grid, 'error', event => {
    if (event.target instanceof HTMLImageElement) event.target.closest('.collection-card__media')?.classList.add('is-image-fallback');
  }, true);
  scope.listen(grid, 'load', event => {
    if (event.target instanceof HTMLImageElement) event.target.closest('.collection-card__media')?.classList.add('is-image-loaded');
  }, true);
  scope.listen(grid, 'click', event => {
    const button = event.target.closest('[data-favorite]');
    if (!button) return;
    event.preventDefault();
    const id = button.dataset.favorite;
    toggleFavourite(id);
  });
  scope.listen($('#collection-retry'), 'click', () => void refreshData());
  scope.listen($('#collection-reset'), 'click', () => {
    const hadQuery = Boolean(searchInput.value.trim());
    searchInput.value = '';
    if (!hadQuery) selectedFilter = 'all';
    updateQuery();
    render();
    searchInput.focus();
  });
  scope.listen(window, 'storage', event => {
    if (event.key === FAVOURITE_KEY || event.key === null) { favourites = readFavourites(); render(); }
  });
  scope.listen(window, 'neon:favourites-changed', () => { favourites = readFavourites(); render(); });
  const visibilityTarget = root.nodeType === 9 ? root : root.ownerDocument;
  scope.listen(visibilityTarget, 'visibilitychange', () => { if (!visibilityTarget.hidden) void refreshData(); });
  scope.interval(() => { if (!visibilityTarget.hidden) void refreshData(); }, 30_000);

  filters.forEach(button => {
    const active = button.dataset.filter === selectedFilter;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  render();
  void refreshData();
  void loadEditorial().then(() => { if (!scope.disposed) render(); });
  return scope.dispose;
}
