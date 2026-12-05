/* INDY NXT minute weather on the site (docs/data/WEATHER_MINUTE_FORMAT.md): the per-session files under
 * /data/weather-minute/, loaded only by the race page and the replay that need them, read at any moment of the race
 * with temperature, wind and sky eased between minutes and the rain never ahead of the minute (the radar steps with
 * its scans), and every value's source in words.
 *
 * The files are written by scripts/build-weather-minute.mjs (2024-2026) and the live builder (2027 on); the race
 * record (careerLab.raceWeather, grain 'minute') carries the summary and the file's path. */

import type { UiRaceWeatherMinute } from './uiDataPackage';

export interface WeatherMinuteRow {
  t: string;
  inSession: boolean;
  airC: number | null;
  airSrc: string | null;
  trackC: number | null;
  trackMinC: number | null;
  trackMaxC: number | null;
  trackSrc: string | null;
  rhPct: number | null;
  dewC: number | null;
  windKph: number | null;
  windDirDeg: number | null;
  gustKph: number | null;
  windSrc: string | null;
  precipMm: number | null;
  precipSrc: string | null;
  /** With precipSrc radar_mrms: the radar's mean rate over the track's footprint and its wettest cell (mm/h), and the
   *  airport or HRRR amount it replaced (which the wet or dry call reads). */
  radarMmH?: number;
  radarMaxMmH?: number;
  precipFallbackMm?: number | null;
  precipFallbackSrc?: string | null;
  ghiWm2: number | null;
  skySrc: string | null;
  skyCover?: string;
  cloudPct?: number;
  skyK?: number;
  rainCode?: string;
  airStation?: string;
  windStation?: string;
  skyStation?: string;
}

export interface WeatherMinuteFile {
  schema: 'brycecast.weather-minute.v1';
  sessionId: string;
  trackId: string;
  timezone: string;
  window: { start: string; end: string; basis: string };
  stations: Array<{ id: string; name: string; distanceKm: number; dzM: number | null; role: string }>;
  wetDry: { call: 'wet' | 'dry' | 'mixed' | null; source: string | null; words?: string };
  /** The file's own summary (docs/data/WEATHER_MINUTE_FORMAT.md); the race record carries a copy. */
  summary?: { precip?: { totalMm: number | null; minutes: number; before60Mm: number | null; src: Record<string, number> }; radar?: WeatherMinuteRadarSummary };
  /** The radar block (WEATHER_MINUTE_FORMAT.md): every two-minute scan over the track's footprint, each at its
   *  reference time, `absent` where the archive has none. */
  radar?: { scanMinutes?: number; scans?: Array<{ t: string; meanMmH: number | null; maxMmH: number | null; cells?: number; status: string }> };
  minutes: WeatherMinuteRow[];
}

/** summary.radar: NOAA MRMS radar rain over the track's footprint across the window. */
export interface WeatherMinuteRadarSummary {
  coveredPct: number | null;
  totalMm: number | null;
  rainMinutes: number;
  firstRain: string | null;
  peakMmH: number | null;
  peakAt: string | null;
  maxCellMmH: number | null;
  before60Mm: number | null;
  call: 'wet' | 'mixed' | 'dry' | null;
}

/** The radar's source id: rain over the track itself, every two minutes. */
export const RADAR_SRC = 'radar_mrms';

const files = new Map<string, Promise<WeatherMinuteFile | null>>();

/** The minute file at `path` (careerLab.raceWeather[...].minute.file), fetched once per page. Null if it fails. */
export const loadWeatherMinute = (path: string): Promise<WeatherMinuteFile | null> => {
  let pending = files.get(path);
  if (!pending) {
    pending = fetch(`/${path.replace(/^\/+/, '')}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((file) => (file && file.schema === 'brycecast.weather-minute.v1' && Array.isArray(file.minutes) ? (file as WeatherMinuteFile) : null))
      .catch(() => null);
    files.set(path, pending);
  }
  return pending;
};

type Stations = Array<{ id: string; name: string; distanceKm: number; role: string }>;

/** A value's source in the site's exact terms: "measured at the track", "measured at Milwaukee Mitchell
 *  International, 12 km away", or "modeled". `stationId` names the second airport where a minute fell to it. */
export const sourceWords = (src: string | null | undefined, stations: Stations, stationId?: string | null): string | null => {
  if (!src) return null;
  if (src === 'trackside') return 'measured at the track';
  if (src === RADAR_SRC) return 'measured by weather radar over the track';
  if (src === 'airport_1min' || src === 'airport_metar') {
    const station = (stationId ? stations.find((s) => s.id === stationId) : null) ?? stations.find((s) => s.role === 'airport_primary');
    return station ? `measured at ${station.name}, ${Math.round(station.distanceKm)} km away` : 'measured at the nearest airport';
  }
  return 'modeled';
};

/** The source that supplied most of a summary's minutes (a summary `src` map), or null. */
export const mainSource = (src: Record<string, number> | null | undefined): string | null =>
  Object.entries(src ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

/** Every source of a summary value in words, the main one first: "measured at the track" or
 *  "measured at the track; modeled for 4 minutes". */
export const summarySourceWords = (src: Record<string, number> | null | undefined, minute: Pick<UiRaceWeatherMinute, 'stations'>): string | null => {
  const entries = Object.entries(src ?? {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return null;
  const words = new Map<string, number>();
  for (const [id, n] of entries) {
    const w = sourceWords(id, minute.stations);
    if (w) words.set(w, (words.get(w) ?? 0) + n);
  }
  const [first, ...rest] = [...words.entries()];
  return [first[0], ...rest.map(([w, n]) => `${w} for ${n} minute${n === 1 ? '' : 's'}`)].join('; ');
};

/** Values grouped by their source, in one sentence: [['track', 'measured at the track'], ['air', 'measured at the
 *  track'], ['wind', 'measured at X, 9 km away']] -> "Track and air measured at the track; wind measured at X, 9 km away." */
export const groupedSources = (entries: Array<[string, string | null]>): string => {
  const said = new Map<string, string[]>();
  for (const [what, words] of entries) if (words) said.set(words, [...(said.get(words) ?? []), what]);
  const list = (items: string[]) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
  const text = [...said.entries()].map(([words, items]) => `${list(items)} ${words}`).join('; ');
  return text ? `${text[0].toUpperCase()}${text.slice(1)}.` : '';
};

/* ---------------------------------------------------------------- the weather at a moment */

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const smooth = (f: number) => f * f * (3 - 2 * f);

/** Cloud from HRRR's clear-sky index, for the light only (where no airport report covers the minute): clear at
 *  k >= 0.9, overcast at k <= 0.35, linear between (the format's sky thresholds 0.9 and 0.5 fall at 0.15 and 0.73). */
const cloudOfK = (k: number) => clamp((0.9 - k) / 0.55, 0, 1);

/** How hard it rains in the picture from a rate (mm/h) and the airport's present weather. */
const rainOf = (rateMmH: number | null, code: string | undefined): number => {
  let r = finite(rateMmH) && rateMmH > 0 ? clamp(Math.sqrt(rateMmH / 8), 0.15, 1) : 0;
  if (code && /(RA|SN|UP|PL|GR|GS)/.test(code)) r = Math.max(r, /\+/.test(code) ? 0.8 : /-/.test(code) ? 0.22 : 0.45);
  else if (code && /DZ/.test(code)) r = Math.max(r, 0.15);
  return r;
};

/** How fast the track dries, in minutes: the water film keeps exp(-1/TRACK_DRY_MIN) of itself each minute. */
export const TRACK_DRY_MIN = 15;
/** Asphalt looks fully wet under a film of about a tenth of a millimetre (it darkens as the pores fill). */
const WET_FILM_MM = 0.08;
/** The rain reaching the track in a minute (mm): the minute's rate (rainRates: the radar over the track, else the
 *  gauge over the quarter hour up to the minute), and where the gauge reads nothing (light rain below its 0.25 mm tip) the airport's
 *  reported rain at its usual rate: light 0.5 mm an hour, moderate 2.5, heavy 8; drizzle 0.2. A radar minute passes no
 *  code: the radar has measured the track itself. */
export const rainMmPerMinute = (rateMmH: number | null, code: string | undefined | null): number => {
  const gauge = finite(rateMmH) && rateMmH > 0 ? rateMmH : 0;
  let reported = 0;
  if (code && /(RA|SN|UP|PL|GR|GS)/.test(code)) reported = /\+/.test(code) ? 8 : /-/.test(code) ? 0.5 : 2.5;
  else if (code && /DZ/.test(code)) reported = 0.2;
  return Math.max(gauge, reported) / 60;
};
/** 0 dry .. 1 fully wet, from the water film (mm). */
export const wetnessOfFilm = (mm: number): number => (mm > 0 ? 1 - Math.exp(-mm / WET_FILM_MM) : 0);

/** How long a radar scan stands when the next is missing (the radar readout's staleness, SESSION_WEATHER.md). */
const RADAR_HOLD_MS = 10 * 60000;
/** A gauge minute's rate is the amount over this many minutes up to and including it (a gauge tips in 0.25 mm steps). */
const GAUGE_MINUTES = 15;

/** The rain rate (mm/h) of every minute, never ahead of the rain: no value reads a scan or a gauge minute after the
 *  minute it stands for. Radar: the latest scan at or before the minute's end (a scan stands at its reference time,
 *  every two minutes, so a minute takes the scan that closes it, else the one before), held until the next scan and
 *  for at most ten minutes, with no smoothing; for IMS 2026 (6756) the first rain scan, 20:22Z, is 4:21 PM's.
 *  Airport and HRRR (minutes no scan covers): the amount over the quarter hour up to the minute, as a rate. */
export const rainRates = (file: Pick<WeatherMinuteFile, 'minutes' | 'radar'>): Array<number | null> => {
  const rows = file.minutes;
  const scans = (file.radar?.scans ?? [])
    .filter((scan) => scan.status === 'ok' && finite(scan.meanMmH))
    .map((scan) => ({ ms: Date.parse(scan.t), mmH: scan.meanMmH as number }))
    .filter((scan) => Number.isFinite(scan.ms))
    .sort((a, b) => a.ms - b.ms);
  const gaugeMm = (row: WeatherMinuteRow) => (row.precipSrc === RADAR_SRC ? row.precipFallbackMm : row.precipMm);
  let k = -1;
  return rows.map((row, i) => {
    const end = Date.parse(row.t) + 60000;
    while (k + 1 < scans.length && scans[k + 1].ms <= end) k += 1;
    if (row.precipSrc === RADAR_SRC) {
      // a file without its scan list (none the site serves): the minute's own reading
      if (!file.radar?.scans) return finite(row.radarMmH) ? row.radarMmH : null;
      if (k >= 0 && end - scans[k].ms <= RADAR_HOLD_MS) return scans[k].mmH;
    }
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - GAUGE_MINUTES + 1); j <= i; j += 1) {
      const mm = gaugeMm(rows[j]);
      if (finite(mm)) {
        sum += mm * 60;
        count += 1;
      }
    }
    return count ? sum / count : null;
  });
};

interface Series {
  ms: number[];
  cloud: Array<number | null>;
  rate: Array<number | null>;
  rain: number[];
  wet: number[];
  water: number[];
  u: Array<number | null>;
  v: Array<number | null>;
  speed: Array<number | null>;
  gust: Array<number | null>;
}
const seriesOf = new WeakMap<WeatherMinuteFile, Series>();

/** Per-minute series, smoothed where the source steps: the airport's sky words (every five minutes) over a quarter of
 *  an hour, the wind (a two-minute mean, noisy minute to minute) over five minutes. The rain never looks ahead: the
 *  radar's steps with its scans, unsmoothed; the airport's over the four minutes up to the minute. */
const series = (file: WeatherMinuteFile): Series => {
  const cached = seriesOf.get(file);
  if (cached) return cached;
  const m = file.minutes;
  const n = m.length;
  const rawCloud = m.map((row) => (finite(row.cloudPct) ? row.cloudPct / 100 : finite(row.skyK) ? cloudOfK(row.skyK) : null));
  const rate = rainRates(file);
  // where the radar measured the track, its rain is the picture's; the airport's present weather (kilometres away)
  // adds rain only to minutes the radar did not cover
  const rawRain = m.map((row, i) => rainOf(rate[i], row.precipSrc === RADAR_SRC ? undefined : row.rainCode));
  const mean = (values: Array<number | null>, i: number, half: number) => {
    let sum = 0;
    let count = 0;
    for (let j = i - half; j <= i + half; j += 1) {
      const v = values[j];
      if (finite(v)) {
        sum += v;
        count += 1;
      }
    }
    return count ? sum / count : null;
  };
  const cloud = rawCloud.map((_, i) => mean(rawCloud, i, 7));
  const rain = rawRain.map((r, i) => {
    if (m[i].precipSrc === RADAR_SRC) return r;
    const past = rawRain.slice(Math.max(0, i - 3), i + 1);
    return past.reduce((sum, x) => sum + x, 0) / past.length;
  });
  const ux = m.map((row) => (finite(row.windKph) && finite(row.windDirDeg) ? row.windKph * Math.sin((row.windDirDeg * Math.PI) / 180) : null));
  const vx = m.map((row) => (finite(row.windKph) && finite(row.windDirDeg) ? row.windKph * Math.cos((row.windDirDeg * Math.PI) / 180) : null));
  const u = ux.map((_, i) => mean(ux, i, 2));
  const v = vx.map((_, i) => mean(vx, i, 2));
  const rawSpeed = m.map((row) => row.windKph);
  const speed = rawSpeed.map((_, i) => mean(rawSpeed, i, 2));
  const gust = m.map((_, i) => {
    let g: number | null = null;
    for (let j = i - 2; j <= i + 2; j += 1) {
      const x = m[j]?.gustKph;
      if (finite(x)) g = g === null ? x : Math.max(g, x);
    }
    return g;
  });
  // The water on the track: each minute's rain added, and a share drained or dried away (a time constant of
  // TRACK_DRY_MIN minutes), so the film holds what fell over about the last quarter of an hour. Never on a race called dry.
  const water: number[] = [];
  const wet: number[] = [];
  let film = 0;
  const keep = Math.exp(-1 / TRACK_DRY_MIN);
  for (let i = 0; i < n; i += 1) {
    // a radar minute adds what the radar saw over the track, whatever the call; elsewhere a race called dry stays dry
    film =
      m[i].precipSrc === RADAR_SRC
        ? film * keep + rainMmPerMinute(rate[i], null)
        : file.wetDry.call === 'dry'
          ? 0
          : film * keep + rainMmPerMinute(rate[i], m[i].rainCode);
    water.push(film);
    wet.push(wetnessOfFilm(film));
  }
  const out = { ms: m.map((row) => Date.parse(row.t)), cloud, rate, rain, wet, water, u, v, speed, gust };
  seriesOf.set(file, out);
  return out;
};

export interface MinuteAt {
  /** The moment read (UTC ms) and the minute it falls in. */
  atMs: number;
  t: string;
  inSession: boolean;
  airC: number | null;
  airSrc: string | null;
  trackC: number | null;
  trackSrc: string | null;
  windKph: number | null;
  windFromDeg: number | null;
  gustKph: number | null;
  windSrc: string | null;
  /** The minute's rain rate, mm/h (rainRates): the latest radar scan over the track at or before the minute's end,
   *  else the airport's or HRRR's precipitation over the quarter hour up to the minute. */
  rainMmH: number | null;
  precipSrc: string | null;
  /** 0 clear .. 1 overcast, for the light; and the sky in words' categories. */
  cloud: number | null;
  sky: 'clear' | 'partly' | 'overcast' | null;
  skySrc: string | null;
  skyCover: string | null;
  rainIntensity: number;
  /** 0 dry .. 1 fully wet: the track as the last quarter hour's rain left it. */
  wetness: number;
  /** The water standing on the track (mm), from which the wetness and any standing water (heavy rain) are drawn. */
  waterMm: number;
  /** The airports behind this moment's values, where they fell to the second one. */
  airStation: string | null;
  windStation: string | null;
  skyStation: string | null;
}

/** The weather at a moment of the file's span; null outside the span. Temperature, wind and sky ease between minutes;
 *  the rain is the moment's own minute's (it steps with the radar's scans), and the water on the track fills through
 *  the minute from what the minute before left. Nothing about the rain reads a later minute. */
export const minuteAt = (file: WeatherMinuteFile, atMs: number): MinuteAt | null => {
  const s = series(file);
  const n = s.ms.length;
  if (!n || atMs < s.ms[0] || atMs > s.ms[n - 1] + 60000) return null;
  // values stand at the middle of their minute; between two middles they ease from one to the next
  const pos = clamp((atMs - s.ms[0]) / 60000 - 0.5, 0, n - 1);
  const i = Math.floor(pos);
  const j = Math.min(n - 1, i + 1);
  const f = smooth(pos - i);
  const lerp = (a: number | null, b: number | null) => (finite(a) && finite(b) ? a + (b - a) * f : finite(a) ? a : finite(b) ? b : null);
  // the minute the moment falls in, and how far through it
  const cur = clamp(Math.floor((atMs - s.ms[0]) / 60000), 0, n - 1);
  const through = clamp((atMs - s.ms[cur]) / 60000, 0, 1);
  const filling = (values: number[]) => {
    const before = cur > 0 ? values[cur - 1] : values[cur];
    return before + (values[cur] - before) * through;
  };
  const row = file.minutes[cur];
  const u = lerp(s.u[i], s.u[j]);
  const v = lerp(s.v[i], s.v[j]);
  const speed = lerp(s.speed[i], s.speed[j]);
  const cloud = lerp(s.cloud[i], s.cloud[j]);
  const rate = s.rate[cur];
  return {
    atMs,
    t: row.t,
    inSession: row.inSession,
    airC: lerp(file.minutes[i].airC, file.minutes[j].airC),
    airSrc: row.airSrc,
    trackC: lerp(file.minutes[i].trackC, file.minutes[j].trackC),
    trackSrc: row.trackSrc,
    windKph: speed,
    windFromDeg: u !== null && v !== null && Math.hypot(u, v) > 0.05 ? (Math.atan2(u, v) * 180) / Math.PI + (Math.atan2(u, v) < 0 ? 360 : 0) : null,
    gustKph: lerp(s.gust[i], s.gust[j]),
    windSrc: row.windSrc,
    rainMmH: rate,
    precipSrc: row.precipSrc,
    cloud,
    sky: cloud === null ? null : cloud >= 0.8 ? 'overcast' : cloud >= 0.3 ? 'partly' : 'clear',
    skySrc: row.skySrc,
    skyCover: row.skyCover ?? null,
    rainIntensity: s.rain[cur] ?? 0,
    wetness: filling(s.wet),
    waterMm: filling(s.water),
    airStation: row.airStation ?? null,
    windStation: row.windStation ?? null,
    skyStation: row.skyStation ?? null
  };
};
