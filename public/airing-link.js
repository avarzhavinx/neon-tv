export function airingAnchor(episode) {
  return Number.isFinite(episode?.start) ? 'air-' + Math.trunc(episode.start) : '';
}

const calendars = new Map();
export function channelDateKey(time, timeZone = 'Europe/Rome') {
  if (!calendars.has(timeZone)) {
    calendars.set(timeZone, new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'gregory', numberingSystem: 'latn',
    }));
  }
  return calendars.get(timeZone).format(time);
}

export function guideAiringUrl(episode, timeZone = 'Europe/Rome') {
  const params = new URLSearchParams();
  if (episode?.showId) params.set('show', episode.showId);
  const anchor = airingAnchor(episode);
  if (anchor) params.set('date', channelDateKey(episode.start, timeZone));
  return '/programme' + (params.size ? '?' + params : '') + (anchor ? '#' + anchor : '');
}
