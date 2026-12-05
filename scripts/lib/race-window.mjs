// The race window: one rule for every producer that says "over the race" (scripts/build-career-race-weather.mjs,
// the hourly race record; scripts/build-weather-minute.mjs, the minute files' race window), so the hourly and the
// minute figures cover the same minutes.
//
// session_sheet: green flag to checkered flag. Where the race has a replay feed
// (analysis/replay-feeds/output/replay-feeds-manifest.json: every INDY NXT race 2024-2026), the feed's first green to
// its last checkered, as the replay plays it. Otherwise the official start (actualStart, else scheduledStart) to
// start + the race length (the winner's official total time, else Bryce's, else the format printed on the sheet,
// else laps times the winner's best lap x 1.05, else 45 min).
//   Why the feed first: the schedule's start is the planned time, and the INDY NXT green came 4 to 14 minutes after
//   it in 2024-2026 (36 races with a feed and no actualStart). The dataset's 2026 actualStart is Race Control's
//   estimatedGreenFlag, a planned time too: within 2.2 minutes of the green for eight races, 9.7 minutes early at
//   World Wide Technology Raceway (session 6763), whose start was delayed. And a winner's total time leaves out a
//   red-flag stoppage (Mid-Ohio 2025, 6452: 36 minutes stopped, so start + total time ended the window 43 minutes
//   before the checkered).
//   The feeds' clocks: Timing71 and the Race Control captures carry UTC (the two agree within a second on the five
//   races both have); a RaceTools feed carries the track's local wall clock labelled Z (the manifest's clockCaveat),
//   read here in the track's zone. Read that way the 28 RaceTools greens fall 4.2 to 10.7 minutes after the planned
//   start, the same spread as the UTC feeds' greens on schedule-only races (6.5 to 13.5); read as UTC or as Eastern
//   time they would be hours off.
// race_day: 09:00 to 18:00 local, where a race has no clock start.
import { readFileSync } from 'node:fs';
import { localToUtcMs } from './open-meteo-archive.mjs';

export const BRYCE = 'driver_bryce_aron';
export const RACE_DAY_WINDOW = { start: '09:00', end: '18:00' };

// "29:18.827", "1:08:11.4", "00:36:15.1240", "52'27.534", "21:12.996" -> seconds.
export const parseDuration = (value) => {
  const text = String(value ?? '').trim().split(/\s+/)[0].replace(/'/g, ':');
  if (!/^[0-9:.]+$/.test(text)) return null;
  const parts = text.split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (!text.includes('.') && parts.length === 3 && String(text.split(':')[2]).length === 3) {
    return parts[0] * 60 + parts[1] + parts[2] / 1000; // GB3 2022 MM:SS:mmm
  }
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return seconds > 0 ? seconds : null;
};

// "35:00 or 14 Laps", "20:00 Time", "25:00 Time" -> minutes; "18 Laps" -> null.
export const formatMinutes = (raceFormat) => {
  const m = String(raceFormat ?? '').match(/(\d{1,3}):(\d{2})/);
  return m ? Number(m[1]) + Number(m[2]) / 60 : null;
};

export const REPLAY_FEEDS_MANIFEST = 'analysis/replay-feeds/output/replay-feeds-manifest.json';
let feedsBySession = null;
/** A race's replay feed entry from the tracked manifest, or null. */
export const replayFeedFor = (sessionId) => {
  if (!feedsBySession) {
    feedsBySession = new Map();
    try {
      const manifest = JSON.parse(readFileSync(new URL(`../../${REPLAY_FEEDS_MANIFEST}`, import.meta.url), 'utf8'));
      for (const feed of manifest.sessions ?? []) feedsBySession.set(feed.canonicalSessionId, feed);
    } catch {
      /* no manifest in this checkout: every race keeps the sheet's window */
    }
  }
  return feedsBySession.get(sessionId) ?? null;
};
/** A feed's time as UTC ms: a RaceTools feed's clock is the track's local wall time labelled Z. */
export const feedTimeMs = (feed, text, timezone) => {
  if (typeof text !== 'string') return NaN;
  return feed.sourceTier === 'racetools_capture' ? localToUtcMs(text.slice(0, 19), timezone) : Date.parse(text);
};
/** A feed further than this from the sheet's start is not this race's. */
const FEED_MAX_OFFSET_MIN = 90;

/** The window's provenance in words, for a file's `window.detail`. */
export const raceWindowDetail = (w, session) =>
  w.startSource === 'replay_feed_first_green'
    ? `first green to last checkered of the replay feed (${w.feedTier}, ${REPLAY_FEEDS_MANIFEST})`
    : `official start (${session.actualStart ? 'actualStart' : 'scheduledStart'}) + ${w.durationSource}`;

/**
 * The race window as UTC ms. Returns { basis, startMs, endMs, durationSource, startSource, timezone } (and feedTier
 * when a replay feed set it) or { skip: reason }. `results` are the session's rows of dataset.results.
 */
export const raceWindow = ({ session, event, track, results }) => {
  const timezone = session.timezone ?? track.timezone;
  const toMs = (local) => localToUtcMs(local, timezone);
  const bryce = results.find((row) => row.driverId === BRYCE) ?? null;
  const winner = results.find((row) => Number(row.finishPosition) === 1) ?? null;
  const startText = session.actualStart ?? session.scheduledStart ?? null;
  if (typeof startText === 'string' && startText.includes('T') && Number.isFinite(toMs(startText))) {
    const startMs = toMs(startText);
    const winnerSeconds = parseDuration(winner?.totalTime);
    const bryceSeconds = parseDuration(bryce?.totalTime);
    const formatMin = formatMinutes(session.raw?.raceFormat);
    const bestLap = parseDuration(winner?.bestLapTime);
    const laps = Number(winner?.lapsCompleted);
    let seconds;
    let durationSource;
    if (winnerSeconds && winnerSeconds >= 120) [seconds, durationSource] = [winnerSeconds, 'winner_total_time'];
    else if (bryceSeconds && bryceSeconds >= 120) [seconds, durationSource] = [bryceSeconds, 'bryce_total_time'];
    else if (formatMin) [seconds, durationSource] = [formatMin * 60, 'sheet_race_format'];
    else if (bestLap && Number.isFinite(laps) && laps > 0) [seconds, durationSource] = [bestLap * laps * 1.05, 'winner_laps_times_best_lap'];
    else [seconds, durationSource] = [45 * 60, 'assumed_45_minutes'];
    // the replay feed's green and checkered, where the race has one that sits near the sheet's start
    const feed = replayFeedFor(session.id);
    const greenMs = feed ? feedTimeMs(feed, feed.firstGreenAt, timezone) : NaN;
    const checkeredMs = feed ? feedTimeMs(feed, feed.lastCheckedAt, timezone) : NaN;
    if (Number.isFinite(greenMs) && Number.isFinite(checkeredMs) && checkeredMs > greenMs && Math.abs(greenMs - startMs) <= FEED_MAX_OFFSET_MIN * 60_000) {
      return { basis: 'session_sheet', startMs: greenMs, endMs: checkeredMs, durationSource: 'replay_feed_last_checkered', startSource: 'replay_feed_first_green', feedTier: feed.sourceTier, timezone };
    }
    return { basis: 'session_sheet', startMs, endMs: startMs + seconds * 1000, durationSource, startSource: session.actualStart ? 'actualStart' : 'scheduledStart', timezone };
  }
  const day = String(startText ?? event?.eventEndDate ?? event?.eventStartDate ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { skip: 'no_race_date' };
  return {
    basis: 'race_day',
    startMs: toMs(`${day}T${RACE_DAY_WINDOW.start}`),
    endMs: toMs(`${day}T${RACE_DAY_WINDOW.end}`),
    durationSource: 'stated_race_day_window_0900_1800',
    timezone
  };
};
