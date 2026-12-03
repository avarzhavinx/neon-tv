import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { reconcileKeyed, describeApiError, describeMetrics, fetchJsonCached, escapeText, formatClock, formatDuration } from '../public/view-scope.js';
import { broadcastPhase } from '../public/playback-state.js';

function fakeNode(name) {
  return { name, parent: null, remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }, get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; } };
}
function fakeContainer() {
  const c = { children: [], get firstChild() { return this.children[0] ?? null; }, insertBefore(node, ref) { node.remove(); const i = ref ? this.children.indexOf(ref) : this.children.length; this.children.splice(i < 0 ? this.children.length : i, 0, node); node.parent = this; } };
  return c;
}

test('keyed update reuses row elements across repeated updates (focus survives SSE)', () => {
  const container = fakeContainer();
  const entries = new Map();
  let created = 0;
  const create = job => { created++; return { el: fakeNode(job.id), retry: { focused: true } }; };
  const update = (entry, job) => { entry.status = job.status; };
  const keyOf = job => `${job.id}:${job.track}`;
  const jobs = [{ id: 'a', track: 0, status: 'error' }, { id: 'b', track: 0, status: 'queued' }];
  reconcileKeyed(container, entries, jobs, keyOf, create, update);
  const first = entries.get('a:0');
  for (let i = 0; i < 3; i++) reconcileKeyed(container, entries, jobs.map(j => ({ ...j, progress: i })), keyOf, create, update);
  assert.equal(created, 2);
  assert.equal(entries.get('a:0'), first);
  assert.equal(first.retry.focused, true);
  reconcileKeyed(container, entries, [jobs[1], { id: 'c', track: 1, status: 'queued' }], keyOf, create, update);
  assert.deepEqual(container.children.map(n => n.name), ['b', 'c']);
  assert.equal(entries.has('a:0'), false);
});

test('API error codes map to distinct user messages', () => {
  assert.equal(describeApiError(409, { code: 'REAPPROVAL_REQUIRED' }).text, 'Требуется повторное одобрение');
  assert.equal(describeApiError(409, { code: 'REAPPROVAL_REQUIRED' }).kind, 'reapproval');
  assert.equal(describeApiError(500, { code: 'STORAGE_ERROR' }).kind, 'storage');
  assert.equal(describeApiError(400, { error: 'x' }).text, 'x');
});

test('transcoder metrics are summarised and tolerate absence', () => {
  assert.equal(describeMetrics(undefined), null);
  const m = describeMetrics({ cacheHits: 3, cacheMisses: 1, encodes: 2, queueWaitMsTotal: 4000, encodeMsTotal: 10000 });
  assert.equal(m.hitRate, 75);
  assert.equal(m.queueWaitSec, 2);
  assert.equal(m.encodeSec, 5);
  assert.equal(describeMetrics({}).hitRate, null);
});

test('ETag fetch sends If-None-Match and handles 200 and 304', async () => {
  const seen = [];
  const responses = [
    { status: 200, ok: true, headers: { get: () => '"v1"' }, json: async () => ({ n: 1 }) },
    { status: 304, ok: false, headers: { get: () => null }, json: async () => { throw new Error('no body'); } },
  ];
  const fetchImpl = async (url, init) => { seen.push(init.headers['If-None-Match']); return responses.shift(); };
  const cache = {};
  assert.deepEqual(await fetchJsonCached('/x', cache, {}, fetchImpl), { n: 1 });
  assert.deepEqual(await fetchJsonCached('/x', cache, {}, fetchImpl), { n: 1 });
  assert.deepEqual(seen, [undefined, '"v1"']);
});

test('shared formatters', () => {
  assert.equal(escapeText('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatClock('not a date'), '--:--');
  assert.match(formatClock(Date.UTC(2026, 0, 1, 12, 0), 'UTC'), /12:00/);
});

test('current:null with a future next start is a bumper phase (interlude), not a broken player', () => {
  assert.equal(broadcastPhase(null, { start: 2000 }, 1000), 'bumper');
});

test('no current page loads the deprecated app.js, and it is marked deprecated', () => {
  for (const file of readdirSync(new URL('../public/', import.meta.url)).filter(f => f.endsWith('.html'))) {
    assert.doesNotMatch(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'), /app\.js/, file);
  }
  for (const file of ['portal.js', 'player.js', 'home.js']) {
    assert.doesNotMatch(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'), /['"]\/?\.?\/?app\.js/, file);
  }
  assert.match(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').slice(0, 400), /DEPRECATED/);
});

test('control panel exposes disk-unavailable, metrics and live regions', () => {
  const html = readFileSync(new URL('../public/control.html', import.meta.url), 'utf8');
  for (const id of ['disk-alert', 'disk-retry', 'metrics', 'jobs-empty']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /id="message" role="status"/);
  const player = readFileSync(new URL('../public/player.js', import.meta.url), 'utf8');
  assert.match(player, /id="tv-status" role="status" aria-live="polite"/);
  assert.match(player, /Эфир продолжится в/);
});
