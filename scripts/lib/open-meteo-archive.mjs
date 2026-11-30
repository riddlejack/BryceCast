/**
 * One day of the Open-Meteo historical archive, read cache first.
 *
 * The archive trails real time: for several days after a race it can answer with an
 * error, with null hours, or with only part of the day. A cached day is never asked
 * for again, so only a finished day may be cached, and a finished day is never
 * replaced by an unfinished answer. Callers treat an unfinished day as "not published
 * yet", never as clear, dry or calm.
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
