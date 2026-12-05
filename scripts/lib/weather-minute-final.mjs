/**
 * After the session: the final minute file, and its upgrade when NOAA's
 * one-minute airport archive publishes.
 *
 * A recorded session's live file is built from what was knowable during the
 * session: incrementally fetched METARs and the HRRR forecast run of the day.
 * The final file is rebuilt the way 08 built 2024-2026, from the archives:
 *
 *   attempt 0  as soon as the recorder closes the session: the station's full
 *              METAR record for the weekend (late and corrected reports
 *              included), the archived HRRR once Open-Meteo has it (else the
 *              recorded forecast), and the trackside records the recorder kept
 *   attempt 1+ 3, 7, 14, 21, 30, 45 and 60 days after the session: the same,
 *              plus NOAA's one-minute ASOS data via IEM. NCEI publishes it
 *              monthly, so it typically lands between day 14 and day 45.
 *
 * Radar rain over the circuit comes from the MRMS archive at every attempt:
 * every two-minute scan the minutes can draw on, fetched again (injected
 * `fetchBytes`), its cells saved as the git-ignored extracts the 2024-2026 files
 * use; a scan the fetch cannot reach falls back to the one the recorder
 * archived during the session, and a scan neither has stays missing.
 *
 * Every minute keeps the source of the value it actually holds: a METAR minute
 * stays airport_metar until a one-minute value replaces it with airport_1min.
 * The file is the site's format (docs/data/WEATHER_MINUTE_FORMAT.md), written
 * to public/data/weather-minute/ beside the 2024-2026 files.
 * The ladder stops when the nearest station's one-minute data covers 99% of
 * the session's minutes, or after day 60 (the file then says so).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { sha256 } from './weather-archive.mjs';
import * as contract from './weather-minute-contract.mjs';
import * as core from './weather-minute-core.mjs';
import { WEATHER_MINUTE_DIR } from './weather-minute.mjs';
import { tracksideMinuteOf } from './weather-recorder.mjs';
import * as sources from './weather-sources.mjs';
import { MRMS_BUCKET, MRMS_PREFIX } from './mrms.mjs';
import { RADAR_RAW_REL, defaultFetchBytes, fetchScans, recordedScanEntries, scanTimesFor, scansOfEntries } from './weather-radar.mjs';

export const LEDGER_SCHEMA = 'brycecast.weather-minute-ledger.v1';
export const REFETCH_LADDER_DAYS = [3, 7, 14, 21, 30, 45, 60];
export const ONE_MIN_COMPLETE_PCT = 99;
export const HRRR_ARCHIVE_AFTER_DAYS = 2;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

export const finalPaths = (root) => ({
  outputDir: join(root, 'analysis/weather-minute/output'),
  // the site's own folder for minute files (docs/data/WEATHER_MINUTE_FORMAT.md)
  sessionsDir: join(root, WEATHER_MINUTE_DIR),
  ledgerPath: join(root, 'analysis/weather-minute/output/ledger.json'),
  rawWeatherDir: join(root, 'data/career/raw/weather')
});

const writeJsonAtomic = (path, payload) => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  renameSync(tmp, path);
};

export const readLedger = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { schema: LEDGER_SCHEMA, sessions: {} };
  }
};

/** When attempt `k` is due for a session whose rows closed at `closedMs`. */
export const attemptDueAt = (closedMs, k) => (k === 0 ? closedMs : closedMs + REFETCH_LADDER_DAYS[k - 1] * DAY);

/**
 * Which recorded sessions owe a final-file attempt now. `sessions` are rows of
 * the recorder archive's weather_sessions table.
 */
export const dueFinalizations = ({ sessions, ledger, nowMs, closeAfterMin = 30 }) => {
  const out = [];
  for (const row of sessions) {
    const plan = row.plan;
    const closedMs = core.msOfMinute(plan.rowsEnd + closeAfterMin);
    const recorded = row.state === 'recorded' || nowMs > closedMs + 60 * 60_000;
    if (!recorded) continue;
    const entry = ledger.sessions?.[plan.sessionId];
    if (entry?.state === 'final' || entry?.state === 'final_without_one_minute') continue;
    const k = entry?.attempts?.length ?? 0;
    if (k > REFETCH_LADDER_DAYS.length) continue;
    const dueAt = attemptDueAt(closedMs, k);
    if (dueAt <= nowMs) out.push({ sessionId: plan.sessionId, plan, attempt: k, dueAt: iso(dueAt) });
  }
  return out;
};

/** Sessions with a future attempt, for the post-race gate's next-run hint. */
export const nextFinalizationAt = ({ sessions, ledger, closeAfterMin = 30 }) => {
  let next = null;
  for (const row of sessions) {
    const plan = row.plan;
    const entry = ledger.sessions?.[plan.sessionId];
    if (entry?.state === 'final' || entry?.state === 'final_without_one_minute') continue;
    const k = entry?.attempts?.length ?? 0;
    if (k > REFETCH_LADDER_DAYS.length) continue;
    const at = attemptDueAt(core.msOfMinute(plan.rowsEnd + closeAfterMin), k);
    if (next === null || at < next) next = at;
  }
  return next === null ? null : iso(next);
};

const frameTag = (minute) => new Date(core.msOfMinute(minute)).toISOString().replace(/[-:]/g, '').slice(0, 13);

/** Save a raw response where 08's caches live, with its manifest entry. */
export const createRawStore = ({ root, rawWeatherDir, dryRun = false }) => (kind, relPath, text, { url, status, retrievedAt }) => {
  const path = join(rawWeatherDir, kind, relPath);
  const entry = { bytes: Buffer.byteLength(text, 'utf8'), httpStatus: status ?? 200, retrievedAt, sha256: sha256(text), url };
  if (dryRun) return { path, ...entry };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const manifestPath = join(rawWeatherDir, kind, 'manifest.json');
  let manifest = { files: {}, schema: 'brycecast-weather-raw-manifest.v1' };
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      /* a broken manifest is rewritten */
    }
  }
  manifest.files = { ...(manifest.files ?? {}), [relative(root, path)]: entry };
  manifest.files = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)));
  writeJsonAtomic(manifestPath, manifest);
  return { path, ...entry };
};

/** The trackside records the recorder archived for a session, decoded again. */
export const archivedTrackside = (archive, plan) => {
  const records = [];
  for (const payload of archive.payloadsFor({ endpointId: 'trackside_w_log' })) {
    // The recorder tags each batch with the session it was read for.
    const probes = archive.db.prepare('SELECT session_key FROM weather_probes WHERE payload_version_id = ?').all(payload.id);
    if (!probes.some((probe) => probe.session_key === plan.sessionKey)) continue;
    const receivedMs = Date.parse(payload.fetchedAt);
    for (const line of payload.text.split('\n')) {
      const decoded = core.decodeTracksideWRecord(line);
      if (!decoded) continue;
      const minute = tracksideMinuteOf(decoded, receivedMs, plan.timezone);
      if (minute !== null) records.push({ ...decoded, minute, source: 'racetools_trackside' });
    }
  }
  return records;
};

/**
 * Build one session's final file (attempt `attempt`). Network access is the
 * injected `fetchText` (and `radar.fetchBytes`); raw responses go through
 * `saveRaw`. `radar` is `{ footprint, fetchBytes, saveScans }` (saveScans
 * writes the extracts; scripts/lib/weather-radar.mjs saveExtractScans), or
 * null for no radar. Returns the file, the ledger attempt record and the
 * coverage it reached.
 */
export const finalizeSession = async ({ plan, venue, archive, attempt, fetchText = sources.fetchText, nowMs = Date.now(), saveRaw = null, closeAfterMin = 30, raceRecordFor = null, radar = null }) => {
  const frame = plan.frame ?? core.weekendFrame([plan.dateLocal], plan.timezone);
  const inputs = [];
  const fetchValid = async (kind, url, validate) => {
    const result = await fetchText(url);
    const ok = result.ok && validate(result.text);
    return { ok, result };
  };
  const span = `${frameTag(frame.startMinute)}_${frameTag(frame.endMinute)}`;
  const airports = [];
  for (const station of venue.stations) {
    let metarReports = null;
    const metarUrl = sources.iemMetarUrl(station.id, core.msOfMinute(frame.startMinute), core.msOfMinute(frame.endMinute));
    const metar = await fetchValid('metar', metarUrl, (text) => sources.looksLikeIemCsv(text));
    if (metar.ok) {
      metarReports = core.parseIemMetarCsv(metar.result.text, { elevationM: station.elevationM });
      const saved = saveRaw?.('iem-asos-metar', `${station.id}/${station.id}_${span}.csv`, metar.result.text, { url: metarUrl, status: metar.result.status, retrievedAt: iso(nowMs) });
      inputs.push({ source: `iem_metar:${station.id}`, url: metarUrl, retrievedAt: iso(nowMs), sha256: saved?.sha256 ?? sha256(metar.result.text), reports: metarReports.length });
    } else {
      // The archive's full record is unreachable: use what the recorder fetched.
      const fetches = archive.payloadsFor({ endpointId: `iem_metar:${station.id}` }).map((payload) => ({ fetchedAtMs: Date.parse(payload.fetchedAt), reports: core.parseIemMetarCsv(payload.text, { elevationM: station.elevationM }) }));
      metarReports = core.mergeMetarFetches(fetches).filter((report) => report.minute >= frame.startMinute && report.minute < frame.endMinute);
      inputs.push({ source: `iem_metar:${station.id}`, recorded: true, fetches: fetches.length, reports: metarReports.length, note: `full-record fetch failed: ${metar.result.error ?? 'unexpected body'}` });
    }
    let oneMin = null;
    if (attempt >= 1) {
      const url = sources.iemAsos1minUrl(station.id, core.msOfMinute(frame.startMinute), core.msOfMinute(frame.endMinute));
      const got = await fetchValid('1min', url, (text) => sources.looksLikeIemCsv(text));
      if (got.ok) {
        const parsed = core.parseIemAsos1minCsv(got.result.text);
        if (parsed.size > 0) {
          oneMin = parsed;
          const saved = saveRaw?.('iem-asos1min', `${station.id}/${station.id}_${span}.csv`, got.result.text, { url, status: got.result.status, retrievedAt: iso(nowMs) });
          inputs.push({ source: `iem_asos1min:${station.id}`, url, retrievedAt: iso(nowMs), sha256: saved?.sha256 ?? sha256(got.result.text), minutes: parsed.size });
        } else inputs.push({ source: `iem_asos1min:${station.id}`, url, retrievedAt: iso(nowMs), minutes: 0, note: 'not published yet' });
      } else inputs.push({ source: `iem_asos1min:${station.id}`, url, retrievedAt: iso(nowMs), error: got.result.error ?? 'unexpected body' });
    }
    airports.push({ station: station.id, metarReports, oneMin });
  }

  let hrrr = null;
  const d0 = frame.startLocal.slice(0, 10);
  const d1 = frame.endLocal.slice(0, 10);
  if (nowMs >= core.msOfMinute(frame.endMinute) + HRRR_ARCHIVE_AFTER_DAYS * DAY) {
    const url = sources.openMeteoHistoricalUrl(venue, d0, d1);
    const got = await fetchValid('hrrr', url, sources.looksLikeOpenMeteo);
    if (got.ok) {
      hrrr = core.parseOpenMeteo(got.result.text);
      const saved = saveRaw?.('open-meteo-minutely15', `${venue.trackId}/${d0}_${d1}.json`, got.result.text, { url, status: got.result.status, retrievedAt: iso(nowMs) });
      inputs.push({ source: 'open_meteo_hrrr_historical', url, retrievedAt: iso(nowMs), sha256: saved?.sha256 ?? sha256(got.result.text) });
    }
  }
  if (!hrrr) {
    const recorded = archive.payloadsFor({ endpointId: `open_meteo_hrrr_forecast:${venue.trackId}` }).at(-1);
    if (recorded) {
      hrrr = core.parseOpenMeteo(recorded.text);
      inputs.push({ source: 'open_meteo_hrrr_forecast_recorded', fetchedAt: recorded.fetchedAt, note: 'The archived HRRR was not available yet; the last forecast the recorder fetched stands in.' });
    }
  }

  const trackRecords = archivedTrackside(archive, plan);
  const trackside = core.tracksideMinutes(core.markHeldTrackside(trackRecords));
  const F = core.buildVenueFrame({ venue, frame, airports, hrrr, trackside });
  const { rows } = core.sessionMinuteRows(F, plan, { tracksideLabel: 'racetools_trackside' });
  const inSession = rows.filter((row) => row.inSession);
  const primary = venue.stations[0]?.id;
  const share = (predicate) => (inSession.length ? (100 * inSession.filter(predicate).length) / inSession.length : 0);
  // Coverage is the airport layer's own, whatever outranks it in the best value
  // (a session with trackside air still wants the airport's one-minute wind).
  const primaryOneMinPct = core.round(share((row) => row._.airportAirSrc === `${primary}_1min`), 1);
  const anyOneMinPct = core.round(share((row) => /_1min$/.test(row._.airportAirSrc ?? '')), 1);
  const lastRung = attempt >= REFETCH_LADDER_DAYS.length;
  const state = primaryOneMinPct >= ONE_MIN_COMPLETE_PCT ? 'final' : lastRung ? 'final_without_one_minute' : attempt === 0 ? 'recorded_awaiting_one_minute' : 'awaiting_one_minute';
  // A race the career dataset already holds with its result takes the race
  // record's window, as the 2024-2026 files do, where the recorded rows cover it.
  let raceRecord = raceRecordFor?.(plan) ?? null;
  if (raceRecord && (!rows.length || raceRecord.startMinute < rows[0]._.minute || raceRecord.endMinute > rows.at(-1)._.minute + 1)) raceRecord = null;
  const build = (radarArg) =>
    contract.buildContractFile({
      plan,
      venue,
      rows,
      airports,
      raceRecord,
      radar: radarArg,
      generatedBy: {
        script: 'scripts/weather-minute-postrace.mjs',
        state,
        revision: attempt + 1,
        generatedAt: iso(nowMs),
        oneMinute: { primaryPct: primaryOneMinPct, anyPct: anyOneMinPct, completeAtPct: ONE_MIN_COMPLETE_PCT },
        trackside: trackRecords.length
          ? { present: true, records: trackRecords.length, source: 'racetools_trackside' }
          : { present: false, note: 'No trackside weather record was recorded for this session; track temperature is the surface model.' },
        inputs
      }
    });
  let { file, faults } = build(null);
  // radar: every scan the file's minutes can draw on, from the archive bucket; the recorder's own where a fetch fails
  if (radar?.footprint && file.minutes.length) {
    const times = scanTimesFor(Date.parse(file.minutes[0].t), Date.parse(file.minutes.at(-1).t));
    const { got, failed } = await fetchScans({ footprint: radar.footprint, times, fetchBytes: radar.fetchBytes ?? defaultFetchBytes, concurrency: 8, nowMs: () => nowMs });
    const recorded = recordedScanEntries(archive, venue.trackId);
    const fromRecorder = failed.map((miss) => recorded.get(miss.t)).filter(Boolean);
    const saved = got.length ? radar.saveScans?.(got) ?? [] : [];
    inputs.push({
      source: 'mrms_preciprate',
      url: `${MRMS_BUCKET}/${MRMS_PREFIX}`,
      retrievedAt: iso(nowMs),
      scans: got.filter((e) => !e.absent).length,
      absent: got.filter((e) => e.absent).length,
      failed: failed.length,
      fromRecorder: fromRecorder.length,
      ...(saved.length ? { extracts: saved.map((path) => (path.includes(RADAR_RAW_REL) ? path.slice(path.indexOf(RADAR_RAW_REL)) : path)) } : {}),
      ...(failed.length ? { note: `${failed.length} scan(s) unreachable (first ${failed[0].t}: ${failed[0].error}); ${fromRecorder.length} taken from the recorder's archive` } : {})
    });
    ({ file, faults } = build({ footprint: radar.footprint, scans: scansOfEntries([...got, ...fromRecorder]) }));
  }
  const closedMs = core.msOfMinute(plan.rowsEnd + closeAfterMin);
  const nextAttempt = state === 'final' || state === 'final_without_one_minute' ? null : iso(attemptDueAt(closedMs, attempt + 1));
  return {
    file,
    faults,
    rows,
    state,
    record: { attempt, at: iso(nowMs), state, primaryOneMinPct, anyOneMinPct, hrrr: inputs.find((input) => input.source.startsWith('open_meteo'))?.source ?? null, rows: rows.length, window: file.window.basis },
    nextAttemptAt: nextAttempt
  };
};

export const writeFinal = ({ paths, sessionId, file, record, state, nextAttemptAt, plan }) => {
  contract.writeMinuteFile(join(paths.sessionsDir, `${sessionId}.json`), file);
  const ledger = readLedger(paths.ledgerPath);
  const prior = ledger.sessions?.[sessionId] ?? { attempts: [] };
  ledger.schema = LEDGER_SCHEMA;
  ledger.sessions = {
    ...(ledger.sessions ?? {}),
    [sessionId]: {
      trackId: plan.trackId,
      eventId: plan.eventId,
      windowEnd: core.isoMinute(plan.windowEndMinute),
      state,
      file: `${WEATHER_MINUTE_DIR}/${sessionId}.json`,
      attempts: [...prior.attempts, record],
      nextAttemptAt
    }
  };
  ledger.sessions = Object.fromEntries(Object.entries(ledger.sessions).sort(([a], [b]) => a.localeCompare(b)));
  writeJsonAtomic(paths.ledgerPath, ledger);
  return ledger;
};
