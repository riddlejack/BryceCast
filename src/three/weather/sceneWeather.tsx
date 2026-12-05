import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { uiDataPackage, type UiRaceWeather, type UiRaceWeatherMinute } from '../../data/uiDataPackage';
import { groupedSources, loadWeatherMinute, minuteAt, sourceWords, type MinuteAt, type WeatherMinuteFile } from '../../data/weatherMinute';
import { formatWind, windCardinal } from '../../app/format';
import { REVIEW_HOST, switchValue } from '../../review/switches';
import { wetDryCall, type WetDryCall } from '../../app/wetDry';

/* ============================================================================
 * The race hour's weather, as the 3D model and its stills draw it (career
 * round 2, Nov 17 2026). One adapter turns either source into one scene state:
 *
 *  1. careerLab.raceWeather (the data lane's block, all 175 races, keyed by
 *     sessionId: the official start-to-finish window, sky, wetDry and where it
 *     came from, rainMm, cloudPct, wind, gust, bearing, tempC, source). The
 *     source of truth. Wet or dry is read through app/wetDry.ts (series report
 *     > stations and race reports > reanalysis): a race reported or observed
 *     dry under modelled rain is drawn dry, its sky from the model's cloud, with
 *     no rain falling; a reported or observed wet one is drawn wet.
 *  2. The venue dossier's per-visit conditions (INDY NXT, Open-Meteo hourly
 *     archive for the race hour): only for a race the block lacks.
 *
 * INDY NXT races (grain 'minute', Dec 4 2026) carry minute weather: the race
 * window's figures measured at the track or the nearest airport where they
 * were, and on the replay (useReplayMinuteWeather) the sky, rain, wet and wind
 * at the replay's clock, eased minute to minute (live: true).
 *
 * Every number shown is the source's own; only the look (the sky category,
 * how hard the rain falls) is derived, from the source's own words and rain.
 * ==========================================================================*/

export type Sky = 'clear' | 'partly' | 'overcast' | 'rain' | 'storm';

export interface SceneWeather {
  sessionId: string;
  sky: Sky;
  /** The source's own words for the sky ("light drizzle"), when it has them. */
  skyWords: string | null;
  wet: boolean;
  /** 0..1, how hard the rain falls in the picture (derived from rainMm or the sky words); 0 when dry. */
  rainIntensity: number;
  rainMm: number | null;
  cloudPct: number | null;
  windKph: number | null;
  gustKph: number | null;
  /** The bearing the wind blows FROM, degrees from true north. */
  windFromDeg: number | null;
  tempC: number | null;
  source: { name: string; tier: 'observed' | 'measured' | 'modelled'; url: string | null };
  /** Minute weather (INDY NXT): the race record's minute summary, for each value's source in words. */
  minute?: UiRaceWeatherMinute | null;
  trackC?: number | null;
  /** The replay's minute weather at its clock: 0 clear to 1 overcast for the light, the track's wetness 0..1, and the
   *  moment's readings. The model moves these in place (weatherScene update) instead of rebuilding. */
  live?: boolean;
  cloud?: number | null;
  wetness?: number;
  /** The water on the track (mm): standing water (the sheen's puddles) only from heavy or long rain. */
  waterMm?: number;
  at?: MinuteAt | null;
  /** The race hour as a moment, for the sun's position: the source's local hour in the venue's time zone, as UTC
   *  milliseconds. Null where the source gives no hour or no zone is known (the model keeps the kit's own sun). */
  raceAt: { utcMs: number; local: string; zone: string | null } | null;
  /** Wet or dry and who called it (app/wetDry.ts: series report > observed > modelled); null from the dossier. */
  track: WetDryCall | null;
  /** What the figures cover: the race from its official start to its end, the race hour, or race day 09:00-18:00. */
  span: 'race' | 'hour' | 'day';
}

type Row = Record<string, unknown>;
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/* The venues' time zones, exactly as the weather producer asked Open-Meteo for each venue's hours (timezone= in
 * every request, analysis/context-event-narrative-layer/output/source_evidence_lineage.csv), so `observedAt` is
 * the local wall-clock hour in that zone. Keyed by the venue dossier's venueId. */
const VENUE_ZONE: Record<string, string> = {
  track_barber_motorsports_park: 'America/Chicago',
  track_indianapolis_motor_speedway_road_course: 'America/Indiana/Indianapolis',
  track_iowa_speedway: 'America/Chicago',
  track_mid_ohio_sports_car_course: 'America/New_York',
  track_nashville_superspeedway: 'America/Chicago',
  track_portland_international_raceway: 'America/Los_Angeles',
  track_road_america: 'America/Chicago',
  track_streets_of_arlington: 'America/Chicago',
  track_streets_of_detroit: 'America/Detroit',
  track_streets_of_st_petersburg: 'America/New_York',
  track_the_milwaukee_mile: 'America/Chicago',
  track_weathertech_raceway_laguna_seca: 'America/Los_Angeles',
  track_world_wide_technology_raceway: 'America/Chicago'
};

/** The zone's offset from UTC at a moment, in ms. */
const zoneOffsetMs = (utcMs: number, zone: string): number => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second')) - utcMs;
};

/** "2024-04-28T10:00" on the clocks of a zone, as a UTC moment (ms); null if it does not parse. */
const wallToUtc = (wall: string, zone: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(wall);
  if (!m) return null;
  try {
    const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    const first = guess - zoneOffsetMs(guess, zone);
    const off = zoneOffsetMs(first, zone);
    return guess - off;
  } catch {
    return null;
  }
};

/** A race-hour moment from the source: an ISO time with its own offset is taken as it is; a bare local hour needs the zone. */
const raceAtOf = (value: unknown, zone: string | null): SceneWeather['raceAt'] => {
  const text = typeof value === 'string' ? value : value && typeof value === 'object' ? str((value as Row).start) ?? str((value as Row).startsAt) : null;
  if (!text) return null;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const t = Date.parse(text);
    return Number.isFinite(t) ? { utcMs: t, local: text, zone } : null;
  }
  if (!zone) return null;
  const t = wallToUtc(text, zone);
  return t === null ? null : { utcMs: t, local: text, zone };
};

/** Sky words (Open-Meteo's WMO descriptions, or a category name) to a sky category. */
export const skyOf = (words: string | null, wet = false): Sky | null => {
  if (!words) return wet ? 'rain' : null;
  const w = words.toLowerCase();
  if (/thunder|storm/.test(w)) return 'storm';
  if (/rain|drizzle|shower|sleet|snow/.test(w)) return 'rain';
  if (/partly|mostly cloudy|broken|scattered/.test(w)) return 'partly';
  if (/overcast|fog|mist|cloudy/.test(w)) return 'overcast';
  if (/clear|sun|fair/.test(w)) return 'clear';
  return null;
};

const rainIntensityOf = (sky: Sky, words: string | null, rainMm: number | null, wet: boolean): number => {
  if (sky !== 'rain' && sky !== 'storm') return 0;
  if (rainMm !== null && rainMm > 0) return Math.max(0.15, Math.min(1, Math.sqrt(rainMm / 6)));
  const w = (words ?? '').toLowerCase();
  if (/heavy|violent|storm|thunder/.test(w)) return 0.95;
  if (/moderate/.test(w)) return 0.6;
  if (/light|drizzle|slight/.test(w)) return 0.3;
  return wet ? 0.45 : 0.35;
};

/** One row of careerLab.raceWeather (the data lane's shape) to a scene state. */
const fromRaceWeather = (row: Row, zone: string | null, fallbackAt: SceneWeather['raceAt']): SceneWeather | null => {
  const sessionId = str(row.sessionId);
  if (!sessionId) return null;
  const call = wetDryCall(row as never);
  const wetDry = call?.state ?? null;
  const wet = wetDry === 'wet' || wetDry === 'mixed';
  const rawSky = str(row.sky);
  let sky = (['clear', 'partly', 'overcast', 'rain', 'storm'] as const).find((s) => s === rawSky) ?? skyOf(rawSky, wet);
  if (!sky) return null;
  // a report or the stations say the track stayed dry: no rain falls in the picture, whatever the model's sky; the
  // sky is drawn from the model's own cloud cover instead
  const dryOverModelRain = Boolean(call && !call.rainMayFall && (sky === 'rain' || sky === 'storm'));
  if (dryOverModelRain) {
    const cloud = num(row.cloudPct);
    sky = cloud === null || cloud >= 70 ? 'overcast' : cloud >= 25 ? 'partly' : 'clear';
  }
  const source = (row.source ?? {}) as Row;
  const rainMm = num(row.rainMm);
  const minute = row.grain === 'minute' && row.minute ? (row.minute as UiRaceWeatherMinute) : null;
  // the window's start is the official start on the venue's clocks; its zone is the one the source asked for
  const window = (row.window ?? null) as Row | null;
  const urlZone = /[?&]timezone=([^&]+)/.exec(str(source.url) ?? '')?.[1];
  const ownZone = urlZone ? decodeURIComponent(urlZone) : zone;
  const raceAt = minute
    ? raceAtOf(minute.window.start, minute.timezone) ?? fallbackAt
    : window && str(window.basis) === 'race_day'
      ? fallbackAt
      : raceAtOf(window ?? row.window, ownZone) ?? fallbackAt;
  return {
    sessionId,
    sky,
    // the model's own words would say rain over a race the stations or a report call dry: the cloud's category instead
    skyWords: dryOverModelRain ? null : str(row.skyWords) ?? null,
    wet,
    rainIntensity: rainIntensityOf(sky, str(row.skyWords), rainMm, wet) * (wetDry === 'mixed' ? 0.7 : 1),
    rainMm,
    cloudPct: num(row.cloudPct),
    windKph: num(row.windKph),
    gustKph: num(row.gustKph),
    windFromDeg: num(row.windFromDeg),
    tempC: num(row.tempC),
    source: { name: str(source.name) ?? 'Race-hour weather', tier: source.tier === 'observed' ? 'observed' : source.tier === 'measured' ? 'measured' : 'modelled', url: str(source.url) },
    minute,
    trackC: num(row.trackC),
    raceAt,
    span: window && str(window.basis) === 'race_day' ? 'day' : window ? 'race' : 'hour',
    track: call
  };
};

/** One venue-dossier visit's conditions to a scene state. */
const fromDossier = (sessionId: string, c: Row, zone: string | null): SceneWeather | null => {
  const words = str(c.sky);
  const wet = str(c.wetDry) === 'wet';
  const sky = skyOf(words, wet);
  if (!sky) return null;
  return {
    sessionId,
    sky,
    skyWords: words,
    wet,
    rainIntensity: rainIntensityOf(sky, words, null, wet),
    rainMm: null,
    cloudPct: null,
    windKph: num(c.windSpeedKph),
    gustKph: num(c.windGustKph),
    windFromDeg: num(c.windDirectionDeg),
    tempC: num(c.ambientTempC),
    source: {
      name: str(c.source) ?? 'Open-Meteo Historical Weather API hourly archive',
      tier: c.sourceType === 'observed_station' || c.sourceType === 'trackside_official' ? 'observed' : 'modelled',
      url: 'https://open-meteo.com/en/docs/historical-weather-api'
    },
    raceAt: raceAtOf(c.observedAt, zone),
    span: 'hour',
    track: null
  };
};

let table: Map<string, SceneWeather> | null = null;
const weatherTable = (): Map<string, SceneWeather> => {
  if (table) return table;
  table = new Map();
  const screens = (uiDataPackage as unknown as { screens?: Row }).screens ?? {};
  // the venue dossier first, so the career-wide block (when it lands) overrides it race by race
  const dossier = (screens.venueDossier ?? {}) as { venues?: Array<{ venueId: string; visits?: Array<{ sessionId: string; conditions: Row | null }> }> };
  const zoneOf = new Map<string, string | null>();
  for (const venue of dossier.venues ?? []) {
    const zone = VENUE_ZONE[venue.venueId] ?? null;
    for (const visit of venue.visits ?? []) {
      zoneOf.set(visit.sessionId, zone);
      if (!visit.conditions) continue;
      const w = fromDossier(visit.sessionId, visit.conditions, zone);
      if (w) table.set(w.sessionId, w);
    }
  }
  const lab = (screens.careerLab ?? {}) as Row;
  const block = lab.raceWeather as unknown;
  const rows: Row[] = Array.isArray(block)
    ? (block as Row[])
    : block && typeof block === 'object'
      ? Object.entries(block as Record<string, Row>).map(([key, row]) => ({ sessionId: key, ...(row ?? {}) }))
      : [];
  for (const row of rows) {
    const id = str(row.sessionId);
    const w = fromRaceWeather(row, id ? zoneOf.get(id) ?? null : null, id ? table.get(id)?.raceAt ?? null : null);
    if (w) table.set(w.sessionId, w);
  }
  return table;
};

/* A small local fixture for checks (review copy only): ?wxfixture=rain|overcast|sun|wind|storm|calm */
const FIXTURE: Record<string, Omit<SceneWeather, 'sessionId'>> = {
  sun: { sky: 'clear', skyWords: 'clear sky', wet: false, rainIntensity: 0, rainMm: 0, cloudPct: 5, windKph: 9, gustKph: 18, windFromDeg: 225, tempC: 27, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' },
  overcast: { sky: 'overcast', skyWords: 'overcast', wet: false, rainIntensity: 0, rainMm: 0, cloudPct: 100, windKph: 14, gustKph: 26, windFromDeg: 300, tempC: 16, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' },
  rain: { sky: 'rain', skyWords: 'moderate rain', wet: true, rainIntensity: 0.6, rainMm: 2.2, cloudPct: 100, windKph: 16, gustKph: 34, windFromDeg: 200, tempC: 14, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' },
  storm: { sky: 'storm', skyWords: 'thunderstorm', wet: true, rainIntensity: 1, rainMm: 7, cloudPct: 100, windKph: 30, gustKph: 62, windFromDeg: 250, tempC: 22, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' },
  wind: { sky: 'partly', skyWords: 'partly cloudy', wet: false, rainIntensity: 0, rainMm: 0, cloudPct: 45, windKph: 38, gustKph: 64, windFromDeg: 270, tempC: 19, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' },
  calm: { sky: 'clear', skyWords: 'clear sky', wet: false, rainIntensity: 0, rainMm: 0, cloudPct: 0, windKph: 0, gustKph: 4, windFromDeg: null, tempC: 24, source: { name: 'fixture', tier: 'modelled', url: null }, raceAt: null, track: null, span: 'hour' }
};

/** The weather for a race, or null where no source has it. */
export const sceneWeatherFor = (sessionId: string | null | undefined): SceneWeather | null => {
  if (!sessionId) return null;
  if (REVIEW_HOST) {
    const fixture = switchValue('wxfixture');
    // a fixture keeps the race's own hour, so its sun still stands where it stood that day
    if (fixture && FIXTURE[fixture]) return { sessionId, ...FIXTURE[fixture], raceAt: weatherTable().get(sessionId)?.raceAt ?? null };
  }
  return weatherTable().get(sessionId) ?? null;
};

/** The weather review switch: 'arrow' (default), 'sock', or 'off' (no weather on the models at all). */
export type WeatherTake = 'arrow' | 'sock' | 'off';
export const weatherTake = (search?: URLSearchParams): WeatherTake => {
  const value = switchValue('wx', search);
  return value === 'sock' || value === 'off' ? value : 'arrow';
};

/** The sun review switch: 'race' (default), the sun where it stood at the race hour; 'fixed', the kit's own sun. */
export const sunTake = (search?: URLSearchParams): 'race' | 'fixed' => (switchValue('wxsun', search) === 'fixed' ? 'fixed' : 'race');

/** "light drizzle, wind 8 mph WSW, gusts 27" in the house wind grammar (the model's sky and wind; a modelled wet
 *  track joins them, a reported or observed one is named apart by weatherCaption). */
export const weatherWords = (w: SceneWeather): string => {
  const sky = w.skyWords ?? { clear: 'clear', partly: 'partly cloudy', overcast: 'overcast', rain: 'rain', storm: 'thunderstorm' }[w.sky];
  const modelTrack = w.track ? (w.track.tier === 'modelled' && w.track.state !== 'dry' ? w.track.words : null) : w.wet && w.sky !== 'rain' && w.sky !== 'storm' ? 'a wet track' : null;
  const parts = [modelTrack ? `${sky}, ${modelTrack}` : sky];
  if (w.windKph !== null) {
    const mph = Math.round(w.windKph / 1.609344);
    const wind = formatWind(mph, mph > 0 ? windCardinal(w.windFromDeg) : null);
    const gust = w.gustKph !== null ? Math.round(w.gustKph / 1.609344) : null;
    parts.push(mph > 0 ? `wind ${wind}${gust !== null && gust > mph + 4 ? `, gusts ${gust}` : ''}` : 'calm');
  }
  return parts.join(', ');
};

const fahrenheit = (c: number | null | undefined) => (typeof c === 'number' && Number.isFinite(c) ? `${Math.round((c * 9) / 5 + 32)}°F` : null);

/** Minute weather's caption: the readings, then where each was measured, grouped ("Track and air measured at the
 *  track; sky, wind and rain measured at Milwaukee Mitchell International, 12 km away."). Over the race: its means;
 *  on the replay: the moment's readings at the clock. */
const minuteCaption = (w: SceneWeather): string => {
  const m = w.minute as UiRaceWeatherMinute;
  const at = w.live ? w.at ?? null : null;
  const stations = m.stations;
  const top = (src: Record<string, number>) => Object.entries(src ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const when = at ? `At ${clockOf(at.atMs, m.timezone)}` : 'During the race';
  const track = fahrenheit(at ? at.trackC : w.trackC);
  const air = fahrenheit(at ? at.airC : w.tempC);
  const temps = [track ? `track ${track}` : null, air ? `air ${air}` : null].filter(Boolean).join(', ');
  // the track's call in its own words; a measured one shares the rain's source, any other names its own
  // (a replay's moment leaves it out: "dry at the start, then rain" at a dry minute reads as a forecast)
  const call = w.track && !at ? (w.track.tier === 'measured' ? w.track.words : `${w.track.words} (${w.track.tierWords})`) : null;
  const sources = groupedSources([
    ['track', sourceWords(at ? at.trackSrc : top(m.track.src), stations)],
    ['air', sourceWords(at ? at.airSrc : top(m.air.src), stations, at?.airStation)],
    ['sky', sourceWords(at ? at.skySrc : top(m.sky.src), stations, at?.skyStation)],
    ['wind', sourceWords(at ? at.windSrc : top(m.wind.src), stations, at?.windStation)],
    ['rain', sourceWords(at ? at.precipSrc : top(m.precip.src), stations)]
  ]);
  return `${when}: ${[weatherWords(w), temps, call].filter(Boolean).join('; ')}. ${sources}`;
};

/** "10:42" on the track's clock. */
export const clockOf = (utcMs: number, zone: string): string => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(utcMs));
  } catch {
    return new Date(utcMs).toISOString().slice(11, 16);
  }
};

/** One clause for the model's caption, each part naming its source:
 *  "During the race: overcast, wind 8 mph W (modeled, Open-Meteo); dry track (observed, NOAA)."
 *  Minute weather (INDY NXT) names a source per value instead; any other race is the model's hourly average. */
export const weatherCaption = (w: SceneWeather): string => {
  if (w.minute) return minuteCaption(w);
  const who = /open-meteo/i.test(w.source.name) ? 'Open-Meteo' : w.source.name;
  const when = w.span === 'race' ? 'During the race' : w.span === 'day' ? 'On race day' : 'Race hour';
  const track = w.track && w.track.tier !== 'modelled' ? `; ${w.track.words} (${w.track.tierWords})` : '';
  // every series but INDY NXT: the ECMWF model's hourly average over the race, said as such
  const how = w.span === 'race' && w.source.tier === 'modelled' && who === 'Open-Meteo' ? 'hourly model average' : w.source.tier === 'modelled' ? 'modeled' : w.source.tier;
  return `${when}: ${weatherWords(w)} (${how}, ${who})${track}.`;
};

/* ---------- the replay's minute weather ---------- */

/** The race's minute file, once loaded (null until then, or where the race has none). */
export const useWeatherMinuteFile = (sessionId: string | null | undefined): { file: WeatherMinuteFile | null; minute: UiRaceWeatherMinute | null } => {
  const row: UiRaceWeather | undefined = sessionId ? uiDataPackage.screens.careerLab.raceWeather?.[sessionId] : undefined;
  const minute = row?.grain === 'minute' ? row.minute ?? null : null;
  const [file, setFile] = useState<WeatherMinuteFile | null>(null);
  useEffect(() => {
    setFile(null);
    if (!minute?.file) return undefined;
    let alive = true;
    loadWeatherMinute(minute.file).then((loaded) => {
      if (alive) setFile(loaded);
    });
    return () => {
      alive = false;
    };
  }, [minute?.file]);
  return { file, minute };
};

/** The weather a moment of the minute file shows on the model: the race's own scene state with the moment's light,
 *  rain, wet and wind, eased. */
export const minuteSceneWeather = (base: SceneWeather, at: MinuteAt): SceneWeather => {
  const raining = at.rainIntensity > 0.03;
  const sky: Sky = raining ? (base.sky === 'storm' ? 'storm' : 'rain') : at.sky ?? base.sky;
  return {
    ...base,
    sky,
    skyWords: raining ? (at.rainIntensity >= 0.6 ? 'heavy rain' : at.rainIntensity >= 0.35 ? 'rain' : 'light rain') : null,
    wet: at.wetness > 0.02,
    rainIntensity: raining ? at.rainIntensity : 0,
    rainMm: base.rainMm,
    cloudPct: at.cloud === null ? base.cloudPct : Math.round(at.cloud * 100),
    windKph: at.windKph,
    gustKph: at.gustKph,
    windFromDeg: at.windFromDeg,
    tempC: at.airC,
    trackC: at.trackC,
    raceAt: { utcMs: at.atMs, local: at.t, zone: base.minute?.timezone ?? base.raceAt?.zone ?? null },
    live: true,
    cloud: at.cloud,
    wetness: at.wetness,
    waterMm: at.waterMm,
    at
  };
};

/** The replay clock's offset from UTC, ms. Replays rebuilt from RaceTools files (2024-2025) run on the track's wall
 *  clock written as UTC ("10:34Z" for a 10:34 local green flag); Race Control and Timing71 replays run on UTC. Of
 *  the two readings, the one that puts the replay's green flag nearer the race record's is taken (0 where the
 *  replay names no green flag). */
export const replayClockShiftMs = (greenAt: string | null | undefined, file: Pick<WeatherMinuteFile, 'window' | 'timezone'>): number => {
  const green = greenAt ? Date.parse(greenAt) : NaN;
  const start = Date.parse(file.window.start);
  if (!Number.isFinite(green) || !Number.isFinite(start)) return 0;
  const wall = -zoneOffsetMs(start, file.timezone);
  return Math.abs(green + wall - start) < Math.abs(green - start) ? wall : 0;
};

/** The replay's weather at its clock (`clock` returns the replay's moment; `greenAt`, the replay's green flag, sets
 *  its offset from UTC): read about four times a second; the sky and wind ease minute to minute, and the rain steps
 *  with the radar's scans, never ahead of the minute it fell in (minuteAt). Null where the race has no minute weather
 *  or the clock is outside the file's span (the race's own weather stands). */
export const useReplayMinuteWeather = (sessionId: string | null | undefined, clock: () => number | null, greenAt?: string | null): SceneWeather | null => {
  const { file } = useWeatherMinuteFile(sessionId);
  const base = useMemo(() => sceneWeatherFor(sessionId ?? null), [sessionId]);
  const [now, setNow] = useState<SceneWeather | null>(null);
  useEffect(() => {
    setNow(null);
    if (!file || !base?.minute) return undefined;
    let shown = '';
    const shift = replayClockShiftMs(greenAt, file);
    const read = () => {
      const raw = clock();
      const atMs = raw === null ? null : raw + shift;
      const at = atMs === null ? null : minuteAt(file, atMs);
      // a new reading every 5 s of race time: the light and the arrow move in small steps the eye reads as motion. The
      // steps start on the minute, so a minute's rain shows from its first second.
      const key = at ? String(Math.floor(at.atMs / 5000)) : 'none';
      if (key === shown) return;
      shown = key;
      setNow(at ? minuteSceneWeather(base, at) : null);
    };
    read();
    const id = window.setInterval(read, 250);
    return () => window.clearInterval(id);
  }, [file, base, clock, greenAt]);
  return now;
};

/* ---------- the page says which race the models below it show ---------- */

const TrackWeatherContext = createContext<SceneWeather | null | undefined>(undefined);

/** Every 3D model and still below this draws the race's weather (the Tracks
 *  page's selected race, the replay). `weather` overrides the lookup. */
export const TrackWeatherProvider = ({ sessionId, weather, children }: { sessionId?: string | null; weather?: SceneWeather | null; children: ReactNode }) => {
  const value = useMemo(() => (weather !== undefined ? weather : sceneWeatherFor(sessionId ?? null)), [weather, sessionId]);
  return <TrackWeatherContext.Provider value={value}>{children}</TrackWeatherContext.Provider>;
};

/** The weather a model or still should draw: its own prop if given (null: none), else the page's. */
export const useTrackWeather = (own?: SceneWeather | null): SceneWeather | null => {
  const fromPage = useContext(TrackWeatherContext);
  if (own !== undefined) return own;
  return fromPage ?? null;
};

/** True inside a TrackWeatherProvider: the page draws weather on its models and stills. */
export const usePageDrawsWeather = (): boolean => useContext(TrackWeatherContext) !== undefined;
