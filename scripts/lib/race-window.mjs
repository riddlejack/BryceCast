// The race window: one rule for every producer that says "over the race" (scripts/build-career-race-weather.mjs,
// the hourly race record; scripts/build-weather-minute.mjs, the minute files' race window), so the hourly and the
// minute figures cover the same minutes.
//
// session_sheet: the official start (actualStart, else scheduledStart) to start + the race length (the winner's
// official total time, else Bryce's, else the format printed on the sheet, else laps times the winner's best lap
// x 1.05, else 45 min). For INDY NXT this is green flag to checkered flag: the 2026 Race Control captures put the
// first green and the checkered within a minute or two of it.
// race_day: 09:00 to 18:00 local, where a race has no clock start.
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

/**
 * The race window as UTC ms. Returns { basis, startMs, endMs, durationSource, timezone } or { skip: reason }.
 * `results` are the session's rows of dataset.results.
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
    return { basis: 'session_sheet', startMs, endMs: startMs + seconds * 1000, durationSource, timezone };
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
