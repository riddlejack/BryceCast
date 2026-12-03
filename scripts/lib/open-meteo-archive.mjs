/**
 * One day of the Open-Meteo historical archive, read cache first.
 *
 * The archive trails real time: for several days after a race it can answer with an
 * error, with null hours, or with only part of the day. A cached day is never asked
 * for again, so only a finished day may be cached, and a finished day is never
 * replaced by an unfinished answer. Callers treat an unfinished day as "not published
 * yet", never as clear, dry or calm.
 *
 * A raw day's hours are not the track's clock. The archive labels every hour of a
 * response with one UTC offset, the zone's offset on the day of the REQUEST
 * (`utc_offset_seconds`), so a July day asked for in November carries the winter
 * offset. Read hours through hoursByUtc, which undoes that label, and turn the
 * track's wall clock into UTC with localToUtcMs (and back with utcMsToLocal).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** The values both weather builders turn into a sky, a wet or dry call, a wind or a
 *  temperature. A null in any of them would read as clear, dry or calm. */
export const CORE_HOURLY_VARIABLES = [
  'temperature_2m',
  'precipitation',
  'weather_code',
  'cloud_cover',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m'
];
/** 24 local hours, or 23 on the day the clocks go forward. */
const MIN_HOURS = 23;

export const archiveDayIsComplete = (payload) => {
  const hourly = payload?.response?.hourly;
  const times = hourly?.time;
  if (!payload?.responseOk || !Array.isArray(times) || times.length < MIN_HOURS) return false;
  return times.every((_, index) => CORE_HOURLY_VARIABLES.every((key) => {
    const value = hourly[key]?.[index];
    return typeof value === 'number' && Number.isFinite(value);
  }));
};

const partsFormatters = new Map();
const partsFormatter = (timezone) => {
  if (!partsFormatters.has(timezone)) {
    partsFormatters.set(timezone, new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }));
  }
  return partsFormatters.get(timezone);
};
/** "YYYY-MM-DDTHH:MM[:SS]" read as if it were UTC, in ms. */
const wallMs = (local) => {
  const m = String(local).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) : NaN;
};
const wallText = (ms) => new Date(ms).toISOString().slice(0, 16);

/** The zone's true offset at an instant, in seconds east of UTC. */
export const zoneOffsetSeconds = (timezone, utcMs) => {
  const p = Object.fromEntries(partsFormatter(timezone).formatToParts(utcMs).map(({ type, value }) => [type, value]));
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(utcMs / 1000) * 1000) / 1000);
};
/** The track's wall clock -> UTC ms. */
export const localToUtcMs = (local, timezone) => {
  const wall = wallMs(local);
  if (!Number.isFinite(wall)) return NaN;
  const first = wall - zoneOffsetSeconds(timezone, wall) * 1000;
  return wall - zoneOffsetSeconds(timezone, first) * 1000;
};
/** UTC ms -> the track's wall clock, "YYYY-MM-DDTHH:MM". */
export const utcMsToLocal = (utcMs, timezone) => wallText(utcMs + zoneOffsetSeconds(timezone, utcMs) * 1000);

const payloadOffsetSeconds = (payload) => {
  const seconds = payload?.response?.utc_offset_seconds;
  if (!Number.isFinite(seconds)) throw new Error('raw weather day has no utc_offset_seconds; its hours cannot be placed');
  return seconds;
};
/** The date a raw day (or one asked for at the same time) files this instant under. */
export const rawDateOf = (payload, utcMs) => wallText(utcMs + payloadOffsetSeconds(payload) * 1000).slice(0, 10);
/** Every hour of a raw day by its true instant: Map of UTC ms -> index into response.hourly. */
export const hoursByUtc = (payload) => {
  const offsetMs = payloadOffsetSeconds(payload) * 1000;
  return new Map((payload.response.hourly?.time ?? []).map((time, index) => [wallMs(time) - offsetMs, index]));
};

/**
 * Raw days covering a list of instants. A raw day is 24 hours of ITS offset, so an
 * instant near the track's midnight can sit in the day before or after; that day is
 * then loaded too.
 *
 * @param {number[]} stamps UTC ms, whole hours
 * @param {string} timezone the track's
 * @param {(date: string) => Promise<{rawPath, payload, complete}>} loadDay
 * @returns {Promise<{hours: Map<number, {payload: object, index: number, rawPath: string}>, days: Array<{date, rawPath, payload}>, unfinishedDays: string[], missing: number[]}>}
 */
export const loadHours = async ({ stamps, timezone, loadDay }) => {
  const hours = new Map();
  const days = [];
  const unfinishedDays = [];
  const asked = new Set();
  const load = async (date) => {
    if (asked.has(date)) return;
    asked.add(date);
    const { rawPath, payload, complete } = await loadDay(date);
    if (!complete) {
      unfinishedDays.push(date);
      return;
    }
    days.push({ date, rawPath, payload });
    for (const [utcMs, index] of hoursByUtc(payload)) if (!hours.has(utcMs)) hours.set(utcMs, { payload, index, rawPath });
  };
  for (const date of [...new Set(stamps.map((t) => utcMsToLocal(t, timezone).slice(0, 10)))].sort()) await load(date);
  for (const t of stamps) {
    if (hours.has(t) || unfinishedDays.length) continue;
    for (const date of [...new Set(days.map((day) => rawDateOf(day.payload, t)))].sort()) await load(date);
  }
  return { hours, days, unfinishedDays, missing: stamps.filter((t) => !hours.has(t)) };
};

/**
 * Why a record built from raw days cannot be trusted to the hour; empty when it can.
 * A raw day must carry the track's true offset at the instant, or the value kept for
 * that instant must be the one found by converting through the raw day's offset.
 *
 * @param {Array<{time: string, values: object}>} kept the record's hours, track wall clock
 * @param {object[]} payloads the raw days the record names
 */
export const clockFaults = ({ kept, payloads, timezone }) => {
  const byUtc = payloads.map((payload) => ({ payload, hours: hoursByUtc(payload) }));
  const faults = [];
  for (const { time, values } of kept) {
    const utcMs = localToUtcMs(time, timezone);
    const source = byUtc.find(({ hours }) => hours.has(utcMs));
    if (!source) {
      faults.push(`${time}: no raw hour for this instant`);
      continue;
    }
    const index = source.hours.get(utcMs);
    const wrong = Object.keys(values).filter((key) => (source.payload.response.hourly[key]?.[index] ?? null) !== values[key]);
    if (!wrong.length) continue;
    const off = (source.payload.response.utc_offset_seconds - zoneOffsetSeconds(timezone, utcMs)) / 3600;
    faults.push(`${time}: ${wrong.join(', ')} not the value at this instant${off ? ` (raw day's offset is ${off > 0 ? '+' : ''}${off} h off the track's clock and was not converted)` : ''}`);
  }
  return faults;
};

const readCached = async (paths) => {
  for (const path of paths) {
    try {
      const payload = JSON.parse(await readFile(path, 'utf8'));
      if (archiveDayIsComplete(payload)) return { rawPath: path, payload, complete: true };
    } catch {
      // Next candidate, then fetch.
    }
  }
  return null;
};

/**
 * @param {string[]} cachePaths candidates, first complete one wins
 * @param {string} writePath where a newly fetched complete day is cached
 * @param {boolean} refresh ask again even when a complete day is cached
 * @param {() => Promise<object>} request fetches and returns the payload to cache
 * @param {object} report counts cacheHits, fetched and notReady
 */
export const loadArchiveDay = async ({ cachePaths, writePath, refresh, request, report }) => {
  const cached = await readCached(cachePaths);
  if (cached && !refresh) {
    report.cacheHits += 1;
    return cached;
  }
  const payload = await request();
  report.fetched += 1;
  if (archiveDayIsComplete(payload)) {
    await mkdir(dirname(writePath), { recursive: true });
    await writeFile(writePath, `${JSON.stringify(payload, null, 2)}\n`);
    return { rawPath: writePath, payload, complete: true };
  }
  if (cached) return cached;
  report.notReady += 1;
  return { rawPath: null, payload, complete: false };
};
