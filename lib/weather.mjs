// Server-side weather for the teletext (Turin). Fetches Open-Meteo, which needs no API
// key, sends nothing but the coordinates + standard query parameters, and caches the
// answer. Failures and timeouts degrade to a polite Russian fallback line.

const TURIN = { latitude: 45.07, longitude: 7.69, timezone: 'Europe/Rome', location: 'Турин' };

const WEATHER_WORDS = new Map([
  [0, 'Ясно'], [1, 'Преимущественно ясно'], [2, 'Переменная облачность'], [3, 'Пасмурно'],
  [45, 'Туман'], [48, 'Изморозь, туман'],
  [51, 'Слабая морось'], [53, 'Морось'], [55, 'Сильная морось'],
  [56, 'Ледяная морось'], [57, 'Ледяная морось'],
  [61, 'Небольшой дождь'], [63, 'Дождь'], [65, 'Сильный дождь'],
  [66, 'Ледяной дождь'], [67, 'Ледяной дождь'],
  [71, 'Небольшой снег'], [73, 'Снег'], [75, 'Сильный снег'],
  [77, 'Снежные зёрна'],
  [80, 'Кратковременный дождь'], [81, 'Ливень'], [82, 'Сильный ливень'],
  [85, 'Кратковременный снег'], [86, 'Снегопад'],
  [95, 'Гроза'], [96, 'Гроза с градом'], [99, 'Гроза с градом'],
]);

export function weatherText(code) {
  if (code === null || code === undefined || code === '') return 'Облачно';
  const key = Number(code);
  if (!Number.isFinite(key)) return 'Облачно';
  return WEATHER_WORDS.get(key) ?? 'Облачно';
}

/** Builds the Open-Meteo URL. Only coordinates, timezone and the requested fields leave the box. */
export function weatherUrl({ latitude, longitude, timezone, days = 3 } = {}) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    `&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=${encodeURIComponent(timezone)}&forecast_days=${days}`;
}

const num = value => (Number.isFinite(Number(value)) ? Math.round(Number(value) * 10) / 10 : null);
const int = value => (Number.isFinite(Number(value)) ? Number(value) : null);

/** Normalizes an Open-Meteo forecast payload into the public teletext DTO. */
export function mapWeather(payload, { location = TURIN.location, timezone = TURIN.timezone } = {}) {
  const current = payload?.current ?? {};
  const daily = payload?.daily ?? {};
  const dates = Array.isArray(daily.time) ? daily.time : [];
  const mins = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min : [];
  const maxs = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max : [];
  const codes = Array.isArray(daily.weather_code) ? daily.weather_code : [];
  const days = [];
  for (let i = 0; i < dates.length && i < 3; i++) {
    days.push({
      date: String(dates[i] ?? ''),
      code: int(codes[i]),
      text: weatherText(codes[i]),
      min: num(mins[i]),
      max: num(maxs[i]),
    });
  }
  const currentCode = int(current.weather_code);
  return {
    available: true,
    location,
    timezone: String(payload?.timezone ?? timezone),
    observedAt: String(current.time ?? ''),
    current: {
      temperature: num(current.temperature_2m),
      feelsLike: num(current.apparent_temperature),
      precipitation: num(current.precipitation),
      wind: num(current.wind_speed_10m),
      code: currentCode,
      text: weatherText(currentCode),
    },
    daily: days,
  };
}

export function createWeather({
  latitude = TURIN.latitude,
  longitude = TURIN.longitude,
  timezone = TURIN.timezone,
  location = TURIN.location,
  fetchImpl = fetch,
  logger,
  now = Date.now,
  cacheMs = 30 * 60 * 1000,
  failureCacheMs = 60 * 1000,
  timeoutMs = 5000,
} = {}) {
  const url = weatherUrl({ latitude, longitude, timezone });
  let cache = null;
  let pending = null;
  let lastWarnAt = -Infinity;

  const fallback = () => ({ available: false, reason: 'unreachable', location, message: 'Нет связи с метеостанцией' });

  function warnOnce(event, error) {
    const at = now();
    if (at - lastWarnAt < 60 * 1000) return;
    lastWarnAt = at;
    logger?.warn?.(event, error instanceof Error ? error : new Error(String(error)));
  }

  async function refresh() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer.unref) timer.unref();
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response.ok) return fallback();
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || !payload.current || typeof payload.current !== 'object') return fallback();
      return mapWeather(payload, { location, timezone });
    } catch (error) {
      warnOnce('weather.fetch.failed', error);
      return fallback();
    } finally {
      clearTimeout(timer);
    }
  }

  async function status() {
    const at = now();
    if (cache && at - cache.at < (cache.value.available ? cacheMs : failureCacheMs)) return cache.value;
    if (pending) return pending;
    pending = (async () => {
      const value = await refresh();
      cache = { at: now(), value };
      return value;
    })().finally(() => { pending = null; });
    return pending;
  }

  return { status };
}
