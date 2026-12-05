/**
 * A recorded session's minute rows in the format the site serves
 * (docs/data/WEATHER_MINUTE_FORMAT.md, `brycecast.weather-minute.v1`).
 *
 * The format belongs to scripts/lib/weather-minute.mjs and
 * scripts/build-weather-minute.mjs, which write the 2024-2026 files from 08's
 * minute table. A 2027 file must agree with them to the value, so this module
 * re-expresses the recorder's rows exactly the way that script re-expresses
 * 08's: the same source ids, the same rounding, the airport's reported sky and
 * present weather read from the same METAR columns with the same five-minute
 * rule, HRRR's clear-sky index where no report is close, and `wetDry` and
 * `summary` computed by the format's own functions. Every file is checked with
 * the format's validator before it is written.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { solarPosition } from '../../src/three/weather/sun.js';
import {
  RAIN_CODE,
  SKY_COVER_PCT,
  SKY_INDEX_MIN_ELEV_DEG,
  WEATHER_MINUTE_DIR,
  WEATHER_MINUTE_SCHEMA,
  WEATHER_MINUTE_SOURCES,
  clearSkyGhi,
  summarizeWeatherMinutes,
  validateWeatherMinuteFile,
  wetDryFromMinutes
} from './weather-minute.mjs';
import { raceWindow } from './race-window.mjs';
import { withRadar } from './weather-radar.mjs';
import { isoMinute, msOfMinute } from './weather-minute-core.mjs';

/** The file runs from an hour before the window to half an hour after it. */
export const FILE_BEFORE_MIN = 60;
export const FILE_AFTER_MIN = 30;
const REPORT_TOLERANCE_MIN = 5;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
// 08's minute table stores every float to two decimals (precipitation to
// three), and the 2024-2026 files are rounded from that table. A 2027 value
// takes the same two steps, so the same weather rounds to the same number.
const t2 = (v) => (finite(v) ? Math.round(v * 100) / 100 : null);
const t3 = (v) => (finite(v) ? Math.round(v * 1000) / 1000 : null);
const r1 = (v) => (finite(v) ? Math.round(t2(v) * 10) / 10 : null);
const r0 = (v) => (finite(v) ? Math.round(t2(v)) : null);
const r3 = t3;

/** The recorder's source labels (08's) to the format's source ids. */
export const contractSourceId = (label) => {
  if (!label) return null;
  if (/_sensors_median$/.test(label) || /^(racetools|race_control)_trackside$/.test(label)) return 'trackside';
  if (/^asos_[A-Z0-9]+_1min$/.test(label)) return 'airport_1min';
  if (/^asos_[A-Z0-9]+_metar$/.test(label)) return 'airport_metar';
  if (label === 'hrrr_open_meteo') return 'hrrr_15min';
  if (/_venue_adjusted$/.test(label)) return 'model_venue_adj';
  if (/_no_venue_data$/.test(label)) return 'model_physics';
  throw new Error(`no format source id for ${label}`);
};
const stationOfLabel = (label) => (label ? String(label).replace(/^asos_/, '').split('_')[0] : null);

/** METAR sky layers to the most covered layer's word (build-weather-minute.mjs's reading). */
const LAYER_COVER = { CLR: 0, SKC: 0, NSC: 0, NCD: 0, FEW: 1.5 / 8, SCT: 3.5 / 8, BKN: 6 / 8, OVC: 1, VV: 1 };
export const metarSkyWord = (layers) => {
  const covers = (layers ?? []).map((l) => LAYER_COVER[l]).filter((v) => v !== undefined);
  if (!covers.length) return null;
  const top = Math.max(...covers);
  const raw = layers.find((l) => LAYER_COVER[l] === top);
  return SKY_COVER_PCT[raw] !== undefined ? raw : 'CLR';
};

/** The report nearest `minute` within five minutes; a tie goes to the earlier (as the site's builder reads it). */
export const nearestReport = (reports, minute, tolerance = REPORT_TOLERANCE_MIN) => {
  let lo = 0;
  let hi = reports.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reports[mid].minute < minute) lo = mid + 1;
    else hi = mid;
  }
  let found = null;
  for (const k of [lo - 1, lo]) {
    const r = reports[k];
    if (r && Math.abs(r.minute - minute) <= tolerance && (!found || Math.abs(r.minute - minute) < Math.abs(found.minute - minute))) found = r;
  }
  return found;
};

const icaoOf = (station) => station?.icao ?? (station?.id ? `K${station.id}` : null);

/**
 * The window a file states. A race the career dataset already holds with its
 * result takes the race record's window (green flag to checkered flag, the
 * same rule as every 2024-2026 race file); otherwise the recorder's own capture
 * of the session, or the local daytime for a date-only session.
 */
export const fileWindow = (plan, raceRecord = null) => {
  if (raceRecord) {
    return {
      startMinute: raceRecord.startMinute,
      endMinute: raceRecord.endMinute,
      basis: 'race_record',
      detail: raceRecord.detail,
      capture: { start: isoMinute(plan.windowStartMinute), end: isoMinute(plan.windowEndMinute), detail: `${plan.windowStartSource ?? '?'} / ${plan.windowEndSource ?? '?'}` }
    };
  }
  return {
    startMinute: plan.windowStartMinute,
    endMinute: plan.windowEndMinute,
    basis: plan.timePrecision === 'date_only' ? 'daytime' : 'live_capture',
    detail: `${plan.windowStartSource ?? '?'} / ${plan.windowEndSource ?? '?'}`
  };
};

/**
 * The race record's window for a session the career dataset holds as a race
 * with its result (scripts/lib/race-window.mjs, the rule every 2024-2026 race
 * file uses). Null for any other session, or while the result that sets the
 * race's length is missing.
 */
export const raceRecordFromDataset = (dataset, sessionId) => {
  const session = dataset?.sessions?.find((s) => s.id === sessionId);
  if (!session || session.sessionType !== 'race') return null;
  const event = dataset.events?.find((e) => e.id === session.eventId);
  const track = event ? dataset.tracks?.find((t) => t.id === event.trackId) : null;
  if (!event || !track) return null;
  const results = (dataset.results ?? []).filter((r) => r.sessionId === sessionId);
  const w = raceWindow({ session, event, track, results });
  if (w.skip || w.basis !== 'session_sheet' || w.durationSource === 'assumed_45_minutes') return null;
  return {
    startMinute: Math.floor(w.startMs / 60_000),
    endMinute: Math.floor((w.endMs - 1) / 60_000) + 1,
    detail: `official start (${session.actualStart ? 'actualStart' : 'scheduledStart'}) + ${w.durationSource}`
  };
};

/**
 * The format's minutes from the recorder's rows. `airports` are the station
 * records the rows were built from ([{station, metarReports}]), for the sky and
 * present weather the rows do not carry.
 */
export const contractMinutes = ({ rows, venue, airports = [], window }) => {
  const w0 = window.startMinute;
  const w1 = window.endMinute;
  const picked = rows.filter((row) => row._.minute >= w0 - FILE_BEFORE_MIN && row._.minute < w1 + FILE_AFTER_MIN);
  const [primary, secondary] = venue.stations;
  const reportsOf = (station) => (station ? airports.find((a) => a.station === station.id)?.metarReports ?? [] : []);
  const pReports = reportsOf(primary);
  const sReports = reportsOf(secondary);
  const withSky = (reports) => reports.map((r) => ({ minute: r.minute, word: metarSkyWord(r.skyLayers) })).filter((r) => r.word);
  const pSky = withSky(pReports);
  const sSky = withSky(sReports);
  const used2nd = new Set();
  let modelMm = 0;
  let modelMinutes = 0;
  const minutes = picked.map((row) => {
    const minute = row._.minute;
    const raw = row._.raw;
    const inSession = minute >= w0 && minute < w1;
    const airSrc = contractSourceId(row.airSrc);
    const windSrc = contractSourceId(row.windSrc);
    const gustSrc = contractSourceId(row._.gustSrc);
    const dewSrc = contractSourceId(row._.dewSrc);
    const precipSrc = contractSourceId(row.precipSrc);
    const trackSrc = contractSourceId(row.trackSrc);
    const ghi = t2(row._.ghiWm2);
    const sun = solarPosition(venue.latitude, venue.longitude, msOfMinute(minute) + 30_000);
    const skyK = finite(ghi) && sun.elevationDeg >= SKY_INDEX_MIN_ELEV_DEG ? Math.round((100 * ghi) / clearSkyGhi(Math.sin((sun.elevationDeg * Math.PI) / 180))) / 100 : null;
    let skySrc = null;
    let skyCover = null;
    let cloudPct = null;
    let skyStation = null;
    const pSeen = nearestReport(pSky, minute);
    const seen = pSeen ?? nearestReport(sSky, minute);
    if (seen) {
      skySrc = 'airport_metar';
      skyCover = seen.word;
      cloudPct = SKY_COVER_PCT[skyCover];
      if (!pSeen) {
        skyStation = secondary;
        used2nd.add(secondary.id);
      }
    } else if (skyK !== null) {
      skySrc = 'hrrr_15min';
    } else if (finite(row._.omCloudCoverPct)) {
      skySrc = 'hrrr_hourly';
      cloudPct = r0(row._.omCloudCoverPct);
    }
    const report = nearestReport(pReports, minute) ?? nearestReport(sReports, minute);
    const wx = report?.wxRaw ?? '';
    const rainCode = wx && wx !== 'M' && (RAIN_CODE.test(wx) || /TS|DZ/.test(wx)) ? wx : null;
    const airStation = airSrc === 'airport_1min' || airSrc === 'airport_metar' ? stationOfLabel(row.airSrc) : null;
    const windStation = windSrc === 'airport_1min' || windSrc === 'airport_metar' ? stationOfLabel(row.windSrc) : null;
    if (airStation && airStation !== primary.id) used2nd.add(airStation);
    if (windStation && windStation !== primary.id) used2nd.add(windStation);
    if (inSession && finite(row._.omPrecipMm)) {
      modelMm += t3(row._.omPrecipMm);
      modelMinutes += 1;
    }
    const trackC = r1(raw.trackC);
    const dir = r0(raw.windDirDeg);
    const m = {
      t: isoMinute(minute),
      inSession,
      airC: r1(raw.airC),
      airSrc: finite(raw.airC) ? airSrc : null,
      trackC,
      trackMinC: trackSrc === 'trackside' ? r1(raw.trackMinC) : null,
      trackMaxC: trackSrc === 'trackside' ? r1(raw.trackMaxC) : null,
      trackSrc: trackC === null ? null : trackSrc,
      rhPct: r0(raw.rhPct),
      dewC: r1(raw.dewC),
      windKph: r1(raw.windKph),
      windDirDeg: dir === 360 ? 0 : dir,
      gustKph: r1(raw.gustKph),
      windSrc: finite(raw.windKph) ? windSrc : null,
      precipMm: r3(raw.precipMm),
      precipSrc: finite(raw.precipMm) ? precipSrc : null,
      ghiWm2: r0(ghi),
      skySrc
    };
    if (skyCover !== null) m.skyCover = skyCover;
    if (cloudPct !== null) m.cloudPct = cloudPct;
    if (skyK !== null && skySrc !== 'hrrr_hourly') m.skyK = skyK;
    if (skyStation) m.skyStation = icaoOf(skyStation);
    if (gustSrc && m.gustKph !== null && gustSrc !== m.windSrc) m.gustSrc = gustSrc;
    if (dewSrc && m.dewC !== null && dewSrc !== m.airSrc) m.dewSrc = dewSrc;
    if (airStation && airStation !== primary.id) m.airStation = icaoOf(venue.stations.find((s) => s.id === airStation) ?? { id: airStation });
    if (windStation && windStation !== primary.id) m.windStation = icaoOf(venue.stations.find((s) => s.id === windStation) ?? { id: windStation });
    if (rainCode) m.rainCode = rainCode;
    return m;
  });
  return { minutes, used2nd, modelMm: modelMinutes ? modelMm : null };
};

/**
 * The whole file. `generatedBy` carries the recorder's bookkeeping (the
 * format's optional producer field): the file's state (live, recorded,
 * awaiting the one-minute data, final), its revision and the raw inputs.
 */
export const buildContractFile = ({ plan, venue, rows, airports, raceRecord = null, generatedBy = {}, radar = null }) => {
  const window = fileWindow(plan, raceRecord);
  const { minutes, used2nd, modelMm } = contractMinutes({ rows, venue, airports, window });
  const fileWindowField = {
    start: isoMinute(window.startMinute),
    end: isoMinute(window.endMinute),
    basis: window.basis,
    detail: window.detail,
    ...(window.capture ? { capture: window.capture } : {})
  };
  const wetDry = wetDryFromMinutes({ minutes, window: fileWindowField, seriesReport: null, modelMm });
  const [primary, secondary] = venue.stations;
  if (wetDry.source === 'airport_1min' || wetDry.source === 'airport_metar') wetDry.station = icaoOf(primary);
  const summary = summarizeWeatherMinutes({ minutes, wetDry });
  const stations = [];
  if (minutes.some((m) => m.airSrc === 'trackside' || m.trackSrc === 'trackside')) {
    stations.push({ id: 'trackside', name: 'Trackside station and track-surface sensors (INDYCAR timing feed)', distanceKm: 0, dzM: 0, role: 'trackside' });
  }
  stations.push({ id: icaoOf(primary), name: primary.readerName ?? primary.name ?? primary.id, distanceKm: primary.distanceKm, dzM: primary.elevDiffM ?? null, role: 'airport_primary' });
  if (secondary && used2nd.has(secondary.id)) {
    stations.push({ id: icaoOf(secondary), name: secondary.readerName ?? secondary.name ?? secondary.id, distanceKm: secondary.distanceKm, dzM: secondary.elevDiffM ?? null, role: 'airport_secondary' });
  }
  stations.push({ id: 'hrrr', name: 'NOAA HRRR model at the track', distanceKm: 0, dzM: null, role: 'model' });
  const used = new Set();
  for (const m of minutes) for (const k of ['airSrc', 'trackSrc', 'windSrc', 'gustSrc', 'dewSrc', 'precipSrc', 'skySrc']) if (m[k]) used.add(m[k]);
  if (wetDry.source) used.add(wetDry.source);
  const order = Object.keys(WEATHER_MINUTE_SOURCES);
  const sources = [...used].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((id) => ({ id, ...WEATHER_MINUTE_SOURCES[id] }));
  const file = {
    schema: WEATHER_MINUTE_SCHEMA,
    sessionId: plan.sessionId,
    trackId: venue.trackId,
    timezone: venue.timezone,
    ...(plan.sessionType ? { sessionType: plan.sessionType } : {}),
    ...(plan.sessionName ? { sessionName: plan.sessionName } : {}),
    window: fileWindowField,
    stations,
    wetDry,
    summary,
    sources,
    generatedBy: { script: 'scripts/weather-recorder.mjs', builder: 'scripts/lib/weather-minute-contract.mjs', ...generatedBy },
    minutes
  };
  // Radar rain over the circuit (`radar`: { footprint, scans }, scans as in the format's `radar.scans`), exactly as
  // the 2024-2026 files take it; only scans the minutes can draw on are kept, and the wet or dry call cannot move.
  const scans = (radar?.scans ?? []).filter((scan) => {
    const ms = Date.parse(scan.t);
    return minutes.length && ms >= Date.parse(minutes[0].t) - 60_000 && ms <= Date.parse(minutes.at(-1).t) + 120_000;
  });
  if (radar?.footprint && scans.length) {
    const out = withRadar({ file, footprint: radar.footprint, scans, inputs: null, summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
    return { file: out, faults: validateWeatherMinuteFile(out) };
  }
  return { file, faults: validateWeatherMinuteFile(file) };
};

/** The site builder's layout: the head on one line, one minute per line. */
export const serializeMinuteFile = (file) => {
  const { minutes, ...head } = file;
  const top = JSON.stringify(head);
  return `${top.slice(0, -1)},"minutes":[\n${minutes.map((m) => JSON.stringify(m)).join(',\n')}\n]}\n`;
};

export const writeMinuteFile = (path, file) => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, serializeMinuteFile(file));
  renameSync(tmp, path);
};

/** Where the site serves a session's final file. */
export const publicMinuteFilePath = (root, sessionId) => join(root, WEATHER_MINUTE_DIR, `${sessionId}.json`);

/** The index is never edited by hand: the format owner's script rebuilds it from the files present. */
export const rebuildMinuteIndex = (root) => {
  const run = spawnSync(process.execPath, [join(root, 'scripts/build-weather-minute.mjs'), '--index-only'], { cwd: root, encoding: 'utf8' });
  return { ok: run.status === 0, status: run.status, output: `${run.stdout ?? ''}${run.stderr ?? ''}`.trim() };
};
