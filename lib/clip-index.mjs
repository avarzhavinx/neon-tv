import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const video = /\.(?:avi|m2ts|m4v|mkv|mov|mp4|mpeg|mpg|ts|vob|webm|wmv)$/i;
const executable = /\.(?:exe|scr|bat|cmd|lnk|js|vbs|ps1|msi|dll)(?:\.|$)/i;
const types = new Set(['music', 'ad', 'ident', 'retro']);
const retroKinds = new Set(['music-video', 'ident', 'ad', 'promo']);

function yearLabel(row) {
  if (Number.isInteger(row.year)) return String(row.year);
  if (Array.isArray(row.yearRange) && row.yearRange.length === 2 && row.yearRange.every(Number.isInteger)) {
    return `${row.yearRange[0]}–${row.yearRange[1]}`;
  }
  return null;
}

function clipDisplayTitle(row) {
  const artist = typeof row.artist === 'string' && row.artist.trim() ? row.artist.trim() : null;
  const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null;
  const channel = typeof row.channel === 'string' && row.channel.trim() ? row.channel.trim() : null;
  const year = yearLabel(row);
  const archiveLabel = { ident: 'Заставка', ad: 'Реклама', promo: 'Анонс', 'music-video': 'Клип' }[row.kind];
  if (!artist && !title) return `${archiveLabel} из архива ${channel ?? 'VHS'}${year ? ` ${year}` : ''}`;
  const name = artist && title ? `${artist} — ${title}` : artist ?? title;
  const context = [channel, year].filter(Boolean).join(', ');
  return context ? `${name} (${context})` : name;
}

function validRetroApproval(row) {
  return row?.type === 'retro' && row.approved === true && row.airable === true && row.damaged !== true &&
    row.validated === true && typeof row.sourceId === 'string' && row.sourceId.trim() &&
    retroKinds.has(row.kind) && typeof row.source === 'string' && row.source.replaceAll('\\', '/').startsWith('processed/vhs/') &&
    row.audioNormalized === true &&
    Number.isFinite(row.size) && row.size > 0 && Number.isFinite(row.mtimeMs) && row.mtimeMs >= 0;
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function loadClipIndex({ root, manifests, logger = console }) {
  if (!root) return [];
  const directory = await realpath(root).catch(error => {
    if (error.code !== 'ENOENT') logger.warn('clips.root.unavailable', error);
    return null;
  });
  if (!directory) return [];
  const clips = new Map();
  for (const manifest of manifests) {
    let rows;
    try {
      rows = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
      if (!Array.isArray(rows)) throw new TypeError('Expected a clip array');
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn('clips.index.unavailable', error);
      continue;
    }
    for (const row of rows) {
      const { artist, title, duration, source, era, type, randomOffset, size } = row ?? {};
      if (type === 'retro' && !validRetroApproval(row)) continue;
      const retro = type === 'retro';
      const validName = retro
        ? (artist === null || typeof artist === 'string') && (title === null || typeof title === 'string')
        : typeof artist === 'string' && typeof title === 'string' && Boolean(title.trim());
      if (!validName || (!retro && (typeof era !== 'string' || !era.trim())) ||
          !Number.isFinite(duration) || duration <= 0 || !types.has(type) || typeof source !== 'string' ||
          !video.test(source) || executable.test(source) || /[:\0]/.test(source) ||
          source.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) continue;
      try {
        const file = await realpath(path.join(directory, ...source.split(/[\\/]/)));
        if (!isInside(directory, file) || !video.test(file) || executable.test(file)) continue;
        const info = await stat(file);
        if (!info.isFile() || !info.size || (size !== undefined && size !== info.size) ||
            (retro && info.mtimeMs !== row.mtimeMs)) continue;
        const key = process.platform === 'win32' ? file.toLowerCase() : file;
        if (!clips.has(key)) clips.set(key, {
          id: createHash('sha256').update(key).digest('hex').slice(0, 24),
          artist,
          title,
          duration, source: file,
          ...(era === undefined ? {} : { era }),
          type: retro && row.kind === 'music-video' ? 'music' : type,
          ...(retro ? {
            kind: row.kind,
            origin: 'vhs',
            displayTitle: clipDisplayTitle(row),
            sourceId: row.sourceId,
            channel: row.channel ?? null,
            year: row.year ?? null,
            yearRange: row.yearRange ?? null,
            audioNormalized: row.audioNormalized,
          } : {}),
          randomOffset: type === 'music' && randomOffset === true,
          size: info.size, mtimeMs: info.mtimeMs,
        });
      } catch (error) {
        if (error.code !== 'ENOENT') logger.warn('clips.source.unavailable', error);
      }
    }
  }
  return [...clips.values()];
}
