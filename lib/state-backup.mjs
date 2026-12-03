import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';

const DEFAULT_KEEP = 14;
const DEFAULT_TIME_ZONE = 'Europe/Rome';
const DEFAULT_BACKUP_HOUR = 4;
const DEFAULT_BACKUP_MINUTE = 10;
const MANIFEST = 'manifest.json';
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}_\d{4}(?:-\d{2})?(?:-\d+)?$/;
const APPROVED = /approved/i;

// Files that cannot be rebuilt from the media library. Logs, live HLS segments,
// caches and runtime device state are deliberately excluded.
// `from: 'state'` follows NEON_STATE_ROOT; everything else is read from the
// install root, matching where the server looks for it.
const STATE_FILES = [
  { name: 'config.json' },
  { name: 'data/catalogue.json', from: 'state' },
  { name: 'data/channel.json', from: 'state' },
  { name: 'data/state.json', from: 'state' },
  { name: 'data/library.json', from: 'state' },
  { name: 'data/special-days.json' },
  { name: 'data/holiday-episodes.json' },
  { name: 'data/verified-media.json' },
  { name: 'data/media-exclusions.json' },
  { name: 'data/editorial.json' },
  { name: 'data/clips-jools.json' },
  { name: 'data/clips-vhs.json' },
  { name: 'data/clips-jools-approved.json' },
  { name: 'public/art/v2/manifest.json' },
];

const STATE_ROOT_FILES = new Set(STATE_FILES.filter(entry => entry.from === 'state').map(entry => entry.name));

const formatters = new Map();

function formatter(timeZone) {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, value);
  }
  return value;
}

export function zonedParts(date, timeZone = DEFAULT_TIME_ZONE) {
  const parts = {};
  for (const part of formatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second),
  };
}

function zonedOffset(ms, timeZone) {
  const parts = zonedParts(new Date(ms), timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
}

export function zonedTimeToUtc({ year, month, day, hour, minute, second = 0 }, timeZone = DEFAULT_TIME_ZONE) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = wall - zonedOffset(wall, timeZone);
  utc = wall - zonedOffset(utc, timeZone);
  return utc;
}

export function nextBackupDelay(nowMs, timeZone = DEFAULT_TIME_ZONE, hour = DEFAULT_BACKUP_HOUR, minute = DEFAULT_BACKUP_MINUTE) {
  const current = zonedParts(new Date(nowMs), timeZone);
  let target = zonedTimeToUtc({ ...current, hour, minute, second: 0 }, timeZone);
  if (target <= nowMs) {
    const nextDay = zonedParts(new Date(Date.UTC(current.year, current.month - 1, current.day + 1, 12)), timeZone);
    target = zonedTimeToUtc({ ...nextDay, hour, minute, second: 0 }, timeZone);
  }
  return Math.max(0, target - nowMs);
}

const pad = value => String(value).padStart(2, '0');

export function backupStamp(date, timeZone = DEFAULT_TIME_ZONE) {
  const parts = zonedParts(date, timeZone);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}_${pad(parts.hour)}${pad(parts.minute)}`;
}

function configuredDir(stateRoot, dir) {
  return dir ?? path.resolve(stateRoot, '..', 'neon-tv-backups');
}

async function collectSources({ root, stateRoot = root }) {
  const rows = STATE_FILES.map(entry => ({
    name: entry.name,
    file: path.join(entry.from === 'state' ? stateRoot : root, entry.name),
    from: entry.from === 'state' ? 'state' : 'root',
  }));
  const seen = new Set(rows.map(row => row.name));
  for (const base of new Set([root, stateRoot])) {
    const list = await readdir(path.join(base, 'data'), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of list) {
      if (!entry.isFile() || !APPROVED.test(entry.name)) continue;
      const name = `data/${entry.name}`;
      if (seen.has(name)) continue;
      seen.add(name);
      rows.push({ name, file: path.join(base, name), from: base === stateRoot ? 'state' : 'root' });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function stateHash(sources) {
  const hash = createHash('sha256');
  for (const source of sources) {
    let data;
    try { data = await readFile(source.file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    hash.update(source.name);
    hash.update('\0');
    hash.update(data);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export async function readBackupManifest(dir) {
  try { return JSON.parse(await readFile(path.join(dir, MANIFEST), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

async function exists(target) {
  try { await stat(target); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function listBackups(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const rows = await Promise.all(entries
    .filter(entry => entry.isDirectory() && BACKUP_NAME.test(entry.name))
    .map(async entry => {
      const location = path.join(dir, entry.name);
      const manifest = await readBackupManifest(location);
      return { name: entry.name, dir: location, createdAt: manifest?.createdAt ?? null, manifest };
    }));
  return rows.sort((a, b) => String(b.createdAt ?? b.name).localeCompare(String(a.createdAt ?? a.name)));
}

async function latestHash(dir) {
  const [latest] = await listBackups(dir);
  return latest?.manifest?.hash ?? null;
}

export async function rotateBackups(dir, keep = DEFAULT_KEEP, protect = []) {
  const count = Math.max(0, Math.trunc(Number(keep) || 0));
  const normalize = value => {
    const resolved = path.resolve(String(value));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const protectedDirs = new Set((protect ?? []).map(normalize));
  const removed = [];
  for (const item of (await listBackups(dir)).slice(count)) {
    if (protectedDirs.has(normalize(item.dir))) continue;
    await rm(item.dir, { recursive: true, force: true });
    removed.push(item.name);
  }
  return removed;
}

export async function createBackup({
  root, stateRoot = root, dir, keep = DEFAULT_KEEP, force = false, protect = [],
  now = Date.now, timeZone = DEFAULT_TIME_ZONE, logger = console,
} = {}) {
  if (!root) throw new TypeError('root is required');
  const targetDir = configuredDir(stateRoot, dir);
  const sources = await collectSources({ root, stateRoot });
  const hash = await stateHash(sources);
  if (!force && hash === await latestHash(targetDir)) {
    const removed = await rotateBackups(targetDir, keep, protect);
    return { skipped: true, reason: 'unchanged', dir: targetDir, hash, removed };
  }

  await mkdir(targetDir, { recursive: true });
  const at = new Date(now());
  const stamp = backupStamp(at, timeZone);
  let name = stamp;
  let finalDir = path.join(targetDir, name);
  if (await exists(finalDir)) {
    name = `${stamp}-${pad(zonedParts(at, timeZone).second)}`;
    finalDir = path.join(targetDir, name);
    let suffix = 1;
    while (await exists(finalDir)) finalDir = path.join(targetDir, `${name}-${suffix++}`);
  }

  const temporary = path.join(targetDir, `.tmp-${process.pid}-${Date.now()}-${createHash('sha1').update(`${Math.random()}`).digest('hex').slice(0, 8)}`);
  await mkdir(temporary, { recursive: true });
  const files = [];
  try {
    for (const source of sources) {
      let data;
      try { data = await readFile(source.file); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const target = path.join(temporary, source.name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
      files.push({ name: source.name, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), from: source.from });
    }
    const manifest = { createdAt: at.toISOString(), timeZone, hash, files };
    await writeFile(path.join(temporary, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await rename(temporary, finalDir);
    const removed = await rotateBackups(targetDir, keep, protect);
    logger.info?.('backup.complete', { dir: finalDir, files: files.length, removed });
    return { skipped: false, dir: finalDir, hash, files: files.length, removed };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function backupStatus({ dir, stateRoot, enabled = true } = {}) {
  if (!enabled) return { enabled: false, dir: configuredDir(stateRoot ?? '.', dir), copies: 0, last: null };
  const targetDir = configuredDir(stateRoot ?? '.', dir);
  const backups = await listBackups(targetDir);
  const latest = backups[0] ?? null;
  return {
    enabled: true,
    dir: targetDir,
    copies: backups.length,
    last: latest ? {
      time: latest.manifest?.createdAt ?? null,
      name: latest.name,
      dir: latest.dir,
      files: latest.manifest?.files?.length ?? 0,
    } : null,
  };
}

export function isPortInUse(port, { host = '127.0.0.1', timeoutMs = 500 } = {}) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

// The filesystem root a backup entry belongs to: mutable state lives under `stateRoot`
// (NEON_STATE_ROOT), everything else under the install `root`. Prefer the recorded
// `from` field and fall back to the fixed table for manifests written before it existed.
export function backupFileRoot(name, { root, stateRoot = root, from } = {}) {
  const scope = from === 'state' || from === 'root' ? from : (STATE_ROOT_FILES.has(name) ? 'state' : 'root');
  return scope === 'state' ? stateRoot : root;
}

async function verifyManifestFiles(backupDir, manifest) {
  const verified = [];
  for (const entry of manifest.files) {
    if (!entry?.name || path.isAbsolute(entry.name) || entry.name.split(/[\\/]/).includes('..')) {
      throw new Error('В манифесте резервной копии есть недопустимое имя файла.');
    }
    const file = path.join(backupDir, entry.name);
    let data;
    try { data = await readFile(file); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error(`В резервной копии отсутствует файл: ${entry.name}`);
      throw error;
    }
    if (Number.isFinite(entry.size) && data.length !== entry.size) {
      throw new Error(`Файл резервной копии повреждён (размер не совпадает): ${entry.name}`);
    }
    if (typeof entry.sha256 === 'string' && entry.sha256) {
      const actual = createHash('sha256').update(data).digest('hex');
      if (actual !== entry.sha256) throw new Error(`Файл резервной копии повреждён (SHA-256 не совпадает): ${entry.name}`);
    }
    verified.push({ ...entry, data });
  }
  return verified;
}

export async function restoreBackup({
  backupDir, root, stateRoot = root, snapshotDir, snapshotKeep = DEFAULT_KEEP,
  now = Date.now, timeZone = DEFAULT_TIME_ZONE, logger = console,
} = {}) {
  if (!backupDir || !root) throw new TypeError('backupDir and root are required');
  const manifest = await readBackupManifest(backupDir);
  if (!manifest || !Array.isArray(manifest.files)) throw new Error('В папке резервной копии нет manifest.json.');

  // Verify every file up front, before creating the snapshot, so a damaged or incomplete
  // backup fails cleanly instead of restoring a subset and reporting success.
  const files = await verifyManifestFiles(backupDir, manifest);

  const snapshot = await createBackup({
    root, stateRoot, dir: snapshotDir, keep: snapshotKeep, force: true, now, timeZone, logger,
    protect: [backupDir],
  });

  const restored = [];
  for (const entry of files) {
    const target = path.join(backupFileRoot(entry.name, { root, stateRoot, from: entry.from }), entry.name);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.restore-${process.pid}-${Date.now()}.tmp`;
    try {
      await writeFile(temporary, entry.data);
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    restored.push(entry.name);
  }
  return { snapshot, restored, createdAt: manifest.createdAt ?? null };
}

export function createStateBackup({
  root, stateRoot = root, config = {}, logger = console, now = Date.now,
  timeZone, enabled, dir, keep,
} = {}) {
  const backupConfig = config.backup ?? {};
  const isEnabled = enabled ?? (config.backup !== undefined && backupConfig.enabled !== false);
  const zone = timeZone ?? config.timeZone ?? DEFAULT_TIME_ZONE;
  const targetDir = dir ?? backupConfig.dir;
  const keepCount = keep ?? (Number.isFinite(Number(backupConfig.keep)) ? Math.max(0, Math.trunc(Number(backupConfig.keep))) : DEFAULT_KEEP);

  let timer = null;
  let closed = false;
  let running = null;
  let lastResult = null;

  function schedule() {
    if (!isEnabled || closed) return;
    timer = setTimeout(() => {
      void runNow({ force: false }).catch(() => {});
      schedule();
    }, nextBackupDelay(now(), zone));
    timer.unref?.();
  }

  function runNow({ force = true, fresh = false } = {}) {
    if (closed) {
      const error = new Error('Резервное копирование остановлено.');
      error.code = 'CLOSED';
      return Promise.reject(error);
    }
    if (running) return fresh ? running.catch(() => {}).then(() => runNow({ force, fresh })) : running;
    running = createBackup({ root, stateRoot, dir: targetDir, keep: fresh ? Math.max(1, keepCount) : keepCount, force, now, timeZone: zone, logger })
      .then(result => { lastResult = result; return result; })
      .catch(error => { logger.warn?.('backup.failed', error); throw error; })
      .finally(() => { running = null; });
    return running;
  }

  async function start() {
    if (!isEnabled || closed) return { skipped: true, reason: 'disabled' };
    try { return await runNow({ force: false }); }
    catch { return lastResult; }
    finally { schedule(); }
  }

  function close() {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    return running ?? Promise.resolve();
  }

  async function status() {
    const result = await backupStatus({ dir: targetDir, stateRoot, enabled: isEnabled });
    return { ...result, lastRun: lastResult };
  }

  return { start, close, runNow, status, isEnabled: () => isEnabled, dir: configuredDir(stateRoot, targetDir) };
}
