# BryceCast

**Live timing capture, race replay, and career analytics for INDY NXT driver Bryce Aron, reconstructed from public 1 Hz timing feeds.**

Public Race Control feeds carry no GPS and no telemetry; the only positional signal is the timestamp when a car crosses a timing loop in the track. BryceCast polls that feed every second, decodes loop crossings into laps, track sections, and on-track passes, joins them to weather and eight seasons of career results, and publishes the analysis at **[brycecast.com](https://brycecast.com)**. This repo holds the complete stack: collectors, content-addressed SQLite archive, seven-series importers, validated analysis jobs, React front end, and post-race automation.

[Explainer film](#explainer-film) · [Live site](https://brycecast.com) · [Case studies](docs/case-studies/README.md) · [Architecture](docs/engineering/ARCHITECTURE.md) · [Run it locally](#run-it-locally) · [Data sources](DATA_SOURCES.md)

## Explainer film

https://github.com/user-attachments/assets/27a2021e-64cc-4547-a50e-f1e3826ab430

*10-minute walkthrough: turning 1 Hz Race Control crossings into race replays, section pace maps, pass placement, track-temperature physics, and an eight-season career archive at [brycecast.com](https://brycecast.com).*

![Section pace map for the 2024 Grand Prix of Portland, built from timing-loop crossings](docs/evidence/race-section-heat-map.png)

*2024 Grand Prix of Portland (started 6th, finished 3rd): median pace per timing section against the field across 32 green-flag laps (416 section times), built solely from timing loops. Gold marks front-of-field pace (Turns 2–3, Turn 12); ink marks time lost (Turn 9, front straight).*

## Capabilities

- **Live session tracking:** 1 Hz running order, gaps, and flag state alongside near-track weather with wind direction rotated into the track map's orientation.
- **Race replay:** Full replay of all 45 INDY NXT races (2024–2026) served through the same data contract as live sessions.
- **Section pace maps:** Race and qualifying pace per timing section, ranked against the field and filterable by race phase, single lap, average, or median.
- **Pass placement:** Running-order changes bracketed between two named timing loops.
- **Career archive:** Every session of Bryce's career since 2019 across 10 series with teammate, rival, and full-field context.

## Scale

| Metric | Scope |
| --- | --- |
| **8 seasons, 10 series** | 99 events, 533 sessions, 46 tracks (2019–2026): SCCA Super Tour, F1600, Right Coast Formula F, Formula Ford, GB3, Euroformula Open, Formula Regional Oceania, USF Pro 2000, IMSA, INDY NXT |
| **75,740 laps** | Lap-level records plus 9,826 session results across 683 drivers |
| **~690,000 loop passages** | Every car over every loop across 143 INDY NXT sessions at 0.0001 s resolution, deduplicated from feed resends |
| **45 of 45 races** | Complete timing and replay coverage for INDY NXT races (2024–2026) |
| **1 Hz capture** | One Race Control snapshot per second while cars are on track (~6 GB production archive) |
| **135 weather-joined sessions** | Hourly conditions matched to exact session time windows and track coordinates |

Run `npm run portfolio:stats` to recompute every figure into [`docs/evidence/portfolio-stats.json`](docs/evidence/portfolio-stats.json) with dates, definitions, and source hashes. Coverage gaps and modeled values are documented in the [case studies](docs/case-studies/README.md).

## Architecture

```text
collect ──► archive ──► normalize ──► analyze ──► serve
```

- **Collect:** One supervised runner polls Race Control (5 min idle → 15 s pre-session → 1 s live → cool-down). Dedicated importers pull historical seasons from series results services, timing PDFs, and public archives.
- **Archive:** SQLite stores each distinct snapshot payload once under its SHA-256 hash; every 1 Hz observation references that hash. Raw source files are retained byte-for-byte with hashes.
- **Normalize:** Seven series formats map into one career model (drivers, teams, cars, tracks, sessions, laps), recording the source and trust tier behind every fact.
- **Analyze:** Python and Node jobs decode loops into laps and sections, bracket passes, reconcile qualifying formats, join weather, and compare teammates and rivals. Each job ships with a validator that fails the build on error.
- **Serve:** Packaged dated JSON feeds the React app. An hourly post-race job detects new sessions, reruns the pipeline, verifies outputs, and rebuilds the site.

**Stack:** TypeScript, React 19, Vite, Recharts · Node.js 24 (collectors, API, automation) · Python (analysis) · SQLite · GitHub Actions · Production on a Mac mini.

## Engineering highlights

Each highlight links to a case study covering method, validation evidence, and limits.

- **Section pace maps without GPS** ([case study](docs/case-studies/01-heatmaps-without-gps.md))
  - Decodes raw timing-loop clocks into laps, reconciles loop distances against circuit geometry, and projects official timing sections onto curated track outlines.
  - **Verified:** 1,098 of 1,101 of Bryce's reconstructed laps match official section results across the 24 races of 2024–2025 with official lap times (the other 3 trace to one red-flag lap split in two by official results). Since both come from the same timing system, this proves zero lost, doubled, or misassigned crossings.
- **Pass placement between timing loops** ([case study](docs/case-studies/02-pass-placement.md))
  - Rebuilds running order at every timing loop to bracket each pass between two named track points, claiming no sub-section precision.
  - **Verified:** 99.65% mean pairwise concordance with official lap-chart order across 28 validated races.
- **Content-addressed archive** ([case study](docs/case-studies/08-sqlite-archive.md))
  - 1 Hz capture grew the legacy SQLite database by ~1.3 GB/hour; an audit found 94% of stored bytes were duplicate payloads.
  - **Fix & test:** Stores each distinct payload once by SHA-256 hash with timestamped observation rows. A repeatable migration test rehydrates all 600 synthetic snapshots byte-identically.
- **Live reliability after a capture failure** ([case study](docs/case-studies/06-live-reliability.md))
  - Overlapping collectors and monitors exhausted the host process table during a Road America drill, dropping 26 minutes of capture (the gap stays in the published record).
  - **Fix:** Rebuilt around a single ingestor owning polling and persistence, governed by explicit lifecycle phases, lock aging, and a process budget; all viewers read from its cache.
- **One qualifying model across incompatible formats** ([case study](docs/case-studies/03-qualifying.md))
  - Unifies group sessions, combined grids, doubleheaders, reverse grids, and two-lap oval averages with explicit per-format rules.
  - Links a qualifying result to a race only when confirmed by the official grid, leaving rank blank when the source omits it.
- **Weather with temporal and spatial precision** ([case study](docs/case-studies/04-weather-and-wind.md))
  - Joins hourly weather only to source-backed session time windows; 78 date-only sessions are skipped.
  - Converts meteorological "from" wind bearings to travel direction and rotates arrows into each track map's orientation.
- **Leakage detection in predictive models** ([case study](docs/case-studies/05-models-and-leakage.md))
  - Backtesting caught that the lowest-error finishing-position model relied on post-race information.
  - Rejected as a leakage control; failed candidates and null results remain documented, and the site publishes no forecasts.
- **Career data of unequal depth** ([case study](docs/case-studies/07-career-and-competitors.md))
  - Normalizes comparable fields across 2019 F1600 through 2026 INDY NXT, records what each source supports, and keeps series-specific depth in series views with no imputation of missing values.

See the [engineering atlas](docs/engineering/ENGINEERING_ATLAS.md) for caution and restart analysis, race narratives, identity matching, archive discovery, and integrity checks.

## Data integrity

- **Provenance on every fact:** Each record stores its source and trust tier; measured values stay separate from derived ones in both schema and UI.
- **No silent interpolation:** Missing data renders as missing, metrics report their denominators, and sections with too few clean laps stay uncolored.
- **Full negative record:** Known capture gaps, excluded sessions, and rejected models stay published alongside valid results.
- **Gated by CI:** Every change builds the app and runs `npm run test:publication`.

## Run it locally

Requires **Node.js 24**.

```bash
npm ci --ignore-scripts
npm run build
npm run demo
```

Open **http://127.0.0.1:4173** to run the production app against the dated snapshot included in this repo (Races, Tracks, and Career work offline with zero live polling).

To validate or regenerate the full pipeline and replay all 45 races, restore the checksum-verified source archive (~855 MB; commands in the [development guide](docs/engineering/DEVELOPMENT.md)):

```bash
npm run data:restore
```

The live host's 6 GB working SQLite archive is the only component not published.

Self-contained examples (no data download required):

```bash
npm run example:timing   # production lap decoder on synthetic crossings, including a pit-lane finish
npm run example:sqlite   # archive migration on a synthetic 600-snapshot database
```

## Repository layout

- `src/`: React and TypeScript app (screens, typed data adapters, track geometry, section rendering).
- [scripts/](scripts/README.md): collectors, importers, API server, post-race automation, and validators.
- [analysis/](analysis/README.md): analysis jobs, outputs, and dated audits.
- [data/](data/README.md): source manifests, coverage and validation reports, and schemas.
- `examples/`: synthetic demos of the timing decoder and SQLite archive migration.
- [docs/](docs/README.md): architecture, case studies, contracts, and runbooks; [docs/archive/](docs/archive/README.md) holds development drills, audits, and design briefs.

Production host deployment scripts live in a separate private repository.

## Data sources and credits

BryceCast is a non-commercial project built on openly published data:

- **Live & recorded timing:** **INDYCAR Race Control**, **[RaceTools](https://racetools.com)**, and **[Timing71](https://www.timing71.org)**
- **Career results:** Each series' official results service
- **Weather & track geometry:** **[Open-Meteo](https://open-meteo.com)** and **OpenStreetMap** contributors

[DATA_SOURCES.md](DATA_SOURCES.md) lists every source, what was taken, and how it was collected. All data remains the property of its publishers; if you represent one and want material removed, open an issue or contact me through my GitHub profile.

## History and license

Development began June 8, 2026; see [DEVELOPMENT_HISTORY.md](docs/project/DEVELOPMENT_HISTORY.md) for milestones.

Code is [MIT licensed](LICENSE). Third-party data, photographs, logos, and track maps remain with their respective owners.
