#!/usr/bin/env node
/**
 * Session weather, minute by minute: the rules (08's, ported), the archive, the
 * planner, the recorder on a fake clock, the post-race ladder and the API's
 * re-aging. No network: every source is synthetic.
 *
 * The comparison against 08's real 2025 and 2026 minute values needs 08's
 * caches and runs separately: npm run weather:minute:replay.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildIndyNxtCalendar } from './lib/indy-nxt-calendar.mjs';
import { openWeatherArchive, weatherMinutePaths } from './lib/weather-archive.mjs';
import * as contract from './lib/weather-minute-contract.mjs';
import * as core from './lib/weather-minute-core.mjs';
import { validateWeatherMinuteFile } from './lib/weather-minute.mjs';
import { attemptDueAt, dueFinalizations, finalizeSession, REFETCH_LADDER_DAYS } from './lib/weather-minute-final.mjs';
import { ageNowPayload } from './lib/weather-now.mjs';
import { createWeatherRecorder, isPlaceholderSlot, planSessions, sessionTypeOf } from './lib/weather-recorder.mjs';

const root = new URL('..', import.meta.url).pathname;
const results = [];
const test = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
};
const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const M = (iso) => core.minuteOfIso(iso);

// ---------------------------------------------------------------------------
// Held values (08's mark_stale)
// ---------------------------------------------------------------------------

const wRecord = (minute, overrides = {}) => ({ minute, airF: 70, rh: 50, baroInHg: 29.9, wsRaw: 5, wdRaw: 128, sensors: { I1: 30 + (minute % 7) * 0.1, I2: 31 + (minute % 5) * 0.1 }, hiF: 70, dpF: 50, ...overrides });

await test('held values: 30 identical station minutes are held, 29 are not', () => {
  const t0 = M('2027-03-07T15:00Z');
  const held30 = core.markHeldTrackside(Array.from({ length: 30 }, (_, i) => wRecord(t0 + i)));
  assert.ok(held30.every((r) => r.stationStale), 'a 30-minute run is held');
  const held29 = core.markHeldTrackside([...Array.from({ length: 29 }, (_, i) => wRecord(t0 + i)), wRecord(t0 + 29, { airF: 71 })]);
  assert.ok(held29.every((r) => !r.stationStale), 'a 29-minute run is not');
  const minutes = core.tracksideMinutes(held30);
  assert.equal(minutes.get(t0).airC, null, 'held station values are masked');
  assert.notEqual(minutes.get(t0).trackMedC, null, 'the sensors are judged on their own');
});

await test('held values: a frozen sensor drops out, its neighbours stay', () => {
  const t0 = M('2027-03-07T15:00Z');
  const recs = Array.from({ length: 40 }, (_, i) => wRecord(t0 + i, { airF: 70 + (i % 3), sensors: { I1: 25.5, I2: 30 + (i % 4) * 0.25, I3: 85 } }));
  const minutes = core.tracksideMinutes(core.markHeldTrackside(recs));
  const row = minutes.get(t0 + 10);
  assert.deepEqual(Object.keys(row.liveSensors), ['I2'], 'I1 frozen for 40 minutes, I3 outside 0-80 C');
  assert.equal(row.trackMedC, recs[10].sensors.I2);
  assert.equal(row.nSensors, 3);
});

await test('$W: decode the 08 layout, encode round trip, reject a malformed line', () => {
  const line = core.encodeTracksideWRecord({ seq: 7, todSeconds: 12 * 3600 + 5 * 60 + 30, airF: 84, rh: 61, baroInHg: 29.87, wsRaw: 9, wdRaw: 64, sensors: { I1: 41.27, I6T: 39.5 }, hiF: 90, dpF: 69 });
  assert.ok(line.includes('¦'), 'separator is the 0xA6 broken bar');
  const d = core.decodeTracksideWRecord(line);
  assert.equal(d.airF, 84);
  assert.equal(d.rh, 61);
  close(d.baroInHg, 29.87);
  assert.deepEqual(d.sensors, { I1: 41.27, I6T: 39.5 });
  assert.equal(d.hiF, 90);
  assert.equal(d.dpF, 69);
  close(d.todSeconds, 43530);
  assert.equal(core.decodeTracksideWRecord('$W¦R¦zz'), null);
  assert.equal(core.decodeTracksideWRecord('$L¦R'), null);
});

await test('the public Race Control payload carries no trackside weather; a $W string would be found', () => {
  const heartbeat = { preamble: 'R.L', eventName: 'x', trackName: 'y', SessionStatus: 'GREEN', EventID: '5538', EventSessionID: '6755', flagCounts: { green: [] } };
  const none = core.detectTracksideWeather({ timing_results: { heartbeat, Item: [{ rank: 1, lastLapTime: '1:00' }] } });
  assert.equal(none.present, false);
  const line = core.encodeTracksideWRecord({ todSeconds: 100, airF: 70, rh: 40, baroInHg: 29.9, wsRaw: 1, wdRaw: 1, sensors: { I1: 30 } });
  const found = core.detectTracksideWeather({ timing_results: { heartbeat: { ...heartbeat, weather: line } } });
  assert.equal(found.decodable, true);
  assert.deepEqual(found.weatherKeys, ['$.timing_results.heartbeat.weather']);
});

// ---------------------------------------------------------------------------
// Airports (08's parse_metar, metar_to_minutes, layering)
// ---------------------------------------------------------------------------

const METAR_HEADER = 'station,valid,lon,lat,elevation,tmpf,dwpf,relh,drct,sknt,p01i,alti,mslp,vsby,gust,skyc1,skyc2,skyc3,skyc4,skyl1,skyl2,skyl3,skyl4,wxcodes,ice_accretion_1hr,ice_accretion_3hr,ice_accretion_6hr,peak_wind_gust,peak_wind_drct,peak_wind_time,feel,metar,snowdepth';
const metarLine = (station, valid, { tmpf = 'M', dwpf = 'M', drct = 'M', sknt = 'M', gust = 'M', alti = '30.00', wx = 'M', metar = '', sky = ['CLR'] } = {}) =>
  [station, valid, '-82.6', '27.7', '2', tmpf, dwpf, 'M', drct, sknt, 'M', alti, 'M', '10', gust, ...[0, 1, 2, 3].map((i) => sky[i] ?? 'M'), 'M', 'M', 'M', 'M', wx, 'M', 'M', 'M', 'M', 'M', 'M', 'M', metar, 'M'].join(',');

await test('METAR: the T-group wins, missing values stay missing, same-minute duplicates keep the most complete', () => {
  const csv = [
    METAR_HEADER,
    metarLine('SPG', '2027-03-07 14:53', { tmpf: '75', dwpf: '60', drct: '90', sknt: '10', metar: 'KSPG 071453Z 09010KT 10SM CLR 24/16 A3000 RMK AO2 T02390156' }),
    metarLine('SPG', '2027-03-07 14:53', { tmpf: '75' }),
    metarLine('SPG', '2027-03-07 15:00', { tmpf: '76', dwpf: '60', drct: '100', sknt: '8', alti: '29.98' })
  ].join('\n');
  const reports = core.parseIemMetarCsv(csv, { elevationM: 2 });
  assert.equal(reports.length, 2);
  close(reports[0].airC, 23.9);
  close(reports[0].dewC, 15.6);
  close(reports[0].windKph, 18.52);
  close(reports[1].airC, (76 - 32) / 1.8);
  assert.ok(reports[1].stationPressureHpa > 1014 && reports[1].stationPressureHpa < 1016);
});

await test('METAR to minutes: interpolate only across gaps of 20 minutes or less; a tie goes to the later report', () => {
  const r = (minute, airC, windKph) => ({ minute, airC, dewC: airC - 5, windKph, windDirDeg: 90, gustKph: null, stationPressureHpa: 1010, wx: '' });
  const t0 = M('2027-03-07T15:00Z');
  const reports = [r(t0, 20, 10), r(t0 + 10, 22, 20), r(t0 + 40, 30, 30)];
  const grid = Array.from({ length: 45 }, (_, i) => t0 + i);
  const out = core.metarToMinutes(reports, grid);
  close(out.airTempC[5], 21);
  assert.equal(out.airTempC[25], null, 'a 30-minute gap is not bridged');
  assert.equal(out.airTempC[40], 30, 'a report minute is exact');
  assert.equal(out.windKph[5], 20, 'equidistant: the later report');
  assert.equal(out.windKph[4], 10);
  assert.equal(out.windKph[16], null, 'more than 5 minutes from any report');
  assert.equal(out.airTempC[44], null, 'nothing after the last report');
});

await test('airports layer per column: nearest 1-min, nearest METAR, second 1-min, second METAR; rain never from METAR', () => {
  const t0 = M('2027-03-07T15:00Z');
  const venue = { trackId: 't', timezone: 'America/New_York', elevationM: 5, trackTempModelVenueOffsetC: null, stations: [{ id: 'AAA', elevationM: 5, distanceKm: 3 }, { id: 'BBB', elevationM: 5, distanceKm: 30 }] };
  const frame = { startMinute: t0, endMinute: t0 + 4, startLocal: '2027-03-07T10:00', endLocal: '2027-03-07T10:04' };
  const oneMinA = new Map([[t0, { airTempC: 10, dewPointC: 1, windKph: 5, windDirDeg: 10, gustKph: null, precipMm: 0, precipType: null, vis1Coeff: null, stationPressureHpa: 1000 }]]);
  const oneMinB = new Map([[t0 + 2, { airTempC: 30, dewPointC: 3, windKph: 7, windDirDeg: 30, gustKph: null, precipMm: 0.2, precipType: null, vis1Coeff: null, stationPressureHpa: 1000 }]]);
  const rep = (minute, airC) => ({ minute, airC, dewC: 0, windKph: 9, windDirDeg: 90, gustKph: null, stationPressureHpa: 1000, wx: '' });
  const F = core.buildVenueFrame({
    venue,
    frame,
    airports: [
      { station: 'AAA', oneMin: oneMinA, metarReports: [rep(t0 + 1, 11)] },
      { station: 'BBB', oneMin: oneMinB, metarReports: [rep(t0 + 3, 33)] }
    ]
  });
  assert.deepEqual(F.asos_airTempC, [10, 11, 30, 33]);
  assert.deepEqual(F.asos_airTempCSrc, ['AAA_1min', 'AAA_metar', 'BBB_1min', 'BBB_metar']);
  assert.deepEqual(F.asos_precipMm, [0, null, 0.2, null], 'rain comes from one-minute data only');
});

await test('best value: trackside over airport over HRRR for air; humidity from the station that gave the air', () => {
  const t0 = M('2027-03-07T15:00Z');
  const venue = { trackId: 't', timezone: 'UTC', elevationM: 5, trackTempModelVenueOffsetC: 0.5, stations: [{ id: 'AAA', elevationM: 5, distanceKm: 3 }] };
  const frame = { startMinute: t0 - 60, endMinute: t0 + 240, startLocal: '', endLocal: '' };
  const om = { q: { times: [t0 - 60, t0 + 240], fields: { temperature_2m: [15, 15], dew_point_2m: [5, 5], relative_humidity_2m: [50, 50], wind_speed_10m: [10, 10], wind_direction_10m: [180, 180], wind_gusts_10m: [20, 20], shortwave_radiation: [0, 0], precipitation: [0, 0] } }, hh: { times: [t0 - 60, t0 + 240], fields: { cloud_cover: [50, 50] } } };
  const trackside = new Map([[t0, { minute: t0, stationStale: false, airC: 21, rhPct: 44, dewC: 8, trackMedC: 35, trackMinC: 34, trackMaxC: 36, nLive: 2 }]]);
  const airports = [{ station: 'AAA', oneMin: null, metarReports: [{ minute: t0 - 5, airC: 18, dewC: 6, windKph: 12, windDirDeg: 270, gustKph: null, stationPressureHpa: 1010, wx: '' }, { minute: t0 + 5, airC: 18, dewC: 6, windKph: 12, windDirDeg: 270, gustKph: null, stationPressureHpa: 1010, wx: '' }] }];
  const F = core.buildVenueFrame({ venue, frame, airports, hrrr: om, trackside });
  const session = { sessionId: 's', windowStartMinute: t0, windowEndMinute: t0 + 60, startMinute: t0, timePrecision: 'local_datetime' };
  const { rows } = core.sessionMinuteRows(F, session);
  const at = (m) => rows.find((row) => row._.minute === m);
  assert.equal(at(t0).airSrc, 'racetools_trackside');
  assert.equal(at(t0).rhPct, 44);
  assert.equal(at(t0).trackSrc, 'racetools_trackside_sensors_median');
  assert.equal(at(t0).trackMinC, 34);
  assert.equal(at(t0 + 1).airSrc, 'asos_AAA_metar');
  close(at(t0 + 1).rhPct, core.round(core.rhFromDew(18, 6)), 0.011);
  assert.equal(at(t0 + 1).trackSrc, 'surface_energy_balance_model_asos_hrrr_venue_adjusted');
  assert.equal(at(t0 + 30).airSrc, 'hrrr_open_meteo');
  assert.equal(at(t0 + 1).windSrc, 'asos_AAA_metar');
  assert.equal(at(t0 + 30).windSrc, 'hrrr_open_meteo');
  assert.equal(rows.length, 240, 'an hour before to three hours after the start');
  assert.equal(rows.filter((row) => row.inSession).length, 60);
});

await test('short gaps: pandas interpolate(limit=10, limit_area=inside)', () => {
  const values = [1, ...Array(12).fill(null), 14];
  const out = core.fillShortGaps(values, 10);
  assert.deepEqual(out.slice(0, 11), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(out[11], null);
  assert.equal(out[12], null);
  assert.deepEqual(core.fillShortGaps([null, 1, null], 10), [null, 1, null], 'never extrapolates');
});

await test('HRRR to minutes: linear inside, radiation centred on its interval, rain spread over its 15 minutes', () => {
  const t0 = M('2027-03-07T15:00Z');
  const om = { q: { times: [t0, t0 + 15], fields: { temperature_2m: [10, 13], shortwave_radiation: [100, 400], precipitation: [0.3, 0.6], wind_speed_10m: [10, 10], wind_direction_10m: [90, 90] } }, hh: { times: [], fields: {} } };
  const grid = Array.from({ length: 16 }, (_, i) => t0 + i);
  const out = core.hrrrToMinutes(om, grid);
  close(out.omAirTempC[5], 11);
  close(out.swRadWm2[0], 100 + (300 * 7.5) / 15);
  assert.equal(out.swRadWm2[8], null, 'past the last centred point');
  close(out.omPrecipMm[1], 0.6 / 15);
  close(out.omPrecipMm[0], 0.3 / 15);
  close(out.omWindDirDeg[3], 90, 1e-9);
});

await test("surface model: the JS port reproduces 08's run_surface_model", () => {
  const fixture = JSON.parse(readFileSync(join(root, 'data/weather/fixtures/surface-model-08.json'), 'utf8'));
  const n = fixture.minutes;
  const day = (t) => (t % 1440) / 1440;
  const forcing = { airC: [], dewC: [], windKph: [], swWm2: [], cloudFrac: [] };
  for (let t = 0; t < n; t += 1) {
    const d = day(t);
    forcing.airC.push(20 + 8 * Math.sin(2 * Math.PI * (d - 0.375)));
    forcing.dewC.push(12 + 2 * Math.sin(2 * Math.PI * (d - 0.25)));
    forcing.windKph.push(8 + 6 * Math.abs(Math.sin(2 * Math.PI * d * 1.7)));
    forcing.swWm2.push(d > 0.25 && d < 0.75 ? 900 * Math.sin((Math.PI * (d - 0.25)) / 0.5) : 0);
    forcing.cloudFrac.push(0.3 + 0.2 * Math.sin(2 * Math.PI * d * 3));
  }
  const out = core.runSurfaceModel(forcing);
  let maxDiff = 0;
  fixture.samples.forEach((sample, k) => {
    const i = k * fixture.sampleEvery;
    sample.forEach((value, depth) => (maxDiff = Math.max(maxDiff, Math.abs(out[depth][i] - value))));
  });
  assert.ok(maxDiff < 1e-4, `max difference ${maxDiff} C`);
});

await test('rows window: date-only sessions use local 07:00-19:00', () => {
  const range = core.sessionRowRange({ timePrecision: 'date_only', dateLocal: '2027-03-07' }, 'America/New_York');
  assert.equal(core.isoMinute(range.rowsStart), '2027-03-07T12:00Z');
  assert.equal(core.isoMinute(range.rowsEnd), '2027-03-08T00:00Z');
  assert.equal(core.utcMinuteOfLocal('2027-03-14T02:30', 'America/New_York'), null, 'a nonexistent DST minute is dropped, as in 08');
});

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'brycecast-weather-test-'));

await test('archive: payloads dedupe by content, rows keep their history', () => {
  const archive = openWeatherArchive(join(tmp, 'a.sqlite'));
  const at = '2027-03-07T15:00:00.000Z';
  const first = archive.recordFetch({ endpointId: 'iem_metar:SPG', venueKey: 'v', requestedAt: at, fetchedAt: at, ok: true, text: 'station,valid\nSPG,x\n' });
  const second = archive.recordFetch({ endpointId: 'iem_metar:SPG', venueKey: 'v', requestedAt: at, fetchedAt: '2027-03-07T15:03:00.000Z', ok: true, text: 'station,valid\nSPG,x\n' });
  assert.equal(first.payloadVersionId, second.payloadVersionId);
  assert.equal(second.duplicate, true);
  assert.equal(archive.payloadsFor({ endpointId: 'iem_metar:SPG', venueKey: 'v' }).length, 1);
  const row = { t: '2027-03-07T15:00Z', airC: 20, _: { minute: 100 } };
  assert.deepEqual(archive.writeMinutes('s', [row], at), { inserted: 1, updated: 0 });
  assert.deepEqual(archive.writeMinutes('s', [row], at), { inserted: 0, updated: 0 });
  assert.deepEqual(archive.writeMinutes('s', [{ ...row, airC: 21 }], at), { inserted: 0, updated: 1 });
  assert.equal(archive.minutesFor('s')[0]._revision, 2);
  assert.equal(archive.historyCount('s'), 1);
  archive.close();
});

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const venues = JSON.parse(readFileSync(join(root, 'data/weather/indy-nxt-weather-venues.json'), 'utf8')).venues;
const announced = JSON.parse(readFileSync(join(root, 'data/schedules/indy-nxt-announced.json'), 'utf8'));
const calendar = JSON.parse(readFileSync(join(root, 'public/data/indy-nxt-calendar.json'), 'utf8'));

await test('every 2027 venue has coordinates and two nearest airports; the calendar carries the season', () => {
  const ids2027 = calendar.events.filter((event) => event.seasonYear === 2027).map((event) => event.track.id);
  assert.equal(ids2027.length, 15);
  for (const trackId of new Set(ids2027)) {
    const venue = venues.find((v) => v.trackId === trackId);
    assert.ok(venue, `venue ${trackId}`);
    assert.ok(Number.isFinite(venue.latitude) && Number.isFinite(venue.longitude));
    assert.equal(venue.stations.length, 2, `${trackId} has two stations`);
  }
});

await test('calendar: announced events join, the dataset wins', () => {
  const data = { updatedAt: 'x', tracks: [{ id: 'track_streets_of_st_petersburg', name: 'Streets of St. Petersburg' }], events: [{ id: 'event_indy_nxt_2027_5577', seriesId: 'series_indy_nxt', name: 'Dataset name', seasonYear: 2027, eventStartDate: '2027-03-06', trackId: 'track_streets_of_st_petersburg' }] };
  const built = buildIndyNxtCalendar(data, { announced });
  assert.equal(built.events.length, 15);
  assert.equal(built.events.find((event) => event.id === 'event_indy_nxt_2027_5577').eventName, 'Dataset name');
  assert.equal(built.events.filter((event) => event.status === 'announced').length, 14);
});

await test("planning: INDYCAR's midnight-Eastern placeholder is a date; a real slot is a time; the runner's end wins", () => {
  assert.equal(isPlaceholderSlot('2027-03-07T05:00:00.000Z', '2027-03-07T05:00:00.000Z'), true);
  assert.equal(isPlaceholderSlot('2027-04-03T04:00:00.000Z', '2027-04-03T04:00:00.000Z'), true);
  assert.equal(isPlaceholderSlot('2027-03-07T15:05:00.000Z', '2027-03-07T16:00:00.000Z'), false);
  const nowMs = Date.parse('2027-03-01T12:00:00Z');
  const fromAnnounced = planSessions({ calendar, announced, venues, nowMs }).plans.find((plan) => plan.sessionId === 'session_indy_nxt_2027_6983');
  assert.equal(fromAnnounced.timePrecision, 'date_only');
  assert.equal(fromAnnounced.trackId, 'track_streets_of_st_petersburg');
  assert.equal(core.isoMinute(fromAnnounced.rowsStart), '2027-03-07T12:00Z');
  const runnerStatus = { phase: 'IDLE', upcomingSessions: [{ eventId: '5577', eventSessionId: '6983', eventName: 'Streets of St. Petersburg', sessionName: 'Race', startsAt: '2027-03-07T15:05:00.000Z', endsAt: '2027-03-07T16:00:00.000Z' }] };
  const exact = planSessions({ runnerStatus, calendar, announced, venues, nowMs }).plans.find((plan) => plan.sessionId === 'session_indy_nxt_2027_6983');
  assert.equal(exact.timePrecision, 'local_datetime');
  assert.equal(core.isoMinute(exact.rowsStart), '2027-03-07T14:05Z');
  assert.equal(core.isoMinute(exact.rowsEnd), '2027-03-07T18:05Z');
  const ran = planSessions({
    runnerStatus,
    runnerEvents: [{ at: '2027-03-07T16:20:00.000Z', type: 'session_boundary', action: 'cooldown_started', session: { eventId: '5577', eventSessionId: '6983' } }],
    calendar,
    announced,
    venues,
    nowMs
  }).plans.find((plan) => plan.sessionId === 'session_indy_nxt_2027_6983');
  assert.equal(core.isoMinute(ran.windowEndMinute), '2027-03-07T16:20Z');
  assert.equal(ran.windowEndSource, 'live_runner_cooldown_started');
  const kept = planSessions({ runnerStatus: { phase: 'IDLE', upcomingSessions: [] }, calendar, announced, venues, knownPlans: [exact], nowMs }).plans.find((plan) => plan.sessionId === 'session_indy_nxt_2027_6983');
  assert.equal(kept.timePrecision, 'local_datetime', 'a planned session keeps its times after the runner drops it');
  const unknown = planSessions({ runnerStatus: { upcomingSessions: [{ eventId: '9999', eventSessionId: '9998', eventName: 'Streets of Nowhere', startsAt: '2027-05-01T15:00:00Z', endsAt: '2027-05-01T16:00:00Z' }] }, venues, nowMs });
  assert.equal(unknown.problems[0].type, 'unmapped_venue');
});

// ---------------------------------------------------------------------------
// The site's format: the same ids, rounding and sky as the 2024-2026 files
// ---------------------------------------------------------------------------

await test("METAR: a minute's sky and present weather merge across its reports, as the site's builder reads them", () => {
  const csv = [
    METAR_HEADER,
    metarLine('SPG', '2027-03-07 15:00', { tmpf: '76', sky: ['FEW'] }),
    metarLine('SPG', '2027-03-07 15:00', { tmpf: '76', dwpf: '60', wx: '-RA', sky: ['FEW', 'BKN'] }),
    metarLine('SPG', '2027-03-07 15:05', { tmpf: '76', sky: ['SKC'] })
  ].join('\n');
  const reports = core.parseIemMetarCsv(csv, { elevationM: 2 });
  assert.equal(reports[0].wxRaw, '-RA');
  assert.deepEqual(reports[0].skyLayers, ['FEW', 'BKN']);
  assert.equal(contract.metarSkyWord(reports[0].skyLayers), 'BKN', 'the most covered layer');
  assert.equal(contract.metarSkyWord(reports[1].skyLayers), 'CLR', 'SKC is written CLR');
  assert.equal(contract.metarSkyWord([]), null);
  const near = [{ minute: 100 }, { minute: 110 }];
  assert.equal(contract.nearestReport(near, 105).minute, 100, 'a tie goes to the earlier report');
  assert.equal(contract.nearestReport(near, 108).minute, 110);
  assert.equal(contract.nearestReport(near, 116), null, 'more than five minutes away');
});

await test('format: source ids, session types and the race record window', () => {
  const ids = {
    racetools_trackside: 'trackside',
    racetools_trackside_sensors_median: 'trackside',
    asos_SPG_1min: 'airport_1min',
    asos_PIE_metar: 'airport_metar',
    hrrr_open_meteo: 'hrrr_15min',
    surface_energy_balance_model_asos_hrrr_venue_adjusted: 'model_venue_adj',
    surface_energy_balance_model_asos_hrrr_no_venue_data: 'model_physics'
  };
  for (const [label, id] of Object.entries(ids)) assert.equal(contract.contractSourceId(label), id, label);
  assert.throws(() => contract.contractSourceId('somewhere_else'));
  assert.deepEqual(['R', 'Q', 'P1', null].map((code) => sessionTypeOf(code, null)), ['race', 'qualifying', 'practice', null]);
  assert.equal(sessionTypeOf('R', 'Qualifying Group 1'), 'qualifying', 'the name wins over a code');
  const dataset = {
    sessions: [{ id: 'session_indy_nxt_2027_1', sessionType: 'race', eventId: 'e1', actualStart: '2027-03-07T10:05:00', timezone: 'America/New_York' }],
    events: [{ id: 'e1', trackId: 't1' }],
    tracks: [{ id: 't1', timezone: 'America/New_York' }],
    results: [{ sessionId: 'session_indy_nxt_2027_1', finishPosition: 1, totalTime: '35:12.345' }]
  };
  const rr = contract.raceRecordFromDataset(dataset, 'session_indy_nxt_2027_1');
  assert.deepEqual([core.isoMinute(rr.startMinute), core.isoMinute(rr.endMinute)], ['2027-03-07T15:05Z', '2027-03-07T15:41Z']);
  assert.equal(contract.raceRecordFromDataset({ ...dataset, results: [] }, 'session_indy_nxt_2027_1'), null, 'no result yet: the length would be a guess');
  assert.equal(contract.raceRecordFromDataset(dataset, 'session_indy_nxt_2027_2'), null);
});

await test("format: rounded as 08's table was, sky from the airport then HRRR, a second airport listed only when used", () => {
  const venue = venues.find((v) => v.trackId === 'track_streets_of_st_petersburg');
  const w0 = core.minuteOfIso('2027-03-07T15:00Z');
  const plan = { sessionId: 'session_indy_nxt_2027_6983', sessionType: 'race', sessionName: 'Race', timePrecision: 'local_datetime', windowStartMinute: w0, windowEndMinute: w0 + 10, windowStartSource: 'race_control_schedule', windowEndSource: 'live_runner_cooldown_started' };
  const rows = [];
  for (let minute = w0 - 60; minute < w0 + 40; minute += 1) {
    const air = minute === w0 + 25 ? 'asos_PIE_metar' : 'asos_SPG_metar';
    rows.push({
      airSrc: air,
      windSrc: 'asos_SPG_metar',
      precipSrc: 'hrrr_open_meteo',
      trackSrc: 'surface_energy_balance_model_asos_hrrr_venue_adjusted',
      _: {
        minute,
        dewSrc: air,
        gustSrc: 'hrrr_open_meteo',
        ghiWm2: minute === w0 + 38 ? null : 600,
        omCloudCoverPct: 40.4,
        omPrecipMm: 0,
        raw: { airC: 20.249, dewC: 15, rhPct: 72.495, windKph: 10, windDirDeg: 359.6, gustKph: 20, precipMm: 0, trackC: 30.04999, trackMinC: null, trackMaxC: null }
      }
    });
  }
  const airports = [
    { station: 'SPG', metarReports: [{ minute: w0, skyLayers: ['SCT'], wxRaw: '-RA' }] },
    { station: 'PIE', metarReports: [{ minute: w0 + 20, skyLayers: ['OVC'], wxRaw: '' }] }
  ];
  const { file, faults } = contract.buildContractFile({ plan, venue, rows, airports });
  assert.deepEqual(faults, []);
  const at = (minute) => file.minutes.find((m) => m.t === core.isoMinute(minute));
  assert.equal(file.minutes.length, 100);
  // two-decimal table, then the format's step: 20.249 -> 20.25 -> 20.3, as the 2024-2026 files were rounded
  assert.deepEqual([at(w0).airC, at(w0).trackC, at(w0).rhPct, at(w0).windDirDeg], [20.3, 30.1, 73, 0]);
  assert.deepEqual([at(w0).skySrc, at(w0).skyCover, at(w0).cloudPct, at(w0).rainCode], ['airport_metar', 'SCT', 44, '-RA']);
  assert.ok(Number.isFinite(at(w0).skyK), 'the clear-sky index stands beside the airport word');
  assert.equal(at(w0).gustSrc, 'hrrr_15min');
  assert.equal(at(w0).dewSrc, undefined, 'dew from the same source as air is not repeated');
  assert.deepEqual([at(w0 + 20).skySrc, at(w0 + 20).skyCover, at(w0 + 20).skyStation], ['airport_metar', 'OVC', 'KPIE']);
  assert.equal(at(w0 + 25).airStation, 'KPIE');
  assert.deepEqual([at(w0 + 35).skySrc, at(w0 + 35).cloudPct], ['hrrr_15min', undefined]);
  assert.deepEqual([at(w0 + 38).skySrc, at(w0 + 38).cloudPct, at(w0 + 38).skyK], ['hrrr_hourly', 40, undefined]);
  assert.deepEqual(file.stations.map((s) => [s.id, s.role]), [['KSPG', 'airport_primary'], ['KPIE', 'airport_secondary'], ['hrrr', 'model']]);
  assert.equal(file.stations[0].name, 'Albert Whitted airport, St. Petersburg');
  assert.deepEqual(file.sources.map((s) => s.id), ['airport_metar', 'hrrr_15min', 'hrrr_hourly', 'model_venue_adj']);
  assert.deepEqual([file.wetDry.call, file.wetDry.source], ['dry', 'airport_metar'], 'six minutes of reported rain is under the ten that make it wet');
  assert.ok(contract.serializeMinuteFile(file).split('\n').length > 100, 'one minute per line, as the site builder writes');
});

// ---------------------------------------------------------------------------
// The recorder on a fake clock, then the post-race ladder
// ---------------------------------------------------------------------------

const syntheticNetwork = (clock, { oneMinAfterMs = Infinity } = {}) => {
  const calls = [];
  const fetchText = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    if (u.pathname.endsWith('/asos.py')) {
      const station = u.searchParams.get('station');
      const sts = Date.parse(u.searchParams.get('sts'));
      const ets = Math.min(Date.parse(u.searchParams.get('ets')), clock.now - 11 * 60_000);
      const lines = [METAR_HEADER];
      for (let ms = Math.ceil(sts / 300_000) * 300_000; ms < ets; ms += 300_000) {
        const minute = core.minuteOf(ms);
        const tmpf = station === 'SPG' ? 70 + (minute % 60) / 10 : 60;
        lines.push(metarLine(station, new Date(ms).toISOString().slice(0, 16).replace('T', ' '), { tmpf: String(tmpf), dwpf: '55', drct: '120', sknt: '8' }));
      }
      return { ok: true, status: 200, text: `${lines.join('\n')}\n`, latencyMs: 5 };
    }
    if (u.pathname.endsWith('/asos1min.py')) {
      const header = 'station,station_name,lat,lon,valid(UTC),tmpf,dwpf,sknt,drct,gust_drct,gust_sknt,vis1_coeff,vis1_nd,vis2_coeff,vis2_nd,vis3_coeff,vis3_nd,ptype,precip,pres1,pres2,pres3';
      if (clock.now < oneMinAfterMs) return { ok: true, status: 200, text: `${header}\n`, latencyMs: 5 };
      const station = u.searchParams.get('station');
      const lines = [header];
      for (let ms = Date.parse(u.searchParams.get('sts')); ms < Date.parse(u.searchParams.get('ets')); ms += 60_000) {
        lines.push([station, 'X', '27.7', '-82.6', new Date(ms).toISOString().slice(0, 16).replace('T', ' '), '71', '55', '7', '120', 'M', 'M', 'M', 'M', 'M', 'M', 'M', 'M', 'NP', '0', '30.00', '30.00', '30.00'].join(','));
      }
      return { ok: true, status: 200, text: `${lines.join('\n')}\n`, latencyMs: 5 };
    }
    if (u.host.includes('open-meteo.com')) {
      const d0 = Date.parse(`${u.searchParams.get('start_date')}T00:00Z`);
      const d1 = Date.parse(`${u.searchParams.get('end_date')}T23:45Z`);
      const time = [];
      for (let ms = d0; ms <= d1; ms += 900_000) time.push(new Date(ms).toISOString().slice(0, 16));
      const hours = time.filter((t) => t.endsWith(':00'));
      const series = (f) => time.map((_, i) => f(i));
      return {
        ok: true,
        status: 200,
        latencyMs: 5,
        text: JSON.stringify({
          elevation: 3,
          minutely_15: Object.fromEntries([['time', time], ...core.OPEN_METEO_M15.map((key) => [key, series((i) => (key === 'temperature_2m' ? 22 : key === 'wind_direction_10m' ? 100 : key.includes('radiation') || key === 'direct_normal_irradiance' ? Math.max(0, 600 * Math.sin(((i % 96) - 28) / 48 * Math.PI)) : key === 'precipitation' || key === 'rain' ? 0 : 10))])]),
          hourly: Object.fromEntries([['time', hours], ...core.OPEN_METEO_HOURLY.map((key) => [key, hours.map(() => 40)])])
        })
      };
    }
    return { ok: false, status: 404, text: '', latencyMs: 1, error: 'HTTP 404' };
  };
  return { fetchText, calls };
};

await test('recorder: a session recorded on a fake clock, then finalised down the re-fetch ladder', async () => {
  const caseRoot = join(tmp, 'rec');
  const paths = weatherMinutePaths(caseRoot, {});
  const clock = { now: Date.parse('2027-03-07T14:00:05Z') };
  const net = syntheticNetwork(clock, { oneMinAfterMs: Date.parse('2027-03-20T00:00:00Z') });
  const session = { eventId: '5577', eventSessionId: '6983', eventName: 'Streets of St. Petersburg', sessionName: 'Race', name: 'Race' };
  const recorder = createWeatherRecorder({
    root: caseRoot,
    paths,
    venues,
    nowMs: () => clock.now,
    fetchText: net.fetchText,
    readRunnerStatus: async () => ({ phase: 'IDLE', upcomingSessions: [{ ...session, startsAt: '2027-03-07T15:05:00.000Z', endsAt: '2027-03-07T16:00:00.000Z' }] }),
    readRunnerEvents: async () => (clock.now >= Date.parse('2027-03-07T16:02:00Z') ? [{ at: '2027-03-07T16:02:00.000Z', type: 'session_boundary', action: 'cooldown_started', session }] : []),
    loadCalendar: async () => calendar,
    loadAnnounced: async () => announced
  });
  let mid = null;
  for (let i = 0; i < 400; i += 1) {
    const result = await recorder.tick();
    if (!mid && clock.now >= Date.parse('2027-03-07T15:30:00Z')) mid = result.now;
    if (recorder.archive.getSession('session_indy_nxt_2027_6983')?.state === 'recorded') break;
    clock.now += 60_000;
  }
  assert.equal(recorder.archive.getSession('session_indy_nxt_2027_6983').state, 'recorded');
  const recorded = JSON.parse(readFileSync(join(paths.recordedDir, 'session_indy_nxt_2027_6983.json'), 'utf8'));
  assert.deepEqual(Object.keys(recorded), ['schema', 'sessionId', 'trackId', 'timezone', 'sessionType', 'sessionName', 'window', 'stations', 'wetDry', 'summary', 'sources', 'generatedBy', 'minutes']);
  assert.equal(recorded.schema, 'brycecast.weather-minute.v1');
  assert.deepEqual(validateWeatherMinuteFile(recorded), [], 'the recorded file passes the format\'s own validator');
  assert.equal(recorded.sessionType, 'race');
  assert.equal(recorded.window.basis, 'live_capture');
  assert.equal(recorded.window.end, '2027-03-07T16:02Z');
  assert.equal(recorded.minutes[0].t, '2027-03-07T14:05Z', 'an hour before the window');
  assert.equal(recorded.minutes.at(-1).t, '2027-03-07T16:31Z', 'half an hour after it');
  assert.equal(recorder.archive.minutesFor('session_indy_nxt_2027_6983').length, 240, "the archive keeps 08's longer row range");
  assert.equal(recorded.minutes.filter((m) => m.inSession).length, 57);
  assert.ok(recorded.minutes.every((m) => m.airSrc === 'airport_metar'), 'every closed minute holds the airport value once its reports arrived');
  assert.equal(recorded.generatedBy.state, 'recorded');
  assert.equal(recorded.generatedBy.trackside.present, false);
  assert.ok(recorder.archive.historyCount('session_indy_nxt_2027_6983') > 0, 'the live tail was rewritten as reports arrived, and the first values kept');
  // the readout mid-session
  assert.equal(mid.active, true);
  assert.equal(mid.session.inSession, true);
  assert.equal(mid.readings.air.src, 'asos_SPG_metar');
  assert.ok(mid.readings.air.ageS >= 11 * 60, 'the airport report is at least the feed lag old');
  assert.equal(mid.readings.track.tier, 'modeled_physics');
  // politeness: METAR every 3 minutes per station, HRRR every 15
  const metarCalls = net.calls.filter((p) => p.endsWith('/asos.py')).length;
  const hrrrCalls = net.calls.filter((p) => p.includes('/v1/forecast')).length;
  assert.ok(metarCalls < 2 * 100, `${metarCalls} METAR calls`);
  assert.ok(hrrrCalls < 25, `${hrrrCalls} HRRR calls`);
  recorder.close();

  // post-race ladder
  const archive = openWeatherArchive(paths.sqlitePath, { readOnly: true });
  const sessions = archive.listSessions();
  const closedMs = core.msOfMinute(sessions[0].plan.rowsEnd + 30);
  assert.equal(dueFinalizations({ sessions, ledger: { sessions: {} }, nowMs: closedMs - 1 }).length, 0);
  const due0 = dueFinalizations({ sessions, ledger: { sessions: {} }, nowMs: closedMs });
  assert.equal(due0[0].attempt, 0);
  const venue = venues.find((v) => v.trackId === 'track_streets_of_st_petersburg');
  const attempt0 = await finalizeSession({ plan: due0[0].plan, venue, archive, attempt: 0, fetchText: net.fetchText, nowMs: closedMs });
  assert.equal(attempt0.state, 'recorded_awaiting_one_minute');
  assert.equal(JSON.stringify(attempt0.file.minutes), JSON.stringify(recorded.minutes), 'the full METAR record rebuilds exactly what was recorded');
  assert.deepEqual(attempt0.faults, []);
  const attempt1 = await finalizeSession({ plan: due0[0].plan, venue, archive, attempt: 1, fetchText: net.fetchText, nowMs: attemptDueAt(closedMs, 1) });
  assert.equal(attempt1.state, 'awaiting_one_minute');
  assert.equal(attempt1.nextAttemptAt, new Date(attemptDueAt(closedMs, 2)).toISOString());
  clock.now = attemptDueAt(closedMs, 3);
  const attempt3 = await finalizeSession({ plan: due0[0].plan, venue, archive, attempt: 3, fetchText: net.fetchText, nowMs: clock.now });
  assert.equal(attempt3.state, 'final');
  assert.ok(attempt3.file.minutes.every((m) => m.airSrc === 'airport_1min'));
  assert.ok(attempt3.file.minutes.every((m) => m.precipSrc === 'airport_1min'));
  assert.equal(attempt3.file.generatedBy.oneMinute.primaryPct, 100);
  assert.equal(attempt3.file.generatedBy.state, 'final');
  assert.deepEqual([attempt3.file.wetDry.call, attempt3.file.wetDry.source], ['dry', 'airport_1min']);
  assert.deepEqual(validateWeatherMinuteFile(attempt3.file), []);
  // a race the dataset holds with its result takes the race record's window
  const raceRecord = { startMinute: core.minuteOfIso('2027-03-07T15:05Z'), endMinute: core.minuteOfIso('2027-03-07T15:41Z'), detail: 'official start (actualStart) + winner_total_time' };
  const withRecord = await finalizeSession({ plan: due0[0].plan, venue, archive, attempt: 3, fetchText: net.fetchText, nowMs: clock.now, raceRecordFor: () => raceRecord });
  assert.deepEqual([withRecord.file.window.start, withRecord.file.window.end, withRecord.file.window.basis], ['2027-03-07T15:05Z', '2027-03-07T15:41Z', 'race_record']);
  assert.equal(withRecord.file.window.capture.end, '2027-03-07T16:02Z');
  assert.deepEqual(withRecord.faults, []);
  assert.equal(REFETCH_LADDER_DAYS.at(-1), 60);
  archive.close();
});

await test('recorder: killed mid-race and restarted six minutes later, it resumes from its archive and closes the same file', async () => {
  const uninterrupted = JSON.parse(readFileSync(join(weatherMinutePaths(join(tmp, 'rec'), {}).recordedDir, 'session_indy_nxt_2027_6983.json'), 'utf8'));
  const caseRoot = join(tmp, 'rec-restart');
  const paths = weatherMinutePaths(caseRoot, {});
  const clock = { now: Date.parse('2027-03-07T14:00:05Z') };
  const net = syntheticNetwork(clock);
  const session = { eventId: '5577', eventSessionId: '6983', eventName: 'Streets of St. Petersburg', sessionName: 'Race', name: 'Race' };
  const options = {
    root: caseRoot,
    paths,
    venues,
    nowMs: () => clock.now,
    fetchText: net.fetchText,
    readRunnerStatus: async () => ({ phase: 'IDLE', upcomingSessions: [{ ...session, startsAt: '2027-03-07T15:05:00.000Z', endsAt: '2027-03-07T16:00:00.000Z' }] }),
    readRunnerEvents: async () => (clock.now >= Date.parse('2027-03-07T16:02:00Z') ? [{ at: '2027-03-07T16:02:00.000Z', type: 'session_boundary', action: 'cooldown_started', session }] : []),
    loadCalendar: async () => calendar,
    loadAnnounced: async () => announced
  };
  let recorder = createWeatherRecorder(options);
  while (clock.now < Date.parse('2027-03-07T15:20:00Z')) {
    await recorder.tick();
    clock.now += 60_000;
  }
  recorder.close(); // launchd's KeepAlive, or a release, restarts it
  clock.now += 6 * 60_000;
  recorder = createWeatherRecorder(options);
  for (let i = 0; i < 400 && recorder.archive.getSession('session_indy_nxt_2027_6983')?.state !== 'recorded'; i += 1) {
    await recorder.tick();
    clock.now += 60_000;
  }
  assert.equal(recorder.archive.getSession('session_indy_nxt_2027_6983').state, 'recorded');
  const resumed = JSON.parse(readFileSync(join(paths.recordedDir, 'session_indy_nxt_2027_6983.json'), 'utf8'));
  assert.deepEqual(validateWeatherMinuteFile(resumed), []);
  assert.equal(recorder.archive.minutesFor('session_indy_nxt_2027_6983').length, 240, 'no minute lost to the outage');
  assert.equal(JSON.stringify(resumed.minutes), JSON.stringify(uninterrupted.minutes), 'the same minutes as a recorder that never stopped');
  assert.deepEqual(resumed.window, uninterrupted.window);
  recorder.close();
});

await test('the readout ages on every request and marks a stopped recorder stale', () => {
  const payload = {
    schema: 'brycecast.weather-now.v1',
    active: true,
    generatedAt: '2027-03-07T15:30:00.000Z',
    readings: {
      air: { value: 22, src: 'asos_SPG_metar', tier: 'measured_airport_metar_interp', observedAt: '2027-03-07T15:15Z', ageS: 900, stale: false },
      track: { value: 35, src: 'surface_energy_balance_model_asos_hrrr_venue_adjusted', tier: 'modeled_physics', observedAt: '2027-03-07T15:30Z', ageS: 0, stale: false },
      wind: null,
      rain: null
    }
  };
  const fresh = ageNowPayload(payload, Date.parse('2027-03-07T15:30:30Z'));
  assert.equal(fresh.recorderStale, false);
  assert.equal(fresh.readings.air.stale, false);
  const later = ageNowPayload(payload, Date.parse('2027-03-07T16:00:00Z'));
  assert.equal(later.recorderStale, true);
  assert.equal(later.readings.air.ageS, 2700);
  assert.equal(later.readings.air.stale, true);
  assert.equal(later.readings.track.stale, true);
  assert.equal(ageNowPayload(null).available, false);
});

rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((result) => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.ok ? '' : `\n     ${result.error?.stack ?? result.error}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (existsSync(tmp)) console.log(`(temp dir left: ${tmp})`);
process.exit(failed.length ? 1 : 0);
