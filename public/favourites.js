export const FAVOURITE_KEY = 'neon-tv:favourites';
let sessionFavourites = null;

export function readFavourites() {
  if (sessionFavourites) return new Set(sessionFavourites);
  try {
    const ids = JSON.parse(localStorage.getItem(FAVOURITE_KEY) || '[]');
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.trim()) : []);
  } catch {
    return new Set();
  }
}

export function toggleFavourite(showId) {
  const ids = readFavourites();
  if (ids.has(showId)) ids.delete(showId);
  else ids.add(showId);
  try {
    localStorage.setItem(FAVOURITE_KEY, JSON.stringify([...ids]));
    sessionFavourites = null;
  } catch {
    // Keep stars usable across pages in this tab when storage is unavailable.
    sessionFavourites = ids;
  }
  window.dispatchEvent(new Event('neon:favourites-changed'));
  return ids;
}
