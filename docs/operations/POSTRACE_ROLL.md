# postrace:roll — the guarded post-race roll-forward (Brief T)

`npm run postrace:roll` codifies the manual post-race chain from
`docs/archive/handoffs/PHASE3_HANDOFF_2026-07-19.md` §4.2 and `docs/archive/handoffs/PHASE3_BRIEFS_O_T_2026-07-19.md`
Brief T into one command that hard-stops on any failure and writes a run report.

It **never deploys** and **never touches LaunchAgents or the live runner**.
Deploy stays separate and gated: push `main`, then run the release driver from
the private companion repo (see
[Release and data refresh](RELEASE_AND_DATA_REFRESH.md)).

## Usage

```bash
npm run postrace:roll:dry     # validate preflight only — runs no pipeline steps
npm run postrace:roll         # run the full chain (hard-stops on any failure)
```

Standings come from the official championship endpoint. `BRYCECAST_SQLITE_PATH` is
optional: when it names a capture archive, preflight checks the file and reads it
**read-only** (SQLite header check + best-effort immutable read). The roll-forward
writes canonical data, analysis outputs, and the UI data package into the working
tree — never the live archive.

## Pipeline order

History runs **before** the package (the package inventories `history-bryce.json`).
The package step is the **only** step that carries `BRYCECAST_ALLOW_EVENT_ROLL=1`,
and the script sets it only after preflight passes.

1. `career:import:indy-nxt:refresh`
2. `career:backfill:driver-identities`  ← folds duplicate driver records
3. `career:backfill:indy-nxt-report-details:refresh`
4. `career:backfill:indy-nxt-session-windows:refresh`
5. `career:backfill:indy-nxt-weather:refresh`
6. `career:race-weather`  ← weather for every career race, cache first
7. `weather:minute:postrace`  ← recorded session weather (2027 on): final file, then the one-minute upgrade
8. `career:validate`
9. `career:summary`
10. `career:coverage`
11. `postrace:lake-sync`  ← acquire + validate timing archives and replay feeds
12. `analytics:timing-coverage`
13. `analytics:timing-coverage:validate`
14. `ingest:history`  ← standings, before the package
15. `analytics:career-life-stats`  ← mileage, figures, travel legs
16. `analytics:career-life-stats:validate`
17. `analytics:career-atlas`
18. `analytics:career-atlas:validate`
19. `analytics:ui-data-package:refresh-validate`  ← `BRYCECAST_ALLOW_EVENT_ROLL=1`

`PIPELINE_STEPS` in `scripts/lib/postrace-roll-core.mjs` is the authority; this
list mirrors it.

The weather archive trails real time by several days. Until it has published a race
day in full, neither weather step caches it or writes a value from it: the race is
listed under `coverage.pending` in `analysis/career-weather/output/race-weather.json`,
the package carries it without weather, and the next roll asks again. The package
validator stops accepting a pending race after 30 days.

## Preflight (what `--dry-run` validates)

- The working directory is a BryceCast repo root with every pipeline script.
- `BRYCECAST_SQLITE_PATH`, when set, names a file whose header is a real SQLite
  database; `race_snapshots` is reported (row count).
- `npm` is on PATH.
- Roll intent: reports the committed `asOfDate`, the next upcoming event, and how
  many events roll out of the upcoming set today.

Any blocking preflight check fails the run **before any pipeline step executes**.

## Hard-stop

Any nonzero step exit halts the chain immediately: the failing step is recorded,
every later step is marked `skipped-after-failure`, and the command exits with the
failing step's exit code. Network-dependent steps (the `:refresh` imports,
backfills, `ingest:history`) run for real — run this where the network is
reachable, not inside a sandbox without DNS.

## Manual follow-ups (the script deliberately does NOT do these)

`MANUAL_FOLLOWUPS` in `scripts/lib/postrace-roll-core.mjs` is the authority; every
run report repeats it.

- **A new track** — `analytics:career-life-stats` stops and names it until it has a
  row in `analysis/career-life-stats/data/venue_facts.csv`.
- **Source gaps** — review the timing coverage ledger and late reports, then re-run.
- **Deploy** — still separate and reviewed: push `main`, then the release
  driver in the private companion repo.

## Run reports

Written to `analysis/postrace-roll-reports/postrace-roll-<mode>-<timestamp>.{json,md}`
(git-ignored run logs). Each report carries preflight results, roll intent, per-step
status and exit codes, the upcoming-set diff (what rolled), the manual follow-ups,
and an explicit "never did" list.

## Unattended trigger

`scripts/postrace-auto.mjs` runs this chain hourly when a session has ended; see
"Automated publication" in
[Release and data refresh](RELEASE_AND_DATA_REFRESH.md).
