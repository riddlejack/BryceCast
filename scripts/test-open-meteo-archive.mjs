#!/usr/bin/env node
/** Offline checks of the weather archive reader: an unfinished day is never cached, never
 *  replaces a finished one, and is never reported as finished; and an hour is read at its
 *  instant, whatever UTC offset the raw day was labelled in. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveDayIsComplete, clockFaults, CORE_HOURLY_VARIABLES, loadArchiveDay, loadHours, localToUtcMs, rainFaults, sessionRain, utcMsToLocal, windowStamps, zoneOffsetSeconds } from './lib/open-meteo-archive.mjs';

const work = mkdtempSync(join(tmpdir(), 'open-meteo-archive-test-'));
let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}\n      ${error.message}`);
    process.exitCode = 1;
  }
};
const day = ({ ok = true, hours = 24, nullFrom = null, tag = 'a' } = {}) => ({
  tag,
  responseStatus: ok ? 200 : 400,
  responseOk: ok,
  response: ok
    ? {
        hourly: {
          time: Array.from({ length: hours }, (_, h) => `2027-03-07T${String(h).padStart(2, '0')}:00`),
          ...Object.fromEntries(CORE_HOURLY_VARIABLES.map((key) => [key, Array.from({ length: hours }, (_, h) => (nullFrom !== null && h >= nullFrom ? null : 0))]))
        }
      }
    : { error: true, reason: "Parameter 'end_date' is out of allowed range" }
});
const load = (name, response, { refresh = false, cached = null } = {}) => {
  const path = join(work, `${name}.json`);
  if (cached) writeFileSync(path, JSON.stringify(cached));
  const report = { cacheHits: 0, fetched: 0, notReady: 0 };
  let requests = 0;
  return loadArchiveDay({ cachePaths: [path], writePath: path, refresh, report, request: async () => { requests += 1; return response; } })
    .then((result) => ({ ...result, report, requests, path, onDisk: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null }));
};

await check('a full day is finished; an error, a null hour and a short day are not', () => {
  assert.equal(archiveDayIsComplete(day()), true);
  assert.equal(archiveDayIsComplete(day({ hours: 23 })), true, 'the day the clocks go forward');
  assert.equal(archiveDayIsComplete(day({ ok: false })), false);
  assert.equal(archiveDayIsComplete(day({ nullFrom: 0 })), false);
  assert.equal(archiveDayIsComplete(day({ nullFrom: 23 })), false);
  assert.equal(archiveDayIsComplete(day({ hours: 12 })), false);
  assert.equal(archiveDayIsComplete(null), false);
});
await check('a finished day is cached and not asked for again', async () => {
  const first = await load('finished', day());
  assert.equal(first.complete, true);
  assert.equal(first.onDisk.tag, 'a');
  const again = await load('finished', day({ tag: 'b' }));
  assert.equal(again.requests, 0);
  assert.equal(again.payload.tag, 'a');
  assert.equal(again.report.cacheHits, 1);
});
for (const [name, response] of [['error', day({ ok: false })], ['nulls', day({ nullFrom: 0 })], ['partial', day({ nullFrom: 14 })]]) {
  await check(`an unfinished day (${name}) is not cached and is reported as not ready`, async () => {
    const result = await load(`unfinished-${name}`, response);
    assert.equal(result.complete, false);
    assert.equal(result.rawPath, null);
    assert.equal(result.onDisk, null);
    assert.equal(result.report.notReady, 1);
  });
}
await check('an unfinished copy already cached is asked for again and replaced', async () => {
  const result = await load('early', day({ tag: 'late' }), { cached: day({ nullFrom: 14, tag: 'early' }) });
  assert.equal(result.requests, 1);
  assert.equal(result.complete, true);
  assert.equal(result.onDisk.tag, 'late');
});
await check('a refresh that comes back unfinished keeps the finished copy', async () => {
  for (const response of [day({ ok: false }), day({ nullFrom: 3 })]) {
    const result = await load('keep', response, { refresh: true, cached: day({ tag: 'good' }) });
    assert.equal(result.complete, true);
    assert.equal(result.payload.tag, 'good');
    assert.equal(result.onDisk.tag, 'good');
    assert.equal(result.report.notReady, 0);
  }
});

/* A raw day for one date, labelled in `offsetHours`; every value is its UTC hour since the epoch. */
const rawDay = (date, offsetHours) => {
  const start = Date.parse(`${date}T00:00:00Z`);
  const time = Array.from({ length: 24 }, (_, h) => new Date(start + h * 3600e3).toISOString().slice(0, 16));
  const utcHour = time.map((_, h) => start / 3600e3 + h - offsetHours);
  return { responseOk: true, response: { utc_offset_seconds: offsetHours * 3600, hourly: { time, ...Object.fromEntries(CORE_HOURLY_VARIABLES.map((key) => [key, utcHour])) } } };
};
const read = async (local, timezone, offsetHours) => {
  const utcMs = localToUtcMs(local, timezone);
  const asked = [];
  const result = await loadHours({
    stamps: [utcMs],
    timezone,
    loadDay: async (date) => {
      asked.push(date);
      return { rawPath: date, payload: rawDay(date, offsetHours), complete: true };
    }
  });
  const hour = result.hours.get(utcMs);
  return { asked, result, value: hour?.payload.response.hourly.temperature_2m[hour.index], expected: utcMs / 3600e3 };
};
await check('a zone has its own offset on each date, and wall clock and UTC convert both ways', () => {
  const at = (zone, date) => zoneOffsetSeconds(zone, Date.parse(`${date}T12:00:00Z`)) / 3600;
  assert.equal(at('Europe/London', '2020-07-04'), 1);
  assert.equal(at('Europe/London', '2020-11-01'), 0);
  assert.equal(at('America/New_York', '2025-03-02'), -5);
  assert.equal(at('America/New_York', '2025-07-06'), -4);
  assert.equal(at('Pacific/Auckland', '2024-02-17'), 13);
  for (const [local, zone] of [['2020-07-04T14:08', 'Europe/London'], ['2025-03-09T10:00', 'America/New_York'], ['2024-02-11T00:00', 'Pacific/Auckland']]) {
    assert.equal(utcMsToLocal(localToUtcMs(local, zone), zone), local);
  }
});
await check('an hour is read at its instant from a raw day labelled in the other half of the year', async () => {
  for (const [local, zone, right, wrong] of [['2020-07-04T14:00', 'Europe/London', 1, 0], ['2025-03-02T10:00', 'America/New_York', -5, -4], ['2024-02-17T16:00', 'Pacific/Auckland', 13, 12]]) {
    for (const offset of [right, wrong]) {
      const { value, expected, asked } = await read(local, zone, offset);
      assert.equal(value, expected, `${local} ${zone} labelled ${offset}`);
      assert.deepEqual(asked, [local.slice(0, 10)]);
    }
  }
});
await check('an hour by the track’s midnight comes from the neighboring raw day, and only then is it asked for', async () => {
  const early = await read('2020-07-05T00:00', 'Europe/London', 0);
  assert.equal(early.value, early.expected);
  assert.deepEqual(early.asked, ['2020-07-05', '2020-07-04']);
  const late = await read('2025-03-02T23:00', 'America/New_York', -4);
  assert.equal(late.value, late.expected);
  assert.deepEqual(late.asked, ['2025-03-02', '2025-03-03']);
});
await check('a window reads instant values at the labels around it, and rain only from the hours that end inside or after it', () => {
  const at = (hhmm) => Date.parse(`2020-07-04T${hhmm}:00Z`);
  const labels = (start, end) => Object.fromEntries(Object.entries(windowStamps(at(start), at(end))).map(([key, list]) => [key, list.map((t) => new Date(t).toISOString().slice(11, 16))]));
  // The 16:00 label's rain and rain code are 15:00 to 16:00, before this race.
  assert.deepEqual(labels('16:19', '16:33'), { instant: ['16:00', '17:00'], precedingHour: ['17:00'] });
  assert.deepEqual(labels('15:34', '16:01'), { instant: ['15:00', '16:00', '17:00'], precedingHour: ['16:00', '17:00'] });
  assert.deepEqual(labels('15:00', '16:00'), { instant: ['15:00', '16:00'], precedingHour: ['16:00'] });
});
await check('the rain check fails rain or a rain code taken from outside the window', () => {
  const hours = [{ time: '16:00', precipitationMm: 0.6, weatherCode: 61 }, { time: '17:00', precipitationMm: 0.1, weatherCode: 51 }];
  const inside = hours.slice(1);
  assert.deepEqual(rainFaults({ precedingHours: inside, rainMm: 0.1, sky: 'overcast' }), []);
  assert.match(rainFaults({ precedingHours: inside, rainMm: 0.7, sky: 'rain' })[0], /rain 0.7 mm is not the 0.1 mm/);
  assert.match(rainFaults({ precedingHours: inside, rainMm: 0.1, sky: 'rain' })[0], /sky is rain but no hour of the window/);
  assert.deepEqual(rainFaults({ precedingHours: hours, rainMm: 0.7, sky: 'rain' }), []);
  assert.match(rainFaults({ precedingHours: hours, rainMm: 0.7, sky: 'overcast' })[0], /sky is overcast/);
});
await check('a session row takes its rain from the hours it ran in, not from the label nearest its start', () => {
  const at = (hhmm) => Date.parse(`2026-07-05T${hhmm}:00Z`);
  // Mid-Ohio, July 5, 2026: the 10:00 label is 09:00 to 10:00, over before the 10:08 start.
  const raw = { '10:00': { precipitation: 2.8, rain: 2.8, weather_code: 63 }, '11:00': { precipitation: 0.2, rain: 0.2, weather_code: 51 }, '12:00': { precipitation: 0, rain: 0, weather_code: 3 } };
  const hourAt = (t) => raw[new Date(t).toISOString().slice(11, 16)] ?? null;
  const read = (start, end) => {
    const { stamps, ...rest } = sessionRain({ startMs: at(start), endMs: end ? at(end) : null, nearestMs: Math.round(at(start) / 3600e3) * 3600e3, hourAt });
    return { hours: stamps.map((t) => new Date(t).toISOString().slice(11, 16)), ...rest };
  };
  assert.deepEqual(read('10:08'), { hours: ['11:00'], precipitationMm: 0.2, rainMm: 0.2, weatherCode: 51 });
  assert.deepEqual(read('10:08', '11:05'), { hours: ['11:00', '12:00'], precipitationMm: 0.2, rainMm: 0.2, weatherCode: 51 });
  // On the hour: the hour that begins then, and no rain code left over from the hour before.
  assert.deepEqual(read('11:00'), { hours: ['12:00'], precipitationMm: 0, rainMm: 0, weatherCode: 3 });
  // A cloud code at the nearest label is an instant and is kept.
  assert.equal(read('11:50').weatherCode, 3);
  // The hour with the most rain names the rain.
  assert.deepEqual(read('09:30', '10:40'), { hours: ['10:00', '11:00'], precipitationMm: 3, rainMm: 3, weatherCode: 63 });
  // A missing hour is missing, never dry.
  assert.equal(read('12:10').precipitationMm, null);
});
await check('a day that is not published leaves its hours missing, never guessed', async () => {
  const utcMs = localToUtcMs('2020-07-04T14:00', 'Europe/London');
  const result = await loadHours({ stamps: [utcMs], timezone: 'Europe/London', loadDay: async () => ({ rawPath: null, payload: null, complete: false }) });
  assert.deepEqual(result.unfinishedDays, ['2020-07-04']);
  assert.deepEqual(result.missing, [utcMs]);
});
await check('the clock check fails a raw day read by its labels, and passes it converted', () => {
  const zone = 'Europe/London';
  const kept = (hourUtc) => [{ time: '2020-07-04T14:00', values: { temperature_2m: hourUtc } }];
  const trueHour = localToUtcMs('2020-07-04T14:00', zone) / 3600e3;
  const fetchedInWinter = [rawDay('2020-07-04', 0)];
  assert.deepEqual(clockFaults({ kept: kept(trueHour), payloads: fetchedInWinter, timezone: zone }), []);
  assert.match(clockFaults({ kept: kept(trueHour + 1), payloads: fetchedInWinter, timezone: zone })[0], /-1 h off the track's clock and was not converted/);
  assert.deepEqual(clockFaults({ kept: kept(trueHour), payloads: [rawDay('2020-07-04', 1)], timezone: zone }), []);
  assert.throws(() => clockFaults({ kept: kept(trueHour), payloads: [{ response: { hourly: { time: [] } } }], timezone: zone }), /utc_offset_seconds/);
});

rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}.`);
