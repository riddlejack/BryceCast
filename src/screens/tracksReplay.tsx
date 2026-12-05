import { useState } from 'react';
import { Link } from '../app/router';
import { formatWind, ordinal, windCardinal } from '../app/format';
import type { LiveReadiness, ReplaySourceGap } from '../app/useReadiness';
import type { ReplaySession } from '../app/useReplaySession';
import type { LiveSessionHistory } from '../data/liveHistoryModel';
import { replayDeepLinkQuery } from '../data/liveRaceShellModel';
import { uiDataPackage } from '../data/uiDataPackage';
import { groupedSources, sourceWords } from '../data/weatherMinute';
import { TrackWeatherProvider, clockOf, useReplayMinuteWeather, type SceneWeather } from '../three/weather/sceneWeather';
import { ReplayBar, replayDeskPhaseOf, useReplayStage } from './LiveScreen';
import { TrackPanel } from './liveParts';
import { RaceBar } from './liveRaceBar';
import { ReplayGapSkippedNote, ReplaySourceGapNotice } from './replaySourceGap';
import './live.css';

const f = (c: number | null) => (c === null ? null : `${Math.round((c * 9) / 5 + 32)}°F`);

/** INDY NXT: the weather at the replay's clock, minute by minute, each reading with its source. */
const ReplayWeatherReadout = ({ weather }: { weather: SceneWeather }) => {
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
    <div className="tracks-replay__weather" data-tracks-replay-weather>
      <p className="tracks-replay__weather-now tnum">
        <span className="tracks-replay__weather-clock">{clockOf(at.atMs, m.timezone)}</span>
        {at.trackC !== null ? <span>Track {f(at.trackC)}</span> : null}
        {at.airC !== null ? <span>Air {f(at.airC)}</span> : null}
        {wind ? <span>Wind {wind}</span> : null}
        <span>{rain[0].toUpperCase() + rain.slice(1)}</span>
        <span>{sky[0].toUpperCase() + sky.slice(1)}</span>
      </p>
      <p className="tracks-replay__weather-src">{sources}</p>
    </div>
  );
};

/**
 * The replay on the Tracks page (round 8): the same race as /live — the same
 * clock, bar, field, turn fill and formation start — on the page's own 3D
 * track, without the Live desk's running order and Bryce column. Everything
 * here is the Live page's own parts (useReplayStage, ReplayBar, RaceBar,
 * TrackPanel); this file only arranges them.
 */
const TracksReplay = ({
  replay,
  payload,
  history,
  sourceGap,
  sessionId,
  onExit
}: {
  replay: ReplaySession;
  payload: LiveReadiness | null;
  history: LiveSessionHistory | null;
  sourceGap: ReplaySourceGap | null;
  /** The canonical race being replayed (the pickers' race). */
  sessionId: string;
  onExit: () => void;
}) => {
  const { framed, phase } = replayDeskPhaseOf(payload, sourceGap);
  const stage = useReplayStage({ payload: framed, phase, history, sessionKind: 'race', replay });
  const [hoverCar, setHoverCar] = useState<string | null>(null);
  // INDY NXT: the sky, rain, wet and wind on the track follow the replay's clock, minute by minute
  const minuteWeather = useReplayMinuteWeather(sessionId, stage.virtualNow, replay.greenFlagAt);

  // His place, beside the flag and lap: the grid slot on the formation lap,
  // then the running position. A fixed width, so a change never moves the bar.
  const startPosition =
    (uiDataPackage.screens.raceDebrief.seasonIndex ?? []).find((row) => row.sessionId === sessionId)?.startPosition ?? null;
  // The running place is the stage's one reading, the same the race bar shows.
  const place =
    stage.shownPhase === 'prestart'
      ? startPosition
        ? `Starts ${ordinal(startPosition)}`
        : null
      : stage.place !== null
        ? `Bryce P${stage.place}`
        : null;

  const liveHref = `/live${replayDeepLinkQuery(replay.getReplayParams()) || `?replay=${encodeURIComponent(replay.session?.sessionKey ?? '')}`}&from=${encodeURIComponent(sessionId)}`;

  return (
    <section className="tracks-replay" data-tracks-replay data-desk-phase={stage.shownPhase} aria-label="The race, replayed on the track">
      <ReplayGapSkippedNote replay={replay} />
      {sourceGap ? <ReplaySourceGapNotice gap={sourceGap} replay={replay} /> : null}
      <ReplayBar
        replay={replay}
        payload={framed}
        onExit={onExit}
        lead={
          <div className="tracks-replay__lead">
            {stage.readout}
            <span className="tracks-replay__place tnum" data-tracks-replay-place>
              {place ?? ' '}
            </span>
          </div>
        }
      />
      {/* The bar's room is held before its axis lands, so the stage never moves down. */}
      <div className="tracks-replay__race">
        {stage.axis ? (
          <RaceBar replay={replay} axis={stage.axis} timeline={replay.timeline} virtualNow={stage.virtualNow} now={stage.now} place={stage.place} onSeek={stage.seek} />
        ) : null}
      </div>
      {minuteWeather ? <ReplayWeatherReadout weather={minuteWeather} /> : null}
      {/* The race's weather on the replay's track: at the replay's clock where the race has minute weather, else the
          race's own (the hourly model's average for every series but INDY NXT). */}
      <TrackWeatherProvider sessionId={sessionId} weather={minuteWeather ?? undefined}>
        <TrackPanel
          identity={stage.identity}
          replay={replay}
          race={stage.race}
          mode={stage.shownPhase === 'race' || stage.shownPhase === 'ended' ? 'race' : 'prestart'}
          field={stage.fieldMode}
          fieldCars={stage.fieldCars}
          trail={stage.trail}
          bryceLabel={stage.bryceLabel}
          highlightId={hoverCar}
          onHoverCar={setHoverCar}
        />
      </TrackWeatherProvider>
      <p className="tracks-replay__out">
        <Link to={liveHref}>Full replay on the Live page →</Link>
      </p>
    </section>
  );
};

export default TracksReplay;
