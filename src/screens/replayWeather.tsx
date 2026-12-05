// The weather at a replay's clock (INDY NXT, minute by minute), each reading with its source: on the Tracks page's
// replay and the Live page's full replay, over the same 3D track the readings drive.
import { formatWind, windCardinal } from '../app/format';
import { groupedSources, sourceWords } from '../data/weatherMinute';
import { clockOf, type SceneWeather } from '../three/weather/sceneWeather';
import './replayWeather.css';

const f = (c: number | null) => (c === null ? null : `${Math.round((c * 9) / 5 + 32)}°F`);

/** INDY NXT: the weather at the replay's clock, minute by minute, each reading with its source. */
export const ReplayWeatherReadout = ({ weather }: { weather: SceneWeather }) => {
  const at = weather.at;
  const m = weather.minute;
  if (!at || !m) return null;
  const mph = at.windKph === null ? null : Math.round(at.windKph / 1.609344);
  const gust = at.gustKph === null ? null : Math.round(at.gustKph / 1.609344);
  const wind = mph === null ? null : mph <= 0 ? 'calm' : `${formatWind(mph, windCardinal(at.windFromDeg))}${gust !== null && gust > mph + 4 ? `, gusts ${gust}` : ''}`;
  const rain =
    at.rainMmH !== null && at.rainMmH >= 0.1
      ? `rain, ${at.rainMmH.toFixed(1)} mm an hour`
      : at.rainIntensity > 0.03
        ? 'light rain'
        : weather.wetness !== undefined && weather.wetness > 0.1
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
  return (
    <div className="replay-weather" data-tracks-replay-weather data-replay-weather>
      <p className="replay-weather__now tnum">
        <span className="replay-weather__clock">{clockOf(at.atMs, m.timezone)}</span>
        {at.trackC !== null ? <span>Track {f(at.trackC)}</span> : null}
        {at.airC !== null ? <span>Air {f(at.airC)}</span> : null}
        {wind ? <span>Wind {wind}</span> : null}
        <span>{rain[0].toUpperCase() + rain.slice(1)}</span>
        <span>{sky[0].toUpperCase() + sky.slice(1)}</span>
      </p>
      <p className="replay-weather__src">{sources}</p>
    </div>
  );
};
