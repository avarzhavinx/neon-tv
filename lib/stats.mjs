const WEEK_MS = 7 * 86_400_000;

function asNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function hoursOf(item) {
  const duration = asNumber(item?.duration);
  if (duration > 0) return duration / 3600;
  const start = asNumber(item?.start);
  const end = asNumber(item?.end);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return (end - start) / 3_600_000;
  return 0;
}

function episodeOrderKey(item) {
  const season = asNumber(item?.season);
  const number = asNumber(item?.episode ?? item?.number);
  return [Number.isFinite(season) ? season : 0, Number.isFinite(number) ? number : 0];
}

function identity(item) {
  if (item.kind === 'film') return 'film/' + (item.filmId ?? item.showId);
  return [item.showId, item.season ?? 1, item.episode ?? item.number ?? item.id].join('/');
}

function byHoursDesc(a, b) {
  return b.hours - a.hours || b.airings - a.airings || a.title.localeCompare(b.title, 'ru');
}

function longestMarathon(items) {
  let best = null;
  let run = null;
  for (const item of items) {
    if (item.kind !== 'film' && run && run.showId === item.showId) {
      run.count += 1;
      run.end = item.end;
      run.hours += hoursOf(item);
    } else {
      run = item.kind !== 'film'
        ? { showId: item.showId, title: item.showTitle ?? item.showId, count: 1, start: item.start, end: item.end, hours: hoursOf(item) }
        : null;
    }
    if (run && (!best || run.count > best.count)) best = { ...run };
  }
  return best;
}

function distinctInCurrentCircle(airedItems) {
  const current = new Set();
  let previous = null;
  for (const item of airedItems) {
    const key = episodeOrderKey(item);
    const cmp = previous === null ? 1 : (key[0] - previous[0]) || (key[1] - previous[1]);
    if (previous !== null && cmp <= 0) current.clear();
    current.add(item.id);
    previous = key;
  }
  return current.size;
}

function airingAt(items, at) {
  return items.find(item => asNumber(item.start) <= at && asNumber(item.end) > at) ?? null;
}

/**
 * Build a broadcast-statistics snapshot from an airing history plus the ready
 * episode lists of the enabled shows. Pure: no I/O, no global state.
 */
export function computeStats(airings = [], {
  now = Date.now(),
  timeZone = 'Europe/Rome',
  weekMs = WEEK_MS,
  enabledShows = [],
  episodesByShow = new Map(),
  topCount = 10,
  firstAiredAt = null,
} = {}) {
  const items = (Array.isArray(airings) ? airings : [])
    .filter(item => item && typeof item.showId === 'string' && Number.isFinite(asNumber(item.start)) && asNumber(item.start) <= now)
    .sort((a, b) => asNumber(a.start) - asNumber(b.start));
  const weekStart = now - weekMs;

  const seen = new Set();
  let premieres = 0;
  let repeats = 0;
  let weekPremieres = 0;
  let weekRepeats = 0;

  const hoursByShow = new Map();
  const weekHoursByShow = new Map();
  const filmCounts = new Map();
  const byShow = new Map();

  for (const item of items) {
    const key = identity(item);
    let premiere;
    if (typeof firstAiredAt === 'function') {
      const first = firstAiredAt(item);
      premiere = first === undefined ? !seen.has(key) : first === item.start;
    } else {
      premiere = !seen.has(key);
    }
    seen.add(key);
    if (premiere) premieres += 1; else repeats += 1;
    const inWeek = asNumber(item.start) >= weekStart;
    if (inWeek) { if (premiere) weekPremieres += 1; else weekRepeats += 1; }

    const hours = hoursOf(item);
    if (item.kind === 'film') {
      const filmId = item.filmId ?? item.showId;
      const record = filmCounts.get(filmId) ?? { filmId, title: item.title ?? item.showTitle ?? filmId, airings: 0, hours: 0 };
      record.airings += 1;
      record.hours += hours;
      filmCounts.set(filmId, record);
      continue;
    }
    const record = hoursByShow.get(item.showId) ?? { showId: item.showId, title: item.showTitle ?? item.showId, hours: 0, airings: 0 };
    record.hours += hours;
    record.airings += 1;
    hoursByShow.set(item.showId, record);
    const list = byShow.get(item.showId) ?? [];
    list.push(item);
    byShow.set(item.showId, list);
    if (inWeek) {
      const weekRecord = weekHoursByShow.get(item.showId) ?? { showId: item.showId, title: item.showTitle ?? item.showId, hours: 0, airings: 0 };
      weekRecord.hours += hours;
      weekRecord.airings += 1;
      weekHoursByShow.set(item.showId, weekRecord);
    }
  }

  const allShows = [...hoursByShow.values()].sort(byHoursDesc);
  const weekShows = [...weekHoursByShow.values()].sort(byHoursDesc);

  const rotationProgress = (Array.isArray(enabledShows) ? enabledShows : [])
    .map(showId => {
      const total = (episodesByShow?.get?.(showId) ?? []).length;
      if (!total) return null;
      const airedItems = (byShow.get(showId) ?? []).sort((a, b) => asNumber(a.start) - asNumber(b.start));
      const aired = distinctInCurrentCircle(airedItems);
      const title = hoursByShow.get(showId)?.title ?? airedItems[0]?.showTitle ?? showId;
      return { showId, title, aired, total, remaining: Math.max(0, total - aired) };
    })
    .filter(Boolean)
    .sort((a, b) => b.total - a.total || a.title.localeCompare(b.title, 'ru'));

  const total = items.length;
  return {
    now,
    timeZone,
    totalAirings: total,
    premieres,
    repeats,
    premiereRatio: total ? premieres / total : null,
    weekPremieres,
    weekRepeats,
    hoursByShow: allShows,
    weekHoursByShow: weekShows,
    topShows: allShows.slice(0, Math.max(0, topCount)),
    longestMarathon: longestMarathon(items),
    rotationProgress,
    films: {
      count: items.filter(item => item.kind === 'film').length,
      films: [...filmCounts.values()].sort((a, b) => b.airings - a.airings || a.title.localeCompare(b.title, 'ru')),
    },
    onThisDay: airingAt(items, now - 7 * 86_400_000),
  };
}
