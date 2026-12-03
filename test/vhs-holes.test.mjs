import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  byteToTime,
  markDamagedSegments,
  parsePacketPositions,
  rangesToTimeRanges,
  scanZeroRanges,
} from '../lib/vhs-holes.mjs';

test('byteToTime interpolates between surrounding packets', () => {
  const packets = [
    { pts_time: 0, pos: 0 },
    { pts_time: 10, pos: 1000 },
    { pts_time: 20, pos: 2000 },
  ];
  assert.equal(byteToTime(packets, 0), 0);
  assert.equal(byteToTime(packets, 1000), 10);
  assert.equal(byteToTime(packets, 500), 5);
  assert.equal(byteToTime(packets, 1500), 15);
});

test('byteToTime clamps beyond the first and last packet positions', () => {
  const packets = [
    { pts_time: 5, pos: 100 },
    { pts_time: 15, pos: 200 },
  ];
  assert.equal(byteToTime(packets, 0), 5);
  assert.equal(byteToTime(packets, 300), 15);
});

test('byteToTime returns null for empty or non-finite input', () => {
  assert.equal(byteToTime([], 10), null);
  assert.equal(byteToTime(undefined, 10), null);
  assert.equal(byteToTime([{ pts_time: 1, pos: 2 }], NaN), null);
});

test('parsePacketPositions sorts by pos, dedupes and drops junk', () => {
  const packets = parsePacketPositions([
    '10.000000,2000',
    '0.000000,1000',
    'N/A,1500',
    'garbage',
    '5.000000,1000',
  ].join('\n'));
  assert.deepEqual(packets, [
    { pts_time: 0, pos: 1000 },
    { pts_time: 10, pos: 2000 },
  ]);
});

test('rangesToTimeRanges maps byte ranges through the packet map', () => {
  const packets = [
    { pts_time: 0, pos: 0 },
    { pts_time: 100, pos: 1000 },
    { pts_time: 200, pos: 2000 },
  ];
  const ranges = rangesToTimeRanges([
    { start: 250, end: 750 },
    { start: 1000, end: 1000 }, // non-positive span -> dropped
  ], packets);
  assert.deepEqual(ranges, [{ start: 25, end: 75 }]);
});

test('markDamagedSegments flags overlapping segments with a safety margin', () => {
  const segments = [
    { start: 0, end: 10 },
    { start: 10, end: 50 },
    { start: 50, end: 90 },
  ];
  // Hole time range [20, 30], ±3 s margin -> [17, 33].
  const marked = markDamagedSegments(segments, [{ start: 20, end: 30 }], 3);
  assert.equal(marked[0].damaged, undefined);
  assert.equal(marked[1].damaged, true);
  assert.equal(marked[2].damaged, undefined);
});

test('markDamagedSegments keeps shape when there are no holes', () => {
  const segments = [{ start: 0, end: 10 }, { start: 10, end: 20 }];
  assert.deepEqual(markDamagedSegments(segments, [], 3), segments);
});

test('scanZeroRanges finds a contiguous zero run in a synthetic file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vhs-holes-'));
  try {
    const file = path.join(dir, 'sample.bin');
    const chunk = Buffer.alloc(1024 * 1024);
    const data = Buffer.alloc(1024 * 1024, 0xab);
    const fd = openSync(file, 'w');
    writeSync(fd, data);          // 1 MiB non-zero
    writeSync(fd, chunk);         // 1 MiB zero
    writeSync(fd, chunk);         // 1 MiB zero
    writeSync(fd, data);          // 1 MiB non-zero
    closeSync(fd);
    const { size, ranges } = scanZeroRanges(file);
    assert.equal(size, 4 * 1024 * 1024);
    assert.deepEqual(ranges, [{ start: 1024 * 1024, end: 3 * 1024 * 1024, size: 2 * 1024 * 1024 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
