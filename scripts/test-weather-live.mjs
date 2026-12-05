#!/usr/bin/env node
/**
 * Session weather, minute by minute: the rules (08's, ported), the archive, the
 * planner, the recorder on a fake clock, the post-race ladder, the radar (a
 * synthetic MRMS scan decoded, then radar over the circuit while recording and
 * after) and the API's re-aging. No network: every source is synthetic.
 *
 * The comparison against 08's real 2025 and 2026 minute values needs 08's
 * caches and runs separately: npm run weather:minute:replay.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync, gzipSync } from 'node:zlib';

import { buildIndyNxtCalendar } from './lib/indy-nxt-calendar.mjs';
import { openWeatherArchive, weatherMinutePaths } from './lib/weather-archive.mjs';
import * as contract from './lib/weather-minute-contract.mjs';
import * as core from './lib/weather-minute-core.mjs';
import { validateWeatherMinuteFile } from './lib/weather-minute.mjs';
import { attemptDueAt, dueFinalizations, finalizeSession, REFETCH_LADDER_DAYS } from './lib/weather-minute-final.mjs';
import { ageNowPayload } from './lib/weather-now.mjs';
import { createWeatherRecorder, isPlaceholderSlot, planSessions, sessionTypeOf } from './lib/weather-recorder.mjs';
import { MRMS_BUCKET, mrmsKeyTime, readMrmsCells } from './lib/mrms.mjs';
import { footprintFor, readFootprints, stripRadarMinute } from './lib/weather-radar.mjs';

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

// ---------------------------------------------------------------------------
// Radar: NOAA MRMS PrecipRate over the circuit
// ---------------------------------------------------------------------------

/**
 * A synthetic MRMS PrecipRate scan as NOAA writes one: GRIB2 edition 2, the CONUS 0.01 degree grid (7000 x 3500,
 * template 3.0), PrecipRate (discipline 209, category 6, parameter 1), PNG packing (template 5.41: R -30, E 0, D 1,
 * 16 bits), every cell `base` mm/h except those given. The rows around the given cells cycle through all five PNG
 * filters, so the reader's partial unfiltering is exercised; the image is cached by its values.
 */
const pngCache = new Map();
const paethOf = (a, b, c) => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const mrmsPng = (cells, base) => {
  const cacheKey = JSON.stringify([cells, base]);
  if (pngCache.has(cacheKey)) return pngCache.get(cacheKey);
  const W = 7000;
  const H = 3500;
  const stride = 2 * W;
  const X = (v) => Math.round(v * 10 + 30);
  const blank = Buffer.alloc(stride + 1);
  for (let x = 0; x < W; x += 1) blank.writeUInt16BE(X(base), 1 + 2 * x);
  const raw = Buffer.alloc(H * (stride + 1));
  for (let y = 0; y < H; y += 1) blank.copy(raw, y * (stride + 1));
  const plain = (y) => {
    const line = Buffer.from(blank.subarray(1));
    for (const c of cells) if (c.row === y) line.writeUInt16BE(X(c.value), 2 * c.col);
    return line;
  };
  const filtered = new Set();
  for (const c of cells) for (let y = Math.max(0, c.row - 4); y <= Math.min(H - 1, c.row + 1); y += 1) filtered.add(y);
  for (const y of filtered) {
    const cur = plain(y);
    const prev = y > 0 ? plain(y - 1) : Buffer.alloc(stride);
    const f = y % 5;
    const at = y * (stride + 1);
    raw[at] = f;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= 2 ? cur[i - 2] : 0;
      const b = prev[i];
      const c = i >= 2 ? prev[i - 2] : 0;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paethOf(a, b, c);
      raw[at + 1 + i] = (cur[i] - pred) & 0xff;
    }
  }
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 16;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
  pngCache.set(cacheKey, png);
  return png;
};
const mrmsGrib = (ms, cells, { base = 0, category = 6 } = {}) => {
  const png = mrmsPng(cells, base);
  const d = new Date(ms);
  const s1 = Buffer.alloc(21);
  s1.writeUInt32BE(21, 0);
  s1[4] = 1;
  s1.writeUInt16BE(161, 5);
  s1.writeUInt16BE(d.getUTCFullYear(), 12);
  [s1[14], s1[15], s1[16], s1[17], s1[18]] = [d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
  const s3 = Buffer.alloc(72);
  s3.writeUInt32BE(72, 0);
  s3[4] = 3;
  s3.writeUInt32BE(7000 * 3500, 6);
  s3.writeUInt32BE(7000, 30);
  s3.writeUInt32BE(3500, 34);
  s3.writeUInt32BE(0xffffffff, 42); // basic angle 0: microdegrees
  s3.writeUInt32BE(54_995_000, 46);
  s3.writeUInt32BE(230_005_000, 50);
  s3.writeUInt32BE(20_005_000, 55);
  s3.writeUInt32BE(299_995_000, 59);
  s3.writeUInt32BE(10_000, 63);
  s3.writeUInt32BE(10_000, 67);
  const s4 = Buffer.alloc(34);
  s4.writeUInt32BE(34, 0);
  s4[4] = 4;
  [s4[9], s4[10]] = [category, 1];
  const s5 = Buffer.alloc(21);
  s5.writeUInt32BE(21, 0);
  s5[4] = 5;
  s5.writeUInt32BE(7000 * 3500, 5);
  s5.writeUInt16BE(41, 9);
  s5.writeFloatBE(-30, 11);
  s5.writeInt16BE(0, 15);
  s5.writeInt16BE(1, 17);
  s5[19] = 16;
  const s6 = Buffer.from([0, 0, 0, 6, 6, 255]);
  const s7 = Buffer.alloc(5);
  s7.writeUInt32BE(5 + png.length, 0);
  s7[4] = 7;
  const body = Buffer.concat([s1, s3, s4, s5, s6, s7, png, Buffer.from('7777', 'latin1')]);
  const s0 = Buffer.alloc(16);
  s0.write('GRIB', 0, 'latin1');
  [s0[6], s0[7]] = [209, 2];
  s0.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return gzipSync(Buffer.concat([s0, body]), { level: 1 });
};

await test('radar: a synthetic MRMS scan decodes to the cells written, through every PNG filter; another product is refused', () => {
  const ms = Date.parse('2027-03-07T15:30:00Z');
  const cells = [
    { row: 0, col: 0, value: 12.3 },
    { row: 1500, col: 1, value: 0.1 },
    { row: 2722, col: 4736, value: 4.2 },
    { row: 2723, col: 4736, value: 6.1 },
    { row: 2723, col: 4737, value: -3 },
    { row: 3499, col: 6999, value: -1 }
  ];
  const bytes = mrmsGrib(ms, cells);
  const read = readMrmsCells(bytes, [...cells, { row: 2723, col: 4738 }, { row: 2721, col: 4736 }]);
  assert.equal(read.refTimeMs, ms);
  assert.equal(read.packing, 'png');
  assert.deepEqual(read.values, [12.3, 0.1, 4.2, 6.1, -3, -1, 0, 0]);
  assert.throws(() => readMrmsCells(mrmsGrib(ms, cells, { category: 7 }), cells), /not PrecipRate/);
});

/** The archive bucket: a scan is there 160 s after its time, except the ones it never got. */
const radarArchive = (clock, { rain = new Map(), absent = new Set(), unreachable = new Set() } = {}) => {
  const calls = [];
  const fetchBytes = async (url) => {
    assert.ok(url.startsWith(`${MRMS_BUCKET}/CONUS/PrecipRate_00.00/`), url);
    const t = mrmsKeyTime(url);
    calls.push({ t, at: clock.now });
    if (unreachable.has(t)) return { ok: false, status: null, body: null, error: 'timeout' };
    if (clock.now < t + 160_000 || absent.has(t)) return { ok: false, status: 404, body: null, error: 'HTTP 404' };
    return { ok: true, status: 200, body: mrmsGrib(t, rain.get(t) ?? []) };
  };
  return { fetchBytes, calls };
};

await test('recorder: radar over the circuit every two minutes; a missing scan stays missing; the readout, the file and the post-race file follow it', async () => {
  const uninterrupted = JSON.parse(readFileSync(join(weatherMinutePaths(join(tmp, 'rec'), {}).recordedDir, 'session_indy_nxt_2027_6983.json'), 'utf8'));
  const caseRoot = join(tmp, 'rec-radar');
  const paths = weatherMinutePaths(caseRoot, {});
  const clock = { now: Date.parse('2027-03-07T14:00:05Z') };
  const net = syntheticNetwork(clock);
  const footprints = readFootprints(root);
  const footprint = footprintFor(footprints, 'track_streets_of_st_petersburg');
  const T = (hhmm) => Date.parse(`2027-03-07T${hhmm}:00Z`);
  // a shower over the circuit, scans 15:30-15:38: 4, 4 and 5 mm/h in its three cells (KSPG shares the last)
  const shower = footprint.cells.map((c, i) => ({ row: c.row, col: c.col, value: i === 2 ? 5 : 4 }));
  const rain = new Map(['15:30', '15:32', '15:34', '15:36', '15:38'].map((t) => [T(t), shower]));
  const absent = new Set([T('15:20'), T('15:22')]);
  const bucket = radarArchive(clock, { rain, absent });
  const session = { eventId: '5577', eventSessionId: '6983', eventName: 'Streets of St. Petersburg', sessionName: 'Race', name: 'Race' };
  const recorder = createWeatherRecorder({
    root: caseRoot,
    paths,
    venues,
    footprints,
    nowMs: () => clock.now,
    fetchText: net.fetchText,
    fetchBytes: bucket.fetchBytes,
    readRunnerStatus: async () => ({ phase: 'IDLE', upcomingSessions: [{ ...session, startsAt: '2027-03-07T15:05:00.000Z', endsAt: '2027-03-07T16:00:00.000Z' }] }),
    readRunnerEvents: async () => (clock.now >= Date.parse('2027-03-07T16:02:00Z') ? [{ at: '2027-03-07T16:02:00.000Z', type: 'session_boundary', action: 'cooldown_started', session }] : []),
    loadCalendar: async () => calendar,
    loadAnnounced: async () => announced
  });
  let mid = null;
  for (let i = 0; i < 400; i += 1) {
    const result = await recorder.tick();
    if (!mid && clock.now >= T('15:37')) mid = result.now;
    if (recorder.archive.getSession('session_indy_nxt_2027_6983')?.state === 'recorded') break;
    clock.now += 60_000;
  }
  const recorded = JSON.parse(readFileSync(join(paths.recordedDir, 'session_indy_nxt_2027_6983.json'), 'utf8'));
  assert.deepEqual(validateWeatherMinuteFile(recorded), []);
  assert.deepEqual(Object.keys(recorded).slice(-3), ['generatedBy', 'radar', 'minutes']);
  // the radar changes the rain and nothing else
  assert.deepEqual(recorded.wetDry, uninterrupted.wetDry, 'the wet or dry call does not move');
  assert.equal(JSON.stringify(recorded.minutes.map(stripRadarMinute)), JSON.stringify(uninterrupted.minutes), 'without its radar fields, every minute is the one recorded without radar');
  const minute = (hhmm) => recorded.minutes.find((m) => m.t === `2027-03-07T${hhmm}Z`);
  assert.deepEqual(recorded.radar.scans.filter((x) => x.status === 'absent').map((x) => x.t), ['2027-03-07T15:20Z', '2027-03-07T15:22Z']);
  for (const t of ['15:20', '15:21']) assert.notEqual(minute(t).precipSrc, 'radar_mrms', `${t}: two scans missing, nothing filled in`);
  assert.equal(minute('15:19').precipSrc, 'radar_mrms');
  assert.equal(minute('15:22').precipSrc, 'radar_mrms', 'an even minute whose scan is missing takes the next');
  assert.deepEqual([minute('15:33').radarMmH, minute('15:33').radarMaxMmH, minute('15:33').precipMm], [4.33, 5, 0.072]);
  assert.equal(recorded.summary.radar.firstRain, '2027-03-07T15:29Z');
  assert.equal(recorded.summary.radar.rainMinutes, 10);
  assert.equal(recorded.summary.radar.call, 'mixed', 'dry at the green flag, then 0.72 mm');
  assert.ok(recorded.sources.some((x) => x.id === 'radar_mrms'));
  assert.ok(recorded.generatedBy.inputs.some((x) => x.source === 'mrms_preciprate:track_streets_of_st_petersburg' && x.absent === 2));
  // the readout mid-shower
  assert.equal(mid.readings.rain.radar.tier, 'measured_radar');
  assert.equal(mid.readings.rain.radar.mmPerHour, 4.33);
  assert.equal(mid.readings.rain.radar.stale, false);
  assert.ok(mid.readings.rain.radar.ageS >= 165 && mid.readings.rain.radar.ageS <= 240, `${mid.readings.rain.radar.ageS} s`);
  // politeness: never before a scan can exist, and few retries
  assert.ok(bucket.calls.every((c) => c.at >= c.t + 165_000), 'no scan asked for before it can be in the bucket');
  const scansWanted = recorded.radar.scans.length;
  // each scan once, plus a missing scan retried each minute until it is 20 minutes old
  assert.ok(bucket.calls.length <= scansWanted + 2 * 19, `${bucket.calls.length} fetches for ${scansWanted} scans`);
  recorder.close();

  // after the session: every scan fetched again from the archive; one unreachable comes from the recorder's archive
  const archive = openWeatherArchive(paths.sqlitePath, { readOnly: true });
  const sessions = archive.listSessions();
  const closedMs = core.msOfMinute(sessions[0].plan.rowsEnd + 30);
  const venue = venues.find((v) => v.trackId === 'track_streets_of_st_petersburg');
  const after = radarArchive({ now: closedMs }, { rain, absent, unreachable: new Set([T('15:34')]) });
  const saved = [];
  const final = await finalizeSession({ plan: sessions[0].plan, venue, archive, attempt: 0, fetchText: net.fetchText, nowMs: closedMs, radar: { footprint, fetchBytes: after.fetchBytes, saveScans: (entries) => (saved.push(...entries), ['data/career/raw/weather/mrms-preciprate/track_streets_of_st_petersburg/2027-03-07.json']) } });
  assert.deepEqual(final.faults, []);
  assert.equal(JSON.stringify(final.file.radar.scans), JSON.stringify(recorded.radar.scans), 'the archive gives the scans the recorder read');
  assert.equal(JSON.stringify(final.file.minutes), JSON.stringify(recorded.minutes));
  const input = final.file.generatedBy.inputs.find((x) => x.source === 'mrms_preciprate');
  assert.deepEqual([input.failed, input.fromRecorder, input.absent], [1, 1, 2]);
  assert.equal(saved.length, scansWanted - 1, 'every scan fetched is saved as an extract');
  assert.ok(saved.every((e) => e.absent || (e.sha256 && e.key && e.values.length === footprint.cells.length)));
  // no radar for the post-race job means the airport file, as before
  const plain = await finalizeSession({ plan: sessions[0].plan, venue, archive, attempt: 0, fetchText: net.fetchText, nowMs: closedMs });
  assert.equal(plain.file.radar, undefined);
  assert.equal(JSON.stringify(plain.file.minutes), JSON.stringify(uninterrupted.minutes));
  archive.close();
});

await test('the readout: a radar scan is stale after ten minutes', () => {
  const radar = (observedAt) => ({
    schema: 'brycecast.weather-now.v1',
    active: true,
    generatedAt: '2027-03-07T15:36:30.000Z',
    readings: { air: null, track: null, wind: null, rain: { reported: null, modeled: null, radar: { mmPerHour: 4.33, maxMmPerHour: 5, cells: 3, status: 'ok', src: 'mrms_preciprate', tier: 'measured_radar', observedAt, ageS: 0, stale: false } } }
  });
  const now = Date.parse('2027-03-07T15:37:00Z');
  assert.equal(ageNowPayload(radar('2027-03-07T15:30Z'), now).readings.rain.radar.stale, false);
  assert.equal(ageNowPayload(radar('2027-03-07T15:30Z'), now).readings.rain.radar.ageS, 420);
  assert.equal(ageNowPayload(radar('2027-03-07T15:26Z'), now).readings.rain.radar.stale, true);
  assert.equal('radar' in ageNowPayload({ ...radar('2027-03-07T15:30Z'), readings: { rain: { reported: null, modeled: null } } }, now).readings.rain, false, 'an older payload without radar stays without');
});

rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((result) => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.ok ? '' : `\n     ${result.error?.stack ?? result.error}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (existsSync(tmp)) console.log(`(temp dir left: ${tmp})`);
process.exit(failed.length ? 1 : 0);
