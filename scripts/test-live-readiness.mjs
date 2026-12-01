import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  buildPointsProjectionState,
  buildReadinessPayloadFromParts,
  compactTimingRowForReadiness,
  replayArchiveState
} from './api-server.mjs';
import {
  buildUpcomingIndyNxtWeatherReport,
  eventForecastReadiness,
  loadTrackMetadata,
  loadUpcomingIndyNxtEvents
} from './live-weather-service.mjs';

const checkedAt = '2026-06-16T18:00:00.000Z';

const heartbeat = (overrides = {}) => ({
  eventName: 'Grand Prix at Road America Race 1',
  EventID: '710',
  EventSessionID: '6762',
  SessionName: 'Race',
  SessionType: 'Race',
  SessionStatus: 'Green',
  Series: 'L',
  currentFlag: 'GREEN',
  lapNumber: '12',
  totalLaps: '20',
  trackName: 'Road America',
  trackType: 'R',
  trackLength: '',
  ...overrides
});

const timingRow = (overrides = {}) => ({
  no: '9',
  DriverID: '2143',
  firstName: 'Bryce',
  lastName: 'Aron',
  team: 'Chip Ganassi Racing',
  rank: '6',
  liveRank: '6',
  startPosition: '8',
  status: 'Running',
  comment: '',
  gap: '+3.221',
  liveGap: '+3.221',
  diff: '',
  laps: '12',
  bestLapTime: '1:58.100',
  lastLapTime: '1:59.000',
  BestSpeed: '122.4',
  LastSpeed: '121.8',
  AverageSpeed: '',
  Passes: '0',
  Passed: '',
  pitStops: '',
  lastPitLap: '',
  sincePitLap: '',
  Tire: '',
  OverTake_Remain: '',
  OverTake_Active: '',
  lapDistance: '',
  liveDiffAhead: '',
  liveDiffBehind: '',
  runningDriverPoints: '',
  totalDriverPoints: '',
  totalEntrantPoints: '',
  ...overrides
});

const sourceReport = (timingReadinessState = 'available') => ({
  checkedAt,
  local: {
    sqlite: { exists: false, freshnessLabel: 'not found' }
  },
  endpoints: [
    {
      id: 'timing',
      role: 'primary_timing',
      sourceState: timingReadinessState === 'available' ? 'live' : 'stale',
      readinessState: timingReadinessState,
      ok: true,
      checkedAgeSeconds: 0,
      modifiedAgeSeconds: 0,
      freshnessLabel: 'checked 0s ago',
      sourceSummary: { brycePresent: timingReadinessState === 'available' }
    },
    {
      id: 'drivers_nxt',
      role: 'driver_identity_profile',
      sourceState: 'live',
      readinessState: 'available',
      ok: true,
      checkedAgeSeconds: 0,
      modifiedAgeSeconds: 0,
      freshnessLabel: 'checked 0s ago'
    }
  ]
});

const history = {
  bryceStanding: { rank: 14, points: 131 },
  points: [{ race: 'WWTR Race 2', points: 20 }]
};

const replay = {
  available: true,
  archiveState: 'ready',
  count: 20,
  returned: 0,
  selectedCount: 0,
  sessionKey: null,
  sessions: [],
  summary: {},
  rows: [],
  warnings: []
};

const weather = {
  schemaVersion: 'live-weather.v1',
  checkedAt,
  sourceState: 'live',
  track: { id: 'track_road_america', name: 'Road America' },
  probes: [{ ok: true, label: 'fixture' }],
  cache: { status: 'miss' }
};

const baseParts = (overrides = {}) => ({
  checkedAt,
  heartbeat: heartbeat(),
  timingRows: [timingRow()],
  bryce: timingRow(),
  bryceProfile: { firstname: 'Bryce', lastname: 'Aron', radiofrequency: '468.0000' },
  broadcastRoute: { source: 'trackactivity', alternates: [], audio: [], international: [] },
  sourceState: 'live',
  sourceReport: sourceReport(),
  history,
  replay,
  weather,
  ...overrides
});

const ready = buildReadinessPayloadFromParts(baseParts());
assert.equal(ready.schemaVersion, 'live-readiness.v1');
assert.equal(ready.state, 'ready');
assert.equal(ready.points.mode, 'historical_fallback');
assert.equal(ready.points.bryce.historicalDriverPoints, 131);
assert.equal(ready.points.bryce.historicalRank, 14);
assert.equal(ready.points.officialModelAvailable, false);
assert.equal(ready.liveTiming.rows[0].passed, null, 'missing numeric source values stay null');
assert.equal(ready.liveTiming.rows[0].passes, 0, 'source-present zero stays zero');
assert.equal(ready.liveTiming.rows[0].firstName, 'Bryce', 'compact timing rows preserve firstName for UI contracts');
assert.equal(ready.liveTiming.rows[0].lastName, 'Aron', 'compact timing rows preserve lastName for UI contracts');

const pendingEnrichment = buildReadinessPayloadFromParts(
  baseParts({
    bryceProfile: { firstname: 'Bryce', lastname: 'Aron', radiofrequency: '' },
    broadcastRoute: {
      eventId: '710',
      sessionId: '6762',
      eventName: 'Grand Prix at Road America Race 1',
      sessionName: 'Race',
      sessionType: 'Race',
      startsAt: '',
      alternates: [],
      audio: [],
      international: [],
      source: 'unavailable',
      note: 'Session route feeds are pending.'
    }
  })
);
assert.equal(pendingEnrichment.state, 'degraded', 'active Bryce timing with pending profile/route enrichment should not be ready');

const nonActiveSession = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({ currentFlag: 'RED', SessionStatus: 'Red', lapNumber: '0' })
  })
);
assert.equal(nonActiveSession.state, 'pre_session', 'guarded Bryce rows should not enter ready until timing is active-running');
assert.equal(nonActiveSession.points.mode, 'historical_fallback');

const unknownFlagWithLap = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({ currentFlag: '', SessionStatus: '', lapNumber: '7' })
  })
);
assert.equal(unknownFlagWithLap.state, 'pre_session', 'positive laps alone must not prove active live readiness');
assert.equal(unknownFlagWithLap.points.mode, 'historical_fallback');

const wrongSeries = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({ Series: 'I', eventName: 'Bommarito Automotive Group 500' }),
    timingRows: [timingRow({ DriverID: '9', firstName: 'Scott', lastName: 'Dixon', totalDriverPoints: '0' })],
    bryce: null,
    sourceReport: sourceReport('wrong_session')
  })
);
assert.equal(wrongSeries.state, 'wrong_series');
assert.equal(wrongSeries.raceWeekend.eventId, null, 'wrong-series heartbeat must not populate product raceWeekend identity');
assert.equal(wrongSeries.raceWeekend.trackName, null, 'wrong-series heartbeat must stay out of product raceWeekend track fields');
assert.equal(wrongSeries.liveTiming.heartbeat.eventName, 'Bommarito Automotive Group 500', 'wrong-series heartbeat remains diagnostic timing context');
assert.equal(wrongSeries.bryce.bryce, null);
assert.equal(wrongSeries.bryce.identityGuard.seriesOk, false);
assert.equal(wrongSeries.points.mode, 'historical_fallback');
assert.equal(wrongSeries.points.fieldCoverage.totalDriverPointsRows, 1, 'source-present zero point value counts as populated');

const freshLiveNxtNoBryce = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({
      eventName: 'INDY NXT by Firestone at Milwaukee Mile',
      EventID: '5540',
      EventSessionID: '6888',
      SessionName: 'Test Session 2',
      SessionType: 'Test',
      SessionStatus: 'Green',
      currentFlag: 'GREEN',
      lapNumber: '0',
      totalLaps: ''
    }),
    timingRows: [timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver' })],
    bryce: null,
    sourceReport: sourceReport('wrong_session')
  })
);
assert.equal(freshLiveNxtNoBryce.state, 'wrong_series', 'fresh live NXT timing without Bryce should be a no-Bryce/wrong-session state, not stale or ready');
assert.equal(freshLiveNxtNoBryce.bryce.bryce, null);
assert.equal(freshLiveNxtNoBryce.bryce.identityGuard.seriesOk, true);
assert.equal(freshLiveNxtNoBryce.points.mode, 'historical_fallback');

const oldRunnerArchiveSourceReport = sourceReport('wrong_session');
const freshInternalFetchOldRunnerArchive = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({
      eventName: 'INDY NXT by Firestone at Milwaukee Mile',
      EventID: '5540',
      EventSessionID: '6888',
      SessionName: 'Test Session 2',
      SessionType: 'Test',
      SessionStatus: 'Green',
      currentFlag: 'GREEN',
      lapNumber: '0',
      totalLaps: ''
    }),
    timingRows: [timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver' })],
    bryce: null,
    sourceReport: {
      ...oldRunnerArchiveSourceReport,
      endpoints: oldRunnerArchiveSourceReport.endpoints.map((endpoint) =>
        endpoint.id === 'timing'
          ? {
              ...endpoint,
              checkedAgeSeconds: 11 * 24 * 60 * 60,
              modifiedAgeSeconds: 11 * 24 * 60 * 60,
              freshnessLabel: 'checked 11d ago; modified 11d ago',
              sourceSummary: {
                brycePresent: true,
                eventName: 'Grand Prix at Road America Race 2',
                eventId: '5537',
                eventSessionId: '6754',
                series: 'L',
                flag: 'COLD'
              },
              note: 'Old runner archive metadata fixture.'
            }
          : endpoint
      )
    }
  })
);
assert.equal(freshInternalFetchOldRunnerArchive.state, 'wrong_series', 'fresh internal timing fetch must not inherit stale state from an old runner archive source probe');
assert.notEqual(freshInternalFetchOldRunnerArchive.state, 'stale');
assert.equal(freshInternalFetchOldRunnerArchive.liveTiming.heartbeat.eventSessionId, '6888');

const livePoints = buildPointsProjectionState({
  checkedAt,
  timingRows: [
    timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' }),
    timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver', runningDriverPoints: '0', totalDriverPoints: '', totalEntrantPoints: '88' })
  ],
  bryce: timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' }),
  readinessState: 'ready',
  history
});
assert.equal(livePoints.mode, 'partial', 'sparse competitor point fields must be partial even when Bryce fields are populated');
assert.equal(livePoints.bryce.runningDriverPoints, 12);
assert.equal(livePoints.bryce.totalDriverPoints, 143);
assert.equal(livePoints.bryce.totalEntrantPoints, 160);
assert.equal(livePoints.fieldCoverage.runningDriverPointsRows, 2, 'zero live points are source-present values');
assert.equal(livePoints.fieldCoverage.totalDriverPointsRows, 1);

const fullCoverageLivePoints = buildPointsProjectionState({
  checkedAt,
  timingRows: [
    timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' }),
    timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver', runningDriverPoints: '0', totalDriverPoints: '99', totalEntrantPoints: '88' })
  ],
  bryce: timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' }),
  readinessState: 'ready',
  history
});
assert.equal(fullCoverageLivePoints.mode, 'race_control_live');

const partialPoints = buildPointsProjectionState({
  checkedAt,
  timingRows: [
    timingRow({ runningDriverPoints: '0', totalDriverPoints: '', totalEntrantPoints: '' }),
    timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver', runningDriverPoints: '', totalDriverPoints: '', totalEntrantPoints: '' })
  ],
  bryce: timingRow({ runningDriverPoints: '0', totalDriverPoints: '', totalEntrantPoints: '' }),
  readinessState: 'ready',
  history
});
assert.equal(partialPoints.mode, 'partial');
assert.equal(partialPoints.bryce.runningDriverPoints, 0);
assert.equal(partialPoints.bryce.totalDriverPoints, null);
assert.equal(partialPoints.bryce.historicalDriverPoints, 131);

const preSessionPoints = buildPointsProjectionState({
  checkedAt,
  timingRows: [timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' })],
  bryce: timingRow({ runningDriverPoints: '12', totalDriverPoints: '143', totalEntrantPoints: '160' }),
  readinessState: 'pre_session',
  history
});
assert.equal(preSessionPoints.mode, 'historical_fallback', 'pre-session/cold timing must not be labeled live points');
assert.equal(preSessionPoints.source, 'history_compact');
assert.ok(preSessionPoints.warnings.some((warning) => warning.includes('Live Race Control points are unavailable')));

const stalePayload = buildReadinessPayloadFromParts(
  baseParts({
    sourceReport: {
      ...sourceReport(),
      endpoints: sourceReport().endpoints.map((endpoint) =>
        endpoint.id === 'timing'
          ? { ...endpoint, checkedAgeSeconds: 3600, modifiedAgeSeconds: 3600, freshnessLabel: 'checked 1h ago; modified 1h ago' }
          : endpoint
      )
    }
  })
);
assert.equal(stalePayload.state, 'stale', 'old upstream timing payloads must not become ready just because the fetch is fresh');
assert.equal(stalePayload.severity, 'amber');

const sameSeriesNoBryce = buildReadinessPayloadFromParts(
  baseParts({
    timingRows: [timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver' })],
    bryce: null,
    sourceReport: sourceReport('wrong_session')
  })
);
assert.equal(sameSeriesNoBryce.state, 'wrong_series', 'active INDY NXT timing without Bryce should be a no-Bryce/wrong-session state');
assert.equal(sameSeriesNoBryce.bryce.identityGuard.seriesOk, true);

const coldSameSeriesNoBryce = buildReadinessPayloadFromParts(
  baseParts({
    heartbeat: heartbeat({ currentFlag: 'RED', SessionStatus: 'Red', lapNumber: '0' }),
    timingRows: [timingRow({ no: '10', DriverID: '999', firstName: 'Other', lastName: 'Driver' })],
    bryce: null,
    sourceReport: sourceReport('wrong_session')
  })
);
assert.equal(coldSameSeriesNoBryce.state, 'pre_session', 'cold INDY NXT timing without Bryce remains a pre-session state');
assert.equal(coldSameSeriesNoBryce.bryce.identityGuard.seriesOk, true);

const compactNulls = compactTimingRowForReadiness(
  timingRow({
    rank: '',
    liveRank: '0',
    startPosition: undefined,
    BestSpeed: '',
    pitStops: '0',
    runningDriverPoints: undefined
  }),
  heartbeat()
);
assert.equal(compactNulls.rank, null);
assert.equal(compactNulls.liveRank, 0);
assert.equal(compactNulls.startPosition, null);
assert.equal(compactNulls.bestSpeed, null);
assert.equal(compactNulls.pitStops, 0);
assert.equal(compactNulls.runningDriverPoints, null);

assert.equal(replayArchiveState(true, 20, 20), 'ready', 'replay readiness should use stored sample count, not preview row count');
assert.equal(replayArchiveState(true, 5, 5), 'tiny');
assert.equal(replayArchiveState(true, 0, 0), 'empty');

const [portlandTrack, upcomingEvents] = await Promise.all([
  loadTrackMetadata('track_portland_international_raceway'),
  loadUpcomingIndyNxtEvents({ now: new Date('2026-08-01T12:00:00.000Z') })
]);
const portlandEvent = upcomingEvents.find((event) => event.officialEventId === '5547');
assert.equal(portlandTrack.name, 'Portland International Raceway');
assert.equal(portlandTrack.weatherJoinReady, true);
assert.equal(portlandEvent?.track.id, 'track_portland_international_raceway');
assert.equal(portlandEvent?.eventStartDate, '2026-08-07');
/* The catalog's memory, measured in a process that loads nothing else. In this
 * process the API server's modules are still settling after the import above
 * (about 80 to 370 MB within a quarter of a second), and a reading taken here
 * counted that growth as the catalog's. */
const weatherCatalogProbe = spawnSync(process.execPath, ['--input-type=module', '--eval', `
  const { loadTrackMetadata, loadUpcomingIndyNxtEvents } = await import(${JSON.stringify(new URL('./live-weather-service.mjs', import.meta.url).href)});
  const before = process.memoryUsage().rss;
  await Promise.all([
    loadTrackMetadata('track_portland_international_raceway'),
    loadUpcomingIndyNxtEvents({ now: new Date('2026-08-01T12:00:00.000Z') })
  ]);
  console.log(process.memoryUsage().rss - before);
`], { encoding: 'utf8' });
assert.equal(weatherCatalogProbe.status, 0, weatherCatalogProbe.stderr);
const weatherCatalogRssDelta = Number(weatherCatalogProbe.stdout.trim());
assert.ok(Number.isFinite(weatherCatalogRssDelta), 'the weather catalog probe reports its memory');
assert.ok(weatherCatalogRssDelta < 64 * 1024 * 1024, `compact weather catalog used ${weatherCatalogRssDelta} bytes of RSS`);

/* Date-boundary regression: the upcoming-weather window is derived from an
 * injectable `now`, so drive it directly instead of the wall clock. The bug
 * report worried that crossing midnight (or a between-weekends gap) silently
 * empties the schedule window and makes downstream weather look broken. These
 * cases pin the honest behaviour: the window is stable across an ordinary
 * midnight, an event stays selectable through its own end day and drops the
 * day after, and once the season is over the window is honestly empty rather
 * than mislabelled. */
const eventsBeforeMidnight = await loadUpcomingIndyNxtEvents({ now: new Date('2026-08-01T23:59:00.000Z') });
const eventsAfterMidnight = await loadUpcomingIndyNxtEvents({ now: new Date('2026-08-02T00:05:00.000Z') });
const idsBefore = eventsBeforeMidnight.map((event) => event.id).sort().join('|');
const idsAfter = eventsAfterMidnight.map((event) => event.id).sort().join('|');
assert.equal(eventsBeforeMidnight.length, eventsAfterMidnight.length, 'upcoming window changed size across an ordinary midnight');
assert.equal(idsBefore, idsAfter, 'upcoming window dropped or added an event across an ordinary midnight');

const eventsOnPortlandDay = await loadUpcomingIndyNxtEvents({ now: new Date('2026-08-10T06:59:00.000Z') });
const eventsDayAfterPortland = await loadUpcomingIndyNxtEvents({ now: new Date('2026-08-10T07:01:00.000Z') });
assert.ok(
  eventsOnPortlandDay.some((event) => event.officialEventId === '5547' && event.eventEndDate === '2026-08-09'),
  'Portland remains selectable through race day in the venue timezone, after UTC midnight'
);
assert.ok(
  !eventsDayAfterPortland.some((event) => event.officialEventId === '5547'),
  'a finished event must drop out the day after its end date'
);

/* "Once the season is over" is three days past the calendar's last dated event,
 * whichever season that is: a fixed date fails as soon as the next season's
 * first race weekend joins the calendar. */
const lastEventEnd = eventsBeforeMidnight.map((event) => event.eventEndDate).sort().at(-1);
assert.match(lastEventEnd ?? '', /^\d{4}-\d{2}-\d{2}$/);
const afterSeason = new Date(Date.parse(`${lastEventEnd}T00:00:00.000Z`) + 3 * 86_400_000);
const eventsAfterSeason = await loadUpcomingIndyNxtEvents({ now: afterSeason });
assert.equal(eventsAfterSeason.length, 0, 'once the season is over the upcoming window is honestly empty');

const readinessEvent = { eventStartDate: '2026-08-07', eventEndDate: '2026-08-07' };
assert.equal(
  eventForecastReadiness(readinessEvent, { now: new Date('2026-07-28T12:00:00.000Z') }).status,
  'too_far_for_event_forecast',
  'ten days out should read as too far for an event forecast'
);
assert.equal(
  eventForecastReadiness(readinessEvent, { now: new Date('2026-08-03T12:00:00.000Z') }).status,
  'forecast_window_open',
  'inside seven days should open the forecast window'
);
assert.equal(
  eventForecastReadiness(readinessEvent, { now: new Date('2026-08-07T12:00:00.000Z') }).status,
  'event_window_open',
  'on the event day the window is open, not stuck in forecast'
);
assert.equal(
  eventForecastReadiness(readinessEvent, { now: new Date('2026-08-08T00:00:00.000Z') }).status,
  'event_window_open',
  'just past midnight into the event window stays open, never flipping to an invalid state'
);

/* End-to-end: once the season is over the whole upcoming report must stay
 * honest. With zero events there are zero tracks, so this needs no network —
 * and the report must read 'unavailable' with a reason, never a vacuously-true
 * 'live' claiming a forecast for events that do not exist. */
const seasonOverReport = await buildUpcomingIndyNxtWeatherReport({ now: afterSeason });
assert.equal(seasonOverReport.events.length, 0, 'season-over upcoming report should carry no events');
assert.equal(seasonOverReport.sourceState, 'unavailable', 'empty upcoming report must not mislabel itself as live weather');
assert.ok(typeof seasonOverReport.reason === 'string' && seasonOverReport.reason.length > 0, 'empty upcoming report should explain the between-weekends state');

console.log(JSON.stringify({ ok: true, assertions: 80 }, null, 2));
