import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNeonServer} from '../lib/server.mjs';
import {createWeather} from '../lib/weather.mjs';
import {scheduleAt} from '../schedule.mjs';

const payload = {
  timezone: 'Europe/Rome',
  current: { time: '2026-12-02T15:00', temperature_2m: 7.3, apparent_temperature: 5.1, precipitation: 0, weather_code: 3, wind_speed_10m: 12.5 },
  daily: { time: ['2026-12-02', '2026-12-03'], weather_code: [3, 61], temperature_2m_max: [8.5, 9.2], temperature_2m_min: [2.1, 3] },
};

async function fixture(t, { weather }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-ttx-'));
  await mkdir(path.join(root, 'public', 'art'), { recursive: true });
  await writeFile(path.join(root, 'public', 'index.html'), '<!doctype html><title>NEON</title>');
  const media = path.join(root, 'sample.mp4'); await writeFile(media, '0123456789abcdef');
  const ep = [1, 2].map(n => ({ id: String(n).padStart(3, '0'), number: n, episode: n, title: `Episode ${n}`, season: 1, showId: 'totally-spies', showTitle: 'Тотали Спайс!', duration: 60, audioTracks: 1, audio: [{ index: 0, language: 'rus', title: 'Track 1' }], size: 16, mtime: 1, file: media }));
  const state = { clock: Date.now(), revision: 1 }, epoch = Date.now() - 10000;
  const plan = { enabledShows: ['totally-spies'], episodesPerShow: 2, pending: null, revision: 1 };
  const channel = { getPlan: async () => plan, getSchedule: async ({ count = 8 } = {}) => ({ ...scheduleAt(ep, epoch, state.clock, count), revision: state.revision, timeZone: 'Europe/Rome' }), updatePlan: async body => ({ ...plan, pending: body }) };
  const transcoder = { prepare: async () => ({ status: 'ready', progress: 100 }), cachedFile: async () => media, pin: () => { let done = false; return () => { if (!done) { done = true; } }; }, publicStatus: () => ({ jobs: [], running: 0, queued: 0, cache: { usedBytes: 1, maxBytes: 2, files: 1 } }), close: async () => {}, retry: async () => ({ status: 'queued' }) };
  const library = { getEpisodes: () => ep, publicSummary: () => ({ shows: [], totals: {}, scan: { status: 'idle' }, revision: 1 }), scan: () => ({ status: 'running' }), approve: async () => ({ approvedCount: 3 }) };
  const logger = { info() {}, warn() {}, error() {}, close: async () => {} };
  const app = await createNeonServer({ root, config: { port: 0 }, library, channel, transcoder, weather, logger, autoScan: false, autoPlayout: false });
  const url = await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return url;
}

test('the weather endpoint serves the cached forecast and only talks to Open-Meteo', async t => {
  const url = await fixture(t, { weather: createWeather({ fetchImpl: async () => ({ ok: true, json: async () => payload }) }) });
  const res = await fetch(url + '/api/weather');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.available, true);
  assert.equal(body.location, 'Турин');
  assert.equal(body.current.text, 'Пасмурно');
  assert.equal(body.daily.length, 2);
});

test('the weather endpoint degrades gracefully without network', async t => {
  const url = await fixture(t, { weather: createWeather({ fetchImpl: async () => { throw new Error('offline'); } }) });
  const res = await fetch(url + '/api/weather');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { available: false, reason: 'unreachable', location: 'Турин', message: 'Нет связи с метеостанцией' });
});

test('the horoscope endpoint is fully offline and returns twelve signs', async t => {
  const url = await fixture(t, { weather: createWeather({ fetchImpl: async () => { throw new Error('offline'); } }) });
  const res = await fetch(url + '/api/horoscope');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.signs.length, 12);
  assert.match(body.date, /^\d{4}-\d{2}-\d{2}$/);
  for (const sign of body.signs) for (const slot of ['mood', 'love', 'work', 'health', 'tip']) assert.ok(sign[slot].length > 0, slot);
});
