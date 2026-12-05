# Minute weather file format (`brycecast.weather-minute.v1`)

One JSON file per INDY NXT session gives the weather minute by minute: air, track temperature, humidity, wind, rain and sunshine, each value naming where it came from. The site reads a session's file only when a page needs it (a race page's minute strip, a replay). Two producers write this format and must agree to the value:

- `scripts/build-weather-minute.mjs` writes the 2024–2026 sessions from the minute table that `analysis/performance-throughlines/scripts/08_weather_minute.py` builds (sources, tiers, priorities and the held-value rule are that script's; see [WEATHER_MINUTE.md](../../analysis/performance-throughlines/output/WEATHER_MINUTE.md)).
- From 2027 on, `scripts/weather-recorder.mjs` writes each session while it runs and `scripts/weather-minute-postrace.mjs` writes the file that lands here after it (see [SESSION_WEATHER.md](../operations/SESSION_WEATHER.md)).

Both compute `summary` and `wetDry` with `scripts/lib/weather-minute.mjs`, put radar rain on the minutes with `scripts/lib/weather-radar.mjs`, and pass `scripts/check-weather-minute.mjs` before a file is committed. The owner of this format is the `weather-minute-site` branch. A later version may add optional fields; it never renames or drops a field below. The radar rain (December 2026) is such an addition: an optional `radar` block, `summary.radar`, four optional minute fields and the source `radar_mrms`, with every earlier field meaning what it did.

## Where the files live

- `public/data/weather-minute/<sessionId>.json`, served at `/data/weather-minute/<sessionId>.json`.
- `public/data/weather-minute/index.json` lists the files (session, track, type, window, bytes, sha256). It is rebuilt from the files present by `node scripts/build-weather-minute.mjs --index-only`, so a producer never edits it by hand.

Each file is a derived product, small enough to track in Git (one race is about 30–60 KB, a few KB gzipped on the wire). Raw downloads stay out of Git.

## The file

```jsonc
{
  "schema": "brycecast.weather-minute.v1",
  "sessionId": "session_indy_nxt_2024_6314",
  "trackId": "track_barber_motorsports_park",
  "timezone": "America/Chicago",          // IANA zone of the track
  "window": { "start": "2024-04-28T15:05Z", "end": "2024-04-28T15:50Z", "basis": "race_record" },
  "stations": [ { "id": "trackside", "name": "…", "distanceKm": 0, "dzM": 0, "role": "trackside" }, … ],
  "wetDry": { "call": "dry", "source": "airport_1min" },
  "summary": { … },
  "sources": [ { "id": "trackside", "tier": "measured", "name": "…", "url": "…" }, … ],
  "minutes": [ { "t": "2024-04-28T15:05Z", "inSession": true, "airC": 22.8, "airSrc": "trackside", … }, … ]
}
```

### Top level

| Field | Required | Meaning |
| --- | --- | --- |
| `schema` | yes | Always `brycecast.weather-minute.v1`. |
| `sessionId`, `trackId` | yes | Canonical ids from `data/career/career.dataset.json`. |
| `timezone` | yes | The track's IANA zone. Every time in the file is UTC; this is for display. |
| `window` | yes | The session's running window, UTC (below). |
| `stations` | yes | Every place a value in the file was measured or modeled (below). |
| `wetDry` | yes | Was the track wet, and who says so (below). |
| `summary` | yes | The window's figures (below). Computed from `minutes` by `summarizeWeatherMinutes()`. |
| `sources` | yes | One entry per source id used in the file (below). |
| `minutes` | yes | One row per minute, oldest first, no gaps (below). |
| `sessionType`, `sessionName` | optional | From the dataset (`race`, `qualifying`, `practice`). |
| `generatedBy` | optional | The producer's bookkeeping (below). Never read by the site's pages or the checks. |
| `radar` | optional | The radar scans behind the minutes' radar rain (below). Present whenever a minute's `precipSrc` is `radar_mrms`. |

### `window`

`start` and `end` are UTC minutes, `YYYY-MM-DDTHH:MMZ`; the window is `[start, end)`.

| `basis` | Used for | Meaning |
| --- | --- | --- |
| `race_record` | races | The race record's window (`analysis/career-weather/output/race-weather.json`): the official start (`actualStart`, else `scheduledStart`) to that start plus the winner's race time. This is green flag to checkered flag: checked against the 2026 Race Control captures to within a minute or two. |
| `schedule` | other sessions | The dataset start to the schedule feed's end. |
| `capture` | other sessions | The start or end the RaceTools or Timing71 capture recorded (date-only qualifying groups; a dataset time the capture contradicts). |
| `group_union` | combined qualifying | The union of the group sessions' windows. |
| `default_duration` | other sessions | The start plus a default length (practice 50, qualifying 25 min). |
| `daytime` | other sessions | 07:00–19:00 local, for a date-only session with no capture. |
| `live_capture` | 2027 on | The recorder's window: the Race Control schedule's start and end, with the end (and, for a date-only session, the start) taken from the live runner's `cooldown_started` and `live_started` events when they come. |

Optional `window.detail` keeps the producer's exact provenance string (08's `windowStartSource`/`windowEndSource`), and `window.analysis` keeps 08's own window for a race (its start to the schedule or capture end), so a figure in the analysis can be traced. A recorded 2027 race that takes the `race_record` window keeps the recorder's own window beside it as `window.capture` (`{ start, end, detail }`).

### `generatedBy`

Optional, and free to grow: it says who wrote the file from what, so a value can be traced, and nothing else depends on it. Two shapes exist.

The 2024–2026 files (`scripts/build-weather-minute.mjs`):

| Field | Meaning |
| --- | --- |
| `script` | `scripts/build-weather-minute.mjs` |
| `input`, `inputSha256` | The minute table it read (`analysis/performance-throughlines/work/weather_minute.csv.gz`) and its hash. |
| `builder` | The script that built that table (`08_weather_minute.py`). |

The recorded files from 2027 on (`scripts/weather-recorder.mjs` while the session runs, `scripts/weather-minute-postrace.mjs` after it; both through `scripts/lib/weather-minute-contract.mjs`):

| Field | Meaning |
| --- | --- |
| `script` | The writer: `scripts/weather-recorder.mjs` or `scripts/weather-minute-postrace.mjs`. |
| `builder` | `scripts/lib/weather-minute-contract.mjs`, which turns the recorded rows into this format. |
| `state` | `live` (the session so far, rewritten each minute), `recorded` (the recorder closed it), `recorded_awaiting_one_minute` (the post-race file from the full airport reports), `awaiting_one_minute` (a re-fetch found too little one-minute data), `final` (the nearest airport's one-minute data covers at least 99% of the window), `final_without_one_minute` (day 60 passed without it). |
| `revision` | 0 from the recorder; the post-race attempt plus one after it. |
| `generatedAt` | When the file was written, ISO UTC. |
| `live` | `state: live` only: `{ lastAirportReportAt, provisionalFrom, note }`. Minutes from `provisionalFrom` on hold the HRRR value until the next airport report arrives, and are rewritten then. |
| `oneMinute` | Post-race only: `{ primaryPct, anyPct, completeAtPct }`, the share of window minutes with one-minute air data from the nearest airport and from either airport, and the share that makes the file final. |
| `trackside` | `{ present, records, source }` when a trackside weather record (`$W`) was read; `{ present: false, … }` with a note otherwise, in which case track temperature is the surface model. |
| `inputs[]` | The raw inputs: `{ source, … }` with fetch counts and times while live, and `url`, `retrievedAt` and `sha256` for each archive download after the session. The raw responses themselves stay out of Git, under `data/career/raw/weather/`. |

### Source ids

Every `*Src` value, `wetDry.source` and `sources[].id` is one of these. Each names a tier.

| Id | Tier | What it is |
| --- | --- | --- |
| `trackside` | measured | The INDYCAR timing feed's trackside weather station and track-surface temperature sensors, once a minute, as recorded in RaceTools replay files (the `$W` record; 2024–2025). Held values (30 or more identical minutes) are removed. |
| `airport_1min` | measured | NOAA NCEI ASOS one-minute observations at the nearest airport, via the Iowa Environmental Mesonet. |
| `airport_metar` | measured | ASOS reports (METAR, including the MADIS five-minute reports) via the Iowa Environmental Mesonet: where the one-minute archive has gaps, and for the sky and present weather, which only the reports carry. Temperature is interpolated only between reports no more than 20 minutes apart; wind, sky and present weather are the nearest report within 5 minutes. |
| `radar_mrms` | measured | NOAA MRMS (Multi-Radar/Multi-Sensor) precipitation rate (`PrecipRate`, mm/h) over the circuit: the mean of the 0.01° grid cells the track passes through, every two minutes, via AWS Open Data (`noaa-mrms-pds`). A radar estimate on a 1 km grid, not a gauge; only `precipMm` takes it. |
| `hrrr_15min` | modeled | NOAA HRRR 15-minute output at the track, via the Open-Meteo historical forecast API, interpolated to the minute. |
| `hrrr_hourly` | modeled | NOAA HRRR hourly total cloud cover, used for `cloudPct` only where no airport sky report is within 5 minutes and the sun is too low for the clear-sky index. |
| `model_venue_adj` | modeled | BryceCast's asphalt surface energy-balance model, driven by the airport and HRRR, minus the venue's mean error against the trackside sensors in 2024–2025. |
| `model_physics` | modeled | The same model with no venue adjustment (a venue with no trackside sensors on record, such as Arlington). |
| `series_report` | official | The series' own condition report on the session (only in `wetDry.source`). |

Airport values belong to one station at a time: the nearest airport's one-minute data first, then its reports, then the second airport (one-minute data, then reports), then HRRR. The station a minute's value came from is the `stations` entry with role `airport_primary` or `airport_secondary`; a minute that fell to the second airport carries `airStation` / `windStation` / `skyStation` (optional) with that station's id.

### `stations[]`

| Field | Meaning |
| --- | --- |
| `id` | `trackside`, an ICAO airport id (`KBHM`), or `hrrr` |
| `name` | A reader's name: "Birmingham-Shuttlesworth International" |
| `distanceKm` | From the track's coordinate (0 for `trackside` and `hrrr`) |
| `dzM` | Station elevation minus the track's (Open-Meteo 90 m DEM), metres; null for `hrrr` |
| `role` | `trackside`, `airport_primary`, `airport_secondary`, `model` |

### `minutes[]`

One row per UTC minute from about an hour before `window.start` to half an hour after `window.end`. A value that no source has is `null`; a `null` value's `*Src` is `null` too.

| Field | Unit | Meaning |
| --- | --- | --- |
| `t` | UTC | The minute, `YYYY-MM-DDTHH:MMZ`. |
| `inSession` | bool | `t` is inside `window`. |
| `airC`, `airSrc` | °C | Air temperature at about 2 m: `trackside`, else `airport_1min`, `airport_metar`, `hrrr_15min`. |
| `trackC`, `trackSrc` | °C | Track-surface temperature: the median of the live trackside sensors (`trackside`), else the surface model at the sensors' equivalent depth of 1 cm (`model_venue_adj` or `model_physics`). |
| `trackMinC`, `trackMaxC` | °C | The coldest and warmest live sensor; null when `trackSrc` is a model. The sensors differ by a median of 3.6 °C, so track temperature is not one number to better than a few degrees. |
| `rhPct` | % | Relative humidity: the trackside sensor with trackside air, else from `airC` and `dewC` (Magnus). |
| `dewC` | °C | Dew point, from the same source as `airC` unless `dewSrc` (optional) says otherwise. |
| `windKph`, `windDirDeg`, `gustKph`, `windSrc` | km/h, ° | 10 m wind: the airport's two-minute mean and its direction (the way it blows **from**, degrees from true north), the five-second peak gust in the minute; `airport_1min`, else `airport_metar`, else `hrrr_15min`. Never the trackside vane (unknown units, off by about 50°). |
| `precipMm`, `precipSrc` | mm | Precipitation in the minute over the track: `radar_mrms` wherever a radar scan covers the minute (the footprint's mean rate over one minute, `radarMmH / 60`), else `airport_1min` (a tipping-bucket step is 0.25 mm), else `hrrr_15min` (each 15-minute total spread evenly). METAR reports carry no per-minute amount. |
| `radarMmH`, `radarMaxMmH` | mm/h | With `radar_mrms` only: the scan's mean rate over the footprint's cells (to 0.01) and its wettest cell (to 0.1, the product's step). |
| `precipFallbackMm`, `precipFallbackSrc` | mm | With `radar_mrms` only: the minute's precipitation without the radar (`airport_1min` or `hrrr_15min`, or null), exactly as it would otherwise stand in `precipMm`/`precipSrc`. `wetDry` reads these. |
| `ghiWm2` | W/m² | Global horizontal irradiance, HRRR 15-minute means centred on their interval. There is no measured sunshine. |
| `skySrc` | | Where the minute's sky came from: `airport_metar` (the airport's reported cloud: the nearest report with a sky within 5 minutes, nearest airport first), else `hrrr_15min` (the clear-sky index, where the sun stands 10° or more), else `hrrr_hourly`. Null when none has a value. |
| `skyCover` | | With `airport_metar`: the most covered layer the airport reported, `CLR`, `FEW`, `SCT`, `BKN`, `OVC` or `VV` (sky hidden by fog or precipitation). `SKC`, `NSC` and `NCD` are written `CLR`. ASOS ceilometers see cloud up to 12,000 ft only, so `CLR` means no cloud below that. |
| `cloudPct` | % | With `airport_metar`: `skyCover` at its okta midpoint, `CLR` 0, `FEW` 19, `SCT` 44, `BKN` 75, `OVC` and `VV` 100. With `hrrr_hourly`: HRRR's hourly total cloud. Absent with `hrrr_15min`. |
| `skyK` | | The clear-sky index `k = ghiWm2 / clear-sky GHI` (Haurwitz 1945: `1098·cosZ·exp(−0.057/cosZ)` W/m²) wherever the sun stands 10° or more: the sky with `hrrr_15min` (clear at 0.9 or more, partly cloudy from 0.5, else overcast), and kept beside an airport report for comparison. |
| `rainCode` | | Optional. The airport's present-weather group for the minute where it reports precipitation or a storm (`RA`, `-DZ`, `TSRA`, `VCTS`, …): the nearest report within 5 minutes, nearest airport first. |
| `airStation`, `windStation`, `skyStation` | | Optional, as above. |
| `dewSrc`, `gustSrc` | | Optional. The dew point's or the gust's source where it differs from `airSrc` or `windSrc` (a report with no gust leaves the gust to HRRR). |

A minute's sky category (`skyOfMinute()`): the hourly rule's thresholds on `cloudPct` (overcast at 80 % or more, partly cloudy from 30 %, else clear) for `airport_metar` and `hrrr_hourly`, so `FEW` reads clear and `BKN` partly cloudy; the `skyK` thresholds for `hrrr_15min`. `analysis/career-weather/output/minute-sky-check.json` compares the airport's sky with HRRR's index on every race minute that has both.

Numbers are rounded: temperatures and wind to 0.1, humidity and direction to 1, precipitation to 0.001 mm, radiation and cloud to 1.

**Which radar scan a minute takes** (`radarScanForMinute()`): MRMS scans come at even minutes, seconds zero. A minute takes the scan nearest its middle, within 90 seconds, that has a value: an even minute `t` the scan at `t`, else the one at `t+2`; an odd minute the scan at `t+1`, else the one at `t−1`. A minute with neither (the archive lacks both scans, or the radars could not see the cells) keeps the airport or HRRR value as `precipSrc`; nothing is filled in between scans further apart.

**How the site's replay reads it** (`rainRates()` and `minuteAt()` in `src/data/weatherMinute.ts`): never ahead of the rain. A radar minute shows the latest `ok` scan at or before the minute's end (the scan that closes it, else the one before), held until the next scan and for at most ten minutes, with no smoothing; the even-minute fallback to `t+2` above is not used there. Other minutes show the airport or HRRR amount over the quarter hour up to the minute, as a rate. The rain in the picture steps with the same rate, and the water on the track fills through each minute from what the minute before left. At IMS 2026 (6756) the first rain scan over the track is 20:22Z, so the replay is dry through 4:20 PM EDT and rains from 4:21 PM, with the first yellow (4:21:29 PM); `scripts/test-weather-minute.mjs` holds it there.

### `radar`

The scans the minutes' radar rain came from. Written by `scripts/lib/weather-radar.mjs` (`withRadar()`) for every producer.

| Field | Meaning |
| --- | --- |
| `source` | `radar_mrms` |
| `product` | `MRMS CONUS PrecipRate_00.00` |
| `footprint` | `{ file, cells, lengthM }`: `data/weather/mrms-track-footprints.json`, the `[row, col]` cells of the 7000 × 3500 MRMS CONUS grid (0.01°, row 0 at 54.995° N, column 0 at 129.995° W) the circuit's centreline passes through, and the circuit's length. Built from the site's 3D track models by `scripts/build-mrms-footprints.mjs`: 1 to 6 cells per venue. |
| `scanMinutes` | 2 |
| `scans[]` | Every scan from the first minute's to two minutes past the last, in order: `{ t, meanMmH, maxMmH, cells, status }`. `cells` is how many footprint cells had a value; `status` is `ok` (all), `partial`, `no_coverage` (the product's −3: no radar could see the cells), `missing` (its −1) or `absent` (the archive has no such scan). A scan with no value has null rates. |
| `inputs` | Optional: `{ extracts: [{ path, sha256 }] }` for the 2024–2026 files, the git-ignored per-cell extracts the scans were read from (`data/career/raw/weather/mrms-preciprate/<trackId>/<day>.json`, each holding every scan's S3 key, size and sha256); the recorded files list their fetches in `generatedBy.inputs`. |

### `wetDry`

`{ call, source }`, with `call` one of `wet`, `mixed`, `dry`, or `null` when no source covers the window. The order is fixed: an official series condition report wins; then measured precipitation in the window; then the model.

1. `series_report`: the series' condition words on the session (`Wet`, `Damp`, `Drying`…; damp, drying or mixed read as `mixed`).
2. `airport_1min`: where the airport's one-minute precipitation covers at least 80 % of the window and totals 0.5 mm or more: wet; or where it covers the window, has less, and no 10 minutes of rain (step 3): dry. `mixed` when the rain began after the green flag on a track that was dry at the start (no rain in the hour before, which the airport covers at least 80 %, nor in the first ten minutes).
3. `airport_metar`: where the amounts do not decide it, but the airport's reports and one-minute amounts together cover at least 80 % of the window (a minute whose wind came from a report had one within five minutes): wet when rain falls in at least 10 minutes of the window, `mixed` under the same dry-start rule, else dry. A minute has rain when its one-minute amount is above zero or its `rainCode` has rain, snow, hail or unknown precipitation (`RA`, `SN`, `GR`, `GS`, `PL`, `UP`; drizzle alone and a storm in the vicinity do not count). Light rain can wet a track below the gauge's 0.25 mm step: at Indianapolis in 2026 the airport reported light rain for 38 minutes with one tip, and the race was stopped for rain.
4. `hrrr_15min`: wet at 0.5 mm or more of HRRR precipitation over the window, else dry. The model never says mixed.

The call reads each minute's airport or HRRR precipitation: `precipFallbackMm`/`precipFallbackSrc` on a radar minute, `precipMm`/`precipSrc` on any other. The radar never enters it; `summary.radar.call` gives the radar's own call beside it.

Optional fields: `words` (the call in the site's terms: "dry at the start, then rain"), `mm` (the precipitation total behind a measured or modeled call), `rainMinutes`, `modelCall` (what HRRR alone says), `station` (the airport behind a measured call), and `observed` (a hand-checked call from station reports and race reports, kept beside the measured one when the race record has one).

### `summary`

Computed over the in-session minutes by `summarizeWeatherMinutes()`.

| Field | Meaning |
| --- | --- |
| `minutes` | In-session minutes. |
| `start`, `end` | The first and last in-session minute (a race's green flag and checkered flag): `{ t, airC, airSrc, trackC, trackSrc, rhPct, windKph, windDirDeg, gustKph, windSrc, rainMmH, precipSrc, sky, skySrc }`. `rainMmH` is the precipitation over the 15 minutes centred on the minute, as a rate; `sky` is the minute's sky category. |
| `air` | `{ meanC, minC, maxC, src }` |
| `track` | `{ meanC, minC, maxC, basis, src, sensorSpreadC }`. `basis` is `measured` when the trackside sensors cover at least half the window, else `modeled`, and the figures then come from that basis only (never a mix within one session, as in 08). `sensorSpreadC` is the median of `trackMaxC − trackMinC`. |
| `rh` | `{ meanPct, minPct, maxPct }` |
| `wind` | `{ meanKph, minKph, maxKph, gustMaxKph, fromDeg, src }`. `fromDeg` is the speed-weighted circular mean. |
| `precip` | `{ totalMm, minutes, before60Mm, src }`: the window's total, the minutes with any, and the hour before the window, from `precipMm` (so the radar's where it covers the minutes). |
| `radar` | Optional, present when any minute is `radar_mrms`: `{ coveredPct, totalMm, rainMinutes, firstRain, peakMmH, peakAt, maxCellMmH, before60Mm, call }` over the in-session minutes. `rainMinutes` and `firstRain` count minutes at 0.1 mm/h or more (the product's step); `peakMmH`/`peakAt` the highest footprint mean; `maxCellMmH` the wettest single cell. `call` is the radar's wet or dry call: `wet` at 0.2 mm or more over the footprint in the window, `mixed` when that rain came after a dry start (under 0.2 mm over the hour before, which the scans cover at least 80 %, and the window's first ten minutes together), else `dry`; null when the scans cover under 80 % of the window. 0.2 mm is the smallest amount a standard gauge reports as measurable rain (the ASOS bucket's step is 0.25 mm), it leaves the site's asphalt model about 92 % wet, and a 60-minute race at the product's lowest rate (0.1 mm/h) gathers only 0.1 mm, so a trace or ground clutter alone never makes a race wet. It is reported beside `wetDry`, not used for it. |
| `sky` | `{ category, minutes, airportCover, kMean, src }`. `minutes` counts in-session minutes by sky category (`clear`, `partly`, `overcast`); `category` is the most common (a tie goes to the cloudier), `rain` when `wetDry.call` is wet or mixed, `storm` when a minute's `rainCode` has a thunderstorm with rain. `airportCover` counts the airport's `skyCover` words; `kMean` is the mean `skyK`. |
| `coverage` | `{ airMeasuredPct, trackMeasuredPct, windMeasuredPct, precipMeasuredPct }`, shares of in-session minutes from a measured source. |

Every `src` in the summary is a map from source id to the number of in-session minutes it supplied.

## Checks

`node scripts/check-weather-minute.mjs` validates every file against this page: required fields, ids and units, minutes one apart with no gaps, each `*Src` from the table with a non-null value, `inSession` matching `window`, and `summary` and `wetDry` equal to what `scripts/lib/weather-minute.mjs` computes from the minutes. For radar it checks that the scans are even minutes in order with values that fit their status, that every minute's radar rain is the scan the rule picks (and that no minute has radar rain where the rule finds none), that `precipMm` is `radarMmH / 60` with the fallback kept, that the footprint is today's `mrms-track-footprints.json`, and, where the git-ignored extracts are present, that the scans are what they give. For the 2024–2026 files it also checks that a session's in-session means match 08's `weather_minute_sessions.csv` wherever the two windows are the same.
