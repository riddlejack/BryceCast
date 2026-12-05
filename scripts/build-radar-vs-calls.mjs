// Radar against the wet or dry calls: for every INDY NXT session 2024-2026, the radar's own call over the circuit
// (summary.radar.call in the minute file; RADAR_WET_MM in scripts/lib/weather-minute.mjs) beside the call the site
// shows (wetDry: the series report, then the nearest airport, then HRRR), and the radar's rain beside the airport's
// rain in the same window. Lists every session where they disagree, with times, and checks the radar against the
// airport's own gauge at the airport's grid cell (from the git-ignored extracts), so a disagreement can be read as
// distance (the rain fell on one and not the other) or as radar error (the radar and the gauge disagree at the
// same place). Changes no call; the lead decides whether radar becomes the wet/dry source.
//
//   node scripts/build-radar-vs-calls.mjs   write analysis/career-weather/output/RADAR_VS_CALLS.md and radar-vs-calls.json
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RADAR_RAIN_MMH, RADAR_SRC, RADAR_WET_MM, RAIN_CODE, WEATHER_MINUTE_DIR, fallbackPrecip, minuteMs, radarScanForMinute } from './lib/weather-minute.mjs';
import { extractPath, footprintFor, readFootprints, scanTimesFor } from './lib/weather-radar.mjs';
import { rateOf } from './lib/mrms.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, WEATHER_MINUTE_DIR);
const outMd = join(root, 'analysis/career-weather/output/RADAR_VS_CALLS.md');
const outJson = join(root, 'analysis/career-weather/output/radar-vs-calls.json');
const footprints = readFootprints(root);
const r2 = (v) => (v === null || v === undefined ? null : Math.round(v * 100) / 100);
const GAUGE_WET_MM = 0.25; // one tip of the ASOS bucket
const ONSET_APART_MIN = 10;

const local = (t, tz) => (t ? new Date(Date.parse(t)).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }) : null);
const localDate = (t, tz) => new Date(Date.parse(t)).toLocaleDateString('en-CA', { timeZone: tz });

/** Radar over one airport's grid cell, minute by minute over the window, from the extracts (null where none). */
const airportCellRadar = (file, footprint, icao, inside) => {
  const scans = new Map();
  for (const ms of scanTimesFor(minuteMs(file.minutes[0].t), minuteMs(file.minutes.at(-1).t))) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const path = extractPath(root, footprint.trackId, day);
    if (!existsSync(path)) return null;
    const ex = (airportCellRadar.cache ??= new Map()).get(path) ?? JSON.parse(readFileSync(path, 'utf8'));
    airportCellRadar.cache.set(path, ex);
    const scan = ex.scans[`${new Date(ms).toISOString().slice(0, 16)}Z`];
    if (scan && icao in (scan.airports ?? {})) scans.set(ms, { meanMmH: rateOf(scan.airports[icao]) });
  }
  let mm = 0;
  let covered = 0;
  let rainMinutes = 0;
  let first = null;
  for (const m of inside) {
    const s = radarScanForMinute(scans, minuteMs(m.t));
    if (!s) continue;
    covered += 1;
    mm += s.meanMmH / 60;
    if (s.meanMmH >= RADAR_RAIN_MMH - 1e-9) {
      rainMinutes += 1;
      first ??= m.t;
    }
  }
  return { mm: r2(mm), coveredPct: inside.length ? Math.round((1000 * covered) / inside.length) / 10 : null, rainMinutes, firstRain: first };
};

const rows = [];
for (const name of readdirSync(dir).filter((n) => n.startsWith('session_') && n.endsWith('.json')).sort()) {
  const file = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const inside = file.minutes.filter((m) => m.inSession);
  const radar = file.summary.radar ?? null;
  const primary = file.stations.find((s) => s.role === 'airport_primary');
  // the airport's rain: its gauge (one-minute data) and its reports' present weather, as the call reads them
  const gauge = inside.map(fallbackPrecip).filter((p) => p.src === 'airport_1min');
  const gaugeMm = gauge.length ? r2(gauge.reduce((s, p) => s + (p.mm ?? 0), 0)) : null;
  const gaugePct = inside.length ? Math.round((1000 * gauge.length) / inside.length) / 10 : 0;
  const airportRainMinute = (m) => {
    const p = fallbackPrecip(m);
    return (p.src === 'airport_1min' && p.mm > 0) || (typeof m.rainCode === 'string' && RAIN_CODE.test(m.rainCode) && !/^VC/.test(m.rainCode));
  };
  const airportRain = inside.filter(airportRainMinute);
  const footprint = footprintFor(footprints, file.trackId);
  const cell = primary && footprint ? airportCellRadar(file, footprint, primary.id, inside) : null;
  rows.push({
    sessionId: file.sessionId,
    trackId: file.trackId,
    sessionType: file.sessionType ?? null,
    sessionName: file.sessionName ?? null,
    date: localDate(file.window.start, file.timezone),
    timezone: file.timezone,
    window: file.window,
    windowLocal: `${local(file.window.start, file.timezone)}-${local(file.window.end, file.timezone)}`,
    call: { call: file.wetDry.call, source: file.wetDry.source, station: file.wetDry.station ?? null, mm: file.wetDry.mm ?? null, rainMinutes: file.wetDry.rainMinutes ?? null },
    radar,
    airport: { id: primary?.id ?? null, distanceKm: primary?.distanceKm ?? null, gaugeMm, gaugePct, rainMinutes: airportRain.length, firstRain: airportRain[0]?.t ?? null, codes: [...new Set(airportRain.map((m) => m.rainCode).filter(Boolean))] },
    airportCellRadar: cell
  });
}

// ---- disagreements
const radarSaysRain = (r) => (r.radar?.totalMm ?? 0) >= RADAR_WET_MM - 1e-9;
const radarAnyRain = (r) => (r.radar?.rainMinutes ?? 0) > 0;
const airportSaysRain = (r) => r.airport.rainMinutes > 0;
for (const r of rows) {
  const why = [];
  if (r.radar?.call && r.call.call && r.radar.call !== r.call.call) why.push('call');
  if (radarSaysRain(r) && !airportSaysRain(r)) why.push('radar rain, airport none');
  if (airportSaysRain(r) && !radarAnyRain(r)) why.push('airport rain, radar none');
  // both saw rain, but not at the same time: the onset ten minutes or more apart
  if (radarAnyRain(r) && airportSaysRain(r) && r.radar.firstRain && r.airport.firstRain) {
    const d = Math.round((minuteMs(r.airport.firstRain) - minuteMs(r.radar.firstRain)) / 60000);
    if (Math.abs(d) >= ONSET_APART_MIN) why.push(`onset ${Math.abs(d)} min ${d > 0 ? 'earlier' : 'later'} by radar`);
  }
  r.disagree = why;
  // size: how far apart the two rains are, mm (the airport's gauge where it has one, else 0.25 mm per reported tip-less rain minute is not invented: 0)
  r.gapMm = r2(Math.abs((r.radar?.totalMm ?? 0) - (r.airport.gaugeMm ?? 0)));
}
const listed = rows.filter((r) => r.disagree.length);
const byCall = listed.filter((r) => r.disagree.includes('call'));
const biggest = [...listed].sort((a, b) => (b.disagree.includes('call') - a.disagree.includes('call')) || b.gapMm - a.gapMm || (b.radar?.rainMinutes ?? 0) - (a.radar?.rainMinutes ?? 0)).slice(0, 3);

// ---- the radar against the gauge at the same place (the airport's cell), where the gauge covers the window
const pairs = rows.filter((r) => r.airportCellRadar && r.airport.gaugePct >= 80 && r.airportCellRadar.coveredPct >= 80);
const table = { bothWet: 0, radarOnly: 0, gaugeOnly: 0, bothDry: 0 };
for (const r of pairs) {
  const rw = r.airportCellRadar.mm >= RADAR_WET_MM - 1e-9;
  const gw = r.airport.gaugeMm >= GAUGE_WET_MM - 1e-9;
  table[rw && gw ? 'bothWet' : rw ? 'radarOnly' : gw ? 'gaugeOnly' : 'bothDry'] += 1;
}
const wetPairs = pairs.filter((r) => r.airportCellRadar.mm > 0 || r.airport.gaugeMm > 0);
const sumRadar = r2(wetPairs.reduce((s, r) => s + r.airportCellRadar.mm, 0));
const sumGauge = r2(wetPairs.reduce((s, r) => s + r.airport.gaugeMm, 0));

// ---- counts
const counts = {
  sessions: rows.length,
  races: rows.filter((r) => r.sessionType === 'race').length,
  withRadarRain: rows.filter(radarAnyRain).length,
  radarWetOrMixed: rows.filter((r) => r.radar?.call === 'wet' || r.radar?.call === 'mixed').length,
  currentWetOrMixed: rows.filter((r) => r.call.call === 'wet' || r.call.call === 'mixed').length,
  callDisagree: byCall.length,
  callDisagreeRaces: byCall.filter((r) => r.sessionType === 'race').length,
  radarRainAirportNone: listed.filter((r) => r.disagree.includes('radar rain, airport none')).length,
  airportRainRadarNone: listed.filter((r) => r.disagree.includes('airport rain, radar none')).length,
  onsetApart: listed.filter((r) => r.disagree.some((w) => w.startsWith('onset'))).length,
  listed: listed.length
};

const fmtRadar = (r) =>
  r.radar
    ? `${r.radar.call ?? '-'}: ${r.radar.totalMm} mm, ${r.radar.rainMinutes} min${r.radar.firstRain ? `, from ${local(r.radar.firstRain, r.timezone)}` : ''}${r.radar.peakAt ? `, peak ${r.radar.peakMmH} mm/h at ${local(r.radar.peakAt, r.timezone)}` : ''}${r.radar.maxCellMmH ? ` (wettest cell ${r.radar.maxCellMmH})` : ''}`
    : 'no radar';
const fmtAirport = (r) => {
  const a = r.airport;
  const gauge = a.gaugeMm === null ? 'no gauge' : `gauge ${a.gaugeMm} mm (${a.gaugePct}% of minutes)`;
  return `${a.id} ${a.distanceKm} km: ${gauge}, ${a.rainMinutes} rain min${a.firstRain ? ` from ${local(a.firstRain, r.timezone)}` : ''}${a.codes.length ? ` (${a.codes.join(', ')})` : ''}`;
};
const fmtCell = (r) => (r.airportCellRadar ? `${r.airportCellRadar.mm} mm, ${r.airportCellRadar.rainMinutes} min${r.airportCellRadar.firstRain ? ` from ${local(r.airportCellRadar.firstRain, r.timezone)}` : ''}` : '-');
const label = (r) => `${r.sessionId} (${r.date}, ${r.trackId.replace(/^track_/, '')}, ${r.sessionName ?? r.sessionType})`;

const md = `# Radar against the wet or dry calls (INDY NXT, 2024-2026)

Generated by \`scripts/build-radar-vs-calls.mjs\` from the minute files (\`public/data/weather-minute/\`) and the radar extracts. Nothing here changes a call: the site's call (\`wetDry\`) is still the series report, then the nearest airport, then HRRR. Whether radar becomes the wet/dry source is the lead's decision.

**The radar call** (\`summary.radar.call\`): NOAA MRMS precipitation rate averaged over the 0.01° cells each circuit passes through, every two minutes. Wet at ${RADAR_WET_MM} mm or more over the window; mixed when that rain came after a dry start (under ${RADAR_WET_MM} mm in the hour before and the first ten minutes together); dry otherwise. ${RADAR_WET_MM} mm is the smallest amount a standard gauge reports as measurable (the ASOS bucket's step is 0.25 mm), it leaves the site's asphalt model about 92 % wet, and a 60-minute race at the product's lowest rate (0.1 mm/h) gathers only 0.1 mm, so a trace or ground clutter alone never makes a race wet.

**Headline:** ${counts.sessions} sessions (${counts.races} races). Radar sees rain over the track (0.1 mm/h or more in at least one minute) in ${counts.withRadarRain}; its call is wet or mixed in ${counts.radarWetOrMixed}, the site's in ${counts.currentWetOrMixed}. The calls differ in ${counts.callDisagree} sessions (${counts.callDisagreeRaces} races). Radar puts ${RADAR_WET_MM} mm or more on the track while the airport reports no rain in ${counts.radarRainAirportNone}; the airport reports rain while radar has none over the track in ${counts.airportRainRadarNone}; both see rain but its onset is ${ONSET_APART_MIN} minutes or more apart in ${counts.onsetApart}. ${counts.listed} sessions listed.

## The three biggest disagreements

${biggest.map((r, i) => `${i + 1}. **${label(r)}**, ${r.windowLocal} local. Site: ${r.call.call} (${r.call.source}). Radar over the track: ${fmtRadar(r)}. Airport: ${fmtAirport(r)}. Radar over the airport's cell: ${fmtCell(r)}. Listed for: ${r.disagree.join('; ')}.`).join('\n')}

## Every session where they disagree

Times are the track's local time. "Radar over the airport's cell" is the same radar at the airport's grid cell, so it can be set against the gauge: where the two agree there, a difference at the track is distance, not radar error.

| Session | Window | Site's call | Radar over the track | Airport | Radar over the airport's cell | Why listed |
| --- | --- | --- | --- | --- | --- | --- |
${listed.map((r) => `| ${label(r)} | ${r.windowLocal} | ${r.call.call ?? '-'} (${r.call.source ?? '-'}) | ${fmtRadar(r)} | ${fmtAirport(r)} | ${fmtCell(r)} | ${r.disagree.join('; ')} |`).join('\n')}

## Radar against the gauge at the same place

Sessions where the nearest airport's one-minute gauge and the radar over the airport's own cell both cover at least 80 % of the window: ${pairs.length}. Wet means ${RADAR_WET_MM} mm or more by radar, ${GAUGE_WET_MM} mm (one tip) or more by the gauge.

| | Gauge wet | Gauge dry |
| --- | --- | --- |
| Radar wet | ${table.bothWet} | ${table.radarOnly} |
| Radar dry | ${table.gaugeOnly} | ${table.bothDry} |

Over the ${wetPairs.length} of those sessions where either saw any rain, the radar totals ${sumRadar} mm at the airports' cells and the gauges ${sumGauge} mm.

## Limits

- MRMS rain is an estimate from radar reflectivity (with gauge and model corrections), on a grid of about 1.1 by 0.9 km. The footprint is 1 to 6 cells; a shower narrower than that, or one over the infield, can read differently from the asphalt.
- The gauge's step is 0.25 mm, so light rain can fall at the airport without a tip; the airport's present-weather reports (\`rainCode\`) count as rain here.
- The airports are ${Math.min(...rows.map((r) => r.airport.distanceKm ?? Infinity))} to ${Math.max(...rows.map((r) => r.airport.distanceKm ?? 0))} km from the tracks.
`;
writeFileSync(outMd, md);
writeFileSync(outJson, `${JSON.stringify({ schema: 'brycecast.radar-vs-calls.v1', generatedBy: 'scripts/build-radar-vs-calls.mjs', radarWetMm: RADAR_WET_MM, gaugeWetMm: GAUGE_WET_MM, counts, gaugeCheck: { sessions: pairs.length, ...table, wetSessions: wetPairs.length, radarMm: sumRadar, gaugeMm: sumGauge }, biggest: biggest.map((r) => r.sessionId), sessions: rows }, null, 1)}\n`);
console.log(JSON.stringify({ counts, gaugeCheck: { sessions: pairs.length, ...table, radarMm: sumRadar, gaugeMm: sumGauge }, biggest: biggest.map((r) => `${r.sessionId}: ${r.disagree.join('; ')}`) }, null, 2));
