// Checks the minute weather files (docs/data/WEATHER_MINUTE_FORMAT.md) the site serves from
// public/data/weather-minute/: every file against the format (scripts/lib/weather-minute.mjs recomputes `wetDry` and
// `summary` from the minutes and fails on any difference), the index against the files, and, for 2024-2026, each
// non-race session's in-session means against the analysis's own session figures
// (analysis/performance-throughlines/output/weather_minute_sessions.csv; a race's window is the race record's, not
// 08's, so its means are not 08's). Reads only; fetches nothing.
//
//   node scripts/check-weather-minute.mjs
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WEATHER_MINUTE_DIR, validateWeatherMinuteFile } from './lib/weather-minute.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, WEATHER_MINUTE_DIR);
const sessionsCsv = join(root, 'analysis/performance-throughlines/output/weather_minute_sessions.csv');
const faults = [];

if (!existsSync(dir)) {
  console.error(`no ${WEATHER_MINUTE_DIR}`);
  process.exit(1);
}
const names = readdirSync(dir).filter((n) => n.startsWith('session_') && n.endsWith('.json')).sort();
const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
if (index.schema !== 'brycecast.weather-minute-index.v1') faults.push(`index schema ${index.schema}`);
if (index.files !== names.length) faults.push(`index lists ${index.files} files, the folder has ${names.length}`);

const analysis = new Map();
if (existsSync(sessionsCsv)) {
  const lines = readFileSync(sessionsCsv, 'utf8').split('\n').filter(Boolean);
  const head = lines[0].split(',');
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    analysis.set(cells[0], Object.fromEntries(head.map((k, i) => [k, cells[i]])));
  }
}

let bytes = 0;
let compared = 0;
let worst = 0;
for (const name of names) {
  const buf = readFileSync(join(dir, name));
  bytes += buf.length;
  let file;
  try {
    file = JSON.parse(buf.toString('utf8'));
  } catch (error) {
    faults.push(`${name}: not JSON (${error.message})`);
    continue;
  }
  if (`${file.sessionId}.json` !== name) faults.push(`${name}: holds ${file.sessionId}`);
  faults.push(...validateWeatherMinuteFile(file));
  const entry = index.sessions?.[file.sessionId];
  if (!entry) faults.push(`${name}: not in the index`);
  else {
    if (entry.bytes !== buf.length || entry.sha256 !== createHash('sha256').update(buf).digest('hex')) faults.push(`${name}: the index's size or hash is stale`);
    if (entry.gzipBytes !== gzipSync(buf, { level: 9 }).length) faults.push(`${name}: the index's gzip size is stale`);
    if (entry.wetDry !== (file.wetDry?.call ?? null)) faults.push(`${name}: the index's wet or dry call is stale`);
  }
  // the analysis's own figures, where the window is the analysis's
  const a = analysis.get(file.sessionId);
  if (a && file.window.start === a.windowStartUtc && file.window.end === a.windowEndUtc) {
    for (const [mean, figure] of [[file.summary.air.meanC, 'airTempC_mean'], [file.summary.wind.meanKph, 'windKph_mean'], [file.summary.rh.meanPct, 'rhPct_mean']]) {
      if (a[figure] === '' || mean === null) continue;
      const diff = Math.abs(mean - Number(a[figure]));
      // the minutes are rounded to 0.1 (humidity to 1) before the mean is taken, and the mean again: up to one step apart
      const step = figure === 'rhPct_mean' ? 1 : 0.1;
      worst = Math.max(worst, diff / step);
      if (diff > step + 1e-9) faults.push(`${file.sessionId}: summary ${figure.replace('_mean', '')} ${mean} against the analysis's ${a[figure]}`);
    }
    compared += 1;
  }
}
for (const id of Object.keys(index.sessions ?? {})) if (!names.includes(`${id}.json`)) faults.push(`index lists ${id}, which has no file`);
if (index.bytes !== bytes) faults.push(`index total ${index.bytes} bytes, the files ${bytes}`);

console.log(JSON.stringify({ files: names.length, bytes, comparedWithAnalysis: compared, worstMeanDiffInRoundingSteps: Math.round(worst * 100) / 100, faults: faults.length, first: faults.slice(0, 10) }, null, 2));
if (faults.length) process.exit(1);
