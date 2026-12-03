import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AudioNormalization, loudnessGain, normalizationFilter, stereoFilter } from '../lib/audio-normalization.mjs';
import { Transcoder, buildFfmpegArgs } from '../lib/transcoder.mjs';

const settings = { enabled: true, targetLufs: -16, truePeak: -1.5 };
const summary = (integrated, peak) => ({ stderr: `Integrated loudness:\n    I: ${integrated} LUFS\nTrue peak:\n    Peak: ${peak} dBFS` });

test('audio filter preserves stereo, duplicates mono and lifts 5.1 dialogue', () => {
  assert.doesNotMatch(stereoFilter({ channels: 2, layout: 'stereo' }), /pan=/);
  assert.match(stereoFilter({ channels: 1, layout: 'mono' }), /pan=stereo\|FL=0\.7071\*c0\|FR=0\.7071\*c0/);
  assert.match(stereoFilter({ channels: 6, layout: '5.1' }), /0\.95\*FC\+0\.45\*BL/);
  assert.match(stereoFilter({ channels: 6, layout: '5.1(side)' }), /0\.95\*FC\+0\.45\*SL/);
  const filter = normalizationFilter({ channels: 6, layout: '5.1(side)', integrated: -39 }, settings);
  assert.match(filter, /ochl=stereo.*volume=15\.00dB,aresample=192000,alimiter=.*level=0:latency=1,aresample=48000$/);
  const args = buildFfmpegArgs({ id: 'media', file: 'source', size: 1, mtime: 1 }, 0, 'out', filter);
  assert.equal(args[args.indexOf('-af') + 1], filter);
});

test('gain targets integrated loudness, caps boost at +15 dB and leaves silence alone', () => {
  assert.equal(loudnessGain(-33, -16), 15);
  assert.equal(loudnessGain(-23, -16), 7);
  assert.equal(loudnessGain(-12, -16), -4);
  assert.equal(loudnessGain(-70, -16), 0);
  assert.equal(loudnessGain(null, -16), 0);
});

test('audio encode cache follows the normalization profile while disabled preserves the prior path', () => {
  const getStamp = config => {
    const t = new Transcoder({ cacheDir: '.', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', audioNormalization: new AudioNormalization(config) });
    return t.sourceStamp({ id: 'media', size: 12, mtime: 45, file: 'source.avi' }, 0);
  };
  assert.equal(getStamp({ ...settings, enabled: false }), '12-45-a0');
  assert.match(getStamp(settings), /^12-45-a0-s0-n[a-f0-9]{12}$/);
  assert.notEqual(getStamp(settings), getStamp({ ...settings, targetLufs: -17 }));
  assert.notEqual(getStamp(settings), getStamp({ ...settings, truePeak: -2 }));
});

test('input measurement deduplicates, persists and follows physical stream and source fingerprint', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-audio-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'loudness.json');
  const first = new AudioNormalization(settings, { file });
  const source = { file: 'movie', size: 30, mtime: 5, index: 1 };
  let calls = 0;
  const run = async (kind, args) => {
    calls++;
    if (kind === 'probe') return { stdout: '{"streams":[{"channels":2,"channel_layout":"stereo"}]}' };
    assert.ok(args.includes('0:a:1') || args.includes('0:a:2'));
    return summary(-20, -3.2);
  };
  const [value, duplicate] = await Promise.all([first.measure(source, run), first.measure(source, run)]);
  assert.deepEqual(value, { integrated: -20, peak: -3.2, channels: 2, layout: 'stereo' });
  assert.deepEqual(value, duplicate);
  assert.equal(calls, 2);
  await first.flush();
  const second = new AudioNormalization({ ...settings, targetLufs: -17 }, { file });
  await second.init();
  assert.deepEqual(await second.measure(source, run), value);
  assert.equal(calls, 2);
  await second.measure({ ...source, index: 2 }, run);
  await second.measure({ ...source, mtime: 6 }, run);
  assert.equal(calls, 6);
  await second.flush();
});

test('checks decoded AAC true peak and repairs an overshoot without re-encoding video', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-audio-peak-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const temp = path.join(dir, 'output.123.partial.mp4');
  await writeFile(temp, 'initial');
  const policy = new AudioNormalization(settings);
  let calls = 0;
  const final = await policy.verifyOutput(temp, async (_kind, args) => {
    calls++;
    if (calls === 1) return summary(-16, -1);
    if (calls === 3) return summary(-17.5, -2.5);
    assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
    assert.equal(args[args.indexOf('-af') + 1], 'volume=-1.50dB');
    await writeFile(args.at(-1), 'corrected');
    return {};
  });
  assert.deepEqual(final, { integrated: -17.5, peak: -2.5 });
  assert.equal(await readFile(temp, 'utf8'), 'corrected');
});

test('the loudness index is bounded and evicts the oldest entries', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neon-audio-bound-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'loudness.json');
  const policy = new AudioNormalization(settings, { file, maxEntries: 2 });
  const run = async (kind, args) => {
    if (kind === 'probe') return { stdout: '{"streams":[{"channels":2,"channel_layout":"stereo"}]}' };
    assert.ok(args.includes('0:a:0'));
    return summary(-20, -3.2);
  };
  for (let i = 0; i < 4; i++) await policy.measure({ file: `movie${i}`, size: 1, mtime: 1, index: 0 }, run);
  await policy.flush();
  const reloaded = new AudioNormalization(settings, { file, maxEntries: 2 });
  await reloaded.init();
  assert.equal(Object.keys(reloaded.entries).length, 2);
});
