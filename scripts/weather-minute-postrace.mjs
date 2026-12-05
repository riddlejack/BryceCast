#!/usr/bin/env node
/**
 * weather:minute:postrace — final minute files for recorded sessions
 * (scripts/lib/weather-minute-final.mjs).
 *
 * Reads the recorder's archive READ-ONLY (data/live/weather-minute/, or
 * BRYCECAST_WEATHER_MINUTE_DIR on the automation clone, pointing at the
 * production checkout's directory) and, for each recorded session whose next
 * attempt is due, writes
 *
 *   public/data/weather-minute/<sessionId>.json   the session's file, in the site's
 *                                                 format (docs/data/WEATHER_MINUTE_FORMAT.md),
 *                                                 checked by the format's validator first
 *   public/data/weather-minute/index.json         rebuilt by the format owner's script
 *                                                 (build-weather-minute.mjs --index-only)
 *   analysis/weather-minute/output/ledger.json    attempts, and when the next is due
 *   data/career/raw/weather/<source>/...          raw responses, with their manifest
 *   data/career/raw/weather/mrms-preciprate/...   the radar scans' cells over the circuit
 *                                                 (each scan's key and sha256; no GRIB kept)
 *
 * A race the career dataset already holds with its result gets the race
 * record's window (green flag to checkered flag), as the 2024-2026 files do.
 *
 * It is a step of postrace:roll and runs on its own from postrace-auto when only
 * a re-fetch is due. With nothing due it exits 0 without touching a file.
 *
 *   --dry-run          list what is due, fetch nothing
 *   --session <id>     only this session
 *   --now <iso>        pretend it is this time (testing)
 *   --json             print the result as JSON
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { defaultRoot } from './lib/race-poller-core.mjs';
import { openWeatherArchive, weatherMinutePaths } from './lib/weather-archive.mjs';
import { raceRecordFromDataset, rebuildMinuteIndex } from './lib/weather-minute-contract.mjs';
import { createRawStore, dueFinalizations, finalPaths, finalizeSession, nextFinalizationAt, readLedger, writeFinal } from './lib/weather-minute-final.mjs';
import { venueFor } from './lib/weather-recorder.mjs';
import { footprintFor, readFootprints, saveExtractScans } from './lib/weather-radar.mjs';

const argValue = (name, fallback = null) => {
  const inline = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const root = process.env.BRYCECAST_ROOT || defaultRoot;
const dryRun = hasFlag('dry-run');
const asJson = hasFlag('json');
const only = argValue('session');
const nowMs = argValue('now') ? Date.parse(argValue('now')) : Date.now();
const say = (line) => (asJson ? null : console.log(line));

const archivePath = weatherMinutePaths(root).sqlitePath;
const paths = finalPaths(root);
if (!existsSync(archivePath)) {
  say(`weather:minute:postrace — no recorder archive at ${archivePath}; nothing to do.`);
  if (asJson) console.log(JSON.stringify({ ok: true, archive: null, due: [] }));
  process.exit(0);
}

const venues = JSON.parse(readFileSync(join(root, 'data/weather/indy-nxt-weather-venues.json'), 'utf8')).venues;
const archive = openWeatherArchive(archivePath, { readOnly: true });
const ledger = readLedger(paths.ledgerPath);
const sessions = archive.listSessions().filter((row) => !only || row.session_id === only);
const due = dueFinalizations({ sessions, ledger, nowMs });
say(`weather:minute:postrace — ${new Date(nowMs).toISOString()}${dryRun ? ' (dry run)' : ''}`);
say(`  archive: ${archivePath} (${sessions.length} session(s))`);
say(`  due: ${due.length ? due.map((entry) => `${entry.sessionId} attempt ${entry.attempt}`).join(', ') : 'none'}`);

let dataset;
const raceRecordFor = (plan) => {
  if (dataset === undefined) {
    try {
      dataset = JSON.parse(readFileSync(join(root, 'data/career/career.dataset.json'), 'utf8'));
    } catch {
      dataset = null;
    }
  }
  return raceRecordFromDataset(dataset, plan.sessionId);
};

const results = [];
let wrote = 0;
if (!dryRun) {
  const saveRaw = createRawStore({ root, rawWeatherDir: paths.rawWeatherDir });
  let footprints = null;
  try {
    footprints = readFootprints(root);
  } catch {
    say('  radar: no data/weather/mrms-track-footprints.json; files are built without radar');
  }
  for (const entry of due) {
    const venue = venueFor(venues, { trackId: entry.plan.trackId });
    if (!venue) {
      results.push({ sessionId: entry.sessionId, ok: false, error: `no venue for ${entry.plan.trackId}` });
      continue;
    }
    try {
      const footprint = footprints ? footprintFor(footprints, entry.plan.trackId) : null;
      const radar = footprint ? { footprint, saveScans: (entries) => saveExtractScans(root, footprint, entries) } : null;
      const out = await finalizeSession({ plan: entry.plan, venue, archive, attempt: entry.attempt, nowMs, saveRaw, raceRecordFor, radar });
      if (out.faults.length) throw new Error(`the file breaks the format: ${out.faults.slice(0, 3).join('; ')}`);
      writeFinal({ paths, sessionId: entry.sessionId, file: out.file, record: out.record, state: out.state, nextAttemptAt: out.nextAttemptAt, plan: entry.plan });
      wrote += 1;
      results.push({ sessionId: entry.sessionId, ok: true, ...out.record, nextAttemptAt: out.nextAttemptAt });
      say(`  ${entry.sessionId}: ${out.state}; one-minute ${out.record.primaryOneMinPct}% (nearest station); next ${out.nextAttemptAt ?? 'none'}`);
    } catch (error) {
      results.push({ sessionId: entry.sessionId, ok: false, error: String(error?.message ?? error) });
      say(`  ${entry.sessionId}: FAILED — ${error?.message ?? error}`);
    }
  }
}
if (wrote) {
  const index = rebuildMinuteIndex(root);
  say(`  index: ${index.ok ? 'rebuilt' : `FAILED (exit ${index.status}): ${index.output.slice(0, 300)}`}`);
  if (!index.ok) results.push({ sessionId: null, ok: false, error: `index rebuild failed: ${index.output.slice(0, 300)}` });
}
const next = nextFinalizationAt({ sessions, ledger: readLedger(paths.ledgerPath) });
say(`  next attempt due: ${next ?? 'none'}`);
archive.close();
if (asJson) console.log(JSON.stringify({ ok: results.every((result) => result.ok), due: due.map(({ plan, ...rest }) => rest), results, next }, null, 2));
process.exitCode = results.every((result) => result.ok) ? 0 : 1;
