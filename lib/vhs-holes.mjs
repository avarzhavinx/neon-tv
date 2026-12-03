// Detection and mapping of the zero-filled "holes" left in the torrent-stalled
// VHS compilation. A hole is a contiguous run of all-zero bytes, aligned to and
// spanning whole 1 MiB chunks, where the original torrent simply never filled
// in the data. Such a file still probes fine (the moov atom is present) but any
// segment overlapping a hole would glitch, freeze or show garbage on air, so we
// flag it as `damaged`.
//
// The byte -> time mapping is deliberately a pure function (byteToTime) so it
// can be unit-tested: ffprobe reports, for each video packet, its presentation
// timestamp (pts_time) and its byte position in the file (pos). Because B-frames
// are stored out of decode order, `pts_time` jitters a little while `pos` is
// monotonic, but the jitter is only a frame or two — far below the ±3 s safety
// margin applied on top — so interpolating pts_time over pos is good enough.

import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

export const HOLE_CHUNK_SIZE = 1024 * 1024;
export const DEFAULT_HOLE_MARGIN_SECONDS = 3;

/**
 * Scans a file for contiguous runs of all-zero 1 MiB-aligned chunks.
 * Returns { size, ranges } where each range is { start, end, size } in bytes
 * and `start`/`end` are multiples of HOLE_CHUNK_SIZE. The final partial chunk
 * is ignored: holes are always whole 1 MiB blocks.
 */
export function scanZeroRanges(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const zero = Buffer.alloc(HOLE_CHUNK_SIZE);
    const buf = Buffer.alloc(HOLE_CHUNK_SIZE);
    const ranges = [];
    let runStart = -1;
    let runEnd = -1;
    const fullBytes = Math.floor(size / HOLE_CHUNK_SIZE) * HOLE_CHUNK_SIZE;
    for (let off = 0; off < fullBytes; off += HOLE_CHUNK_SIZE) {
      readSync(fd, buf, 0, HOLE_CHUNK_SIZE, off);
      if (buf.equals(zero)) {
        if (runStart < 0) runStart = off;
        runEnd = off + HOLE_CHUNK_SIZE;
      } else if (runStart >= 0) {
        ranges.push({ start: runStart, end: runEnd, size: runEnd - runStart });
        runStart = -1;
        runEnd = -1;
      }
    }
    if (runStart >= 0) ranges.push({ start: runStart, end: runEnd, size: runEnd - runStart });
    return { size, ranges };
  } finally {
    closeSync(fd);
  }
}

/**
 * Parses the CSV output of
 * `ffprobe -show_entries packet=pts_time,pos -of csv=p=0 <file>`
 * into an array of { pts_time, pos }, sorted by `pos` ascending and deduped on
 * `pos`. Packets with non-finite timestamps or positions are dropped.
 */
export function parsePacketPositions(text) {
  const packets = [];
  for (const line of String(text).split(/\r?\n/)) {
    const parts = line.trim().split(',');
    if (parts.length < 2) continue;
    const pts_time = Number(parts[0]);
    const pos = Number(parts[1]);
    if (Number.isFinite(pts_time) && Number.isFinite(pos)) packets.push({ pts_time, pos });
  }
  packets.sort((a, b) => a.pos - b.pos);
  const deduped = [];
  for (const packet of packets) {
    if (deduped.length && deduped[deduped.length - 1].pos === packet.pos) continue;
    deduped.push(packet);
  }
  return deduped;
}

/**
 * Maps a byte position onto a presentation timestamp (seconds) by linearly
 * interpolating between the two surrounding packets. `packets` must be sorted
 * by `pos` ascending (see parsePacketPositions). Returns null when there are no
 * packets or the position is not finite.
 */
export function byteToTime(packets, bytePos) {
  if (!Array.isArray(packets) || packets.length === 0) return null;
  const pos = Number(bytePos);
  if (!Number.isFinite(pos)) return null;
  if (pos <= packets[0].pos) return packets[0].pts_time;
  const last = packets[packets.length - 1];
  if (pos >= last.pos) return last.pts_time;
  let lo = 0;
  let hi = packets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (packets[mid].pos < pos) lo = mid + 1; else hi = mid;
  }
  const right = packets[lo];
  const left = packets[lo - 1];
  if (right.pos === left.pos) return right.pts_time;
  const t = (pos - left.pos) / (right.pos - left.pos);
  return left.pts_time + t * (right.pts_time - left.pts_time);
}

/**
 * Converts byte ranges into time ranges using the packet position map. Ranges
 * that cannot be mapped to a positive time span are dropped.
 */
export function rangesToTimeRanges(ranges, packets) {
  const result = [];
  for (const range of Array.isArray(ranges) ? ranges : []) {
    const start = byteToTime(packets, range?.start);
    const end = byteToTime(packets, range?.end);
    if (start == null || end == null || !(end > start)) continue;
    result.push({ start, end });
  }
  return result;
}

/**
 * Marks every segment that overlaps any hole time range (expanded by
 * `marginSeconds` on both sides) as `damaged: true`. Segments are left intact
 * otherwise. Pure.
 */
export function markDamagedSegments(segments, timeRanges, marginSeconds = DEFAULT_HOLE_MARGIN_SECONDS) {
  const margin = Number.isFinite(marginSeconds) ? Math.max(0, marginSeconds) : 0;
  const holes = (Array.isArray(timeRanges) ? timeRanges : [])
    .map(hole => ({ start: Number(hole?.start), end: Number(hole?.end) }))
    .filter(hole => Number.isFinite(hole.start) && Number.isFinite(hole.end) && hole.end > hole.start)
    .map(hole => ({ start: hole.start - margin, end: hole.end + margin }));
  return (Array.isArray(segments) ? segments : []).map(segment => {
    const damaged = holes.some(hole => segment.start < hole.end && segment.end > hole.start);
    return damaged ? { ...segment, damaged: true } : { ...segment };
  });
}
