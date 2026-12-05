#!/usr/bin/env node
/**
 * weather:record — the session-weather recorder (scripts/lib/weather-recorder.mjs).
 *
 * Runs beside the live runner on the operational machine, once a minute:
 * idle (one tick a minute, local file reads only) until a session's recording
 * window opens an hour before its start, then fetching and recording. It reads
 * the live runner's status and event log for the schedule, never INDYCAR's
 * feeds directly, and writes only under data/live/weather-minute/ (or
 * BRYCECAST_WEATHER_MINUTE_DIR).
 *
 *   --once            one tick, then exit
 *   --max-iterations N
 *   --tick-ms N       default 60000
 *
 * Paths: BRYCECAST_RUNNER_STATUS_PATH and BRYCECAST_RUNNER_EVENTS_PATH (the
 * live runner's files; default data/live/), BRYCECAST_TRACKSIDE_W_LOG (a `$W`
 * log a licensed INDYCAR timing client writes on this machine; unset by
 * default because none exists today).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { acquireLiveRunnerLock, heartbeatLiveRunnerLock, releaseLiveRunnerLock } from './lib/live-runner-core.mjs';
import { defaultRoot } from './lib/race-poller-core.mjs';
import { weatherMinutePaths } from './lib/weather-archive.mjs';
import { createTracksideReaders, createWeatherRecorder, readEventsTail, readJsonFile } from './lib/weather-recorder.mjs';

const argValue = (name, fallback = null) => {
  const inline = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const root = process.env.BRYCECAST_ROOT || defaultRoot;
const paths = weatherMinutePaths(root);
const runnerStatusPath = process.env.BRYCECAST_RUNNER_STATUS_PATH || join(root, 'data/live/live-runner-status.json');
const runnerEventsPath = process.env.BRYCECAST_RUNNER_EVENTS_PATH || join(root, 'data/live/live-runner-events.jsonl');
const runnerRawDir = process.env.BRYCECAST_RUNNER_RAW_DIR || join(root, 'data/live/raw');
const tickMs = Number(argValue('tick-ms', 60_000)) || 60_000;
const maxIterations = hasFlag('once') ? 1 : Number(argValue('max-iterations', 0)) || 0;

const readJsonSync = (relativePath) => JSON.parse(readFileSync(join(root, relativePath), 'utf8'));
const venues = readJsonSync('data/weather/indy-nxt-weather-venues.json').venues;

const recorder = createWeatherRecorder({
  root,
  paths,
  venues,
  config: { tickMs },
  readRunnerStatus: () => readJsonFile(runnerStatusPath),
  readRunnerEvents: () => readEventsTail(runnerEventsPath),
  readTrackside: createTracksideReaders({ runnerRawDir, wLogPath: process.env.BRYCECAST_TRACKSIDE_W_LOG || null }),
  loadCalendar: () => readJsonFile(join(root, 'public/data/indy-nxt-calendar.json')),
  loadAnnounced: () => readJsonFile(join(root, 'data/schedules/indy-nxt-announced.json')),
  log: (event) => console.log(JSON.stringify(event))
});

let stopping = false;
process.on('SIGINT', () => (stopping = true));
process.on('SIGTERM', () => (stopping = true));

try {
  await acquireLiveRunnerLock({ lockPath: paths.lockPath, staleMs: 3 * tickMs });
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: `another weather recorder holds the lock: ${error.message}`, lockPath: paths.lockPath }));
  recorder.close();
  process.exit(1);
}

try {
  for (let iteration = 1; !stopping && (maxIterations === 0 || iteration <= maxIterations); iteration += 1) {
    const started = Date.now();
    try {
      const { status } = await recorder.tick();
      if (maxIterations) console.log(JSON.stringify({ ok: true, phase: status.phase, recording: status.recording, next: status.next, errors: status.errors }));
    } catch (error) {
      console.error(JSON.stringify({ ok: false, at: new Date().toISOString(), error: error instanceof Error ? error.stack : String(error) }));
    }
    await heartbeatLiveRunnerLock({ lockPath: paths.lockPath, staleMs: 3 * tickMs });
    if (maxIterations && iteration >= maxIterations) break;
    // Ticks land on the minute, so each minute row is written once a minute.
    const wait = Math.max(1_000, tickMs - ((Date.now() - started) % tickMs) - (Date.now() % 1000));
    for (let slept = 0; slept < wait && !stopping; slept += 1_000) await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, wait - slept)));
  }
} finally {
  await releaseLiveRunnerLock({ lockPath: paths.lockPath });
  recorder.close();
}
