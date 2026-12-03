import path from 'node:path';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, rename, stat, statfs, writeFile } from 'node:fs/promises';

const GB = 1024 ** 3;
const WARN_FREE_BYTES = 15 * GB;
const CRIT_FREE_BYTES = 5 * GB;
const SEGMENT_FRESH_MS = 30_000;
const SLATE_GRACE_MS = 60_000;
const SLATE_HISTORY_MS = 95_000;
const SILENCE_DB = -45;
const DEFAULT_INTERVAL_HOURS = 3;
const DEFAULT_INITIAL_DELAY_MS = 2 * 60_000;
const MANUAL_RATE_LIMIT_MS = 60_000;
const MAX_LINES = 500;
const PROCESS_TIMEOUT_MS = 20_000;
// Matches the segment names written by LiveHls (16 hex chars + 6-digit counter).
const SEGMENT_FILE = /^[a-f0-9]{16}-\d{6}\.ts$/;

export const STATUS = Object.freeze({ OK: 'ok', WARN: 'warn', FAIL: 'fail', SKIP: 'skip' });

export function parseMeanVolume(stderr) {
  const match = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr ?? '');
  return match ? Number(match[1]) : null;
}

function makeCheck(key, status, message, detail = {}) {
  return { key, status, message, detail };
}

function runProcess(spawnImpl, command, args, signal) {
  return new Promise(resolve => {
    let child = null;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => {
      if (!child) return finish({ code: -1, stdout, stderr, aborted: true });
      try { child.kill?.(); } catch { /* already gone */ }
    };
    try {
      if (signal.aborted) return abort();
      child = spawnImpl(command, args, { windowsHide: true });
      timer = setTimeout(() => {
        timedOut = true;
        try { child?.kill?.(); } catch { /* already gone */ }
      }, PROCESS_TIMEOUT_MS);
      timer.unref?.();
      child.stdout?.on?.('data', chunk => { stdout += chunk.toString(); });
      child.stderr?.on?.('data', chunk => { stderr += chunk.toString(); });
      child.on?.('error', error => finish({ code: -1, stdout, stderr, error }));
      child.on?.('close', (code, childSignal) => finish({
        code: timedOut ? -1 : (code ?? -1), stdout, stderr, signal: childSignal,
        aborted: signal.aborted,
      }));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    } catch (error) {
      finish({ code: -1, stdout, stderr, error });
    }
  });
}

async function checkSchedule({ channel, view, transcoder }) {
  let schedule;
  try {
    schedule = await channel.getSchedule({ count: 2 });
  } catch (error) {
    return makeCheck('schedule', STATUS.FAIL, 'Не удалось получить программу.', { error: error?.message ?? String(error) });
  }
  const current = schedule?.current;
  if (!current) {
    return makeCheck('schedule', STATUS.FAIL, 'Нет текущей передачи.', { phase: schedule?.phase ?? null });
  }
  const next = schedule.upcoming?.[0];
  const detail = { current: current.id, phase: schedule.phase ?? null };
  if (!next) return makeCheck('schedule', STATUS.OK, 'Программа в эфире.', detail);
  detail.next = next.id;

  let episode = null;
  try { episode = await view.findReady(next.id); } catch { episode = null; }
  if (episode) {
    let cached = false;
    try { cached = Boolean(await transcoder.cachedFile(episode, 0)); } catch { cached = false; }
    if (cached) {
      detail.nextReady = true;
      return makeCheck('schedule', STATUS.OK, 'Программа в эфире, следующая передача готова.', detail);
    }
  }
  const job = transcoder.publicStatus?.().jobs?.find(item => item.id === next.id && item.track === 0);
  if (job && ['queued', 'encoding'].includes(job.status)) {
    detail.nextWarming = true;
    return makeCheck('schedule', STATUS.OK, 'Программа в эфире, следующая передача готовится.', detail);
  }
  detail.nextReady = false;
  return makeCheck('schedule', STATUS.WARN, 'Следующая передача ещё не готова.', detail);
}

async function checkLive({ live, liveDir, now, ffprobe, ffmpeg, spawnImpl, readDirImpl, statImpl, signal, slateTracker }) {
  let state;
  try { state = live.status(); } catch (error) {
    return makeCheck('live', STATUS.FAIL, 'Не удалось опросить эфир.', { error: error?.message ?? String(error) });
  }
  if (!state.ready) {
    slateTracker.since = null;
    return makeCheck('live', STATUS.FAIL, `Эфир HLS не готов (${state.state ?? 'нет сигнала'}).`, { state: state.state ?? null, segments: state.segments ?? 0 });
  }
  const lastAt = state.lastSegmentAt;
  if (lastAt == null || now() - lastAt > SEGMENT_FRESH_MS) {
    slateTracker.since = null;
    return makeCheck('live', STATUS.FAIL, 'Сегменты эфира устарели.', { lastSegmentAt: lastAt ?? null });
  }
  let slateDurationMs = 0;
  const hasSlateWindow = typeof live.isSlate === 'function';

  let segment = null;
  try {
    const names = await readDirImpl(liveDir);
    const segments = names.filter(name => SEGMENT_FILE.test(name));
    const stats = await Promise.all(segments.map(async name => ({ name, mtimeMs: (await statImpl(path.join(liveDir, name))).mtimeMs })));
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    segment = stats[0] ?? null;
    if (state.slate === true && hasSlateWindow) {
      const cutoff = now() - SLATE_HISTORY_MS;
      let latestSlate = null;
      for (const item of stats) {
        if (item.mtimeMs < cutoff) break;
        const isSlate = live.isSlate(item.name);
        if (isSlate === false) break;
        if (isSlate !== true) continue;
        latestSlate ??= item.mtimeMs;
        slateDurationMs = latestSlate - item.mtimeMs;
      }
    }
  } catch { segment = null; }
  if (!segment) return makeCheck('live', STATUS.FAIL, 'Не найден сегмент эфира.', { lastSegmentAt: lastAt });
  if (state.slate === true && !hasSlateWindow) {
    slateTracker.since ??= now();
    slateDurationMs = Math.max(0, now() - slateTracker.since);
  } else slateTracker.since = null;

  const file = path.join(liveDir, segment.name);
  const probe = await runProcess(spawnImpl, ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', file], signal);
  if (probe.aborted) return makeCheck('live', STATUS.SKIP, 'Проверка эфира остановлена.', { segment: segment.name });
  if (probe.code !== 0) {
    return makeCheck('live', STATUS.FAIL, 'Сегмент эфира не читается.', { segment: segment.name });
  }
  let types = [];
  try { types = JSON.parse(probe.stdout).streams?.map(item => item.codec_type) ?? []; } catch { types = []; }
  if (!types.includes('video') || !types.includes('audio')) {
    return makeCheck('live', STATUS.FAIL, 'В сегменте эфира нет видео или звука.', { segment: segment.name, types });
  }

  const volume = await runProcess(spawnImpl, ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'info', '-i', file, '-map', '0:a:0?', '-af', 'volumedetect', '-f', 'null', '-'], signal);
  if (volume.aborted) return makeCheck('live', STATUS.SKIP, 'Проверка эфира остановлена.', { segment: segment.name });
  const meanVolume = parseMeanVolume(volume.stderr);
  const detail = { segment: segment.name, types, meanVolume, ...(state.slate === true ? { slate: true, slateDurationMs } : {}) };
  if (volume.code !== 0) {
    return makeCheck('live', STATUS.FAIL, 'Не удалось проверить громкость эфира.', { ...detail, code: volume.code });
  }
  if (!Number.isFinite(meanVolume)) {
    return makeCheck('live', STATUS.FAIL, 'FFmpeg не измерил громкость эфира.', detail);
  }
  if (state.slate === true) {
    return slateDurationMs >= SLATE_GRACE_MS
      ? makeCheck('live', STATUS.FAIL, 'Эфир продолжает показывать заставку.', detail)
      : makeCheck('live', STATUS.WARN, 'Эфир временно показывает заставку.', detail);
  }
  if (meanVolume < SILENCE_DB) return makeCheck('live', STATUS.WARN, 'В эфире тишина.', detail);
  return makeCheck('live', STATUS.OK, 'Эфир HLS идёт.', detail);
}

async function checkCast({ cast }) {
  let status;
  try { status = cast.status(); } catch (error) {
    return makeCheck('cast', STATUS.SKIP, 'Проверка ТВ недоступна.', { error: error?.message ?? String(error) });
  }
  if (status.enabled === false) return makeCheck('cast', STATUS.SKIP, 'Трансляция на ТВ выключена.');
  if (status.device) {
    try { status = await cast.refresh(); } catch { /* keep the last known status */ }
  }
  if (status.active === true) {
    return makeCheck('cast', STATUS.OK, 'ТВ показывает NEON.', { playerState: status.playerState ?? null });
  }
  if (status.busy) {
    return makeCheck('cast', STATUS.WARN, 'ТВ ещё проверяется.', { error: status.error ?? null });
  }
  return makeCheck('cast', STATUS.FAIL, 'ТВ не показывает NEON.', { playerState: status.playerState ?? null, error: status.error ?? null });
}

async function checkDisk({ paths, statfsImpl }) {
  const drives = [];
  for (const target of paths ?? []) {
    if (!target) continue;
    try {
      const info = await statfsImpl(target);
      const free = Number(info.bavail) * Number(info.bsize);
      drives.push({ path: target, free, freeGb: Number((free / GB).toFixed(1)) });
    } catch (error) {
      drives.push({ path: target, error: error?.code ?? error?.message ?? String(error) });
    }
  }
  const readable = drives.filter(item => Number.isFinite(item.free));
  if (!drives.length) return makeCheck('disk', STATUS.OK, 'Нечего проверять на диске.', { drives });
  if (readable.some(item => item.free < CRIT_FREE_BYTES)) {
    return makeCheck('disk', STATUS.FAIL, 'Место на диске заканчивается.', { drives });
  }
  if (readable.some(item => item.free < WARN_FREE_BYTES)) {
    return makeCheck('disk', STATUS.WARN, 'Свободного места становится мало.', { drives });
  }
  if (!readable.length) return makeCheck('disk', STATUS.WARN, 'Не удалось проверить место на диске.', { drives });
  return makeCheck('disk', STATUS.OK, 'Места на диске достаточно.', { drives });
}

export function createAirMonitor({
  channel, view, transcoder, live, liveDir, cast, config = {},
  stateRoot, diskPaths = [], ffmpeg, ffprobe,
  logger = console, now = Date.now, spawnImpl = spawn, statfsImpl = statfs,
  readDirImpl = readdir, statImpl = stat,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS, intervalMs = null,
  manualRateLimitMs = MANUAL_RATE_LIMIT_MS, keepLines = MAX_LINES,
} = {}) {
  const enabled = config.airMonitor?.enabled !== false;
  const interval = intervalMs ?? (Number(config.airMonitor?.intervalHours) || DEFAULT_INTERVAL_HOURS) * 3600_000;
  const logDir = stateRoot ? path.join(stateRoot, 'data', 'logs') : null;
  const file = logDir ? path.join(logDir, 'air-check.jsonl') : null;

  let last = null;
  let closed = false;
  let running = null;
  const controller = new AbortController();
  const slateTracker = { since: null };
  let lastManualAt = -Infinity;
  let writeChain = Promise.resolve();
  const timers = new Set();

  function append(entry) {
    if (!file) return;
    const line = JSON.stringify(entry) + '\n';
    writeChain = writeChain.then(async () => {
      await mkdir(logDir, { recursive: true });
      await appendFile(file, line, 'utf8');
      const content = await readFile(file, 'utf8');
      const lines = content.split('\n').filter(item => item.length);
      if (lines.length > keepLines) {
        const temporary = file + '.tmp';
        await writeFile(temporary, lines.slice(-keepLines).join('\n') + '\n', 'utf8');
        await rename(temporary, file);
      }
    }).catch(error => { logger.warn?.('air-check.log.failed', error); });
    return writeChain;
  }

  async function runCheck(signal) {
    const wrap = (key, fn) => Promise.resolve()
      .then(() => signal.aborted ? makeCheck(key, STATUS.SKIP, 'Проверка эфира остановлена.') : fn())
      .catch(error => makeCheck(key, STATUS.FAIL, 'Проверка не удалась.', { error: error?.message ?? String(error) }));
    const [schedule, liveCheck, castCheck, diskCheck] = await Promise.all([
      wrap('schedule', () => checkSchedule({ channel, view, transcoder })),
      wrap('live', () => checkLive({ live, liveDir, now, ffprobe, ffmpeg, spawnImpl, readDirImpl, statImpl, signal, slateTracker })),
      wrap('cast', () => checkCast({ cast })),
      wrap('disk', () => checkDisk({ paths: diskPaths, statfsImpl })),
    ]);
    const checks = [schedule, liveCheck, castCheck, diskCheck];
    const status = checks.some(item => item.status === STATUS.FAIL) ? STATUS.FAIL
      : checks.some(item => item.status === STATUS.WARN) ? STATUS.WARN : STATUS.OK;
    const entry = { time: new Date(now()).toISOString(), status, checks };
    if (!signal.aborted) {
      last = entry;
      await append(entry);
    }
    return entry;
  }

  function startCheck() {
    if (running) return running;
    running = runCheck(controller.signal).finally(() => { running = null; });
    return running;
  }

  async function runNow() {
    if (closed) { const error = new Error('Проверка эфира остановлена.'); error.code = 'CLOSED'; throw error; }
    if (!enabled) { const error = new Error('Самопроверка выключена в config.json.'); error.code = 'DISABLED'; throw error; }
    const at = now();
    if (at - lastManualAt < manualRateLimitMs) {
      const error = new Error('Проверка уже запускалась недавно. Подожди минуту.'); error.code = 'RATE_LIMITED'; throw error;
    }
    lastManualAt = at;
    return startCheck();
  }

  function start() {
    if (!enabled || closed || timers.size) return;
    const initial = setTimeout(() => {
      if (!closed) void startCheck();
      const recurring = setInterval(() => { if (!closed) void startCheck(); }, interval);
      recurring.unref?.();
      timers.add(recurring);
    }, initialDelayMs);
    initial.unref?.();
    timers.add(initial);
  }

  function publicStatus() { return { enabled, last }; }

  function close() {
    if (!closed) {
      closed = true;
      for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
      timers.clear();
      controller.abort();
    }
    return Promise.all([running, writeChain].filter(Boolean)).then(() => writeChain);
  }

  return { start, runNow, publicStatus, close };
}
