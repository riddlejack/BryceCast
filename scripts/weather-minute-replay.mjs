#!/usr/bin/env node
/**
 * weather:minute:replay — prove the live session-weather path without a live race.
 *
 * Plays a finished session through the real recorder and the real post-race
 * job on a fake clock, one minute at a time, with every network call answered
 * from the raw files 08 cached for 2024-2026, then compares what the recorder
 * wrote with 08's minute values for the same session, and the final file with
 * the site's own 2024-2026 file for it (public/data/weather-minute/, written by
 * scripts/build-weather-minute.mjs from 08's table): the two producers of the
 * format must agree to the value.
 *
 * The fake sources behave like the real ones in the ways that matter:
 *   METAR        a report becomes visible 11 minutes after its observation time
 *                (the lag measured against IEM on 2026-12-04)
 *   one-minute   NOAA's archive is empty until 12 days after the session
 *   HRRR         the archived 15-minute values (a past forecast run cannot be
 *                fetched again, so the live forecast is stood in for by 08's
 *                archived HRRR: this tests the plumbing, not forecast skill)
 *   trackside    a session with RaceTools data is replayed as a `$W` log
 *                written minute by minute, as a licensed timing client would
 *   runner       the live runner's status and event log, from the session's
 *                capture (live_started at its first frame, cooldown at its last)
 *
 *   --source-root <dir>   checkout holding data/career/raw/weather and 08's
 *                         analysis/performance-throughlines/work (default: this repo)
 *   --case <id>           nashville-2026 | barber-2025 | all (default all)
 *   --keep                keep the temporary work directory
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { defaultRoot } from './lib/race-poller-core.mjs';
import { openWeatherArchive, weatherMinutePaths } from './lib/weather-archive.mjs';
import { raceRecordFromDataset } from './lib/weather-minute-contract.mjs';
import * as core from './lib/weather-minute-core.mjs';
import { WEATHER_MINUTE_DIR, validateWeatherMinuteFile } from './lib/weather-minute.mjs';
import { createRawStore, dueFinalizations, finalPaths, finalizeSession, readLedger, writeFinal } from './lib/weather-minute-final.mjs';
import { createTracksideReaders, createWeatherRecorder, venueFor } from './lib/weather-recorder.mjs';

const argValue = (name, fallback = null) => {
  const inline = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
};

const repoRoot = defaultRoot;
const sourceRoot = argValue('source-root', repoRoot);
const which = argValue('case', 'all');
const keep = process.argv.includes('--keep');
const METAR_LAG_MIN = 11;
const ONE_MIN_PUBLISH_DAYS = 12;

export const CASES = {
  'nashville-2026': {
    sessionId: 'session_indy_nxt_2026_6755',
    officialEventId: '5538',
    officialSessionId: '6755',
    eventName: 'INDY NXT by Firestone Music City Grand Prix',
    sessionName: 'Race',
    scheduledStart: '2026-07-19T17:05:00Z',
    scheduledEnd: '2026-07-19T18:00:00Z',
    capture: 'analysis/replay-feeds/output/feeds/rc_capture_session_indy_nxt_2026_6755.ndjson.gz',
    trackside: false
  },
  'barber-2025': {
    sessionId: 'session_indy_nxt_2025_6445',
    officialEventId: '5487',
    officialSessionId: '6445',
    eventName: 'INDY NXT by Firestone Grand Prix of Alabama',
    sessionName: 'Race',
    scheduledStart: '2025-05-04T15:30:00Z',
    scheduledEnd: '2025-05-04T16:22:00Z',
    liveStarted: '2025-05-04T15:30:00Z',
    cooldownStarted: '2025-05-04T16:22:00Z',
    capture: null,
    trackside: true
  }
};

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** 08's minute rows for one session, from its work file. */
const load08Rows = (sessionId) => {
  const path = join(sourceRoot, 'analysis/performance-throughlines/work/weather_minute.csv.gz');
  const text = gunzipSync(readFileSync(path)).toString('utf8');
  const lines = text.split('\n');
  const keepLines = [lines[0], ...lines.filter((line) => line.startsWith(`${sessionId},`))];
  return core.parseCsv(keepLines.join('\n'));
};

const tagOf = (text) => {
  const m = text.match(/(\d{8})T(\d{4})/);
  return m ? Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8), +m[2].slice(0, 2), +m[2].slice(2, 4)) : null;
};

/** The cached file whose span holds [startMs, endMs). */
const cachedCsv = (kind, station, startMs, endMs) => {
  const dir = join(sourceRoot, 'data/career/raw/weather', kind, station);
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    const [a, b] = name.replace('.csv', '').split('_').slice(1).map(tagOf);
    if (a !== null && b !== null && a <= startMs && b >= endMs) return readFileSync(join(dir, name), 'utf8');
  }
  return null;
};

const filterCsv = (text, keepRow) => {
  const lines = text.split('\n');
  const header = lines[0];
  const cols = header.split(',');
  const validIndex = cols.findIndex((col) => col === 'valid' || col === 'valid(UTC)');
  const out = [header];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const valid = line.split(',')[validIndex];
    const ms = Date.parse(`${valid.replace(' ', 'T')}Z`);
    if (Number.isFinite(ms) && keepRow(ms)) out.push(line);
  }
  return `${out.join('\n')}\n`;
};

/** Answers the recorder's and the post-race job's requests from the caches. */
const createFakeNetwork = ({ clock, venue, sessionEndMs, log }) => async (url) => {
  const u = new URL(url);
  log.push({ at: new Date(clock.now).toISOString(), host: u.host, path: u.pathname });
  const ok = (text) => ({ ok: true, status: 200, text, latencyMs: 300, error: null });
  if (u.pathname.endsWith('/asos.py') || u.pathname.endsWith('/asos1min.py')) {
    const kind = u.pathname.endsWith('/asos.py') ? 'iem-asos-metar' : 'iem-asos1min';
    const station = u.searchParams.get('station');
    const sts = Date.parse(u.searchParams.get('sts'));
    const ets = Date.parse(u.searchParams.get('ets'));
    const cached = cachedCsv(kind, station, Math.min(sts, ets - 1), Math.min(ets, clock.now)) ?? cachedCsv(kind, station, sts, sts + 60_000);
    if (!cached) return ok(kind === 'iem-asos-metar' ? 'station,valid,lon,lat,elevation,tmpf\n' : 'station,station_name,lat,lon,valid(UTC),tmpf\n');
    if (kind === 'iem-asos1min' && clock.now < sessionEndMs + ONE_MIN_PUBLISH_DAYS * 86_400_000) return ok(`${cached.split('\n')[0]}\n`);
    const visibleUntil = kind === 'iem-asos-metar' ? clock.now - METAR_LAG_MIN * 60_000 : Infinity;
    return ok(filterCsv(cached, (ms) => ms >= sts && ms < ets && ms <= visibleUntil));
  }
  if (u.host.includes('open-meteo.com')) {
    const file = join(sourceRoot, 'data/career/raw/weather/open-meteo-minutely15', venue.trackId, `${u.searchParams.get('start_date')}_${u.searchParams.get('end_date')}.json`);
    if (!existsSync(file)) return { ok: false, status: 404, text: '{}', latencyMs: 50, error: 'HTTP 404' };
    return ok(readFileSync(file, 'utf8'));
  }
  return { ok: false, status: 404, text: '', latencyMs: 10, error: 'HTTP 404' };
};

/** RaceTools `$W` lines rebuilt from 08's trackside columns, one per minute. */
const tracksideLinesFrom08 = (rows, timeZone) =>
  rows
    .filter((row) => row.rt_airTempC !== '' && row.trackTempSensors !== '')
    .map((row) => {
      const minute = core.minuteOfIso(row.utcIso);
      const local = core.localIsoOfMinute(minute, timeZone);
      const [hh, mm] = local.slice(11, 16).split(':').map(Number);
      const sensors = Object.fromEntries(row.trackTempSensors.split(';').map((pair) => pair.split(':')).map(([name, value]) => [name, Number(value)]));
      const toF = (c) => Math.round(Number(c) * 1.8 + 32);
      return {
        minute,
        line: core.encodeTracksideWRecord({
          seq: minute % 4096,
          todSeconds: hh * 3600 + mm * 60 + 30,
          airF: toF(row.rt_airTempC),
          rh: Math.round(Number(row.rt_rhPct)),
          baroInHg: Math.round((Number(row.rt_stationPressureHpa) / 33.8639) * 100) / 100,
          wsRaw: Math.round(Number(row.rt_windRaw)),
          wdRaw: Math.round((Number(row.rt_windDirDeg) * 256) / 360),
          sensors,
          hiF: row.rt_heatIndexC === '' ? null : toF(row.rt_heatIndexC),
          dpF: toF(row.rt_dewPointC)
        })
      };
    });

const compare = (rows, ref, pairs) => {
  const byT = new Map(ref.map((row) => [row.utcIso, row]));
  const out = {};
  for (const [key, refKey] of Object.entries(pairs)) {
    let n = 0;
    let equal = 0;
    let sumAbs = 0;
    let maxAbs = 0;
    for (const row of rows) {
      const other = byT.get(row.t);
      if (!other) continue;
      const a = row[key];
      const b = other[refKey] === '' ? null : other[refKey];
      n += 1;
      if (typeof a === 'string' || (a === null && b !== null && Number.isNaN(Number(b)))) {
        if ((a ?? null) === (b ?? null)) equal += 1;
        continue;
      }
      if (a === null && b === null) {
        equal += 1;
        continue;
      }
      if (a === null || b === null) continue;
      const d = Math.abs(a - Number(b));
      sumAbs += d;
      maxAbs = Math.max(maxAbs, d);
      if (d <= 0.011) equal += 1;
    }
    out[key] = { rows: n, equal, meanAbs: core.round(sumAbs / Math.max(1, n), 3), maxAbs: core.round(maxAbs, 3) };
  }
  return out;
};

const tierShare = (rows, key) => {
  const counts = {};
  for (const row of rows) {
    const id = row[key] ?? 'missing';
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
};

/** The final file against the site's file for the same session, minute by minute and as a whole. */
const MINUTE_FIELDS = ['inSession', 'airC', 'airSrc', 'trackC', 'trackMinC', 'trackMaxC', 'trackSrc', 'rhPct', 'dewC', 'windKph', 'windDirDeg', 'gustKph', 'windSrc', 'precipMm', 'precipSrc', 'ghiWm2', 'skySrc', 'skyCover', 'cloudPct', 'skyK', 'rainCode', 'airStation', 'windStation', 'skyStation', 'dewSrc', 'gustSrc'];
const compareWithSite = (mine, site) => {
  const byT = new Map(site.minutes.map((m) => [m.t, m]));
  const common = mine.minutes.filter((m) => byT.has(m.t));
  const fields = {};
  const firstDiffs = [];
  for (const key of MINUTE_FIELDS) {
    let equal = 0;
    for (const m of common) {
      const a = m[key] ?? null;
      const b = byT.get(m.t)[key] ?? null;
      if (a === b) equal += 1;
      else if (firstDiffs.length < 8) firstDiffs.push({ t: m.t, key, mine: a, site: b });
    }
    fields[key] = equal === common.length ? 'all' : `${equal}/${common.length}`;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    minutes: { mine: mine.minutes.length, site: site.minutes.length, common: common.length },
    window: { mine: mine.window, site: { start: site.window.start, end: site.window.end, basis: site.window.basis } },
    windowSame: mine.window.start === site.window.start && mine.window.end === site.window.end,
    fieldsEqual: fields,
    firstDiffs,
    summarySame: same(mine.summary, site.summary),
    summaryDiffKeys: Object.keys(site.summary).filter((k) => !same(mine.summary[k], site.summary[k])),
    wetDry: { mine: [mine.wetDry.call, mine.wetDry.source], site: [site.wetDry.call, site.wetDry.source] },
    stationsSame: same(mine.stations, site.stations),
    sourcesSame: same(mine.sources.map((s) => s.id), site.sources.map((s) => s.id)),
    validatorFaults: validateWeatherMinuteFile(mine).slice(0, 5),
    // everything but the producer's own bookkeeping (generatedBy) and the
    // window's provenance notes (the site keeps 08's window, this the capture's)
    wholeFileSame: same(
      { ...mine, generatedBy: null, window: { start: mine.window.start, end: mine.window.end, basis: mine.window.basis, detail: mine.window.detail } },
      { ...site, generatedBy: null, window: { start: site.window.start, end: site.window.end, basis: site.window.basis, detail: site.window.detail } }
    )
  };
};

export const runCase = async (id, { workRoot }) => {
  const spec = CASES[id];
  const venues = readJson(join(repoRoot, 'data/weather/indy-nxt-weather-venues.json')).venues;
  const calendar = readJson(join(repoRoot, 'public/data/indy-nxt-calendar.json'));
  const calendarEvent = calendar.events.find((event) => event.id.endsWith(`_${spec.officialEventId}`));
  const venue = venueFor(venues, { trackId: calendarEvent.track.id });
  const ref = load08Rows(spec.sessionId);
  const caseRoot = join(workRoot, id);
  mkdirSync(caseRoot, { recursive: true });
  const paths = weatherMinutePaths(caseRoot, {});
  const clock = { now: 0 };
  const startMs = Date.parse(spec.scheduledStart);
  const endMs = Date.parse(spec.scheduledEnd);

  // The runner's view, from the capture's first and last frame.
  let liveStartedMs = spec.liveStarted ? Date.parse(spec.liveStarted) : null;
  let cooldownMs = spec.cooldownStarted ? Date.parse(spec.cooldownStarted) : null;
  let captureLines = [];
  if (spec.capture) {
    captureLines = gunzipSync(readFileSync(join(sourceRoot, spec.capture))).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    liveStartedMs = Date.parse(captureLines[0].checkedAt);
    cooldownMs = Date.parse(captureLines.at(-1).checkedAt);
  }
  const runnerSession = { eventId: spec.officialEventId, eventSessionId: spec.officialSessionId, eventName: spec.eventName, sessionName: spec.sessionName, name: spec.sessionName };
  const readRunnerStatus = async () => ({
    updatedAt: new Date(clock.now).toISOString(),
    phase: clock.now >= liveStartedMs && clock.now < cooldownMs ? 'LIVE' : 'IDLE',
    currentSession: clock.now >= liveStartedMs && clock.now < cooldownMs ? runnerSession : null,
    nextSession: clock.now < startMs ? { ...runnerSession, startsAt: spec.scheduledStart, source: 'trackactivity_nxt' } : null,
    upcomingSessions: clock.now < endMs + 2 * 3_600_000 ? [{ ...runnerSession, startsAt: spec.scheduledStart, endsAt: spec.scheduledEnd, source: 'trackactivity_nxt' }] : []
  });
  const readRunnerEvents = async () => [
    ...(clock.now >= liveStartedMs ? [{ at: new Date(liveStartedMs).toISOString(), type: 'session_boundary', action: 'live_started', session: runnerSession }] : []),
    ...(clock.now >= cooldownMs ? [{ at: new Date(cooldownMs).toISOString(), type: 'session_boundary', action: 'cooldown_started', session: runnerSession }] : [])
  ];

  // The runner's raw timing lines appear as the capture's frames come due; the
  // trackside reader scans them for a weather record exactly as it would live.
  const runnerRawDir = join(caseRoot, 'runner-raw');
  mkdirSync(runnerRawDir, { recursive: true });
  const rawPath = join(runnerRawDir, `timing-${spec.officialEventId}-${spec.officialSessionId}.jsonl`);
  let captureIndex = 0;
  const wLogPath = spec.trackside ? join(caseRoot, 'trackside-w.log') : null;
  const wLines = spec.trackside ? tracksideLinesFrom08(ref, venue.timezone) : [];
  let wIndex = 0;
  const readers = createTracksideReaders({ runnerRawDir, wLogPath });
  const readTrackside = async (args) => {
    while (captureIndex < captureLines.length && Date.parse(captureLines[captureIndex].checkedAt) <= clock.now) {
      const frame = captureLines[captureIndex];
      appendFileSync(rawPath, `${JSON.stringify({ capturedAt: frame.checkedAt, eventId: spec.officialEventId, eventSessionId: spec.officialSessionId, payload: frame.raw?.timing ?? null })}\n`);
      captureIndex += 1;
    }
    if (wLogPath) {
      // a `$W` record for minute m is written during minute m (at :30)
      while (wIndex < wLines.length && core.msOfMinute(wLines[wIndex].minute) + 30_000 <= clock.now) {
        appendFileSync(wLogPath, `${wLines[wIndex].line}\r\n`, 'latin1');
        wIndex += 1;
      }
    }
    return readers(args);
  };

  const netLog = [];
  const fetchText = createFakeNetwork({ clock, venue, sessionEndMs: cooldownMs ?? endMs, log: netLog });
  const recorder = createWeatherRecorder({
    root: caseRoot,
    paths,
    venues,
    nowMs: () => clock.now,
    fetchText,
    readRunnerStatus,
    readRunnerEvents,
    readTrackside,
    loadCalendar: async () => calendar,
    loadAnnounced: async () => null
  });

  // Tick once a minute (at :05) from 75 minutes before the start until the rows close.
  const firstTick = core.msOfMinute(core.minuteOf(startMs) - 75) + 5_000;
  let ticks = 0;
  let closedAt = null;
  const timings = [];
  let nowMidSession = null;
  const midSession = core.msOfMinute(core.minuteOf((liveStartedMs + (cooldownMs ?? endMs)) / 2));
  for (clock.now = firstTick; ticks < 600; clock.now += 60_000) {
    const t0 = performance.now();
    const result = await recorder.tick();
    if (nowMidSession === null && clock.now >= midSession) nowMidSession = result.now;
    timings.push(performance.now() - t0);
    ticks += 1;
    const sessionRow = recorder.archive.getSession(spec.sessionId);
    if (sessionRow?.state === 'recorded') {
      closedAt = clock.now;
      break;
    }
  }
  const nowFile = readJson(paths.nowPath);
  const recordedFile = readJson(join(paths.recordedDir, `${spec.sessionId}.json`));
  const history = recorder.archive.db
    .prepare('SELECT h.minute, h.row_json AS first_json FROM weather_minute_history h WHERE h.session_key = ? AND h.revision = 1')
    .all(spec.sessionId);
  const recorderRows = new Map(recorder.archive.minutesFor(spec.sessionId).map((row) => [row._.minute, row]));
  let firstVsRecordedSum = 0;
  let firstVsRecordedMax = 0;
  let firstFromHrrr = 0;
  for (const entry of history) {
    const first = JSON.parse(entry.first_json);
    const last = recorderRows.get(Number(entry.minute));
    if (first.airSrc === 'hrrr_open_meteo') firstFromHrrr += 1;
    if (first.airC !== null && last?.airC !== null) {
      const d = Math.abs(first.airC - last.airC);
      firstVsRecordedSum += d;
      firstVsRecordedMax = Math.max(firstVsRecordedMax, d);
    }
  }
  const payloadStats = recorder.archive.db.prepare('SELECT endpoint_id, COUNT(*) AS versions, SUM(seen_count) AS fetches FROM weather_payload_versions GROUP BY endpoint_id').all();
  recorder.close();

  // Post-race on the same fake clock: attempt 0 at close, then the ladder.
  const archive = openWeatherArchive(paths.sqlitePath, { readOnly: true });
  const fpaths = finalPaths(caseRoot);
  const saveRaw = createRawStore({ root: caseRoot, rawWeatherDir: fpaths.rawWeatherDir });
  const attempts = [];
  let finalFile = null;
  let finalRows = null;
  const dataset = readJson(join(sourceRoot, 'data/career/career.dataset.json'));
  const sitePath = join(repoRoot, WEATHER_MINUTE_DIR, `${spec.sessionId}.json`);
  const siteFile = existsSync(sitePath) ? readJson(sitePath) : null;
  for (let step = 0; step < 12; step += 1) {
    const ledger = readLedger(fpaths.ledgerPath);
    const entry = ledger.sessions?.[spec.sessionId];
    if (entry && entry.state.startsWith('final')) break;
    const nextAt = entry?.nextAttemptAt ? Date.parse(entry.nextAttemptAt) : closedAt + 60 * 60_000;
    clock.now = Math.max(clock.now, nextAt);
    const due = dueFinalizations({ sessions: archive.listSessions(), ledger, nowMs: clock.now });
    for (const item of due) {
      const out = await finalizeSession({ plan: item.plan, venue, archive, attempt: item.attempt, fetchText, nowMs: clock.now, saveRaw, raceRecordFor: (plan) => raceRecordFromDataset(dataset, plan.sessionId) });
      writeFinal({ paths: fpaths, sessionId: item.sessionId, file: out.file, record: out.record, state: out.state, nextAttemptAt: out.nextAttemptAt, plan: item.plan });
      attempts.push({ ...out.record, faults: out.faults.length, daysAfterSession: core.round((clock.now - (cooldownMs ?? endMs)) / 86_400_000, 1) });
      finalFile = out.file;
      finalRows = out.rows;
      if (out.record.attempt === 0) {
        const recordedRows = [...recorderRows.values()];
        const values = (row) => JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_'))));
        const a = out.rows.map(values);
        const b = recordedRows.map(values);
        const differ = a.map((row, i) => (row === b[i] ? null : i)).filter((i) => i !== null);
        attempts.at(-1).sameRowsAsRecorded = differ.length === 0 && a.length === b.length;
        if (differ.length) attempts.at(-1).rowsDifferingFromRecorded = { count: differ.length, first: [a[differ[0]], b[differ[0]]] };
      }
    }
  }
  archive.close();

  const pairs = { airC: 'airTempC', airSrc: 'airTempSource', dewC: 'dewPointC', rhPct: 'rhPct', windKph: 'windKph', windDirDeg: 'windDirDeg', gustKph: 'gustKph', windSrc: 'windSource', precipMm: 'precipMm', ghiWm2: 'swRadWm2', trackC: 'trackTempC', trackSrc: 'trackTempSource', inSession: 'inSession' };
  const refNorm = ref.map((row) => ({ ...row, inSession: row.inSession === 'True' ? 'true' : 'false' }));
  const asStrings = (rows) => rows.map((row) => ({ ...row, inSession: String(row.inSession) }));
  return {
    case: id,
    sessionId: spec.sessionId,
    trackId: venue.trackId,
    stations: venue.stations.map((station) => `${station.id} ${station.distanceKm} km`),
    window08: [ref.find((row) => row.inSession === 'True')?.utcIso, ref.filter((row) => row.inSession === 'True').at(-1)?.utcIso],
    windowRecorded: [recordedFile.window.start, recordedFile.window.end, recordedFile.window.basis, recordedFile.window.detail],
    ticks,
    tickMs: { mean: core.round(timings.reduce((a, b) => a + b, 0) / timings.length, 1), max: core.round(Math.max(...timings), 1) },
    fetches: { total: netLog.length, byHost: netLog.reduce((acc, entry) => ({ ...acc, [entry.host]: (acc[entry.host] ?? 0) + 1 }), {}) },
    payloads: payloadStats.map((row) => ({ endpoint: row.endpoint_id, versions: Number(row.versions), fetches: Number(row.fetches) })),
    rows: { recorded: recorderRows.size, expected08: ref.length, recordedFileMinutes: recordedFile.minutes.length },
    recordedFileFaults: validateWeatherMinuteFile(recordedFile).slice(0, 5),
    trackside: recordedFile.generatedBy?.trackside ?? null,
    nowMidSession,
    nowAfterClose: { active: nowFile.active },
    liveRewrites: {
      rowsRewritten: history.length,
      firstWrittenFromHrrr: firstFromHrrr,
      firstVsRecordedAirMeanAbs: core.round(firstVsRecordedSum / Math.max(1, history.length), 3),
      firstVsRecordedAirMaxAbs: core.round(firstVsRecordedMax, 3)
    },
    recordedSources: { air: tierShare(recordedFile.minutes, 'airSrc'), track: tierShare(recordedFile.minutes, 'trackSrc'), wind: tierShare(recordedFile.minutes, 'windSrc'), sky: tierShare(recordedFile.minutes, 'skySrc') },
    recordedVs08: compare(asStrings([...recorderRows.values()]), refNorm, pairs),
    postRaceAttempts: attempts,
    finalSources: finalFile ? { air: tierShare(finalFile.minutes, 'airSrc'), wind: tierShare(finalFile.minutes, 'windSrc'), sky: tierShare(finalFile.minutes, 'skySrc') } : null,
    finalVs08: finalRows ? compare(asStrings(finalRows), refNorm, pairs) : null,
    finalVsSiteFile: finalFile && siteFile ? compareWithSite(finalFile, siteFile) : siteFile ? null : 'no site file for this session',
    finalState: finalFile ? { state: finalFile.generatedBy.state, wetDry: finalFile.wetDry.call, oneMinute: finalFile.generatedBy.oneMinute, window: finalFile.window.basis } : null
  };
};

const main = async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'brycecast-weather-replay-'));
  try {
    const ids = which === 'all' ? Object.keys(CASES) : [which];
    const reports = [];
    for (const id of ids) reports.push(await runCase(id, { workRoot }));
    console.log(JSON.stringify(reports, null, 2));
  } finally {
    if (keep) console.error(`work directory kept: ${workRoot}`);
    else rmSync(workRoot, { recursive: true, force: true });
  }
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
