# NEON TV

NEON TV is a personal, always-on "television station" that turns a folder of
local video files into a real broadcast channel. It schedules episodes of
TV shows and films into a continuous linear stream — with dayparts, bumpers,
interstitials, a live HLS feed, a phone remote control and Chromecast support —
and serves a retro-styled web portal to watch it in a browser.

This is a home project: it plays the owner's own local media library and never
streams anything from the internet.

---

## Features

- **Continuous linear schedule.** Episodes are picked from the library and
  stitched into a 24/7 programme with an 8-second bumper between items, so the
  channel feels like real television rather than a playlist.
- **Daypart programming.** Different blocks run at different times of day —
  morning cartoons, afternoon reruns, primetime, and late-night slots — plus
  weekday and weekend variations.
- **Feature films.** A separate "Cinema" section schedules movies, including
  holiday and Friday-evening film slots.
- **Live HLS stream.** `GET /live/neon.m3u8` exposes the current programme as a
  standards-compliant HLS playlist, so any TV, phone or Chromecast can tune in
  from the local network.
- **Phone remote.** A paired web remote shows what is on now and next, controls
  volume, and steers playback to a Chromecast. Pairing uses a short PIN and a
  session that lasts 30 days.
- **On-the-fly transcoding.** FFmpeg transcodes and caches H.264/AAC MP4 files,
  normalises loudness to a target LUFS, handles external audio tracks and
  subtitles, and pre-warms the next item in the queue.
- **Interstitials and filler.** Gaps are filled with idents, music clips and a
  retro VHS archive, including a New Year's countdown.
- **Editorial metadata.** Hand-written descriptions, aliases and artwork for
  every show and film, plus a holiday programming calendar (special days and
  festive episodes).
- **Extras.** A stats dashboard, a programme archive, weather and horoscope
  screens, and an "air monitor" that periodically verifies the health of the
  channel, disk space and live stream.

## Architecture

The server is a small, dependency-free Node.js ESM application. The entry point
`server.mjs` loads `config.json` and hands off to `lib/server.mjs`, which builds
an HTTP server out of cooperating managers:

- `lib/library.mjs` — scans the media library, detects shows/seasons/episodes,
  and tracks which files are ready, approved and stable.
- `lib/channel.mjs` + `schedule.mjs` — turn the ready episodes into a schedule;
  `schedule.mjs` is a pure, deterministic function that maps a point in time to
  the episode currently airing.
- `lib/transcoder.mjs` — FFmpeg transcode queue with an LRU cache.
- `lib/playout.mjs` — warms up the next items so playback never stalls.
- `lib/interstitial-*.mjs` — schedules and renders bumpers, idents and clips.
- `lib/live-hls.mjs` — packages the current programme as HLS.
- `lib/cast-*.mjs` — Chromecast discovery and control.
- `lib/remote-auth.mjs` — PIN pairing and sessions for the phone remote.
- `lib/state-backup.mjs` — periodic snapshots of library/channel state.
- `public/` — the web front end (vanilla JavaScript, no framework or build step).

The tests are pure `node:test` suites that exercise each module with temporary
fixture libraries, so no media or network access is required to run them.

## Tech stack

- **Node.js 20+** (ES modules), no npm runtime dependencies.
- **FFmpeg / FFprobe** for transcoding, probing and loudness measurement.
- **`node:test`** for the test suite.
- **Vanilla JavaScript** for the front end.

## Getting started

1. Install Node.js 20+ and FFmpeg/FFprobe.
2. Copy the example configuration and edit it:

   ```
   copy config.example.json config.json
   ```

3. Point `config.json` at your media:

   ```json
   {
     "library": "D:\\Media\\Shows",
     "filmLibrary": "D:\\Media\\Films",
     "ffmpeg": "C:\\path\\to\\ffmpeg.exe",
     "ffprobe": "C:\\path\\to\\ffprobe.exe"
   }
   ```

4. Start the station:

   ```
   npm start
   ```

5. Open `http://127.0.0.1:8787` in a browser. The library is scanned on the
   first run; episodes appear in the programme once they are indexed.

### Local release overrides

The server and standalone scanner load optional rules from `data/release-overrides.json`
at startup. When the file is absent, scans use the catalogue, filenames and
embedded audio metadata. The example at `data/release-overrides.example.json`
uses fictional filenames and a placeholder film ID. Use the ID of a film
from the catalogue when adding your own rules. Git ignores the local file.

- Use `releaseNames` to map film stems without extensions to catalogue IDs.
  Add alternate spellings to `transliteratedAliases` by film ID.
- Use `audioTrackOrders` to list the languages of untagged embedded audio in
  physical stream order. `mislabeledEnglishReleases` corrects the language
  of a matching single-stream file. Patterns match paths with forward slashes.
- Use `filmEnglishSidecars` to pair a video filename with an audio filename
  in the same folder.
- `seriesAliases` and `seriesSeasonHints` add folder and season patterns by show
  ID. `seriesEpisodeRules` supports an absolute episode number in the first
  capture of `episodePattern`, optionally scoped by `folderPattern`. List the
  last absolute episode number of each season in `seasonEnds`.
- `titleReleaseMarkers` identifies technical suffixes to remove from
  episode titles before they reach the frontend.

## Running the tests

```
npm test
```

The suite uses only `node:test`, so no `npm install` is needed.

## Notes

NEON TV is a personal home project. It schedules and plays the owner's own
local media library over the local network; it does not download, host or
distribute media, and it contains no links to any external content source.
