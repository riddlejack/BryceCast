/**
 * The session-weather recorder: minute-by-minute weather for every live INDY NXT
 * session, recorded as it happens.
 *
 * For each session on the schedule it records every minute from an hour before
 * the start to the end of the rows 08 would have built (start + 180 min, or the
 * session's end if later; 07:00-19:00 local for a session with a date only):
 *
 *   trackside  the timing feed's weather record, if any feed this machine reads
 *              carries one (the public Race Control feed does not; see
 *              detectTracksideWeather), decoded with 08's `$W` layout and
 *              held-value rule
 *   airports   the venue's two nearest ASOS stations' latest METARs (IEM,
 *              every 3 minutes), interpolated exactly as 08 did
 *   HRRR       the 15-minute model at the track (Open-Meteo, every 15 minutes)
 *   radar      NOAA MRMS PrecipRate over the circuit's footprint
 *              (data/weather/mrms-track-footprints.json): every new two-minute
 *              scan from the public archive bucket, about 2 min 40 s after its
 *              time, read in memory (no GRIB kept); the cells' values are
 *              archived as JSON. Minutes a scan covers take its rain
 *              (radar_mrms), the airport or HRRR value kept beside it
 *
 * Each minute it rebuilds the venue frame from everything fetched so far, runs
 * 08's priority rules and the surface model, and upserts the minute rows
 * (a changed row keeps its earlier value in history). It writes:
 *
 *   live/<sessionId>.json      the minute file so far (brycecast.weather-minute.v1)
 *   now.json                   the current readings, with sources and ages
 *   recorded/<sessionId>.json  the minute file once the session's rows close
 *
 * It plans from the live runner's status file (which already reads INDYCAR's
 * schedule) and the committed calendar; it never polls INDYCAR itself.
 */

import { existsSync } from 'node:fs';
import { appendFile, mkdir, open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { writeAtomicJson } from './live-runner-core.mjs';
import { openWeatherArchive, weatherMinutePaths } from './weather-archive.mjs';
import * as contract from './weather-minute-contract.mjs';
import * as core from './weather-minute-core.mjs';
import * as sources from './weather-sources.mjs';
import { MRMS_BUCKET } from './mrms.mjs';
import { RADAR_SCAN_MIN } from './weather-minute.mjs';
import { defaultFetchBytes, fetchScans, footprintFor, radarEndpoint, readFootprints, recordedScanEntries, scanOfEntry, scansOfEntries } from './weather-radar.mjs';

export const RECORDER_DEFAULTS = Object.freeze({
  tickMs: 60_000,
  activateBeforeMin: 10,
  closeAfterMin: 30,
  metarPollMs: 180_000,
  metarRecentHours: 3,
  hrrrPollMs: 900_000,
  defaultSessionMin: 60,
  staleMetarMin: 30,
  staleHrrrMin: 45,
  staleTracksideMin: 3,
  // radar: a scan reaches the archive 159-166 s after its time (measured 2026-12-05) and comes every two minutes; the
  // recorder looks each tick for the scans old enough to be there, so the newest it holds is 3-4 minutes old, and a
  // reading older than ten minutes means two or three scans in a row did not come
  radarPollMs: 60_000,
  radarLatencyS: 165,
  radarMaxPerTick: 8,
  radarAbsentAfterMin: 20,
  staleRadarMin: 10,
  eventsTailBytes: 512 * 1024,
  lookaheadDays: 14
});

export const NOW_SCHEMA = 'brycecast.weather-now.v1';
const MINUTE = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const easternParts = (ms) => core.localIsoOfMinute(Math.floor(ms / MINUTE), 'America/New_York');

// ---------------------------------------------------------------------------
// Planning: which sessions, where, and when
// ---------------------------------------------------------------------------

/** Venue for a calendar event or a feed name (aliases in the venues file). */
export const venueFor = (venues, { trackId = null, name = null } = {}) => {
  if (trackId) {
    const byId = venues.find((venue) => venue.trackId === trackId);
    if (byId) return byId;
  }
  const text = String(name ?? '').toLowerCase();
  if (!text) return null;
  return venues.find((venue) => venue.aliases.some((alias) => text.includes(alias))) ?? null;
};

/** INDYCAR's feed gives a session it has not timed yet a zero-length slot at
 *  midnight Eastern. That is a date, not a time. */
export const isPlaceholderSlot = (startsAt, endsAt) => {
  const startMs = Date.parse(startsAt ?? '');
  if (!Number.isFinite(startMs)) return true;
  const endMs = Date.parse(endsAt ?? '');
  const zeroLength = !Number.isFinite(endMs) || endMs === startMs;
  return zeroLength && easternParts(startMs).endsWith('T00:00');
};

const officialIdOf = (calendarId) => String(calendarId ?? '').split('_').at(-1);

/** The format's session type (race, qualifying, practice) from a feed code or a session's name. */
export const sessionTypeOf = (code, name) => {
  const c = String(code ?? '').trim().toUpperCase();
  const n = String(name ?? '').toLowerCase();
  if (/qualif/.test(n) || /^Q/.test(c)) return 'qualifying';
  if (/practice|warm/.test(n) || /^(P|W)/.test(c)) return 'practice';
  if (/race/.test(n) || /^R/.test(c)) return 'race';
  return null;
};

/**
 * Turn the runner's view of the schedule, its session boundaries, the calendar
 * and the announced season into session plans. Pure: everything it reads is an
 * argument, so a test or a replay can hand it any moment.
 */
export const planSessions = ({ runnerStatus = null, runnerEvents = [], calendar = null, announced = null, venues, knownPlans = [], nowMs, config = RECORDER_DEFAULTS }) => {
  const calendarByOfficialId = new Map();
  for (const event of calendar?.events ?? []) calendarByOfficialId.set(officialIdOf(event.id), event);
  const announcedSessions = new Map();
  for (const event of announced?.events ?? []) {
    if (!calendarByOfficialId.has(officialIdOf(event.id))) calendarByOfficialId.set(officialIdOf(event.id), { ...event, eventStartDate: event.eventStartDate });
    for (const session of event.sessions ?? []) announcedSessions.set(String(session.officialSessionId), { event, session });
  }

  const feed = new Map();
  const addFeed = (session, extra = {}) => {
    if (!session?.eventSessionId) return;
    const key = String(session.eventSessionId);
    feed.set(key, { ...(feed.get(key) ?? {}), ...Object.fromEntries(Object.entries(session).filter(([, value]) => value !== null && value !== undefined)), ...extra });
  };
  for (const session of runnerStatus?.upcomingSessions ?? []) addFeed(session);
  if (runnerStatus?.nextSession) addFeed(runnerStatus.nextSession);
  if (runnerStatus?.currentSession) addFeed(runnerStatus.currentSession, { liveNow: runnerStatus.phase === 'LIVE' });

  const boundaries = new Map();
  for (const event of runnerEvents) {
    if (event?.type !== 'session_boundary' || !event.session?.eventSessionId) continue;
    const key = String(event.session.eventSessionId);
    const entry = boundaries.get(key) ?? { session: event.session };
    const atMs = Date.parse(event.at);
    if (event.action === 'live_started' && entry.liveStartedMs === undefined) entry.liveStartedMs = atMs;
    if (event.action === 'cooldown_started') entry.cooldownMs = atMs;
    boundaries.set(key, entry);
    addFeed(event.session);
  }

  const ids = new Set([...feed.keys(), ...announcedSessions.keys(), ...knownPlans.map((plan) => plan.officialSessionId)]);
  const plans = [];
  const problems = [];
  for (const officialSessionId of ids) {
    const fromFeed = feed.get(officialSessionId) ?? null;
    const fromAnnounced = announcedSessions.get(officialSessionId) ?? null;
    const known = knownPlans.find((plan) => plan.officialSessionId === officialSessionId) ?? null;
    const officialEventId = String(fromFeed?.eventId ?? fromAnnounced?.event?.officialEventId ?? known?.officialEventId ?? '');
    const calendarEvent = calendarByOfficialId.get(officialEventId) ?? null;
    const venue = venueFor(venues, { trackId: calendarEvent?.track?.id ?? known?.trackId, name: fromFeed?.eventName ?? calendarEvent?.eventName });
    // A session the recorder already planned keeps its scheduled times after the
    // runner's schedule drops it (two hours after its end).
    const startsAt = fromFeed?.startsAt ?? known?.scheduledStartsAt ?? null;
    const endsAt = fromFeed?.endsAt ?? known?.scheduledEndsAt ?? null;
    const year = calendarEvent?.seasonYear ?? known?.seasonYear ?? (startsAt ? new Date(startsAt).getUTCFullYear() : null);
    if (!year) continue;
    const sessionId = `session_indy_nxt_${year}_${officialSessionId}`;
    if (!venue) {
      problems.push({ type: 'unmapped_venue', sessionId, eventName: fromFeed?.eventName ?? calendarEvent?.eventName ?? null, trackId: calendarEvent?.track?.id ?? null });
      continue;
    }
    const tz = venue.timezone;
    const boundary = boundaries.get(officialSessionId) ?? null;
    let timePrecision = 'local_datetime';
    let dateLocal = null;
    let startMinute = null;
    let windowStartMinute = null;
    let windowEndMinute = null;
    let windowStartSource = null;
    let windowEndSource = null;
    if (startsAt && !isPlaceholderSlot(startsAt, endsAt)) {
      startMinute = core.minuteOf(Date.parse(startsAt));
      const endMs = Date.parse(endsAt ?? '');
      windowStartMinute = startMinute;
      windowStartSource = 'race_control_schedule';
      if (Number.isFinite(endMs) && endMs > Date.parse(startsAt)) {
        windowEndMinute = core.minuteOf(endMs);
        windowEndSource = 'race_control_schedule';
      } else {
        windowEndMinute = startMinute + config.defaultSessionMin;
        windowEndSource = 'race_control_schedule_start_plus_default_length';
      }
      dateLocal = core.localDateOfMinute(startMinute, tz);
    } else {
      timePrecision = 'date_only';
      dateLocal = startsAt ? easternParts(Date.parse(startsAt)).slice(0, 10) : fromAnnounced?.session?.dateLocal ?? known?.dateLocal ?? null;
      if (!dateLocal) continue;
      const [h0, h1] = core.RULES.daytimeLocalHours;
      const pad = (h) => String(h).padStart(2, '0');
      windowStartMinute = core.utcMinuteOfLocal(`${dateLocal}T${pad(h0)}:00`, tz);
      windowEndMinute = core.utcMinuteOfLocal(`${dateLocal}T${pad(h1)}:00`, tz);
      startMinute = windowStartMinute;
      windowStartSource = windowEndSource = 'date_only_daytime';
    }
    // What the live runner saw beats the schedule: a session that went green
    // early, ran long, or had only a date.
    if (boundary?.liveStartedMs !== undefined && Number.isFinite(boundary.liveStartedMs)) {
      const liveStart = core.minuteOf(boundary.liveStartedMs);
      if (timePrecision === 'date_only') {
        windowStartMinute = liveStart;
        windowStartSource = 'live_runner_live_started';
      }
    }
    if (Number.isFinite(boundary?.cooldownMs)) {
      const end = core.minuteOf(boundary.cooldownMs);
      if (end > windowStartMinute) {
        windowEndMinute = end;
        windowEndSource = 'live_runner_cooldown_started';
      }
    } else if (fromFeed?.liveNow) {
      const nowMinute = core.minuteOf(nowMs);
      if (nowMinute + 1 > windowEndMinute) {
        windowEndMinute = nowMinute + 1;
        windowEndSource = 'live_runner_still_live';
      }
    }
    const session = {
      sessionId,
      sessionKey: sessionId,
      officialSessionId,
      officialEventId,
      eventId: calendarEvent?.id ?? `event_indy_nxt_${year}_${officialEventId}`,
      seasonYear: year,
      eventName: fromFeed?.eventName ?? calendarEvent?.eventName ?? null,
      sessionName: fromFeed?.sessionName ?? fromAnnounced?.session?.sessionLabel ?? known?.sessionName ?? null,
      sessionType: sessionTypeOf(fromFeed?.sessionType ?? fromAnnounced?.session?.sessionType ?? known?.sessionType, fromFeed?.sessionName ?? fromAnnounced?.session?.sessionLabel ?? known?.sessionName),
      trackId: venue.trackId,
      trackName: venue.name,
      timezone: tz,
      timePrecision,
      dateLocal,
      startMinute,
      windowStartMinute,
      windowEndMinute,
      windowStartSource,
      windowEndSource,
      liveNow: Boolean(fromFeed?.liveNow),
      scheduledStartsAt: startsAt,
      scheduledEndsAt: endsAt,
      eventDates: calendarEvent ? [calendarEvent.eventStartDate, calendarEvent.eventEndDate ?? calendarEvent.eventStartDate] : []
    };
    const range = core.sessionRowRange(session, tz);
    plans.push({ ...session, rowsStart: range.rowsStart, rowsEnd: range.rowsEnd, rowWindow: range.rowWindow });
  }
  plans.sort((a, b) => a.rowsStart - b.rowsStart);
  return { plans, problems };
};

/** The model frame for a session: its venue weekend, from every date the
 *  calendar and the plans give that venue. */
export const frameForPlan = (plan, plans) => {
  const dates = [];
  const addRange = (from, to) => {
    if (!from) return;
    for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to ?? from}T00:00:00Z`); ms += 86_400_000) dates.push(new Date(ms).toISOString().slice(0, 10));
  };
  for (const other of plans) {
    if (other.trackId !== plan.trackId) continue;
    dates.push(other.dateLocal);
    addRange(other.eventDates?.[0], other.eventDates?.[1]);
  }
  const weekend = core.clusterWeekends(dates.filter(Boolean)).find((span) => span.includes(plan.dateLocal)) ?? [plan.dateLocal];
  return core.weekendFrame(weekend, plan.timezone);
};

// ---------------------------------------------------------------------------
// Trackside sources (none public today; both read local files only)
// ---------------------------------------------------------------------------

/** Read whatever bytes a file has gained since the last call. */
const createTail = () => {
  const offsets = new Map();
  return async (path) => {
    if (!path || !existsSync(path)) return [];
    const info = await stat(path);
    let offset = offsets.get(path) ?? 0;
    if (info.size < offset) offset = 0;
    if (info.size === offset) return [];
    const handle = await open(path, 'r');
    try {
      const length = info.size - offset;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, offset);
      const text = buffer.toString('latin1');
      const lastNewline = text.lastIndexOf('\n');
      if (lastNewline < 0) return [];
      offsets.set(path, offset + Buffer.byteLength(text.slice(0, lastNewline + 1), 'latin1'));
      return text.slice(0, lastNewline).split('\n').filter(Boolean);
    } finally {
      await handle.close();
    }
  };
};

/** A `$W` record's minute: its time of day is track-local, so it takes the
 *  track's date at the moment it arrived (the day before, if that lands ahead). */
export const tracksideMinuteOf = (decoded, receivedMs, timeZone) => {
  const tod = decoded.todSeconds;
  const date = core.localDateOfMinute(core.minuteOf(receivedMs), timeZone);
  const hh = String(Math.floor(tod / 3600)).padStart(2, '0');
  const mm = String(Math.floor((tod % 3600) / 60)).padStart(2, '0');
  let minute = core.utcMinuteOfLocal(`${date}T${hh}:${mm}`, timeZone);
  if (minute !== null && minute > core.minuteOf(receivedMs) + 60) minute -= 1440;
  return minute;
};

/**
 * Trackside readers. `runnerRaw` scans the live runner's raw timing lines for a
 * weather record; `wLog` tails a RaceTools-style log (`$W` lines) that a
 * licensed INDYCAR timing client on this machine writes
 * (BRYCECAST_TRACKSIDE_W_LOG). Both return decoded records and what they saw.
 */
export const createTracksideReaders = ({ runnerRawDir = null, wLogPath = null } = {}) => {
  const tail = createTail();
  return async ({ plan, nowMs }) => {
    const out = { records: [], rawLines: [], weatherKeys: [], scanned: 0, sources: [] };
    if (runnerRawDir && plan?.officialEventId && plan?.officialSessionId) {
      const path = join(runnerRawDir, `timing-${plan.officialEventId}-${plan.officialSessionId}.jsonl`);
      out.sources.push('race_control_timing');
      for (const line of await tail(path)) {
        out.scanned += 1;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const found = core.detectTracksideWeather(parsed.payload);
        if (found.weatherKeys.length) out.weatherKeys.push(...found.weatherKeys.filter((key) => !out.weatherKeys.includes(key)));
        const receivedMs = Date.parse(parsed.capturedAt) || nowMs;
        for (const record of found.wRecords) {
          const minute = tracksideMinuteOf(record, receivedMs, plan.timezone);
          if (minute !== null) out.records.push({ ...record, minute, source: 'race_control_trackside' });
        }
      }
    }
    if (wLogPath) {
      out.sources.push('trackside_w_log');
      for (const line of await tail(wLogPath)) {
        out.scanned += 1;
        const start = line.indexOf('$W');
        if (start < 0) continue;
        const raw = line.slice(start).replace(/\r$/, '');
        const decoded = core.decodeTracksideWRecord(raw);
        if (!decoded) continue;
        const minute = tracksideMinuteOf(decoded, nowMs, plan.timezone);
        if (minute === null) continue;
        out.records.push({ ...decoded, minute, source: 'racetools_trackside' });
        out.rawLines.push(raw);
      }
    }
    return out;
  };
};

// ---------------------------------------------------------------------------
// Runner files
// ---------------------------------------------------------------------------

export const readJsonFile = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

/** The last `maxBytes` of the runner's event log, parsed. */
export const readEventsTail = async (path, maxBytes = RECORDER_DEFAULTS.eventsTailBytes) => {
  if (!path || !existsSync(path)) return [];
  const info = await stat(path);
  const start = Math.max(0, info.size - maxBytes);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(info.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } finally {
    await handle.close();
  }
};

// ---------------------------------------------------------------------------
// The recorder
// ---------------------------------------------------------------------------

const venueKeyOf = (plan, frame) => `${plan.trackId}@${frame.startLocal.slice(0, 10)}`;

/**
 * createWeatherRecorder({ root, ... }) -> { tick, state, close }
 *
 * Everything with a side effect is injectable so the replay and the tests can
 * run it on a fake clock: nowMs, fetchText, fetchBytes (radar scans),
 * readRunnerStatus, readRunnerEvents, readTrackside, loadCalendar, loadAnnounced.
 * An injected fetchText without a fetchBytes turns the radar off, so a fake
 * clock never reaches the network; so does a root with no footprints file.
 */
export const createWeatherRecorder = (options = {}) => {
  const config = { ...RECORDER_DEFAULTS, ...(options.config ?? {}) };
  const paths = options.paths ?? weatherMinutePaths(options.root, options.env ?? process.env);
  const nowMs = options.nowMs ?? Date.now;
  const fetchText = options.fetchText ?? ((url) => sources.fetchText(url));
  const fetchBytes = options.fetchBytes ?? (options.fetchText ? null : defaultFetchBytes);
  const footprints = (() => {
    if (options.footprints !== undefined) return options.footprints;
    try {
      return options.root ? readFootprints(options.root) : null;
    } catch {
      return null;
    }
  })();
  const radarOn = Boolean(fetchBytes && footprints);
  const venues = options.venues;
  const readRunnerStatus = options.readRunnerStatus ?? (async () => null);
  const readRunnerEvents = options.readRunnerEvents ?? (async () => []);
  const readTrackside = options.readTrackside ?? (async () => ({ records: [], rawLines: [], weatherKeys: [], scanned: 0, sources: [] }));
  const loadCalendar = options.loadCalendar ?? (async () => null);
  const loadAnnounced = options.loadAnnounced ?? (async () => null);
  const log = options.log ?? (() => {});
  const writeFiles = options.writeFiles !== false;
  const archive = options.archive ?? openWeatherArchive(paths.sqlitePath);

  const state = {
    venues: new Map(),
    tracksideBySession: new Map(),
    tracksideSeen: new Map(),
    lastPlans: [],
    problems: [],
    iteration: 0,
    lastTickAt: null,
    errors: []
  };

  const logEvent = async (event) => {
    log(event);
    if (!writeFiles) return;
    await mkdir(paths.dir, { recursive: true });
    await appendFile(paths.eventsPath, `${JSON.stringify({ at: iso(nowMs()), ...event })}\n`);
  };

  /** Venue state, rebuilt from the archive after a restart. */
  const venueState = (plan, frame) => {
    const key = venueKeyOf(plan, frame);
    let venue = state.venues.get(key);
    if (venue) return venue;
    const site = venueFor(venues, { trackId: plan.trackId });
    venue = { key, site, frame, metar: new Map(), lastMetarPollMs: new Map(), metarBackfilled: new Set(), hrrr: null, hrrrFetchedMs: null, lastHrrrPollMs: null, footprint: footprints ? footprintFor(footprints, plan.trackId) : null, radar: new Map(), lastRadarPollMs: new Map(), radarFetchedMs: null };
    if (venue.footprint) {
      venue.radar = recordedScanEntries(archive, plan.trackId, key);
      const lastOk = archive.lastProbe({ endpointId: radarEndpoint(plan.trackId), venueKey: key });
      if (lastOk) venue.radarFetchedMs = Date.parse(lastOk.fetched_at);
    }
    for (const station of site.stations) {
      const fetches = archive.payloadsFor({ endpointId: `iem_metar:${station.id}`, venueKey: key }).map((payload) => ({
        fetchedAtMs: Date.parse(payload.fetchedAt),
        reports: core.parseIemMetarCsv(payload.text, { elevationM: station.elevationM })
      }));
      venue.metar.set(station.id, fetches);
      if (fetches.length) venue.metarBackfilled.add(station.id);
      const last = archive.lastProbe({ endpointId: `iem_metar:${station.id}`, venueKey: key, okOnly: false });
      if (last) venue.lastMetarPollMs.set(station.id, Date.parse(last.fetched_at));
    }
    const hrrrPayloads = archive.payloadsFor({ endpointId: `open_meteo_hrrr_forecast:${plan.trackId}`, venueKey: key });
    if (hrrrPayloads.length) {
      const latest = hrrrPayloads.at(-1);
      venue.hrrr = core.parseOpenMeteo(latest.text);
      venue.hrrrFetchedMs = Date.parse(latest.fetchedAt);
    }
    const lastHrrr = archive.lastProbe({ endpointId: `open_meteo_hrrr_forecast:${plan.trackId}`, venueKey: key, okOnly: false });
    if (lastHrrr) venue.lastHrrrPollMs = Date.parse(lastHrrr.fetched_at);
    state.venues.set(key, venue);
    return venue;
  };

  const fetchInto = async ({ endpointId, station = null, url, venue, sessionKey, validate }) => {
    const requestedAt = nowMs();
    const result = await fetchText(url);
    const fetchedAt = nowMs();
    const valid = result.ok && validate(result.text);
    archive.recordFetch({
      sessionKey,
      venueKey: venue.key,
      endpointId,
      station,
      url,
      requestedAt: iso(requestedAt),
      fetchedAt: iso(fetchedAt),
      ok: valid,
      httpStatus: result.status,
      text: result.text ?? null,
      contentType: endpointId.startsWith('open_meteo') ? 'application/json' : 'text/csv',
      latencyMs: result.latencyMs ?? fetchedAt - requestedAt,
      note: valid ? null : result.error ?? 'unexpected response body'
    });
    if (!valid) state.errors.push({ at: iso(fetchedAt), endpointId, error: result.error ?? 'unexpected response body' });
    return valid ? { text: result.text, fetchedAtMs: fetchedAt } : null;
  };

  /** New radar scans over the circuit: every even minute the session's file can draw on (an hour before the window
   *  to half an hour after it, as the window stands now) up to the newest the archive can have, newest first, at most
   *  radarMaxPerTick a tick. A 404 is retried until the scan is radarAbsentAfterMin old, then recorded as absent;
   *  nothing is ever filled in for it. */
  const pollRadar = async (venue, sessionKey, plan) => {
    const now = nowMs();
    // gated per session: two sessions of a weekend overlap, and each wants its own rows' scans
    if (!radarOn || !venue.footprint || now - (venue.lastRadarPollMs.get(sessionKey) ?? -Infinity) < config.radarPollMs) return;
    venue.lastRadarPollMs.set(sessionKey, now);
    const step = RADAR_SCAN_MIN * MINUTE;
    const first = core.msOfMinute(plan.windowStartMinute - contract.FILE_BEFORE_MIN);
    const last = Math.min(core.msOfMinute(plan.windowEndMinute + contract.FILE_AFTER_MIN) + step, now - config.radarLatencyS * 1000);
    const wanted = [];
    for (let ms = first - (first % step); ms <= last; ms += step) if (!venue.radar.has(iso(ms).slice(0, 16) + 'Z')) wanted.push(ms);
    const times = wanted.reverse().slice(0, config.radarMaxPerTick);
    if (!times.length) return;
    const requestedAt = iso(now);
    const { got, failed } = await fetchScans({ footprint: venue.footprint, times, fetchBytes, concurrency: config.radarMaxPerTick, nowMs });
    const fetchedAt = iso(nowMs());
    const endpointId = radarEndpoint(venue.site.trackId);
    for (const entry of got) {
      if (entry.absent && now - Date.parse(entry.t) < config.radarAbsentAfterMin * MINUTE) continue;
      venue.radar.set(entry.t, entry);
      if (!entry.absent) venue.radarFetchedMs = Date.parse(fetchedAt);
      archive.recordFetch({ sessionKey, venueKey: venue.key, endpointId, url: `${MRMS_BUCKET}/${entry.key}`, requestedAt, fetchedAt, ok: true, httpStatus: entry.absent ? 404 : 200, text: JSON.stringify(entry), contentType: 'application/json', note: entry.absent ? 'not in the archive' : null });
    }
    for (const miss of failed) {
      archive.recordFetch({ sessionKey, venueKey: venue.key, endpointId, url: null, requestedAt, fetchedAt, ok: false, note: `${miss.t}: ${miss.error}` });
      state.errors.push({ at: fetchedAt, endpointId, error: `${miss.t}: ${miss.error}` });
    }
  };

  const pollVenue = async (venue, sessionKey, plan = null) => {
    if (plan) await pollRadar(venue, sessionKey, plan);
    const now = nowMs();
    for (const station of venue.site.stations) {
      const last = venue.lastMetarPollMs.get(station.id) ?? -Infinity;
      if (now - last < config.metarPollMs) continue;
      const backfilled = venue.metarBackfilled.has(station.id);
      const startMs = backfilled ? Math.max(core.msOfMinute(venue.frame.startMinute), now - config.metarRecentHours * 3_600_000) : core.msOfMinute(venue.frame.startMinute);
      const url = sources.iemMetarUrl(station.id, startMs, now + 5 * MINUTE);
      venue.lastMetarPollMs.set(station.id, now);
      const got = await fetchInto({ endpointId: `iem_metar:${station.id}`, station: station.id, url, venue, sessionKey, validate: (text) => sources.looksLikeIemCsv(text) });
      if (!got) continue;
      venue.metar.get(station.id).push({ fetchedAtMs: got.fetchedAtMs, reports: core.parseIemMetarCsv(got.text, { elevationM: station.elevationM }) });
      venue.metarBackfilled.add(station.id);
    }
    if (now - (venue.lastHrrrPollMs ?? -Infinity) >= config.hrrrPollMs) {
      venue.lastHrrrPollMs = now;
      const startDate = venue.frame.startLocal.slice(0, 10);
      const endDate = venue.frame.endLocal.slice(0, 10);
      const url = sources.openMeteoForecastUrl(venue.site, startDate, endDate);
      const got = await fetchInto({ endpointId: `open_meteo_hrrr_forecast:${venue.site.trackId}`, url, venue, sessionKey, validate: sources.looksLikeOpenMeteo });
      if (got) {
        venue.hrrr = core.parseOpenMeteo(got.text);
        venue.hrrrFetchedMs = got.fetchedAtMs;
      }
    }
  };

  const tracksideFor = async (plan) => {
    const read = await readTrackside({ plan, nowMs: nowMs() });
    const seen = state.tracksideSeen.get(plan.sessionKey) ?? { scanned: 0, weatherKeys: [], sources: read.sources ?? [] };
    seen.scanned += read.scanned ?? 0;
    seen.sources = read.sources ?? seen.sources;
    for (const key of read.weatherKeys ?? []) {
      if (!seen.weatherKeys.includes(key)) {
        seen.weatherKeys.push(key);
        await logEvent({ type: 'trackside_field_seen', sessionId: plan.sessionId, key, note: 'A weather-like field appeared in the timing feed. Archived; not used until its units are validated.' });
      }
    }
    state.tracksideSeen.set(plan.sessionKey, seen);
    if (read.rawLines?.length) {
      const at = iso(nowMs());
      archive.recordFetch({ sessionKey: plan.sessionKey, endpointId: 'trackside_w_log', requestedAt: at, fetchedAt: at, ok: true, text: read.rawLines.join('\n'), contentType: 'text/plain', note: `${read.rawLines.length} $W lines` });
    }
    const records = state.tracksideBySession.get(plan.sessionKey) ?? [];
    records.push(...(read.records ?? []));
    state.tracksideBySession.set(plan.sessionKey, records);
    return records;
  };

  /** The session's file so far, in the site's format (null before its first minute). */
  const minuteFileFor = (plan, computed, stateLabel, trackside) => {
    if (!computed.rows.length) return null;
    const venue = venueFor(venues, { trackId: plan.trackId });
    const inputs = [];
    const venueRec = [...state.venues.values()].find((v) => v.site.trackId === plan.trackId && plan.rowsStart >= v.frame.startMinute && plan.rowsStart < v.frame.endMinute);
    if (venueRec) {
      for (const station of venueRec.site.stations) {
        const last = archive.lastProbe({ endpointId: `iem_metar:${station.id}`, venueKey: venueRec.key });
        inputs.push({ source: `iem_metar:${station.id}`, fetches: venueRec.metar.get(station.id)?.length ?? 0, lastFetchedAt: last?.fetched_at ?? null });
      }
      inputs.push({ source: `open_meteo_hrrr_forecast:${plan.trackId}`, lastFetchedAt: venueRec.hrrrFetchedMs ? iso(venueRec.hrrrFetchedMs) : null });
      if (venueRec.footprint && venueRec.radar.size) {
        const entries = [...venueRec.radar.values()];
        inputs.push({ source: radarEndpoint(plan.trackId), scans: entries.filter((e) => !e.absent).length, absent: entries.filter((e) => e.absent).length, lastScanAt: entries.map((e) => e.t).sort().at(-1) ?? null, lastFetchedAt: venueRec.radarFetchedMs ? iso(venueRec.radarFetchedMs) : null });
      }
    }
    const { file, faults } = contract.buildContractFile({
      plan,
      venue,
      rows: computed.rows,
      airports: computed.airports,
      radar: venueRec?.footprint && venueRec.radar.size ? { footprint: venueRec.footprint, scans: scansOfEntries([...venueRec.radar.values()]) } : null,
      generatedBy: {
        state: stateLabel,
        revision: 0,
        generatedAt: iso(nowMs()),
        ...(stateLabel === 'live' ? { live: computed.live } : {}),
        trackside,
        inputs
      }
    });
    return { file, faults };
  };

  const tracksideSummary = (plan, records) => {
    const seen = state.tracksideSeen.get(plan.sessionKey) ?? { scanned: 0, weatherKeys: [], sources: [] };
    if (records.length) return { present: true, records: records.length, sources: [...new Set(records.map((record) => record.source))] };
    return {
      present: false,
      scannedLines: seen.scanned,
      readers: seen.sources,
      weatherLikeFields: seen.weatherKeys,
      note: 'No trackside weather record reached the recorder. The public Race Control feed carries none; the track-surface sensors travel only on INDYCAR\'s credentialed timing feed.'
    };
  };

  const computeSession = async (plan, venue) => {
    const trackRecords = await tracksideFor(plan);
    const held = core.markHeldTrackside(trackRecords);
    const trackside = core.tracksideMinutes(held);
    const airports = venue.site.stations.map((station) => ({
      station: station.id,
      oneMin: null,
      metarReports: core.mergeMetarFetches(venue.metar.get(station.id) ?? [])
    }));
    const F = core.buildVenueFrame({ venue: venue.site, frame: venue.frame, airports, hrrr: venue.hrrr, trackside });
    const tracksideLabel = trackRecords.find((record) => record.source)?.source ?? 'racetools_trackside';
    const { rows, range } = core.sessionMinuteRows(F, plan, { tracksideLabel });
    const nowMinute = core.minuteOf(nowMs());
    const sofar = rows.filter((row) => row._.minute <= nowMinute);
    const lastReport = Math.max(-Infinity, ...airports.flatMap((airport) => airport.metarReports.filter((report) => report.airC !== null && report.minute <= nowMinute).map((report) => report.minute)));
    const live = {
      lastAirportReportAt: Number.isFinite(lastReport) ? core.isoMinute(lastReport) : null,
      provisionalFrom: Number.isFinite(lastReport) && lastReport < nowMinute ? core.isoMinute(lastReport + 1) : null,
      note: 'Minutes after the latest airport report hold the HRRR value until the next report arrives, and are rewritten then.'
    };
    return { F, rows: sofar, range, trackRecords, live, airports };
  };

  /** The readout for the Live and Race Week screens. */
  const nowReadings = (plan, venue, computed) => {
    const now = nowMs();
    const nowMinute = core.minuteOf(now);
    const ageMin = (minute) => (minute === null ? null : Math.max(0, nowMinute - minute));
    const latestReport = (predicate) => {
      for (const station of venue.site.stations) {
        const reports = core.mergeMetarFetches(venue.metar.get(station.id) ?? []).filter((report) => report.minute <= nowMinute && predicate(report));
        const last = reports.at(-1);
        if (last && ageMin(last.minute) <= config.staleMetarMin * 4) return { station, report: last };
      }
      for (const station of venue.site.stations) {
        const last = core.mergeMetarFetches(venue.metar.get(station.id) ?? []).filter((report) => report.minute <= nowMinute && predicate(report)).at(-1);
        if (last) return { station, report: last };
      }
      return null;
    };
    const reading = (value, src, observedMinute, staleAfterMin, extra = {}) =>
      value === null || value === undefined
        ? null
        : {
            value: core.round(value),
            src,
            tier: core.sourceLabelInfo(src).tier,
            observedAt: observedMinute === null ? null : `${core.isoMinute(observedMinute)}`,
            ageS: observedMinute === null ? null : Math.max(0, Math.round((now - core.msOfMinute(observedMinute)) / 1000)),
            stale: observedMinute === null ? false : ageMin(observedMinute) > staleAfterMin,
            ...extra
          };
    const lastTrack = [...computed.F.grid.keys()].reverse().find((i) => computed.F.grid[i] <= nowMinute && computed.F.trackTempMeasuredC[i] !== null);
    const lastTrackMinute = lastTrack === undefined ? null : computed.F.grid[lastTrack];
    let track = null;
    if (lastTrackMinute !== null && ageMin(lastTrackMinute) <= config.staleTracksideMin * 10) {
      const i = lastTrack;
      const label = `${computed.trackRecords.find((r) => r.source)?.source ?? 'racetools_trackside'}_sensors_median`;
      track = reading(computed.F.trackTempMeasuredC[i], label, lastTrackMinute, config.staleTracksideMin, {
        minC: core.round(computed.F.trackTempSensorMinC[i]),
        maxC: core.round(computed.F.trackTempSensorMaxC[i]),
        sensorsLive: computed.F.trackTempSensorsLive[i]
      });
    } else {
      const i = nowMinute - computed.F.frame.startMinute;
      const value = computed.F.trackTempModelVenueAdjC[i] ?? null;
      const label = Number.isFinite(venue.site.trackTempModelVenueOffsetC)
        ? 'surface_energy_balance_model_asos_hrrr_venue_adjusted'
        : 'surface_energy_balance_model_asos_hrrr_no_venue_data';
      const hrrrAgeMin = venue.hrrrFetchedMs ? (now - venue.hrrrFetchedMs) / MINUTE : Infinity;
      track = value === null
        ? null
        : {
            ...reading(value, label, nowMinute, Infinity),
            stale: hrrrAgeMin > config.staleHrrrMin,
            forcing: computed.F.representative ? 'airport_then_hrrr' : 'hrrr',
            note: 'Modeled: the asphalt surface model driven by the airport and HRRR, not a sensor reading.'
          };
    }
    const air = latestReport((report) => report.airC !== null);
    const dew = latestReport((report) => report.dewC !== null);
    const wind = latestReport((report) => report.windKph !== null);
    const wx = latestReport(() => true);
    const tracksideAir = (() => {
      const i = [...computed.F.grid.keys()].reverse().find((k) => computed.F.grid[k] <= nowMinute && computed.F.rt_airTempC[k] !== null);
      if (i === undefined || ageMin(computed.F.grid[i]) > config.staleTracksideMin) return null;
      return reading(computed.F.rt_airTempC[i], computed.trackRecords.find((r) => r.source)?.source ?? 'racetools_trackside', computed.F.grid[i], config.staleTracksideMin, { rhPct: computed.F.rt_rhPct[i] });
    })();
    // the newest radar scan over the circuit with a value
    const radarScan = (() => {
      const newest = [...venue.radar.values()].filter((e) => !e.absent && Date.parse(e.t) <= now).sort((a, b) => a.t.localeCompare(b.t)).at(-1);
      if (!newest) return null;
      const scan = scanOfEntry(newest);
      const ageS = Math.max(0, Math.round((now - Date.parse(scan.t)) / 1000));
      return { mmPerHour: scan.meanMmH, maxMmPerHour: scan.maxMmH, cells: scan.cells, status: scan.status, src: 'mrms_preciprate', tier: 'measured_radar', observedAt: scan.t, ageS, stale: ageS > config.staleRadarMin * 60 };
    })();
    const hrrrIndex = nowMinute - computed.F.frame.startMinute;
    const hrrrRain = computed.F.omPrecipMm[hrrrIndex] ?? null;
    const raining = wx ? /RA|DZ|SN|TS|UP|PL|GR|GS/.test(wx.report.wx ?? '') : null;
    return {
      track,
      air:
        tracksideAir ??
        (air
          ? reading(air.report.airC, `asos_${air.station.id}_metar`, air.report.minute, config.staleMetarMin, {
              rhPct: dew && dew.report.minute === air.report.minute ? core.round(core.rhFromDew(air.report.airC, dew.report.dewC)) : null,
              dewC: dew && dew.report.minute === air.report.minute ? core.round(dew.report.dewC) : null,
              station: air.station.id
            })
          : null),
      wind: wind
        ? reading(wind.report.windKph, `asos_${wind.station.id}_metar`, wind.report.minute, config.staleMetarMin, {
            dirDeg: wind.report.windDirDeg,
            gustKph: core.round(wind.report.gustKph),
            station: wind.station.id
          })
        : null,
      rain: {
        reported: wx
          ? {
              raining,
              wx: wx.report.wx || null,
              src: `asos_${wx.station.id}_metar`,
              tier: 'measured_airport_metar_interp',
              observedAt: core.isoMinute(wx.report.minute),
              ageS: Math.round((now - core.msOfMinute(wx.report.minute)) / 1000),
              stale: ageMin(wx.report.minute) > config.staleMetarMin,
              station: wx.station.id
            }
          : null,
        modeled: hrrrRain === null
          ? null
          : {
              mmPerHour: core.round(hrrrRain * 60, 2),
              src: 'hrrr_open_meteo',
              tier: 'modeled_nwp',
              fetchedAt: venue.hrrrFetchedMs ? iso(venue.hrrrFetchedMs) : null,
              ageS: venue.hrrrFetchedMs ? Math.round((now - venue.hrrrFetchedMs) / 1000) : null,
              stale: venue.hrrrFetchedMs ? (now - venue.hrrrFetchedMs) / MINUTE > config.staleHrrrMin : true
            },
        radar: radarScan
      }
    };
  };

  const writeNow = async (payload) => {
    if (!writeFiles) return;
    await writeAtomicJson(paths.nowPath, payload);
  };

  const tick = async () => {
    state.iteration += 1;
    const now = nowMs();
    const nowMinute = core.minuteOf(now);
    state.errors = [];
    const [runnerStatus, runnerEvents, calendar, announced] = await Promise.all([readRunnerStatus(), readRunnerEvents(), loadCalendar(), loadAnnounced()]);
    const knownPlans = archive.listSessions().filter((row) => row.state === 'recording').map((row) => row.plan);
    const { plans, problems } = planSessions({ runnerStatus, runnerEvents, calendar, announced, venues, knownPlans, nowMs: now, config });
    for (const problem of problems) {
      const key = `${problem.type}:${problem.sessionId}`;
      if (!state.problems.includes(key)) {
        state.problems.push(key);
        await logEvent(problem);
      }
    }
    state.lastPlans = plans;
    const active = plans.filter((plan) => nowMinute >= plan.rowsStart - config.activateBeforeMin && nowMinute < plan.rowsEnd + config.closeAfterMin);
    const touched = [];
    for (const plan of active) {
      const frame = frameForPlan(plan, plans);
      const venue = venueState(plan, frame);
      const known = archive.getSession(plan.sessionKey);
      if (!known) await logEvent({ type: 'session_recording_started', sessionId: plan.sessionId, trackId: plan.trackId, window: [core.isoMinute(plan.windowStartMinute), core.isoMinute(plan.windowEndMinute)], timePrecision: plan.timePrecision });
      if (known?.state === 'recorded') continue;
      await pollVenue(venue, plan.sessionKey, plan);
      const computed = await computeSession(plan, venue);
      const at = iso(now);
      const written = archive.writeMinutes(plan.sessionKey, computed.rows, at);
      const closing = nowMinute >= plan.rowsEnd + config.closeAfterMin - 1;
      const stateLabel = closing ? 'recorded' : 'recording';
      archive.upsertSession({ sessionKey: plan.sessionKey, sessionId: plan.sessionId, trackId: plan.trackId, venueKey: venue.key, plan: { ...plan, frame }, state: stateLabel, rowsStart: plan.rowsStart, rowsEnd: plan.rowsEnd, at, recordedAt: closing ? at : null });
      const built = minuteFileFor(plan, computed, closing ? 'recorded' : 'live', tracksideSummary(plan, computed.trackRecords));
      const file = built?.file ?? null;
      if (built?.faults.length) {
        state.errors.push({ type: 'minute_file_invalid', sessionId: plan.sessionId, faults: built.faults.slice(0, 5) });
        await logEvent({ type: 'minute_file_invalid', sessionId: plan.sessionId, faults: built.faults.slice(0, 5) });
      }
      if (writeFiles && file) {
        await mkdir(paths.liveDir, { recursive: true });
        contract.writeMinuteFile(join(paths.liveDir, `${plan.sessionId}.json`), file);
        if (closing) {
          await mkdir(paths.recordedDir, { recursive: true });
          contract.writeMinuteFile(join(paths.recordedDir, `${plan.sessionId}.json`), file);
        }
      }
      if (closing) await logEvent({ type: 'session_recorded', sessionId: plan.sessionId, rows: computed.rows.length, rowsExpected: plan.rowsEnd - plan.rowsStart, rewrites: archive.historyCount(plan.sessionKey) });
      touched.push({ plan, venue, computed, written, file });
    }
    // The readout follows the session whose window holds now, else the one closest to it.
    const focus =
      touched.find(({ plan }) => nowMinute >= plan.windowStartMinute && nowMinute < plan.windowEndMinute) ??
      touched.filter(({ plan }) => nowMinute < plan.rowsEnd).sort((a, b) => Math.abs(a.plan.windowStartMinute - nowMinute) - Math.abs(b.plan.windowStartMinute - nowMinute))[0] ??
      null;
    const next = plans.find((plan) => plan.rowsStart > nowMinute) ?? null;
    const nowPayload = focus
      ? {
          schema: NOW_SCHEMA,
          generatedAt: iso(now),
          active: true,
          session: {
            sessionId: focus.plan.sessionId,
            eventName: focus.plan.eventName,
            sessionName: focus.plan.sessionName,
            trackId: focus.plan.trackId,
            trackName: focus.plan.trackName,
            timezone: focus.plan.timezone,
            timePrecision: focus.plan.timePrecision,
            windowStart: core.isoMinute(focus.plan.windowStartMinute),
            windowEnd: core.isoMinute(focus.plan.windowEndMinute),
            inSession: nowMinute >= focus.plan.windowStartMinute && nowMinute < focus.plan.windowEndMinute,
            minutesRecorded: focus.computed.rows.length
          },
          readings: nowReadings(focus.plan, focus.venue, focus.computed),
          trackside: tracksideSummary(focus.plan, focus.computed.trackRecords),
          stations: focus.venue.site.stations.map((station) => ({ id: station.id, name: station.readerName ?? station.name, distanceKm: station.distanceKm })),
          minuteUrl: `/api/weather/minute?sessionId=${encodeURIComponent(focus.plan.sessionId)}`
        }
      : {
          schema: NOW_SCHEMA,
          generatedAt: iso(now),
          active: false,
          next: next
            ? { sessionId: next.sessionId, eventName: next.eventName, sessionName: next.sessionName, trackId: next.trackId, recordingStarts: core.isoMinute(next.rowsStart), timePrecision: next.timePrecision }
            : null
        };
    await writeNow(nowPayload);
    const status = {
      pid: process.pid,
      updatedAt: iso(now),
      iteration: state.iteration,
      phase: touched.length ? 'recording' : 'idle',
      recording: touched.map(({ plan, computed, written }) => ({ sessionId: plan.sessionId, rows: computed.rows.length, inserted: written.inserted, rewritten: written.updated })),
      next: nowPayload.next ?? null,
      plannedSessions: plans.length,
      problems: state.problems,
      errors: state.errors
    };
    if (writeFiles) await writeAtomicJson(paths.statusPath, status);
    state.lastTickAt = now;
    return { status, now: nowPayload, touched };
  };

  return { tick, state, paths, archive, config, close: () => (options.archive ? null : archive.close()) };
};
