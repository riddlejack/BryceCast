// The minute weather files (docs/data/WEATHER_MINUTE_FORMAT.md, `brycecast.weather-minute.v1`): their sources, the
// wet or dry call, the summary and the checks. Every producer of the format computes `summary` and `wetDry` here,
// so the 2024-2026 files (scripts/build-weather-minute.mjs) and the live builder's agree to the value; the checker
// (scripts/check-weather-minute.mjs) recomputes both from the minutes and fails on any difference.

export const WEATHER_MINUTE_SCHEMA = 'brycecast.weather-minute.v1';
export const WEATHER_MINUTE_DIR = 'public/data/weather-minute';

/** Every source id the format knows, with its tier and the words and link a reader is given. */
export const WEATHER_MINUTE_SOURCES = {
  trackside: {
    tier: 'measured',
    name: "The INDYCAR timing feed's trackside weather station and track-surface temperature sensors, once a minute, as recorded in RaceTools replay files",
    url: 'https://racetools.com/downloads/'
  },
  airport_1min: {
    tier: 'measured',
    name: 'NOAA NCEI ASOS one-minute observations at the nearest airport, via the Iowa Environmental Mesonet',
    url: 'https://mesonet.agron.iastate.edu/request/asos/1min.phtml'
  },
  airport_metar: {
    tier: 'measured',
    name: 'ASOS reports (METAR, including the MADIS five-minute reports) at the nearest airport, via the Iowa Environmental Mesonet',
    url: 'https://mesonet.agron.iastate.edu/request/download.phtml'
  },
  hrrr_15min: {
    tier: 'modeled',
    name: 'NOAA HRRR 15-minute output at the track, via the Open-Meteo historical forecast API',
    url: 'https://open-meteo.com/en/docs/historical-forecast-api'
  },
  hrrr_hourly: {
    tier: 'modeled',
    name: 'NOAA HRRR hourly total cloud cover at the track, via the Open-Meteo historical forecast API (where the sun is too low for the clear-sky index)',
    url: 'https://open-meteo.com/en/docs/historical-forecast-api'
  },
  model_venue_adj: {
    tier: 'modeled',
    name: "BryceCast's asphalt surface energy-balance model, driven by the airport and HRRR, adjusted by the venue's mean error against the trackside sensors in 2024-2025",
    url: 'https://github.com/riddlejack/brycecast/blob/main/analysis/performance-throughlines/output/WEATHER_MINUTE.md'
  },
  model_physics: {
    tier: 'modeled',
    name: "BryceCast's asphalt surface energy-balance model, driven by the airport and HRRR, with no venue adjustment (no trackside sensors on record at this venue)",
    url: 'https://github.com/riddlejack/brycecast/blob/main/analysis/performance-throughlines/output/WEATHER_MINUTE.md'
  },
  series_report: { tier: 'official', name: "The series' own condition report on the session", url: null }
};
export const MEASURED_SOURCES = new Set(['trackside', 'airport_1min', 'airport_metar']);
const MINUTE_SRC = { airSrc: ['trackside', 'airport_1min', 'airport_metar', 'hrrr_15min'], trackSrc: ['trackside', 'model_venue_adj', 'model_physics'], windSrc: ['airport_1min', 'airport_metar', 'hrrr_15min'], gustSrc: ['airport_1min', 'airport_metar', 'hrrr_15min'], dewSrc: ['trackside', 'airport_1min', 'airport_metar', 'hrrr_15min'], precipSrc: ['airport_1min', 'hrrr_15min'], skySrc: ['airport_metar', 'hrrr_15min', 'hrrr_hourly'] };
const SRC_OF = { airC: 'airSrc', trackC: 'trackSrc', windKph: 'windSrc', precipMm: 'precipSrc' };
export const WINDOW_BASES = ['race_record', 'schedule', 'capture', 'group_union', 'default_duration', 'daytime', 'live_capture'];
const STATION_ROLES = ['trackside', 'airport_primary', 'airport_secondary', 'model'];

/** Wet at this much precipitation over the window, measured or modeled (the hourly race record's rule). */
export const WET_MM = 0.5;
/** A measured precipitation call needs the airport's one-minute precipitation (or its reports) over this share of the window. */
export const MEASURED_COVER = 0.8;
/** The airport's reports call a race wet when they report rain in at least this many minutes of the window. */
export const METAR_WET_MINUTES = 10;
/** A "dry start": no precipitation in the hour before the window nor in its first minutes. */
export const DRY_START_MINUTES = 10;
/** Precipitation codes that count as rain falling (not drizzle alone, not a storm in the vicinity). */
export const RAIN_CODE = /(RA|SN|UP|PL|GR|GS)/;

export const MINUTE_MS = 60000;
export const isoMinute = (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
export const minuteMs = (t) => Date.parse(t);
const r1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r0 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v));
const r2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/* ---------------------------------------------------------------- sky */

/** The airport's reported sky (the most covered layer of its METAR, nearest airport first, held from the nearest report
 *  within five minutes as 08 holds wind and present weather) to cloud percent at the okta midpoint of each word:
 *  CLR 0, FEW 1-2 oktas, SCT 3-4, BKN 5-7, OVC 8, VV (sky hidden by fog or rain) 8. ASOS ceilometers see cloud up to
 *  12,000 ft only, so CLR means no cloud below that. */
export const SKY_COVER_PCT = { CLR: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, VV: 100 };
/** Clear-sky global horizontal irradiance, W/m2 (Haurwitz 1945), from the cosine of the solar zenith. */
export const clearSkyGhi = (cosZ) => (cosZ > 0 ? 1098 * cosZ * Math.exp(-0.057 / cosZ) : 0);
/** The sun's height from which the clear-sky index is used; below it, the model's hourly cloud. */
export const SKY_INDEX_MIN_ELEV_DEG = 10;
/** Sky from the clear-sky index k = GHI / clear-sky GHI: clear at 0.9 or more, partly cloudy from 0.5, else overcast.
 *  Used where no airport sky report is within five minutes. Against the airports' own sky reports on race minutes it
 *  agrees more often than hourly cloud cover does (analysis/career-weather/output/minute-sky-check.json). */
export const SKY_K_CLEAR = 0.9;
export const SKY_K_PARTLY = 0.5;
export const skyOfK = (k) => (!finite(k) ? null : k >= SKY_K_CLEAR ? 'clear' : k >= SKY_K_PARTLY ? 'partly' : 'overcast');
/** The hourly race record's sky thresholds, on cloud percent. */
export const skyCategoryOf = (cloudPct) => (!finite(cloudPct) ? null : cloudPct >= 80 ? 'overcast' : cloudPct >= 30 ? 'partly' : 'clear');
/** One minute's sky: the airport's reported cover, else HRRR's clear-sky index, else HRRR's hourly cloud. */
export const skyOfMinute = (m) =>
  m?.skySrc === 'airport_metar' || m?.skySrc === 'hrrr_hourly' ? skyCategoryOf(m.cloudPct) : m?.skySrc === 'hrrr_15min' ? skyOfK(m.skyK) : null;

/* ---------------------------------------------------------------- helpers */

export const circularMeanDeg = (pairs) => {
  let x = 0;
  let y = 0;
  for (const { deg, weight } of pairs) {
    if (!finite(deg) || !finite(weight)) continue;
    const rad = (deg * Math.PI) / 180;
    x += Math.sin(rad) * weight;
    y += Math.cos(rad) * weight;
  }
  if (Math.abs(x) < 1e-9 && Math.abs(y) < 1e-9) return null;
  return Math.round(((Math.atan2(x, y) * 180) / Math.PI + 360) % 360) % 360;
};

const stats = (values) => {
  const v = values.filter(finite);
  if (!v.length) return null;
  return { mean: v.reduce((a, b) => a + b, 0) / v.length, min: Math.min(...v), max: Math.max(...v) };
};
const countBy = (rows, key) => {
  const out = {};
  for (const row of rows) if (row[key]) out[row[key]] = (out[row[key]] ?? 0) + 1;
  return out;
};
const median = (values) => {
  const v = values.filter(finite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/** Precipitation over the 15 minutes centred on minute i, as a rate in mm/h (null where no minute has a value). */
export const rainRateMmH = (minutes, i) => {
  let sum = 0;
  let n = 0;
  for (let j = i - 7; j <= i + 7; j += 1) {
    const v = minutes[j]?.precipMm;
    if (finite(v)) {
      sum += v;
      n += 1;
    }
  }
  return n ? (sum / n) * 60 : null;
};

export const inWindow = (t, window) => {
  const ms = minuteMs(t);
  return ms >= minuteMs(window.start) && ms < minuteMs(window.end);
};

/* ---------------------------------------------------------------- wet or dry */

/** An official series condition string to the format's call. */
export const seriesWetDry = (value) => {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'wet') return 'wet';
  if (text === 'dry') return 'dry';
  if (['damp', 'drying', 'mixed', 'intermediate'].includes(text)) return 'mixed';
  return null;
};

/**
 * The wet or dry call, in the format's fixed order: an official series report; then measured precipitation in the
 * window, at the airport; then the model (`modelMm`, HRRR precipitation over the window, which the producer passes
 * because the minutes keep a measured amount where there is one).
 *
 * Measured: where the airport's one-minute amounts and its reports (a minute whose wind came from a report had one
 * within five minutes) together cover the window, rain falls in a minute with a one-minute amount above zero or a
 * report of rain (`rainCode`). Wet at 0.5 mm or more over the window, or with rain in at least 10 of its minutes
 * (light rain can wet a track below the gauge's 0.25 mm step: IMS 2026 had light rain reported for 38 minutes and one
 * tip); mixed when that rain began on a track that was dry at the start. The source is `airport_1min` when the
 * amounts decide it (and cover the window), `airport_metar` when the reports do.
 */
export const wetDryFromMinutes = ({ minutes, window, seriesReport = null, modelMm = null }) => {
  const startMs = minuteMs(window.start);
  const inside = minutes.filter((m) => m.inSession);
  const before = minutes.filter((m) => minuteMs(m.t) < startMs && minuteMs(m.t) >= startMs - 60 * MINUTE_MS);
  const opening = inside.filter((m) => minuteMs(m.t) < startMs + DRY_START_MINUTES * MINUTE_MS);
  const modelCall = finite(modelMm) ? (modelMm >= WET_MM ? 'wet' : 'dry') : null;
  const base = { modelCall, modelMm: r2(modelMm) };
  const official = seriesReport ? seriesWetDry(seriesReport.conditionRaw ?? seriesReport.wetDry) : null;
  if (official) return { call: official, source: 'series_report', ...base };
  if (!inside.length) return { call: null, source: null, ...base };

  const amount = (m) => m.precipSrc === 'airport_1min' && finite(m.precipMm);
  const reportRain = (m) => typeof m.rainCode === 'string' && RAIN_CODE.test(m.rainCode);
  const known = (m) => amount(m) || m.windSrc === 'airport_metar';
  const rainy = (m) => (amount(m) && m.precipMm > 0) || reportRain(m);
  if (inside.filter(known).length >= MEASURED_COVER * inside.length) {
    const amounts = inside.filter(amount);
    const mm = amounts.reduce((sum, m) => sum + m.precipMm, 0);
    const rainMinutes = inside.filter(rainy).length;
    const byAmount = amounts.length >= MEASURED_COVER * inside.length && mm >= WET_MM - 1e-9;
    let call = byAmount || rainMinutes >= METAR_WET_MINUTES ? 'wet' : 'dry';
    const amountsDecide = byAmount || (call === 'dry' && amounts.length >= MEASURED_COVER * inside.length);
    let words;
    const dryStart = before.filter(known).length >= MEASURED_COVER * 60 && !before.some(rainy) && !opening.some(rainy);
    if (call === 'wet' && dryStart) {
      call = 'mixed';
      words = 'dry at the start, then rain';
    }
    return {
      call,
      source: amountsDecide ? 'airport_1min' : 'airport_metar',
      mm: amounts.length ? r2(mm) : null,
      rainMinutes,
      ...(words ? { words } : {}),
      ...base
    };
  }
  if (modelCall) return { call: modelCall, source: 'hrrr_15min', mm: r2(modelMm), ...base };
  return { call: null, source: null, ...base };
};

/* ---------------------------------------------------------------- summary */

const snapshot = (minutes, i) => {
  const m = minutes[i];
  if (!m) return null;
  return {
    t: m.t,
    airC: m.airC,
    airSrc: m.airSrc,
    trackC: m.trackC,
    trackSrc: m.trackSrc,
    rhPct: m.rhPct,
    windKph: m.windKph,
    windDirDeg: m.windDirDeg,
    gustKph: m.gustKph,
    windSrc: m.windSrc,
    rainMmH: r1(rainRateMmH(minutes, i)),
    precipSrc: m.precipSrc,
    sky: skyOfMinute(m),
    skySrc: m.skySrc
  };
};

/** The summary of a file's in-session minutes (the format's `summary`), given its minutes and its wet or dry call. */
export const summarizeWeatherMinutes = ({ minutes, wetDry }) => {
  const inside = minutes.filter((m) => m.inSession);
  const first = minutes.findIndex((m) => m.inSession);
  const last = minutes.length - 1 - [...minutes].reverse().findIndex((m) => m.inSession);
  const n = inside.length;
  const pct = (count) => (n ? Math.round((1000 * count) / n) / 10 : null);
  const air = stats(inside.map((m) => m.airC));
  // track: measured when the sensors cover at least half the window, else the model; never a mix (08's session rule)
  const measuredTrack = inside.filter((m) => m.trackSrc === 'trackside' && finite(m.trackC));
  const trackBasis = n && measuredTrack.length >= 0.5 * n ? 'measured' : 'modeled';
  const trackRows = trackBasis === 'measured' ? measuredTrack : inside.filter((m) => m.trackSrc !== 'trackside' && finite(m.trackC));
  const track = stats(trackRows.map((m) => m.trackC));
  const rh = stats(inside.map((m) => m.rhPct));
  const wind = stats(inside.map((m) => m.windKph));
  const gusts = inside.map((m) => m.gustKph).filter(finite);
  const precipTotal = inside.reduce((sum, m) => sum + (finite(m.precipMm) ? m.precipMm : 0), 0);
  const startMs = first >= 0 ? minuteMs(minutes[first].t) : null;
  const before = startMs === null ? [] : minutes.filter((m) => minuteMs(m.t) < startMs && minuteMs(m.t) >= startMs - 60 * MINUTE_MS);
  const storm = inside.some((m) => typeof m.rainCode === 'string' && /TS/.test(m.rainCode) && RAIN_CODE.test(m.rainCode));
  const skies = { clear: 0, partly: 0, overcast: 0 };
  for (const m of inside) {
    const k = skyOfMinute(m);
    if (k) skies[k] += 1;
  }
  // the sky most minutes had (a tie goes to the cloudier); rain or a storm where the call or the airport says so
  const common = ['overcast', 'partly', 'clear'].reduce((best, k) => (skies[k] > (best ? skies[best] : 0) ? k : best), null);
  const category = storm ? 'storm' : wetDry?.call === 'wet' || wetDry?.call === 'mixed' ? 'rain' : common;
  const kMean = stats(inside.map((m) => m.skyK));
  const covers = {};
  for (const m of inside) if (m.skySrc === 'airport_metar') covers[m.skyCover] = (covers[m.skyCover] ?? 0) + 1;
  return {
    minutes: n,
    start: first >= 0 ? snapshot(minutes, first) : null,
    end: first >= 0 ? snapshot(minutes, last) : null,
    air: { meanC: r1(air?.mean), minC: r1(air?.min), maxC: r1(air?.max), src: countBy(inside, 'airSrc') },
    track: {
      meanC: r1(track?.mean),
      minC: r1(track?.min),
      maxC: r1(track?.max),
      basis: track ? trackBasis : null,
      src: countBy(trackRows, 'trackSrc'),
      sensorSpreadC: r1(median(measuredTrack.map((m) => (finite(m.trackMaxC) && finite(m.trackMinC) ? m.trackMaxC - m.trackMinC : null))))
    },
    rh: { meanPct: r0(rh?.mean), minPct: r0(rh?.min), maxPct: r0(rh?.max) },
    wind: {
      meanKph: r1(wind?.mean),
      minKph: r1(wind?.min),
      maxKph: r1(wind?.max),
      gustMaxKph: gusts.length ? r1(Math.max(...gusts)) : null,
      fromDeg: circularMeanDeg(inside.map((m) => ({ deg: m.windDirDeg, weight: m.windKph }))),
      src: countBy(inside, 'windSrc')
    },
    precip: {
      totalMm: r2(precipTotal),
      minutes: inside.filter((m) => m.precipMm > 0).length,
      before60Mm: r2(before.reduce((sum, m) => sum + (finite(m.precipMm) ? m.precipMm : 0), 0)),
      src: countBy(inside, 'precipSrc')
    },
    sky: {
      category,
      minutes: skies,
      airportCover: Object.fromEntries(Object.keys(SKY_COVER_PCT).filter((w) => covers[w]).map((w) => [w, covers[w]])),
      kMean: r2(kMean?.mean),
      src: countBy(inside, 'skySrc')
    },
    coverage: {
      airMeasuredPct: pct(inside.filter((m) => MEASURED_SOURCES.has(m.airSrc)).length),
      trackMeasuredPct: pct(measuredTrack.length),
      windMeasuredPct: pct(inside.filter((m) => MEASURED_SOURCES.has(m.windSrc)).length),
      precipMeasuredPct: pct(inside.filter((m) => MEASURED_SOURCES.has(m.precipSrc)).length)
    }
  };
};

/* ---------------------------------------------------------------- checks */

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Every way a file breaks the format, as sentences; [] when it holds. */
export const validateWeatherMinuteFile = (file) => {
  const faults = [];
  const fail = (text) => faults.push(`${file?.sessionId ?? '?'}: ${text}`);
  if (!file || typeof file !== 'object') return ['not an object'];
  for (const key of ['schema', 'sessionId', 'trackId', 'timezone', 'window', 'stations', 'wetDry', 'summary', 'sources', 'minutes']) {
    if (!(key in file)) fail(`missing ${key}`);
  }
  if (faults.length) return faults;
  if (file.schema !== WEATHER_MINUTE_SCHEMA) fail(`schema ${file.schema}`);
  if (!/^session_/.test(file.sessionId) || !/^track_/.test(file.trackId)) fail('sessionId or trackId is not a canonical id');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: file.timezone });
  } catch {
    fail(`timezone ${file.timezone}`);
  }
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
  const w = file.window;
  if (!iso.test(w?.start ?? '') || !iso.test(w?.end ?? '') || !(minuteMs(w.end) > minuteMs(w.start))) fail('bad window');
  if (!WINDOW_BASES.includes(w?.basis)) fail(`window basis ${w?.basis}`);
  for (const s of file.stations) {
    if (!s.id || !s.name || !finite(s.distanceKm) || !(s.dzM === null || finite(s.dzM)) || !STATION_ROLES.includes(s.role)) fail(`bad station ${JSON.stringify(s)}`);
  }
  const ids = new Set(file.sources.map((s) => s.id));
  for (const s of file.sources) {
    const known = WEATHER_MINUTE_SOURCES[s.id];
    if (!known || s.tier !== known.tier || !s.name) fail(`bad source ${s.id}`);
  }
  const used = new Set();
  const minutes = file.minutes;
  if (!Array.isArray(minutes) || !minutes.length) fail('no minutes');
  for (let i = 0; i < minutes.length; i += 1) {
    const m = minutes[i];
    if (!iso.test(m.t ?? '')) {
      fail(`minute ${i} has t ${m.t}`);
      continue;
    }
    if (i && minuteMs(m.t) - minuteMs(minutes[i - 1].t) !== MINUTE_MS) fail(`minutes ${i - 1}-${i} are not one minute apart`);
    if (m.inSession !== inWindow(m.t, w)) fail(`minute ${m.t} inSession does not match the window`);
    for (const [value, srcKey] of Object.entries(SRC_OF)) {
      const v = m[value];
      const src = m[srcKey];
      if (v === null || v === undefined) {
        if (src !== null && src !== undefined) fail(`minute ${m.t} names ${srcKey} ${src} for a null ${value}`);
      } else {
        if (!finite(v)) fail(`minute ${m.t} ${value} is not a number`);
        if (!MINUTE_SRC[srcKey].includes(src)) fail(`minute ${m.t} ${srcKey} ${src}`);
        used.add(src);
      }
    }
    if (m.ghiWm2 != null && !(m.ghiWm2 >= 0)) fail(`minute ${m.t} radiation ${m.ghiWm2}`);
    for (const k of ['gustSrc', 'dewSrc']) if (m[k] !== undefined && m[k] !== null) {
      if (!MINUTE_SRC[k].includes(m[k])) fail(`minute ${m.t} ${k} ${m[k]}`);
      used.add(m[k]);
    }
    if (m.trackSrc === 'trackside' ? !(finite(m.trackMinC) && finite(m.trackMaxC) && m.trackMinC <= m.trackC + 1e-9 && m.trackC <= m.trackMaxC + 1e-9) : m.trackMinC != null || m.trackMaxC != null) {
      fail(`minute ${m.t} sensor range does not fit its track temperature`);
    }
    if (m.airC != null && (m.airC < -40 || m.airC > 50)) fail(`minute ${m.t} air ${m.airC}`);
    if (m.trackC != null && (m.trackC < -30 || m.trackC > 80)) fail(`minute ${m.t} track ${m.trackC}`);
    if (m.rhPct != null && (m.rhPct < 0 || m.rhPct > 100)) fail(`minute ${m.t} rh ${m.rhPct}`);
    if (m.windDirDeg != null && (m.windDirDeg < 0 || m.windDirDeg >= 360.5)) fail(`minute ${m.t} direction ${m.windDirDeg}`);
    if (m.windKph != null && m.windKph < 0) fail(`minute ${m.t} wind ${m.windKph}`);
    if (m.precipMm != null && m.precipMm < 0) fail(`minute ${m.t} precipitation ${m.precipMm}`);
    if (m.cloudPct != null && (m.cloudPct < 0 || m.cloudPct > 100)) fail(`minute ${m.t} cloud ${m.cloudPct}`);
    // airport_metar: a cover word and its cloud percent (skyK may stand beside it, for comparison); hrrr_15min: skyK
    // alone; hrrr_hourly: cloudPct alone; no skySrc: no sky values
    const skyFits =
      m.skySrc === 'airport_metar'
        ? m.skyCover in SKY_COVER_PCT && m.cloudPct === SKY_COVER_PCT[m.skyCover] && (m.skyK == null || finite(m.skyK))
        : m.skySrc === 'hrrr_15min'
          ? finite(m.skyK) && m.cloudPct == null && m.skyCover == null
          : m.skySrc === 'hrrr_hourly'
            ? finite(m.cloudPct) && m.skyK == null && m.skyCover == null
            : m.skySrc == null && m.skyK == null && m.cloudPct == null && m.skyCover == null;
    if (!skyFits) fail(`minute ${m.t} skySrc ${m.skySrc} does not fit its sky values`);
    if (m.skyStation != null && (m.skySrc !== 'airport_metar' || !file.stations.some((s) => s.id === m.skyStation && s.role === 'airport_secondary'))) {
      fail(`minute ${m.t} skyStation ${m.skyStation} is not a listed second airport`);
    }
    if (m.skySrc) used.add(m.skySrc);
  }
  for (const id of used) if (!ids.has(id)) fail(`source ${id} is used but not listed`);
  const wd = file.wetDry;
  if (!wd || !['wet', 'mixed', 'dry', null].includes(wd.call)) fail('bad wetDry call');
  else {
    if (wd.source === 'series_report') ids.add('series_report');
    const again = wetDryFromMinutes({ minutes, window: w, seriesReport: wd.source === 'series_report' ? { conditionRaw: wd.seriesReport?.conditionRaw ?? wd.call } : null, modelMm: wd.modelMm ?? null });
    if (again.call !== wd.call || again.source !== wd.source) fail(`wetDry ${wd.call}/${wd.source} but the minutes give ${again.call}/${again.source}`);
  }
  const summary = summarizeWeatherMinutes({ minutes, wetDry: wd });
  if (!sameJson(summary, file.summary)) fail('summary differs from the one computed from the minutes');
  return faults;
};
