/**
 * Where session weather comes from, and how it is asked for. The URLs are the
 * same requests analysis/performance-throughlines/scripts/08_weather_minute.py
 * made for 2024-2026, so a live 2027 session is built from the same sources.
 *
 *   IEM METAR       mesonet.agron.iastate.edu asos.py, report types 1, 3, 4: the
 *                   MADIS five-minute HFMETAR plus routine and special METARs.
 *                   Real time; measured lag from observation to availability
 *                   about 11 minutes (2026-12-04, SPG). HFMETAR carries whole
 *                   degrees C; routine reports carry the 0.1 C remark group.
 *   IEM one-minute  asos1min.py, NOAA NCEI's ASOS one-minute archive. Not real
 *                   time: NCEI publishes it monthly (about two weeks after the
 *                   month at SPG in 2026), with whole-weekend gaps at some
 *                   stations. The post-race job re-fetches it on a ladder.
 *   HRRR live       api.open-meteo.com forecast API, models=gfs_hrrr, the
 *                   15-minute output; refreshed every 15 minutes while recording.
 *   HRRR archive    historical-forecast-api.open-meteo.com, the same request 08
 *                   made; the post-race job uses it for the final file.
 */

export const USER_AGENT = 'BryceCast session weather (non-commercial fan site; github.com/riddlejack/brycecast)';

import { OPEN_METEO_HOURLY, OPEN_METEO_M15, OPEN_METEO_MODEL } from './weather-minute-core.mjs';

const isoUtcMinute = (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`;

export const iemMetarUrl = (station, startMs, endMs) => {
  const params = new URLSearchParams({
    station,
    data: 'all',
    sts: isoUtcMinute(startMs),
    ets: isoUtcMinute(endMs),
    tz: 'UTC',
    format: 'onlycomma',
    latlon: 'yes',
    elev: 'yes',
    missing: 'M',
    trace: 'T',
    direct: 'no',
    report_type: '1,3,4'
  });
  return `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?${params}`;
};

export const IEM_1MIN_VARS = ['tmpf', 'dwpf', 'sknt', 'drct', 'gust_drct', 'gust_sknt', 'vis1_coeff', 'vis1_nd', 'vis2_coeff', 'vis2_nd', 'vis3_coeff', 'vis3_nd', 'ptype', 'precip', 'pres1', 'pres2', 'pres3'];

export const iemAsos1minUrl = (station, startMs, endMs) => {
  const params = new URLSearchParams({
    station,
    vars: IEM_1MIN_VARS.join(','),
    sts: isoUtcMinute(startMs),
    ets: isoUtcMinute(endMs),
    sample: '1min',
    what: 'download',
    tz: 'UTC',
    delim: 'comma',
    gis: 'yes'
  });
  return `https://mesonet.agron.iastate.edu/cgi-bin/request/asos1min.py?${params}`;
};

const openMeteoParams = (venue, startDate, endDate) =>
  new URLSearchParams({
    latitude: venue.latitude.toFixed(4),
    longitude: venue.longitude.toFixed(4),
    start_date: startDate,
    end_date: endDate,
    minutely_15: OPEN_METEO_M15.join(','),
    hourly: OPEN_METEO_HOURLY.join(','),
    models: OPEN_METEO_MODEL,
    timezone: 'GMT',
    wind_speed_unit: 'kmh',
    temperature_unit: 'celsius',
    precipitation_unit: 'mm'
  });

/** Live HRRR: the forecast API holds the current run plus the past days. */
export const openMeteoForecastUrl = (venue, startDate, endDate) => `https://api.open-meteo.com/v1/forecast?${openMeteoParams(venue, startDate, endDate)}`;

/** Archived HRRR, exactly as 08 requested it. */
export const openMeteoHistoricalUrl = (venue, startDate, endDate) => `https://historical-forecast-api.open-meteo.com/v1/forecast?${openMeteoParams(venue, startDate, endDate)}`;

/**
 * Fetch text with a timeout and the project's user agent (no personal details).
 * Returns { ok, status, text, latencyMs, error }. Never throws.
 */
export const fetchText = async (url, { timeoutMs = 30_000, fetchImpl = globalThis.fetch, now = Date.now } = {}) => {
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/csv, application/json, */*' }, signal: controller.signal });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text, latencyMs: now() - started, error: response.ok ? null : `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, status: null, text: null, latencyMs: now() - started, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
};

/** An IEM response that is a CSV with a header row (IEM answers some errors with 200 and a message). */
export const looksLikeIemCsv = (text, firstColumn = 'station') => typeof text === 'string' && text.startsWith(`${firstColumn},`);

/** An Open-Meteo response with 15-minute data. */
export const looksLikeOpenMeteo = (text) => {
  try {
    const payload = JSON.parse(text);
    return Array.isArray(payload?.minutely_15?.time) && payload.minutely_15.time.length > 0;
  } catch {
    return false;
  }
};
