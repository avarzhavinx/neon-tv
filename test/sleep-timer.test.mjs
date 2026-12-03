import assert from 'node:assert/strict';
import test from 'node:test';
import { SLEEP_MINUTES, sleepState } from '../public/playback-state.js';

test('sleep timer offers all four durations and fades only before the deadline', () => {
  assert.deepEqual(SLEEP_MINUTES, [15, 30, 60, 90]);
  const end = 900_000;
  assert.deepEqual(sleepState(null, end), { gain: 1, finished: false });
  assert.deepEqual(sleepState(end, end - 8001), { gain: 1, finished: false });
  assert.deepEqual(sleepState(end, end - 4000), { gain: .5, finished: false });
  assert.deepEqual(sleepState(end, end), { gain: 0, finished: true });
  assert.deepEqual(sleepState(end, end + 60_000), { gain: 0, finished: true });
});
