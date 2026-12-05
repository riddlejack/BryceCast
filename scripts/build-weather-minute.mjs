// Minute weather for every INDY NXT session, 2024-2026: one file per session in the format of
// docs/data/WEATHER_MINUTE_FORMAT.md (public/data/weather-minute/<sessionId>.json) and their index.
//
// The minutes are the analysis's own: analysis/performance-throughlines/scripts/08_weather_minute.py (brought onto
// this branch unchanged from commit fea0394 of analysis/performance-throughlines) builds a table of every session's
// minutes with its tiers, priorities and held-value rule, work/weather_minute.csv.gz (git-ignored; 88,935 rows).
// This script does not re-decide any value: it reads that table, checks it against 08's tracked session figures
// (output/weather_minute_sessions.csv) to the hundredth, and re-expresses each session's rows in the format. What it
// adds is named:
//   - a race's window is the race record's (scripts/lib/race-window.mjs, the same as the hourly race weather): the
//     official start to start + the winner's race time, green flag to checkered flag; 08's own window is kept as
//     window.analysis. Other sessions keep 08's window.
//   - the sky: the airport's reported cover (skyCover, cloudPct at its okta midpoint) from the raw METAR archive the
//     analysis fetched, the nearest report with a sky within five minutes, the nearest airport first (08 holds wind
//     and present weather the same way). Where no report is that close: skyK, the clear-sky index of HRRR's
//     15-minute radiation (GHI over the Haurwitz clear-sky GHI) where the sun stands 10 degrees or more, else HRRR's
//     hourly cloud. skyK also stands beside the airport's word, so the two can be compared
//     (analysis/career-weather/output/minute-sky-check.json).
//   - rainCode, the airport's present weather where it reports precipitation, read from the raw METAR archive the
//     analysis fetched (data/career/raw/weather/iem-asos-metar/): the nearest report within five minutes, the nearest
//     airport first.
//   - wetDry and summary, computed by scripts/lib/weather-minute.mjs.
//   - radar rain over the circuit (scripts/lib/weather-radar.mjs): every minute a NOAA MRMS PrecipRate scan covers
//     takes the radar's rain over the track's footprint (precipSrc radar_mrms), with 08's airport or HRRR value kept
//     as precipFallbackMm/precipFallbackSrc; the scans go into the file's `radar` block. Read from the extracts
//     scripts/backfill-mrms-radar.mjs saved (data/career/raw/weather/mrms-preciprate/, git-ignored). wetDry is
//     computed from the fallback values, before the radar, and the run fails if the radar would move it.
//
//   node scripts/build-weather-minute.mjs               build every file, the index and the sky check
//   node scripts/build-weather-minute.mjs --no-radar    the same without the radar (a file lacking extracts is a fault
//                                                       otherwise)
//   node scripts/build-weather-minute.mjs --index-only  rebuild the index from the files present
//
// BRYCECAST_WEATHER_MINUTE_TABLE overrides the minute table's path. Nothing here fetches.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { solarPosition } from '../src/three/weather/sun.js';
import { utcMsToLocal } from './lib/open-meteo-archive.mjs';
import { raceWindow } from './lib/race-window.mjs';
import {
  MINUTE_MS,
  RAIN_CODE,
  SKY_COVER_PCT,
  SKY_INDEX_MIN_ELEV_DEG,
  WEATHER_MINUTE_DIR,
  WEATHER_MINUTE_SCHEMA,
  WEATHER_MINUTE_SOURCES,
  clearSkyGhi,
  isoMinute,
  minuteMs,
  skyCategoryOf,
  skyOfK,
  summarizeWeatherMinutes,
  validateWeatherMinuteFile,
  wetDryFromMinutes
} from './lib/weather-minute.mjs';
import { footprintFor, readFootprints, scansFromExtracts, withRadar } from './lib/weather-radar.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const lane = join(root, 'analysis/performance-throughlines');
const tablePath = process.env.BRYCECAST_WEATHER_MINUTE_TABLE ?? join(lane, 'work/weather_minute.csv.gz');
const sessionsCsvPath = join(lane, 'output/weather_minute_sessions.csv');
const checksPath = join(lane, 'output/weather_minute_checks.json');
const datasetPath = join(root, 'data/career/career.dataset.json');
const metarDir = join(root, 'data/career/raw/weather/iem-asos-metar');
const observedCallsPath = join(root, 'analysis/career-weather/data/observed_calls.json');
const raceWeatherPath = join(root, 'analysis/career-weather/output/race-weather.json');
const outDir = join(root, WEATHER_MINUTE_DIR);
const skyCheckPath = join(root, 'analysis/career-weather/output/minute-sky-check.json');
const BEFORE_MIN = 60;
const AFTER_MIN = 30;

/* Readers' names for the airports 08 picked (its station list names them in the network's capitals). */
const AIRPORT_NAMES = {
  BHM: 'Birmingham-Shuttlesworth International',
  EET: 'Shelby County airport, Alabaster',
  EYE: 'Eagle Creek Airpark',
  IND: 'Indianapolis International',
  MIW: 'Marshalltown Municipal',
  DSM: 'Des Moines International',
  MFD: 'Mansfield Lahm airport',
  MNN: 'Marion Municipal',
  BNA: 'Nashville International',
  VUO: 'Pearson Field, Vancouver',
  PDX: 'Portland International',
  SBM: 'Sheboygan County airport',
  FLD: 'Fond du Lac County airport',
  GKY: 'Arlington Municipal',
  DFW: 'Dallas Fort Worth International',
  DET: 'Detroit City airport',
  DTW: 'Detroit Metropolitan',
  SPG: 'Albert Whitted airport, St. Petersburg',
  PIE: 'St. Pete-Clearwater International',
  MKE: 'Milwaukee Mitchell International',
  RAC: 'Batten International, Racine',
  MRY: 'Monterey Regional',
  SNS: 'Salinas Municipal',
  CPS: 'St. Louis Downtown airport',
  STL: 'St. Louis Lambert International'
};
const TIER = {
  measured_trackside: 'trackside',
  measured_airport_1min: 'airport_1min',
  measured_airport_metar_interp: 'airport_metar',
  modeled_nwp: 'hrrr_15min'
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const rel = (p) => relative(root, p);
const num = (text) => (text === undefined || text === '' ? null : Number.isFinite(Number(text)) ? Number(text) : null);
const r1 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r0 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v));
const r3 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const icao = (code) => (code ? `K${code}` : null);

const readCsv = (text) => {
  const lines = text.split('\n').filter((line) => line.length);
  const head = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    if (cells.length !== head.length) throw new Error(`csv row has ${cells.length} cells, header ${head.length}: ${line.slice(0, 80)}`);
    return Object.fromEntries(head.map((key, i) => [key, cells[i]]));
  });
};

/** Raw METAR reports by station: [{ ms, wx, sky }] sorted, from every weekend file the analysis fetched. */
const loadMetar = (station) => {
  const dir = join(metarDir, station);
  if (!existsSync(dir)) return [];
  const byMs = new Map();
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.csv')).sort()) {
    const lines = readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean);
    const head = lines[0].split(',');
    const ix = Object.fromEntries(head.map((key, i) => [key, i]));
    for (const line of lines.slice(1)) {
      const c = line.split(',');
      const ms = Date.parse(`${c[ix.valid].replace(' ', 'T')}:00Z`);
      if (!Number.isFinite(ms)) continue;
      const wx = (c[ix.wxcodes] ?? '').trim();
      const layers = [c[ix.skyc1], c[ix.skyc2], c[ix.skyc3], c[ix.skyc4]].map((v) => (v ?? '').trim()).filter((v) => v && v !== 'M');
      const prev = byMs.get(ms);
      // two reports in one minute (a five-minute report and a routine one): keep present weather from either, sky from the fuller
      const merged = {
        ms,
        wx: prev?.wx && prev.wx !== 'M' ? prev.wx : wx,
        sky: (prev?.sky?.length ?? 0) >= layers.length ? prev?.sky ?? layers : layers
      };
      byMs.set(ms, merged);
    }
  }
  return [...byMs.values()].sort((a, b) => a.ms - b.ms);
};
const nearestReport = (reports, ms, toleranceMs = 5 * MINUTE_MS) => {
  let lo = 0;
  let hi = reports.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reports[mid].ms < ms) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  for (const k of [lo - 1, lo]) {
    const r = reports[k];
    if (r && Math.abs(r.ms - ms) <= toleranceMs && (!best || Math.abs(r.ms - ms) < Math.abs(best.ms - ms))) best = r;
  }
  return best;
};
/** METAR sky layers to the cover of the most covered layer, and the hourly rule's categories it is compatible with. */
const SKY_COVER = { CLR: 0, SKC: 0, NSC: 0, NCD: 0, FEW: 1.5 / 8, SCT: 3.5 / 8, BKN: 6 / 8, OVC: 1, VV: 1 };
const metarSky = (layers) => {
  const covers = layers.map((l) => SKY_COVER[l]).filter((v) => v !== undefined);
  if (!covers.length) return null;
  const top = Math.max(...covers);
  const raw = layers.find((l) => SKY_COVER[l] === top);
  const word = SKY_COVER_PCT[raw] !== undefined ? raw : 'CLR'; // SKC, NSC and NCD are CLR
  const fits = top === 0 ? ['clear'] : top <= 1.5 / 8 ? ['clear', 'partly'] : top <= 3.5 / 8 ? ['partly'] : top <= 6 / 8 ? ['partly', 'overcast'] : ['overcast'];
  return { cover: top, word, fits };
};

/* A first try, kept as a negative result in the sky check: cloud from the clear-sky index by inverting Kasten &
 * Czeplak (1980), k = 1 - 0.75 (N/8)^3.4. Near k = 1 the inversion is steep (k = 0.98, the median under a clear
 * airport sky, gives 34 % cloud), so it called clear skies partly cloudy. */
const cloudFromKastenCzeplak = (k) => (k === null ? null : 100 * Math.pow((1 - Math.min(1, Math.max(0.25, k))) / 0.75, 1 / 3.4));

const windowBasis = (startSource, endSource) => {
  if (startSource === 'union_of_group_windows') return 'group_union';
  if (startSource === 'date_only_daytime') return 'daytime';
  if (/capture/.test(startSource) || /capture/.test(endSource)) return 'capture';
  if (endSource === 'default_duration') return 'default_duration';
  if (endSource === 'dataset_scheduled_end') return 'schedule';
  throw new Error(`unknown 08 window source ${startSource} / ${endSource}`);
};

const serialize = (file) => {
  const { minutes, ...head } = file;
  const top = JSON.stringify(head);
  return `${top.slice(0, -1)},"minutes":[\n${minutes.map((m) => JSON.stringify(m)).join(',\n')}\n]}\n`;
};

const writeIndex = () => {
  const files = existsSync(outDir) ? readdirSync(outDir).filter((n) => n.startsWith('session_') && n.endsWith('.json')).sort() : [];
  const sessions = {};
  let bytes = 0;
  let gz = 0;
  for (const name of files) {
    const buf = readFileSync(join(outDir, name));
    const file = JSON.parse(buf.toString('utf8'));
    const g = gzipSync(buf, { level: 9 }).length;
    bytes += buf.length;
    gz += g;
    sessions[file.sessionId] = {
      file: name,
      trackId: file.trackId,
      sessionType: file.sessionType ?? null,
      window: file.window,
      trackside: file.minutes.some((m) => m.airSrc === 'trackside' || m.trackSrc === 'trackside'),
      wetDry: file.wetDry?.call ?? null,
      bytes: buf.length,
      gzipBytes: g,
      sha256: sha256(buf)
    };
  }
  const index = {
    schema: 'brycecast.weather-minute-index.v1',
    format: 'docs/data/WEATHER_MINUTE_FORMAT.md',
    files: files.length,
    bytes,
    gzipBytes: gz,
    sessions
  };
  writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(index, null, 1)}\n`);
  return index;
};

const main = () => {
  if (process.argv.includes('--index-only')) {
    const index = writeIndex();
    console.log(JSON.stringify({ index: rel(join(outDir, 'index.json')), files: index.files, bytes: index.bytes, gzipBytes: index.gzipBytes }));
    return;
  }
  for (const p of [tablePath, sessionsCsvPath, checksPath, datasetPath, metarDir]) {
    if (!existsSync(p)) throw new Error(`missing input ${rel(p)} (the minute table is 08's git-ignored output; the dataset and raw weather come with the data release)`);
  }
  const tableBuf = readFileSync(tablePath);
  const tableSha = sha256(tableBuf);
  const rows = readCsv(gunzipSync(tableBuf).toString('utf8'));
  const analysis = new Map(readCsv(readFileSync(sessionsCsvPath, 'utf8')).map((row) => [row.sessionId, row]));
  const checks = JSON.parse(readFileSync(checksPath, 'utf8'));
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8'));
  const observedCalls = new Map((JSON.parse(readFileSync(observedCallsPath, 'utf8')).calls ?? []).map((c) => [c.sessionId, c]));
  const raceWeather = existsSync(raceWeatherPath) ? new Map((JSON.parse(readFileSync(raceWeatherPath, 'utf8')).races ?? []).map((r) => [r.sessionId, r])) : new Map();
  const events = new Map(dataset.events.map((e) => [e.id, e]));
  const tracks = new Map(dataset.tracks.map((t) => [t.id, t]));
  const weatherById = new Map((dataset.weatherObservations ?? []).map((w) => [w.id, w]));
  const resultsBySession = new Map();
  for (const r of dataset.results) {
    if (!resultsBySession.has(r.sessionId)) resultsBySession.set(r.sessionId, []);
    resultsBySession.get(r.sessionId).push(r);
  }
  const sessions = dataset.sessions.filter((s) => s.id.startsWith('session_indy_nxt'));
  const bySession = new Map();
  for (const row of rows) {
    if (!bySession.has(row.sessionId)) bySession.set(row.sessionId, []);
    bySession.get(row.sessionId).push(row);
  }
  if (bySession.size !== sessions.length || sessions.some((s) => !bySession.has(s.id))) {
    throw new Error(`the minute table has ${bySession.size} sessions, the dataset ${sessions.length} INDY NXT sessions`);
  }
  const metar = new Map();
  const metarFor = (code) => {
    if (!metar.has(code)) metar.set(code, loadMetar(code));
    return metar.get(code);
  };
  // the reports that carry a sky, with it read: the sky is held from the nearest of these within five minutes
  const skyReports = new Map();
  const skyReportsFor = (code) => {
    if (!code) return [];
    if (!skyReports.has(code)) skyReports.set(code, metarFor(code).map((r) => ({ ms: r.ms, seen: metarSky(r.sky) })).filter((r) => r.seen));
    return skyReports.get(code);
  };

  mkdirSync(outDir, { recursive: true });
  const footprints = readFootprints(root);
  const faults = [];
  const consistency = { sessionsChecked: 0, maxAbsDiff: 0, worst: null };
  const sky = { minutes: 0, clearSkyIndex: { agree: 0, n: 0 }, kastenCzeplak: { agree: 0, n: 0 }, hrrrHourly: { agree: 0, n: 0 }, ecmwfHourly: { agree: 0, n: 0 }, byYear: {} };
  // airport against HRRR's clear-sky index: minute by minute (cover word x index category) and race by race
  const confusion = Object.fromEntries(Object.keys(SKY_COVER_PCT).map((w) => [w, { clear: 0, partly: 0, overcast: 0 }]));
  const raceSky = [];
  const skyCoverage = { raceMinutes: 0, airport: 0, airportSecondary: 0, hrrr15min: 0, hrrrHourly: 0, none: 0 };
  const film = [];
  let written = 0;

  for (const session of sessions) {
    const sid = session.id;
    const event = events.get(session.eventId);
    const track = tracks.get(event.trackId);
    const a = analysis.get(sid);
    const tz = rows.length && bySession.get(sid)[0].tz;
    const stations = checks.stations[track.id];
    const primary = stations[0].station;
    const secondary = stations[1]?.station ?? null;

    // ---- the window
    const analysisWindow = { start: a.windowStartUtc, end: a.windowEndUtc, basis: windowBasis(a.windowStartSource, a.windowEndSource) };
    let window;
    if (session.sessionType === 'race') {
      const w = raceWindow({ session, event, track, results: resultsBySession.get(sid) ?? [] });
      if (w.skip || w.basis !== 'session_sheet') throw new Error(`${sid}: race without a clock window (${w.skip ?? w.basis})`);
      const startMin = Math.floor(w.startMs / MINUTE_MS) * MINUTE_MS;
      const lastMin = Math.floor((w.endMs - 1) / MINUTE_MS) * MINUTE_MS;
      window = {
        start: isoMinute(startMin),
        end: isoMinute(lastMin + MINUTE_MS),
        basis: 'race_record',
        detail: `official start (${session.actualStart ? 'actualStart' : 'scheduledStart'}) + ${w.durationSource}`,
        analysis: analysisWindow
      };
      // the hourly race record covers the same race (its window is written on the track's clock)
      const hourly = raceWeather.get(sid);
      if (hourly && (hourly.window.start !== utcMsToLocal(w.startMs, w.timezone) || hourly.window.end !== utcMsToLocal(w.endMs, w.timezone))) {
        faults.push(`${sid}: race window ${utcMsToLocal(w.startMs, w.timezone)}-${utcMsToLocal(w.endMs, w.timezone)} is not the hourly record's ${hourly.window.start}-${hourly.window.end}`);
      }
    } else {
      window = { ...analysisWindow, detail: `${a.windowStartSource} / ${a.windowEndSource}` };
    }
    const w0 = minuteMs(window.start);
    const w1 = minuteMs(window.end);

    // ---- 08's rows, checked against 08's own session figures (its window, all minutes, to the hundredth)
    const all = bySession.get(sid);
    const aw0 = minuteMs(a.windowStartUtc);
    const aw1 = minuteMs(a.windowEndUtc);
    const ins08 = all.filter((r) => r.inSession === 'True');
    if (ins08.length !== Number(a.windowMinutes) || ins08.some((r) => minuteMs(r.utcIso) < aw0 || minuteMs(r.utcIso) >= aw1)) {
      faults.push(`${sid}: 08's in-session rows do not match its own window`);
    }
    for (const [col, figure] of [['airTempC', 'airTempC_mean'], ['windKph', 'windKph_mean'], ['rhPct', 'rhPct_mean'], ['swRadWm2', 'swRadWm2_mean']]) {
      const vals = ins08.map((r) => num(r[col])).filter((v) => v !== null);
      if (!vals.length || a[figure] === '') continue;
      const mean = vals.reduce((x, y) => x + y, 0) / vals.length;
      const diff = Math.abs(Math.round(mean * 100) / 100 - Number(a[figure]));
      if (diff > consistency.maxAbsDiff) consistency.maxAbsDiff = diff;
      if (diff > 0.011) faults.push(`${sid}: ${col} mean ${mean.toFixed(3)} against 08's ${a[figure]}`);
    }
    consistency.sessionsChecked += 1;

    // ---- the file's minutes: an hour before the window to half an hour after, inside 08's rows
    const lo = w0 - BEFORE_MIN * MINUTE_MS;
    const hi = w1 + AFTER_MIN * MINUTE_MS;
    const picked = all.filter((r) => minuteMs(r.utcIso) >= lo && minuteMs(r.utcIso) < hi);
    if (!picked.length || minuteMs(picked[0].utcIso) > w0 || minuteMs(picked.at(-1).utcIso) < w1 - MINUTE_MS) {
      faults.push(`${sid}: 08's rows do not cover the window`);
      continue;
    }
    const pReports = metarFor(primary);
    const sReports = secondary ? metarFor(secondary) : [];
    const pSky = skyReportsFor(primary);
    const sSky = skyReportsFor(secondary);
    const raceSkyMinutes = [];
    let modelMm = 0;
    let modelMinutes = 0;
    const used2nd = new Set();
    const minutes = picked.map((r) => {
      const ms = minuteMs(r.utcIso);
      const inSession = ms >= w0 && ms < w1;
      const airSrc = TIER[r.airTempTier] ?? null;
      const windSrc = TIER[r.windTier] ?? null;
      const gustSrc = TIER[r.gustTier] ?? null;
      const dewSrc = TIER[r.dewPointTier] ?? null;
      const precipSrc = TIER[r.precipTier] ?? null;
      const trackTier = r.trackTempTier;
      const trackSrc = trackTier === 'measured_trackside' ? 'trackside' : trackTier === 'modeled_physics' ? (/venue_adjusted/.test(r.trackTempSource) ? 'model_venue_adj' : 'model_physics') : null;
      const ghi = num(r.swRadWm2);
      const sun = solarPosition(track.latitude, track.longitude, ms + 30000);
      // the sky: the airport's report (nearest airport first, held from the nearest report within five minutes),
      // else HRRR's clear-sky index where the sun stands 10 degrees or more, else HRRR's hourly cloud
      let cloudPct = null;
      let skyCover = null;
      let skyStation = null;
      let skySrc = null;
      const skyK = ghi !== null && sun.elevationDeg >= SKY_INDEX_MIN_ELEV_DEG ? Math.round((100 * ghi) / clearSkyGhi(Math.sin((sun.elevationDeg * Math.PI) / 180))) / 100 : null;
      const pSeen = nearestReport(pSky, ms);
      const skyReport = pSeen ?? nearestReport(sSky, ms);
      if (skyReport) {
        skyCover = skyReport.seen.word;
        cloudPct = SKY_COVER_PCT[skyCover];
        skySrc = 'airport_metar';
        if (!pSeen) {
          skyStation = secondary;
          used2nd.add(secondary);
        }
      } else if (skyK !== null) {
        skySrc = 'hrrr_15min';
      } else if (num(r.omCloudCoverPct) !== null) {
        cloudPct = r0(num(r.omCloudCoverPct));
        skySrc = 'hrrr_hourly';
      }
      const report = nearestReport(pReports, ms) ?? nearestReport(sReports, ms);
      const rainCode = report && report.wx && report.wx !== 'M' && (RAIN_CODE.test(report.wx) || /TS|DZ/.test(report.wx)) ? report.wx : null;
      const stationOf = (src) => (src ? src.replace(/^asos_/, '').split('_')[0] : null);
      const airStation = airSrc === 'airport_1min' || airSrc === 'airport_metar' ? stationOf(r.asos_airTempCSrc) : null;
      const windStation = windSrc === 'airport_1min' || windSrc === 'airport_metar' ? stationOf(r.windSource) : null;
      if (airStation && airStation !== primary) used2nd.add(airStation);
      if (windStation && windStation !== primary) used2nd.add(windStation);
      if (inSession) {
        const om = num(r.omPrecipMm);
        if (om !== null) {
          modelMm += om;
          modelMinutes += 1;
        }
      }
      const trackC = r1(num(r.trackTempC));
      const m = {
        t: r.utcIso,
        inSession,
        airC: r1(num(r.airTempC)),
        airSrc: num(r.airTempC) === null ? null : airSrc,
        trackC,
        trackMinC: trackSrc === 'trackside' ? r1(num(r.trackTempSensorMinC)) : null,
        trackMaxC: trackSrc === 'trackside' ? r1(num(r.trackTempSensorMaxC)) : null,
        trackSrc: trackC === null ? null : trackSrc,
        rhPct: r0(num(r.rhPct)),
        dewC: r1(num(r.dewPointC)),
        windKph: r1(num(r.windKph)),
        windDirDeg: r0(num(r.windDirDeg)) === 360 ? 0 : r0(num(r.windDirDeg)),
        gustKph: r1(num(r.gustKph)),
        windSrc: num(r.windKph) === null ? null : windSrc,
        precipMm: r3(num(r.precipMm)),
        precipSrc: num(r.precipMm) === null ? null : precipSrc,
        ghiWm2: r0(ghi),
        skySrc
      };
      if (skyCover !== null) m.skyCover = skyCover;
      if (cloudPct !== null) m.cloudPct = cloudPct;
      if (skyK !== null && skySrc !== 'hrrr_hourly') m.skyK = skyK;
      if (skyStation) m.skyStation = icao(skyStation);
      if (session.sessionType === 'race' && inSession) {
        skyCoverage.raceMinutes += 1;
        if (skySrc === 'airport_metar') skyCoverage[skyStation ? 'airportSecondary' : 'airport'] += 1;
        else if (skySrc === 'hrrr_15min') skyCoverage.hrrr15min += 1;
        else if (skySrc === 'hrrr_hourly') skyCoverage.hrrrHourly += 1;
        else skyCoverage.none += 1;
        if (skySrc === 'airport_metar' && skyK !== null) {
          confusion[skyCover][skyOfK(skyK)] += 1;
          raceSkyMinutes.push({ airport: skyCategoryOf(cloudPct), cover: skyCover, k: skyK, hrrr: skyOfK(skyK) });
        }
      }
      if (gustSrc && m.gustKph !== null && gustSrc !== m.windSrc) m.gustSrc = gustSrc;
      if (dewSrc && m.dewC !== null && dewSrc !== m.airSrc) m.dewSrc = dewSrc;
      if (airStation && airStation !== primary) m.airStation = icao(airStation);
      if (windStation && windStation !== primary) m.windStation = icao(windStation);
      if (rainCode) m.rainCode = rainCode;
      // the sky check: the airport's own sky report at this minute (races, in session, sun high enough)
      if (session.sessionType === 'race' && inSession && skyReport && skyK !== null) {
        const seen = skyReport.seen;
        if (seen) {
          sky.minutes += 1;
          const judge = (bucket, pct) => {
            const cat = skyCategoryOf(pct);
            if (!cat) return;
            sky[bucket].n += 1;
            if (seen.fits.includes(cat)) sky[bucket].agree += 1;
          };
          sky.clearSkyIndex.n += 1;
          if (seen.fits.includes(skyOfK(skyK))) sky.clearSkyIndex.agree += 1;
          const kc = cloudFromKastenCzeplak(skyK);
          sky.kastenCzeplak.n += 1;
          if (seen.fits.includes(skyCategoryOf(kc))) sky.kastenCzeplak.agree += 1;
          (sky.byYear[sid.slice(17, 21)] ??= { n: 0, agree: 0, hrrrHourlyAgree: 0 }).n += 1;
          if (seen.fits.includes(skyOfK(skyK))) sky.byYear[sid.slice(17, 21)].agree += 1;
          if (seen.fits.includes(skyCategoryOf(num(r.omCloudCoverPct)))) sky.byYear[sid.slice(17, 21)].hrrrHourlyAgree += 1;
          judge('hrrrHourly', num(r.omCloudCoverPct));
          const hours = raceWeather.get(sid)?.detail?.hours ?? [];
          const local = r.localIso;
          const nearestHour = hours.reduce((best, h) => (!best || Math.abs(Date.parse(`${h.time}:00Z`) - Date.parse(`${local}:00Z`)) < Math.abs(Date.parse(`${best.time}:00Z`) - Date.parse(`${local}:00Z`)) ? h : best), null);
          judge('ecmwfHourly', nearestHour?.cloudPct ?? null);
        }
      }
      return m;
    });

    if (session.sessionType === 'race' && raceSkyMinutes.length) {
      const modal = (key) => {
        const c = { clear: 0, partly: 0, overcast: 0 };
        for (const x of raceSkyMinutes) c[x[key]] += 1;
        return { counts: c, call: ['overcast', 'partly', 'clear'].reduce((b, k) => (c[k] > (b ? c[b] : 0) ? k : b), null) };
      };
      const ap = modal('airport');
      const hr = modal('hrrr');
      const covers = {};
      for (const x of raceSkyMinutes) covers[x.cover] = (covers[x.cover] ?? 0) + 1;
      const ks = raceSkyMinutes.map((x) => x.k).sort((x, y) => x - y);
      raceSky.push({
        sessionId: sid,
        minutes: raceSkyMinutes.length,
        airport: ap.call,
        hrrrIndex: hr.call,
        airportCover: covers,
        kMedian: ks[ks.length >> 1],
        minuteAgreePct: Math.round((1000 * raceSkyMinutes.filter((x) => x.airport === x.hrrr).length) / raceSkyMinutes.length) / 10
      });
    }

    // ---- wet or dry, the summary, stations and sources
    const reportRow = (session.weatherObservationRefs ?? []).map((id) => weatherById.get(id)).find((row) => row?.weatherSourceType === 'series_report');
    const seriesReport = reportRow ? { conditionRaw: reportRow.trackConditionRaw ?? reportRow.wetDry ?? reportRow.trackCondition ?? null } : null;
    const wetDry = wetDryFromMinutes({ minutes, window, seriesReport, modelMm: modelMinutes ? modelMm : null });
    if (wetDry.source === 'series_report') wetDry.seriesReport = seriesReport;
    if (wetDry.source === 'airport_1min' || wetDry.source === 'airport_metar') wetDry.station = icao(primary);
    const observed = observedCalls.get(sid);
    if (observed) wetDry.observed = { call: observed.wetDry, summary: observed.summary, file: 'analysis/career-weather/data/observed_calls.json' };
    const summary = summarizeWeatherMinutes({ minutes, wetDry });

    const elevDiff = (code) => checks.stations[track.id].find((s) => s.station === code)?.elevDiffM ?? null;
    const stationList = [];
    if (minutes.some((m) => m.airSrc === 'trackside' || m.trackSrc === 'trackside')) {
      stationList.push({ id: 'trackside', name: "Trackside station and track-surface sensors (INDYCAR timing feed)", distanceKm: 0, dzM: 0, role: 'trackside' });
    }
    stationList.push({ id: icao(primary), name: AIRPORT_NAMES[primary] ?? stations[0].name, distanceKm: stations[0].distanceKm, dzM: elevDiff(primary), role: 'airport_primary' });
    if (secondary && used2nd.has(secondary)) {
      stationList.push({ id: icao(secondary), name: AIRPORT_NAMES[secondary] ?? stations[1].name, distanceKm: stations[1].distanceKm, dzM: elevDiff(secondary), role: 'airport_secondary' });
    }
    stationList.push({ id: 'hrrr', name: 'NOAA HRRR model at the track', distanceKm: 0, dzM: null, role: 'model' });
    const usedSources = new Set();
    for (const m of minutes) for (const k of ['airSrc', 'trackSrc', 'windSrc', 'gustSrc', 'dewSrc', 'precipSrc', 'skySrc']) if (m[k]) usedSources.add(m[k]);
    if (wetDry.source) usedSources.add(wetDry.source);
    const order = Object.keys(WEATHER_MINUTE_SOURCES);
    const sourcesList = [...usedSources].sort((x, y) => order.indexOf(x) - order.indexOf(y)).map((id) => ({ id, ...WEATHER_MINUTE_SOURCES[id] }));

    const file = {
      schema: WEATHER_MINUTE_SCHEMA,
      sessionId: sid,
      trackId: track.id,
      timezone: tz,
      sessionType: session.sessionType,
      sessionName: session.sessionName,
      window,
      stations: stationList,
      wetDry,
      summary,
      sources: sourcesList,
      generatedBy: {
        script: 'scripts/build-weather-minute.mjs',
        input: 'analysis/performance-throughlines/work/weather_minute.csv.gz',
        inputSha256: tableSha,
        builder: 'analysis/performance-throughlines/scripts/08_weather_minute.py'
      },
      minutes
    };
    // ---- radar rain over the circuit, where the archive's scans cover the minutes
    let out = file;
    if (!process.argv.includes('--no-radar')) {
      const footprint = footprintFor(footprints, track.id);
      const radar = footprint && scansFromExtracts(root, footprint, Date.parse(minutes[0].t), Date.parse(minutes.at(-1).t));
      if (!footprint) faults.push(`${sid}: no radar footprint for ${track.id} (node scripts/build-mrms-footprints.mjs)`);
      else if (radar.missing.length) faults.push(`${sid}: ${radar.missing.length} radar scans not extracted (first ${radar.missing[0]}); run node scripts/backfill-mrms-radar.mjs, or build with --no-radar`);
      else out = withRadar({ file, footprint, scans: radar.scans, inputs: { extracts: radar.files }, summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
    }
    const problems = validateWeatherMinuteFile(out);
    if (problems.length) faults.push(...problems.slice(0, 3));
    writeFileSync(join(outDir, `${sid}.json`), serialize(out));
    written += 1;

    // ---- the races where the weather moved most (for the film; reported, not shown)
    if (session.sessionType === 'race') {
      const inside = minutes.filter((m) => m.inSession);
      const trackVals = inside.filter((m) => (summary.track.basis === 'measured' ? m.trackSrc === 'trackside' : m.trackSrc !== 'trackside') && m.trackC !== null);
      const swing = trackVals.length ? Math.max(...trackVals.map((m) => m.trackC)) - Math.min(...trackVals.map((m) => m.trackC)) : null;
      const at = (pred) => inside.find(pred) ?? null;
      const hi = trackVals.reduce((b, m) => (!b || m.trackC > b.trackC ? m : b), null);
      const loT = trackVals.reduce((b, m) => (!b || m.trackC < b.trackC ? m : b), null);
      film.push({ sessionId: sid, trackId: track.id, window, wetDry: wetDry.call, wetDrySource: wetDry.source, words: wetDry.words ?? null, trackSwingC: swing, trackHigh: hi && { t: hi.t, c: hi.trackC }, trackLow: loT && { t: loT.t, c: loT.trackC }, trackBasis: summary.track.basis, firstRain: at((m) => m.precipMm > 0 || (m.rainCode && RAIN_CODE.test(m.rainCode)))?.t ?? null, precipMm: summary.precip.totalMm });
    }
  }

  const index = writeIndex();
  const pct = (b) => (b.n ? Math.round((1000 * b.agree) / b.n) / 10 : null);
  const byRace = { agree: 0, adjacent: 0, opposite: 0 };
  for (const r of raceSky) {
    if (r.airport === r.hrrrIndex) byRace.agree += 1;
    else if (new Set([r.airport, r.hrrrIndex]).has('partly')) byRace.adjacent += 1;
    else byRace.opposite += 1;
  }
  const strictAgree = confusion.CLR.clear + confusion.FEW.clear + confusion.SCT.partly + confusion.BKN.partly + confusion.OVC.overcast + confusion.VV.overcast;
  const strictN = Object.values(confusion).reduce((n, row) => n + row.clear + row.partly + row.overcast, 0);
  const skyOut = {
    schema: 'brycecast.minute-sky-check.v2',
    decision: "The replay's sky follows the airport's reported cloud cover wherever a report with a sky is within five minutes (nearest airport first); HRRR's 15-minute clear-sky index only where none is, and HRRR's hourly cloud where the sun stands under 10 degrees. Each minute names its source (skySrc).",
    coverage: { ...skyCoverage, airportPct: Math.round((1000 * (skyCoverage.airport + skyCoverage.airportSecondary)) / skyCoverage.raceMinutes) / 10 },
    question: "Where both exist, does HRRR's clear-sky index call the same sky as the airport's report? A bad disagreement on sunny against overcast race windows would mean the stand-in misleads where it is used.",
    method: "Race minutes in session with the sun 10 degrees or more above the horizon and an airport sky report within five minutes. Airport: the most covered layer, at its okta midpoint (CLR 0 %, FEW 19, SCT 44, BKN 75, OVC and VV 100), in the hourly rule's categories (clear under 30 %, overcast from 80 %), so FEW reads clear and BKN partly cloudy. HRRR: k = 15-minute GHI / Haurwitz clear-sky GHI; clear at k >= 0.9, partly cloudy from 0.5, else overcast. ASOS ceilometers see cloud only up to 12,000 ft, so high cloud the radiation feels can read CLR at the airport.",
    minutes: strictN,
    minuteConfusion: confusion,
    minuteAgreePct: { sameCategory: Math.round((1000 * strictAgree) / strictN) / 10, compatible: pct(sky.clearSkyIndex) },
    minuteOpposite: { airportClearHrrrOvercast: confusion.CLR.overcast + confusion.FEW.overcast, airportOvercastHrrrClear: confusion.OVC.clear + confusion.VV.clear },
    races: { n: raceSky.length, ...byRace },
    racesOpposite: raceSky.filter((r) => r.airport !== r.hrrrIndex && !new Set([r.airport, r.hrrrIndex]).has('partly')),
    racesDisagree: raceSky.filter((r) => r.airport !== r.hrrrIndex),
    standInAgreementPct: { clearSkyIndexHrrr15min: pct(sky.clearSkyIndex), hrrrHourlyCloud: pct(sky.hrrrHourly), ecmwfHourlyCloud: pct(sky.ecmwfHourly), kastenCzeplakCloudFromIndex: pct(sky.kastenCzeplak) },
    standInNote: "compatible agreement (CLR clear; FEW clear or partly; SCT partly; BKN partly or overcast; OVC overcast) of each stand-in with the airport, on the same minutes: why the clear-sky index, not hourly cloud, fills the minutes no report covers.",
    byYearPct: Object.fromEntries(Object.entries(sky.byYear).sort().map(([y, b]) => [y, { minutes: b.n, clearSkyIndex: Math.round((1000 * b.agree) / b.n) / 10, hrrrHourlyCloud: Math.round((1000 * b.hrrrHourlyAgree) / b.n) / 10 }])),
    thresholds: 'The 0.9 and 0.5 cut points are round values; fitted on 2024 alone the best pair is 0.89 and 0.70, which agrees 79.8 % on 2025-2026 held out, so the rule is not tuned to these minutes.',
    negativeResult: 'Cloud cover from the index by inverting Kasten & Czeplak (1980), then the hourly thresholds, agrees far less (kastenCzeplakCloudFromIndex): the inversion is steep near k = 1, so a clear sky with k = 0.98 reads 34 % cloud. Not used.'
  };
  writeFileSync(skyCheckPath, `${JSON.stringify(skyOut, null, 2)}\n`);
  const sizes = Object.values(index.sessions).map((s) => s.bytes).sort((x, y) => x - y);
  const gzs = Object.values(index.sessions).map((s) => s.gzipBytes).sort((x, y) => x - y);
  const races = Object.values(index.sessions).filter((s) => s.sessionType === 'race');
  console.log(JSON.stringify({
    written,
    faults: faults.length,
    firstFaults: faults.slice(0, 10),
    consistencyWith08: consistency,
    bytes: { total: index.bytes, gzipTotal: index.gzipBytes, median: sizes[sizes.length >> 1], max: sizes.at(-1), gzipMedian: gzs[gzs.length >> 1], gzipMax: gzs.at(-1), raceMedian: races.map((s) => s.bytes).sort((x, y) => x - y)[races.length >> 1], raceGzipMedian: races.map((s) => s.gzipBytes).sort((x, y) => x - y)[races.length >> 1] },
    sky: { coverage: skyOut.coverage, minuteAgreePct: skyOut.minuteAgreePct, minuteOpposite: skyOut.minuteOpposite, races: skyOut.races }
  }, null, 2));
  if (process.env.BRYCECAST_WEATHER_MINUTE_FILM) writeFileSync(process.env.BRYCECAST_WEATHER_MINUTE_FILM, `${JSON.stringify(film, null, 1)}\n`);
  if (faults.length) process.exit(1);
};

main();
