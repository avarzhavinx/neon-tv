import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { planVhsCuts } from '../scripts/cut-vhs-items.mjs';

const airable = (overrides = {}) => ({
  id: '01-001c', file: 'issue-01.mp4', start: 15, end: 45, duration: 30,
  type: 'music-video', airable: true, ...overrides,
});

test('pure VHS planner selects airable rows and emits deterministic paths and fingerprints', () => {
  const root = path.resolve('sources');
  const out = path.resolve('processed/vhs');
  const rows = [airable(), airable({ id: '01-002', airable: false })];
  const first = planVhsCuts(rows, { sourceRoot: root, outputDir: out, sourceSignatures: { 'issue-01.mp4': '100:25' } });
  const second = planVhsCuts(rows, { sourceRoot: root, outputDir: out, sourceSignatures: { 'issue-01.mp4': '100:25' } });
  assert.equal(first.length, 1);
  assert.equal(first[0].inputFile, path.join(root, 'issue-01.mp4'));
  assert.equal(first[0].outputFile, path.join(out, '01-001c.ts'));
  assert.equal(first[0].fingerprint, second[0].fingerprint);
  assert.match(first[0].fingerprint, /^[a-f0-9]{64}$/);
});

test('VHS planner fingerprint changes with source signature or cut interval', () => {
  const row = [airable()];
  const build = (items, sourceSignature) => planVhsCuts(items, {
    sourceRoot: 'sources', outputDir: 'out', sourceSignatures: { 'issue-01.mp4': sourceSignature },
  })[0].fingerprint;
  const baseline = build(row, '100:25');
  assert.notEqual(build(row, '100:26'), baseline);
  assert.notEqual(build([airable({ end: 46 })], '100:25'), baseline);
});

test('VHS planner skips a completed cut only when both fingerprints match', () => {
  const items = [airable()];
  const [planned] = planVhsCuts(items);
  const output = { size: 5200, mtimeMs: 200 };
  const prior = { ...output, fingerprint: planned.fingerprint, status: 'completed', audioNormalized: true, duration: 30 };
  const rerun = (record = prior, info = output) => planVhsCuts(items, {
    previous: new Map([[planned.id, record]]), outputStats: new Map([[planned.id, info]]),
  })[0].skip;
  assert.equal(rerun(), true);
  assert.equal(rerun({ ...prior, status: 'processing' }), false);
  assert.equal(rerun({ ...prior, fingerprint: 'old' }), false);
  assert.equal(rerun(prior, null), false);
  assert.equal(rerun(prior, { ...output, mtimeMs: 300 }), false);
});

test('VHS planner rejects unsafe names, duplicate IDs and invalid fade intervals', () => {
  assert.throws(() => planVhsCuts([airable({ file: '../outside.mp4' })], { sourceRoot: 'sources', outputDir: 'out' }), /Unsafe source filename/);
  assert.throws(() => planVhsCuts([airable(), airable()], { sourceRoot: 'sources', outputDir: 'out' }), /duplicate airable item ID/);
  assert.throws(() => planVhsCuts([airable({ end: 15.5 })], { sourceRoot: 'sources', outputDir: 'out' }), /Invalid cut interval/);
});
