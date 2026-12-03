import { displayAiringTitle, displayEpisodeLabel, displayShowTitle, onAirArchiveClip } from './titles.js';
import { createViewScope } from './view-scope.js';
import { airingAnchor, channelDateKey } from './airing-link.js';
import { readFavourites, FAVOURITE_KEY } from './favourites.js';
import { getShowDetails } from './show-data.js';

export function programmeSignature(items) {
  return JSON.stringify(items.map(ep => [ep.id, ep.kind, ep.filmId, ep.start, ep.end, ep.showId, ep.showTitle, ep.title, ep.number, ep.season, ep.episode, ep.duration, ep.blockId, ep.blockTitle, ep.holiday, ep.special, ep.premiere]));
}

export function premiereBadge(ep) {
  if (ep?.premiere === true) return { className: 'programme-premiere', text: 'ПРЕМЬЕРА' };
  if (ep?.premiere === false) return { className: 'programme-repeat', text: 'ПОВТОР' };
  return null;
}

export function mountView(root = document) {
  const scope = createViewScope(root);
  const $ = selector => root.querySelector(selector);
  const all = selector => [...root.querySelectorAll(selector)];
  const programmeList = $('#programme-list');
  if (!programmeList) return scope.dispose;

  const byId = new Map();
  let programme = null;
  let entries = [];
  let dayparts = [];
  let timeZone = 'Europe/Rome';
  let selectedDay = 'weekday';
  const initialUrl = new URL(location.href);
  let pendingAirAnchor = /^#air-\d+$/.test(initialUrl.hash) ? initialUrl.hash.slice(1) : '';
  let selectedDate = initialUrl.searchParams.get('date') || '';
  let selectedShow = initialUrl.searchParams.get('show') || '';
  let favouritesOnly = initialUrl.searchParams.get('filter') === 'favourites';
  if (favouritesOnly) selectedShow = '';
  let favouriteShows = readFavourites();
  let density = initialUrl.searchParams.get('density') === 'compact' ? 'compact' : 'detailed';
  let serverClock = { epoch: Date.now(), performance: performance.now() };
  let listSignature = '';
  let dateSignature = '';
  let showSignature = '';
  let metadataLoaded = false;
  const dateFormats = new Map();

  const element = (tag, className, text) => {
    const item = root.createElement ? root.createElement(tag) : document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };

  function realNow() {
    return serverClock.epoch + (performance.now() - serverClock.performance);
  }

  function dateKey(time) {
    return channelDateKey(time, timeZone);
  }

  function dateLabel(time, options = { weekday: 'short', day: 'numeric', month: 'short' }) {
    const key = timeZone + JSON.stringify(options);
    if (!dateFormats.has(key)) dateFormats.set(key, new Intl.DateTimeFormat('ru-RU', { timeZone, ...options }));
    return dateFormats.get(key).format(time);
  }

  function clock(time) {
    return dateLabel(time, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  }

  function showTitle(showId, fallback = '') {
    return getShowDetails(showId)?.label || byId.get(showId) || fallback || showId || 'NEON TV';
  }

  function visibleEntries() {
    const today = dateKey(realNow());
    return entries.filter(ep => (!selectedShow || ep.showId === selectedShow)
      && (!favouritesOnly || favouriteShows.has(ep.showId))
      && (!selectedDate || (ep.firstDay <= selectedDate && ep.lastDay >= selectedDate)
        || (ep === entries[0] && selectedDate === today)));
  }

  function episodeLabel(ep) {
    if (ep.kind === 'film') return ['Фильм', Number.isFinite(ep.duration) ? `${Math.max(1, Math.round(ep.duration / 60))} мин` : ''].filter(Boolean).join(' · ');
    const season = ep.season ? `Сезон ${ep.season}` : 'Сезон не указан';
    const number = ep.episode ?? ep.number;
    const episode = number !== undefined && number !== null ? `серия ${number}` : 'эпизод';
    const minutes = Number.isFinite(ep.duration) ? `${Math.max(1, Math.round(ep.duration / 60))} мин` : '';
    return [season, episode, minutes].filter(Boolean).join(' · ');
  }

  function entryKey(ep) {
    return `${ep.id}@${ep.start}`;
  }

  function focusSnapshot(container) {
    const doc = root.ownerDocument || document;
    const active = doc.activeElement;
    return {
      key: container.contains(active) ? active?.dataset?.focusKey || '' : '',
      x: window.scrollX,
      y: window.scrollY,
    };
  }

  function restoreFocus(container, saved) {
    if (saved.key) {
      const target = [...container.querySelectorAll('[data-focus-key]')].find(item => item.dataset.focusKey === saved.key);
      target?.focus({ preventScroll: true });
    }
    if (window.scrollX !== saved.x || window.scrollY !== saved.y) window.scrollTo(saved.x, saved.y);
  }

  function makeRow(ep) {
    const key = entryKey(ep);
    const row = element('article', 'programme-row');
    row.dataset.entryKey = key;
    row.dataset.show = ep.showId || '';
    row.id = airingAnchor(ep);
    row.tabIndex = -1;

    const times = element('div', 'programme-time');
    const start = element('time', '', clock(ep.start));
    start.dateTime = new Date(ep.start).toISOString();
    times.append(start);
    if (selectedDate && ep.firstDay < selectedDate) times.append(element('small', '', dateLabel(ep.start, {day:'numeric',month:'short'})));
    times.append(element('small', '', `до ${clock(ep.end)}`));

    const body = element('div', 'programme-entry');
    const heading = element('div', 'programme-entry-heading');
    const title = element('h3');
    const link = element('a', 'programme-show-link', ep.kind === 'film' ? displayAiringTitle(ep) : showTitle(ep.showId, ep.showTitle));
    link.href = ep.kind === 'film' ? '/cinema' : `/shows/${encodeURIComponent(ep.showId || '')}`;
    link.dataset.focusKey = `show:${key}`;
    title.append(link);
    if (ep.kind === 'film') title.append(element('span', 'programme-kind', 'КИНО'));
    const premiere = premiereBadge(ep);
    if (premiere) title.append(element('span', premiere.className, premiere.text));
    if (ep.holiday) title.append(element('span', 'programme-festive', '❄ Праздничный выпуск'));
    if (ep.special) {
      const special = element('span', 'programme-festive', 'Спецэфир');
      special.title = ep.special;
      title.append(special);
    }
    const badge = element('span', 'programme-now', 'СЕЙЧАС');
    badge.hidden = true;
    heading.append(title, badge);

    const episode = element('p', 'programme-episode', ep.kind === 'film' ? episodeLabel(ep) : displayEpisodeLabel(ep));
    const meta = element('div', 'programme-meta', episodeLabel(ep));
    const block = element('div', 'programme-row-block', ep.blockTitle || 'Программа NEON TV');
    const progress = element('div', 'programme-livebar');
    progress.hidden = true;
    progress.setAttribute('aria-hidden', 'true');
    progress.append(element('span'));
    body.append(heading, episode, meta, block, progress);
    row.append(times, body);
    return row;
  }

  function renderProgramme() {
    const list = programmeList;
    const items = visibleEntries();
    $('#schedule-heading').textContent = favouritesOnly ? 'Ближайшие эфиры избранных шоу' : 'Ближайшие передачи';
    const signature = `${density}|${selectedDate}|${timeZone}|${programmeSignature(items)}|${dateKey(realNow())}`;
    const empty = $('#programme-empty');
    const noFavourites = favouritesOnly && favouriteShows.size === 0;
    empty.querySelector('strong').textContent = favouritesOnly
      ? (noFavourites ? 'В избранном пока нет шоу' : 'Ближайших эфиров избранных шоу не найдено')
      : 'На эту дату передач не найдено';
    empty.querySelector('span').textContent = favouritesOnly
      ? (noFavourites ? 'Добавь любимые шоу в коллекции, и их эфиры появятся здесь.' : 'Выбери другой день или отключи фильтр «Избранное».')
      : 'Выбери другой день или сбрось фильтр шоу.';
    $('#programme-empty-collection').hidden = !favouritesOnly;
    $('#clear-show-filter').hidden = favouritesOnly || !selectedShow;
    empty.hidden = items.length > 0;
    list.hidden = items.length === 0;
    list.setAttribute('aria-busy', 'false');
    list.dataset.density = density;
    if (signature === listSignature) return;
    listSignature = signature;
    if (items.length === 0) {
      list.replaceChildren();
      focusAirAnchor();
      return;
    }

    const saved = focusSnapshot(list);
    const fragment = (root.ownerDocument || document).createDocumentFragment();
    let lastDate = '';
    let lastBlock = '';
    items.forEach((ep, index) => {
      const day = selectedDate || ep.firstDay;
      const block = ep.blockTitle || 'На нашей волне';
      if (day !== lastDate) {
        const heading = element('h3', 'programme-day');
        heading.append(element('span', '', dateLabel(new Date(day + 'T12:00:00Z'), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).toUpperCase()));
        heading.append(element('small', '', day === dateKey(realNow()) ? 'СЕГОДНЯ' : 'ПРОГРАММА ДНЯ'));
        fragment.append(heading);
        lastDate = day;
        lastBlock = '';
      }
      if (block !== lastBlock) {
        fragment.append(element('div', 'programme-block', block));
        lastBlock = block;
      }
      fragment.append(makeRow(ep));
    });
    list.replaceChildren(fragment);
    restoreFocus(list, saved);
    focusAirAnchor();
    tick();
  }

  function focusAirAnchor() {
    if (!pendingAirAnchor || !programme) return;
    const target = [...programmeList.querySelectorAll('.programme-row')].find(row => row.id === pendingAirAnchor);
    pendingAirAnchor = '';
    if (!target) {
      $('#programme-missing-airing').hidden = false;
      return;
    }
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center', behavior: 'auto' });
  }

  function updateQuery(clearAnchor = false) {
    const url = new URL(location.href);
    if (selectedShow) url.searchParams.set('show', selectedShow);
    else url.searchParams.delete('show');
    if (selectedDate) url.searchParams.set('date', selectedDate);
    else url.searchParams.delete('date');
    if (density === 'compact') url.searchParams.set('density', 'compact');
    else url.searchParams.delete('density');
    if (favouritesOnly) url.searchParams.set('filter', 'favourites');
    else url.searchParams.delete('filter');
    if (clearAnchor) {
      url.hash = '';
      pendingAirAnchor = '';
      $('#programme-missing-airing').hidden = true;
    }
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }

  function updateDateButtonState() {
    for (const button of $('#programme-dates').querySelectorAll('[data-date]')) {
      button.setAttribute('aria-pressed', String(button.dataset.date === selectedDate));
    }
  }

  scope.listen($('#programme-dates'), 'click', event => {
    const button = event.target.closest('[data-date]');
    if (!button) return;
    selectedDate = button.dataset.date;
    updateQuery(true);
    updateDateButtonState();
    listSignature = '';
    renderProgramme();
  });

  function updateDateFilter() {
    const host = $('#programme-dates');
    const today = dateKey(realNow());
    const lastDay = dateKey((programme?.until ?? realNow() + 86_400_000) - 1);
    const keys = [];
    const day = new Date(today + 'T12:00:00Z');
    while (day.toISOString().slice(0, 10) <= lastDay) {
      keys.push(day.toISOString().slice(0, 10));
      day.setUTCDate(day.getUTCDate() + 1);
    }
    const signature = `${keys.join('|')}|${today}`;
    if (signature === dateSignature) return;
    dateSignature = signature;
    if (!keys.includes(selectedDate)) selectedDate = keys.includes(today) ? today : keys[0] || '';
    host.replaceChildren();
    keys.forEach((key, index) => {
      const midday = new Date(`${key}T12:00:00Z`);
      const shortDate = dateLabel(midday, { day: 'numeric', month: 'short', timeZone: 'UTC' });
      const label = key === today ? `Сегодня, ${shortDate}` : index === 1 ? `Завтра, ${shortDate}` : dateLabel(midday, { weekday:'short', day:'numeric', month:'short', timeZone:'UTC' });
      const button = element('button', 'date-button', label);
      button.type = 'button';
      button.dataset.date = key;
      button.setAttribute('aria-pressed', String(selectedDate === key));
      host.append(button);
    });
    updateQuery();
  }

  function updateShowOptions(shows) {
    const select = $('#show-filter');
    const normalized = [...shows].filter(show => show && typeof show.id === 'string')
      .sort((a, b) => String(a.title || a.id).localeCompare(String(b.title || b.id), 'ru'));
    const signature = normalized.map(show => `${show.id}:${show.title || ''}`).join('|');
    if (signature === showSignature) return;
    showSignature = signature;
    const previous = selectedShow;
    select.replaceChildren(new Option('Все шоу', ''));
    for (const show of normalized) select.add(new Option(show.title || show.id, show.id));
    selectedShow = normalized.some(show => show.id === previous) ? previous : '';
    select.value = selectedShow;
    updateQuery();
  }

  function renderProfile() {
    $('#weekdays').setAttribute('aria-pressed', String(selectedDay === 'weekday'));
    $('#weekends').setAttribute('aria-pressed', String(selectedDay === 'weekend'));
    const list = $('#daypart-list');
    list.replaceChildren();
    const selected = dayparts.filter(part => part.days === selectedDay).slice().sort((a, b) => a.startHour - b.startHour);
    const today = dateKey(realNow());
    const lastDay = dateKey((programme?.until ?? realNow()) - 1);
    const weekdays = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short' });
    const first = entries.find(ep => {
      const day = dateKey(ep.start);
      const isWeekend = ['Sat', 'Sun'].includes(weekdays.format(ep.start));
      return day > today && day < lastDay && (selectedDay === 'weekend') === isWeekend;
    });
    const dayEntries = first ? entries.filter(ep => dateKey(ep.start) === dateKey(first.start)) : [];
    $('#daypart-date').textContent = first ? dateLabel(new Date(first.start), { weekday: 'long', day: 'numeric', month: 'long' }) : '';
    for (const part of selected) {
      const row = element('div', 'daypart-row');
      const actual = dayEntries.filter(ep => ep.blockId === part.id);
      const range = actual.length
        ? `${clock(actual[0].start)} – ${clock(actual[actual.length - 1].end)}`
        : '—';
      const body = element('div');
      const shows = actual.length ? [...new Set(actual.map(ep => showTitle(ep.showId, ep.showTitle)))] : [...new Set(part.shows || [])].map(id => showTitle(id));
      body.append(element('strong', '', part.title), element('p', '', shows.join(' · ')));
      row.append(element('time', 'programme-block-time', range), body);
      list.append(row);
    }
    if (!selected.length) list.append(element('p', 'programme-empty-note', 'Сетка эфира загружается вместе с данными канала.'));
  }

  function updateCurrentChip(currentIndex, now) {
    const current = entries[currentIndex];
    const next = entries[currentIndex + 1];
    const inBumper = !current || now >= current.end;
    const clip = inBumper ? onAirArchiveClip(programme, now) : null;
    $('#now-label').textContent = clip ? (clip.kind === 'music-video' ? 'МУЗЫКАЛЬНАЯ ПАУЗА' : 'РЕТРО-ПЕРЕБИВКА')
      : inBumper ? 'ЗАСТАВКА' : 'СЕЙЧАС В ЭФИРЕ';
    $('#now-clock').textContent = clock(now);
    const currentTitle = current ? displayShowTitle(current) : '';
    const nextTitle = next ? displayShowTitle(next) : '';
    $('#now-show').textContent = clip?.title ?? (inBumper ? 'Скоро в эфире' : currentTitle);
    $('#now-episode').textContent = inBumper ? (next ? displayAiringTitle(next) : '')
      : current ? current.kind === 'film' ? episodeLabel(current) : displayEpisodeLabel(current) : '';
    const airing = clip ?? current;
    const percent = airing ? Math.round(100 * Math.max(0, Math.min(1, (now - airing.start) / (airing.end - airing.start)))) : 0;
    const progress = $('#live-progress');
    progress.setAttribute('aria-valuenow', String(percent));
    const mediaName = current?.kind === 'film' ? 'Фильм' : 'Серия';
    progress.setAttribute('aria-label', clip ? `${clip.title} · ${percent}%`
      : inBumper ? `${mediaName} завершился, идёт заставка` : `Ход ${mediaName.toLocaleLowerCase('ru-RU')}: ${percent}%`);
    progress.firstElementChild.style.width = `${percent}%`;
    if (inBumper) {
      $('#live-remaining').textContent = next ? `Следующая серия в ${clock(next.start)}` : 'Переход к следующей передаче';
    } else {
      const remaining = Math.max(0, Math.ceil((current.end - now) / 1000));
      $('#live-remaining').textContent = `До конца серии · ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
    }
    if (next) {
      $('#next-clock').textContent = clock(next.start);
      $('#next-show').textContent = nextTitle;
      $('#next-episode').textContent = next.kind === 'film' ? episodeLabel(next) : displayEpisodeLabel(next);
      $('#next-block').textContent = `${next.blockTitle || (next.kind === 'film' ? 'Кино' : 'Следующая серия')} · ${episodeLabel(next)}`;
    } else {
      $('#next-clock').textContent = '--:--';
      $('#next-show').textContent = 'Продолжение программы';
      $('#next-episode').textContent = 'Обнови программу, чтобы загрузить дальнейший эфир.';
      $('#next-block').textContent = '';
    }
  }

  function tick() {
    if (!entries.length || scope.disposed) return;
    const now = realNow();
    let currentIndex = -1;
    for (let index = 0; index < entries.length; index++) {
      if (entries[index].start > now) break;
      currentIndex = index;
    }
    updateCurrentChip(currentIndex, now);
    const currentKey = currentIndex < 0 ? null : entryKey(entries[currentIndex]);
    for (const row of programmeList.querySelectorAll('.programme-row')) {
      const isCurrent = row.dataset.entryKey === currentKey;
      row.classList.toggle('current', isCurrent);
      const badge = row.querySelector('.programme-now');
      const bar = row.querySelector('.programme-livebar');
      if (!isCurrent) {
        if (badge) badge.hidden = true;
        if (bar) bar.hidden = true;
        continue;
      }
      const inBumper = now >= entries[currentIndex].end;
      if (badge) {
        badge.hidden = false;
        badge.textContent = inBumper ? 'ЗАСТАВКА' : 'СЕЙЧАС';
      }
      if (bar) {
        bar.hidden = false;
        const duration = Math.max(1, entries[currentIndex].end - entries[currentIndex].start);
        bar.firstElementChild.style.width = `${Math.max(0, Math.min(100, (now - entries[currentIndex].start) / duration * 100))}%`;
      }
    }
  }

  function renderRange(data) {
    timeZone = data.timeZone || 'Europe/Rome';
    $('#programme-zone').textContent = timeZone;
    const from = Number.isFinite(data.now) ? data.now : realNow();
    const until = Number.isFinite(data.until) ? data.until : null;
    const dateTime = value => `${dateLabel(new Date(value), { day: 'numeric', month: 'short' })} ${clock(value)}`;
    $('#programme-range').textContent = until
      ? `${dateTime(from)} — ${dateTime(until)}`
      : `Программа от ${dateTime(from)}`;
  }

  async function loadMetadata(generation) {
    const [channelResult, catalogueResult] = await Promise.allSettled([
      scope.fetchLatest('channel', '/api/channel', { cache: 'no-store' }).then(response => response.ok ? response.json() : Promise.reject(new Error('channel'))),
      scope.fetchLatest('catalogue', '/api/catalogue', { cache: 'no-store' }).then(response => response.ok ? response.json() : Promise.reject(new Error('catalogue'))),
    ]);
    if (!scope.isCurrent(generation)) return;
    if (channelResult.status === 'fulfilled') {
      dayparts = channelResult.value.dayparts || [];
      const weekday = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short' }).format(realNow());
      selectedDay = weekday === 'Sat' || weekday === 'Sun' ? 'weekend' : 'weekday';
    }
    if (catalogueResult.status === 'fulfilled') {
      const shows = catalogueResult.value.shows || [];
      for (const show of shows) byId.set(show.id, show.title);
      updateShowOptions(shows);
    }
    if (!byId.size) {
      const inferred = [...new Map(entries.map(ep => [ep.showId, { id: ep.showId, title: ep.showTitle || ep.showId }])).values()];
      for (const show of inferred) byId.set(show.id, show.title);
      updateShowOptions(inferred);
    }
    renderProfile();
    metadataLoaded = true;
  }

  function updateStatus(text, state = 'ready', retry = false) {
    const box = $('#programme-status');
    if (!box) return;
    box.dataset.state = state;
    $('#programme-status-text').textContent = text;
    $('#programme-retry').hidden = !retry;
  }

  let programmeCache = { etag: null, data: null };
  async function refreshSchedule() {
    const generation = scope.nextGeneration();
    if (!programme) updateStatus('Загружаем актуальную программу…', 'loading');
    $('#programme-refresh')?.setAttribute('aria-busy', 'true');
    try {
      const headers = programmeCache.etag && programmeCache.data ? { 'If-None-Match': programmeCache.etag } : {};
      const response = await scope.fetchLatest('programme', '/api/programme?hours=168', { cache: 'no-store', headers });
      let data;
      if (response.status === 304 && programmeCache.data) data = programmeCache.data;
      else {
        if (!response.ok) throw new Error('Не удалось получить программу. Проверь соединение и повтори попытку.');
        data = await response.json();
        programmeCache = { etag: response.headers.get('ETag'), data };
      }
      if (!scope.isCurrent(generation)) return;
      if (!Array.isArray(data.upcoming)) throw new Error('Сервер прислал неполную программу. Попробуй обновить страницу.');
      programme = data;
      timeZone = data.timeZone || 'Europe/Rome';
      entries = [data.current, ...data.upcoming]
        .filter(ep => ep && Number.isFinite(ep.start) && Number.isFinite(ep.end))
        .map(ep => ({ ...ep, firstDay: dateKey(ep.start), lastDay: dateKey(Math.ceil(ep.end) - 1) }));
      // A 304 reuses the old body, whose `now` is stale: keep the running clock instead of rewinding it.
      if (response.status !== 304 || !serverClock) serverClock = { epoch: Number.isFinite(data.now) ? data.now : Date.now(), performance: performance.now() };
      if (pendingAirAnchor) {
        const anchored = entries.find(ep => airingAnchor(ep) === pendingAirAnchor);
        if (anchored) {
          selectedDate = anchored === entries[0] && anchored.start < realNow() ? dateKey(realNow()) : dateKey(anchored.start);
          selectedShow = anchored.showId || '';
          favouritesOnly = false;
          $('#show-filter').value = selectedShow;
          updateFavouriteButton();
        }
      }
      if (!metadataLoaded) await loadMetadata(generation);
      else renderProfile();
      if (!scope.isCurrent(generation)) return;
      renderRange(data);
      updateDateFilter();
      $('#show-filter').value = selectedShow;
      renderProgramme();
      updateStatus(data.pending ? `Эфир обновлён · новая сетка начнётся в ${clock(data.pending.effectiveAt)}` : `Эфир обновлён · ${timeZone} · ${clock(realNow())}`, 'ready');
    } catch (error) {
      if (!scope.isCurrent(generation)) return;
      const text = programme ? 'Не удалось обновить расписание. Показана последняя загруженная программа.' : error.message;
      updateStatus(text, 'error', true);
      if (!programme) {
        const list = $('#programme-list');
        list.replaceChildren();
        list.hidden = true;
        list.setAttribute('aria-busy', 'false');
        const empty = $('#programme-empty');
        empty.hidden = false;
        empty.querySelector('strong').textContent = 'Не удалось загрузить программу';
        empty.querySelector('span').textContent = 'Проверь соединение и нажми «Повторить».';
        $('#clear-show-filter').hidden = true;
      }
    } finally {
      if (scope.isCurrent(generation)) $('#programme-refresh')?.removeAttribute('aria-busy');
    }
  }

  function setShow(show) {
    selectedShow = show;
    if (show) favouritesOnly = false;
    updateFavouriteButton();
    updateQuery(true);
    listSignature = '';
    renderProgramme();
  }

  function updateFavouriteButton() {
    const button = $('#programme-favourites');
    if (!button) return;
    button.setAttribute('aria-pressed', String(favouritesOnly));
    button.textContent = favouritesOnly ? '★ Избранное' : '☆ Избранное';
  }

  function refreshFavourites() {
    favouriteShows = readFavourites();
    listSignature = '';
    renderProgramme();
  }

  scope.listen($('#programme-favourites'), 'click', () => {
    favouritesOnly = !favouritesOnly;
    if (favouritesOnly) {
      selectedShow = '';
      $('#show-filter').value = '';
    }
    updateFavouriteButton();
    updateQuery(true);
    listSignature = '';
    renderProgramme();
  });
  scope.listen(window, 'storage', event => {
    if (event.key === FAVOURITE_KEY || event.key === null) refreshFavourites();
  });
  scope.listen(window, 'neon:favourites-changed', refreshFavourites);

  scope.listen($('#programme-refresh'), 'click', () => void refreshSchedule());
  scope.listen($('#programme-retry'), 'click', () => void refreshSchedule());
  scope.listen($('#programme-today'), 'click', () => {
    favouritesOnly = false;
    selectedShow = '';
    $('#show-filter').value = '';
    updateFavouriteButton();
    selectedDate = dateKey(realNow());
    updateQuery(true);
    updateDateButtonState();
    listSignature = '';
    renderProgramme();
    const currentRow = programmeList.querySelector('.programme-row.current');
    currentRow?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  scope.listen($('#show-filter'), 'change', event => setShow(event.currentTarget.value));
  scope.listen($('#clear-show-filter'), 'click', () => {
    $('#show-filter').value = '';
    setShow('');
  });
  scope.listen($('#weekdays'), 'click', () => { selectedDay = 'weekday'; renderProfile(); });
  scope.listen($('#weekends'), 'click', () => { selectedDay = 'weekend'; renderProfile(); });
  const densityButtons = all('button[data-density]');
  for (const button of densityButtons) {
    scope.listen(button, 'click', () => {
      density = button.dataset.density;
      for (const option of densityButtons) option.setAttribute('aria-pressed', String(option === button));
      updateQuery();
      listSignature = '';
      renderProgramme();
    });
  }

  $('#show-filter').value = selectedShow;
  updateFavouriteButton();
  for (const option of densityButtons) option.setAttribute('aria-pressed', String(option.dataset.density === density));
  programmeList.dataset.density = density;

  const visibilityTarget = root.nodeType === 9 ? root : root.ownerDocument;
  scope.listen(visibilityTarget, 'visibilitychange', () => {
    if (!visibilityTarget.hidden) void refreshSchedule();
  });
  scope.interval(tick, 1000);
  scope.interval(() => { if (!visibilityTarget.hidden) void refreshSchedule(); }, 30_000);
  updateStatus('Загружаем актуальную программу…', 'loading');
  if (!programmeList.children.length) {
    programmeList.setAttribute('aria-busy', 'true');
    const fragment = (root.ownerDocument || document).createDocumentFragment();
    for (let index = 0; index < 4; index++) {
      const row = element('div', 'programme-skeleton');
      row.setAttribute('aria-hidden', 'true');
      row.append(element('span'), element('span'), element('span'));
      fragment.append(row);
    }
    programmeList.replaceChildren(fragment);
  }
  void refreshSchedule();
  return scope.dispose;
}
