import { useState } from 'react';
import { Link } from '../app/router';
import { ordinal } from '../app/format';
import type { LiveReadiness, ReplaySourceGap } from '../app/useReadiness';
import type { ReplaySession } from '../app/useReplaySession';
import type { LiveSessionHistory } from '../data/liveHistoryModel';
import { replayDeepLinkQuery } from '../data/liveRaceShellModel';
import { uiDataPackage } from '../data/uiDataPackage';
import { TrackWeatherProvider, useReplayMinuteWeather } from '../three/weather/sceneWeather';
import { ReplayBar, replayDeskPhaseOf, useReplayStage } from './LiveScreen';
import { TrackPanel } from './liveParts';
import { RaceBar } from './liveRaceBar';
import { ReplayWeatherReadout } from './replayWeather';
import { ReplayGapSkippedNote, ReplaySourceGapNotice } from './replaySourceGap';
import './live.css';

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
  // then the running position. As wide as its longest wording (the digits are
  // tabular), so a change, or no place at all, never moves the bar.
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
  const placeRoom = ['Bryce P00', ...(startPosition ? [`Starts ${ordinal(startPosition)}`] : [])];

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
            {/* blank while a frame has no running order (IMS 2026's red flag): its room stays */}
            <span className="held">
              <span className="tracks-replay__place tnum" data-tracks-replay-place>
                {place ?? ' '}
              </span>
              {placeRoom.map((words) => (
                <span key={words} className="tracks-replay__place tnum held__room" aria-hidden>
                  {words}
                </span>
              ))}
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
      {/* The readout's box holds the race's longest readout, so a reading that wraps never moves the track. */}
      <ReplayWeatherReadout weather={minuteWeather} sessionId={sessionId} />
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
