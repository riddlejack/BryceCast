// Weather for every race of Bryce's career, one record per race session.
//
// Extends the INDY NXT backfill (scripts/backfill-indy-nxt-weather.mjs) to the
// whole career with the same source: the Open-Meteo Historical Weather API
// (Best match, ECMWF IFS), hourly, at the track's coordinates. Hourly is
// the finest grain that archive serves.
//
// The window is the race itself (scripts/lib/race-window.mjs): green flag to
// checkered flag from the race's replay feed where it has one (every INDY NXT race
// 2024-2026), else its start on the official sheet (actualStart, else
// scheduledStart) to that start plus the race's length (the winner's official
// total time, else Bryce's, else the format printed on the sheet, else laps times
// the winner's best lap). Where a race has no clock start, the stated race-day
// window 09:00 to 18:00 local is used instead (basis 'race_day').
//
// The window is turned into UTC with the track's true offset on the day, and each raw
// day's hours with the offset that day carries, so a raw day asked for in the other
// half of the year is read at the right hour (lib/open-meteo-archive.mjs;
// npm run career:race-weather:check proves it against the raw days).
//
// Source tiers stay apart:
//   - an official series condition report (weatherObservations of type
//     series_report on the race session) decides wet or dry;
//   - otherwise wet or dry comes from the reanalysis rain in the window, and is
//     labelled as such. Reanalysis is modelled, never observed.
//
// INDY NXT races (2024 on) are minute by minute instead: their headline figures and wet or dry call come from the
// minute weather files (public/data/weather-minute/<sessionId>.json, scripts/build-weather-minute.mjs; the trackside
// sensors, the nearest airport's one-minute data and reports, and NOAA HRRR), and the hourly model's values are kept
// beside them under `hourly`. analysis/career-weather/output/MINUTE_VS_HOURLY.md lists every race where the two
// disagree. Every other series keeps the hourly model average.
//
// The canonical dataset is not modified: several producers key weather rows by
// session, so a modelled row there could displace an official report. Raw
// responses are cached under data/career/raw/weather/open-meteo/career/ (INDY NXT
// reuses the existing indy-nxt cache), requests are serial, and the result is
// analysis/career-weather/output/race-weather.json, which the UI data package
// reads as careerLab.raceWeather.
//
// The archive trails real time by days. A day it has not finished is not cached and
// gives no record: the race is listed under coverage.pending and asked for again on
// the next run (the post-race roll runs this step every time).
//
//   node scripts/build-career-race-weather.mjs            # cache first
//   node scripts/build-career-race-weather.mjs --refresh  # refetch every day
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockFaults, loadArchiveDay, loadHours, rainFaults, skyFromRain, utcMsToLocal, windowStamps, zoneOffsetSeconds } from './lib/open-meteo-archive.mjs';
import { BRYCE, raceWindow } from './lib/race-window.mjs';
import { WEATHER_MINUTE_DIR, validateWeatherMinuteFile } from './lib/weather-minute.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const datasetPath = join(root, 'data/career/career.dataset.json');
const careerRawRoot = join(root, 'data/career/raw/weather/open-meteo/career');
const indyRawRoot = join(root, 'data/career/raw/weather/open-meteo/indy-nxt');
const outputPath = join(root, 'analysis/career-weather/output/race-weather.json');
// Observed wet/dry calls (station reports, race reports) for disputed races with no
// official series report. They outrank the reanalysis; a series report outranks them.
const observedCallsPath = join(root, 'analysis/career-weather/data/observed_calls.json');
const reportPath = join(root, 'data/career/reports/career-race-weather-report.json');
const minuteDir = join(root, WEATHER_MINUTE_DIR);
const diffPath = join(root, 'analysis/career-weather/output/MINUTE_VS_HOURLY.md');
const refresh = process.argv.includes('--refresh');
const REQUEST_GAP_MS = 400;

// Same variables as the INDY NXT backfill, so the INDY NXT cache serves as is.
const hourlyVariables = [
  'temperature_2m',
  'apparent_temperature',
  'relative_humidity_2m',
  'dew_point_2m',
  'precipitation',
  'rain',
  'weather_code',
  'cloud_cover',
  'pressure_msl',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'shortwave_radiation',
  'soil_temperature_0_to_7cm'
];

const SOURCE_NAME = "ECMWF IFS, via Open-Meteo's Historical Weather API (Best match; modeled, hourly)";
const MINUTE_SOURCE_NAME =
  'Minute by minute: the trackside sensors (INDYCAR timing feed, RaceTools replay files), NOAA MRMS radar rain over the circuit (via AWS Open Data), the nearest airport (NOAA ASOS one-minute data and METAR reports, via the Iowa Environmental Mesonet) and NOAA HRRR (via Open-Meteo)';
// The minute file's wet or dry source, in the race record's terms.
const MINUTE_WET_DRY_SOURCE = { series_report: 'series_report', airport_1min: 'measured', airport_metar: 'measured', hrrr_15min: 'hrrr' };
// What the race page and replay need from a minute file; the replay loads the file itself for the minutes.
const minuteBlock = (file) => {
  const s = file.summary;
  const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));
  return {
    file: `data/weather-minute/${file.sessionId}.json`,
    window: { start: file.window.start, end: file.window.end },
    timezone: file.timezone,
    stations: file.stations.filter((st) => st.role !== 'model').map((st) => pick(st, ['id', 'name', 'distanceKm', 'role'])),
    start: s.start,
    end: s.end,
    air: s.air,
    rh: s.rh,
    track: pick(s.track, ['meanC', 'minC', 'maxC', 'basis', 'src']),
    wind: s.wind,
    precip: s.precip,
    ...(s.radar ? { radar: s.radar } : {}),
    sky: pick(s.sky, ['category', 'minutes', 'airportCover', 'src']),
    coverage: s.coverage,
    wetDry: Object.fromEntries(Object.entries(pick(file.wetDry, ['call', 'source', 'words', 'station', 'rainMinutes', 'mm'])).filter(([, v]) => v !== null))
  };
};
const readMinuteFile = (sessionId) => {
  const path = join(minuteDir, `${sessionId}.json`);
  if (!existsSync(path)) return null;
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const problems = validateWeatherMinuteFile(file);
  if (problems.length) throw new Error(`${relative(root, path)}: ${problems[0]} (npm run career:weather-minute:check)`);
  return file;
};
const angleDiff = (a, b) => (a === null || b === null ? null : Math.abs(((a - b + 540) % 360) - 180));
const WET_MM = 0.5;

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const writeJson = async (path, value) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};
const asArray = (value) => (Array.isArray(value) ? value : []);
const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, digits = 1) => (value === null || value === undefined || !Number.isFinite(value) ? null : Number(value.toFixed(digits)));
const HOUR = 3600 * 1000;

const buildUrl = ({ latitude, longitude, startDate, endDate, timezone }) => {
  const url = new URL('https://archive-api.open-meteo.com/v1/archive');
  url.search = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    start_date: startDate,
    end_date: endDate,
    hourly: hourlyVariables.join(','),
    timezone,
    temperature_unit: 'celsius',
    wind_speed_unit: 'kmh',
    precipitation_unit: 'mm'
  }).toString();
  return url.toString();
};

let lastRequestAt = 0;
const fetchDay = async ({ track, date, timezone, isIndyNxt, report }) => {
  const indyPath = join(indyRawRoot, slug(track.id), `${date}.json`);
  const careerPath = join(careerRawRoot, slug(track.id), `${date}.json`);
  return loadArchiveDay({
    cachePaths: isIndyNxt ? [indyPath, careerPath] : [careerPath],
    writePath: careerPath,
    refresh,
    report,
    request: async () => {
      const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      const url = buildUrl({ latitude: track.latitude, longitude: track.longitude, startDate: date, endDate: date, timezone });
      let response;
      let body;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        lastRequestAt = Date.now();
        response = await fetch(url);
        body = await response.json().catch(() => null);
        if (response.status !== 429 && response.status < 500) break;
        await sleep(5000 * attempt);
      }
      return {
        requestedAt: new Date().toISOString(),
        request: { url, latitude: track.latitude, longitude: track.longitude, date, timezone, hourly: hourlyVariables },
        responseStatus: response.status,
        responseOk: response.ok,
        response: body
      };
    }
  });
};

const circularMeanDeg = (pairs) => {
  // Speed-weighted mean of "from" directions; null when there is no wind.
  let x = 0;
  let y = 0;
  for (const { deg, weight } of pairs) {
    if (deg === null || weight === null) continue;
    const rad = (deg * Math.PI) / 180;
    x += Math.sin(rad) * weight;
    y += Math.cos(rad) * weight;
  }
  if (Math.abs(x) < 1e-9 && Math.abs(y) < 1e-9) return null;
  const deg = (Math.atan2(x, y) * 180) / Math.PI;
  return Math.round((deg + 360) % 360);
};

const mean = (values) => {
  const nums = values.filter((value) => value !== null && Number.isFinite(value));
  return nums.length ? nums.reduce((sum, value) => sum + value, 0) / nums.length : null;
};

// Map an official series condition string to the contract's wet/dry.
const seriesWetDry = (value) => {
  const text = String(value ?? '').toLowerCase();
  if (text === 'wet') return 'wet';
  if (text === 'dry') return 'dry';
  if (['damp', 'drying', 'mixed', 'intermediate'].includes(text)) return 'mixed';
  return null;
};

// Calibrated on the 51 races with an official report: a 'mixed' band or rain
// in the hours before the start only lowered agreement, so the model says wet
// or dry, never mixed.
const reanalysisWetDry = (rainMm) => (rainMm >= WET_MM ? 'wet' : 'dry');

/** analysis/career-weather/output/MINUTE_VS_HOURLY.md: every minute race whose call changed, or whose temperature,
 *  wind or wind direction moved past 2 degC, 5 km/h or 45 degrees from the hourly model's figure. */
const writeDiff = async (records, observedCalls) => {
  const rows = records.filter((r) => r.grain === 'minute');
  const LIMIT = { tempC: 2, windKph: 5, dirDeg: 45 };
  const lines = [];
  let calls = 0;
  let temps = 0;
  let winds = 0;
  let dirs = 0;
  const listed = [];
  for (const r of rows) {
    const h = r.hourly;
    const dT = r.tempC !== null && h.tempC !== null ? round(r.tempC - h.tempC, 1) : null;
    const dW = r.windKph !== null && h.windKph !== null ? round(r.windKph - h.windKph, 1) : null;
    const dD = angleDiff(r.windFromDeg, h.windFromDeg);
    const callChanged = r.wetDry !== h.wetDry;
    const flags = [];
    if (callChanged) (flags.push('call'), (calls += 1));
    if (dT !== null && Math.abs(dT) > LIMIT.tempC) (flags.push('temperature'), (temps += 1));
    if (dW !== null && Math.abs(dW) > LIMIT.windKph) (flags.push('wind'), (winds += 1));
    if (dD !== null && dD > LIMIT.dirDeg) (flags.push('direction'), (dirs += 1));
    if (flags.length) listed.push({ r, h, dT, dW, dD, flags, callChanged });
  }
  const fmt = (v, unit = '') => (v === null || v === undefined ? '–' : `${v}${unit}`);
  const signed = (v, unit) => (v === null ? '–' : `${v > 0 ? '+' : ''}${v}${unit}`);
  const callText = (call, src) => `${call ?? '–'} (${src ?? '–'})`;
  lines.push('# INDY NXT race weather: minute by minute against the hourly model');
  lines.push('');
  lines.push('Generated by `scripts/build-career-race-weather.mjs`. For every INDY NXT race the race record now takes its figures from the minute file (`public/data/weather-minute/`); this table lists each race where that changes the wet or dry call, or moves the mean air temperature by more than 2 °C, the mean wind by more than 5 km/h or the mean wind direction by more than 45° from the hourly ECMWF IFS figure the site showed before. Both cover the same race window (green flag to checkered flag).');
  lines.push('');
  lines.push(`**Headline:** ${rows.length} races. Wet or dry call changed: ${calls}. Temperature more than 2 °C apart: ${temps}. Wind more than 5 km/h apart: ${winds}. Direction more than 45° apart: ${dirs}. ${listed.length} races listed.`);
  lines.push('');
  lines.push('The hourly call was the observed call (station and race reports) where one existed, else the model. The minute call is measured at the nearest airport (`measured`), else HRRR. Direction differences in light wind (under about 8 km/h) are large and mean little.');
  lines.push('');
  lines.push('| Race | Call: hourly → minute | Air °C: hourly → minute | Wind km/h: hourly → minute | From °: hourly → minute | Why listed |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const { r, h, dT, dW, dD, flags, callChanged } of listed) {
    const call = callChanged ? `**${callText(h.wetDry, h.wetDrySource)} → ${callText(r.wetDry, r.wetDrySource)}**` : `${r.wetDry} (both)`;
    lines.push(`| ${r.sessionId} (${r.window.start.slice(0, 10)}, ${r.detail.trackId.replace('track_', '')}) | ${call} | ${fmt(h.tempC)} → ${fmt(r.tempC)} (${signed(dT, '')}) | ${fmt(h.windKph)} → ${fmt(r.windKph)} (${signed(dW, '')}) | ${fmt(h.windFromDeg)} → ${fmt(r.windFromDeg)} (${fmt(dD, '°')}) | ${flags.join(', ')} |`);
  }
  const observedDiffer = rows.filter((r) => r.observed && r.observed.call !== r.wetDry);
  lines.push('');
  lines.push(`Hand-checked calls (observed_calls.json) kept beside the minute call: ${rows.filter((r) => r.observed).length}; disagreeing with it: ${observedDiffer.length}${observedDiffer.length ? ` (${observedDiffer.map((r) => r.sessionId).join(', ')})` : ''}.`);
  lines.push('');
  await mkdir(dirname(diffPath), { recursive: true });
  await writeFile(diffPath, `${lines.join('\n')}`);
  return { races: rows.length, calls, temps, winds, dirs, listed: listed.length };
};

const main = async () => {
  const generatedAt = new Date().toISOString();
  const dataset = await readJson(datasetPath);
  const events = new Map(asArray(dataset.events).map((row) => [row.id, row]));
  const tracks = new Map(asArray(dataset.tracks).map((row) => [row.id, row]));
  const sessions = new Map(asArray(dataset.sessions).map((row) => [row.id, row]));
  const weatherById = new Map(asArray(dataset.weatherObservations).map((row) => [row.id, row]));
  const evidenceById = new Map(asArray(dataset.sourceEvidence).map((row) => [row.id, row]));
  const resultsBySession = new Map();
  for (const result of asArray(dataset.results)) {
    if (!resultsBySession.has(result.sessionId)) resultsBySession.set(result.sessionId, []);
    resultsBySession.get(result.sessionId).push(result);
  }
  const observedCalls = new Map(asArray((await readJson(observedCallsPath)).calls).map((call) => [call.sessionId, call]));
  const raceSessionIds = [...new Set(asArray(dataset.results)
    .filter((row) => row.driverId === BRYCE && sessions.get(row.sessionId)?.sessionType === 'race')
    .map((row) => row.sessionId))].sort();

  const report = { generatedAt, source: SOURCE_NAME, refresh, races: raceSessionIds.length, fetched: 0, cacheHits: 0, notReady: 0, byBasis: {}, byWetDrySource: {}, bySky: {}, pending: [], skipped: [], rawArtifacts: [] };
  const records = [];

  for (const sessionId of raceSessionIds) {
    const session = sessions.get(sessionId);
    const event = events.get(session.eventId);
    const track = tracks.get(event?.trackId);
    if (!track || typeof track.latitude !== 'number' || typeof track.longitude !== 'number') {
      report.skipped.push({ sessionId, reason: 'missing_track_coordinates' });
      continue;
    }
    const results = resultsBySession.get(sessionId) ?? [];
    const raceWin = raceWindow({ session, event, track, results });
    if (raceWin.skip) {
      report.skipped.push({ sessionId, reason: raceWin.skip });
      continue;
    }
    // Every instant below is UTC ms; the track's wall clock only at the edges.
    const { timezone, basis, startMs, endMs, durationSource, startSource } = raceWin;
    const fromMs = (ms) => utcMsToLocal(ms, timezone);

    // Hourly stamps: instantaneous values at every hour from the hour before the
    // start to the hour after the end; precipitation is the hour ENDING at the
    // stamp, so the window's rain (and any rain or storm code) is read at the
    // stamps whose hour overlaps it (windowStamps).
    const window = windowStamps(startMs, endMs);
    const firstStamp = window.instant[0];
    const lastStamp = window.instant.at(-1);
    const stamps = [];
    for (let t = firstStamp - 3 * HOUR; t <= lastStamp; t += HOUR) stamps.push(t);
    const { hours, days, unfinishedDays, missing } = await loadHours({
      stamps,
      timezone,
      loadDay: (date) => fetchDay({ track, date, timezone, isIndyNxt: event.seriesId === 'series_indy_nxt', report })
    });
    const rawPaths = days.map((day) => relative(root, day.rawPath));
    const requestUrl = days.find((day) => day.date === fromMs(startMs).slice(0, 10))?.payload.request?.url ?? null;
    report.rawArtifacts.push(...rawPaths);
    if (unfinishedDays.length) {
      const raceDate = fromMs(startMs).slice(0, 10);
      report.pending.push({
        sessionId,
        raceDate,
        daysAfterRace: Math.floor((Date.parse(generatedAt) - Date.parse(`${raceDate}T00:00:00Z`)) / (24 * HOUR)),
        unfinishedDays,
        reason: 'archive_day_not_published'
      });
      continue;
    }
    if (missing.length) {
      report.skipped.push({ sessionId, reason: 'raw_days_do_not_cover_the_window', missing: missing.map(fromMs), rawPaths });
      continue;
    }
    const at = (t) => {
      const hour = hours.get(t);
      if (!hour) return null;
      const row = {};
      for (const key of hourlyVariables) {
        const value = hour.payload.response.hourly[key]?.[hour.index];
        row[key] = typeof value === 'number' && Number.isFinite(value) ? value : null;
      }
      return row;
    };
    const instant = [];
    for (const t of window.instant) if (at(t)) instant.push({ t, ...at(t) });
    const rainStamps = [];
    for (const t of window.precedingHour) if (at(t)) rainStamps.push({ t, ...at(t) });
    if (!instant.length) {
      report.skipped.push({ sessionId, reason: 'no_hourly_values_in_window', rawPaths });
      continue;
    }
    const rainMm = rainStamps.reduce((sum, row) => sum + (row.precipitation ?? 0), 0);
    let rainBeforeMm = 0;
    for (let t = firstStamp - 2 * HOUR; t <= firstStamp; t += HOUR) rainBeforeMm += at(t)?.precipitation ?? 0;
    const cloudPct = mean(instant.map((row) => row.cloud_cover));
    const windKph = mean(instant.map((row) => row.wind_speed_10m));
    const gusts = instant.map((row) => row.wind_gusts_10m).filter((value) => value !== null);
    const gustKph = gusts.length ? Math.max(...gusts) : null;
    const windFromDeg = circularMeanDeg(instant.map((row) => ({ deg: row.wind_direction_10m, weight: row.wind_speed_10m })));
    const tempC = mean(instant.map((row) => row.temperature_2m));
    // A rain or storm code speaks for the hour before its label, like the rain itself.
    const cloudSky = (cloudPct ?? 0) >= 80 ? 'overcast' : (cloudPct ?? 0) >= 30 ? 'partly' : 'clear';
    const sky = skyFromRain({ rainMm, codes: rainStamps.map((row) => row.weather_code) }) ?? cloudSky;

    // Wet or dry: the official series report wins; then an observed call; else the reanalysis rain.
    const reportRow = asArray(session.weatherObservationRefs)
      .map((id) => weatherById.get(id))
      .find((row) => row?.weatherSourceType === 'series_report' && seriesWetDry(row.wetDry ?? row.trackCondition) !== null);
    let wetDry;
    let wetDrySource;
    let seriesReport = null;
    let observed = null;
    if (reportRow) {
      wetDry = seriesWetDry(reportRow.wetDry ?? reportRow.trackCondition);
      wetDrySource = 'series_report';
      const evidence = evidenceById.get(asArray(reportRow.provenanceRefs)[0]);
      seriesReport = {
        conditionRaw: reportRow.trackConditionRaw ?? reportRow.ambientConditionRaw ?? reportRow.wetDry ?? null,
        weatherObservationId: reportRow.id,
        source: reportRow.source ?? null,
        url: evidence?.url ?? null
      };
    } else if (observedCalls.has(sessionId)) {
      const call = observedCalls.get(sessionId);
      if (!['wet', 'dry', 'mixed'].includes(call.wetDry)) throw new Error(`observed call for ${sessionId} has wetDry ${call.wetDry}`);
      wetDry = call.wetDry;
      wetDrySource = 'observed';
      observed = { summary: call.summary, evidence: asArray(call.evidence) };
    } else {
      wetDry = reanalysisWetDry(rainMm);
      wetDrySource = 'reanalysis';
    }

    const record = {
      sessionId,
      window: { start: fromMs(startMs), end: fromMs(endMs), basis },
      sky,
      wetDry,
      wetDrySource,
      rainMm: round(rainMm, 1),
      cloudPct: round(cloudPct, 0),
      windKph: round(windKph, 1),
      gustKph: round(gustKph, 1),
      windFromDeg,
      tempC: round(tempC, 1),
      source: { name: SOURCE_NAME, tier: 'modelled', url: requestUrl },
      seriesReport,
      observed,
      /* What the reanalysis alone would call, kept beside an official or observed call. */
      modelWetDry: reanalysisWetDry(rainMm),
      detail: {
        timezone,
        ...(startSource === 'replay_feed_first_green' ? { startSource } : {}),
        durationSource,
        trackId: track.id,
        latitude: track.latitude,
        longitude: track.longitude,
        rainInTwoHoursBeforeMm: round(rainBeforeMm, 1),
        // The track's offset at the start, and the offset each raw day is labelled in.
        utcOffsetSeconds: zoneOffsetSeconds(timezone, startMs),
        rawUtcOffsetSeconds: days.map((day) => day.payload.response.utc_offset_seconds),
        hours: instant.map((row) => ({
          time: fromMs(row.t),
          tempC: row.temperature_2m,
          precipitationMm: row.precipitation,
          cloudPct: row.cloud_cover,
          windKph: row.wind_speed_10m,
          gustKph: row.wind_gusts_10m,
          windFromDeg: row.wind_direction_10m,
          weatherCode: row.weather_code
        })),
        rawArtifactPaths: [...new Set(rawPaths)]
      }
    };
    const kept = record.detail.hours.map((hour) => ({
      time: hour.time,
      values: {
        temperature_2m: hour.tempC,
        precipitation: hour.precipitationMm,
        cloud_cover: hour.cloudPct,
        wind_speed_10m: hour.windKph,
        wind_gusts_10m: hour.gustKph,
        wind_direction_10m: hour.windFromDeg,
        weather_code: hour.weatherCode
      }
    }));
    const faults = clockFaults({ kept, payloads: days.map((day) => day.payload), timezone });
    faults.push(...rainFaults({ precedingHours: rainStamps.map((row) => ({ precipitationMm: row.precipitation, weatherCode: row.weather_code })), rainMm: record.rainMm, sky }));
    if (faults.length) throw new Error(`${sessionId}: ${faults[0]}`);

    // INDY NXT: minute by minute where the minute file exists; the hourly model's values kept under `hourly`
    const minuteFile = event.seriesId === 'series_indy_nxt' ? readMinuteFile(sessionId) : null;
    let out = { ...record, grain: 'hourly' };
    if (minuteFile) {
      const s = minuteFile.summary;
      const wd = minuteFile.wetDry;
      const minuteSource = MINUTE_WET_DRY_SOURCE[wd.source] ?? null;
      if (wd.source && !minuteSource) throw new Error(`${sessionId}: minute wet/dry source ${wd.source}`);
      const clouds = minuteFile.minutes.filter((m) => m.inSession && Number.isFinite(m.cloudPct)).map((m) => m.cloudPct);
      const { detail, ...hourlyHead } = record;
      out = {
        sessionId,
        window: record.window,
        grain: 'minute',
        sky: s.sky.category,
        wetDry: wd.call,
        wetDrySource: minuteSource,
        rainMm: round(s.precip.totalMm, 1),
        cloudPct: clouds.length ? round(mean(clouds), 0) : null,
        windKph: s.wind.meanKph,
        gustKph: s.wind.gustMaxKph,
        windFromDeg: s.wind.fromDeg,
        tempC: s.air.meanC,
        trackC: s.track.meanC,
        source: { name: MINUTE_SOURCE_NAME, tier: s.coverage.airMeasuredPct >= 50 && s.coverage.windMeasuredPct >= 50 ? 'measured' : 'modelled', url: null },
        seriesReport: minuteSource === 'series_report' ? record.seriesReport : null,
        // a hand-checked call from station and race reports, kept beside the measured one
        observed: observedCalls.has(sessionId) ? { call: observedCalls.get(sessionId).wetDry, summary: observedCalls.get(sessionId).summary, evidence: asArray(observedCalls.get(sessionId).evidence) } : null,
        // what HRRR alone would call
        modelWetDry: wd.modelCall ?? null,
        minute: minuteBlock(minuteFile),
        hourly: {
          sky: hourlyHead.sky,
          wetDry: hourlyHead.wetDry,
          wetDrySource: hourlyHead.wetDrySource,
          rainMm: hourlyHead.rainMm,
          cloudPct: hourlyHead.cloudPct,
          windKph: hourlyHead.windKph,
          gustKph: hourlyHead.gustKph,
          windFromDeg: hourlyHead.windFromDeg,
          tempC: hourlyHead.tempC,
          source: hourlyHead.source,
          modelWetDry: hourlyHead.modelWetDry
        },
        detail
      };
    }
    records.push(out);
    report.byGrain = report.byGrain ?? {};
    report.byGrain[out.grain] = (report.byGrain[out.grain] ?? 0) + 1;
    report.byBasis[basis] = (report.byBasis[basis] ?? 0) + 1;
    report.byWetDrySource[out.wetDrySource] = (report.byWetDrySource[out.wetDrySource] ?? 0) + 1;
    report.bySky[out.sky] = (report.bySky[out.sky] ?? 0) + 1;
  }

  // How far the model can be trusted: its wet or dry call on the races that
  // also have an official report.
  const calibrationRows = records.filter((row) => row.wetDrySource === 'series_report');
  const calibration = { races: calibrationRows.length, agree: 0, officialWetOrMixed: 0, modelCaughtWetOrMixed: 0, officialDry: 0, modelCalledDry: 0, allDryBaselineAgree: 0, skyRainAgree: 0 };
  for (const row of calibrationRows) {
    const model = reanalysisWetDry((row.hourly ?? row).rainMm ?? 0);
    const official = row.wetDry;
    if ((official === 'dry') === (model === 'dry')) calibration.agree += 1;
    if (official === 'dry') {
      calibration.officialDry += 1;
      calibration.allDryBaselineAgree += 1;
      if (model === 'dry') calibration.modelCalledDry += 1;
    } else {
      calibration.officialWetOrMixed += 1;
      if (model !== 'dry') calibration.modelCaughtWetOrMixed += 1;
    }
    const modelSky = (row.hourly ?? row).sky;
    if ((official === 'dry') === (modelSky !== 'rain' && modelSky !== 'storm')) calibration.skyRainAgree += 1;
  }
  report.calibration = calibration;
  for (const sessionId of observedCalls.keys()) {
    const row = records.find((record) => record.sessionId === sessionId);
    if (!row) throw new Error(`observed call ${sessionId} is not a race of the record`);
    // a minute record's measured call outranks the hand-checked one, which stays beside it; any disagreement is listed
    if (row.grain === 'minute') {
      if (row.observed?.call !== observedCalls.get(sessionId).wetDry) throw new Error(`observed call ${sessionId} is not kept beside the minute call`);
      continue;
    }
    if (row.wetDrySource !== 'observed') throw new Error(`observed call ${sessionId} is shadowed by ${row.wetDrySource}`);
  }
  await writeDiff(records, observedCalls);
  report.rawArtifacts = [...new Set(report.rawArtifacts)].sort();
  report.records = records.length;
  const output = {
    schemaVersion: 'career-race-weather.v1',
    generatedAt,
    datasetUpdatedAt: dataset.updatedAt ?? null,
    source: SOURCE_NAME,
    grain: 'hourly (the finest the Open-Meteo historical archive serves); INDY NXT races minute by minute (grain: minute)',
    rules: {
      window: 'session_sheet: green flag to checkered flag. Where the race has a replay feed (analysis/replay-feeds/output/replay-feeds-manifest.json), its first green to its last checkered (a RaceTools feed on the track’s local clock); else the official start (actualStart, else scheduledStart) to start + the race length (winner total time, else Bryce total time, else the sheet race format, else winner laps x best lap x 1.05, else 45 min). race_day: 09:00 to 18:00 local.',
      clock: 'Hours are placed in UTC: the window with the track’s true offset on the day, each raw day with the one UTC offset its response carries (that of the request date, which is not the race date’s in the other half of the year).',
      aggregation: 'Instantaneous values (temperature, cloud, wind) average the hourly stamps from the hour at or before the start to the hour at or after the end; gust is the maximum; wind direction is the speed-weighted circular mean of the from-direction. Rain sums the hourly precipitation of the hours that overlap the window; each is stamped at its end, so the stamp at or before the start is not among them.',
      sky: 'storm: a thunderstorm code (95-99) in an hour that overlaps the window; rain: 0.3 mm or more, or a moderate drizzle, rain or shower code in such an hour (a code speaks for the hour before its stamp; light drizzle, code 51, alone is not rain); overcast: mean cloud 80% or more; partly: 30% or more; clear: below 30%.',
      wetDry: 'series_report: the official series condition report on the race session decides (wet; dry; damp, drying or mixed read as mixed). reanalysis: 0.5 mm or more in the window is wet, else dry; the model never says mixed.',
      pending: 'The archive trails real time. A race whose day it has not finished publishing has no record here, is listed under coverage.pending, and is asked for again on the next run; an unfinished day is never read as clear or dry.',
      tiers: 'The ECMWF IFS model is modeled, never observed. An official series report decides wet or dry where one exists; then an observed call (nearest station reports and race reports, analysis/career-weather/data/observed_calls.json); else the model.',
      minute: 'INDY NXT races (grain: minute): every figure comes from the minute file (public/data/weather-minute/<sessionId>.json, docs/data/WEATHER_MINUTE_FORMAT.md): air temperature, wind and rain measured at the track or the nearest airport where they were, HRRR where not; track temperature measured by the trackside sensors (2024-2025) or modeled (2026); the sky from the airport reports. Means are over the race window, gust the maximum. Wet or dry: the series report, else measured precipitation at the airport (wetDrySource measured), else HRRR (hrrr). The hourly model values are kept under hourly; MINUTE_VS_HOURLY.md lists where the two disagree.'
    },
    coverage: { races: records.length, byGrain: report.byGrain ?? {}, byBasis: report.byBasis, byWetDrySource: report.byWetDrySource, bySky: report.bySky, pending: report.pending, skipped: report.skipped },
    calibration: { ...calibration, note: 'Wet-or-dry agreement of the model rule with the official series reports on the same races (wet, damp and drying count as not dry). allDryBaselineAgree is what calling every race dry would score. A modeled dry is weak evidence.' },
    races: records
  };
  await writeJson(outputPath, output);
  const { records: _omit, ...reportOut } = report;
  await writeJson(reportPath, reportOut);
  console.log(JSON.stringify({ wrote: relative(root, outputPath), races: records.length, calibration, fetched: report.fetched, cacheHits: report.cacheHits, byBasis: report.byBasis, byWetDrySource: report.byWetDrySource, bySky: report.bySky, pending: report.pending.length, skipped: report.skipped.length }, null, 2));
};

await main();
