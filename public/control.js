import { displayTitle, displayShowTitle, displayEpisodeLabel } from './titles.js';
import { createViewScope, reconcileKeyed, describeApiError, describeMetrics, formatDuration } from './view-scope.js';

export function mountView(root = document) {
  const scope = createViewScope(root);
  const $ = selector => root.querySelector(selector);
  const scanButton = $('#scan');
  if (!scanButton) return scope.dispose;

  let token = '';
  let library = null;
  let plan = null;
  let busy = false;
  let dirty = false;
  const rows = new Map();
  const filmRows = new Map();
  const choices = new Map();
  const doc = root.ownerDocument || document;

  const bytes = value => `${(Number(value || 0) / 1024 ** 3).toFixed(2)} ГБ`;
  const time = value => new Date(value).toLocaleTimeString('ru-RU', { timeZone: plan?.timeZone || 'Europe/Rome', hour: '2-digit', minute: '2-digit' });

  function message(text, kind = 'info') {
    $('#message').textContent = text;
    $('#message').dataset.kind = kind;
  }

  async function api(url, { method = 'GET', body } = {}) {
    const init = {
      method,
      cache: 'no-store',
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Neon-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const response = method === 'GET'
      ? await scope.fetchLatest(url, url, init)
      : await scope.fetch(url, init);
    let data;
    try { data = await response.json(); } catch { throw new Error('Телестанция не ответила. Обнови страницу.'); }
    if (!response.ok) {
      const described = describeApiError(response.status, data);
      const error = new Error(described.text);
      error.kind = described.kind;
      throw error;
    }
    return data;
  }

  function showError(error) {
    const kind = error.kind || 'error';
    message(error.message, kind === 'storage' ? 'storage' : 'error');
    const box = $('#message');
    if (kind === 'reapproval') {
      const link = element('a', '', ' Открыть медиатеку');
      link.href = '#library-panel';
      box.append(link);
    }
  }

  function element(tag, className, text) {
    const item = doc.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  async function loadRemotePairing() {
    try {
      const info = await api('/api/remote/pairing');
      const panel = element('section', 'box remote-pairing');
      panel.setAttribute('aria-label', 'Пульт для телефона');
      const heading = element('h2', 'box-title', 'Пульт для телефона');
      const body = element('div', 'remote-pairing-body');
      body.append(element('p', '', 'Открой адрес NEON TV на телефоне по Wi-Fi или Tailscale и введи код.'));
      const pin = element('strong', 'remote-pin', info.pin);
      pin.setAttribute('aria-label', 'PIN для подключения');
      body.append(pin);
      const addresses = element('div', 'remote-addresses');
      for (const address of info.addresses || []) {
        const link = element('a', '', `http://${address}:${location.port || 8787}/remote`);
        link.href = `http://${address}:${location.port || 8787}/remote`;
        addresses.append(link);
      }
      body.append(addresses);
      body.append(element('small', '', info.enabled ? 'PIN действует, пока запущен этот сервер.' : 'Включи LAN-доступ в config.json, чтобы подключить телефон.'));
      panel.append(heading, body);
      $('.control-columns')?.before(panel);
    } catch { /* Pairing PIN is intentionally available only from localhost. */ }
  }

  function ensureRows(shows) {
    for (const [index, show] of shows.entries()) {
      if (rows.has(show.id)) continue;
      const row = element('div', 'library-row');
      row.dataset.showId = show.id;
      const number = element('span', 'show-number', String(index + 1).padStart(2, '0'));
      const content = element('div');
      const title = element('h3', '', show.title);
      const status = element('span', 'show-status');
      const counts = element('span', 'show-counts');
      const button = element('button', '', 'Разрешить готовое шоу');
      button.type = 'button';
      button.dataset.action = 'approve';
      button.dataset.showId = show.id;
      content.append(title, status, counts, button);
      row.append(number, content);
      $('#library-list').append(row);
      rows.set(show.id, { row, status, counts, button });

      const label = element('label', 'show-choice');
      const input = doc.createElement('input');
      const name = element('span', '', show.title);
      const count = element('small');
      input.type = 'checkbox';
      input.value = show.id;
      input.name = 'show';
      scope.listen(input, 'change', () => { dirty = true; });
      label.append(input, name, count);
      $('#show-choices').append(label);
      choices.set(show.id, { input, count });
    }
  }

  function renderLibrary(data) {
    library = data;
    ensureRows(data.shows);
    ensureFilmRows(data.films || []);
    for (const show of data.shows) {
      const row = rows.get(show.id);
      const choice = choices.get(show.id);
      row.status.textContent = show.readyCount > 0 ? 'Готово' : show.discoveredCount > 0 ? 'Проверяем' : 'Ещё в пути';
      row.status.dataset.state = show.readyCount > 0 ? 'ready' : 'pending';
      row.counts.textContent = `${show.readyCount} готово / ${show.discoveredCount} проверено${show.errorCount ? ` · ещё не готовы: ${show.errorCount}` : ''}${show.excludedCount ? ` · исключено: ${show.excludedCount}` : ''}`;
      row.button.hidden = show.readyCount === show.discoveredCount || !show.discoveredCount;
      row.button.disabled = busy || data.scan?.status === 'running' || show.canApprove === false;
      if (show.canApprove === false) row.button.title = 'Дождись повторной проверки неизменившихся файлов.';
      else row.button.removeAttribute('title');
      choice.input.disabled = busy || show.readyCount === 0;
      choice.count.textContent = show.readyCount ? `${show.readyCount} видео` : 'в пути';
    }
    const scan = data.scan || {};
    scanButton.disabled = busy || scan.status === 'running';
    const offline = scan.status === 'unavailable' || data.shows.some(show => show.status === 'unavailable');
    $('#disk-alert').hidden = !offline;
    $('#disk-retry').disabled = busy || scan.status === 'running';
    $('#scan-status').textContent = offline ? 'Диск медиатеки недоступен' : scan.status === 'running'
      ? `Проверка файлов… ${scan.processedCount ?? 0}${scan.totalCandidates ? ` / ${scan.totalCandidates}` : ''}`
      : scan.status === 'complete'
        ? `Проверено · ${scan.discoveredCount ?? data.totals.discoveredCount} серий${scan.errorCount ? ` · ещё не готовы: ${scan.errorCount}` : ''}`
        : scan.status === 'error' ? 'Проверка не завершена'
          : scan.status === 'cancelled' ? 'Проверка остановлена' : 'Ожидаем проверку';
    $('#ready-total').textContent = data.totals.readyCount;
    renderFilms(data.films || [], data.scan || {});
  }

  function ensureFilmRows(films) {
    const host = $('#film-library-list');
    if (!host) return;
    for (const [index, film] of films.entries()) {
      if (filmRows.has(film.id)) continue;
      const row = element('div', 'film-library-row');
      row.dataset.filmId = film.id;
      const number = element('span', 'show-number', String(index + 1).padStart(2, '0'));
      const content = element('div');
      const title = element('h4', '', film.title);
      const original = element('small', 'film-library-original');
      const status = element('span', 'show-status');
      const counts = element('span', 'show-counts');
      const issues = element('small', 'film-library-issues');
      const button = element('button', '', 'Разрешить фильм для киноа');
      button.type = 'button';
      button.dataset.action = 'approve-film';
      button.dataset.filmId = film.id;
      content.append(title, original, status, counts, issues, button);
      row.append(number, content);
      host.append(row);
      filmRows.set(film.id, { row, title, original, status, counts, issues, button });
    }
  }

  function renderFilms(films, scan) {
    const host = $('#film-library-list');
    if (!host) return;
    const offline = scan.status === 'unavailable';
    if (!films.length) {
      host.replaceChildren(element('p', 'film-library-empty', offline ? 'Папка с фильмами пока недоступна.' : 'Фильмы появятся здесь после проверки медиатеки.'));
      return;
    }
    host.querySelector('.film-library-empty')?.remove();
    for (const film of films) {
      const entry = filmRows.get(film.id);
      if (!entry) continue;
      const counts = film.counts && typeof film.counts === 'object' ? film.counts : {};
      const ready = film.ready === true || film.status === 'ready' || Number(counts.ready ?? film.readyCount) > 0;
      const pending = film.status === 'pending' || film.status === 'discovered';
      const label = ready ? 'Готово к киноу' : pending ? 'Проверяется' : film.status === 'unavailable' ? 'Файл недоступен' : 'Файл не найден';
      entry.row.dataset.state = ready ? 'ready' : film.status || 'pending';
      entry.title.textContent = film.title || film.id;
      entry.original.textContent = [film.originalTitle, film.year].filter(Boolean).join(' · ');
      entry.status.textContent = label;
      entry.status.dataset.state = ready ? 'ready' : 'pending';
      const discoveredCount = Number(counts.discoveredCount ?? counts.discovered ?? film.discoveredCount ?? 0);
      const readyCount = Number(counts.readyCount ?? counts.ready ?? film.readyCount ?? 0);
      const errorCount = Number(counts.errorCount ?? film.errorCount ?? 0);
      entry.counts.textContent = `${readyCount} готово / ${discoveredCount} проверено${errorCount ? ` · ещё не готовы: ${errorCount}` : ''}`;
      entry.issues.textContent = Array.isArray(film.issues) ? film.issues.join(' · ') : typeof film.issues === 'string' ? film.issues : '';
      entry.issues.hidden = !entry.issues.textContent;
      const canApprove = film.canApprove === true || (film.canApprove !== false && Number(counts.discovered ?? film.discoveredCount) > Number(counts.ready ?? film.readyCount));
      entry.button.hidden = !canApprove || offline;
      entry.button.disabled = busy || scan.status === 'running';
    }
  }

  function renderMode() {
    const daily = $('#plan-mode').value === 'dayparts';
    $('#block-settings').hidden = daily;
    $('#mode-note').textContent = daily
      ? 'Утром — мультсериалы. С 18 до 21 — Букины, с 21 до полуночи — сюжетные истории. Отдельная сетка для выходных.'
      : 'Шоу чередуются блоками выбранной длины, независимо от времени суток.';
  }

  function renderPlan(data) {
    plan = data;
    const selected = data.pending?.enabledShows ?? data.enabledShows;
    if (!dirty) {
      for (const [id, choice] of choices) choice.input.checked = selected.includes(id);
      $('#block-size').value = String(data.pending?.episodesPerShow ?? data.episodesPerShow);
      $('#plan-mode').value = data.pending?.mode ?? data.mode ?? 'rotation';
    }
    renderMode();
    $('#pending-plan').textContent = data.pending
      ? `Новая программа начнётся после текущей серии, примерно в ${time(data.pending.effectiveAt)}.`
      : 'Текущая серия доиграет. Изменения начнут действовать со следующей передачи.';
    $('#save-plan').disabled = busy;
  }

  function renderJobs(data) {
    $('#queue-total').textContent = data.queued;
    $('#queue-note').textContent = data.running ? `${data.running} готовится · ${data.queued} ждут` : 'задач в очереди';
    $('#cache-used').textContent = bytes(data.cache?.usedBytes);
    $('#cache-budget').textContent = `из ${bytes(data.cache?.maxBytes)}`;
    const priority = { encoding: 0, queued: 1, error: 2, ready: 3 };
    const jobs = (data.jobs || []).slice().sort((a, b) => priority[a.status] - priority[b.status]).slice(0, 12);
    const container = $('#jobs');
    const empty = $('#jobs-empty');
    if (empty) empty.hidden = jobs.length > 0;
    reconcileKeyed(container, jobRows, jobs, job => `${job.id}:${job.track}`, createJobRow, updateJobRow);
    const m = describeMetrics(data.metrics || data.media?.metrics);
    const box = $('#metrics');
    if (box) {
      box.hidden = !m;
      if (m) {
        $('#metric-hit').textContent = m.hitRate === null ? '—' : `${m.hitRate}%`;
        $('#metric-wait').textContent = m.queueWaitSec === null ? '—' : `${m.queueWaitSec.toFixed(1)} с`;
        $('#metric-encode').textContent = m.encodeSec === null ? '—' : `${m.encodeSec.toFixed(1)} с`;
      }
    }
  }

  const jobRows = new Map();
  function createJobRow() {
    const el = element('div', 'job-row');
    const name = element('div');
    const show = element('strong');
    const detail = element('small');
    const progress = doc.createElement('progress');
    progress.max = 100;
    const state = element('span', 'job-state');
    const label = element('span');
    const retry = element('button', '', 'Повторить');
    retry.type = 'button';
    retry.dataset.action = 'retry';
    retry.hidden = true;
    state.append(label, doc.createElement('br'), retry);
    name.append(show, detail);
    el.append(name, progress, state);
    return { el, show, detail, progress, label, retry };
  }
  function updateJobRow(entry, job) {
    entry.show.textContent = job.showTitle ? `${job.showTitle} · ${job.episode}` : job.id;
    entry.detail.textContent = `${job.title ? `${displayTitle(job)} · ` : ''}Дорожка ${job.track + 1}${job.attempts ? ` · попытка ${job.attempts}` : ''}`;
    entry.progress.value = job.progress || 0;
    entry.progress.setAttribute('aria-label', `Подготовка ${job.showTitle || job.id}`);
    const text = ({ ready: 'Готово', encoding: `Готовим · ${job.progress}%`, queued: 'В очереди', error: job.code === 'REAPPROVAL_REQUIRED' ? 'Требуется повторное одобрение' : job.message || 'Ошибка' })[job.status] || job.status;
    if (entry.label.textContent !== text) entry.label.textContent = text;
    entry.el.dataset.status = job.status;
    const canRetry = job.status === 'error' && job.attempts < 2 && job.code !== 'REAPPROVAL_REQUIRED';
    entry.retry.hidden = !canRetry;
    entry.retry.dataset.episodeId = job.id;
    entry.retry.dataset.track = job.track;
  }

  const TORRENT_STATE_LABEL = { downloading: 'Качаем', stalled: 'Застряла', paused: 'Пауза', complete: 'Готово' };
  function formatSpeed(bytes) {
    if (bytes <= 0) return '—';
    if (bytes < 1024) return `${bytes} Б/с`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ/с`;
    return `${(bytes / 1024 / 1024).toFixed(1)} МБ/с`;
  }
  const torrentRows = new Map();
  function createTorrentRow() {
    const el = element('div', 'torrent-row');
    const name = element('div');
    const title = element('strong');
    const meta = element('small');
    const progress = doc.createElement('progress');
    progress.max = 100;
    const state = element('span', 'torrent-state');
    name.append(title, meta);
    el.append(name, progress, state);
    return { el, title, meta, progress, state };
  }
  function updateTorrentRow(entry, torrent) {
    entry.title.textContent = torrent.name || 'Без названия';
    entry.meta.textContent = [torrent.folder, `скорость ${formatSpeed(torrent.speed)}`, `сиды ${torrent.seeds}`, torrent.eta > 0 ? `осталось ${formatDuration(torrent.eta)}` : ''].filter(Boolean).join(' · ');
    entry.progress.value = torrent.progress;
    entry.progress.setAttribute('aria-label', `Загрузка ${torrent.name || 'без названия'}`);
    const label = TORRENT_STATE_LABEL[torrent.state] || torrent.state;
    const text = torrent.state === 'complete' ? 'Готово · 100%' : `${label} · ${torrent.progress}%`;
    if (entry.state.textContent !== text) entry.state.textContent = text;
    entry.el.dataset.state = torrent.state;
  }
  function renderTorrents(data) {
    const host = $('#torrents-list');
    if (!host) return;
    if (!data || data.available !== true) {
      host.replaceChildren(element('p', 'torrents-empty', 'qBittorrent Web UI выключен — включи его в настройках, чтобы видеть загрузки'));
      torrentRows.clear();
      return;
    }
    const list = data.torrents || [];
    if (!list.length) {
      host.replaceChildren(element('p', 'torrents-empty', 'Сейчас в папки NEON TV ничего не качается.'));
      torrentRows.clear();
      return;
    }
    host.querySelector('.torrents-empty')?.remove();
    reconcileKeyed(host, torrentRows, list, torrent => `${torrent.name}|${torrent.folder}`, createTorrentRow, updateTorrentRow);
  }

  function renderHealth(data) {
    renderLibrary(data.library);
    renderJobs(data.media);
    $('#current-show').textContent = data.current ? displayShowTitle(data.current) : 'Нет готового эфира';
    $('#current-episode').textContent = data.current
      ? data.current.kind === 'film' ? 'Фильм' : displayEpisodeLabel(data.current)
      : data.error || 'Проверь медиатеку';
    $('#station-version').textContent = `NEON TV ${data.version} · работает ${Math.floor(data.uptimeSeconds / 60)} мин`;
    $('#last-update').textContent = `Обновлено ${new Date().toLocaleTimeString('ru-RU')}`;
  }

  const AIR_CHECK_TITLES = { schedule: 'Программа', live: 'Эфир HLS', cast: 'ТВ', disk: 'Диск' };
  const AIR_CHECK_STATE = { ok: 'OK', warn: 'Внимание', fail: 'Ошибка', skip: 'Пропущено' };
  function renderAirCheck(data) {
    const host = $('#air-check-list');
    if (!host) return;
    const last = data?.last;
    if (!last) {
      $('#air-check-last').textContent = data?.enabled === false ? 'Самопроверка выключена в config.json.' : 'Проверка ещё не выполнялась.';
      host.replaceChildren(element('p', 'air-check-empty', data?.enabled === false ? 'Включи «airMonitor» в config.json и перезапусти канал.' : 'Первая проверка пройдёт через пару минут после запуска.'));
      return;
    }
    $('#air-check-last').textContent = `Последняя проверка: ${new Date(last.time).toLocaleString('ru-RU')}`;
    host.replaceChildren(...(last.checks || []).map(check => {
      const row = element('div', 'air-check-row');
      row.dataset.status = check.status;
      row.append(
        element('span', 'air-check-name', AIR_CHECK_TITLES[check.key] || check.key),
        element('span', 'air-check-state', AIR_CHECK_STATE[check.status] || check.status),
        element('small', '', check.message || ''),
      );
      return row;
    }));
  }
  async function loadAirCheck() {
    try { renderAirCheck(await api('/api/air-check')); } catch { /* keep the last shown result */ }
  }

  const plural = (count, one, few, many) => {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  };
  function renderBackup(data) {
    const host = $('#backup-note');
    if (!host) return;
    if (!data || data.enabled === false) { host.textContent = 'Резервная копия: выключена'; return; }
    if (!data.last || !data.copies) { host.textContent = 'Резервная копия: ещё не создавалась'; return; }
    const when = new Date(data.last.time).toLocaleString('ru-RU', { timeZone: plan?.timeZone || 'Europe/Rome', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    host.textContent = `Резервная копия: ${when}, ${data.copies} ${plural(data.copies, 'копия', 'копии', 'копий')}`;
  }
  async function loadBackup() {
    try { renderBackup(await api('/api/backup')); } catch { /* keep the last shown status */ }
  }

  async function refresh() {
    const [health, currentPlan] = await Promise.all([api('/api/health'), api('/api/channel')]);
    if (scope.disposed) return;
    renderHealth(health);
    renderPlan(currentPlan);
  }

  async function action(callback) {
    if (busy || scope.disposed) return;
    busy = true;
    if (library) renderLibrary(library);
    if (plan) renderPlan(plan);
    try {
      await callback();
      if (scope.disposed) return;
      await refresh();
    } catch (error) {
      if (!scope.disposed) showError(error);
    } finally {
      if (!scope.disposed) {
        busy = false;
        if (library) renderLibrary(library);
        if (plan) renderPlan(plan);
      }
    }
  }

  scope.listen(scanButton, 'click', () => void action(async () => {
    await api('/api/library/scan', { method: 'POST', body: {} });
    message('Проверяем папку медиатеки. Результат появится автоматически.');
  }));
  scope.listen($('#library-list'), 'click', event => {
    const button = event.target.closest('button[data-action="approve"]');
    if (!button) return;
    void action(async () => {
      await api(`/api/library/${button.dataset.showId}/approve`, { method: 'POST', body: { acknowledgeComplete: true } });
      message('Готовое шоу разрешено. Теперь его можно выбрать в программе.', 'success');
    });
  });
  scope.listen($('#film-library-list'), 'click', event => {
    const button = event.target.closest('button[data-action="approve-film"]');
    if (!button) return;
    void action(async () => {
      await api(`/api/library/${button.dataset.filmId}/approve`, { method: 'POST', body: { acknowledgeComplete: true } });
      message('Фильм разрешён для показа в киное.', 'success');
    });
  });
  scope.listen($('#plan-form'), 'submit', event => {
    event.preventDefault();
    void action(async () => {
      const enabledShows = [...choices].filter(([id, choice]) => choice.input.checked && library.shows.some(show => show.id === id && show.readyCount > 0)).map(([id]) => id);
      if (!enabledShows.length) throw new Error('Выбери хотя бы одно готовое шоу.');
      await api('/api/channel', { method: 'PATCH', body: { enabledShows, episodesPerShow: Number($('#block-size').value), mode: $('#plan-mode').value } });
      dirty = false;
      message('Программа сохранена. Текущую серию не прерываем.', 'success');
    });
  });
  scope.listen($('#block-size'), 'change', () => { dirty = true; });
  scope.listen($('#plan-mode'), 'change', () => { dirty = true; renderMode(); });
  scope.listen($('#jobs'), 'click', event => {
    const button = event.target.closest('button[data-action="retry"]');
    if (!button) return;
    void action(async () => {
      await api(`/api/jobs/${button.dataset.episodeId}/${button.dataset.track}/retry`, { method: 'POST', body: {} });
      message('Повторная подготовка поставлена в очередь.');
    });
  });

  async function start() {
    try {
      token = (await api('/api/session')).csrfToken;
      if (scope.disposed) return;
      void loadRemotePairing();
      await refresh();
      if (scope.disposed) return;
      const loadTorrents = () => api('/api/torrents').then(renderTorrents).catch(() => {});
      void loadTorrents();
      scope.interval(loadTorrents, 10_000);
      void loadAirCheck();
      scope.interval(loadAirCheck, 60_000);
      void loadBackup();
      scope.interval(loadBackup, 60_000);
      message('Телестанция на связи. Все изменения сохраняются на этом компьютере.', 'success');
      const stream = new EventSource('/api/events');
      scope.addCleanup(() => stream.close());
      let updates = 0;
      scope.listen(stream, 'state', event => {
        if (scope.disposed) return;
        try {
          renderHealth(JSON.parse(event.data));
          if (++updates % 5 === 0) void api('/api/channel').then(data => {
            if (!scope.disposed) renderPlan(data);
          }).catch(() => {});
        } catch { /* Ignore malformed status events and keep the last view. */ }
      });
      scope.listen(stream, 'error', () => {
        if (!scope.disposed) $('#last-update').textContent = 'Связь прервалась · переподключаемся…';
      });
    } catch (error) {
      if (!scope.disposed) showError(error);
    }
  }

  scope.listen($('#disk-retry'), 'click', () => scanButton.click());
  scope.listen($('#air-check-run'), 'click', () => void action(async () => {
    await api('/api/air-check/run', { method: 'POST', body: {} });
    await loadAirCheck();
    message('Проверка эфира выполнена.', 'success');
  }));
  void start();
  return scope.dispose;
}
