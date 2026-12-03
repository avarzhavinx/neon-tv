#!/usr/bin/env node
import { mkdtemp, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryManager } from '../lib/library.mjs';
import { ChannelManager } from '../lib/channel.mjs';
import { SHOWS } from '../lib/catalogue.mjs';
import { loadSpecialDays } from '../lib/special-days.mjs';
import { createBackup } from '../lib/state-backup.mjs';
import { libraryOptionsFromConfig } from '../lib/library-shared.mjs';

const log = { info() {}, warn() {}, error() {} };
const STATE_FILES = [
  'data/channel.json', 'data/catalogue.json', 'data/catalogue.json.bak',
  'data/library.json', 'data/state.json', 'data/airings.jsonl',
];
const INSTALL_FILES = [
  'config.json', 'data/verified-media.json', 'data/media-exclusions.json',
  'data/special-days.json', 'data/holiday-episodes.json',
];

function usage() {
  console.log(`Usage: node scripts/rewind-shows.mjs --dry-run --source <install-root> [--state-root <state-root>] [--except show-id] [--shows id,id]`);
}

function parseArgs(args) {
  const opts = { dryRun: false, except: [], shows: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (['--source', '--state-root', '--except', '--shows'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--source') opts.source = value;
      if (arg === '--state-root') opts.stateRoot = value;
      if (arg === '--except') opts.except.push(...value.split(',').map(x => x.trim()).filter(Boolean));
      if (arg === '--shows') opts.shows = value.split(',').map(x => x.trim()).filter(Boolean);
    } else if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!opts.dryRun) throw new Error('This CLI currently supports --dry-run only.');
  if (!opts.source) throw new Error('--source is required.');
  return opts;
}

async function copySnapshotFiles(source, target, files) {
  for (const relative of files) {
    const from = path.join(source, relative);
    const to = path.join(target, relative);
    try {
      await copyFile(from, to);
    } catch (error) {
      if (error.code !== 'ENOENT' || relative === 'data/channel.json' || relative === 'config.json') throw error;
    }
  }
}

function episodeText(item) {
  const se = Number.isFinite(Number(item.season)) && Number.isFinite(Number(item.episode ?? item.number))
    ? `S${String(item.season).padStart(2, '0')}E${String(item.episode ?? item.number).padStart(2, '0')}`
    : '';
  return `${item.title ?? item.showTitle ?? item.id ?? 'Untitled'}${se ? ` (${se})` : ''}`;
}

function showStatus(showId, items, available) {
  if (!available) return 'NO READY EPISODES';
  const airing = items.find(item => item.showId === showId);
  return airing ? episodeText(airing) : 'NO AIRING IN FORECAST';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceRoot = path.resolve(opts.source);
  const stateRoot = path.resolve(opts.stateRoot ?? sourceRoot);
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'neon-rewind-dry-run-'));
  // Verify the cleanup target is this invocation's fresh OS temp directory before recursive cleanup.
  const resolvedTemp = path.resolve(tempRoot);
  if (path.dirname(resolvedTemp) !== path.resolve(os.tmpdir())) throw new Error('Temporary directory escaped the OS temp root.');
  try {
    await mkdir(path.join(tempRoot, 'data'));
    await copySnapshotFiles(stateRoot, tempRoot, STATE_FILES);
    await copySnapshotFiles(sourceRoot, tempRoot, INSTALL_FILES);
    const config = JSON.parse(await readFile(path.join(tempRoot, 'config.json'), 'utf8'));
    const now = Date.now();
    const library = new LibraryManager(libraryOptionsFromConfig(config, { root: tempRoot, logger: log,
      verifiedMediaFile: path.join(tempRoot, 'data', 'verified-media.json'),
      mediaExclusionsFile: path.join(tempRoot, 'data', 'media-exclusions.json') }));
    await library.init(); // Initializes persisted indexes only; deliberately never calls scan().
    const specialDays = await loadSpecialDays(tempRoot);
    const channel = new ChannelManager({ root: tempRoot, library, logger: log, now: () => now,
      timeZone: config.timeZone || 'Europe/Rome', specialDays,
      backupChannelState: () => createBackup({ root: tempRoot, stateRoot: tempRoot,
        dir: path.join(tempRoot, 'data', 'rewind-backups'), force: true, now: () => now,
        timeZone: config.timeZone || 'Europe/Rome', logger: log }) });
    await channel.init();

    const forecast = { now, hours: 48 };
    const before = await channel.getSchedule(forecast);
    const exceptShows = [...new Set(opts.except)];
    const result = await channel.rewindShows({ shows: opts.shows ?? undefined, exceptShows });
    const after = await channel.getSchedule(forecast);
    const readyByShow = new Set(library.getEpisodes().map(item => item.showId));
    const { enabledShows } = await channel.getPlan();

    const rows = new Set([...enabledShows, ...result.rewoundShows,
      ...before.upcoming.map(item => item.showId).filter(id => SHOWS.some(show => show.id === id))]);
    console.log(`Dry run at ${new Date(now).toISOString()} | state revision ${before.revision} → ${after.revision} | horizon 48h`);
    console.log(`Rewind result: ${JSON.stringify(result)}`);
    console.log('Show | Before | After | Status');
    for (const id of rows) {
      const show = SHOWS.find(item => item.id === id);
      const beforeLabel = showStatus(id, before.upcoming, readyByShow.has(id));
      const afterLabel = showStatus(id, after.upcoming, readyByShow.has(id));
      const status = exceptShows.includes(id) ? 'EXCLUDED' : result.rewoundShows.includes(id) ? 'REWOUND' : 'UNCHANGED';
      console.log(`${show?.title ?? id} [${id}] | ${beforeLabel} | ${afterLabel} | ${status}`);
    }
  } finally {
    await rm(resolvedTemp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(`rewind-shows: ${error.message}`); process.exitCode = 1; });
