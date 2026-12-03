import path from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { selectCastDevice } from './cast-discovery.mjs';
import { DEFAULT_MEDIA_RECEIVER, IDLE_RECEIVER_APPS, inspectCast, sendCast, setCastVolume } from './cast-v2.mjs';
import { LIVE_LOGO, LIVE_PLAYLIST } from './lan.mjs';
import { HttpError } from './http.mjs';

const MAX_RECOVERY_AGE_MS = 6 * 60 * 60 * 1000;
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_STATE_FILE = fileURLToPath(new URL('../data/cast-state.json', import.meta.url));

export function createCastControl({
  lan, selectDevice = selectCastDevice, send = sendCast, inspect = inspectCast, setVolume = setCastVolume,
  stateFile = DEFAULT_STATE_FILE, logger = null, now = Date.now, warmup = null,
}) {
  const enabled = lan.enabled && lan.bind === '0.0.0.0';
  let device = null;
  let active = false;
  let busy = false;
  let receiver = null;
  let error = null;
  let checkedAt = null;
  let lastPersistAt = 0;
  let refreshTimer = null;
  let closed = false;
  const lifetimeController = new AbortController();
  const { signal } = lifetimeController;
  const sendDelay = ms => delay(ms, undefined, { signal });
  const status = () => ({
    enabled, active, device: device?.name ?? null, busy, error,
    playerState: receiver?.playerState ?? null,
    currentTime: receiver?.currentTime ?? null,
    volumeLevel: receiver?.volumeLevel ?? null,
    muted: receiver?.muted ?? null,
    mediaSessionId: receiver?.mediaSessionId ?? null,
    idleReason: receiver?.idleReason ?? null,
    checkedAt,
  });
  const mediaUrl = target => 'http://' + target.localAddress + ':' + currentPort + LIVE_PLAYLIST;
  const logoUrl = target => 'http://' + target.localAddress + ':' + currentPort + LIVE_LOGO;
  let currentPort = 8787;

  async function waitForWarmup() {
    signal.throwIfAborted();
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const warming = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return warmup(signal);
      });
      await Promise.race([warming, cancelled]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function save(target, timestamp = now()) {
    await mkdir(path.dirname(stateFile), { recursive: true });
    const temporary = stateFile + '.tmp';
    await writeFile(temporary, JSON.stringify({ device: { ip: target.ip, name: target.name }, timestamp }) + '\n', 'utf8');
    await rename(temporary, stateFile);
  }

  async function clearSaved() {
    await rm(stateFile, { force: true });
  }

  function startRefreshTimer() {
    if (refreshTimer || closed) return;
    refreshTimer = setInterval(() => { refresh().catch(() => {}); }, REFRESH_INTERVAL_MS);
    refreshTimer.unref();
  }

  async function refresh() {
    if (!device || busy || closed) return status();
    busy = true;
    try {
      const observed = await inspect(device);
      receiver = observed;
      checkedAt = now();
      error = null;
      const ours = observed.appId === DEFAULT_MEDIA_RECEIVER && observed.contentId === mediaUrl(device) && observed.playerState !== 'IDLE';
      active = Boolean(ours);
      if (!active) {
        await clearSaved();
        device = null;
        lastPersistAt = 0;
        stopRefreshTimer();
      } else if (checkedAt - lastPersistAt >= 60_000) {
        await save(device, checkedAt);
        lastPersistAt = checkedAt;
      }
    } catch (cause) {
      error = cause.message;
      logger?.warn?.('cast.status.failed', cause);
    } finally { busy = false; }
    return status();
  }

  async function command({ action, device: selection }, port) {
    if (closed) throw new HttpError(503, 'Канал перезапускается.');
    if (!enabled) throw new HttpError(409, 'Включи lan.enabled в config.json и перезапусти канал.', 'LAN_DISABLED');
    if (!['start', 'stop'].includes(action) || (selection !== undefined && (typeof selection !== 'string' || selection.length > 255))) {
      throw new HttpError(400, 'Укажи действие start или stop и при необходимости имя Chromecast.');
    }
    if (busy) throw new HttpError(409, 'Дождись ответа Chromecast.', 'CAST_BUSY');
    currentPort = port;
    busy = true;
    try {
      const target = action === 'stop' && device && !selection ? device : await selectDevice(lan, selection || lan.device);
      if (action === 'stop') {
        // Clear durable recovery before STOP so a disk error cannot leave a
        // record that restarts playback after the user's explicit stop.
        await clearSaved();
        active = false;
        device = null;
        receiver = null;
        lastPersistAt = 0;
        stopRefreshTimer();
      } else {
        if (warmup) await waitForWarmup();
        signal.throwIfAborted();
      }
      const options = { action, url: mediaUrl(target), logo: logoUrl(target) };
      const result = await send(target, action === 'start' ? { ...options, signal, delay: sendDelay } : options);
      if (action === 'start') signal.throwIfAborted();
      active = result;
      device = result ? target : null;
      receiver = null;
      checkedAt = now();
      error = null;
      if (active) {
        await save(target, checkedAt);
        lastPersistAt = checkedAt;
        startRefreshTimer();
      }
    } catch (cause) {
      if (action === 'start' && signal.aborted) throw new HttpError(503, 'Канал перезапускается.');
      if (cause instanceof HttpError) throw cause;
      error = cause.message;
      throw new HttpError(502, cause.message, 'CAST_FAILED');
    } finally { busy = false; }
    return status();
  }

  async function volume(action) {
    if (closed) throw new HttpError(503, 'Канал перезапускается.');
    if (!enabled) throw new HttpError(409, 'Включи lan.enabled в config.json и перезапусти канал.', 'LAN_DISABLED');
    if (!['up', 'down', 'mute'].includes(action)) throw new HttpError(400, 'Неизвестная команда громкости.');
    if (!device || !active) throw new HttpError(409, 'Сначала включи эфир на Chromecast.', 'CAST_NOT_ACTIVE');
    if (busy) throw new HttpError(409, 'Дождись ответа Chromecast.', 'CAST_BUSY');
    busy = true;
    let result;
    try {
      result = await setVolume(device, action, mediaUrl(device));
      if (receiver) receiver = { ...receiver, volumeLevel: result.level, muted: result.muted };
      error = null;
      checkedAt = now();
    } catch (cause) {
      error = cause.message;
      throw new HttpError(502, cause.message, 'CAST_FAILED');
    } finally { busy = false; }
    return { ...status(), volumeLevel: result.level, muted: result.muted };
  }

  async function recover(port) {
    currentPort = port;
    if (!enabled || busy || closed) return status();
    busy = true;
    try {
      let saved;
      try { saved = JSON.parse(await readFile(stateFile, 'utf8')); }
      catch (cause) {
        if (cause.code !== 'ENOENT') logger?.warn?.('cast.state.unreadable', cause);
        return status();
      }
      signal.throwIfAborted();
      const age = now() - Number(saved.timestamp);
      if (!saved.device?.ip || !Number.isFinite(age) || age < 0 || age > MAX_RECOVERY_AGE_MS) {
        await clearSaved();
        return status();
      }
      const target = await selectDevice(lan, saved.device.ip);
      signal.throwIfAborted();
      const url = mediaUrl(target);
      const observed = await inspect(target);
      signal.throwIfAborted();
      receiver = observed;
      checkedAt = now();
      const receiverIdle = !observed.appId || IDLE_RECEIVER_APPS.has(observed.appId)
        || (observed.appId === DEFAULT_MEDIA_RECEIVER && observed.playerState === 'IDLE');
      const ours = observed.appId === DEFAULT_MEDIA_RECEIVER && observed.contentId === url && observed.playerState !== 'IDLE';
      if (ours || receiverIdle) {
        if (warmup) await waitForWarmup();
        signal.throwIfAborted();
        const resumed = await send(target, {
          action: 'start', url, logo: logoUrl(target), forceReload: ours, signal,
          delay: sendDelay,
        });
        signal.throwIfAborted();
        device = resumed ? target : null;
        active = Boolean(resumed);
        error = null;
        if (active) {
          receiver = { ...observed, playerState: 'BUFFERING', contentId: url };
          await save(target, checkedAt);
          lastPersistAt = checkedAt;
          startRefreshTimer();
        } else await clearSaved();
      } else {
        // A different application or another stream owns the receiver. Drop our
        // recovery record without sending any media command.
        device = null;
        active = false;
        error = null;
        lastPersistAt = 0;
        await clearSaved();
      }
    } catch (cause) {
      if (!signal.aborted) {
        error = cause.message;
        logger?.warn?.('cast.recovery.failed', cause);
      }
    } finally { busy = false; }
    return status();
  }

  function stopRefreshTimer() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  }

  function close() {
    closed = true;
    lifetimeController.abort();
    stopRefreshTimer();
  }

  return { status, refresh, command, volume, recover, close };
}
