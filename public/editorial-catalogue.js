let request;
let catalogue = {};

export function loadEditorial() {
  request ??= fetch('/api/editorial', { signal: AbortSignal.timeout(7000) }).then(response => {
    if (!response.ok) throw Error('Редакционный каталог недоступен');
    return response.json();
  }).then(data => (catalogue = data)).catch(() => {
    request = undefined;
    return catalogue;
  });
  return request;
}

export const editorialShow = id => catalogue.shows?.[id];
export const editorialFilm = id => catalogue.films?.[id];
export const artwork = (id, fallback = '/art/' + encodeURIComponent(id) + '.jpg') => catalogue.art?.[id] ?? fallback;

export function showFacts(id) {
  const show = editorialShow(id);
  if (!show) return '';
  const years = [...new Set(show.years)].join('–');
  const blocks = new Set();
  for (const part of catalogue.dayparts ?? []) {
    if (!part.shows?.includes(id)) continue;
    const hour = part.startHour;
    blocks.add(hour < 6 || hour >= 23 ? 'ночью' : hour < 10 ? 'утром' : hour < 18 ? 'днём' : 'вечером');
  }
  const seasons = show.seasons === 1 ? '1 сезон' : show.seasons < 5 ? show.seasons + ' сезона' : show.seasons + ' сезонов';
  return [years, show.country, seasons, show.audioLabel, [...blocks].join(', ')].filter(Boolean).join(' · ');
}
