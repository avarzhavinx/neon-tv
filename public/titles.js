import { getShowDetails } from './show-data.js';

const RELEASE_START = /\b(?:WEB[\s._-]*DLRip|WEB[\s._-]*DL|WEBRip|SATRip|DVDRip|DVDRemux|BDRip|Blu[\s._-]*Ray|HDRip|XviD|x264|x265|AVC|HEVC|AMZN|NF|DDP\d*|H\.?264|VQ|\d{3,4}p)\b|\brip\s+by\b/i;
const RELEASE_LABELS = /(?<![\p{L}\p{N}])(?:Subs|Rus|Eng|Jpn)(?![\p{L}\p{N}])/giu;
const EPISODE_CODE = /(?<![\p{L}\p{N}])(?:S\d{1,2}E(\d{1,3})|\d{1,2}X(\d{1,3}))(?![\p{L}\p{N}])/giu;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function showPrefixes(episode) {
  const details = episode.showId ? getShowDetails(episode.showId) : null;
  const names = [episode.showTitle, details?.label, ...(details?.aliases || [])]
    .filter(value => typeof value === 'string' && value.trim());
  return names.slice().sort((a, b) => b.length - a.length);
}

function stripShowPrefix(title, prefixes) {
  for (const prefix of prefixes) {
    const words = prefix.trim().split(/[\s._-]+/).filter(Boolean).map(escapeRegExp);
    if (!words.length) continue;
    const pattern = new RegExp(`^\\s*${words.join('[\\s._-]+')}(?=$|[\\s._,:;!?()[\\]{}-])`, 'i');
    const next = title.replace(pattern, ' ');
    if (next !== title) return next;
  }
  return title;
}

// Clean only the display value. Callers should keep episode.title intact for search.
export function displayTitle(episode = {}) {
  const suppliedTitle = episode.holiday?.title;
  const knownTitle = typeof suppliedTitle === 'string' ? suppliedTitle.trim() : '';
  if (knownTitle) return knownTitle;
  const original = String(episode.title ?? '').replace(/_/g, ' ');
  const episodeMatch = original.matchAll(EPISODE_CODE).next().value;
  let title = original.replace(EPISODE_CODE, ' ');

  // Strip show names after episode codes, accepting filename separators and colons.
  title = stripShowPrefix(title, showPrefixes(episode));

  // A strong release marker starts a technical tail. Truncate it so country tags in
  // that tail (for example "Russia") cannot erase legitimate episode titles.
  const releaseTail = title.match(RELEASE_START);
  if (releaseTail?.index !== undefined) title = title.slice(0, releaseTail.index);

  title = title
    .replace(/^\s*(?:[RS]\s*)?(?:serija|series)\s*(?:iz|of)?\s*\d*\s*$/i, ' ')
    .replace(/\b\d+\s*[x\u00d7]\s*(?:Rus|Russia|Russian|Eng|Jpn)\b/gi, ' ')
    .replace(RELEASE_LABELS, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/[()[\]{}]/g, ' ')
    .replace(/\b(?:Russia|Russian)\b(?=[\s\-,:;]*$)/i, ' ')
    .replace(/^[\s\-,:;!?]+|[\s\-,:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (/^(?:episode|ep)\s*\d+$/i.test(title)) title = '';
  // Punctuation-only residue is never a useful episode title.
  if (!/[\p{L}\p{N}]/u.test(title)) title = '';

  const explicitNumber = episode.episode ?? episode.number;
  const number = explicitNumber ?? (episodeMatch ? Number(episodeMatch[1] ?? episodeMatch[2]) : episode.id);
  return title || (number == null ? 'Серия' : `Серия ${number}`);
}

export function cleanEmbeddedTitle(episode, value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 240) return '';
  const title = displayTitle({ ...episode, title: value, holiday: undefined });
  const placeholder = /^(?:(?:episode|ep|serija|серия|season|сезон)\s*\d*|untitled|no title|без названия|main video|video|default|\d+)$/i;
  return placeholder.test(title) ? '' : title;
}

export function displayShowTitle(episode = {}) {
  if (episode.kind === 'film') return String(episode.title || episode.showTitle || 'Фильм').trim();
  const details = episode.showId ? getShowDetails(episode.showId) : null;
  return details?.label || episode.showTitle || episode.showId || 'Передача';
}

export function displayEpisodeName(episode = {}) {
  if (episode.kind === 'film') return '';
  const episodeTitle = displayTitle(episode);
  const named = episodeTitle && !/^(?:эпизод|выпуск|серия)\s*\d*$/i.test(episodeTitle);
  return named ? `«${episodeTitle}»` : '';
}

/** Episode-specific line shared by guides, now/next cards and the bumper. */
export function displayEpisodeLabel(episode = {}) {
  if (episode.kind === 'film') return '';
  const season = Number(episode.season);
  const sequence = Number(episode.episode ?? episode.number);
  const seasonCode = Number.isInteger(season) && season > 0 ? `S${String(season).padStart(2, '0')}` : '';
  const code = Number.isInteger(sequence) && sequence > 0 ? `${seasonCode}E${String(sequence).padStart(2, '0')}` : '';
  return [code, displayEpisodeName(episode)].filter(Boolean).join(' ');
}

/** Canonical single-line on-air label for tickers and teletext. */
export function displayAiringTitle(episode = {}) {
  const show = displayShowTitle(episode);
  const label = displayEpisodeLabel(episode);
  return label ? `${show} · ${label}` : show;
}

export function onAirArchiveClip(programme, now) {
  return programme?.archiveClips?.find(clip => clip.start <= now && now < clip.end) ?? null;
}
