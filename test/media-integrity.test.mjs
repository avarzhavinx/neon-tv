import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntegrityResult } from '../qa/media-integrity-classify.mjs';

test('known decode error within the final five seconds is a warning', () => {
  const result = classifyIntegrityResult({
    status: 'damaged',
    error: 'Error while decoding stream #0:1: Invalid data found when processing input',
    atSeconds: 1795,
    durationSeconds: 1800,
  });

  assert.equal(result.status, 'warning');
  assert.equal(result.error.includes('Error while decoding'), true);
});

test('incomplete AC3 frame at a known EOF position is a warning', () => {
  const result = classifyIntegrityResult({
    status: 'damaged',
    error: '[ac3 @ 0x1] incomplete frame',
    atSeconds: 3217,
    durationSeconds: 3217.4,
  });

  assert.equal(result.status, 'warning');
});

test('missing audio header at a known EOF position is a warning', () => {
  const result = classifyIntegrityResult({
    status: 'damaged',
    error: '[mp3float @ 0x1] Header missing',
    atSeconds: 2594,
    durationSeconds: 2595.55,
  });

  assert.equal(result.status, 'warning');
});

test('decode error before the final five seconds remains damage', () => {
  const result = classifyIntegrityResult({
    status: 'damaged',
    error: 'Error while decoding stream #0:1: Invalid data found when processing input',
    atSeconds: 1794,
    durationSeconds: 1800,
  });

  assert.equal(result.status, 'damaged');
});

test('unknown position or non-decode error remains damage', () => {
  for (const result of [
    { status: 'damaged', error: 'Error while decoding stream #0:1', durationSeconds: 1800 },
    { status: 'damaged', error: 'incomplete frame', atSeconds: 0, durationSeconds: 0 },
    { status: 'damaged', error: 'moov atom not found', atSeconds: 1799, durationSeconds: 1800 },
  ]) {
    assert.equal(classifyIntegrityResult(result).status, 'damaged');
  }
});
