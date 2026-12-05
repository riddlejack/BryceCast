#!/usr/bin/env node
/**
 * Every weather hour the site keeps is the hour it says it is.
 *
 * A raw day from the Open-Meteo archive is labelled in one UTC offset, the zone's
 * offset on the day of the request. For each race this fails when a raw day's offset
 * is not the track's true offset and the kept hours were not converted through it:
 * the stored value must be the raw value at that instant. Rain, and a rain code, must
 * come from the hours the race or session ran in, each labelled at its end.
 *
 *   npm run career:race-weather:check                 the race record (needs the raw days)
 *   npm run career:race-weather:check -- --dataset    also the INDY NXT rows of the canonical dataset (or of the dataset named after it)
 *   node scripts/check-race-weather-clock.mjs --file <race-weather.json>
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockFaults, hoursByUtc, localToUtcMs, rainFaults, sessionRain, utcMsToLocal, windowStamps, zoneOffsetSeconds } from './lib/open-meteo-archive.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const argAfter = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null);
const rawDays = new Map();
const rawDay = async (path) => {
  if (!rawDays.has(path)) rawDays.set(path, await readJson(join(root, path)));
  return rawDays.get(path);
};
const faults = [];
let checked = 0;
let converted = 0;
let rainWrong = 0;

const record = await readJson(argAfter('--file') ?? join(root, 'analysis/career-weather/output/race-weather.json'));
const KEPT = { tempC: 'temperature_2m', precipitationMm: 'precipitation', cloudPct: 'cloud_cover', windKph: 'wind_speed_10m', gustKph: 'wind_gusts_10m', windFromDeg: 'wind_direction_10m', weatherCode: 'weather_code' };
for (const race of record.races) {
  const { timezone, hours, rawArtifactPaths } = race.detail;
  const payloads = await Promise.all(rawArtifactPaths.map(rawDay));
  const startUtc = localToUtcMs(race.window.start, timezone);
  const trueOffset = zoneOffsetSeconds(timezone, startUtc);
  const off = payloads.some((payload) => payload.response.utc_offset_seconds !== trueOffset);
  checked += 1;
  if (off) converted += 1;
  const found = clockFaults({
    timezone,
    payloads,
    kept: hours.map((hour) => ({ time: hour.time, values: Object.fromEntries(Object.entries(KEPT).map(([key, raw]) => [raw, hour[key]])) }))
  });
  // The hours kept must also be the window's own: the first at or before the start, the last at or after the end.
  const at = (time) => localToUtcMs(time, timezone);
  if (!hours.length || at(hours[0].time) > startUtc || startUtc - at(hours[0].time) >= 3600e3 || at(hours.at(-1).time) < at(race.window.end)) found.push(`kept hours ${hours[0]?.time} to ${hours.at(-1)?.time} do not span the window ${race.window.start} to ${race.window.end}`);
  if (race.detail.utcOffsetSeconds !== trueOffset) found.push(`utcOffsetSeconds is ${race.detail.utcOffsetSeconds}, the track's offset is ${trueOffset}`);
  const rawOffsets = payloads.map((payload) => payload.response.utc_offset_seconds);
  if (JSON.stringify(race.detail.rawUtcOffsetSeconds) !== JSON.stringify(rawOffsets)) found.push(`rawUtcOffsetSeconds is ${JSON.stringify(race.detail.rawUtcOffsetSeconds)}, the raw days carry ${JSON.stringify(rawOffsets)}`);
  // window.end is cut to the minute; a race that ran seconds past the hour keeps one label more.
  const rainy = [0, 59e3].map((seconds) => new Set(windowStamps(startUtc, at(race.window.end) + seconds).precedingHour)).find((set) => set.has(at(hours.at(-1).time))) ?? new Set();
  // a minute row (INDY NXT) keeps the hourly model's own values under `hourly`; its top-level rain and sky are the minutes'
  const hourly = race.grain === 'minute' ? race.hourly : race;
  const rain = rainFaults({ precedingHours: hours.filter((hour) => rainy.has(at(hour.time))), rainMm: hourly.rainMm, sky: hourly.sky });
  if (rain.length) rainWrong += 1;
  found.push(...rain);
  if (found.length) faults.push({ id: race.sessionId, found });
}
console.log(`race record: ${checked} races, ${converted} on raw days labelled in another offset, ${faults.length} with a wrong hour, ${rainWrong} with rain or a rainy sky from outside the window`);

if (process.argv.includes('--dataset')) {
  const named = argAfter('--dataset');
  const datasetPath = named && !named.startsWith('--') ? named : join(root, 'data/career/career.dataset.json');
  const dataset = await readJson(datasetPath);
  const sessions = new Map(dataset.sessions.map((row) => [row.id, row]));
  const tracks = new Map(dataset.tracks.map((row) => [row.id, row]));
  const FIELDS = { ambientTempC: 'temperature_2m', cloudCoverPct: 'cloud_cover', windSpeedKph: 'wind_speed_10m', windGustKph: 'wind_gusts_10m', windDirectionDeg: 'wind_direction_10m' };
  const rows = dataset.weatherObservations.filter((row) => row.weatherSourceType === 'grid_reanalysis');
  let wrong = 0;
  let rowsWrongRain = 0;
  for (const row of rows) {
    const session = sessions.get(row.sessionId);
    const timezone = session?.timezone ?? tracks.get(row.trackId)?.timezone;
    const payload = await rawDay(row.rawArtifactPath);
    const found = clockFaults({
      timezone,
      payloads: [payload],
      kept: [{ time: row.observedAt, values: Object.fromEntries(Object.entries(FIELDS).map(([key, raw]) => [raw, row[key]])) }]
    });
    if (found.length) wrong += 1;
    // Rain: the hours the session ran in, by the hour before each label.
    const indexByUtc = hoursByUtc(payload);
    const hourAt = (utcMs) => (indexByUtc.has(utcMs) ? Object.fromEntries(['precipitation', 'rain', 'weather_code'].map((key) => [key, payload.response.hourly[key]?.[indexByUtc.get(utcMs)] ?? null])) : null);
    const end = session?.actualEnd ?? session?.scheduledEnd ?? null;
    const rain = sessionRain({
      startMs: localToUtcMs(row.sourceSessionStart, timezone),
      endMs: typeof end === 'string' && end.includes('T') ? localToUtcMs(end, timezone) : null,
      nearestMs: localToUtcMs(row.observedAt, timezone),
      hourAt
    });
    const rainHours = rain.stamps.map((utcMs) => utcMsToLocal(utcMs, timezone));
    const wrongRain = ['precipitationMm', 'rainMm', 'weatherCode'].filter((key) => row[key] !== rain[key]).map((key) => `${key} is ${row[key]}, the hours it ran in say ${rain[key]}`);
    if (JSON.stringify(row.rainHours) !== JSON.stringify(rainHours)) wrongRain.push(`rainHours is ${JSON.stringify(row.rainHours)}, the session ran in the hours ending ${rainHours.join(', ')}`);
    if (wrongRain.length) rowsWrongRain += 1;
    found.push(...wrongRain);
    if (!found.length) continue;
    faults.push({ id: row.id, found });
  }
  console.log(`canonical dataset: ${rows.length} INDY NXT rows, ${wrong} with a wrong hour, ${rowsWrongRain} without the rain of the hours the session ran in`);
}

for (const { id, found } of faults.slice(0, 12)) console.error(`FAIL ${id}: ${found[0]}${found.length > 1 ? ` (and ${found.length - 1} more)` : ''}`);
if (faults.length) {
  console.error(`${faults.length} weather records are not at the hour they name.`);
  process.exit(1);
}
