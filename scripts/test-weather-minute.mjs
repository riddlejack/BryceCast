// The minute weather rules (scripts/lib/weather-minute.mjs) on small made-up sessions: the wet or dry order, the
// dry-start rule, the sky by source, the radar rain (which scan a minute takes, a missing scan never filled in, the
// wet or dry call unmoved, the radar call), the checks catching a broken file, and the replay's readout
// (src/data/weatherMinute.ts) never showing rain before a scan has it, on the made-up shower and on IMS 2026 (6756).
//
//   node scripts/test-weather-minute.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  RADAR_SRC,
  WEATHER_MINUTE_SCHEMA,
  WEATHER_MINUTE_SOURCES,
  fallbackPrecip,
  isoMinute,
  radarScanForMinute,
  skyOfMinute,
  summarizeWeatherMinutes,
  validateWeatherMinuteFile,
  wetDryFromMinutes
} from './lib/weather-minute.mjs';
import { absentScan, applyRadarToMinutes, scanTimesFor, stripRadarMinute, withRadar } from './lib/weather-radar.mjs';

const T0 = Date.parse('2025-06-01T18:00Z');
const window = { start: isoMinute(T0), end: isoMinute(T0 + 40 * 60000), basis: 'race_record' };

/** 60 minutes before, 40 in session, 10 after; `at(i)` (i = minutes from green) overrides a minute. */
const session = (at = () => ({})) => {
  const minutes = [];
  for (let i = -60; i < 50; i += 1) {
    const ms = T0 + i * 60000;
    minutes.push({
      t: isoMinute(ms),
      inSession: i >= 0 && i < 40,
      airC: 24,
      airSrc: 'airport_1min',
      trackC: 38,
      trackMinC: null,
      trackMaxC: null,
      trackSrc: 'model_venue_adj',
      rhPct: 55,
      dewC: 14.5,
      windKph: 12,
      windDirDeg: 200,
      gustKph: 20,
      windSrc: 'airport_1min',
      precipMm: 0,
      precipSrc: 'airport_1min',
      ghiWm2: 800,
      skySrc: 'airport_metar',
      skyCover: 'FEW',
      cloudPct: 19,
      skyK: 0.95,
      ...at(i)
    });
  }
  return minutes;
};
const file = (minutes, wetDry) => ({
  schema: WEATHER_MINUTE_SCHEMA,
  sessionId: 'session_indy_nxt_2025_0000',
  trackId: 'track_test',
  timezone: 'America/Chicago',
  window,
  stations: [{ id: 'KTST', name: 'Test Airport', distanceKm: 8, dzM: 3, role: 'airport_primary' }],
  wetDry,
  summary: summarizeWeatherMinutes({ minutes, wetDry }),
  sources: ['airport_1min', 'airport_metar', 'hrrr_15min', 'model_venue_adj'].map((id) => ({ id, ...WEATHER_MINUTE_SOURCES[id] })),
  minutes
});

// dry: the gauge covers the window and nothing falls
let wd = wetDryFromMinutes({ minutes: session(), window, modelMm: 2 });
assert.deepEqual([wd.call, wd.source], ['dry', 'airport_1min'], 'a measured dry beats a wet model');

// wet by amount, rain from before the start: wet, not mixed
wd = wetDryFromMinutes({ minutes: session((i) => (i >= -30 && i < 20 ? { precipMm: 0.05 } : {})), window, modelMm: 0 });
assert.deepEqual([wd.call, wd.source], ['wet', 'airport_1min']);

// rain begins after green on a dry track: mixed, in the site's words
wd = wetDryFromMinutes({ minutes: session((i) => (i >= 15 && i < 35 ? { precipMm: 0.05 } : {})), window });
assert.deepEqual([wd.call, wd.words], ['mixed', 'dry at the start, then rain']);

// light rain the gauge barely sees: one tip, but reported for 12 minutes, is wet by the reports
wd = wetDryFromMinutes({ minutes: session((i) => (i === 25 ? { precipMm: 0.25 } : i >= 12 && i < 24 ? { rainCode: '-RA' } : {})), window });
assert.deepEqual([wd.call, wd.source], ['mixed', 'airport_metar']);

// drizzle alone and a storm in the vicinity are not rain
wd = wetDryFromMinutes({ minutes: session((i) => (i >= 0 ? { rainCode: i % 2 ? '-DZ' : 'VCTS' } : {})), window });
assert.equal(wd.call, 'dry');

// no measured cover: the model decides
const blind = session((i) => ({ precipMm: null, precipSrc: null, windSrc: 'hrrr_15min' }));
wd = wetDryFromMinutes({ minutes: blind, window, modelMm: 0.8 });
assert.deepEqual([wd.call, wd.source], ['wet', 'hrrr_15min']);

// the series' own report outranks everything
wd = wetDryFromMinutes({ minutes: session(), window, seriesReport: { conditionRaw: 'Damp' } });
assert.deepEqual([wd.call, wd.source], ['mixed', 'series_report']);

// the sky by source: the airport's word; HRRR's index; HRRR's hourly cloud
assert.equal(skyOfMinute({ skySrc: 'airport_metar', skyCover: 'FEW', cloudPct: 19, skyK: 0.4 }), 'clear', "the airport's word wins over the index beside it");
assert.equal(skyOfMinute({ skySrc: 'airport_metar', skyCover: 'BKN', cloudPct: 75 }), 'partly');
assert.equal(skyOfMinute({ skySrc: 'airport_metar', skyCover: 'OVC', cloudPct: 100 }), 'overcast');
assert.equal(skyOfMinute({ skySrc: 'hrrr_15min', skyK: 0.62 }), 'partly');
assert.equal(skyOfMinute({ skySrc: 'hrrr_hourly', cloudPct: 85 }), 'overcast');

// a good file passes; the checks catch a broken one
const minutes = session();
const good = file(minutes, wetDryFromMinutes({ minutes, window }));
assert.deepEqual(validateWeatherMinuteFile(good), []);
const breakIt = (edit) => {
  const copy = structuredClone(good);
  edit(copy);
  return validateWeatherMinuteFile(copy);
};
assert.ok(breakIt((f) => (f.minutes[70].skyCover = 'OVC')).some((x) => /skySrc/.test(x)), 'a cover word that does not match its cloud');
assert.ok(breakIt((f) => (f.minutes[70].airSrc = 'trackside_guess')).some((x) => /airSrc/.test(x)), 'an unknown source');
assert.ok(breakIt((f) => f.minutes.splice(70, 1)).some((x) => /one minute apart/.test(x)), 'a missing minute');
assert.ok(breakIt((f) => (f.minutes[70].airC = 30)).some((x) => /summary differs/.test(x)), 'a summary not from the minutes');
assert.ok(breakIt((f) => (f.wetDry = { ...f.wetDry, call: 'wet' })).some((x) => /wetDry/.test(x)), 'a call the minutes do not give');
assert.ok(breakIt((f) => (f.minutes[70].precipSrc = null)).some((x) => /precipSrc/.test(x)), 'a value with no source');

// ---- radar rain over the track (source radar_mrms)
const at = (i) => T0 + i * 60000;
const scan = (i, meanMmH, maxMmH = meanMmH) => ({ t: isoMinute(at(i)), meanMmH, maxMmH, cells: 3, status: 'ok' });
const byMs = (list) => new Map(list.map((x) => [Date.parse(x.t), x]));

// which scan a minute takes: an even minute its own, an odd minute the one after; else the other within 90 s
let scans = byMs([scan(0, 1), scan(2, 2), scan(4, 3)]);
assert.equal(radarScanForMinute(scans, at(0)).meanMmH, 1);
assert.equal(radarScanForMinute(scans, at(1)).meanMmH, 2, 'an odd minute takes the scan after it');
scans = byMs([scan(0, 1), absentScan(isoMinute(at(2))), scan(4, 3)]);
assert.equal(radarScanForMinute(scans, at(1)).meanMmH, 1, 'else the scan before it');
assert.equal(radarScanForMinute(scans, at(2)).meanMmH, 3, 'an even minute whose scan is absent takes the next');
scans = byMs([scan(0, 1), absentScan(isoMinute(at(2))), absentScan(isoMinute(at(4))), scan(6, 3)]);
assert.equal(radarScanForMinute(scans, at(2)), null, 'two absent scans in a row: nothing is filled in');
assert.equal(radarScanForMinute(scans, at(3)), null);
assert.equal(radarScanForMinute(scans, at(4)).meanMmH, 3);
assert.equal(radarScanForMinute(byMs([{ ...scan(0, 0), meanMmH: null, maxMmH: null, cells: 0, status: 'no_coverage' }]), at(0)), null, 'a scan the radars could not see has no value');

// a session the airport calls dry, with a ten-minute shower over the track after green and two scans missing
const dryMinutes = session();
const dryFile = file(dryMinutes, wetDryFromMinutes({ minutes: dryMinutes, window }));
const radarScans = scanTimesFor(at(-60), at(49)).map((ms) => {
  const i = (ms - T0) / 60000;
  if (i === 30 || i === 32) return absentScan(isoMinute(ms));
  return i >= 10 && i < 20 ? scan(i, 6, 9.4) : scan(i, 0, 0);
});
const footprint = { trackId: 'track_test', cells: [{ row: 1, col: 1 }, { row: 1, col: 2 }, { row: 2, col: 2 }], lengthM: 3000 };
const wet = withRadar({ file: dryFile, footprint, scans: radarScans, summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
assert.deepEqual(validateWeatherMinuteFile(wet), []);
assert.deepEqual(wet.wetDry, dryFile.wetDry, 'the radar does not move the wet or dry call');
assert.equal(wet.wetDry.call, 'dry');
const m12 = wet.minutes[72]; // 12 minutes after green
assert.deepEqual([m12.precipSrc, m12.precipMm, m12.radarMmH, m12.radarMaxMmH, m12.precipFallbackMm, m12.precipFallbackSrc], [RADAR_SRC, 0.1, 6, 9.4, 0, 'airport_1min']);
assert.deepEqual(fallbackPrecip(m12), { mm: 0, src: 'airport_1min' }, 'the airport value stays beside the radar');
for (const i of [30, 31]) {
  const m = wet.minutes[60 + i];
  assert.equal(m.precipSrc, 'airport_1min', `minute ${i}: no scan within 90 s, so the airport's value, not one made up`);
  assert.ok(!('radarMmH' in m));
}
assert.equal(wet.minutes[60 + 9].radarMmH, 6, 'minute 9 (odd) takes the scan at 10');
assert.equal(wet.summary.radar.firstRain, isoMinute(at(9)));
assert.equal(wet.summary.radar.rainMinutes, 10);
assert.equal(wet.summary.radar.totalMm, 1);
assert.equal(wet.summary.radar.maxCellMmH, 9.4);
assert.equal(wet.summary.radar.call, 'mixed', 'dry in the hour before and the first ten minutes, then 1 mm: mixed by radar');
assert.equal(wet.summary.precip.totalMm, 1, "the session's rain is the radar's");
assert.ok(wet.sources.some((x) => x.id === RADAR_SRC) && wet.radar.scans.length === radarScans.length);
assert.deepEqual(applyRadarToMinutes(wet.minutes, radarScans), wet.minutes, 'applying the radar again changes nothing');
assert.deepEqual(wet.minutes.map(stripRadarMinute), dryFile.minutes, 'stripping it gives back the airport minutes');

// a trace all race (0.1 mm/h for 40 minutes = 0.07 mm) stays dry by radar; rain from before green is wet, not mixed
const trace = withRadar({ file: dryFile, footprint, scans: radarScans.map((x) => (x.status === 'ok' ? { ...x, meanMmH: 0.1, maxMmH: 0.1 } : x)), summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
assert.equal(trace.summary.radar.call, 'dry');
const early = withRadar({ file: dryFile, footprint, scans: radarScans.map((x) => (x.status === 'ok' && Date.parse(x.t) < at(20) ? { ...x, meanMmH: 3, maxMmH: 4 } : x)), summarize: summarizeWeatherMinutes, wetDryOf: wetDryFromMinutes, sourcesTable: WEATHER_MINUTE_SOURCES });
assert.equal(early.summary.radar.call, 'wet');
assert.equal(early.wetDry.call, 'dry', 'still the airport\'s call');

// the checks catch broken radar
const breakRadar = (edit) => {
  const copy = structuredClone(wet);
  edit(copy);
  return validateWeatherMinuteFile(copy);
};
assert.ok(breakRadar((f) => (f.minutes[72].radarMmH = 5)).some((x) => /radar/.test(x)), 'a radar rate that is not its precipMm');
assert.ok(breakRadar((f) => delete f.minutes[72].precipFallbackSrc).some((x) => /fallback/.test(x)), 'radar rain with no fallback');
assert.ok(breakRadar((f) => (f.radar.scans.find((x) => x.t === isoMinute(at(12))).meanMmH = 4)).some((x) => /does not match its scan/.test(x)), 'a scan the minutes do not follow');
assert.ok(breakRadar((f) => (f.radar.scans[3].t = isoMinute(at(-53)))).some((x) => /even minute/.test(x)), 'a scan at an odd minute');
assert.ok(breakRadar((f) => (f.minutes[90] = { ...f.minutes[90], precipSrc: RADAR_SRC, radarMmH: 0, radarMaxMmH: 0, precipMm: 0, precipFallbackMm: 0, precipFallbackSrc: 'airport_1min' })).some((x) => /does not match its scan/.test(x)), 'radar rain where no scan was');
assert.ok(breakRadar((f) => delete f.radar).some((x) => /without a radar block/.test(x)), 'radar rain with no scans behind it');
assert.ok(breakIt((f) => (f.minutes[70].radarMmH = 1)).some((x) => /radar fields without radar rain/.test(x)), 'radar fields on an airport minute');

// ---- the replay's readout: the latest scan at or before each minute's end, held, never one from later
const { minuteAt, rainRates } = await import('../src/data/weatherMinute.ts');
const rates = rainRates(wet);
assert.equal(rates[60 + 8], 0, 'minute 8 ends at 9: the scan at 10 is not read early');
assert.equal(rates[60 + 9], 6, 'minute 9 ends with the scan at 10, its rain');
assert.equal(rates[60 + 32], 0, 'minute 32: scans 30 and 32 missing, so scan 28 holds; the one at 34 is not read early');
const dryUntil = (f, fromMs, toMs, what) => {
  for (let ms = fromMs; ms < toMs; ms += 1000) {
    const a = minuteAt(f, ms);
    assert.ok(a.rainMmH === 0 && a.rainIntensity === 0 && a.wetness === 0 && a.waterMm === 0, `${what}: dry at ${new Date(ms).toISOString()}`);
  }
};
dryUntil(wet, at(0), at(9), 'the made-up shower');
assert.equal(minuteAt(wet, at(9)).rainMmH, 6, 'the rain shows from the first second of the minute its scan closes');
// IMS 2026 (6756): radar has no rain over the track before the 20:22Z scan, the minute 4:21 PM EDT, when the first
// yellow came out (20:21:29Z). The readout is exactly dry through 4:20 PM and rains from 4:21 PM.
const ims = JSON.parse(readFileSync(new URL('../public/data/weather-minute/session_indy_nxt_2026_6756.json', import.meta.url), 'utf8'));
dryUntil(ims, Date.parse('2026-05-08T20:08:00Z'), Date.parse('2026-05-08T20:21:00Z'), '6756');
const imsRain = minuteAt(ims, Date.parse('2026-05-08T20:21:00Z'));
assert.deepEqual([imsRain.rainMmH, imsRain.precipSrc], [1.43, RADAR_SRC], '6756: the rain starts at 4:21 PM, the 20:22Z scan');
assert.ok(imsRain.rainIntensity > 0, '6756: rain falls in the picture from 4:21 PM');

console.log('weather minute rules: ok');
