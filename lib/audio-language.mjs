const unspecifiedTags = new Set(['und', 'mul', 'mis', 'zxx', 'unknown']);
const englishTitle = /(?<![\p{L}\p{N}])(?:English|Eng)(?![\p{L}\p{N}])/iu;
const russianTitle = /(?<![\p{L}\p{N}])(?:Dub|MVO|Rus|Russian|мво|многоголос\p{L}*|дубляж)(?![\p{L}\p{N}])/iu;

function tagLanguage(track) {
  const tag = String(track?.language ?? '').trim().toLowerCase().split(/[-_]/)[0];
  if (['en', 'eng', 'english'].includes(tag)) return 'eng';
  if (['ru', 'rus', 'russian'].includes(tag)) return 'rus';
  return tag && !unspecifiedTags.has(tag) ? 'other' : null;
}

export function audioTrackLanguage(track) {
  const tag = tagLanguage(track);
  if (tag) return tag === 'other' ? null : tag;
  const title = String(track?.title ?? '');
  if (englishTitle.test(title)) return 'eng';
  if (russianTitle.test(title)) return 'rus';
  if (/\bOriginal\b/i.test(title)) return 'eng';
  return null;
}

export function selectAudioTrack(tracks, preference = 'rus') {
  const tags = tracks.map(tagLanguage);
  const languages = tracks.map(audioTrackLanguage);
  const find = language => {
    const tagged = tags.indexOf(language);
    return tagged === -1 ? languages.indexOf(language) : tagged;
  };
  const preferred = find(preference);
  if (preferred !== -1) return { index: preferred, fallback: null };
  if (preference === 'eng') {
    const russian = find('rus');
    return russian === -1 ? { index: 0, fallback: 'first' } : { index: russian, fallback: 'rus' };
  }
  return { index: 0, fallback: null };
}
