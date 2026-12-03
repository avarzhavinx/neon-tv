# NEON TV

NEON TV is a self-hosted retro TV channel for a local video library. It
schedules shows and films into a continuous broadcast with dayparts, bumpers
and interstitials. Watch in the Russian-language web portal, tune in over HLS
or control Chromecast playback from a paired phone.

## Screenshots

The demo uses a temporary catalogue of fictional shows and four 10-second
FFmpeg test clips. The screenshots show the live player, programme guide and
channel control panel.

![Live TV player with an FFmpeg test pattern and the upcoming schedule](docs/screenshots/tv.png)

![Programme guide showing upcoming episodes of Neon Nights and Retro Hour](docs/screenshots/programme.png)

![Channel control panel showing the approved demo library and rotation settings](docs/screenshots/control.png)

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
  standards-compliant HLS playlist for compatible devices when LAN access is
  enabled.
- **Phone remote.** A paired web remote shows what is on now and next, controls
  volume, and steers playback to a Chromecast. Pairing uses a short PIN and a
  session that lasts 30 days.
- **On-the-fly transcoding.** FFmpeg transcodes and caches H.264/AAC MP4 files,
  normalises loudness to a target LUFS, handles external audio tracks and
  subtitles, and prepares upcoming videos in advance.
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
- `lib/playout.mjs` — prepares upcoming videos ahead of playback.
- `lib/interstitial-*.mjs` — schedules and renders bumpers, idents and clips.
- `lib/live-hls.mjs` — packages the current programme as HLS.
- `lib/cast-*.mjs` — Chromecast discovery and control.
- `lib/remote-auth.mjs` — PIN pairing and sessions for the phone remote.
- `lib/state-backup.mjs` — periodic snapshots of library/channel state.
- `public/` — the web front end (vanilla JavaScript, no framework or build step).

The `node:test` suite uses temporary fixture libraries and loopback HTTP servers.

## Tech stack

- **Node.js 20+** (ES modules), no npm runtime dependencies.
- **FFmpeg / FFprobe** for transcoding, probing and loudness measurement.
- **`node:test`** for the test suite.
- **Vanilla JavaScript** for the front end.

## Quick start

1. Install Node.js 20+ and FFmpeg/FFprobe.
2. Copy the example configuration and edit it:

   ```powershell
   Copy-Item config.example.json config.json
   ```

3. Set `library` and `filmLibrary` to your own media directories. Review
   `libraryExtraRoots` and set `ffmpeg` and `ffprobe` to the installed
   executables. The example configuration binds to loopback by default.

4. Start the station:

   ```
   npm start
   ```

5. Open the URL printed by the server. In `/control`, wait for the scans to
   confirm that the files are stable, approve the ready shows, and add them
   to the channel plan.

The scanner matches series and films against the built-in catalogue. Use the
release overrides below to recognize alternate names for catalogue entries.

Set `port` in `config.json` or override it with `NEON_PORT`. Use
`NEON_STATE_ROOT` and `NEON_CACHE_DIR` to put runtime state and transcodes
in separate directories.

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

## Built with AI assistance

AI coding agents wrote much of the code under the author's direction.

## License

[MIT](LICENSE)
