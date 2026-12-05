# Session weather, recorded live (2027 on)

From the 2027 INDY NXT season, every session's weather is read minute by minute
while it runs, served to the Live and Race Week screens, and finished afterwards
into the same minute file the 2024-2026 sessions have
([WEATHER_MINUTE_FORMAT.md](../data/WEATHER_MINUTE_FORMAT.md)).

**Status: built and tested, not enabled in production.** The steps to enable it
are at the end.

## Track-surface temperature

No public source carries it live. INDY NXT's Race Control JSON, the leaderboard's
nine blob feeds and the NTT heartbeat hold no weather, and Timing71 publishes no
track data for the series. The 2024-2025 track-surface readings came from
RaceTools logs of INDYCAR's timing feed (MyLaps RIS, the `$W` record), which
needs credentials INDYCAR issues to teams and broadcasters.

So the live track temperature is the surface model (`model_venue_adj`), driven
by the airport and HRRR and calibrated per venue against the 2024-2025 sensors.
If a licensed timing client ever writes a `$W` log on the recording machine,
point `BRYCECAST_TRACKSIDE_W_LOG` at it and the recorder reads the four sensors
as `trackside_sensor` instead. Nothing scrapes anything.

## Sources

| What | Source | Cadence | Latency |
| --- | --- | --- | --- |
| Air, dew point, wind, gusts, present weather, sky | METAR and specials, the venue's two nearest airports, via IEM `asos.py` (report types 1, 3, 4) | every 3 min per station | about 11 min after observation (measured 2026-12-04) |
| Rain over the circuit | NOAA MRMS `PrecipRate` (radar, 0.01° grid) over the track's cells (`data/weather/mrms-track-footprints.json`), from the public AWS Open Data bucket `noaa-mrms-pds` | a scan every 2 min; checked each tick | 159-166 s after the scan's time (measured 2026-12-05, the bucket and `mrms.ncep.noaa.gov` alike), so the newest is 3-4 min old |
| Sun, cloud, rain rate, minutes between reports | NOAA HRRR 15-minute output at the track, Open-Meteo forecast API (`gfs_hrrr`) | every 15 min | the current run |
| One-minute airport data | NOAA NCEI ASOS one-minute, via IEM `asos1min` | after the session only | archive, typically 12 to 45 days |
| Track temperature | surface model; trackside sensors only through `BRYCECAST_TRACKSIDE_W_LOG` | every minute | none |

Every value keeps the source it actually came from. A minute filled from HRRR
before the airport report arrived is rewritten when the report lands, and again
in the final file when the one-minute data lands.

**Radar.** Each tick the recorder asks the bucket for every two-minute scan the
session's file can draw on that is at least 165 s old and not yet held, newest
first, at most 8 at a time. Each scan (about 500 KB of GRIB2) is read in memory
with `scripts/lib/mrms.mjs` (Node's zlib, no other dependency) and dropped; only
the track's and the airports' cell values, the key and the file's sha256 go into
the archive (endpoint `mrms_preciprate:<trackId>`). A scan the bucket does not
have is asked for again each minute until it is 20 minutes old, then recorded
as absent; nothing is ever filled in for it. A minute takes the scan nearest its
middle within 90 seconds (`radar_mrms`), with the airport or HRRR value kept
beside it, so the rain on the Live screen and in the file is the radar's over the
track as soon as a scan lands, and the airport's or HRRR's until then. The wet
or dry call still reads the airport and HRRR values only
([WEATHER_MINUTE_FORMAT.md](../data/WEATHER_MINUTE_FORMAT.md)). About 40 scans,
20 MB, per session.

## How one session flows

1. **Plan.** The recorder reads the live runner's status (`upcomingSessions`,
   from the Race Control schedule) and event log, plus
   `public/data/indy-nxt-calendar.json` and
   `data/schedules/indy-nxt-announced.json` for each event's track and, while
   INDYCAR has published only a date, that date. Each session is matched to
   its venue in `data/weather/indy-nxt-weather-venues.json` by track id or
   alias. A session with a time is recorded around that time; one with only a
   date is recorded from 07:00 to 19:00 local, narrowed by the live runner's
   `live_started` and `cooldown_started` events when they come.
2. **Record.** From 10 minutes before the first row until 30 minutes after the
   last, it ticks once a minute. Rows run from an hour before the start to
   three hours after it, or to the end if later (08's range). Raw responses go
   to the archive with their hashes; each tick rewrites `now.json` and the
   session's file in `live/`.
3. **Close.** The session's file is written to `recorded/`. The live runner's
   `cooldown_started` event ends the window when it comes.
4. **Finish.** `weather:minute:postrace` (a `postrace:roll` step, and run on
   its own by postrace-auto when only a re-fetch is due) writes
   `public/data/weather-minute/<sessionId>.json` at once from the full METAR
   record and archived HRRR, then retries on days 3, 7, 14, 21, 30, 45 and 60
   for the one-minute data. Each attempt also fetches every radar scan the
   file's minutes can draw on from the archive bucket (a scan it cannot reach
   comes from the recorder's archive) and saves their cells as extracts under
   `data/career/raw/weather/mrms-preciprate/`, as the 2024-2026 files have
   them. It stops when the nearest station covers 99% of
   the minutes, or after day 60, and the file says which. A race the career
   dataset holds with its result gets the race record's window (green to
   checkered), as the 2024-2026 files do. Every file passes the format's
   validator before it is written, and `index.json` is rebuilt by the format
   owner's script.

## Files and settings

Under `data/live/weather-minute/` (or `BRYCECAST_WEATHER_MINUTE_DIR`):
`weather-minute.sqlite` (raw responses, minute rows, revisions),
`now.json`, `live/`, `recorded/`, `weather-recorder-status.json`,
`weather-recorder-events.jsonl`, and the lock. The post-race job keeps its
ledger at `analysis/weather-minute/output/ledger.json` and raw responses under
`data/career/raw/weather/` (radar: per-cell extracts, never GRIB).

| Variable | Default | Use |
| --- | --- | --- |
| `BRYCECAST_WEATHER_MINUTE_DIR` | `data/live/weather-minute` | the recorder's directory; on the automation clone, the production checkout's |
| `BRYCECAST_WEATHER_SQLITE_PATH` | `<dir>/weather-minute.sqlite` | the archive |
| `BRYCECAST_RUNNER_STATUS_PATH`, `BRYCECAST_RUNNER_EVENTS_PATH`, `BRYCECAST_RUNNER_RAW_DIR` | `data/live/...` | the live runner's files, read only |
| `BRYCECAST_TRACKSIDE_W_LOG` | unset | a licensed `$W` log, if one exists |

API: `/api/weather/now` (re-aged on every request; a value is stale after 30
minutes for an airport, 45 for the model, 3 for trackside, 10 for a radar scan
(`readings.rain.radar`, aged from the scan's time: two or three scans in a row
did not come), and everything is stale when the recorder has not written for 3
minutes) and
`/api/weather/minute?sessionId=...` (the site's file, else `recorded/`, else
`live/`).

A new season needs no code: add its events to the announced schedule (until the
career dataset holds them) and any new track to the venues file with its
coordinates and two nearest airports.

## Testing

- `npm run test:weather-live`: the recorder, sources, post-race ladder and
  format on fixtures, and the radar on synthetic MRMS scans (a GRIB2/PNG file
  built in the test, a shower, two missing scans, one unreachable after the
  race).
- `npm run weather:minute:replay -- --source-root <checkout with 08's raw
  weather>`: replays Nashville 2026 and Barber 2025 on a fake clock through
  the real recorder and post-race job, and compares with 08 and with the
  site's own files. On 2026-12-04 both final files matched the site's to the
  value.
- `npm run weather:record -- --once`: one real tick (idle unless a window is
  open).

## Enabling in production

None of this has been done.

1. Before the release, in a full checkout with the private overlay, run
   `npm run analytics:predictive-race-intelligence && npm run analytics:ui-data-package:refresh-validate`
   and commit what they write. The predictive live-race-day context pack
   records the hash of `scripts/api-server.mjs`, which this branch changes, so
   `analytics:ui-data-package:validate` (a gate in the mini's updater) fails
   until then. The package's own source inventory is already current.
2. Land `weather-minute-site`, then `weather-minute-live`, and deploy. Restart
   the live runner (its status gains `upcomingSessions`) and the API server
   (`/api/weather/*`).
3. On the production checkout, install the recorder LaunchAgent from the
   private overlay (`ops/macos/install-weather-recorder.sh`). It runs
   `scripts/weather-recorder.mjs` with KeepAlive and logs to
   `~/Library/Logs/brycecast/`.
4. On the automation clone, reinstall postrace-auto with
   `BRYCECAST_WEATHER_MINUTE_DIR=<production checkout>/data/live/weather-minute`
   so the post-race job reads the recorder's archive.
5. Check: `npm run weather:record -- --once` prints `phase`, and
   `/api/weather/now` answers `available: true`.

## Limits

- Track temperature is modeled unless a licensed `$W` log exists.
- The live HRRR values are a forecast; the final file uses the archived run.
- METARs arrive about 11 minutes late, so the newest minutes are HRRR until
  they land; the card shows each value's age.
- Radar rain is an estimate from reflectivity (MRMS blends radars, gauges and
  models), not a gauge reading. A cell is about 1.1 by 0.9 km; the footprint's
  mean over 1 to 6 cells can miss a shower narrower than the circuit or put rain
  on a track where it fell on the infield. The wettest cell is kept beside the
  mean (`radarMaxMmH`).
- A scan that never reaches the bucket leaves its minutes on the airport or
  HRRR value; the 2024-2026 archive lacks 17 of 14,288 scans the files needed.
- Radar can see rain aloft that evaporates before the ground (virga), and
  ground clutter can show a trace; the product's step is 0.1 mm/h, and a minute
  counts as radar rain from 0.1 mm/h.
