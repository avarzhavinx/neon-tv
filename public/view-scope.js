/** Owns the listeners, requests and timers created by one mounted view. */
export function createViewScope(root = document) {
  const controller = new AbortController();
  const cleanups = new Set();
  const requests = new Map();
  const timers = root?.defaultView || globalThis.window || globalThis;
  let disposed = false;
  let generation = 0;

  function addCleanup(cleanup) {
    if (disposed) {
      cleanup();
      return () => {};
    }
    cleanups.add(cleanup);
    return () => {
      if (cleanups.delete(cleanup)) cleanup();
    };
  }

  function listen(target, type, listener, options) {
    if (disposed || !target?.addEventListener) return () => {};
    target.addEventListener(type, listener, options);
    return addCleanup(() => target.removeEventListener(type, listener, options));
  }

  function interval(callback, delay) {
    if (disposed) return 0;
    const id = timers.setInterval(() => {
      if (!disposed) callback();
    }, delay);
    addCleanup(() => timers.clearInterval(id));
    return id;
  }

  function timeout(callback, delay) {
    if (disposed) return 0;
    const id = timers.setTimeout(() => {
      cleanups.delete(cancel);
      if (!disposed) callback();
    }, delay);
    const cancel = () => timers.clearTimeout(id);
    addCleanup(cancel);
    return id;
  }

  function clearTimeoutId(id) {
    timers.clearTimeout(id);
  }

  function fetchScoped(input, init = {}) {
    if (disposed) return Promise.reject(new DOMException('View disposed', 'AbortError'));
    const signal = init.signal
      ? AbortSignal.any([controller.signal, init.signal])
      : controller.signal;
    return fetch(input, { ...init, signal });
  }

  function fetchLatest(key, input, init = {}) {
    if (disposed) return Promise.reject(new DOMException('View disposed', 'AbortError'));
    requests.get(key)?.abort();
    const request = new AbortController();
    requests.set(key, request);
    const signals = [controller.signal, request.signal];
    if (init.signal) signals.push(init.signal);
    return fetch(input, { ...init, signal: AbortSignal.any(signals) }).finally(() => {
      if (requests.get(key) === request) requests.delete(key);
    });
  }

  function nextGeneration() {
    generation += 1;
    return generation;
  }

  function isCurrent(value) {
    return !disposed && !controller.signal.aborted && value === generation;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    controller.abort();
    for (const request of requests.values()) request.abort();
    requests.clear();
    for (const cleanup of [...cleanups]) {
      cleanups.delete(cleanup);
      try { cleanup(); } catch { /* One cleanup must not prevent the rest. */ }
    }
  }

  return {
    root,
    signal: controller.signal,
    get disposed() { return disposed; },
    listen,
    interval,
    timeout,
    clearTimeout: clearTimeoutId,
    fetch: fetchScoped,
    fetchLatest,
    addCleanup,
    nextGeneration,
    isCurrent,
    dispose,
  };
}

// Shared, DOM-free helpers used by several pages (escaping, clocks, ETag-aware JSON fetch, keyed row updates).

export function escapeText(value = '') {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

export function timestampOf(value) {
  const number = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(number) ? number : null;
}

export function formatClock(value, timeZone = 'Europe/Rome') {
  const stamp = timestampOf(value);
  if (stamp === null) return '--:--';
  return new Date(stamp).toLocaleTimeString('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' });
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * GET JSON with optional ETag revalidation. `cache` is an object { etag, data } owned by the caller.
 * Handles both 200 (stores the new ETag) and 304 (returns the cached data).
 */
export async function fetchJsonCached(url, cache, init = {}, fetchImpl = fetch) {
  const headers = { ...(init.headers || {}) };
  if (cache?.etag && cache.data !== undefined) headers['If-None-Match'] = cache.etag;
  const response = await fetchImpl(url, { ...init, headers });
  if (response.status === 304 && cache?.data !== undefined) return cache.data;
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  const etag = response.headers?.get?.('ETag');
  if (cache) { cache.etag = etag || null; cache.data = data; }
  return data;
}

/**
 * Keyed list reconciliation: rows are created once per key and updated in place afterwards,
 * so focused buttons survive repeated SSE updates. `create(item)` -> { el, ...parts }, `update(entry, item)`.
 * `container` needs append()/ordering through insertBefore-like semantics (a DOM node or a test double).
 */
export function reconcileKeyed(container, entries, items, keyOf, create, update) {
  const seen = new Set();
  let previous = null;
  for (const item of items) {
    const key = keyOf(item);
    seen.add(key);
    let entry = entries.get(key);
    if (!entry) { entry = create(item); entries.set(key, entry); }
    update(entry, item);
    const expected = previous ? previous.el.nextSibling : container.firstChild;
    if (expected !== entry.el) container.insertBefore(entry.el, expected ?? null);
    previous = entry;
  }
  for (const [key, entry] of entries) {
    if (seen.has(key)) continue;
    entry.el.remove();
    entries.delete(key);
  }
}

/** Maps API error codes to user-facing Russian messages. */
export function describeApiError(status, data = {}) {
  if (status === 409 && data.code === 'REAPPROVAL_REQUIRED') return { kind: 'reapproval', text: 'Требуется повторное одобрение' };
  if (status === 500 && data.code === 'STORAGE_ERROR') return { kind: 'storage', text: 'Ошибка хранилища: изменение не сохранено на диск' };
  return { kind: 'error', text: data.error || 'Не удалось выполнить действие.' };
}

export function describeMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const hits = Number(metrics.cacheHits) || 0;
  const misses = Number(metrics.cacheMisses) || 0;
  const encodes = Number(metrics.encodes) || 0;
  const hitRate = hits + misses ? Math.round(hits / (hits + misses) * 100) : null;
  const wait = misses || encodes ? (Number(metrics.queueWaitMsTotal) || 0) / Math.max(1, encodes || misses) / 1000 : null;
  const encode = encodes ? (Number(metrics.encodeMsTotal) || 0) / encodes / 1000 : null;
  return { hitRate, queueWaitSec: wait, encodeSec: encode };
}

