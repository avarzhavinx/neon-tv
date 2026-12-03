function identity(item) {
  if (item.kind === 'film') return 'film/' + (item.filmId ?? item.showId);
  const number = item.episode ?? item.number;
  return [item.showId, item.season ?? 1, number ?? item.id].join('/');
}

export class AiringHistory {
  constructor(saved = {}) {
    this.first = new Map(Object.entries(saved ?? {}).filter(([, start]) => Number.isFinite(start)));
  }

  record(item, now) {
    if (!item?.showId || !Number.isFinite(item.start) || item.start > now) return false;
    const key = identity(item);
    const existing = this.first.get(key);
    if (existing !== undefined && existing <= item.start) return false;
    this.first.set(key, item.start);
    return true;
  }

  firstAiredAt(item) {
    if (!item?.showId) return undefined;
    return this.first.get(identity(item));
  }

  annotate(current, upcoming) {
    const firstInForecast = new Set();
    const label = item => {
      if (!item) return item;
      const key = identity(item);
      const first = this.first.get(key);
      const premiere = first === undefined ? !firstInForecast.has(key) : first === item.start;
      firstInForecast.add(key);
      return { ...item, premiere };
    };
    return { current: label(current), upcoming: upcoming.map(label) };
  }

  toJSON() {
    return Object.fromEntries(this.first);
  }
}
