#!/usr/bin/env node
/**
 * Every weather hour the site keeps is the hour it says it is.
 *
 * A raw day from the Open-Meteo archive is labelled in one UTC offset, the zone's
 * offset on the day of the request. For each race this fails when a raw day's offset
 * is not the track's true offset and the kept hours were not converted through it:
 * the stored value must be the raw value at that instant.
 *
 *   npm run career:race-weather:check                 the race record (needs the raw days)
 *   npm run career:race-weather:check -- --dataset    also the INDY NXT rows of the canonical dataset
 *   node scripts/check-race-weather-clock.mjs --file <race-weather.json>
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockFaults, localToUtcMs, rainFaults, windowStamps, zoneOffsetSeconds } from './lib/open-meteo-archive.mjs';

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
  const rain = rainFaults({ precedingHours: hours.filter((hour) => rainy.has(at(hour.time))), rainMm: race.rainMm, sky: race.sky });
  if (rain.length) rainWrong += 1;
  found.push(...rain);
  if (found.length) faults.push({ id: race.sessionId, found });
}
console.log(`race record: ${checked} races, ${converted} on raw days labelled in another offset, ${faults.length} with a wrong hour, ${rainWrong} with rain or a rainy sky from outside the window`);

if (process.argv.includes('--dataset')) {
  const dataset = await readJson(join(root, 'data/career/career.dataset.json'));
  const sessions = new Map(dataset.sessions.map((row) => [row.id, row]));
  const tracks = new Map(dataset.tracks.map((row) => [row.id, row]));
  const FIELDS = { ambientTempC: 'temperature_2m', precipitationMm: 'precipitation', cloudCoverPct: 'cloud_cover', windSpeedKph: 'wind_speed_10m', windGustKph: 'wind_gusts_10m', windDirectionDeg: 'wind_direction_10m', weatherCode: 'weather_code' };
  const rows = dataset.weatherObservations.filter((row) => row.weatherSourceType === 'grid_reanalysis');
  let wrong = 0;
  for (const row of rows) {
    const found = clockFaults({
      timezone: sessions.get(row.sessionId)?.timezone ?? tracks.get(row.trackId)?.timezone,
      payloads: [await rawDay(row.rawArtifactPath)],
      kept: [{ time: row.observedAt, values: Object.fromEntries(Object.entries(FIELDS).map(([key, raw]) => [raw, row[key]])) }]
    });
    if (!found.length) continue;
    wrong += 1;
    faults.push({ id: row.id, found });
  }
  console.log(`canonical dataset: ${rows.length} INDY NXT rows, ${wrong} with a wrong hour`);
}

for (const { id, found } of faults.slice(0, 12)) console.error(`FAIL ${id}: ${found[0]}${found.length > 1 ? ` (and ${found.length - 1} more)` : ''}`);
if (faults.length) {
  console.error(`${faults.length} weather records are not at the hour they name.`);
  process.exit(1);
}
