import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AiringLog, AIRING_LOG_KEEP_DAYS, isAiring } from '../lib/airing-log.mjs';

const DAY_MS = 86_400_000;

function airing(id, start, end = start + 1000) {
  return { id, showId: 'show-a', season: 1, episode: 1, start, end };
}

async function fixture(t, now = () => Date.now()) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-airing-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'data', 'airings.jsonl');
  return { file, now };
}

test('record appends aired items and serves them in chronological order', async t => {
  const { file } = await fixture(t, () => 1000);
  const log = new AiringLog({ file, now: () => 1000, logger: { warn() {} } });
  await log.init();
  assert.equal(await log.record(airing('a', 100, 200)), true);
  assert.equal(await log.record(airing('b', 300, 400)), true);
  assert.deepEqual(log.airings(1000).map(item => item.id), ['a', 'b']);
  assert.deepEqual(log.between(250, 500).map(item => item.id), ['b']);
});

test('record is idempotent for an unchanged start and rejects future or malformed items', async t => {
  const { file } = await fixture(t, () => 500);
  const log = new AiringLog({ file, now: () => 500, logger: { warn() {} } });
  await log.init();
  assert.equal(await log.record(airing('a', 100, 200)), true);
  assert.equal(await log.record(airing('a', 100, 200)), false);
  assert.equal(await log.record(airing('future', 600, 700)), false);
  assert.equal(await log.record({ id: 'bad', showId: 'x', start: 100 }), false);
  assert.equal(await log.record(null), false);
  assert.deepEqual(log.airings(500).map(item => item.id), ['a']);
});

test('the log is bounded to the keep window and survives a restart', async t => {
  let current = 3 * DAY_MS;
  const { file } = await fixture(t, () => current);
  const make = () => new AiringLog({ file, now: () => current, keepDays: 2, logger: { warn() {} } });
  const log = await make().init();
  await log.record(airing('old', 1000, 2000));
  await log.record(airing('kept', DAY_MS, DAY_MS + 1000));
  assert.deepEqual(log.airings(current).map(item => item.id), ['kept']);
  const restarted = await make().init();
  assert.deepEqual(restarted.airings(current).map(item => item.id), ['kept']);
  const raw = await readFile(file, 'utf8');
  assert.match(raw, /"kept"/);
  assert.doesNotMatch(raw, /"old"/);
});

test('importMany seeds from persisted history without duplicating and drops out-of-window items', async t => {
  let current = 10 * DAY_MS;
  const { file } = await fixture(t, () => current);
  const log = new AiringLog({ file, now: () => current, keepDays: 2, logger: { warn() {} } });
  await log.init();
  await log.importMany([
    airing('ancient', 1000, 2000),
    airing('recent', 9 * DAY_MS, 9 * DAY_MS + 1000),
    airing('now', 9 * DAY_MS + 2000, 9 * DAY_MS + 3000),
  ]);
  assert.deepEqual(log.airings(current).map(item => item.id), ['recent', 'now']);
  assert.equal(await log.importMany([airing('now', 9 * DAY_MS + 2000)]), false);
});

test('isAiring accepts only well-formed aired items', () => {
  assert.equal(isAiring(airing('a', 1, 2)), true);
  assert.equal(isAiring({ id: 'a', showId: 's', start: 2, end: 1 }), false);
  assert.equal(isAiring({ id: 'a', showId: 's', start: 1 }), false);
  assert.equal(isAiring(null), false);
});

test('AIRING_LOG_KEEP_DAYS covers the 14-day archive lookback', () => {
  assert.ok(AIRING_LOG_KEEP_DAYS >= 14);
});
