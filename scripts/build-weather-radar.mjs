// Radar rain into the 2024-2026 minute weather files (public/data/weather-minute/<sessionId>.json): every minute a
// NOAA MRMS PrecipRate scan covers takes the radar's rain over the track (`radar_mrms`), the airport or HRRR value
// kept beside it; the scans themselves go into the file's `radar` block, absent and unseen scans included. Reads the
// extracts scripts/backfill-mrms-radar.mjs saved (data/career/raw/weather/mrms-preciprate/, git-ignored) and the
// footprints (data/weather/mrms-track-footprints.json); fetches nothing. Re-running gives the same files. The wet or
// dry call does not move (the run fails if it would), and the index is rebuilt by the format owner's script.
//
//   node scripts/build-weather-radar.mjs            every file
//   node scripts/build-weather-radar.mjs --check    fail if any file differs from what the extracts give
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildMinuteIndex, serializeMinuteFile } from './lib/weather-minute-contract.mjs';
import { WEATHER_MINUTE_DIR, WEATHER_MINUTE_SOURCES, summarizeWeatherMinutes, validateWeatherMinuteFile, wetDryFromMinutes } from './lib/weather-minute.mjs';
import { footprintFor, radarCounts, readFootprints, scansFromExtracts, withRadar } from './lib/weather-radar.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, WEATHER_MINUTE_DIR);
const CHECK = process.argv.includes('--check');
const footprints = readFootprints(root);
const names = readdirSync(dir).filter((n) => n.startsWith('session_') && n.endsWith('.json')).sort();
const faults = [];
const totals = { files: 0, withRadarRain: 0, minutes: 0, radarMinutes: 0, scans: 0, absent: 0, noValue: 0, changed: 0 };
for (const name of names) {
  const path = join(dir, name);
  const text = readFileSync(path, 'utf8');
  const file = JSON.parse(text);
  const footprint = footprintFor(footprints, file.trackId);
  if (!footprint) {
    faults.push(`${file.sessionId}: no footprint for ${file.trackId}`);
    continue;
  }
  const { scans, missing, files } = scansFromExtracts(root, footprint, Date.parse(file.minutes[0].t), Date.parse(file.minutes.at(-1).t));
  if (missing.length) {
    faults.push(`${file.sessionId}: ${missing.length} scans not extracted yet (first ${missing[0]}); run node scripts/backfill-mrms-radar.mjs`);
    continue;
  }
  const out = withRadar({ file, footprint, scans, inputs: { extracts: files }, summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
  const problems = validateWeatherMinuteFile(out);
  if (problems.length) {
    faults.push(...problems.slice(0, 3));
    continue;
  }
  const next = serializeMinuteFile(out);
  const counts = radarCounts(out.minutes);
  totals.files += 1;
  totals.minutes += counts.minutes;
  totals.radarMinutes += counts.radar;
  totals.scans += scans.length;
  totals.absent += scans.filter((s) => s.status === 'absent').length;
  totals.noValue += scans.filter((s) => s.status === 'no_coverage' || s.status === 'missing').length;
  if (out.summary.radar?.rainMinutes > 0) totals.withRadarRain += 1;
  if (next !== text) {
    totals.changed += 1;
    if (CHECK) faults.push(`${file.sessionId}: differs from what the extracts give`);
    else writeFileSync(path, next);
  }
}
if (!CHECK && totals.changed) {
  const index = rebuildMinuteIndex(root);
  if (!index.ok) faults.push(`index: ${index.output}`);
}
console.log(JSON.stringify({ ...totals, faults: faults.length, first: faults.slice(0, 10) }, null, 2));
if (faults.length) process.exit(1);
