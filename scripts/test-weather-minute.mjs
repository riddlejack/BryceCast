// The minute weather rules (scripts/lib/weather-minute.mjs) on small made-up sessions: the wet or dry order, the
// dry-start rule, the sky by source, and the checks catching a broken file.
//
//   node scripts/test-weather-minute.mjs
import assert from 'node:assert/strict';
import {
  WEATHER_MINUTE_SCHEMA,
  WEATHER_MINUTE_SOURCES,
  isoMinute,
  skyOfMinute,
  summarizeWeatherMinutes,
  validateWeatherMinuteFile,
  wetDryFromMinutes
} from './lib/weather-minute.mjs';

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

console.log('weather minute rules: ok');
