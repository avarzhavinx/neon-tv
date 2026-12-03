import test from 'node:test';
import assert from 'node:assert/strict';
import { createWeather, mapWeather, weatherText, weatherUrl } from '../lib/weather.mjs';

function response({ ok = true, json } = {}) {
  return { ok, json: async () => json };
}

function scriptedFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const handler = handlers.shift();
    if (!handler) throw new Error('unexpected fetch: ' + url);
    return typeof handler === 'function' ? handler({ url, init }) : handler;
  };
  return { calls, fetchImpl };
}

const payload = {
  timezone: 'Europe/Rome',
  current: { time: '2026-12-02T15:00', temperature_2m: 7.3, apparent_temperature: 5.1, precipitation: 0.0, weather_code: 3, wind_speed_10m: 12.5 },
  daily: {
    time: ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
    weather_code: [3, 61, 61, 0],
    temperature_2m_max: [8.5, 9.2, 8.0, 10.0],
    temperature_2m_min: [2.1, 3.0, 2.5, 4.0],
  },
};

test('weather codes map to Russian words, with a cloudy fallback', () => {
  assert.equal(weatherText(0), 'Ясно');
  assert.equal(weatherText(3), 'Пасмурно');
  assert.equal(weatherText(61), 'Небольшой дождь');
  assert.equal(weatherText(63), 'Дождь');
  assert.equal(weatherText(95), 'Гроза');
  assert.equal(weatherText(999), 'Облачно');
  assert.equal(weatherText(undefined), 'Облачно');
  assert.equal(weatherText(null), 'Облачно');
  assert.equal(weatherText(''), 'Облачно');
});

test('the request URL carries only coordinates, timezone and field names', () => {
  const url = weatherUrl({ latitude: 45.07, longitude: 7.69, timezone: 'Europe/Rome' });
  assert.match(url, /latitude=45\.07/);
  assert.match(url, /longitude=7\.69/);
  assert.match(url, /timezone=Europe%2FRome/);
  assert.match(url, /current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m/);
  assert.doesNotMatch(url, /key|token|secret|city|name/i);
});

test('mapWeather normalizes a full forecast and trims to three days', () => {
  assert.deepEqual(mapWeather(payload), {
    available: true,
    location: 'Турин',
    timezone: 'Europe/Rome',
    observedAt: '2026-12-02T15:00',
    current: { temperature: 7.3, feelsLike: 5.1, precipitation: 0, wind: 12.5, code: 3, text: 'Пасмурно' },
    daily: [
      { date: '2026-12-02', code: 3, text: 'Пасмурно', min: 2.1, max: 8.5 },
      { date: '2026-12-03', code: 61, text: 'Небольшой дождь', min: 3, max: 9.2 },
      { date: '2026-12-04', code: 61, text: 'Небольшой дождь', min: 2.5, max: 8 },
    ],
  });
});

test('mapWeather tolerates missing numbers and returns null instead of NaN', () => {
  const sparse = mapWeather({ current: {}, daily: { time: ['2026-12-02'] } });
  assert.equal(sparse.available, true);
  assert.equal(sparse.current.temperature, null);
  assert.equal(sparse.current.code, null);
  assert.equal(sparse.current.text, 'Облачно');
  assert.equal(sparse.daily[0].min, null);
  assert.equal(sparse.daily[0].max, null);
});

test('returns the meteorology fallback and warns when the fetch rejects', async () => {
  const warns = [];
  let clock = 0;
  const weather = createWeather({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, logger: { warn: event => warns.push(event) }, now: () => clock });
  assert.deepEqual(await weather.status(), { available: false, reason: 'unreachable', location: 'Турин', message: 'Нет связи с метеостанцией' });
  assert.equal(warns.length, 1);
  await weather.status();
  assert.equal(warns.length, 1, 'a cached failure does not warn again within the interval');
  clock += 61 * 1000;
  await weather.status();
  assert.equal(warns.length, 2);
});

test('returns the fallback when Open-Meteo answers a non-ok status', async () => {
  const { fetchImpl } = scriptedFetch([response({ ok: false, json: 'nope' })]);
  const weather = createWeather({ fetchImpl });
  assert.deepEqual(await weather.status(), { available: false, reason: 'unreachable', location: 'Турин', message: 'Нет связи с метеостанцией' });
});

test('returns the fallback when the payload is malformed', async () => {
  for (const bad of [null, {}, { current: 'x' }, 'nope']) {
    const { fetchImpl } = scriptedFetch([response({ json: bad })]);
    const result = await createWeather({ fetchImpl }).status();
    assert.equal(result.available, false);
  }
});

test('aborts a hanging request after the timeout and degrades gracefully', async () => {
  let signalSeen = null;
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    signalSeen = init.signal;
    init.signal.addEventListener('abort', () => reject(new Error('Aborted')));
  });
  const weather = createWeather({ fetchImpl, timeoutMs: 15 });
  const result = await weather.status();
  assert.equal(result.available, false);
  assert.equal(result.message, 'Нет связи с метеостанцией');
  assert.ok(signalSeen instanceof AbortSignal);
});

test('caches a successful forecast for 30 minutes', async () => {
  let calls = 0, clock = 0;
  const fetchImpl = async () => { calls++; return response({ json: payload }); };
  const weather = createWeather({ fetchImpl, now: () => clock });
  assert.equal((await weather.status()).available, true);
  assert.equal((await weather.status()).available, true);
  assert.equal(calls, 1);
  clock += 29 * 60 * 1000; await weather.status(); assert.equal(calls, 1);
  clock += 60 * 1000; await weather.status(); assert.equal(calls, 2);
});

test('caches a failure only briefly so the UI recovers quickly', async () => {
  let calls = 0, clock = 0;
  const fetchImpl = async () => { calls++; throw new Error('boom'); };
  const weather = createWeather({ fetchImpl, now: () => clock });
  await weather.status(); await weather.status();
  assert.equal(calls, 1);
  clock += 60 * 1000; await weather.status(); assert.equal(calls, 2);
});

test('coalesces concurrent refreshes into a single fetch', async () => {
  let calls = 0;
  let release;
  const fetchImpl = () => {
    calls++;
    return new Promise(resolve => { release = () => resolve(response({ json: payload })); });
  };
  const weather = createWeather({ fetchImpl });
  const first = weather.status();
  const second = weather.status();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.available, true);
  assert.equal(b.available, true);
});
