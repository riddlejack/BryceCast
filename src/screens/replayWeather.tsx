// The weather at a replay's clock (INDY NXT, minute by minute), each reading with its source: on the Tracks page's
// replay and the Live page's full replay, over the same 3D track the readings drive.
//
// The readout never moves the page. Its box holds, out of sight, every reading the race's minute file can show (each
// slot's longest wording, the longest source sentence), stacked under the live one, so the box is as tall as the
// race's longest readout at the page's width from the first frame: a reading that wraps fills room already held
// instead of pushing the track down (December 5: "Rain, 1.4 mm an hour" wrapped for a few frames at 4:21 PM in IMS
// 2026 and the track jumped 24 px).
import { useMemo } from 'react';
import { formatWind, windCardinal } from '../app/format';
import type { UiRaceWeatherMinute } from '../data/uiDataPackage';
import { groupedSources, minuteAt, sourceWords, type MinuteAt, type WeatherMinuteFile } from '../data/weatherMinute';
import { clockOf, useWeatherMinuteFile, type SceneWeather } from '../three/weather/sceneWeather';
import './replayWeather.css';

const f = (c: number | null) => (c === null ? null : `${Math.round((c * 9) / 5 + 32)}°F`);
const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

/** The slots of the readings line, in order. */
const SLOTS = ['track', 'air', 'wind', 'rain', 'sky'] as const;
type Slot = (typeof SLOTS)[number];

export interface ReadoutWords {
  clock: string;
  slots: Partial<Record<Slot, string>>;
  sources: string;
}

/** The readout's words at a moment of the minute file. */
export const readoutWords = (at: MinuteAt, m: Pick<UiRaceWeatherMinute, 'stations' | 'timezone'>, wetness: number | undefined): ReadoutWords => {
  const mph = at.windKph === null ? null : Math.round(at.windKph / 1.609344);
  const gust = at.gustKph === null ? null : Math.round(at.gustKph / 1.609344);
  const wind = mph === null ? null : mph <= 0 ? 'calm' : `${formatWind(mph, windCardinal(at.windFromDeg))}${gust !== null && gust > mph + 4 ? `, gusts ${gust}` : ''}`;
  const rain =
    at.rainMmH !== null && at.rainMmH >= 0.1
      ? `rain, ${at.rainMmH.toFixed(1)} mm an hour`
      : at.rainIntensity > 0.03
        ? 'light rain'
        : wetness !== undefined && wetness > 0.1
          ? 'no rain, track wet'
          : 'no rain';
  const sky = { clear: 'clear', partly: 'partly cloudy', overcast: 'overcast' }[at.sky ?? 'partly'];
  // the sources, grouped: "Track and air measured at the track; wind, rain and sky measured at Indianapolis
  // International, 14 km away."
  const sources = groupedSources([
    ['track', sourceWords(at.trackSrc, m.stations)],
    ['air', sourceWords(at.airSrc, m.stations, at.airStation)],
    ['wind', sourceWords(at.windSrc, m.stations, at.windStation)],
    ['rain', sourceWords(at.precipSrc, m.stations)],
    ['sky', sourceWords(at.skySrc, m.stations, at.skyStation)]
  ]);
  const slots: ReadoutWords['slots'] = {};
  if (at.trackC !== null) slots.track = `Track ${f(at.trackC)}`;
  if (at.airC !== null) slots.air = `Air ${f(at.airC)}`;
  if (wind) slots.wind = `Wind ${wind}`;
  slots.rain = capital(rain);
  slots.sky = capital(sky);
  return { clock: clockOf(at.atMs, m.timezone), slots, sources };
};

/** Every wording each slot can take over the file (read every 2.5 s, finer than the replay's 5 s readings), with
 *  wordings that differ only in their digits kept once (the line's digits are tabular, all one width). */
interface ReadoutRoom {
  clock: string[];
  slots: Record<Slot, string[]>;
  sources: string[];
}
const roomOf = new WeakMap<WeatherMinuteFile, ReadoutRoom>();
export const readoutRoom = (file: WeatherMinuteFile, m: Pick<UiRaceWeatherMinute, 'stations' | 'timezone'>): ReadoutRoom => {
  const cached = roomOf.get(file);
  if (cached) return cached;
  const seen = new Map<string, Map<string, string>>();
  const add = (kind: string, text: string) => {
    if (!seen.has(kind)) seen.set(kind, new Map());
    const key = kind === 'sources' ? text : text.replace(/\d/g, '0');
    if (!seen.get(kind)!.has(key)) seen.get(kind)!.set(key, text);
  };
  const first = Date.parse(file.minutes[0]?.t ?? '');
  const last = Date.parse(file.minutes.at(-1)?.t ?? '') + 60_000;
  for (let ms = first; Number.isFinite(ms) && ms <= last; ms += 2_500) {
    const at = minuteAt(file, ms);
    if (!at) continue;
    const words = readoutWords(at, m, at.wetness);
    add('clock', words.clock);
    for (const slot of SLOTS) if (words.slots[slot]) add(slot, words.slots[slot]!);
    add('sources', words.sources);
  }
  const list = (kind: string) => [...(seen.get(kind)?.values() ?? [])];
  const room: ReadoutRoom = {
    clock: list('clock'),
    slots: Object.fromEntries(SLOTS.map((slot) => [slot, list(slot)])) as Record<Slot, string[]>,
    sources: list('sources')
  };
  roomOf.set(file, room);
  return room;
};

/** INDY NXT: the weather at the replay's clock, minute by minute, each reading with its source, in a box that holds
 *  the race's longest readout. `sessionId` is the race whose minute file the replay reads; nothing shows for a race
 *  without one. */
export const ReplayWeatherReadout = ({ weather, sessionId }: { weather: SceneWeather | null; sessionId: string | null | undefined }) => {
  const { file, minute } = useWeatherMinuteFile(sessionId);
  const room = useMemo(() => (file && minute ? readoutRoom(file, minute) : null), [file, minute]);
  // The box shows once it can hold every reading, so the first one never moves the page either.
  if (!minute || !room) return null;
  const at = weather?.at ?? null;
  const m = weather?.minute ?? minute;
  const words = at ? readoutWords(at, m, weather?.wetness) : null;
  return (
    <div className="replay-weather">
      <div className="replay-weather__room" aria-hidden="true" data-replay-weather-room>
        <p className="replay-weather__now tnum">
          <span>{room.clock.map((text) => <span key={text}>{text}</span>)}</span>
          {SLOTS.filter((slot) => room.slots[slot].length).map((slot) => (
            <span key={slot}>{room.slots[slot].map((text) => <span key={text}>{text}</span>)}</span>
          ))}
        </p>
        <p className="replay-weather__src">{room.sources.map((text) => <span key={text}>{text}</span>)}</p>
      </div>
      {words ? (
        <div className="replay-weather__live" data-tracks-replay-weather data-replay-weather>
          <p className="replay-weather__now tnum">
            <span className="replay-weather__clock">{words.clock}</span>
            {SLOTS.map((slot) => (words.slots[slot] ? <span key={slot}>{words.slots[slot]}</span> : null))}
          </p>
          <p className="replay-weather__src">{words.sources}</p>
        </div>
      ) : null}
    </div>
  );
};
