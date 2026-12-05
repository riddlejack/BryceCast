/**
 * Minute-by-minute session weather: the pure half.
 *
 * This is the live counterpart of
 * analysis/performance-throughlines/scripts/08_weather_minute.py, which built
 * the 2024-2026 minute weather. Every rule here is that script's rule, ported so
 * a session recorded live from 2027 on ends with the same minute file:
 *
 *   tiers        measured_trackside > measured_airport_1min >
 *                measured_airport_metar_interp > modeled_nwp, per variable
 *   airports     nearest station first, then the second: one location before a
 *                finer resolution, so the series never hops between airports
 *   METAR        temperature, dew point and pressure interpolated only between
 *                reports <= 20 min apart; wind and weather from the nearest
 *                report within 5 min (a tie goes to the later report)
 *   held values  30 identical consecutive trackside minutes are a held value,
 *                for the station tuple and for each sensor separately
 *   HRRR         15-minute values to the minute: instantaneous fields linear,
 *                radiation centred on its interval, precipitation spread
 *   track temp   median of the live sensors where they exist; otherwise the
 *                asphalt surface energy-balance model, venue-adjusted
 *
 * Nothing here reads a clock, a file or the network. The recorder
 * (weather-recorder.mjs) and the post-race job (weather-minute-postrace.mjs)
 * supply the raw responses; this module turns them into minute rows.
 */

export const WEATHER_MINUTE_SCHEMA = 'brycecast.weather-minute.v1';

export const RULES = Object.freeze({
  staleRunMin: 30,
  metarMaxGapMin: 20,
  metarNearestMin: 5,
  airportFillLimitMin: 10,
  exactBeforeMin: 60,
  exactAfterMin: 180,
  daytimeLocalHours: [7, 19],
  modelSpinupDays: 2,
  weekendGapDays: 3,
  sensorValidC: [0, 80],
  secondStationMaxKm: 60,
  representativeKm: 20,
  representativeDzM: 100
});

const MINUTE_MS = 60_000;
const KELVIN = 273.15;
const SIGMA = 5.670374419e-8;
const INHG_HPA = 33.8639;
const KT_KPH = 1.852;

/** Asphalt parameters, unchanged from 08 (literature ranges, not fitted). */
export const MODEL = Object.freeze({
  albedo: 0.1,
  emissivity: 0.93,
  k: 1.3,
  rho: 2300.0,
  c: 900.0,
  depth: 1.0,
  dz: 0.01,
  dt: 60.0,
  windRefHeight: 2.0
});
export const MODEL_OUTPUT_DEPTHS_CM = [0, 1, 2, 3];
/** The timing feed's sensors behave like the model 1 cm below the skin (08, chosen on 2024, 2025 held out). */
export const SENSOR_EQUIVALENT_DEPTH_CM = 1;

export const AIRPORT_COLS = ['airTempC', 'dewPointC', 'windKph', 'windDirDeg', 'gustKph', 'precipMm', 'precipType', 'vis1Coeff', 'stationPressureHpa'];

export const TIER_BY_KIND = {
  '1min': 'measured_airport_1min',
  metar: 'measured_airport_metar_interp'
};

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

export const minuteOf = (ms) => Math.floor(ms / MINUTE_MS);
export const msOfMinute = (minute) => minute * MINUTE_MS;
export const isoMinute = (minute) => `${new Date(minute * MINUTE_MS).toISOString().slice(0, 16)}Z`;
export const minuteOfIso = (text) => {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) ? minuteOf(ms) : null;
};

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const num = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '' || text === 'M' || text === 'NaN' || text === 'nan') return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
};
export const fToC = (f) => (finite(f) ? (f - 32.0) / 1.8 : null);
export const satVpHpa = (tc) => 6.1094 * Math.exp((17.625 * tc) / (tc + 243.04));
export const rhFromDew = (tc, tdc) => {
  if (!finite(tc) || !finite(tdc)) return null;
  return Math.min(100, Math.max(0, (100.0 * satVpHpa(tdc)) / satVpHpa(tc)));
};
export const round = (value, digits = 2) => {
  if (!finite(value)) return null;
  const scale = 10 ** digits;
  // Half away from zero, like the CSV writer's rounding of a float64 in 08.
  return Math.round(value * scale + (value >= 0 ? 1e-9 : -1e-9)) / scale;
};
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
export const haversineKm = (lat1, lon1, lat2, lon2) => {
  const r = 6371.0088;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
};

// ---------------------------------------------------------------------------
// Time zones (no library: Intl gives the offset at an instant)
// ---------------------------------------------------------------------------

const formatterCache = new Map();
const zoneParts = (ms, timeZone) => {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    formatterCache.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return { y: Number(parts.year), mo: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), mi: Number(parts.minute) };
};

/** Local wall clock "YYYY-MM-DDTHH:MM" at a UTC minute. */
export const localIsoOfMinute = (minute, timeZone) => {
  const p = zoneParts(minute * MINUTE_MS, timeZone);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
};

/** UTC minute of a local wall-clock time. A nonexistent or ambiguous local time
 *  (DST) returns null, as 08's tz_localize(ambiguous=NaT, nonexistent=NaT) does. */
export const utcMinuteOfLocal = (localIso, timeZone) => {
  const m = String(localIso).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const naiveMinute = Date.UTC(y, mo - 1, d, h, mi) / MINUTE_MS;
  const hits = [];
  for (const offsetH of [-14, -13, -12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]) {
    const candidate = naiveMinute - offsetH * 60;
    const p = zoneParts(candidate * MINUTE_MS, timeZone);
    if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi) hits.push(candidate);
  }
  const unique = [...new Set(hits)];
  return unique.length === 1 ? unique[0] : null;
};

const addDaysIso = (dateIso, days) => {
  const ms = Date.parse(`${dateIso}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
};
export const localDateOfMinute = (minute, timeZone) => localIsoOfMinute(minute, timeZone).slice(0, 10);

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

export const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const body = String(text ?? '');
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...data] = rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
  if (!header) return [];
  return data.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ''])));
};

// ---------------------------------------------------------------------------
// Airport: IEM METAR archive (MADIS 5-minute HFMETAR + routine + special)
// ---------------------------------------------------------------------------

const T_GROUP = /\sT([01])(\d{3})([01])(\d{3})/;

/**
 * One station's METAR CSV (IEM asos.py, format=onlycomma) to reports. Same
 * reading as 08's parse_metar: the remark T-group's 0.1 C where present, the
 * altimeter setting taken back to station pressure at the station's elevation,
 * the same range checks, and the most complete report kept when two share a
 * minute.
 */
export const parseIemMetarCsv = (text, { elevationM }) => {
  const parsed = [];
  parseCsv(text).forEach((row, order) => {
    const minute = minuteOfIso(row.valid);
    if (minute === null) return;
    const metar = String(row.metar ?? '');
    const tg = metar.match(T_GROUP);
    let airC = tg ? (tg[1] === '1' ? -1 : 1) * (Number(tg[2]) / 10) : null;
    let dewC = tg ? (tg[3] === '1' ? -1 : 1) * (Number(tg[4]) / 10) : null;
    if (!finite(airC)) airC = fToC(num(row.tmpf));
    if (!finite(dewC)) dewC = fToC(num(row.dwpf));
    const sknt = num(row.sknt);
    const gust = num(row.gust);
    const alti = num(row.alti);
    const report = {
      minute,
      airC: finite(airC) ? airC : null,
      dewC: finite(dewC) ? dewC : null,
      windKph: finite(sknt) ? sknt * KT_KPH : null,
      windDirDeg: num(row.drct),
      gustKph: finite(gust) ? gust * KT_KPH : null,
      stationPressureHpa: finite(alti) ? alti * INHG_HPA * ((288.0 - 0.0065 * elevationM) / 288.0) ** 5.2561 : null,
      wx: row.wxcodes && row.wxcodes !== 'M' ? String(row.wxcodes) : '',
      metar,
      order
    };
    if (report.airC !== null && !(report.airC >= -45 && report.airC <= 50)) report.airC = null;
    if (report.dewC !== null && report.airC !== null && report.dewC > report.airC + 0.6) report.dewC = null;
    // 08 compares against NaN air too: NaN > x is false, so a dew point stays when air is missing.
    parsed.push(report);
  });
  const completeness = (r) => [r.airC, r.windKph, r.stationPressureHpa].filter((v) => v !== null).length;
  parsed.sort((a, b) => a.minute - b.minute || completeness(b) - completeness(a) || a.order - b.order);
  const out = [];
  for (const report of parsed) if (!out.length || out.at(-1).minute !== report.minute) out.push(report);
  return out.map(({ order, ...rest }) => rest);
};

/** Union of several fetches of one station: the latest fetch wins a minute (a
 *  corrected report replaces the original). Input: [{fetchedAtMs, reports}]. */
export const mergeMetarFetches = (fetches) => {
  const byMinute = new Map();
  for (const fetch of [...fetches].sort((a, b) => a.fetchedAtMs - b.fetchedAtMs)) {
    for (const report of fetch.reports) byMinute.set(report.minute, report);
  }
  return [...byMinute.values()].sort((a, b) => a.minute - b.minute);
};

const PRECIP_WX = /RA|DZ|SN|TS|UP|PL|GR|GS/;

/**
 * METAR reports onto the minute grid (08's metar_to_minutes). Temperature, dew
 * point and pressure: linear between two reports no more than 20 min apart,
 * exact report minutes always kept. Wind, gust and present weather: the nearest
 * report within 5 min. Precipitation amount is never taken from a METAR (an
 * hourly accumulation, not a per-minute amount).
 */
export const metarToMinutes = (reports, grid, { maxGapMin = RULES.metarMaxGapMin, nearestMin = RULES.metarNearestMin } = {}) => {
  const n = grid.length;
  const out = Object.fromEntries(AIRPORT_COLS.map((col) => [col, new Array(n).fill(null)]));
  out.reportMinute = new Array(n).fill(null);
  if (!reports.length) return out;
  for (const [col, key] of [['airTempC', 'airC'], ['dewPointC', 'dewC'], ['stationPressureHpa', 'stationPressureHpa']]) {
    const pts = reports.filter((r) => r[key] !== null).map((r) => [r.minute, r[key]]);
    if (!pts.length) continue;
    let j = 0;
    for (let i = 0; i < n; i += 1) {
      const m = grid[i];
      while (j < pts.length && pts[j][0] < m) j += 1;
      if (j < pts.length && pts[j][0] === m) {
        out[col][i] = pts[j][1];
        continue;
      }
      if (j === 0 || j >= pts.length) continue;
      const [t0, v0] = pts[j - 1];
      const [t1, v1] = pts[j];
      if (t1 - t0 > maxGapMin) continue;
      out[col][i] = v0 + ((v1 - v0) * (m - t0)) / (t1 - t0);
    }
  }
  let k = 0;
  for (let i = 0; i < n; i += 1) {
    const m = grid[i];
    while (k + 1 < reports.length && reports[k + 1].minute <= m) k += 1;
    // candidates: reports[k] (<= m) and reports[k+1] (> m); a tie goes to the later report
    let best = null;
    for (const candidate of [reports[k], reports[k + 1]]) {
      if (!candidate) continue;
      const distance = Math.abs(candidate.minute - m);
      if (distance > nearestMin) continue;
      if (!best || distance < Math.abs(best.minute - m) || (distance === Math.abs(best.minute - m) && candidate.minute > best.minute)) best = candidate;
    }
    if (!best) continue;
    out.windKph[i] = best.windKph;
    out.windDirDeg[i] = best.windDirDeg;
    out.gustKph[i] = best.gustKph;
    out.precipType[i] = PRECIP_WX.test(best.wx ?? '') ? best.wx : null;
    out.reportMinute[i] = best.minute;
  }
  return out;
};

// ---------------------------------------------------------------------------
// Airport: NOAA ASOS one-minute (NCEI, via IEM asos1min.py)
// ---------------------------------------------------------------------------

/** 08's parse_iem: whole-F temperatures, 2-minute mean wind, 5-second gust,
 *  1-minute precipitation, the median of three station-pressure sensors, with
 *  out-of-range values set missing rather than clipped. */
export const parseIemAsos1minCsv = (text) => {
  const out = new Map();
  for (const row of parseCsv(text)) {
    const minute = minuteOfIso(row['valid(UTC)']);
    if (minute === null || out.has(minute)) continue;
    const pressures = ['pres1', 'pres2', 'pres3'].map((key) => num(row[key])).filter(finite).map((v) => v * INHG_HPA);
    const rec = {
      airTempC: fToC(num(row.tmpf)),
      dewPointC: fToC(num(row.dwpf)),
      windKph: finite(num(row.sknt)) ? num(row.sknt) * KT_KPH : null,
      windDirDeg: num(row.drct),
      gustKph: finite(num(row.gust_sknt)) ? num(row.gust_sknt) * KT_KPH : null,
      precipMm: finite(num(row.precip)) ? num(row.precip) * 25.4 : null,
      precipType: row.ptype && row.ptype !== 'M' ? String(row.ptype) : null,
      vis1Coeff: num(row.vis1_coeff),
      stationPressureHpa: pressures.length ? median(pressures) : null
    };
    if (rec.airTempC !== null && !(rec.airTempC >= -45 && rec.airTempC <= 50)) rec.airTempC = null;
    if (rec.dewPointC !== null && (!(rec.dewPointC >= -60 && rec.dewPointC <= 35) || (rec.airTempC !== null && rec.dewPointC > rec.airTempC + 0.6))) rec.dewPointC = null;
    if (rec.windKph !== null && !(rec.windKph >= 0 && rec.windKph <= 200)) rec.windKph = null;
    if (rec.gustKph !== null && !(rec.gustKph >= 0 && rec.gustKph <= 250)) rec.gustKph = null;
    if (rec.windDirDeg !== null && !(rec.windDirDeg >= 0 && rec.windDirDeg <= 360)) rec.windDirDeg = null;
    if (rec.stationPressureHpa !== null && !(rec.stationPressureHpa >= 700 && rec.stationPressureHpa <= 1100)) rec.stationPressureHpa = null;
    if (rec.precipMm !== null && !(rec.precipMm >= 0 && rec.precipMm <= 50)) rec.precipMm = null;
    out.set(minute, rec);
  }
  return out;
};

const oneMinToGrid = (oneMin, grid) => {
  const out = Object.fromEntries(AIRPORT_COLS.map((col) => [col, new Array(grid.length).fill(null)]));
  if (!oneMin) return out;
  grid.forEach((m, i) => {
    const rec = oneMin.get(m);
    if (!rec) return;
    for (const col of AIRPORT_COLS) out[col][i] = rec[col] ?? null;
  });
  return out;
};

// ---------------------------------------------------------------------------
// HRRR via Open-Meteo (minutely_15 + hourly cloud)
// ---------------------------------------------------------------------------

export const OPEN_METEO_M15 = [
  'temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'rain',
  'shortwave_radiation', 'direct_radiation', 'diffuse_radiation', 'direct_normal_irradiance',
  'terrestrial_radiation', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'
];
export const OPEN_METEO_HOURLY = ['cloud_cover', 'cloud_cover_low', 'surface_pressure', 'pressure_msl', 'shortwave_radiation'];
export const OPEN_METEO_MODEL = 'gfs_hrrr';

export const parseOpenMeteo = (json) => {
  const payload = typeof json === 'string' ? JSON.parse(json) : json;
  const series = (block) => {
    if (!block?.time) return { times: [], fields: {} };
    const times = block.time.map((t) => minuteOfIso(t));
    const fields = {};
    for (const [key, values] of Object.entries(block)) {
      if (key === 'time' || !Array.isArray(values)) continue;
      fields[key] = values.map((v) => (finite(v) ? v : null));
    }
    return { times, fields };
  };
  return { q: series(payload.minutely_15), hh: series(payload.hourly), elevation: payload.elevation ?? null };
};

/** Linear interpolation inside the known points only (pandas interpolate("time", limit_area="inside")). */
const interpInside = (times, values, grid) => {
  const pts = [];
  times.forEach((t, i) => {
    if (finite(t) && finite(values?.[i])) pts.push([t, values[i]]);
  });
  pts.sort((a, b) => a[0] - b[0]);
  const out = new Array(grid.length).fill(null);
  if (!pts.length) return out;
  let j = 0;
  grid.forEach((m, i) => {
    while (j < pts.length && pts[j][0] < m) j += 1;
    if (j < pts.length && pts[j][0] === m) out[i] = pts[j][1];
    else if (j > 0 && j < pts.length) {
      const [t0, v0] = pts[j - 1];
      const [t1, v1] = pts[j];
      out[i] = v0 + ((v1 - v0) * (m - t0)) / (t1 - t0);
    }
  });
  return out;
};

/** 08's om_to_minutes. */
export const hrrrToMinutes = (om, grid) => {
  const n = grid.length;
  const empty = () => new Array(n).fill(null);
  const out = {
    omAirTempC: empty(), omRhPct: empty(), omDewPointC: empty(), omWindKph: empty(), omGustKph: empty(),
    omWindDirDeg: empty(), swRadWm2: empty(), directRadWm2: empty(), diffuseRadWm2: empty(), dniWm2: empty(),
    toaRadWm2: empty(), omPrecipMm: empty(), omCloudCoverPct: empty(), omCloudLowPct: empty()
  };
  if (!om) return out;
  const { q, hh } = om;
  const inst = { temperature_2m: 'omAirTempC', relative_humidity_2m: 'omRhPct', dew_point_2m: 'omDewPointC', wind_speed_10m: 'omWindKph', wind_gusts_10m: 'omGustKph' };
  for (const [key, name] of Object.entries(inst)) if (q.fields[key]) out[name] = interpInside(q.times, q.fields[key], grid);
  const spd = q.fields.wind_speed_10m ?? [];
  const dir = q.fields.wind_direction_10m ?? [];
  const u = q.times.map((_, i) => (finite(spd[i]) && finite(dir[i]) ? -Math.sin((dir[i] * Math.PI) / 180) * spd[i] : null));
  const v = q.times.map((_, i) => (finite(spd[i]) && finite(dir[i]) ? -Math.cos((dir[i] * Math.PI) / 180) * spd[i] : null));
  const ui = interpInside(q.times, u, grid);
  const vi = interpInside(q.times, v, grid);
  out.omWindDirDeg = ui.map((uu, i) => {
    const vv = vi[i];
    if (!finite(uu) || !finite(vv) || Math.hypot(uu, vv) <= 0.1) return null;
    return (((Math.atan2(-uu, -vv) * 180) / Math.PI) % 360 + 360) % 360;
  });
  const rad = { shortwave_radiation: 'swRadWm2', direct_radiation: 'directRadWm2', diffuse_radiation: 'diffuseRadWm2', direct_normal_irradiance: 'dniWm2', terrestrial_radiation: 'toaRadWm2' };
  const centred = q.times.map((t) => t - 7.5);
  for (const [key, name] of Object.entries(rad)) {
    if (!q.fields[key]) continue;
    out[name] = interpInside(centred, q.fields[key], grid).map((value) => (value === null ? null : Math.max(0, value)));
  }
  const precip = q.fields.precipitation ?? [];
  const index = new Map(grid.map((m, i) => [m, i]));
  q.times.forEach((t, k) => {
    const value = precip[k];
    if (!finite(value)) return;
    for (let m = t - 14; m <= t; m += 1) {
      const i = index.get(m);
      if (i !== undefined) out.omPrecipMm[i] = value / 15.0;
    }
  });
  if (hh.fields.cloud_cover) out.omCloudCoverPct = interpInside(hh.times, hh.fields.cloud_cover, grid);
  if (hh.fields.cloud_cover_low) out.omCloudLowPct = interpInside(hh.times, hh.fields.cloud_cover_low, grid);
  return out;
};

// ---------------------------------------------------------------------------
// Trackside: the INDYCAR timing system's weather record (RaceTools `$W`)
// ---------------------------------------------------------------------------

/**
 * Decode one `$W` record (layout inferred and checked in WEATHER_MINUTE.md §1):
 * `$W ¦ N|R ¦ seq ¦ R.L ¦ time-of-day hex 1/10000 s (track-local) ¦ air F ¦ RH % ¦
 * pressure inHg*100 ¦ wind raw ¦ wind dir 0-255 ¦ n sensors ¦ n x (name, 0.01 C) ¦
 * heat index F ¦ dew point F`. Returns null for a malformed record.
 */
export const decodeTracksideWRecord = (line) => {
  const fields = String(line).replace(/\r$/, '').split('¦');
  if (!fields[0]?.startsWith('$W')) return null;
  try {
    const hex = (value) => {
      if (!/^[0-9a-fA-F]+$/.test(value ?? '')) throw new Error('not hex');
      return parseInt(value, 16);
    };
    const tod = hex(fields[4]) / 1e4;
    const n = hex(fields[10]);
    const sensors = {};
    for (let i = 0; i < n; i += 1) sensors[fields[11 + 2 * i]] = hex(fields[12 + 2 * i]) / 100.0;
    const tail = fields.slice(11 + 2 * n).filter(Boolean).map(hex);
    return {
      todSeconds: tod,
      airF: hex(fields[5]),
      rh: hex(fields[6]),
      baroInHg: hex(fields[7]) / 100.0,
      wsRaw: hex(fields[8]),
      wdRaw: hex(fields[9]),
      sensors,
      hiF: tail.length > 0 ? tail[0] : null,
      dpF: tail.length > 1 ? tail[1] : null
    };
  } catch {
    return null;
  }
};

/** Encode the inverse (fixtures and replays only). */
export const encodeTracksideWRecord = ({ seq = 0, todSeconds, airF, rh, baroInHg, wsRaw, wdRaw, sensors = {}, hiF = null, dpF = null }) => {
  const hex = (value) => Math.round(value).toString(16).toUpperCase();
  const names = Object.keys(sensors);
  const parts = ['$W', 'R', hex(seq), 'R.L', hex(todSeconds * 1e4), hex(airF), hex(rh), hex(baroInHg * 100), hex(wsRaw), hex(wdRaw), hex(names.length)];
  for (const name of names) parts.push(name, hex(sensors[name] * 100));
  if (hiF !== null) parts.push(hex(hiF));
  if (dpF !== null) parts.push(hex(dpF));
  return parts.join('¦');
};

/**
 * 08's mark_stale. Records (one capture stream, any order) carry `minute`; a run
 * of `staleRunMin` identical minutes of the station tuple (air, RH, pressure,
 * wind, direction) marks the whole run held, and each sensor is tested the same
 * way on its own. Live, a run becomes held the minute it reaches 30, and the 29
 * minutes before it are re-marked then: the recorder rewrites those rows.
 */
export const markHeldTrackside = (records, { staleRunMin = RULES.staleRunMin } = {}) => {
  const recs = [...records].sort((a, b) => a.minute - b.minute).map((r) => ({ ...r, sensors: { ...r.sensors } }));
  const n = recs.length;
  const key = recs.map((r) => JSON.stringify([r.airF, r.rh, r.baroInHg, r.wsRaw, r.wdRaw]));
  const stale = new Array(n).fill(false);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && key[j + 1] === key[i]) j += 1;
    if (j - i + 1 >= staleRunMin) for (let k = i; k <= j; k += 1) stale[k] = true;
    i = j + 1;
  }
  recs.forEach((r, i) => {
    r.stationStale = stale[i];
    r.sensorsStale = new Set();
  });
  const names = [...new Set(recs.flatMap((r) => Object.keys(r.sensors)))].sort();
  for (const name of names) {
    const vals = recs.map((r) => (Object.prototype.hasOwnProperty.call(r.sensors, name) ? r.sensors[name] : undefined));
    for (let i = 0; i < n; ) {
      if (vals[i] === undefined) {
        i += 1;
        continue;
      }
      let j = i;
      while (j + 1 < n && vals[j + 1] === vals[i]) j += 1;
      if (j - i + 1 >= staleRunMin) for (let k = i; k <= j; k += 1) recs[k].sensorsStale.add(name);
      i = j + 1;
    }
  }
  return recs;
};

/** Held-marked records to per-minute trackside values (08's per-record row). */
export const tracksideMinutes = (heldRecords, { sensorValid = RULES.sensorValidC } = {}) => {
  const out = new Map();
  for (const r of heldRecords) {
    const live = Object.entries(r.sensors).filter(([name, v]) => !r.sensorsStale.has(name) && v > sensorValid[0] && v < sensorValid[1]);
    const values = live.map(([, v]) => v);
    const row = {
      minute: r.minute,
      stationStale: r.stationStale,
      airC: r.stationStale ? null : fToC(r.airF),
      rhPct: r.stationStale ? null : r.rh,
      dewC: r.stationStale ? null : fToC(r.dpF),
      stationPressureHpa: r.stationStale ? null : r.baroInHg * INHG_HPA,
      nSensors: Object.keys(r.sensors).length,
      nLive: values.length,
      liveSensors: Object.fromEntries(live.sort(([a], [b]) => a.localeCompare(b))),
      trackMedC: values.length ? median(values) : null,
      trackMinC: values.length ? Math.min(...values) : null,
      trackMaxC: values.length ? Math.max(...values) : null,
      source: r.source ?? null
    };
    const prior = out.get(r.minute);
    // one record per minute: a live station tuple first, then the most live sensors
    if (!prior || (prior.stationStale && !row.stationStale) || (prior.stationStale === row.stationStale && row.nLive > prior.nLive)) out.set(r.minute, row);
  }
  return out;
};

/**
 * Does a Race Control timing payload carry trackside weather? The 2026 feed
 * (`timingscoring-ris.json`) does not: `timing_results` holds `heartbeat` and
 * `Item` only, and no heartbeat key names weather (checked against all five
 * 2026 captures and a live fetch on 2026-12-04). If INDYCAR ever adds it, this
 * finds it: a `$W` string anywhere in the payload is decoded (the format 08
 * validated); any other weather-looking key is reported but not used, because
 * its units would be unvalidated.
 */
export const detectTracksideWeather = (payload) => {
  const wRecords = [];
  const weatherKeys = [];
  const walk = (value, path, depth) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value.startsWith('$W')) {
        const decoded = decodeTracksideWRecord(value);
        if (decoded) wRecords.push(decoded);
      }
      return;
    }
    if (Array.isArray(value)) {
      // Item rows are cars; a weather record would not sit inside one.
      if (path.endsWith('.Item')) return;
      value.slice(0, 50).forEach((entry, index) => walk(entry, `${path}[${index}]`, depth + 1));
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (/weather|track_?temp|air_?temp|ambient|humid|baro|surface_?temp/i.test(key)) weatherKeys.push(`${path}.${key}`);
        walk(child, `${path}.${key}`, depth + 1);
      }
    }
  };
  walk(payload, '$', 0);
  return { present: wRecords.length > 0 || weatherKeys.length > 0, decodable: wRecords.length > 0, wRecords, weatherKeys };
};

// ---------------------------------------------------------------------------
// Track-surface model (08's run_surface_model)
// ---------------------------------------------------------------------------

const vehrencampH = (tsK, taK, u) => {
  const tm = 0.5 * (tsK + taK);
  return 698.24 * (0.00144 * tm ** 0.3 * Math.max(u, 0.0) ** 0.7 + 0.00097 * Math.abs(tsK - taK) ** 0.3);
};

const skyEmissivity = (taC, tdC, cloudFrac) => {
  const e = satVpHpa(tdC);
  const epsClr = 1.24 * (e / (taC + KELVIN)) ** (1.0 / 7.0);
  const c = Math.min(1, Math.max(0, finite(cloudFrac) ? cloudFrac : 0));
  return Math.min(1.0, Math.max(0.5, c + (1 - c) * epsClr));
};

/**
 * 1-D implicit conduction through an asphalt half-space with a linearized
 * surface energy balance, one 60 s step per minute. `forcing` holds equal-length
 * arrays airC, dewC, windKph (10 m), swWm2, cloudFrac, with no gaps. Returns one
 * array per MODEL_OUTPUT_DEPTHS_CM.
 */
export const runSurfaceModel = (forcing, p = MODEL) => {
  const nNodes = Math.round(p.depth / p.dz) + 1;
  const { dz } = p;
  const dt = p.dt;
  const { k } = p;
  const C = p.rho * p.c;
  const len = forcing.airC.length;
  const outputs = MODEL_OUTPUT_DEPTHS_CM.map(() => new Float64Array(len));
  if (!len) return outputs.map((a) => Array.from(a));
  const u2Factor = p.windRefHeight === 2.0 ? 4.87 / Math.log(67.8 * 10.0 - 5.42) : 1;
  let sum = 0;
  for (const value of forcing.airC) sum += value;
  const tDeep = sum / len + KELVIN;
  let T = new Float64Array(nNodes).fill(tDeep);
  T[0] = forcing.airC[0] + KELVIN + 2.0;
  const nodes = MODEL_OUTPUT_DEPTHS_CM.map((d) => Math.round(d / 100.0 / dz));
  const a = p.albedo;
  const eps = p.emissivity;
  const r = (k * dt) / (C * dz * dz);
  const cs = (C * dz) / 2.0;
  // Tridiagonal: lower[i] = A[i][i-1], diag[i], upper[i] = A[i][i+1]
  const lower = new Float64Array(nNodes);
  const diag = new Float64Array(nNodes);
  const upper = new Float64Array(nNodes);
  for (let i = 1; i < nNodes - 1; i += 1) {
    lower[i] = -r;
    diag[i] = 1 + 2 * r;
    upper[i] = -r;
  }
  diag[nNodes - 1] = 1.0;
  lower[nNodes - 1] = 0.0;
  upper[0] = -k / dz;
  const cp = new Float64Array(nNodes);
  const dp = new Float64Array(nNodes);
  const rhs = new Float64Array(nNodes);
  for (let step = 0; step < len; step += 1) {
    const taK = forcing.airC[step] + KELVIN;
    const ts = T[0];
    const u = (forcing.windKph[step] / 3.6) * u2Factor;
    const h = vehrencampH(ts, taK, u);
    const epsSky = skyEmissivity(forcing.airC[step], forcing.dewC[step], forcing.cloudFrac[step]);
    const lwIn = eps * epsSky * SIGMA * taK ** 4;
    const q = (1 - a) * forcing.swWm2[step] + lwIn - eps * SIGMA * ts ** 4 - h * (ts - taK);
    const dq = -4 * eps * SIGMA * ts ** 3 - h;
    diag[0] = cs / dt - dq + k / dz;
    rhs.set(T);
    rhs[0] = (cs / dt) * ts + q - dq * ts;
    rhs[nNodes - 1] = tDeep;
    // Thomas algorithm
    cp[0] = upper[0] / diag[0];
    dp[0] = rhs[0] / diag[0];
    for (let i = 1; i < nNodes; i += 1) {
      const m = diag[i] - lower[i] * cp[i - 1];
      cp[i] = i < nNodes - 1 ? upper[i] / m : 0;
      dp[i] = (rhs[i] - lower[i] * dp[i - 1]) / m;
    }
    const next = new Float64Array(nNodes);
    next[nNodes - 1] = dp[nNodes - 1];
    for (let i = nNodes - 2; i >= 0; i -= 1) next[i] = dp[i] - cp[i] * next[i + 1];
    T = next;
    nodes.forEach((node, o) => {
      outputs[o][step] = T[node] - KELVIN;
    });
  }
  return outputs.map((arr) => Array.from(arr));
};

// ---------------------------------------------------------------------------
// Frames: one venue weekend on the minute grid
// ---------------------------------------------------------------------------

/**
 * The model's frame for a venue weekend (08's venue_spans): from local midnight
 * two days before the weekend's first session date to local midnight the day
 * after its last. `sessionDates` are local YYYY-MM-DD of the weekend's sessions.
 */
export const weekendFrame = (sessionDates, timeZone, { spinupDays = RULES.modelSpinupDays } = {}) => {
  const dates = [...new Set(sessionDates)].sort();
  const first = dates[0];
  const last = dates.at(-1);
  const startLocal = `${addDaysIso(first, -spinupDays)}T00:00`;
  const endLocal = `${addDaysIso(last, 1)}T00:00`;
  return {
    firstSessionDate: first,
    lastSessionDate: last,
    startLocal,
    endLocal,
    startMinute: utcMinuteOfLocal(startLocal, timeZone),
    endMinute: utcMinuteOfLocal(endLocal, timeZone)
  };
};

/** Cluster a venue's session dates into weekends (gap <= 3 days), 08's rule. */
export const clusterWeekends = (dates, { gapDays = RULES.weekendGapDays } = {}) => {
  const sorted = [...new Set(dates)].sort();
  const spans = [];
  for (const date of sorted) {
    const current = spans.at(-1);
    if (current && (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${current.at(-1)}T00:00:00Z`)) / 86_400_000 <= gapDays) current.push(date);
    else spans.push([date]);
  }
  return spans;
};

/** Is the nearest airport representative of the track (<= 20 km, <= 100 m)? */
export const airportIsRepresentative = (venue) => {
  const st0 = venue.stations?.[0];
  if (!st0 || !finite(venue.elevationM)) return false;
  return st0.distanceKm <= RULES.representativeKm && Math.abs(st0.elevationM - venue.elevationM) <= RULES.representativeDzM;
};

/** pandas Series.interpolate(limit=N, limit_area="inside") on an equally spaced grid. */
export const fillShortGaps = (values, limit) => {
  const out = [...values];
  let i = 0;
  while (i < out.length) {
    if (out[i] !== null) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < out.length && out[j] === null) j += 1;
    if (i > 0 && j < out.length) {
      const v0 = out[i - 1];
      const v1 = out[j];
      const span = j - (i - 1);
      for (let k = i; k < Math.min(j, i + limit); k += 1) out[k] = v0 + ((v1 - v0) * (k - (i - 1))) / span;
    }
    i = j;
  }
  return out;
};

const ffillBfill = (values, fallback = null) => {
  const out = [...values];
  let last = null;
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] === null) out[i] = last;
    else last = out[i];
  }
  let next = null;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i] === null) out[i] = next;
    else next = out[i];
  }
  return out.map((v) => (v === null ? fallback : v));
};

/**
 * Build one venue frame: every column 08 carries for the minutes of
 * [frame.startMinute, frame.endMinute). `airports` is
 * [{station, oneMin: Map|null, metarReports: []}] in the venue's station order.
 */
export const buildVenueFrame = ({ venue, frame, airports = [], hrrr = null, trackside = null }) => {
  const grid = [];
  for (let m = frame.startMinute; m < frame.endMinute; m += 1) grid.push(m);
  const n = grid.length;
  const F = { grid, venue, frame };
  const layers = [];
  for (const station of venue.stations) {
    const airport = airports.find((entry) => entry.station === station.id) ?? null;
    if (airport?.oneMin) layers.push([`${station.id}_1min`, oneMinToGrid(airport.oneMin, grid)]);
    layers.push([`${station.id}_metar`, metarToMinutes(airport?.metarReports ?? [], grid)]);
  }
  F.asosReportMinute = new Array(n).fill(null);
  for (const col of AIRPORT_COLS) {
    const val = new Array(n).fill(null);
    const src = new Array(n).fill('');
    for (const [name, layer] of layers) {
      if (col === 'precipMm' && name.endsWith('_metar')) continue;
      const cand = layer[col];
      for (let i = 0; i < n; i += 1) {
        if (val[i] !== null) continue;
        const value = cand[i];
        if (value === null || value === undefined || (col === 'precipType' && String(value).length === 0)) continue;
        val[i] = value;
        src[i] = name;
        if (col === 'airTempC') F.asosReportMinute[i] = name.endsWith('_1min') ? grid[i] : layer.reportMinute?.[i] ?? null;
      }
    }
    F[`asos_${col}`] = val;
    F[`asos_${col}Src`] = src;
  }
  Object.assign(F, hrrrToMinutes(hrrr, grid));
  const rt = trackside ?? new Map();
  const rtRow = grid.map((m) => rt.get(m) ?? null);
  F.rt_airTempC = rtRow.map((r) => r?.airC ?? null);
  F.rt_rhPct = rtRow.map((r) => r?.rhPct ?? null);
  F.rt_dewPointC = rtRow.map((r) => r?.dewC ?? null);
  F.rt_stationPressureHpa = rtRow.map((r) => r?.stationPressureHpa ?? null);
  F.rt_stationStale = rtRow.map((r) => (r ? r.stationStale : null));
  F.trackTempMeasuredC = rtRow.map((r) => r?.trackMedC ?? null);
  F.trackTempSensorMinC = rtRow.map((r) => r?.trackMinC ?? null);
  F.trackTempSensorMaxC = rtRow.map((r) => r?.trackMaxC ?? null);
  F.trackTempSensorsLive = rtRow.map((r) => (r ? r.nLive : null));
  F.rt_source = rtRow.map((r) => r?.source ?? null);

  // Model forcing: the measured airport series where the nearest station is
  // representative, HRRR at the track otherwise and in its gaps (08).
  const representative = airportIsRepresentative(venue);
  F.representative = representative;
  let fAir;
  let fDew;
  let fWind;
  if (representative) {
    const fill = (asos, om) => fillShortGaps(asos, RULES.airportFillLimitMin).map((v, i) => (v === null ? om[i] : v));
    fAir = fill(F.asos_airTempC, F.omAirTempC);
    fDew = fill(F.asos_dewPointC, F.omDewPointC);
    fWind = fill(F.asos_windKph, F.omWindKph);
  } else {
    fAir = [...F.omAirTempC];
    fDew = [...F.omDewPointC];
    fWind = [...F.omWindKph];
  }
  fDew = fDew.map((d, i) => (d === null || fAir[i] === null ? d : Math.min(d, fAir[i])));
  const sw = ffillBfill(F.swRadWm2, 0.0);
  const cloud = ffillBfill(F.omCloudCoverPct.map((v) => (v === null ? null : v / 100.0)));
  const forcing = {
    airC: ffillBfill(fAir),
    dewC: ffillBfill(fDew),
    windKph: ffillBfill(fWind),
    swWm2: sw,
    cloudFrac: cloud
  };
  F.modelForcingComplete = forcing.airC.every(finite) && forcing.dewC.every(finite) && forcing.windKph.every(finite);
  if (F.modelForcingComplete && n > 0) {
    const out = runSurfaceModel({ ...forcing, cloudFrac: forcing.cloudFrac.map((v) => (v === null ? 0 : v)) });
    F.trackTempModelSurfaceC = out[0];
    F.trackTempModelC = out[MODEL_OUTPUT_DEPTHS_CM.indexOf(SENSOR_EQUIVALENT_DEPTH_CM)];
  } else {
    F.trackTempModelSurfaceC = new Array(n).fill(null);
    F.trackTempModelC = new Array(n).fill(null);
  }
  const offset = finite(venue.trackTempModelVenueOffsetC) ? venue.trackTempModelVenueOffsetC : 0;
  F.trackTempModelVenueAdjC = F.trackTempModelC.map((v) => (v === null ? null : v - offset));
  F.forcing = forcing;
  return F;
};

// ---------------------------------------------------------------------------
// Session rows and the contract file
// ---------------------------------------------------------------------------

/**
 * A session's minute rows (08's rule): an exact-time session from 60 min before
 * its start to 180 min after it (or the window's end, if later); a date-only
 * session over local 07:00-19:00. `inSession` marks [windowStart, windowEnd).
 */
export const sessionRowRange = (session, timeZone) => {
  if (session.timePrecision === 'date_only') {
    const [h0, h1] = RULES.daytimeLocalHours;
    const pad = (h) => String(h).padStart(2, '0');
    return {
      rowsStart: utcMinuteOfLocal(`${session.dateLocal}T${pad(h0)}:00`, timeZone),
      rowsEnd: utcMinuteOfLocal(`${session.dateLocal}T${pad(h1)}:00`, timeZone),
      rowWindow: 'date_only_local_daytime'
    };
  }
  return {
    rowsStart: Math.min(session.startMinute, session.windowStartMinute) - RULES.exactBeforeMin,
    rowsEnd: Math.max(session.startMinute + RULES.exactAfterMin, session.windowEndMinute),
    rowWindow: 'exact_start_minus60_plus180'
  };
};

const SOURCE_LABELS = {
  racetools_trackside: { tier: 'measured_trackside', description: 'INDYCAR timing system trackside station ($W record), once a minute' },
  race_control_trackside: { tier: 'measured_trackside', description: 'Race Control live timing feed trackside station' },
  hrrr_open_meteo: { tier: 'modeled_nwp', description: 'NOAA HRRR 15-minute output via Open-Meteo, interpolated to the minute' },
  racetools_trackside_sensors_median: { tier: 'measured_trackside', description: 'Median of the live track-surface sensors' },
  race_control_trackside_sensors_median: { tier: 'measured_trackside', description: 'Median of the live track-surface sensors (Race Control feed)' },
  surface_energy_balance_model_asos_hrrr_venue_adjusted: { tier: 'modeled_physics', description: 'Asphalt surface energy-balance model (1 cm), venue offset from 2024-25 sensors' },
  surface_energy_balance_model_asos_hrrr_no_venue_data: { tier: 'modeled_physics', description: 'Asphalt surface energy-balance model (1 cm), no measured data at this venue to adjust it' }
};

export const sourceLabelInfo = (label) => {
  if (SOURCE_LABELS[label]) return SOURCE_LABELS[label];
  const m = String(label).match(/^asos_([A-Z0-9]+)_(1min|metar)$/);
  if (m) {
    return {
      tier: TIER_BY_KIND[m[2]],
      station: m[1],
      description:
        m[2] === '1min'
          ? `NOAA ASOS one-minute observations at ${m[1]} (NCEI archive via IEM)`
          : `METAR reports at ${m[1]} (MADIS 5-minute, routine and special, via IEM), interpolated between reports <= 20 min apart`
    };
  }
  return { tier: 'unknown', description: label };
};

const best = (layers, i) => {
  for (const [values, srcOf] of layers) {
    const value = values?.[i];
    if (value !== null && value !== undefined && finite(value)) return [value, typeof srcOf === 'function' ? srcOf(i) : srcOf];
  }
  return [null, null];
};

/** One session's rows from its venue frame, as contract minute objects plus the
 *  internal columns the summary and the live readout need. */
export const sessionMinuteRows = (F, session, { tracksideLabel = 'racetools_trackside' } = {}) => {
  const tz = F.venue.timezone;
  const range = sessionRowRange(session, tz);
  const w0 = session.windowStartMinute;
  const w1 = session.windowEndMinute;
  const rows = [];
  const tracksideSensorLabel = `${tracksideLabel}_sensors_median`;
  const modelLabel = finite(F.venue.trackTempModelVenueOffsetC)
    ? 'surface_energy_balance_model_asos_hrrr_venue_adjusted'
    : 'surface_energy_balance_model_asos_hrrr_no_venue_data';
  for (let m = range.rowsStart; m < range.rowsEnd; m += 1) {
    const i = m - F.frame.startMinute;
    if (i < 0 || i >= F.grid.length) continue;
    const asosSrc = (col) => (idx) => `asos_${F[`asos_${col}Src`][idx]}`;
    const [airC, airSrc] = best([[F.rt_airTempC, tracksideLabel], [F.asos_airTempC, asosSrc('airTempC')], [F.omAirTempC, 'hrrr_open_meteo']], i);
    const [dewC, dewSrc] = best([[F.rt_dewPointC, tracksideLabel], [F.asos_dewPointC, asosSrc('dewPointC')], [F.omDewPointC, 'hrrr_open_meteo']], i);
    const rhPct = airSrc === tracksideLabel ? F.rt_rhPct[i] : rhFromDew(airC, dewC);
    const [windKph, windSrc] = best([[F.asos_windKph, asosSrc('windKph')], [F.omWindKph, 'hrrr_open_meteo']], i);
    const [windDirDeg] = best([[F.asos_windDirDeg, asosSrc('windDirDeg')], [F.omWindDirDeg, 'hrrr_open_meteo']], i);
    const [gustKph] = best([[F.asos_gustKph, asosSrc('gustKph')], [F.omGustKph, 'hrrr_open_meteo']], i);
    const [precipMm, precipSrc] = best([[F.asos_precipMm, asosSrc('precipMm')], [F.omPrecipMm, 'hrrr_open_meteo']], i);
    let trackC = F.trackTempMeasuredC[i];
    let trackSrc = trackC !== null ? tracksideSensorLabel : null;
    let trackMinC = trackC !== null ? F.trackTempSensorMinC[i] : null;
    let trackMaxC = trackC !== null ? F.trackTempSensorMaxC[i] : null;
    if (trackC === null && F.trackTempModelVenueAdjC[i] !== null) {
      trackC = F.trackTempModelVenueAdjC[i];
      trackSrc = modelLabel;
      trackMinC = null;
      trackMaxC = null;
    }
    const ghi = F.swRadWm2[i];
    rows.push({
      t: isoMinute(m),
      inSession: m >= w0 && m < w1,
      airC: round(airC),
      airSrc,
      trackC: round(trackC),
      trackMinC: round(trackMinC),
      trackMaxC: round(trackMaxC),
      trackSrc,
      rhPct: round(rhPct),
      dewC: round(dewC),
      windKph: round(windKph),
      windDirDeg: round(windDirDeg),
      gustKph: round(gustKph),
      windSrc,
      precipMm: round(precipMm, 3),
      precipSrc,
      ghiWm2: round(ghi),
      skySrc: ghi !== null ? 'hrrr_open_meteo' : null,
      // internal: never part of the contract minute, stripped by toContractMinute
      _: {
        minute: m,
        dewSrc,
        airportAirSrc: F.asos_airTempCSrc[i] || null,
        precipType: F.asos_precipType[i] ?? null,
        airportReportMinute: F.asos_airTempCSrc[i]?.endsWith('_metar') ? F.asosReportMinute[i] : null,
        trackMeasuredC: F.trackTempMeasuredC[i],
        trackModelAdjC: F.trackTempModelVenueAdjC[i],
        omPrecipMm: F.omPrecipMm[i]
      }
    });
  }
  return { rows, range };
};

export const CONTRACT_MINUTE_KEYS = ['t', 'inSession', 'airC', 'airSrc', 'trackC', 'trackMinC', 'trackMaxC', 'trackSrc', 'rhPct', 'dewC', 'windKph', 'windDirDeg', 'gustKph', 'windSrc', 'precipMm', 'precipSrc', 'ghiWm2', 'skySrc'];
export const toContractMinute = (row) => Object.fromEntries(CONTRACT_MINUTE_KEYS.map((key) => [key, row[key] ?? null]));

const stats = (values) => {
  const v = values.filter(finite);
  if (!v.length) return { mean: null, min: null, max: null, n: 0 };
  return { mean: round(v.reduce((a, b) => a + b, 0) / v.length), min: round(Math.min(...v)), max: round(Math.max(...v)), n: v.length };
};
const pct = (count, total) => (total ? round((100 * count) / total, 1) : null);

/**
 * Wet or dry for the session, from measured airport evidence only: a wet minute
 * has one-minute precipitation above zero or a precipitation code in the
 * nearest METAR. HRRR rain is reported beside it, never used for the call.
 */
export const wetDryCall = (rows) => {
  const inSession = rows.filter((row) => row.inSession);
  const total = inSession.length;
  let measured = 0;
  let wet = 0;
  let hrrrWet = 0;
  for (const row of inSession) {
    const type = row._?.precipType ?? null;
    const oneMinPrecip = row.precipSrc?.endsWith('_1min') ? row.precipMm : null;
    const airportReported = row.airSrc?.startsWith('asos_') || oneMinPrecip !== null;
    if (airportReported) measured += 1;
    const typeWet = type !== null && /RA|DZ|SN|TS|UP|PL|GR|GS/.test(String(type)) && !/^NP$/.test(String(type));
    if ((oneMinPrecip !== null && oneMinPrecip > 0) || typeWet) wet += 1;
    if ((row._?.omPrecipMm ?? 0) > 0.2 / 60) hrrrWet += 1;
  }
  const call = !total ? 'unknown' : wet > 0 ? 'wet' : measured / total >= 0.5 ? 'dry' : 'unknown';
  return {
    call,
    basis: 'measured_airport_precip_or_present_weather',
    wetMinutes: wet,
    inSessionMinutes: total,
    airportCoveragePct: pct(measured, total),
    hrrrWetMinutes: hrrrWet
  };
};

/** Session summary: 08's per-session aggregates over the in-session minutes. */
export const summarizeRows = (rows) => {
  const inSession = rows.filter((row) => row.inSession);
  const n = inSession.length;
  const tierCounts = (key) => {
    const counts = {};
    for (const row of inSession) {
      const tier = row[key] ? sourceLabelInfo(row[key]).tier : 'missing';
      counts[tier] = (counts[tier] ?? 0) + 1;
    }
    return Object.fromEntries(Object.entries(counts).map(([tier, count]) => [tier, pct(count, n)]));
  };
  // Session track temperature: measured when the sensors cover at least half
  // the session, otherwise the venue-adjusted model; never a mix (08).
  const measuredShare = n ? inSession.filter((row) => finite(row._?.trackMeasuredC)).length / n : 0;
  const trackBasis = measuredShare >= 0.5 ? 'measured_trackside' : 'modeled_physics';
  const trackValues = inSession.map((row) => (trackBasis === 'measured_trackside' ? row._?.trackMeasuredC : row._?.trackModelAdjC));
  return {
    inSessionMinutes: n,
    airC: stats(inSession.map((row) => row.airC)),
    trackC: { ...stats(trackValues), basis: trackBasis, measuredCoveragePct: pct(Math.round(measuredShare * n), n) },
    rhPct: stats(inSession.map((row) => row.rhPct)),
    windKph: stats(inSession.map((row) => row.windKph)),
    ghiWm2: stats(inSession.map((row) => row.ghiWm2)),
    airTierPct: tierCounts('airSrc'),
    trackTierPct: tierCounts('trackSrc'),
    windTierPct: tierCounts('windSrc')
  };
};

/**
 * The minute file, in the shape `docs/data/WEATHER_MINUTE_FORMAT.md` (branch
 * weather-minute-site) owns: { schema, sessionId, trackId, timezone, window,
 * stations, wetDry, summary, sources, minutes }.
 */
export const buildMinuteFile = ({ session, venue, rows, range, state, revision = 1, inputs = [], trackside = null, generatedAt = null, extraSummary = {} }) => {
  const labels = new Set();
  for (const row of rows) for (const key of ['airSrc', 'trackSrc', 'windSrc', 'precipSrc', 'skySrc']) if (row[key]) labels.add(row[key]);
  const summary = summarizeRows(rows);
  return {
    schema: WEATHER_MINUTE_SCHEMA,
    sessionId: session.sessionId,
    trackId: venue.trackId,
    timezone: venue.timezone,
    window: {
      start: isoMinute(session.windowStartMinute),
      end: isoMinute(session.windowEndMinute),
      startLocal: localIsoOfMinute(session.windowStartMinute, venue.timezone),
      endLocal: localIsoOfMinute(session.windowEndMinute, venue.timezone),
      startSource: session.windowStartSource ?? null,
      endSource: session.windowEndSource ?? null,
      timePrecision: session.timePrecision ?? 'local_datetime',
      rowsStart: isoMinute(range.rowsStart),
      rowsEnd: isoMinute(range.rowsEnd),
      rowWindow: range.rowWindow
    },
    stations: venue.stations.map((station, index) => ({
      id: station.id,
      icao: station.icao ?? null,
      name: station.name ?? null,
      role: index === 0 ? 'nearest' : 'second',
      distanceKm: station.distanceKm,
      elevationM: station.elevationM,
      elevDiffM: station.elevDiffM ?? null,
      representativeForModel: index === 0 ? airportIsRepresentative(venue) : false
    })),
    wetDry: wetDryCall(rows),
    summary: {
      ...summary,
      state: state ?? 'live',
      revision,
      generatedAt,
      airportOneMinute: (() => {
        const inSession = rows.filter((row) => row.inSession);
        const oneMin = inSession.filter((row) => /_1min$/.test(row._?.airportAirSrc ?? '')).length;
        return !inSession.length || oneMin === 0 ? 'pending' : oneMin === inSession.length ? 'complete' : 'partial';
      })(),
      ...extraSummary
    },
    sources: {
      labels: Object.fromEntries([...labels].sort().map((label) => [label, sourceLabelInfo(label)])),
      inputs,
      trackside: trackside ?? { present: false, note: 'The Race Control live timing feed carries no trackside weather record.' }
    },
    minutes: rows.map(toContractMinute)
  };
};
