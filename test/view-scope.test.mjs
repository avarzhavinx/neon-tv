import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewScope } from '../public/view-scope.js';

test('dispose removes scoped listeners and is idempotent', () => {
  const target = new EventTarget();
  const scope = createViewScope(target);
  let calls = 0;
  scope.listen(target, 'update', () => calls++);

  target.dispatchEvent(new Event('update'));
  assert.equal(calls, 1);
  scope.dispose();
  scope.dispose();
  target.dispatchEvent(new Event('update'));

  assert.equal(calls, 1);
  assert.equal(scope.disposed, true);
  assert.equal(scope.signal.aborted, true);
});

test('dispose cancels view timers and rejects new fetches', async () => {
  const scope = createViewScope(new EventTarget());
  let calls = 0;
  scope.timeout(() => calls++, 15);
  scope.interval(() => calls++, 5);
  scope.dispose();
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(calls, 0);
  await assert.rejects(scope.fetch('/not-requested'), { name: 'AbortError' });
});

test('a newer keyed request aborts its predecessor', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_input, { signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  const scope = createViewScope(new EventTarget());
  try {
    const previous = scope.fetchLatest('catalogue', '/first');
    const current = scope.fetchLatest('catalogue', '/second');
    await assert.rejects(previous, { name: 'AbortError' });
    scope.dispose();
    await assert.rejects(current, { name: 'AbortError' });
  } finally {
    scope.dispose();
    globalThis.fetch = originalFetch;
  }
});
