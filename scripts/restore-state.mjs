import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { acquireLock, lockPathFor } from '../lib/library-lock.mjs';
import { backupFileRoot, isPortInUse, readBackupManifest, restoreBackup } from '../lib/state-backup.mjs';

const DEFAULT_PORT = 8787;

function usage() {
  console.log('Использование: node scripts/restore-state.mjs <папка-копии> [--dry-run] [--root <папка>] [--port <порт>]');
  console.log('Пример: node scripts/restore-state.mjs "D:\\Media\\neon-backups\\2026-01-01_1200"');
}

function parseArgs(argv) {
  const options = { dryRun: false, root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), port: null };
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--root') options.root = path.resolve(argv[++index] ?? '');
    else if (arg === '--port') options.port = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--')) throw new Error(`Неизвестный флаг: ${arg}`);
    else positional.push(arg);
  }
  options.backupDir = positional[0] ? path.resolve(positional[0]) : null;
  return options;
}

async function readConfig(root) {
  try { return JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); usage(); process.exitCode = 1; return; }
  if (options.help) { usage(); return; }
  if (!options.backupDir) { usage(); process.exitCode = 1; return; }

  const manifest = await readBackupManifest(options.backupDir);
  if (!manifest || !Array.isArray(manifest.files)) {
    console.error(`В папке ${options.backupDir} нет manifest.json — это не резервная копия NEON TV.`);
    process.exitCode = 1;
    return;
  }

  console.log(`Резервная копия: ${options.backupDir}`);
  console.log(`Создана: ${manifest.createdAt ?? 'неизвестно'} · файлов: ${manifest.files.length}`);
  const stateRoot = process.env.NEON_STATE_ROOT?.trim() ? path.resolve(process.env.NEON_STATE_ROOT) : options.root;
  for (const entry of manifest.files) {
    console.log(`  ${entry.name} → ${path.join(backupFileRoot(entry.name, { root: options.root, stateRoot, from: entry.from }), entry.name)}`);
  }

  if (options.dryRun) {
    console.log('Сухой прогон: файлы не изменены.');
    return;
  }

  const config = await readConfig(options.root);
  const port = Number.isInteger(options.port) ? options.port
    : (process.env.NEON_PORT?.trim() ? Number(process.env.NEON_PORT) : Number(config.port ?? DEFAULT_PORT));
  if (await isPortInUse(port)) {
    console.error(`NEON TV запущен на порту ${port}. Останови канал и повтори восстановление.`);
    process.exitCode = 1;
    return;
  }

  let lock;
  try { lock = await acquireLock(lockPathFor(stateRoot)); }
  catch (error) {
    if (error.code === 'ELOCKED') {
      console.error(`NEON TV запущен (состояние занято${error.pid ? `, pid ${error.pid}` : ''}). Останови канал и повтори восстановление.`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const backupConfig = config.backup ?? {};
  try {
    const result = await restoreBackup({
      backupDir: options.backupDir,
      root: options.root,
      stateRoot,
      snapshotDir: backupConfig.dir,
      snapshotKeep: Number.isFinite(Number(backupConfig.keep)) ? Number(backupConfig.keep) : undefined,
      timeZone: config.timeZone ?? 'Europe/Rome',
    });
    console.log(`Текущее состояние сохранено: ${result.snapshot.dir}`);
    console.log(`Восстановлено файлов: ${result.restored.length}. Запусти NEON TV заново.`);
  } finally {
    lock?.releaseSync();
  }
}

await main();
