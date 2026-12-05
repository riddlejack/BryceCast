import { createReadStream } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { bryceCarNumber, isBryceProfile, isBryceTimingRow, isIndyNxtTimingHeartbeat, liveSourceEndpoints, raceSnapshotEndpoints } from './live-source-endpoints.mjs';
import { buildPointsProjectionState } from './live-points-state.mjs';
import { archiveSignatureOf } from './lib/archive-signature.mjs';
import { createReplayOverlay } from './lib/replay-overlay.mjs';
import { createLakeReplayFeeds } from './lib/replay-lake-feeds.mjs';
import { createReplayRouter } from './lib/replay-router.mjs';
import { weatherMinutePaths } from './lib/weather-archive.mjs';
import { ageNowPayload, SESSION_ID_PATTERN } from './lib/weather-now.mjs';
import { WEATHER_MINUTE_DIR } from './lib/weather-minute.mjs';
import { createArchivedBryceSampleReader } from './lib/archived-bryce-sample.mjs';
import {
  buildUpcomingIndyNxtWeatherReport,
  fetchCachedLiveWeatherForTrack,
  loadUpcomingIndyNxtEvents,
  loadTrackMetadata
} from './live-weather-service.mjs';

export { buildPointsProjectionState };

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const dataDir = join(root, 'data/live');
const publicDataDir = join(root, 'public/data');
const sqlitePath = resolve(process.env.BRYCECAST_SQLITE_PATH ?? join(dataDir, 'brycecast.sqlite'));
const runnerStatusPath = resolve(process.env.BRYCECAST_RUNNER_STATUS_PATH ?? join(dirname(sqlitePath), 'live-runner-status.json'));
const latestSnapshotPath = join(publicDataDir, 'live-snapshot.json');
const weatherMinuteFiles = weatherMinutePaths(root);
const onboardCatalogPath = join(publicDataDir, 'onboard-catalog.json');
const historyPath = join(publicDataDir, 'history-bryce.json');
const povProofPath = join(dataDir, 'pov-proof.json');
const audioProofPath = join(dataDir, 'audio-proof.json');
// Written by scripts/postrace-auto.mjs. Read-only here: the API never triggers,
// schedules or modifies the unattended pipeline, it only reports what the last
// run recorded.
const postraceAutoStatusPath = resolve(
  process.env.BRYCECAST_POSTRACE_AUTO_STATUS_PATH ?? join(dataDir, 'postrace-auto-status.json')
);

const raceControlEndpoints = raceSnapshotEndpoints;
const sourceProbeEndpoints = liveSourceEndpoints;
const sourceFetchTimeoutMs = Number(process.env.BRYCECAST_SOURCE_FETCH_TIMEOUT_MS ?? 5000);
const enrichmentCacheTtlMs = 30000;
const apiCacheRefreshMs = Number(process.env.BRYCECAST_API_CACHE_REFRESH_MS ?? 15000);
const apiRunnerFreshMs = Number(process.env.BRYCECAST_API_RUNNER_FRESH_MS ?? 60000);
const replayEnabled = process.env.BRYCECAST_REPLAY === '1';
// A source checkout is a cached reader by default. Upstream polling is an
// explicit operator choice; the offline portfolio demo never starts this API.
const runnerOnlyApi = process.env.BRYCECAST_API_RUNNER_ONLY !== '0';
const timingDownloadsEnabled = process.env.BRYCECAST_ENABLE_TIMING_DOWNLOADS === '1';
const captureReplayOverlay = createReplayOverlay({ enabled: replayEnabled, sqlitePath, runnerStatusPath });
const lakeReplayFeeds = createLakeReplayFeeds({ enabled: replayEnabled, runnerStatusPath });
const replayOverlay = createReplayRouter({ captureOverlay: captureReplayOverlay, lakeFeeds: lakeReplayFeeds, enabled: replayEnabled });

const sourceUrlByPath = new Map(sourceProbeEndpoints.map((endpoint) => [endpoint.proxyPath, endpoint.url]));
const sourceEndpointByPath = new Map(sourceProbeEndpoints.map((endpoint) => [endpoint.proxyPath, endpoint]));
const sourceEndpointById = new Map(sourceProbeEndpoints.map((endpoint) => [endpoint.id, endpoint]));
const endpointResultCache = new Map();
const endpointRefreshes = new Map();

const defaultRouteUrls = {
  fs1: 'https://www.foxsports.com/live/fs1',
  fs2: 'https://www.foxsports.com/live/fs2',
  hulu: 'https://www.hulu.com/live-tv',
  xfinity: 'https://www.xfinity.com/stream/',
  indycarLive: 'https://www.indycarlive.com',
  indycarRadio: 'https://www.indycar.com/Radio'
};

const argValue = (name, fallback) => {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
};

const port = Number(argValue('port', process.env.PORT ?? '8787'));
const host = argValue('host', process.env.HOST ?? '127.0.0.1');
const staticArg = argValue('static', '');
const staticDir = staticArg ? resolve(root, staticArg) : null;

const securityHeaders = {
  'content-security-policy': "frame-ancestors 'none'",
  'permissions-policy': 'camera=(), geolocation=(), microphone=()',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY'
};

const jsonHeaders = {
  ...securityHeaders,
  'content-type': 'application/json; charset=utf-8',
  ...(process.env.BRYCECAST_ALLOWED_ORIGIN ? { 'access-control-allow-origin': process.env.BRYCECAST_ALLOWED_ORIGIN } : {}),
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept'
};

/** Request targets are origin-form paths. Never use the untrusted Host header as
 * the URL base: malformed Host values otherwise throw before the route's error
 * boundary and terminate Node through an unhandled async-listener rejection. */
const requestUrl = (req) => new URL(req.url ?? '/', 'http://localhost');

const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Cloudflare's client address is useful only on the loopback hop used by the
 * configured tunnel and only when its own request marker is present. Direct
 * peers are keyed by the socket address; X-Forwarded-For is never trusted. */
export const replayClientKey = (req) => {
  const peer = String(req.socket?.remoteAddress ?? 'unknown');
  const cfAddress = String(req.headers['cf-connecting-ip'] ?? '').trim();
  const cfRay = String(req.headers['cf-ray'] ?? '').trim();
  if (loopbackAddresses.has(peer) && cfRay && isIP(cfAddress)) return `cloudflare:${cfAddress}`;
  return `peer:${peer}`;
};

export const createReplayRequestLimiter = ({
  maxRequests = Number(process.env.BRYCECAST_REPLAY_CLIENT_REQUESTS ?? 120),
  windowMs = Number(process.env.BRYCECAST_REPLAY_CLIENT_WINDOW_MS ?? 10_000),
  maxClients = Number(process.env.BRYCECAST_REPLAY_CLIENTS_MAX ?? 5_000),
  now = () => Date.now()
} = {}) => {
  const boundedMaxRequests = Number.isFinite(maxRequests) && maxRequests >= 1 ? Math.floor(maxRequests) : 120;
  const boundedWindowMs = Number.isFinite(windowMs) && windowMs >= 1_000 ? Math.floor(windowMs) : 10_000;
  const boundedMaxClients = Number.isFinite(maxClients) && maxClients >= 1 ? Math.floor(maxClients) : 5_000;
  const clients = new Map();

  const check = (req) => {
    const checkedAt = now();
    const key = replayClientKey(req);
    let entry = clients.get(key);
    if (!entry || checkedAt - entry.windowStartedAt >= boundedWindowMs) {
      entry = { count: 0, windowStartedAt: checkedAt, lastSeenAt: checkedAt };
    }
    entry.count += 1;
    entry.lastSeenAt = checkedAt;
    clients.delete(key);
    clients.set(key, entry);
    while (clients.size > boundedMaxClients) clients.delete(clients.keys().next().value);

    const retryAfterSeconds = Math.max(1, Math.ceil((entry.windowStartedAt + boundedWindowMs - checkedAt) / 1000));
    return { allowed: entry.count <= boundedMaxRequests, retryAfterSeconds };
  };

  return { check, size: () => clients.size };
};

const replayRequestLimiter = createReplayRequestLimiter();

const historySchemaVersion = 'history-bryce.v1';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

const safeNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const ageSeconds = (value, now = Date.now()) => {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? Math.max(0, Math.round((now - parsed) / 1000)) : null;
};

const formatAge = (seconds) => {
  if (seconds === null || seconds === undefined) return 'age unknown';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
};

const average = (values) => {
  const clean = values.map((value) => Number(value)).filter(Number.isFinite);
  if (!clean.length) return null;
  return clean.reduce((sum, value) => sum + value, 0) / clean.length;
};

const roundOne = (value) => (value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10) / 10);

const asArray = (value) => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

const bryceRcDriverId = '2143';

const fallbackBryceProfile = (bryce = null) => ({
  driverid: '4959',
  rc_driver_id: bryceRcDriverId,
  name: 'Bryce Aron',
  firstname: 'Bryce',
  lastname: 'Aron',
  number: bryce?.no ?? '9',
  team: '',
  headshot: '',
  heroshot: '',
  waistupimage: '',
  carillustration: '',
  endplatesmall: '',
  radiofrequency: '',
  hometown: '',
  residence: '',
  website: '',
  stats: {
    starts: '',
    poles: '',
    wins: '',
    top5: '',
    top10: '',
    avgstart: '',
    avgfinish: '',
    lapsled: '',
    running: '',
    points: ''
  }
});

const describeBryceMiss = (heartbeat, timingRows) => {
  const carNine = timingRows.find((row) => String(row?.no) === '9');
  const currentSeries = heartbeat?.Series ? `Series ${heartbeat.Series}` : 'unknown series';
  const currentEvent = heartbeat?.eventName ? ` at ${heartbeat.eventName}` : '';
  const carNineNote = carNine ? ' A different car #9 exists in that feed.' : '';
  return `Current Race Control timing feed is ${currentSeries}${currentEvent} and does not contain Bryce Aron.${carNineNote}`;
};

const sourceState = (heartbeat) => {
  if (!heartbeat) return 'error';
  const flags = `${heartbeat.currentFlag ?? ''} ${heartbeat.SessionStatus ?? ''} ${heartbeat.SessionType ?? ''}`.toUpperCase();
  const lap = safeNumber(heartbeat.lapNumber);
  const total = safeNumber(heartbeat.totalLaps);
  const complete = lap !== null && total !== null && total > 0 && lap >= total;
  return flags.includes('COLD') || flags.includes('CHECKER') || flags.includes('COMPLETE') || complete ? 'cold' : 'live';
};

const isActiveTimingHeartbeat = (heartbeat) => {
  if (sourceState(heartbeat) !== 'live') return false;
  const flags = `${heartbeat?.currentFlag ?? ''} ${heartbeat?.SessionStatus ?? ''}`.toUpperCase();
  if (flags.includes('GREEN') || flags.includes('YELLOW')) return true;
  return false;
};

const historyPoints = (payload) => (Array.isArray(payload?.points) ? payload.points : []);

const isOfficialHistoryPoint = (point) => String(point?.source ?? '').toLowerCase().includes('official');

/** The season this history payload describes. `ingest-history.mjs` derives it
 *  from the canonical dataset's latest INDY NXT season and writes `seasonYear`;
 *  the yearSummaries maximum is the fallback for an older payload. Never
 *  hardcode a season here — the importer discovers new ones from the official
 *  season feed, and a stale literal would silently mislabel a new year. */
const historySeasonYear = (payload) => {
  const declared = Number(payload?.seasonYear);
  if (Number.isInteger(declared)) return declared;
  const years = asArray(payload?.yearSummaries)
    .map((summary) => Number(summary?.year))
    .filter((year) => Number.isInteger(year));
  return years.length ? Math.max(...years) : null;
};

const historyCurrentYearSummary = (payload) => {
  const season = historySeasonYear(payload);
  return season === null
    ? null
    : asArray(payload?.yearSummaries).find((summary) => Number(summary?.year) === season) ?? null;
};

const historyMeta = (payload) => {
  const points = historyPoints(payload);
  const officialRows = points.filter(isOfficialHistoryPoint).length;
  const checkedAgeSeconds = ageSeconds(payload?.checkedAt);
  const source = String(payload?.source ?? 'unknown');
  const sourceFingerprint = `${historySchemaVersion}:${source}:${points.length}:${officialRows}:${payload?.checkedAt ?? 'unchecked'}`;
  return {
    schemaVersion: historySchemaVersion,
    seasonYear: historySeasonYear(payload),
    rows: points.length,
    officialRows,
    provisionalRows: points.length - officialRows,
    checkedAt: payload?.checkedAt ?? null,
    checkedAgeSeconds,
    checkedAgeLabel: formatAge(checkedAgeSeconds),
    source,
    sourceFingerprint
  };
};

const historySplits = (payload) =>
  ['Street', 'Road', 'Oval']
    .map((trackType) => {
      const rows = historyPoints(payload).filter((point) => point.type === trackType);
      const finishes = rows.map((point) => point.finish);
      return {
        trackType,
        starts: rows.length,
        averageStart: roundOne(average(rows.map((point) => point.start))),
        averageFinish: roundOne(average(finishes)),
        averageDelta: roundOne(average(rows.map((point) => point.start - point.finish))),
        bestFinish: finishes.length ? Math.min(...finishes) : null,
        top10s: finishes.filter((finish) => finish <= 10).length,
        averageBestLapRank: roundOne(average(rows.map((point) => point.bestLapRank).filter((rank) => rank > 0))),
        officialRows: rows.filter(isOfficialHistoryPoint).length,
        provisionalRows: rows.filter((point) => !isOfficialHistoryPoint(point)).length
      };
    })
    .filter((row) => row.starts > 0);

const historyBench = (payload) => {
  const points = historyPoints(payload);
  const seasonYear = historySeasonYear(payload);
  const currentYear = historyCurrentYearSummary(payload);
  return [
    {
      name: 'Bryce Aron',
      driverId: 'bryce',
      year: seasonYear,
      starts: currentYear?.starts ?? points.length,
      bestFinish: payload?.bryceStanding?.bestFinish ?? currentYear?.bestFinish ?? null,
      top10s: payload?.bryceStanding?.top10 ?? currentYear?.top10s ?? null,
      averageFinish: roundOne(currentYear?.averageFinish ?? average(points.map((point) => point.finish)))
    },
    ...asArray(payload?.teammateSummaries).map((row) => ({
      name: row.name,
      driverId: row.driverId,
      year: row.year ?? seasonYear,
      starts: row.starts,
      bestFinish: row.bestFinish,
      top10s: row.top10s ?? null,
      averageFinish: roundOne(row.averageFinish)
    }))
  ]
    .filter((row) => Number(row.starts) > 0)
    .sort((left, right) => Number(left.averageFinish ?? 99) - Number(right.averageFinish ?? 99));
};

const withHistoryMeta = (payload) => ({
  ...payload,
  meta: historyMeta(payload)
});

const compactHistory = (payload) => {
  const points = historyPoints(payload);
  const deltaRows = points
    .map((point) => ({ race: point.race, type: point.type, start: point.start, finish: point.finish, delta: point.start - point.finish, source: point.source ?? null }))
    .sort((left, right) => right.delta - left.delta);
  return {
    meta: historyMeta(payload),
    bryceStanding: payload?.bryceStanding ?? null,
    currentYear: historyCurrentYearSummary(payload),
    latestRace: points.at(-1) ?? null,
    trackSplits: historySplits(payload),
    bestGain: deltaRows[0] ?? null,
    largestLoss: deltaRows.at(-1) ?? null,
    bestLapRank: points
      .filter((point) => point.bestLapRank > 0)
      .sort((left, right) => left.bestLapRank - right.bestLapRank)[0] ?? null,
    teammateBench: historyBench(payload)
  };
};

const networkKind = (name = '') => {
  const normalized = name.toLowerCase();
  if (normalized.includes('radio') || normalized.includes('sirius')) return 'audio';
  if (normalized.includes('indycar live')) return 'international';
  if (normalized.includes('app')) return 'app';
  if (normalized.includes('fs1') || normalized.includes('fs2') || normalized.includes('fox')) return 'video';
  return 'fallback';
};

const normalizeNetwork = (network, fallbackIndex) => {
  const name = network?.name?.trim();
  const url = network?.url?.trim();
  if (!name || !url) return null;
  return {
    id: network.id ?? `${name}-${fallbackIndex}`,
    name,
    url,
    logoPositive: network.logo_image_positive,
    logoNegative: network.logo_image_negative,
    kind: networkKind(name)
  };
};

const normalizeWatchLink = (link, fallbackIndex) => {
  const name = link?.image?.alt?.trim() || link?.text?.trim();
  const url = link?.url?.trim();
  if (!name || !url) return null;
  return {
    id: `config-${fallbackIndex}-${name}`,
    name,
    url,
    logoPositive: link.image?.source,
    kind: networkKind(name)
  };
};

const routeFromNetworks = ({ heartbeat, eventName, sessionName, sessionType, startsAt, endsAt, estimatedGreenFlag, source, note, networks }) => {
  const unique = networks.filter((network, index, all) => all.findIndex((candidate) => candidate.name === network.name && candidate.url === network.url) === index);
  const priority = ['FS1', 'FOX', 'FS2', 'Fox One', 'INDYCAR LIVE'];
  const priorityIndex = (network) => {
    const index = priority.findIndex((name) => network.name.includes(name));
    return index === -1 ? 99 : index;
  };
  const video = unique
    .filter((network) => network.kind === 'video')
    .sort((left, right) => priorityIndex(left) - priorityIndex(right));
  const primaryVideo = video[0];

  return {
    eventId: heartbeat.EventID ?? '',
    sessionId: heartbeat.EventSessionID ?? '',
    eventName,
    sessionName,
    sessionType,
    startsAt,
    endsAt,
    estimatedGreenFlag,
    primaryVideo,
    alternates: unique.filter((network) => network.kind !== 'audio' && network.kind !== 'international' && network !== primaryVideo),
    audio: unique.filter((network) => network.kind === 'audio'),
    international: unique.filter((network) => network.kind === 'international'),
    source,
    note
  };
};

const buildTrackActivityRoute = (payload, heartbeat) => {
  const event = asArray(payload?.trackactivity?.event).find((candidate) => String(candidate.eventid) === String(heartbeat.EventID));
  const session = asArray(event?.sessions?.session).find((candidate) => String(candidate.sessionid) === String(heartbeat.EventSessionID));
  if (!event || !session) return null;

  const networks = asArray(session.networks?.network)
    .map((network, index) => normalizeNetwork(network, index))
    .filter(Boolean);
  if (networks.length === 0) return null;

  return routeFromNetworks({
    heartbeat,
    eventName: event.eventname ?? heartbeat.eventName,
    sessionName: session.sessionlabel ?? heartbeat.SessionName,
    sessionType: session.sessiontype ?? heartbeat.SessionType,
    startsAt: session.startdatetime ?? '',
    endsAt: session.enddatetime,
    estimatedGreenFlag: session.estimatedgreenflag,
    source: 'trackactivity',
    note: `Matched current EventSessionID ${heartbeat.EventSessionID} from track activity.`,
    networks
  });
};

const buildScheduleRoute = (payload, heartbeat) => {
  const race = asArray(payload?.schedule?.race).find((candidate) => String(candidate.eventid) === String(heartbeat.EventID));
  if (!race) return null;

  const broadcasts = asArray(race.broadcasts?.broadcast);
  const sessionBroadcast =
    broadcasts.find((broadcast) => broadcast.name?.toLowerCase().includes(String(heartbeat.SessionName ?? '').toLowerCase())) ??
    broadcasts.find((broadcast) => broadcast.name?.toLowerCase().includes(String(heartbeat.SessionType ?? '').toLowerCase())) ??
    broadcasts[0];
  const listing = race.tv?.listing;
  const broadcastNetworks = asArray(sessionBroadcast?.networks?.network)
    .map((network, index) => normalizeNetwork(network, index))
    .filter(Boolean);
  const listingNetwork =
    listing?.channel && listing.datetime
      ? {
          id: `listing-${listing.channel}`,
          name: listing.channel,
          url: listing.channel.toUpperCase() === 'FS2' ? defaultRouteUrls.fs2 : defaultRouteUrls.fs1,
          logoPositive: listing.channel_logo_positive,
          logoNegative: listing.channel_logo_negative,
          kind: networkKind(listing.channel)
        }
      : null;
  const networks = listingNetwork ? [listingNetwork, ...broadcastNetworks] : broadcastNetworks;
  if (networks.length === 0) return null;

  return routeFromNetworks({
    heartbeat,
    eventName: race.name ?? heartbeat.eventName,
    sessionName: sessionBroadcast?.name ?? listing?.programname ?? heartbeat.SessionName,
    sessionType: heartbeat.SessionType,
    startsAt: sessionBroadcast?.start ?? listing?.datetime ?? '',
    endsAt: sessionBroadcast?.end,
    source: 'schedule',
    note: `Matched EventID ${heartbeat.EventID} from schedule feed.`,
    networks
  });
};

const buildConfigRoute = (payload, heartbeat) => {
  const networks = (payload?.ways_to_watch ?? [])
    .filter((link) => link.show !== false)
    .map((link, index) => normalizeWatchLink(link, index))
    .filter(Boolean);
  if (networks.length === 0) return null;

  return routeFromNetworks({
    heartbeat,
    eventName: heartbeat.eventName ?? 'Unknown event',
    sessionName: heartbeat.SessionName ?? 'Race',
    sessionType: heartbeat.SessionType ?? '',
    startsAt: '',
    source: 'config',
    note: 'Using generic Race Control watch links because no session route matched.',
    networks
  });
};

const buildUnavailableRoute = (heartbeat, note = 'Session route feeds are pending or unavailable; no authorized broadcast route is source-backed yet.') => ({
  eventId: heartbeat.EventID ?? '',
  sessionId: heartbeat.EventSessionID ?? '',
  eventName: heartbeat.eventName ?? 'Unknown event',
  sessionName: heartbeat.SessionName ?? 'Session pending',
  sessionType: heartbeat.SessionType ?? '',
  startsAt: '',
  alternates: [],
  audio: [],
  international: [],
  source: 'unavailable',
  note
});

const fetchEndpoint = async (endpoint) => {
  const fetchedAt = new Date().toISOString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), sourceFetchTimeoutMs);
  try {
    const response = await fetch(`${endpoint.url}?t=${Date.now()}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;
    return {
      ...endpoint,
      ok: response.ok,
      status: response.status,
      contentType: response.headers.get('content-type'),
      lastModified: response.headers.get('last-modified'),
      etag: response.headers.get('etag'),
      bytes: Buffer.byteLength(text),
      fetchedAt,
      payload,
      error: response.ok ? null : `${response.status} ${response.statusText}`
    };
  } catch (error) {
    return {
      ...endpoint,
      ok: false,
      status: 0,
      contentType: null,
      lastModified: null,
      etag: null,
      bytes: 0,
      fetchedAt,
      payload: null,
      error: error?.name === 'AbortError' ? `Timed out after ${sourceFetchTimeoutMs} ms` : error instanceof Error ? error.message : 'Unknown fetch error'
    };
  } finally {
    clearTimeout(timeout);
  }
};

const cacheEndpointResult = (endpoint, result) => {
  const cacheEntry = {
    result,
    checkedAt: Date.now()
  };
  endpointResultCache.set(endpoint.id, cacheEntry);
  return cacheEntry.result;
};

const fetchEndpointAndCache = async (endpoint) => {
  const result = await fetchEndpoint(endpoint);
  return cacheEndpointResult(endpoint, result);
};

const pendingEndpointResult = (endpoint, note) => ({
  ...endpoint,
  ok: false,
  status: 0,
  contentType: null,
  lastModified: null,
  etag: null,
  bytes: 0,
  fetchedAt: new Date().toISOString(),
  payload: null,
  error: note
});

const refreshEndpointInBackground = (endpoint) => {
  if (endpointRefreshes.has(endpoint.id)) return;
  const refresh = fetchEndpointAndCache(endpoint).finally(() => {
    endpointRefreshes.delete(endpoint.id);
  });
  endpointRefreshes.set(endpoint.id, refresh);
};

const cachedOrPendingEndpoint = (endpoint) => {
  const cacheEntry = endpointResultCache.get(endpoint.id);
  const cacheAgeMs = cacheEntry ? Date.now() - cacheEntry.checkedAt : Infinity;
  if (cacheAgeMs > enrichmentCacheTtlMs) refreshEndpointInBackground(endpoint);
  if (cacheEntry?.result) return cacheEntry.result;
  return pendingEndpointResult(endpoint, 'Enrichment feed refresh is pending; not blocking live timing response.');
};

const freshnessForResult = (result, state) => {
  const now = Date.now();
  const checkedAgeSeconds = ageSeconds(result.fetchedAt, now);
  const modifiedAgeSeconds = ageSeconds(result.lastModified, now);
  const checkedLabel = result.fetchedAt ? `checked ${formatAge(checkedAgeSeconds)}` : 'check time unavailable';
  const modifiedLabel = result.lastModified ? `modified ${formatAge(modifiedAgeSeconds)}` : 'no Last-Modified header';
  const freshnessLabel = result.ok ? `${checkedLabel}; ${modifiedLabel}` : `fetch failed; ${checkedLabel}`;

  return {
    fetchedAt: result.fetchedAt,
    lastModified: result.lastModified ?? null,
    etag: result.etag ?? null,
    bytes: result.bytes ?? 0,
    checkedAgeSeconds,
    modifiedAgeSeconds,
    freshnessLabel,
    state
  };
};

const parseNttDatetime = (value) => {
  if (!value) return null;
  const normalized = String(value).trim().replace(' ', 'T');
  const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
  return Number.isFinite(parsed) ? parsed : null;
};

const sourceEndpointSemantics = (result) => {
  if (!result.ok) {
    return {
      sourceState: 'error',
      readinessState: 'error',
      sourceSummary: null,
      note: result.error
    };
  }

  if (result.id === 'ntt_data_polling') {
    const rows = Array.isArray(result.payload) ? result.payload : [];
    const latestDatetime = rows.map((row) => row?.Datetime).filter(Boolean).sort().at(-1) ?? null;
    const latestMs = parseNttDatetime(latestDatetime);
    const payloadAgeSeconds = latestMs === null ? null : Math.max(0, Math.round((Date.now() - latestMs) / 1000));
    const stale = payloadAgeSeconds === null || payloadAgeSeconds > 3600;
    return {
      sourceState: stale ? 'stale' : 'cold',
      readinessState: stale ? 'candidate_unavailable' : 'candidate_unverified',
      sourceSummary: {
        rowCount: rows.length,
        datasets: [...new Set(rows.map((row) => row?.Dataset).filter(Boolean))],
        latestDatetime,
        payloadAgeSeconds
      },
      note: stale
        ? `Candidate NTT prediction blob is reachable but stale${latestDatetime ? `; latest payload datetime ${latestDatetime}` : ''}. Treat as unavailable for INDY NXT readiness.`
        : 'Candidate NTT prediction blob is fresh enough to inspect, but must remain unverified until live INDY NXT relevance is proven.'
    };
  }

  if (result.id === 'timing') {
    const timing = result.payload?.timing_results;
    const heartbeat = timing?.heartbeat;
    const rows = Array.isArray(timing?.Item) ? timing.Item : [];
    const bryce = rows.find((row) => isBryceTimingRow(row, heartbeat)) ?? null;
    const timingState = sourceState(heartbeat);
    const sourceSummary = {
      eventName: heartbeat?.eventName ?? null,
      series: heartbeat?.Series ?? null,
      sessionName: heartbeat?.SessionName ?? null,
      sessionStatus: heartbeat?.SessionStatus ?? null,
      flag: heartbeat?.currentFlag ?? null,
      lap: heartbeat?.lapNumber ?? null,
      totalLaps: heartbeat?.totalLaps ?? null,
      eventId: heartbeat?.EventID ?? null,
      eventSessionId: heartbeat?.EventSessionID ?? null,
      trackName: heartbeat?.trackName ?? null,
      rowCount: rows.length,
      brycePresent: Boolean(bryce)
    };

    if (!heartbeat) {
      return {
        sourceState: 'error',
        readinessState: 'payload_invalid',
        sourceSummary,
        note: 'Timing endpoint is reachable but missing a Race Control heartbeat; unavailable for BryceCast readiness.'
      };
    }

    if (!bryce) {
      return {
        sourceState: timingState,
        readinessState: 'wrong_session',
        sourceSummary,
        note: `${rows.length} timing rows loaded, but no Bryce Aron timing row is present. Treat as wrong-session for BryceCast readiness.`
      };
    }

    return {
      sourceState: timingState,
      readinessState: timingState === 'live' ? 'available' : 'cold_session',
      sourceSummary,
      note: `${rows.length} timing rows loaded with Bryce Aron present; session ${heartbeat.currentFlag ?? 'unknown'}.`
    };
  }

  if (result.id === 'drivers_nxt') {
    const drivers = Array.isArray(result.payload?.drivers?.driver) ? result.payload.drivers.driver : [];
    const bryce = drivers.find(isBryceProfile) ?? null;
    const sourceSummary = {
      driverCount: drivers.length,
      brycePresent: Boolean(bryce),
      driverid: bryce?.driverid ?? null,
      rcDriverId: bryce?.rc_driver_id ?? null,
      team: bryce?.team ?? null,
      radiofrequency: bryce?.radiofrequency ?? null,
      points: bryce?.stats?.points ?? null
    };

    if (!bryce) {
      return {
        sourceState: 'stale',
        readinessState: 'profile_unavailable',
        sourceSummary,
        note: `${drivers.length} NXT driver profiles loaded, but Bryce Aron was not present. Treat profile/radio enrichment as unavailable.`
      };
    }

    if (!bryce.radiofrequency) {
      return {
        sourceState: 'stale',
        readinessState: 'profile_partial',
        sourceSummary,
        note: 'Bryce profile loaded from NXT driver feed, but radio frequency metadata is unavailable.'
      };
    }

    return {
      sourceState: 'live',
      readinessState: 'available',
      sourceSummary,
      note: `Bryce profile loaded with radio frequency ${bryce.radiofrequency}.`
    };
  }

  if (result.role === 'wrong_series_guard_reference') {
    return {
      sourceState: 'cold',
      readinessState: 'reference_only',
      sourceSummary: null,
      note: `${result.bytes} bytes loaded. Reference-only wrong-series guard; do not treat as Bryce live timing.`
    };
  }

  return {
    sourceState: 'live',
    readinessState: 'available',
    sourceSummary: null,
    note: `${result.bytes} bytes loaded.`
  };
};

const endpointProbe = (result, state, note) => ({
  id: result.id,
  label: result.label,
  url: result.url,
  state,
  note,
  ...freshnessForResult(result, state)
});

const driverProfileEndpointProbe = (result, profile, unavailableNote) => {
  if (!profile) {
    return endpointProbe(result, 'stale', unavailableNote);
  }
  if (!profile.radiofrequency) {
    return endpointProbe(result, 'stale', 'Bryce profile loaded, but radio frequency metadata is unavailable.');
  }
  return endpointProbe(result, 'live', `Bryce profile loaded with radio frequency ${profile.radiofrequency}.`);
};

const fetchRaceControl = async () => {
  const timingEndpoint = raceControlEndpoints.find((endpoint) => endpoint.id === 'timing');
  const enrichmentEndpoints = raceControlEndpoints.filter((endpoint) => endpoint.id !== 'timing');
  const timingResult = timingEndpoint
    ? await fetchEndpointAndCache(timingEndpoint)
    : pendingEndpointResult(
        {
          id: 'timing',
          label: 'Timing and scoring',
          url: '',
          series: 'global_active_session',
          cadence: 'fast',
          role: 'primary_timing'
        },
        'Timing endpoint is not configured.'
      );
  const enrichmentResults = enrichmentEndpoints.map(cachedOrPendingEndpoint);
  return [timingResult, ...enrichmentResults];
};
const fetchSourceProbes = async () => Promise.all(sourceProbeEndpoints.map(fetchEndpointAndCache));

// Bounded and memoized: see scripts/lib/archived-bryce-sample.mjs. The old
// inline query read the whole archive on every call (~26 s on 19 GB).
const archivedBryceSample = createArchivedBryceSampleReader({ sqlitePath });
const readLatestArchivedRaw = () => archivedBryceSample.read();

const archivedSnapshot = ({ reason, liveResults, fallbackProfile }) => {
  const archived = readLatestArchivedRaw();
  const raw = archived?.raw;
  const archivedCheckedAt = archived?.checkedAt ?? new Date().toISOString();
  const timing = raw?.timing?.timing_results;
  const heartbeat = timing?.heartbeat;
  const timingRows = Array.isArray(timing?.Item) ? timing.Item : [];
  const drivers = raw?.drivers_nxt?.drivers?.driver ?? [];
  const config = raw?.config ?? {};
  const schedule = raw?.schedule_nxt;
  const trackActivity = raw?.trackactivity_nxt;
  const bryce = timingRows.find((row) => isBryceTimingRow(row, heartbeat));
  const archivedBryceProfile = Array.isArray(drivers) ? drivers.find(isBryceProfile) : null;
  const bryceProfile = archivedBryceProfile ?? fallbackProfile ?? fallbackBryceProfile(bryce);

  if (!heartbeat || !bryce || timingRows.length === 0) return null;

  const archivedResults = liveResults.map((result) => {
    if (result.id === 'timing') {
      return endpointProbe(result, 'stale', `${reason} Using the latest archived INDY NXT Race Control timing sample instead.`);
    }
    if (!result.ok) return endpointProbe(result, 'error', result.error);
    if (result.id === 'drivers_nxt') {
      const currentDrivers = Array.isArray(result.payload?.drivers?.driver) ? result.payload.drivers.driver : [];
      const currentBryceProfile = currentDrivers.find(isBryceProfile) ?? null;
      return driverProfileEndpointProbe(
        result,
        currentBryceProfile,
        'Archived Bryce timing fallback is active, but the current NXT driver profile feed did not prove Bryce profile/radio enrichment.'
      );
    }
    if (result.id === 'config') return endpointProbe(result, config.track_map_url ? 'live' : 'stale', config.track_map_url ? 'Track map URL found.' : 'Config loaded without map.');
    if (result.id === 'schedule_nxt') return endpointProbe(result, 'live', 'Schedule feed loaded for session broadcast routing.');
    if (result.id === 'trackactivity_nxt') return endpointProbe(result, 'live', 'Track activity feed loaded for EventSessionID routing.');
    return endpointProbe(result, 'live', `${result.bytes} bytes loaded.`);
  });

  return {
    heartbeat,
    timingRows: timingRows.sort((left, right) => Number(left.rank) - Number(right.rank)),
    bryce,
    bryceProfile,
    trackMapUrl: config.track_map_url ?? '',
    broadcastRoute: buildTrackActivityRoute(trackActivity, heartbeat) ?? buildScheduleRoute(schedule, heartbeat) ?? buildConfigRoute(config, heartbeat) ?? buildUnavailableRoute(heartbeat, 'Archived timing is available, but current route feeds did not produce a source-backed session route.'),
    updatedAt: archivedCheckedAt,
    sourceState: 'stale',
    sourceProbes: [
      endpointProbe(
        {
          id: 'bryce-row-guard',
          label: 'Bryce row guard',
          url: raceControlEndpoints.find((endpoint) => endpoint.id === 'timing')?.url ?? '',
          ok: true,
          bytes: 0,
          fetchedAt: archivedCheckedAt
        },
        'stale',
        reason
      ),
      ...archivedResults
    ]
  };
};

// `archivedFallback` substitutes the newest archived Bryce sample when a LIVE
// frame has timing rows but no Bryce row. Replay frames must never take it: the
// substitute would be a different race, and finding it is a LIKE scan of every
// payload in the archive (19 GB in production, ~26 s, synchronous on the event
// loop). Every Timing71 feed opens with a few seconds of frames that have no
// Bryce row, so parallel replay reads at a race's start stalled the whole server
// on November 15, 2026.
export const buildRaceSnapshotFromResults = (results, { archivedFallback = true } = {}) => {
  const timing = results.find((result) => result.id === 'timing')?.payload?.timing_results;
  const drivers = results.find((result) => result.id === 'drivers_nxt')?.payload?.drivers?.driver ?? [];
  const config = results.find((result) => result.id === 'config')?.payload ?? {};
  const schedule = results.find((result) => result.id === 'schedule_nxt')?.payload;
  const trackActivity = results.find((result) => result.id === 'trackactivity_nxt')?.payload;
  const heartbeat = timing?.heartbeat;
  const timingRows = Array.isArray(timing?.Item) ? timing.Item : [];
  const bryce = timingRows.find((row) => isBryceTimingRow(row, heartbeat));
  const liveBryceProfile = Array.isArray(drivers) ? drivers.find(isBryceProfile) : null;
  const bryceProfile = liveBryceProfile ?? fallbackBryceProfile(bryce);

  if (!heartbeat || !bryce || timingRows.length === 0) {
    if (archivedFallback && heartbeat && !bryce && timingRows.length > 0) {
      const cached = archivedSnapshot({
        reason: describeBryceMiss(heartbeat, timingRows),
        liveResults: results,
        fallbackProfile: liveBryceProfile
      });
      if (cached) return cached;
    }
    const errors = results.filter((result) => !result.ok).map((result) => `${result.id}: ${result.error}`).join('; ');
    throw Object.assign(new Error(`Race Control payload missing heartbeat or Bryce row. ${errors}`.trim()), { statusCode: 502 });
  }

  const state = sourceState(heartbeat);
  const sourceProbes = results.map((result) => {
    if (!result.ok) return endpointProbe(result, 'error', result.error);
    if (result.id === 'timing') return endpointProbe(result, state, `${timingRows.length} timing rows loaded; session ${heartbeat.currentFlag ?? 'unknown'}.`);
    if (result.id === 'drivers_nxt') {
      return driverProfileEndpointProbe(
        result,
        liveBryceProfile,
        'Bryce timing row is live, but the NXT driver profile was unavailable; using fallback profile identity fields.'
      );
    }
    if (result.id === 'config') return endpointProbe(result, config.track_map_url ? 'live' : 'stale', config.track_map_url ? 'Track map URL found.' : 'Config loaded without map.');
    if (result.id === 'schedule_nxt') return endpointProbe(result, 'live', 'Schedule feed loaded for session broadcast routing.');
    if (result.id === 'trackactivity_nxt') return endpointProbe(result, 'live', 'Track activity feed loaded for EventSessionID routing.');
    return endpointProbe(result, 'live', `${result.bytes} bytes loaded.`);
  });

  return {
    heartbeat,
    timingRows: timingRows.sort((left, right) => Number(left.rank) - Number(right.rank)),
    bryce,
    bryceProfile,
    trackMapUrl: config.track_map_url ?? '',
    broadcastRoute: buildTrackActivityRoute(trackActivity, heartbeat) ?? buildScheduleRoute(schedule, heartbeat) ?? buildConfigRoute(config, heartbeat) ?? buildUnavailableRoute(heartbeat),
    updatedAt: new Date().toISOString(),
    sourceState: state,
    sourceProbes
  };
};

const buildRaceSnapshotFromUpstream = async () => buildRaceSnapshotFromResults(await fetchRaceControl());

const buildSourceReportFromResults = (results, checkedAt = new Date().toISOString()) => {
  return {
    checkedAt,
    endpoints: results.map((result) => {
      const semantics = sourceEndpointSemantics(result);
      const freshness = freshnessForResult(result, semantics.sourceState);
      return {
        id: result.id,
        label: result.label,
        series: result.series ?? null,
        cadence: result.cadence ?? null,
        role: result.role ?? null,
        proxyPath: result.proxyPath ?? null,
        url: result.url,
        ok: result.ok,
        status: result.status,
        sourceState: semantics.sourceState,
        readinessState: semantics.readinessState,
        contentType: result.contentType,
        fetchedAt: result.fetchedAt,
        lastModified: result.lastModified,
        etag: result.etag,
        bytes: result.bytes,
        checkedAgeSeconds: freshness.checkedAgeSeconds,
        modifiedAgeSeconds: freshness.modifiedAgeSeconds,
        freshnessLabel: freshness.freshnessLabel,
        sourceSummary: semantics.sourceSummary,
        note: semantics.note
      };
    })
  };
};

const buildSourceReportFromUpstream = async () => buildSourceReportFromResults(await fetchSourceProbes());

const readJsonFile = async (path, fallback = null) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
};

const writeJsonFile = async (path, payload) => {
  const body = {
    ...payload,
    updatedAt: new Date().toISOString()
  };
  await mkdir(dataDir, { recursive: true });
  await writeFile(path, JSON.stringify(body, null, 2));
  return body;
};

const readBodyJson = async (req) => {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw Object.assign(new Error('Operator payload exceeds 64 KiB.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  try { return body ? JSON.parse(body) : {}; }
  catch { throw Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 }); }
};

/** Cloudflared also connects from loopback. A proxied request must never acquire
 * local operator privileges merely because its TCP peer is 127.0.0.1. */
export const isOperatorRequest = (req, token = process.env.BRYCECAST_OPERATOR_TOKEN) => {
  const auth = String(req.headers.authorization ?? '');
  if (token && auth.startsWith('Bearer ')) {
    const expected = Buffer.from(String(token));
    const received = Buffer.from(auth.slice(7));
    if (expected.length === received.length && timingSafeEqual(expected, received)) return true;
  }
  const loopback = loopbackAddresses.has(req.socket?.remoteAddress);
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(String(req.headers.host ?? ''));
  const proxied = Object.keys(req.headers).some((name) => /^(?:cf-|x-forwarded-|forwarded$|x-real-ip$)/i.test(name));
  const browser = req.headers.origin || req.headers['sec-fetch-site'];
  return Boolean(loopback && localHost && !proxied && !browser);
};

/**
 * Compact, read-only view of the unattended pipeline's status file. Failures are
 * surfaced rather than smoothed over: `lastOutcome` and `abandoned` are the two
 * fields that say "a race did not make it onto the site".
 */
const postraceAutoSummary = (payload, { compact = false } = {}) => {
  if (!payload) return { available: false, lastRunAt: null, lastSuccessAt: null };
  const lastRun = payload.lastRun ?? null;
  const detail = compact
    ? {
        pendingRetries: (payload.pendingRetries ?? []).length,
        abandoned: (payload.abandoned ?? []).length,
        flags: (payload.flags ?? []).length
      }
    : {
        pendingRetries: payload.pendingRetries ?? [],
        abandoned: payload.abandoned ?? [],
        flags: payload.flags ?? []
      };
  return {
    available: true,
    schemaVersion: payload.schemaVersion ?? null,
    updatedAt: payload.updatedAt ?? null,
    lastRunAt: payload.lastRunAt ?? null,
    lastSuccessAt: payload.lastSuccessAt ?? null,
    lastPublishAt: payload.lastPublishAt ?? null,
    lastOutcome: lastRun?.outcome ?? null,
    lastSummary: lastRun?.summary ?? null,
    lastGateReason: lastRun?.gate?.reason ?? null,
    lastContentChanged: lastRun?.contentDiff?.changed ?? null,
    sessionCounts: payload.sessionCounts ?? {},
    ...detail
  };
};

const fileStatus = async (path) => {
  try {
    const info = await stat(path);
    const mtime = info.mtime.toISOString();
    const modifiedAgeSeconds = ageSeconds(mtime);
    return {
      exists: true,
      path: relative(root, path),
      size: info.size,
      mtime,
      modifiedAgeSeconds,
      freshnessLabel: `updated ${formatAge(modifiedAgeSeconds)}`
    };
  } catch {
    return { exists: false, path: relative(root, path), size: 0, mtime: null, modifiedAgeSeconds: null, freshnessLabel: 'not found' };
  }
};

const replayNumber = (value) => {
  return safeNumber(value);
};

const replayTime = (value) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const replayArchiveState = (available, totalCount, rowCount) => {
  if (!available) return 'missing';
  if (totalCount === 0) return 'empty';
  if (rowCount < 10) return 'tiny';
  return 'ready';
};

const buildReplayRows = (rows) => {
  const firstTime = replayTime(rows[0]?.checked_at);
  return rows.map((row, index) => {
    const rank = replayNumber(row.rank);
    const startPosition = replayNumber(row.start_position);
    const passes = replayNumber(row.passes);
    const passed = replayNumber(row.passed);
    const rowTime = replayTime(row.checked_at);

    return {
      checkedAt: row.checked_at,
      sessionKey: row.session_key,
      elapsedSeconds: firstTime !== null && rowTime !== null ? Math.round((rowTime - firstTime) / 1000) : null,
      sample: index + 1,
      timeLabel: new Date(row.checked_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      rank,
      liveRank: replayNumber(row.live_rank),
      startPosition,
      positionDelta: startPosition !== null && rank !== null ? startPosition - rank : null,
      laps: row.laps ?? '',
      status: row.status || '',
      comment: row.comment || '',
      gap: row.gap || '',
      liveGap: row.live_gap || '',
      diff: row.diff || '',
      bestLapTime: row.best_lap_time || '',
      bestLap: row.best_lap || '',
      lastLapTime: row.last_lap_time || '',
      bestSpeed: replayNumber(row.best_speed),
      lastSpeed: replayNumber(row.last_speed),
      averageSpeed: replayNumber(row.average_speed),
      passes,
      passed,
      netPasses: passes !== null && passed !== null ? passes - passed : null,
      pitStops: replayNumber(row.pit_stops),
      lastPitLap: replayNumber(row.last_pit_lap),
      sincePitLap: replayNumber(row.since_pit_lap),
      tire: row.tire || '',
      overtakeRemain: replayNumber(row.overtake_remain),
      overtakeActive: row.overtake_active || '',
      lapDistance: replayNumber(row.lap_distance),
      liveDiffAhead: row.live_diff_ahead || '',
      liveDiffBehind: row.live_diff_behind || '',
      totalDriverPoints: replayNumber(row.total_driver_points),
      totalEntrantPoints: replayNumber(row.total_entrant_points),
      runningDriverPoints: replayNumber(row.running_driver_points),
      radiofrequency: row.radiofrequency || '',
      sourceState: row.source_state || '',
      flag: row.flag || ''
    };
  });
};

const buildReplaySummary = (rows) => {
  const first = rows[0] ?? null;
  const latest = rows.at(-1) ?? null;
  const ranks = rows.map((row) => replayNumber(row.rank)).filter((rank) => rank !== null);
  const firstRank = replayNumber(first?.rank);
  const latestRank = replayNumber(latest?.rank);
  const positionDelta = firstRank !== null && latestRank !== null ? firstRank - latestRank : null;
  const firstTime = replayTime(first?.checked_at);
  const latestTime = replayTime(latest?.checked_at);
  const statusEvents = [];
  let previousStatus = null;

  for (const row of rows) {
    const status = row.status || 'Unknown';
    const comment = row.comment || '';
    if (status !== previousStatus || comment) {
      statusEvents.push({
        checkedAt: row.checked_at,
        status,
        comment,
        rank: replayNumber(row.rank),
        gap: row.gap || row.live_gap || row.diff || ''
      });
    }
    previousStatus = status;
  }

  return {
    firstCheckedAt: first?.checked_at ?? null,
    lastCheckedAt: latest?.checked_at ?? null,
    coverageMinutes: firstTime !== null && latestTime !== null ? Math.round(((latestTime - firstTime) / 60000) * 10) / 10 : 0,
    firstRank,
    lastRank: latestRank,
    latestRank,
    bestRank: ranks.length ? Math.min(...ranks) : null,
    worstRank: ranks.length ? Math.max(...ranks) : null,
    positionDelta,
    rankDelta: positionDelta,
    netPasses:
      replayNumber(latest?.passes) !== null && replayNumber(latest?.passed) !== null ? replayNumber(latest.passes) - replayNumber(latest.passed) : null,
    latestStatus: latest?.status ?? '',
    latestComment: latest?.comment ?? '',
    latestGap: latest?.gap || latest?.live_gap || latest?.diff || '',
    latestLaps: latest?.laps ?? '',
    latestBestLapTime: latest?.best_lap_time ?? '',
    latestPassNet:
      replayNumber(latest?.passes) !== null && replayNumber(latest?.passed) !== null ? replayNumber(latest.passes) - replayNumber(latest.passed) : null,
    statusEvents: statusEvents.slice(-12)
  };
};

// The archived sample columns every replay reader returns. Older archives lack
// some of the later columns; those read as NULL.
const replaySampleSelectList = (db) => {
  const sampleColumns = new Set(db.prepare('PRAGMA table_info(bryce_samples)').all().map((column) => column.name));
  const sampleColumn = (column) => (sampleColumns.has(column) ? `b.${column}` : `NULL AS ${column}`);
  return `b.checked_at, b.session_key, b.rank, b.live_rank, b.start_position, b.laps, b.status, b.comment,
                 b.gap, b.live_gap, b.diff, b.best_lap_time, ${sampleColumn('best_lap')}, b.last_lap_time,
                 b.best_speed, b.last_speed, ${sampleColumn('average_speed')}, b.passes, b.passed,
                 b.pit_stops, ${sampleColumn('last_pit_lap')}, ${sampleColumn('since_pit_lap')},
                 ${sampleColumn('tire')}, ${sampleColumn('overtake_remain')}, ${sampleColumn('overtake_active')},
                 ${sampleColumn('lap_distance')}, ${sampleColumn('live_diff_ahead')}, ${sampleColumn('live_diff_behind')},
                 ${sampleColumn('total_driver_points')}, ${sampleColumn('total_entrant_points')},
                 ${sampleColumn('running_driver_points')}, ${sampleColumn('radiofrequency')}, s.source_state, s.flag`;
};

// What a replay answer reports beside its rows, given the rows the archive
// selected for it.
const replayRowsWarnings = (archiveState, rows) => {
  const warnings = [];
  if (archiveState === 'empty') warnings.push('No Bryce samples found. Run npm run poll:race or npm run poll:race:watch during a session.');
  if (archiveState === 'tiny') warnings.push('Archive has fewer than 10 samples. Treat this as coverage proof, not a full race trend.');
  if (rows.length > 1 && new Set(rows.map((row) => `${row.rank}-${row.status}-${row.gap}-${row.laps}`)).size === 1) {
    warnings.push('No movement detected across returned samples. This is likely a repeated cold/post-race archive slice.');
  }
  return warnings;
};

export const queryReplay = ({
  limit: limitValue,
  offset: offsetValue,
  sessionKey: requestedSessionKey,
  sample: sampleMode,
  beforeCheckedAt = null
}) => {
  const limit = Math.min(Math.max(Number(limitValue) || 100, 1), 500);
  const offset = Math.max(Number(offsetValue) || 0, 0);
  const perLap = sampleMode === 'lap';
  try {
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const total = db.prepare('SELECT COUNT(*) AS count FROM bryce_samples').get();
      const totalCount = Number(total?.count ?? 0);
      const latest = db.prepare('SELECT session_key FROM bryce_samples ORDER BY id DESC LIMIT 1').get();
      const sessionKey = requestedSessionKey || latest?.session_key || null;
      const sessions = db
        .prepare(
          `
          SELECT b.session_key AS sessionKey,
                 COUNT(*) AS samples,
                 MIN(b.checked_at) AS firstCheckedAt,
                 MAX(b.checked_at) AS lastCheckedAt,
                 MIN(s.event_name) AS eventName,
                 MIN(s.session_name) AS sessionName
          FROM bryce_samples b
          LEFT JOIN race_snapshots s ON s.id = b.snapshot_id
          GROUP BY b.session_key
          ORDER BY MAX(b.checked_at) DESC
        `
        )
        .all()
        .map((session) => ({
          ...session,
          samples: Number(session.samples ?? 0)
        }));

      const rows = db
        .prepare(
          `
          SELECT ${replaySampleSelectList(db)}
          FROM bryce_samples b
          LEFT JOIN race_snapshots s ON s.id = b.snapshot_id
          WHERE (? IS NULL OR b.session_key = ?)
            AND (? IS NULL OR b.checked_at <= ?)
          ${perLap
            ? `AND b.checked_at = (
                 SELECT MAX(b2.checked_at) FROM bryce_samples b2
                 WHERE b2.session_key = b.session_key AND b2.laps = b.laps
               )`
            : ''}
          ORDER BY ${perLap ? 'CAST(b.laps AS INTEGER) ASC' : 'b.checked_at DESC'}
          LIMIT ?
          OFFSET ?
        `
        )
        .all(sessionKey, sessionKey, beforeCheckedAt, beforeCheckedAt, limit, offset);
      if (!perLap) rows.reverse();
      const selected = sessionKey ? db.prepare('SELECT COUNT(*) AS count FROM bryce_samples WHERE session_key = ?').get(sessionKey) : total;
      const selectedCount = Number(selected?.count ?? rows.length);
      const returnedRows = buildReplayRows(rows);
      const archiveState = replayArchiveState(true, selectedCount, selectedCount);
      const warnings = replayRowsWarnings(archiveState, rows);

      return {
        available: true,
        sqlite: relative(root, sqlitePath),
        generatedAt: new Date().toISOString(),
        archiveState,
        count: totalCount,
        returned: rows.length,
        selectedCount,
        sessionKey,
        sessions,
        summary: buildReplaySummary(rows),
        rows: returnedRows,
        warnings
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      available: false,
      sqlite: relative(root, sqlitePath),
      generatedAt: new Date().toISOString(),
      archiveState: 'missing',
      count: 0,
      returned: 0,
      selectedCount: 0,
      sessionKey: null,
      sessions: [],
      summary: buildReplaySummary([]),
      rows: [],
      warnings: ['SQLite archive unavailable. Run npm run poll:race to create the local archive.'],
      error: error instanceof Error ? error.message : 'SQLite unavailable'
    };
  }
};

// queryReplay({ limit: 5 }) is what every readiness answer carries, and it is
// costly: archive-wide COUNT(*) and GROUP BY scans of bryce_samples (no index on
// session_key or checked_at) plus a race_snapshots lookup per sample, all on
// node:sqlite's synchronous driver, so the whole server (pages, assets, every
// other API call) waits while it runs. Each open tab asks for readiness every
// 15 s off-season. Its answer changes only when the archive does, so keep it
// until the SQLite file or its WAL changes size or modification time.
const archiveSignature = () => archiveSignatureOf(sqlitePath);
// Nothing downstream writes to the summary (buildReadinessPayloadFromParts
// embeds it, buildReadinessGates reads archiveState, sendJson serializes it),
// but every caller gets its own copy all the same: a few KB, so one response
// can never change what the next one sends.
let readinessReplayMemo = null;
const readinessReplayMemoFor = (signature) => {
  if (readinessReplayMemo?.signature !== signature) readinessReplayMemo = { signature, value: queryReplay({ limit: 5 }) };
  return readinessReplayMemo.value;
};
export const readinessReplaySummary = () => structuredClone(readinessReplayMemoFor(archiveSignature()));

// A replay frame's readiness carries the same block for one session: the five
// archived Bryce samples at or before the frame, and that session's sample
// count. Each replay viewer asks for it about once a second for the whole race,
// and queryReplay answered it with the same archive-wide scans as above plus
// two more over bryce_samples, which has no index at all in the archive the
// runner writes: about 130 ms a frame on a 162k-sample test archive, and 0.6 to
// 4.7 s on the production one, with the whole server waiting each time. The
// archive-wide parts (count, sessions) are the memo's; the session's samples are
// read once, in order, and kept until the archive changes, so a frame is a
// binary search. A few sessions at a time, most recently asked first.
const REPLAY_FRAME_SESSIONS_MAX = Math.max(1, Number(process.env.BRYCECAST_REPLAY_FRAME_SESSIONS ?? 8) || 8);
const replayFrameSessions = new Map();
const replayFrameSessionSamples = (sessionKey, signature) => {
  const cached = replayFrameSessions.get(sessionKey);
  if (cached?.signature === signature) {
    replayFrameSessions.delete(sessionKey);
    replayFrameSessions.set(sessionKey, cached);
    return cached;
  }
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  let entry;
  try {
    const samples = db
      .prepare(
        `
        SELECT ${replaySampleSelectList(db)}
        FROM bryce_samples b
        LEFT JOIN race_snapshots s ON s.id = b.snapshot_id
        WHERE b.session_key = ?
        ORDER BY b.checked_at ASC, b.id ASC
      `
      )
      .all(sessionKey);
    entry = { signature, samples };
  } finally {
    db.close();
  }
  replayFrameSessions.delete(sessionKey);
  replayFrameSessions.set(sessionKey, entry);
  while (replayFrameSessions.size > REPLAY_FRAME_SESSIONS_MAX) replayFrameSessions.delete(replayFrameSessions.keys().next().value);
  return entry;
};

/** queryReplay({ limit, sessionKey, beforeCheckedAt }), answered from the memo
 * and the session's kept samples: the same fields and values (generatedAt is
 * this call's). */
export const replayFrameSummary = ({ sessionKey: requestedSessionKey, beforeCheckedAt = null, limit = 5 }) => {
  const signature = archiveSignature();
  const archive = readinessReplayMemoFor(signature);
  if (!archive.available) return { ...structuredClone(archive), generatedAt: new Date().toISOString() };
  const sessionKey = requestedSessionKey || archive.sessionKey || null;
  if (!sessionKey) return queryReplay({ limit, beforeCheckedAt });
  let samples;
  try {
    ({ samples } = replayFrameSessionSamples(sessionKey, signature));
  } catch {
    return queryReplay({ limit, sessionKey, beforeCheckedAt });
  }
  // The samples are in checked_at order: find the first one after the frame.
  let end = samples.length;
  if (beforeCheckedAt !== null && beforeCheckedAt !== undefined) {
    const bound = String(beforeCheckedAt);
    let low = 0;
    let high = samples.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (samples[middle].checked_at <= bound) low = middle + 1;
      else high = middle;
    }
    end = low;
  }
  const take = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = samples.slice(Math.max(0, end - take), end).map((row) => ({ ...row }));
  const selectedCount = samples.length;
  const archiveState = replayArchiveState(true, selectedCount, selectedCount);
  return {
    available: true,
    sqlite: archive.sqlite,
    generatedAt: new Date().toISOString(),
    archiveState,
    count: archive.count,
    returned: rows.length,
    selectedCount,
    sessionKey,
    sessions: structuredClone(archive.sessions),
    summary: buildReplaySummary(rows),
    rows: buildReplayRows(rows),
    warnings: replayRowsWarnings(archiveState, rows)
  };
};

export const compactTimingRowForReadiness = (row, heartbeat = null) => ({
  driverId: row?.DriverID === null || row?.DriverID === undefined ? '' : String(row.DriverID),
  no: row?.no ?? '',
  firstName: row?.firstName ?? '',
  lastName: row?.lastName ?? '',
  name: `${row?.firstName ?? ''} ${row?.lastName ?? ''}`.trim(),
  team: row?.team ?? '',
  rank: safeNumber(row?.rank),
  liveRank: safeNumber(row?.liveRank),
  startPosition: safeNumber(row?.startPosition),
  status: row?.status ?? '',
  comment: row?.comment ?? '',
  gap: row?.gap ?? '',
  liveGap: row?.liveGap ?? '',
  diff: row?.diff ?? '',
  laps: row?.laps ?? '',
  bestLapTime: row?.bestLapTime ?? '',
  lastLapTime: row?.lastLapTime ?? '',
  bestSpeed: safeNumber(row?.BestSpeed),
  lastSpeed: safeNumber(row?.LastSpeed),
  averageSpeed: safeNumber(row?.AverageSpeed),
  passes: safeNumber(row?.Passes),
  passed: safeNumber(row?.Passed),
  pitStops: safeNumber(row?.pitStops),
  lastPitLap: safeNumber(row?.lastPitLap),
  sincePitLap: safeNumber(row?.sincePitLap),
  tire: row?.Tire ?? '',
  overtakeRemain: safeNumber(row?.OverTake_Remain),
  overtakeActive: row?.OverTake_Active ?? '',
  lapDistance: safeNumber(row?.lapDistance),
  liveDiffAhead: row?.liveDiffAhead ?? '',
  liveDiffBehind: row?.liveDiffBehind ?? '',
  runningDriverPoints: safeNumber(row?.runningDriverPoints),
  totalDriverPoints: safeNumber(row?.totalDriverPoints),
  totalEntrantPoints: safeNumber(row?.totalEntrantPoints),
  bryce: isBryceTimingRow(row, heartbeat)
});

const heartbeatSummary = (heartbeat = null) => ({
  eventName: heartbeat?.eventName ?? null,
  eventId: heartbeat?.EventID ?? null,
  eventSessionId: heartbeat?.EventSessionID ?? null,
  sessionName: heartbeat?.SessionName ?? null,
  sessionType: heartbeat?.SessionType ?? null,
  sessionStatus: heartbeat?.SessionStatus ?? null,
  series: heartbeat?.Series ?? null,
  flag: heartbeat?.currentFlag ?? null,
  lap: safeNumber(heartbeat?.lapNumber),
  totalLaps: safeNumber(heartbeat?.totalLaps),
  trackName: heartbeat?.trackName ?? null,
  trackType: heartbeat?.trackType ?? null
});

const compactSourceHealthState = (sourceReport = {}) => {
  const endpoints = asArray(sourceReport.endpoints).map((endpoint) => ({
    id: endpoint.id,
    role: endpoint.role ?? null,
    series: endpoint.series ?? null,
    cadence: endpoint.cadence ?? null,
    ok: Boolean(endpoint.ok),
    status: endpoint.status ?? null,
    sourceState: endpoint.sourceState ?? 'error',
    readinessState: endpoint.readinessState ?? 'unknown',
    checkedAgeSeconds: endpoint.checkedAgeSeconds ?? null,
    modifiedAgeSeconds: endpoint.modifiedAgeSeconds ?? null,
    freshnessLabel: endpoint.freshnessLabel ?? 'freshness unknown',
    sourceSummary: endpoint.sourceSummary ?? null,
    note: endpoint.note ?? ''
  }));
  return {
    checkedAt: sourceReport.checkedAt ?? new Date().toISOString(),
    endpoints,
    local: sourceReport.local ?? {},
    critical: endpoints.filter((endpoint) => endpoint.role === 'primary_timing').map((endpoint) => endpoint.id),
    enrichment: endpoints
      .filter((endpoint) => ['driver_identity_profile', 'track_map_watch_links_config', 'schedule_broadcast_grid_context', 'session_route_results_context'].includes(endpoint.role))
      .map((endpoint) => endpoint.id),
    reference: endpoints.filter((endpoint) => endpoint.role === 'wrong_series_guard_reference').map((endpoint) => endpoint.id),
    candidate: endpoints.filter((endpoint) => String(endpoint.role ?? '').includes('candidate')).map((endpoint) => endpoint.id)
  };
};

const buildRaceWeekendState = ({ checkedAt, heartbeat, broadcastRoute, sourceState, readiness }) => ({
  checkedAt,
  eventId: heartbeat?.EventID ?? null,
  eventSessionId: heartbeat?.EventSessionID ?? null,
  eventName: heartbeat?.eventName ?? null,
  sessionName: heartbeat?.SessionName ?? null,
  sessionType: heartbeat?.SessionType ?? null,
  sessionStatus: heartbeat?.SessionStatus ?? null,
  trackName: heartbeat?.trackName ?? null,
  trackType: heartbeat?.trackType ?? null,
  trackLength: safeNumber(heartbeat?.trackLength),
  flag: heartbeat?.currentFlag ?? null,
  lap: safeNumber(heartbeat?.lapNumber),
  totalLaps: safeNumber(heartbeat?.totalLaps),
  startsAt: broadcastRoute?.startsAt ?? null,
  estimatedGreenFlag: broadcastRoute?.estimatedGreenFlag ?? null,
  endsAt: broadcastRoute?.endsAt ?? null,
  timezone: null,
  broadcastRoute: broadcastRoute ?? null,
  sourceState,
  readiness
});

const timingEndpointMatchesHeartbeat = (timingEndpoint = null, heartbeat = null) => {
  const summary = timingEndpoint?.sourceSummary;
  if (!summary || !heartbeat) return true;
  const checks = [
    [summary.eventId, heartbeat.EventID],
    [summary.eventSessionId, heartbeat.EventSessionID]
  ].filter(([left, right]) => left !== null && left !== undefined && left !== '' && right !== null && right !== undefined && right !== '');
  if (checks.length === 0) return true;
  return checks.every(([left, right]) => String(left) === String(right));
};

const buildBryceLiveState = ({ checkedAt, heartbeat, timingRows, bryce, bryceProfile, broadcastRoute, sourceState, readiness }) => {
  const seriesOk = isIndyNxtTimingHeartbeat(heartbeat);
  const carNine = asArray(timingRows).find((row) => String(row?.no ?? '').trim() === bryceCarNumber) ?? null;
  const identityRow = bryce ?? carNine;
  const driverIdMatch = String(identityRow?.DriverID ?? '') === bryceRcDriverId;
  const exactNameMatch = String(identityRow?.firstName ?? '').toLowerCase() === 'bryce' && String(identityRow?.lastName ?? '').toLowerCase() === 'aron';
  const matchedBy = seriesOk && driverIdMatch ? 'driver_id' : seriesOk && exactNameMatch ? 'exact_name' : null;
  const warnings = [];
  if (!seriesOk) warnings.push('Active timing heartbeat is not INDY NXT.');
  if (!bryce) warnings.push(carNine ? 'Car #9 exists in the active feed but failed the Bryce INDY NXT identity guard.' : 'No Bryce timing row is present.');

  return {
    checkedAt,
    sourceState,
    readiness,
    heartbeat: heartbeatSummary(heartbeat),
    bryce: bryce ? compactTimingRowForReadiness(bryce, heartbeat) : null,
    profile: bryceProfile ?? fallbackBryceProfile(bryce),
    identityGuard: {
      carNumber: bryceCarNumber,
      rcDriverId: bryceRcDriverId,
      matchedBy,
      seriesOk
    },
    broadcastRoute: broadcastRoute ?? null,
    warnings
  };
};

const buildReadinessGates = ({ timingEndpoint, sourceReport, heartbeat, timingRows, bryce, sourceState, state, weather, replay }) => {
  const endpointList = asArray(sourceReport?.endpoints);
  const enrichmentFailures = endpointList.filter(
    (endpoint) =>
      !['timing', 'drivers_top', 'schedule_top', 'trackactivity_top', 'ntt_data_polling'].includes(endpoint.id) &&
      !['available', 'reference_only'].includes(endpoint.readinessState)
  );
  const checkedAgeSeconds = timingEndpoint?.checkedAgeSeconds ?? null;
  const timingFreshnessApplies = timingEndpointMatchesHeartbeat(timingEndpoint, heartbeat);
  return [
    {
      id: 'timing_reachable',
      state: timingEndpoint?.ok ? 'pass' : 'fail',
      summary: timingEndpoint?.ok ? 'Race Control timing endpoint is reachable.' : timingEndpoint?.note ?? 'Race Control timing endpoint is unavailable.'
    },
    {
      id: 'indy_nxt_heartbeat',
      state: isIndyNxtTimingHeartbeat(heartbeat) ? 'pass' : 'fail',
      summary: isIndyNxtTimingHeartbeat(heartbeat) ? 'Timing heartbeat is INDY NXT-compatible.' : 'Timing heartbeat is not INDY NXT.'
    },
    {
      id: 'bryce_identity',
      state: bryce ? 'pass' : 'fail',
      summary: bryce ? 'Bryce car #9 passed driver-id/name guard.' : describeBryceMiss(heartbeat, asArray(timingRows))
    },
    {
      id: 'timing_freshness',
      state:
        sourceState === 'live' && (!timingFreshnessApplies || checkedAgeSeconds === null || checkedAgeSeconds <= 3)
          ? 'pass'
          : state === 'stale'
            ? 'fail'
            : 'warn',
      summary: `Timing source is ${sourceState}; ${timingEndpoint?.freshnessLabel ?? 'freshness unknown'}.`
    },
    {
      id: 'enrichment_sources',
      state: enrichmentFailures.length === 0 ? 'pass' : 'warn',
      summary:
        enrichmentFailures.length === 0
          ? 'Required enrichment sources are available or not blocking.'
          : `${enrichmentFailures.length} enrichment source(s) are partial or unavailable.`
    },
    {
      id: 'points_fields',
      state: bryce && ['race_control_live', 'partial'].includes(buildPointsProjectionState({ checkedAt: new Date().toISOString(), timingRows, bryce, readinessState: state }).mode) ? 'pass' : 'warn',
      summary: bryce ? 'Race Control points fields inspected for Bryce.' : 'Live Bryce points are unavailable without a guarded Bryce row.'
    },
    {
      id: 'weather',
      state: weather?.sourceState === 'live' ? 'pass' : weather?.sourceState === 'partial' ? 'warn' : 'fail',
      summary: `Weather source is ${weather?.sourceState ?? 'unavailable'}.`
    },
    {
      id: 'replay_archive',
      state: ['ready', 'tiny'].includes(replay?.archiveState) ? 'pass' : 'warn',
      summary: `Replay archive is ${replay?.archiveState ?? 'unavailable'}.`
    }
  ];
};

export const buildReadinessPayloadFromParts = ({
  checkedAt = new Date().toISOString(),
  heartbeat = null,
  timingRows = [],
  bryce = null,
  bryceProfile = null,
  broadcastRoute = null,
  sourceState: inputSourceState = null,
  sourceReport = {},
  history = null,
  replay = null,
  weather = null
}) => {
  const sources = compactSourceHealthState(sourceReport);
  const timingEndpoint = sources.endpoints.find((endpoint) => endpoint.id === 'timing') ?? null;
  const timingRowsArray = asArray(timingRows);
  const hasRows = timingRowsArray.length > 0;
  const seriesOk = isIndyNxtTimingHeartbeat(heartbeat);
  const activeTiming = isActiveTimingHeartbeat(heartbeat);
  const timingCheckedAgeSeconds = timingEndpoint?.checkedAgeSeconds ?? null;
  const sourceStateValue = inputSourceState ?? timingEndpoint?.sourceState ?? (heartbeat ? sourceState(heartbeat) : 'error');
  const timingFreshnessApplies = timingEndpointMatchesHeartbeat(timingEndpoint, heartbeat);
  const timingCheckedStale = timingFreshnessApplies && timingCheckedAgeSeconds !== null && timingCheckedAgeSeconds > 10;
  const timingSourceStale = timingFreshnessApplies && sourceStateValue === 'stale';
  const bryceProfilePending = Boolean(bryce) && !bryceProfile?.radiofrequency;
  const broadcastRoutePending = Boolean(heartbeat && seriesOk) && (!broadcastRoute || broadcastRoute.source === 'unavailable');
  const enrichmentDegraded =
    bryceProfilePending ||
    broadcastRoutePending ||
    sources.endpoints.some(
      (endpoint) =>
        !['timing', 'drivers_top', 'schedule_top', 'trackactivity_top', 'ntt_data_polling'].includes(endpoint.id) &&
        !['available', 'reference_only'].includes(endpoint.readinessState)
    ) ||
    weather?.sourceState === 'partial' ||
    weather?.sourceState === 'error' ||
    replay?.archiveState === 'missing' ||
    replay?.archiveState === 'empty';

  let state = 'blocked';
  let reason = 'Required live timing context is unavailable.';

  if (!heartbeat && !hasRows) {
    state = 'blocked';
    reason = 'Race Control timing payload has no heartbeat or timing rows.';
  } else if (!seriesOk && heartbeat) {
    state = 'wrong_series';
    reason = describeBryceMiss(heartbeat, timingRowsArray);
  } else if (timingSourceStale || timingCheckedStale) {
    state = 'stale';
    reason = 'Timing data is too old for live Bryce display.';
  } else if (sourceStateValue === 'cold') {
    state = 'pre_session';
    reason = 'Timing feed is cold; live Bryce race mode is not active yet.';
  } else if (!bryce && heartbeat && seriesOk && activeTiming) {
    state = 'wrong_series';
    reason = 'Fresh INDY NXT timing is active, but no guarded Bryce car #9 row is present.';
  } else if (!bryce && heartbeat) {
    state = 'pre_session';
    reason = 'INDY NXT session context exists, but Bryce is not in a fresh live timing row yet.';
  } else if (bryce && seriesOk && !activeTiming) {
    state = 'pre_session';
    reason = 'Bryce timing row is present, but Race Control is not in an active green/yellow or lap-progress state yet.';
  } else if (bryce && seriesOk && enrichmentDegraded) {
    state = 'degraded';
    reason = 'Core Bryce timing is usable, but one or more enrichment sources are partial.';
  } else if (bryce && seriesOk) {
    state = 'ready';
    reason = 'Fresh INDY NXT timing has a guarded Bryce car #9 row.';
  }

  const severity = state === 'ready' ? 'green' : ['blocked', 'wrong_series'].includes(state) ? 'red' : 'amber';
  const points = buildPointsProjectionState({ checkedAt, timingRows: timingRowsArray, bryce, readinessState: state, history });
  const productHeartbeat = seriesOk ? heartbeat : null;
  const productBroadcastRoute = seriesOk ? broadcastRoute : null;
  const gates = buildReadinessGates({
    timingEndpoint,
    sourceReport: sources,
    heartbeat,
    timingRows: timingRowsArray,
    bryce,
    sourceState: sourceStateValue,
    state,
    weather,
    replay
  });

  return {
    schemaVersion: 'live-readiness.v1',
    checkedAt,
    state,
    severity,
    reason,
    raceWeekend: buildRaceWeekendState({ checkedAt, heartbeat: productHeartbeat, broadcastRoute: productBroadcastRoute, sourceState: sourceStateValue, readiness: state }),
    liveTiming: {
      checkedAt,
      sourceState: sourceStateValue,
      rowCount: timingRowsArray.length,
      bryceNo: bryceCarNumber,
      heartbeat: heartbeatSummary(heartbeat),
      rows: timingRowsArray
        .slice()
        .sort((left, right) => Number(left?.rank ?? 999) - Number(right?.rank ?? 999))
        .map((row) => compactTimingRowForReadiness(row, heartbeat))
    },
    bryce: buildBryceLiveState({
      checkedAt,
      heartbeat,
      timingRows: timingRowsArray,
      bryce,
      bryceProfile,
      broadcastRoute,
      sourceState: sourceStateValue,
      readiness: state
    }),
    points,
    weather:
      weather ?? {
        schemaVersion: 'live-weather.v1',
        checkedAt,
        sourceState: 'error',
        track: null,
        probes: [],
        cache: null,
        warnings: ['Weather payload unavailable.']
      },
    replay:
      replay ?? {
        available: false,
        archiveState: 'missing',
        count: 0,
        returned: 0,
        selectedCount: 0,
        sessionKey: null,
        sessions: [],
        summary: buildReplaySummary([]),
        rows: [],
        warnings: ['Replay payload unavailable.']
      },
    sources,
    gates
  };
};

const pickReadinessWeatherTrack = async (heartbeat = null) => {
  const upcomingEvents = await loadUpcomingIndyNxtEvents();
  const heartbeatEventId = String(heartbeat?.EventID ?? '');
  const heartbeatEventName = String(heartbeat?.eventName ?? '').toLowerCase();
  const matchedEvent =
    upcomingEvents.find((event) => heartbeatEventId && String(event.officialEventId ?? '') === heartbeatEventId) ??
    upcomingEvents.find((event) => heartbeatEventName && String(event.name ?? '').toLowerCase() === heartbeatEventName) ??
    upcomingEvents.find((event) => heartbeatEventName && heartbeatEventName.includes(String(event.track?.name ?? '').toLowerCase()));
  return matchedEvent?.track ?? upcomingEvents[0]?.track ?? (await loadTrackMetadata('track_road_america'));
};

const fetchReadinessWeather = async (checkedAt, heartbeat = null) => {
  try {
    const track = await pickReadinessWeatherTrack(heartbeat);
    return await fetchCachedLiveWeatherForTrack(track, {});
  } catch (error) {
    return {
      schemaVersion: 'live-weather.v1',
      checkedAt,
      sourceState: 'error',
      track: { id: 'track_road_america', name: 'Road America' },
      probes: [{ ok: false, label: 'weather', error: error instanceof Error ? error.message : String(error) }],
      cache: { status: 'error' }
    };
  }
};

const buildReadinessPayloadFromRuntimeParts = async ({
  results,
  sourceReportBase,
  historyPayload,
  replay,
  checkedAt = new Date().toISOString(),
  weatherOverride
}) => {
  const sourceReport = {
    ...sourceReportBase,
    local: {
      latestSnapshot: await fileStatus(latestSnapshotPath),
      runnerStatus: await fileStatus(runnerStatusPath),
      onboardCatalog: await fileStatus(onboardCatalogPath),
      history: await fileStatus(historyPath),
      sqlite: await fileStatus(sqlitePath),
      povProof: await fileStatus(povProofPath),
      audioProof: await fileStatus(audioProofPath)
    }
  };
  const timing = results.find((result) => result.id === 'timing')?.payload?.timing_results;
  const drivers = results.find((result) => result.id === 'drivers_nxt')?.payload?.drivers?.driver ?? [];
  const config = results.find((result) => result.id === 'config')?.payload ?? {};
  const schedule = results.find((result) => result.id === 'schedule_nxt')?.payload;
  const trackActivity = results.find((result) => result.id === 'trackactivity_nxt')?.payload;
  const heartbeat = timing?.heartbeat ?? null;
  const timingRows = Array.isArray(timing?.Item) ? timing.Item : [];
  const bryce = timingRows.find((row) => isBryceTimingRow(row, heartbeat)) ?? null;
  const bryceProfile = (Array.isArray(drivers) ? drivers.find(isBryceProfile) : null) ?? fallbackBryceProfile(bryce);
  const weather = weatherOverride === undefined ? await fetchReadinessWeather(checkedAt, heartbeat) : weatherOverride;
  const broadcastRoute = heartbeat
    ? buildTrackActivityRoute(trackActivity, heartbeat) ?? buildScheduleRoute(schedule, heartbeat) ?? buildConfigRoute(config, heartbeat) ?? buildUnavailableRoute(heartbeat)
    : null;

  return buildReadinessPayloadFromParts({
    checkedAt,
    heartbeat,
    timingRows,
    bryce,
    bryceProfile,
    broadcastRoute,
    sourceState: heartbeat ? sourceState(heartbeat) : null,
    sourceReport,
    history: historyPayload ? compactHistory(historyPayload) : null,
    replay,
    weather
  });
};

const buildReadinessPayloadFromUpstream = async () => {
  const checkedAt = new Date().toISOString();
  const [results, sourceReportBase, historyPayload, replay] = await Promise.all([
    fetchRaceControl(),
    buildSourceReportFromUpstream(),
    readJsonFile(historyPath),
    Promise.resolve(readinessReplaySummary())
  ]);
  return buildReadinessPayloadFromRuntimeParts({
    checkedAt,
    results,
    sourceReportBase,
    historyPayload,
    replay
  });
};

const apiRuntimeCache = {
  snapshot: null,
  sources: null,
  readiness: null,
  refreshedAt: null,
  refreshPromise: null,
  lastError: null,
  timer: null,
  started: false
};

const resultFromRawPayload = (endpoint, payload, checkedAt) => ({
  ...endpoint,
  ok: payload !== undefined && payload !== null,
  status: payload !== undefined && payload !== null ? 200 : 0,
  contentType: payload !== undefined && payload !== null ? 'application/json' : null,
  lastModified: null,
  etag: null,
  bytes: payload !== undefined && payload !== null ? Buffer.byteLength(JSON.stringify(payload)) : 0,
  fetchedAt: checkedAt,
  payload: payload ?? null,
  error: payload !== undefined && payload !== null ? null : 'No cached runner payload for endpoint.'
});

const rawResultsFromSnapshotRecord = (record) => {
  const raw = record?.raw ?? {};
  return raceControlEndpoints.map((endpoint) => resultFromRawPayload(endpoint, raw[endpoint.id], record.checkedAt));
};

const sourceResultsFromSnapshotRecord = (record) => {
  const raw = record?.raw ?? {};
  return sourceProbeEndpoints.map((endpoint) => resultFromRawPayload(endpoint, raw[endpoint.id], record.checkedAt));
};

const readLatestRawSnapshotRecord = () => {
  try {
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      // race_snapshots is append-only. Reading by primary-key insertion order avoids
      // sorting every stored JSON payload on each one-second readiness request.
      const row = db.prepare('SELECT checked_at, payload_json FROM race_snapshots ORDER BY id DESC LIMIT 1').get();
      if (!row?.payload_json) return null;
      const payload = JSON.parse(row.payload_json);
      return {
        checkedAt: row.checked_at ?? payload.summary?.checkedAt ?? null,
        summary: payload.summary ?? null,
        raw: payload.raw ?? null
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

const readFreshRunnerRawRecord = async () => {
  const status = await readJsonFile(runnerStatusPath);
  const statusAgeSeconds = ageSeconds(status?.updatedAt);
  if (!status || statusAgeSeconds === null || statusAgeSeconds * 1000 > apiRunnerFreshMs) return null;
  if (!status.lastSuccessfulWriteAt) return null;
  const writeAgeSeconds = ageSeconds(status.lastSuccessfulWriteAt);
  if (writeAgeSeconds === null || writeAgeSeconds * 1000 > apiRunnerFreshMs) return null;
  const record = readLatestRawSnapshotRecord();
  if (!record?.raw) return null;
  const recordAgeSeconds = ageSeconds(record.checkedAt);
  if (recordAgeSeconds === null || recordAgeSeconds * 1000 > apiRunnerFreshMs) return null;
  return { ...record, runnerStatus: status };
};

const buildReadinessPayloadFromRunnerRecord = async (record) => {
  const results = rawResultsFromSnapshotRecord(record);
  const sourceReportBase = buildSourceReportFromResults(sourceResultsFromSnapshotRecord(record), record.checkedAt ?? new Date().toISOString());
  return buildReadinessPayloadFromRuntimeParts({
    checkedAt: record.checkedAt ?? new Date().toISOString(),
    results,
    sourceReportBase,
    historyPayload: await readJsonFile(historyPath),
    replay: readinessReplaySummary()
  });
};

const replayWeatherUnavailable = (checkedAt, record) => ({
  schemaVersion: 'live-weather.v1',
  checkedAt,
  sourceState: 'unavailable',
  track: {
    id: 'track_road_america',
    name: record?.summary?.trackName ?? 'Road America'
  },
  probes: [],
  cache: { status: 'replay_not_captured' },
  warnings: ['Weather was not part of this archived Race Control replay and is not inferred.']
});

const buildReplaySnapshot = (record) => {
  try {
    return buildRaceSnapshotFromResults(rawResultsFromSnapshotRecord(record), { archivedFallback: false });
  } catch (cause) {
    if (cause?.statusCode !== 502) throw cause;
    throw Object.assign(
      new Error(`Replay frame ${record.archiveCheckedAt ?? '(unknown)'} of ${record.sessionKey ?? 'this session'} has no Bryce timing row. ${cause.message}`),
      { statusCode: 502 }
    );
  }
};

const buildReplaySourceReport = (record) =>
  buildSourceReportFromResults(sourceResultsFromSnapshotRecord(record), record.checkedAt ?? new Date().toISOString());

const buildReadinessPayloadFromReplayRecord = async (record) => {
  const replay = {
    // The SAME bound the live path uses (`queryReplay({ limit: 5 })`, twice
    // above). A replay poll runs at up to 1 Hz for the whole race, and the 500
    // archived rows this used to carry were 411 KB of a 447 KB payload that no
    // client reads — the Live page consumes `replay.simulation` only, and the
    // Data page fetches `/api/replay/bryce` for itself. Nothing downstream can
    // tell a replay poll from a live one by this field any more, which is the
    // point: one shape, one budget.
    // Answered by replayFrameSummary, which returns what this call used to
    // (queryReplay with the same three arguments) without rescanning the
    // archive for every frame.
    ...replayFrameSummary({
      limit: 5,
      sessionKey: record.sessionKey,
      beforeCheckedAt: record.archiveCheckedAt
    }),
    simulation: {
      active: true,
      mode: 'archived_replay',
      label: 'Simulated replay',
      source: 'Archived Race Control capture',
      sessionKey: record.sessionKey,
      archiveCheckedAt: record.archiveCheckedAt,
      // The playback rate this frame was resolved at, and the virtual instant it
      // represents. The client owns the clock, but the history models need the
      // rate to know how much VIRTUAL time one poll covers: at 16× a 1 s poll
      // advances 16 s of archive, which is sparse sampling of a continuous
      // record, not a feed outage. Without this the running-order chart reads
      // every high-speed sample as a break (see liveRunningOrderModel).
      speed: record.replay?.speed ?? 1,
      virtualNow: record.replay?.virtualNow ?? null
    }
  };
  return buildReadinessPayloadFromRuntimeParts({
    checkedAt: record.checkedAt,
    results: rawResultsFromSnapshotRecord(record),
    sourceReportBase: buildReplaySourceReport(record),
    historyPayload: await readJsonFile(historyPath),
    replay,
    weatherOverride: replayWeatherUnavailable(record.checkedAt, record)
  });
};

const refreshApiRuntimeCache = async ({ reason = 'loop', force = false } = {}) => {
  if (apiRuntimeCache.refreshPromise && !force) return apiRuntimeCache.refreshPromise;
  apiRuntimeCache.refreshPromise = (async () => {
    const refreshedAt = new Date().toISOString();
    const [snapshotResult, sourcesResult, readinessResult] = await Promise.allSettled([
      buildRaceSnapshotFromUpstream(),
      buildSourceReportFromUpstream(),
      buildReadinessPayloadFromUpstream()
    ]);
    if (snapshotResult.status === 'fulfilled') apiRuntimeCache.snapshot = snapshotResult.value;
    if (sourcesResult.status === 'fulfilled') apiRuntimeCache.sources = sourcesResult.value;
    if (readinessResult.status === 'fulfilled') apiRuntimeCache.readiness = readinessResult.value;
    apiRuntimeCache.refreshedAt = refreshedAt;
    apiRuntimeCache.lastError = [snapshotResult, sourcesResult, readinessResult]
      .filter((result) => result.status === 'rejected')
      .map((result) => (result.reason instanceof Error ? result.reason.message : String(result.reason)));
    if (apiRuntimeCache.lastError.length === 0) apiRuntimeCache.lastError = null;
    return {
      checkedAt: refreshedAt,
      reason,
      snapshot: snapshotResult.status,
      sources: sourcesResult.status,
      readiness: readinessResult.status,
      errors: apiRuntimeCache.lastError
    };
  })().finally(() => {
    apiRuntimeCache.refreshPromise = null;
  });
  return apiRuntimeCache.refreshPromise;
};

const startApiRuntimeCacheLoop = () => {
  if (apiRuntimeCache.started) return;
  apiRuntimeCache.started = true;
  refreshApiRuntimeCache({ reason: 'startup' }).catch(() => {});
  apiRuntimeCache.timer = setInterval(() => {
    refreshApiRuntimeCache({ reason: 'interval' }).catch(() => {});
  }, apiCacheRefreshMs);
  apiRuntimeCache.timer.unref?.();
};

const requireCached = async (key, label) => {
  if (apiRuntimeCache[key]) return apiRuntimeCache[key];
  if (apiRuntimeCache.refreshPromise) {
    await apiRuntimeCache.refreshPromise.catch(() => {});
    if (apiRuntimeCache[key]) return apiRuntimeCache[key];
  }
  // In runner-only mode this cache is never filled (the API does not poll
  // upstream), so "has not warmed yet" would be untrue: the runner is the only
  // source and it is not reporting.
  const detail = runnerOnlyApi
    ? 'The capture runner is not reporting; it is the only live source on this host.'
    : apiRuntimeCache.lastError?.join('; ') ?? 'Cache has not warmed yet.';
  throw Object.assign(new Error(`${label} cache unavailable. ${detail}`), { statusCode: 503 });
};

const IDLE_RUNNER_REASON = 'No INDY NXT session is active. The capture runner is waiting for the next session.';
const ARMED_RUNNER_REASON =
  'No INDY NXT session is live yet. The capture runner is armed for the next one and starts recording when timing goes live.';
const waitingRunnerReason = (status) => (status?.phase === 'ARMED' ? ARMED_RUNNER_REASON : IDLE_RUNNER_REASON);

// In runner-only mode the runner is the only live source, and it writes timing
// only while a session runs. Between sessions a healthy runner (IDLE, or ARMED
// and waiting for a session) means "no INDY NXT session is active", which is an
// answer, not an outage. These routes used to answer 503 for the whole off-season.
// A missing, stale or LIVE-but-silent runner still falls through to the 503.
const noSessionState = async () => {
  if (!runnerOnlyApi) return null;
  const status = await readJsonFile(runnerStatusPath);
  if (!isHealthyWaitingRunner(status)) return null;
  return {
    noSession: true,
    checkedAt: new Date().toISOString(),
    sourceState: 'cold',
    reason: waitingRunnerReason(status),
    runner: { phase: status.phase, updatedAt: status.updatedAt, nextSession: status.nextSession ?? null }
  };
};

export const noSessionPayloads = {
  snapshot: ({ checkedAt, sourceState, reason, runner }) => ({
    heartbeat: null,
    timingRows: [],
    bryce: null,
    bryceProfile: null,
    trackMapUrl: '',
    broadcastRoute: null,
    updatedAt: checkedAt,
    sourceState,
    sourceProbes: [],
    reason,
    runner
  }),
  session: ({ checkedAt, sourceState, reason, runner }) => ({
    checkedAt,
    eventName: null,
    eventId: null,
    eventSessionId: null,
    sessionName: null,
    sessionType: null,
    sessionStatus: null,
    flag: null,
    lap: null,
    totalLaps: null,
    trackName: null,
    trackType: null,
    sourceState,
    broadcastRoute: null,
    reason,
    runner
  }),
  bryce: ({ checkedAt, sourceState, reason, runner }) => ({
    checkedAt,
    sourceState,
    heartbeat: null,
    bryce: null,
    profile: null,
    broadcastRoute: null,
    reason,
    runner
  }),
  timing: ({ checkedAt, sourceState, reason, runner }) => ({
    checkedAt,
    sourceState,
    rowCount: 0,
    bryceNo: bryceCarNumber,
    heartbeat: null,
    rows: [],
    reason,
    runner
  }),
  sources: ({ checkedAt, sourceState, reason, runner }) => ({ checkedAt, sourceState, endpoints: [], reason, runner })
};

// Per-client replay is stateless: the caller resolves an optional `replayRecord`
// from THIS request's replay params and passes it in. When it is null — always,
// for a request with no replay params — these functions run the exact live path
// they ran before per-client replay existed. No global replay state is consulted
// here, so a plain client's payload can never be flipped by another viewer.
const cachedRaceSnapshot = async (replayRecord = null) => {
  if (replayRecord) return buildReplaySnapshot(replayRecord);
  const runnerRecord = await readFreshRunnerRawRecord();
  if (runnerRecord) {
    try {
      return buildRaceSnapshotFromResults(rawResultsFromSnapshotRecord(runnerRecord));
    } catch {}
  }
  // Returns a `noSession` state, not a RaceSnapshot; each route shapes its own reply.
  const noSession = await noSessionState();
  if (noSession) return noSession;
  return requireCached('snapshot', 'Race snapshot');
};

const cachedReadinessPayload = async (replayRecord = null) => {
  if (replayRecord) return buildReadinessPayloadFromReplayRecord(replayRecord);
  const runnerRecord = await readFreshRunnerRawRecord();
  if (runnerRecord) return buildReadinessPayloadFromRunnerRecord(runnerRecord);
  if (runnerOnlyApi) {
    const status = await readJsonFile(runnerStatusPath);
    if (isHealthyWaitingRunner(status)) {
      const history = await readJsonFile(historyPath);
      return buildIdleReadinessPayload({ status, history: history ? compactHistory(history) : null, replay: readinessReplaySummary() });
    }
  }
  return requireCached('readiness', 'Readiness');
};

// The idle runner polls every five minutes; live-sample freshness (60s) is not
// the health deadline for that phase. Two missed idle polls remain a failure.
export const isHealthyIdleRunner = (status, now = Date.now()) => {
  const elapsed = now - Date.parse(status?.updatedAt ?? '');
  return status?.phase === 'IDLE' && Number.isFinite(elapsed) && elapsed >= -30000 && elapsed <= 11 * 60000;
};

// A runner waiting between sessions. IDLE polls every five minutes; ARMED polls
// timing every fifteen seconds before a session, so its deadline is two minutes.
// An armed runner that has written no live timing is a normal pre-session state:
// readiness used to trust IDLE only and answer 503 for every armed wait.
export const isHealthyWaitingRunner = (status, now = Date.now()) => {
  if (isHealthyIdleRunner(status, now)) return true;
  const elapsed = now - Date.parse(status?.updatedAt ?? '');
  return status?.phase === 'ARMED' && Number.isFinite(elapsed) && elapsed >= -30000 && elapsed <= 2 * 60000;
};

// Pre-session readiness for a waiting runner, IDLE or ARMED.
export const buildIdleReadinessPayload = ({ status, history = null, replay = null }) => {
  const checkedAt = new Date().toISOString();
  const payload = buildReadinessPayloadFromParts({ checkedAt, sourceState: 'cold', history, replay });
  const armed = status?.phase === 'ARMED';
  const reason = waitingRunnerReason(status);
  return { ...payload, state: 'pre_session', severity: 'amber', reason,
    raceWeekend: { ...payload.raceWeekend, readiness: 'pre_session' },
    bryce: { ...payload.bryce, readiness: 'pre_session' },
    liveTiming: { ...payload.liveTiming, rows: [], rowCount: 0 },
    runner: { phase: armed ? 'ARMED' : 'IDLE', updatedAt: status.updatedAt, nextSession: status.nextSession ?? null },
    gates: [{ id: armed ? 'capture_runner_armed' : 'capture_runner_idle', label: 'Capture runner', state: 'pass', detail: reason }]
  };
};

const cachedSourceReport = async (replayRecord = null) => {
  if (replayRecord) return buildReplaySourceReport(replayRecord);
  const runnerRecord = await readFreshRunnerRawRecord();
  if (runnerRecord) return buildSourceReportFromResults(sourceResultsFromSnapshotRecord(runnerRecord), runnerRecord.checkedAt ?? new Date().toISOString());
  const noSession = await noSessionState();
  if (noSession) return noSessionPayloads.sources(noSession);
  return requireCached('sources', 'Source report');
};

const cachedEndpointResult = async (endpoint) => {
  const cacheEntry = endpointResultCache.get(endpoint.id);
  if (cacheEntry?.result) return cacheEntry.result;
  const runnerRecord = await readFreshRunnerRawRecord();
  if (runnerRecord?.raw && Object.prototype.hasOwnProperty.call(runnerRecord.raw, endpoint.id)) {
    return resultFromRawPayload(endpoint, runnerRecord.raw[endpoint.id], runnerRecord.checkedAt);
  }
  if (apiRuntimeCache.refreshPromise) await apiRuntimeCache.refreshPromise.catch(() => {});
  return endpointResultCache.get(endpoint.id)?.result ?? null;
};

// ---------------------------------------------------------------------------
// Running-order rank-series history (Brief O — "the server remembers the race")
//
// A mid-race joiner's rank chart is blank until their own client accumulates a
// window of polls. This endpoint hands every joiner the session-so-far: a
// per-car running-order series read from the capture archive, DOWNSAMPLED to
// running-order breakpoints (a frame only when the field's order or the flag
// changes — never a raw 1s sample). The client seeds its chart from one fetch,
// then appends its own polls.
//
// The cache-backed law: N viewers must cost CONSTANT archive reads. The
// expensive parse (JSON payloads → compact rows → breakpoints) is memoized per
// session and only ever reads the snapshots it has not seen yet (append-only
// `id`), refreshed at most once per RANK_SERIES_REFRESH_MS bucket. Every request
// then WINDOWS the already-cached breakpoint list to its own (virtual) now in
// memory — so a hundred replay clients at a hundred different virtual clocks
// share one archive computation. This is a derived-data cache (like
// endpointResultCache), NOT playback state: nothing here is per-client mutable,
// so one viewer's window can never change another's.
const RANK_SERIES_SCHEMA_VERSION = 'live-rank-series.v1';
const RANK_SERIES_REFRESH_MS = Number(process.env.BRYCECAST_RANK_SERIES_REFRESH_MS ?? 5000);
const RANK_SERIES_MAX_SESSIONS = 4;
// The running-order chart windows to five minutes and the client caps at 300
// samples; a few hundred breakpoints covers a full race with headroom.
const RANK_SERIES_MAX_FRAMES = 400;
// Continuity vs. outage. A downsampled series emits a frame only when the order
// or flag changes, so the spans BETWEEN breakpoints are continuous position
// holds, not feed gaps — the client must be told so, or it reads every long
// hold as an outage and paints the line as isolated fragments. A "verified
// archive gap" is instead a stretch where consecutive archived snapshots are
// missing: the ingest cadence is ~1s (own-capture and lake replays alike), so
// a gap threshold of max(FLOOR, median cadence × MULT) clears normal jitter and
// only a real outage carries `gapBefore` (and thus a visual break) downstream.
const RANK_SERIES_GAP_FLOOR_MS = Number(process.env.BRYCECAST_RANK_SERIES_GAP_FLOOR_MS ?? 5000);
const RANK_SERIES_GAP_CADENCE_MULT = 4;
const RANK_SERIES_CADENCE_WINDOW = 60;

const medianOf = (values) => {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// The gap threshold for THIS session's observed cadence: a floor that clears
// sub-second jitter, or a healthy multiple of the running median cadence for a
// slower-polling archive — whichever is larger.
const rankSeriesGapThresholdMs = (cadenceDeltas) =>
  Math.max(RANK_SERIES_GAP_FLOOR_MS, (medianOf(cadenceDeltas) ?? 1_000) * RANK_SERIES_GAP_CADENCE_MULT);

const rankSeriesCache = new Map();

// Read-only archive access with the immutable-URI fallback used across the
// project (build-ui-data-package.mjs): some hosts refuse `-readonly` on an
// actively-written archive (SQLITE_CANTOPEN 14). Both modes guarantee no writes.
const openArchiveReadOnly = () => {
  try {
    return new DatabaseSync(sqlitePath, { readOnly: true });
  } catch {
    const uri = `file:${sqlitePath.split(sep).map(encodeURIComponent).join('/')}?immutable=1`;
    return new DatabaseSync(uri, { readOnly: true });
  }
};

const latestArchivedSessionKey = () => {
  try {
    const db = openArchiveReadOnly();
    try {
      return db.prepare('SELECT session_key FROM race_snapshots ORDER BY id DESC LIMIT 1').get()?.session_key ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

// One raw Race Control payload's timing_results → a compact running-order frame.
// The rows are compacted through the SAME reducer the live/readiness routes use,
// so a seeded sample is byte-shape-identical to an appended live one. Both the
// sqlite-snapshot path and the lake-feed path funnel through this one core.
const rankSeriesFrameFromRaw = (checkedAt, raw) => {
  const timing = raw?.timing?.timing_results;
  const heartbeat = timing?.heartbeat ?? null;
  const items = Array.isArray(timing?.Item) ? timing.Item : [];
  if (!heartbeat || items.length === 0) return null;
  const rows = items
    .slice()
    .sort((left, right) => Number(left?.rank ?? 999) - Number(right?.rank ?? 999))
    .map((row) => compactTimingRowForReadiness(row, heartbeat));
  const bryce = rows.find((row) => row.bryce === true) ?? null;
  const flag = String(heartbeat.currentFlag ?? heartbeat.flag ?? '');
  // The breakpoint signature is the running ORDER plus the flag — nothing else.
  // Lap ticks and gaps ride along on each emitted frame but never trigger one,
  // so the series stays a rank-change series (not a raw 1s stream). Ids fall back
  // to car number when empty/whitespace (the '' RaceTools lesson) so a lake feed
  // whose rival DriverIDs are '' never collapses two cars onto one rank line.
  const order = rows
    .map((row) => `${(row.driverId || row.no || '').toString().trim()}:${row.liveRank ?? row.rank ?? ''}`)
    .join(',');
  return {
    checkedAt,
    lap: safeNumber(heartbeat.lapNumber ?? heartbeat.lap),
    flag,
    eventId: String(heartbeat.EventID ?? '').trim(),
    eventSessionId: String(heartbeat.EventSessionID ?? '').trim(),
    rows,
    bryceId: bryce ? String(bryce.driverId || bryce.no || '').trim() : '',
    signature: `${order}|${flag}`
  };
};

// One archived sqlite snapshot (payload_json string) → a compact frame. A deduped
// poll stores a `snapshot-dedup.v1` marker instead of the duplicate raw payload
// (the runner's LIVE-phase dedup); it resolves to a `{ dedup: true }` sentinel the
// fold expands into a carry-forward of the last observed order, so a deduped
// archive folds to the exact same breakpoints/cadence as a full one.
const rankSeriesFrameFromSnapshot = (checkedAt, payloadJson) => {
  let payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (payload?.dedup && !payload.raw) return { dedup: true, checkedAt };
  return rankSeriesFrameFromRaw(checkedAt, payload?.raw);
};

// Fold one built frame into a session entry: track the newest frame and the
// resolved identities, and append a breakpoint when the running order or the
// flag changes (never a raw 1s sample). Continuity metadata rides along so the
// client can tell a long position HOLD (continuous coverage, draw straight
// through) from a verified archive GAP (missing snapshots, break the line):
//   - every emitted breakpoint carries `gapBefore` (default false → continuous),
//   - when consecutive VALID snapshots fall more than the cadence-derived gap
//     threshold apart, the last observed state is sealed (so its hold is drawn
//     up to the moment coverage stopped) and the resuming frame is emitted with
//     `gapBefore = true`, even if the order never changed across the outage.
// Shared by both ingest paths.
const foldRankSeriesFrame = (entry, frame, checkedAt) => {
  if (frame && frame.dedup === true) {
    // A deduped poll: the upstream timing payload was byte-identical to the last
    // stored snapshot, so no full payload was re-stored. Carry the last observed
    // running order forward at THIS poll's clock. That advances the cadence exactly
    // as a stored duplicate would (a long held position never registers as a false
    // archive gap) while keeping the signature unchanged (no spurious breakpoint),
    // so the fold state is identical to the full archive. A marker before any full
    // frame (no prior state to carry) is simply skipped.
    if (!entry.lastRawEnriched) return;
    const carried = entry.lastRawEnriched;
    frame = {
      checkedAt: checkedAt ?? carried.checkedAt,
      lap: carried.lap,
      flag: carried.flag,
      eventId: '',
      eventSessionId: '',
      rows: carried.rows,
      bryceId: entry.bryceId ?? '',
      signature: carried.signature
    };
  }
  if (!frame) return;
  const enriched = {
    checkedAt: checkedAt ?? frame.checkedAt,
    checkedAtMs: Date.parse(checkedAt ?? frame.checkedAt),
    lap: frame.lap,
    flag: frame.flag,
    rows: frame.rows,
    signature: frame.signature,
    gapBefore: false
  };
  entry.currentFrame = enriched;
  if (frame.bryceId && !entry.bryceId) entry.bryceId = frame.bryceId;
  if (!entry.clientSessionKey && (frame.eventId || frame.eventSessionId)) {
    entry.clientSessionKey = frame.eventId ? `${frame.eventId}-${frame.eventSessionId}` : frame.eventSessionId;
  }
  // Is this frame separated from the last observed one by a verified archive
  // gap? Measure against the running cadence, and keep the cadence estimate
  // clean by folding only normal-interval deltas back into it.
  const delta = Number.isFinite(entry.lastRawCheckedAtMs) ? enriched.checkedAtMs - entry.lastRawCheckedAtMs : null;
  const gapBefore = delta !== null && delta > rankSeriesGapThresholdMs(entry.cadenceDeltas);
  if (delta !== null && !gapBefore) {
    entry.cadenceDeltas.push(delta);
    if (entry.cadenceDeltas.length > RANK_SERIES_CADENCE_WINDOW) entry.cadenceDeltas.shift();
  }
  // On a gap, seal the pre-gap hold at the last observed sample so its position
  // line reaches the moment coverage stopped, then break before resuming.
  if (gapBefore && entry.lastRawEnriched && entry.breakpoints.at(-1) !== entry.lastRawEnriched) {
    entry.breakpoints.push(entry.lastRawEnriched);
  }
  if (entry.lastSignature === null || enriched.signature !== entry.lastSignature || gapBefore) {
    enriched.gapBefore = gapBefore;
    entry.breakpoints.push(enriched);
    entry.lastSignature = enriched.signature;
  }
  entry.lastRawCheckedAtMs = enriched.checkedAtMs;
  entry.lastRawEnriched = enriched;
};

// Incremental, session-keyed cache. Reads only rows past the last one folded in
// (`lastId` = the sqlite max id, or the lake row count), so a live session grows
// cheaply and a completed (replay) session is parsed exactly once for its whole
// lifetime on the server. Own-capture + live sessions live in the sqlite archive;
// the 40 RaceTools/Timing71 replays live as gzipped NDJSON lake feeds — the same
// per-request resolver reaches both, so `?replay=` windows either identically.
const computeRankSeriesEntry = (sessionKey) => {
  const nowMs = Date.now();
  let entry = rankSeriesCache.get(sessionKey);
  if (entry && nowMs - entry.refreshedAt < RANK_SERIES_REFRESH_MS) return entry;
  if (!entry) {
    entry = {
      sessionKey,
      lastId: 0,
      breakpoints: [],
      lastSignature: null,
      currentFrame: null,
      clientSessionKey: null,
      bryceId: null,
      lastRawCheckedAtMs: null,
      lastRawEnriched: null,
      cadenceDeltas: [],
      refreshedAt: 0,
      error: null
    };
  }
  try {
    if (lakeReplayFeeds.has(sessionKey)) {
      // Lake-fed replay: a completed, immutable feed. The lake module caches the
      // gunzipped rows; we fold only rows past the index already processed, so a
      // re-read after the refresh bucket expires is O(1).
      const rows = lakeReplayFeeds.seriesRowsFor(sessionKey);
      for (let index = entry.lastId; index < rows.length; index += 1) {
        foldRankSeriesFrame(entry, rankSeriesFrameFromRaw(rows[index].checkedAt, rows[index].raw), rows[index].checkedAt);
      }
      entry.lastId = rows.length;
    } else {
      const db = openArchiveReadOnly();
      try {
        const rows = db
          .prepare(
            `SELECT id, checked_at, payload_json
               FROM race_snapshots
              WHERE session_key = ? AND id > ?
              ORDER BY id ASC`
          )
          .all(sessionKey, entry.lastId);
        for (const row of rows) {
          entry.lastId = Number(row.id);
          foldRankSeriesFrame(entry, rankSeriesFrameFromSnapshot(row.checked_at, row.payload_json), row.checked_at);
        }
      } finally {
        db.close();
      }
    }
    entry.error = null;
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
  }
  entry.refreshedAt = nowMs;
  rankSeriesCache.set(sessionKey, entry);
  if (rankSeriesCache.size > RANK_SERIES_MAX_SESSIONS) {
    const stale = [...rankSeriesCache.entries()]
      .filter(([key]) => key !== sessionKey)
      .sort((left, right) => left[1].refreshedAt - right[1].refreshedAt)[0];
    if (stale) rankSeriesCache.delete(stale[0]);
  }
  return entry;
};

// --- bounded windows over the same archive -------------------------------
//
// Two shapes of request share the breakpoint cache above:
//
//   `window=<seconds>`  the SEED a joiner takes once. The chart shows five
//     minutes; shipping the whole race (up to 400 frames / 2.4 MB mid-race) to
//     draw five of them is waste, so the seed asks for the trailing span it will
//     actually paint. The breakpoint covering the window's left edge rides along
//     (a real archived frame, never a re-stamped one) so the line reaches the
//     edge instead of starting wherever the first change happened to fall.
//
//   `since=<iso>&dense=1`  the CATCH-UP a replaying client takes each poll. At
//     4×/16× one 1 s poll advances 4–16 s of archive, so the readiness frame
//     alone skips 3–15 archived samples: every rank change inside them lands
//     late (up to 16 s) and the battle gaps arrive as a coarse polyline. This
//     returns the archived frames in that narrow span at full cadence. It reads
//     the archive directly rather than the downsampled breakpoint cache — a
//     bounded, indexed range read (≤ DENSE_MAX_SECONDS of archive, ≤
//     DENSE_MAX_FRAMES rows), which is why it is NOT memoized: it is already
//     O(window), and memoizing per (session, since) would be an unbounded key
//     space. Live clients never send it (they see every sample already).
const RANK_SERIES_MAX_WINDOW_SECONDS = 3600;
const RANK_SERIES_DENSE_MAX_SECONDS = Number(process.env.BRYCECAST_RANK_SERIES_DENSE_MAX_SECONDS ?? 120);
// Rows READ from the archive for one catch-up (the bound on the range query)…
const RANK_SERIES_DENSE_READ_LIMIT = Number(process.env.BRYCECAST_RANK_SERIES_DENSE_READ_LIMIT ?? 240);
// …and frames RETURNED from it, after subsampling (the bound on the response).
const RANK_SERIES_DENSE_MAX_FRAMES = Number(process.env.BRYCECAST_RANK_SERIES_DENSE_MAX_FRAMES ?? 4);

const clampSeconds = (raw, maximum) => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(Math.round(value), maximum);
};

// One bounded, chronological archive read. Returns compact frames in
// (fromMs, toMs], newest-truncated to `maxFrames`. Both sources are already
// bounded: the lake rows are an in-memory array (slice), and the sqlite read is
// an indexed range with a LIMIT — no scan of the 8 GB archive either way.
const readDenseArchiveFrames = (sessionKey, fromMs, toMs, maxFrames) => {
  const frames = [];
  const push = (checkedAt, built) => {
    if (!built || built.dedup === true) return;
    frames.push(built);
  };
  if (lakeReplayFeeds.has(sessionKey)) {
    const rows = lakeReplayFeeds.seriesRowsFor(sessionKey);
    for (const row of rows) {
      const ms = Date.parse(row.checkedAt);
      if (!Number.isFinite(ms) || ms <= fromMs) continue;
      if (ms > toMs) break;
      push(row.checkedAt, rankSeriesFrameFromRaw(row.checkedAt, row.raw));
    }
  } else {
    const db = openArchiveReadOnly();
    try {
      const rows = db
        .prepare(
          `SELECT checked_at, payload_json
             FROM race_snapshots
            WHERE session_key = ? AND checked_at > ? AND checked_at <= ?
            ORDER BY id ASC
            LIMIT ?`
        )
        .all(sessionKey, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), maxFrames + 1);
      for (const row of rows) push(row.checked_at, rankSeriesFrameFromSnapshot(row.checked_at, row.payload_json));
    } finally {
      db.close();
    }
  }
  // Keep the NEWEST frames when the span overflows: the client is catching up to
  // the current virtual instant, and the frames nearest it are the ones its
  // chart is about to paint at the right edge.
  return frames.length > maxFrames ? frames.slice(frames.length - maxFrames) : frames;
};

// Thin a dense window down to a frame budget WITHOUT losing information. Every
// frame that changes the running order or the flag survives — those are the
// events the chart exists to show — and the remaining budget is spent on an even
// stride through the holds, which carry the gap curve. The newest frame always
// survives so the line reaches the current virtual instant.
//
// Why a budget at all: one 1 s poll at 16× spans 16 archived samples, and a full
// field frame is ~15 KB. Shipping all of them would cost more per viewer-second
// than the readiness payload itself, to draw points a few pixels apart. Six
// frames give the five-minute window ~75 points at 16× (vs ~19 with no catch-up
// at all), which reads as a smooth line at any width we render.
const subsampleDenseFrames = (frames, maxFrames) => {
  if (frames.length <= maxFrames) return frames;
  const changed = [];
  let previousSignature = null;
  frames.forEach((frame, index) => {
    if (previousSignature !== null && frame.signature !== previousSignature) changed.push(index);
    previousSignature = frame.signature;
  });
  const keep = new Set(changed.slice(-maxFrames));
  keep.add(frames.length - 1);
  if (keep.size < maxFrames) {
    const budget = maxFrames - keep.size;
    const stride = frames.length / (budget + 1);
    for (let step = 1; step <= budget; step += 1) {
      const index = Math.min(frames.length - 1, Math.round(step * stride));
      keep.add(index);
      if (keep.size >= maxFrames) break;
    }
  }
  return [...keep].sort((left, right) => left - right).map((index) => frames[index]);
};

const buildRankSeriesResponse = ({
  sessionKey,
  clientSessionKeyHint = null,
  upperBoundCheckedAt = null,
  virtualNow = null,
  mode,
  windowSeconds = null,
  sinceCheckedAt = null,
  dense = false,
  denseFrameBudget = null
}) => {
  const base = {
    schemaVersion: RANK_SERIES_SCHEMA_VERSION,
    available: false,
    mode,
    sessionKey: sessionKey ?? null,
    clientSessionKey: clientSessionKeyHint,
    checkedAt: new Date().toISOString(),
    bryceId: null,
    breakpointCount: 0,
    frameCount: 0,
    window: null,
    frames: [],
    warnings: []
  };
  if (!sessionKey) {
    return { ...base, warnings: ['No session resolved for the rank-series history.'] };
  }
  const entry = computeRankSeriesEntry(sessionKey);
  const upperMs = upperBoundCheckedAt ? Date.parse(upperBoundCheckedAt) : entry.currentFrame ? entry.currentFrame.checkedAtMs : null;
  const withinUpper = upperMs === null ? entry.breakpoints : entry.breakpoints.filter((point) => point.checkedAtMs <= upperMs);
  const stateAtUpper = withinUpper.at(-1) ?? null;
  const lastCheckedAt = upperBoundCheckedAt ?? entry.currentFrame?.checkedAt ?? stateAtUpper?.checkedAt ?? null;
  // The requested lower bound, clamped. `since` is exclusive (the client already
  // holds that frame); `window` is inclusive of the breakpoint covering its left
  // edge. Both are clamped against the resolved upper bound, so a stale or
  // hostile value can never widen the read beyond one hour of archive.
  const boundedWindow = clampSeconds(windowSeconds, RANK_SERIES_MAX_WINDOW_SECONDS);
  const sinceMs = sinceCheckedAt ? Date.parse(sinceCheckedAt) : NaN;
  const requestedLowerMs = Number.isFinite(sinceMs)
    ? sinceMs
    : boundedWindow !== null && upperMs !== null
      ? upperMs - boundedWindow * 1000
      : null;
  const lowerMs =
    requestedLowerMs !== null && upperMs !== null
      ? Math.max(requestedLowerMs, upperMs - RANK_SERIES_MAX_WINDOW_SECONDS * 1000)
      : requestedLowerMs;
  // `gapBefore` distinguishes a continuous position hold since the previous
  // frame (false → the client draws straight through) from a verified archive
  // gap (true → the client breaks the line). Without it a downsampled seed's
  // long holds photograph as isolated fragments.
  const breakpointFrames = withinUpper.map((point) => ({ checkedAt: point.checkedAt, lap: point.lap, flag: point.flag, rows: point.rows, gapBefore: point.gapBefore === true }));
  let frames = breakpointFrames;
  let denseFrames = 0;
  if (lowerMs !== null) {
    const inWindow = breakpointFrames.filter((frame) => Date.parse(frame.checkedAt) > lowerMs);
    if (Number.isFinite(sinceMs)) {
      // Incremental catch-up: only what happened after the client's last frame.
      // `dense` swaps the downsampled breakpoints for every archived sample in
      // the span, so the battle chart's gap curve is continuous at 4×/16× rather
      // than a 4–16 s polyline.
      if (dense && upperMs !== null) {
        const from = Math.max(lowerMs, upperMs - RANK_SERIES_DENSE_MAX_SECONDS * 1000);
        const read = readDenseArchiveFrames(sessionKey, from, upperMs, RANK_SERIES_DENSE_READ_LIMIT);
        const built = subsampleDenseFrames(read, Math.max(1, clampSeconds(denseFrameBudget, RANK_SERIES_DENSE_MAX_FRAMES) ?? RANK_SERIES_DENSE_MAX_FRAMES));
        denseFrames = built.length;
        frames = built.map((frame) => ({ checkedAt: frame.checkedAt, lap: frame.lap, flag: frame.flag, rows: frame.rows, gapBefore: false }));
        // A dense read that starts later than the client's last frame (because
        // the span was clamped) leaves a genuine hole: say so on the first frame
        // rather than letting the chart draw straight across it.
        if (frames.length > 0 && from > lowerMs) frames[0].gapBefore = true;
      } else {
        frames = inWindow;
      }
    } else {
      // Bounded seed: carry in the breakpoint covering the left edge so the
      // seeded line reaches it. It is a real archived frame, kept at its own
      // timestamp — never re-stamped onto the window boundary.
      const carryIn = breakpointFrames.filter((frame) => Date.parse(frame.checkedAt) <= lowerMs).at(-1) ?? null;
      frames = carryIn ? [carryIn, ...inWindow] : inWindow;
    }
  }
  // The newest frame must touch "now": a synthetic frame at the (virtual) clock
  // carrying the state as-of that clock, so the seeded line reaches the right
  // edge with no reserved empty span (the F5 startup-window gate). It continues
  // the last observed state, so it is continuous (gapBefore false).
  if (stateAtUpper && lastCheckedAt && stateAtUpper.checkedAt !== lastCheckedAt && frames.at(-1)?.checkedAt !== lastCheckedAt) {
    frames = [...frames, { checkedAt: lastCheckedAt, lap: stateAtUpper.lap, flag: stateAtUpper.flag, rows: stateAtUpper.rows, gapBefore: false }];
  }
  if (frames.length > RANK_SERIES_MAX_FRAMES) frames = frames.slice(frames.length - RANK_SERIES_MAX_FRAMES);
  const firstCheckedAt = frames[0]?.checkedAt ?? null;
  const coverageSeconds =
    firstCheckedAt && lastCheckedAt ? Math.max(0, Math.round((Date.parse(lastCheckedAt) - Date.parse(firstCheckedAt)) / 1000)) : 0;
  return {
    ...base,
    available: frames.length > 0,
    clientSessionKey: entry.clientSessionKey ?? clientSessionKeyHint,
    bryceId: entry.bryceId,
    breakpointCount: withinUpper.length,
    frameCount: frames.length,
    window: {
      firstCheckedAt,
      lastCheckedAt,
      virtualNow,
      coverageSeconds,
      // What the request actually asked for, after clamping. A client can tell a
      // full-session read from a bounded seed from an incremental catch-up
      // without guessing from frame counts.
      requestedWindowSeconds: boundedWindow,
      sinceCheckedAt: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
      lowerCheckedAt: lowerMs === null ? null : new Date(lowerMs).toISOString(),
      dense: denseFrames > 0 || (dense === true && Number.isFinite(sinceMs)),
      denseFrameCount: denseFrames
    },
    frames,
    cache: {
      refreshBucketMs: RANK_SERIES_REFRESH_MS,
      refreshedAt: new Date(entry.refreshedAt).toISOString(),
      totalBreakpoints: entry.breakpoints.length
    },
    warnings: entry.error ? [`Rank-series archive read degraded: ${entry.error}`] : []
  };
};

/** Indented by default — these payloads are read by people as often as by
 *  clients. `pretty: false` is for high-cadence machine feeds only. */
const sendJson = (res, statusCode, payload, headers = {}, { pretty = true } = {}) => {
  res.writeHead(statusCode, { ...jsonHeaders, ...headers });
  res.end(pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload));
};

const sendError = (res, statusCode, message, detail) => {
  sendJson(res, statusCode, { ok: false, error: message, detail });
};

const proxyRaceControl = async (req, res, pathname) => {
  const endpoint = sourceEndpointByPath.get(pathname);
  if (!endpoint) return false;
  const url = requestUrl(req);
  if (url.searchParams.get('refresh') === '1') {
    if (!isOperatorRequest(req)) {
      sendError(res, 403, 'Operator access required for upstream refresh.');
      return true;
    }
    if (runnerOnlyApi) {
      sendError(res, 409, 'The capture runner owns upstream refresh on this host.');
      return true;
    }
    const result = await fetchEndpointAndCache(endpoint);
    if (!result.ok) {
      sendError(res, 502, 'Race Control proxy refresh failed', result.error);
      return true;
    }
    res.writeHead(200, {
      ...securityHeaders,
      'content-type': result.contentType ?? 'application/json',
      'cache-control': 'no-store',
      'x-brycecast-refresh-warning': 'Direct upstream proxy refresh is operator/debug only; app clients should use cached /api routes.'
    });
    res.end(JSON.stringify(result.payload));
    return true;
  }

  let cached = await cachedEndpointResult(endpoint);
  if (cached && !cached.ok) {
    // Self-heal a poisoned cache entry (e.g. a startup-burst timeout) with one
    // deduped retry instead of serving the stale error until the next cycle.
    refreshEndpointInBackground(endpoint);
    await endpointRefreshes.get(endpoint.id)?.catch(() => {});
    cached = endpointResultCache.get(endpoint.id)?.result ?? cached;
  }
  if (!cached) {
    sendError(res, 503, 'Race Control proxy cache unavailable', 'Use POST /api/refresh for an explicit operator refresh, then retry the cached proxy path.');
    return true;
  }
  if (!cached.ok) {
    sendError(res, 502, 'Cached Race Control proxy payload is an error', cached.error);
    return true;
  }
  res.writeHead(200, {
    ...securityHeaders,
    'content-type': cached.contentType ?? 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-brycecast-cache': 'server'
  });
  res.end(JSON.stringify(cached.payload));
  return true;
};

const sendStatic = async (res, pathname, acceptsHtml = false, acceptEncoding = '') => {
  if (!staticDir) return false;
  const requested = pathname === '/' ? '/index.html' : pathname;
  const normalizedPath = normalize(decodeURIComponent(requested)).replace(/^(\.\.[/\\])+/, '');
  let candidate = resolve(staticDir, `.${normalizedPath}`);
  if (!candidate.startsWith(staticDir)) return false;
  try {
    const info = await stat(candidate);
    if (info.isDirectory()) {
      // A client-side route can share a name with a built asset directory — the
      // canonical case is `/data`, a SPA screen, colliding with `dist/data/`
      // (the JSON assets Vite copies from `public/data/`). A browser
      // hard-navigation to that route accepts text/html, so serve the SPA shell
      // and let the client router render the page — exactly as a soft nav would.
      // A non-HTML request to the bare directory gets no listing (returns false
      // → 404), preserving "no directory listing". Real files UNDER the
      // directory (`/data/history-bryce.json`) never reach this branch: they
      // stat as files below and stream with their own mime type.
      if (!acceptsHtml) return false;
      candidate = join(staticDir, 'index.html');
    }
  } catch {
    candidate = join(staticDir, 'index.html');
  }

  try {
    await access(candidate);
    const type = mimeTypes[extname(candidate)] ?? 'application/octet-stream';
    const headers = { ...securityHeaders, 'content-type': type, 'cache-control': staticCacheControl(staticDir, candidate) };
    const packed = await compressedStatic(candidate, type, acceptEncoding);
    if (packed) {
      res.writeHead(200, { ...headers, 'content-encoding': packed.encoding, 'content-length': packed.body.length, vary: 'accept-encoding' });
      res.end(packed.body);
      return true;
    }
    res.writeHead(200, headers);
    createReadStream(candidate).pipe(res);
    return true;
  } catch {
    return false;
  }
};

/* Text files leave this host compressed. Cloudflare compresses for the browser
 * either way, but the hop from this host to Cloudflare (the tunnel, this
 * host's upload) carried them raw: the Laguna Seca model's 945 KB, a 1.1 MB
 * context pack on every Tracks visit. A built file never changes in place (a
 * release is a new dist), so each one is compressed once, on first request,
 * and kept, keyed by path, size and modification time. */
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/;
const compressedCache = new Map();
const compressedStatic = async (candidate, type, acceptEncoding) => {
  if (!COMPRESSIBLE.test(type)) return null;
  const encoding = /\bbr\b/.test(acceptEncoding) ? 'br' : /\bgzip\b/.test(acceptEncoding) ? 'gzip' : null;
  if (!encoding) return null;
  const info = await stat(candidate);
  if (info.size < 1024) return null;
  const key = `${encoding}:${candidate}:${info.size}:${info.mtimeMs}`;
  let body = compressedCache.get(key);
  if (!body) {
    const raw = await readFile(candidate);
    body = encoding === 'br'
      ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      : gzipSync(raw, { level: 6 });
    compressedCache.set(key, body);
  }
  return { encoding, body };
};

/** Vite content-hashes every file under `dist/assets/` (a new filename on any
 * content change), so those can cache for a year and never revalidate — the
 * URL itself is the cache key. The SPA shell and the unhashed `/data/*.json`
 * assets (copied verbatim from `public/data/`) carry no hash, so a browser
 * must always check back with the origin before reusing a cached copy: a
 * fresh deploy or a data refresh must be visible on the very next load, not
 * held for the next 4-hour cache window. Everything else keeps the prior,
 * unrelated-to-this-change default. */
const staticCacheControl = (root, candidate) => {
  const relativePath = relative(root, candidate).split(sep).join('/');
  if (relativePath.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  if (relativePath === 'index.html' || relativePath === 'release.json' || relativePath.startsWith('data/')) return 'no-cache';
  return 'public, max-age=3600';
};

/** Resolve only a known session's published observed artifact. Request input
 * never becomes an arbitrary filesystem path. */
export const resolveTimingObservationArtifact = (sessionId, ledger, sourceId = null) => {
  if (!/^session_indy_nxt_\d{4}_\d+$/.test(sessionId)) return null;
  if (sourceId !== null && !/^[A-Za-z0-9_-]{1,160}$/.test(sourceId)) return null;
  const row = ledger?.sessions?.find((session) => session.canonicalSessionId === sessionId);
  const source = sourceId === null
    ? row?.primarySource
    : row?.sources?.find((candidate) => candidate.sourceSessionId === sourceId);
  const artifact = source?.observedArtifact;
  if (!artifact || !['observed', 'partial'].includes(row.status)) return null;
  const allowed = join(root, 'analysis/semantic-layer/output');
  const absolute = resolve(root, artifact);
  if (!absolute.startsWith(`${allowed}${sep}`) || !absolute.endsWith('.ndjson.gz')) return null;
  return absolute;
};

const handler = async (req, res) => {
  let url;
  try {
    url = requestUrl(req);
  } catch {
    sendError(res, 400, 'Malformed request URL.');
    return;
  }
  const pathname = url.pathname;

  // Per-client replay params. A request WITHOUT `replay`+`rt` never touches the
  // resolver — `replayRecord()` returns null and every live route runs its
  // byte-identical live path. When present, the resolver enforces the live-guard
  // and watchable gating and returns this one request's archived record. The
  // result is memoized so a route that fans out to several cached builders
  // resolves once; a refusal throws and becomes the response.
  const replayParam = url.searchParams.get('replay');
  const rtParam = url.searchParams.get('rt');
  const hasReplayParams = Boolean(replayParam && rtParam);
  const replayWorkRequest = hasReplayParams || ['/api/replay/available', '/api/replay/bryce', '/api/history/rank-series'].includes(pathname);
  if (req.method === 'GET' && replayWorkRequest && !isOperatorRequest(req)) {
    const admission = replayRequestLimiter.check(req);
    if (!admission.allowed) {
      sendJson(
        res,
        429,
        { ok: false, error: 'Replay request rate limit exceeded.', detail: `Retry after ${admission.retryAfterSeconds} seconds.` },
        { 'retry-after': String(admission.retryAfterSeconds) }
      );
      return;
    }
  }
  let replayResolved = false;
  let replayRecordValue = null;
  const replayRecord = () => {
    if (replayResolved) return replayRecordValue;
    replayResolved = true;
    if (!hasReplayParams) return (replayRecordValue = null);
    const resolution = replayOverlay.resolveReplay({ session: replayParam, rt: rtParam, speed: url.searchParams.get('speed') ?? 1 });
    if (resolution.kind === 'refused') {
      throw Object.assign(new Error(resolution.reason), { statusCode: resolution.statusCode });
    }
    if (resolution.kind === 'source_gap') {
      throw Object.assign(new Error(resolution.reason), { statusCode: 409, sourceGap: resolution.gap });
    }
    // 'live' (runner is on) and 'disabled' both fall through to the real feed.
    replayRecordValue = resolution.kind === 'record' ? resolution.record : null;
    return replayRecordValue;
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, jsonHeaders);
    res.end();
    return;
  }

  if (!['GET', 'POST'].includes(req.method)) {
    sendError(res, 405, 'Method not allowed');
    return;
  }

  if (req.method === 'POST' && !isOperatorRequest(req)) {
    sendError(res, 403, 'Operator access required.');
    return;
  }

  try {
    if (req.method === 'GET' && (await proxyRaceControl(req, res, pathname))) return;

    if (pathname === '/api/health') {
      const publicHealth = {
        ok: true,
        service: 'brycecast-api',
        release: staticDir ? await readJsonFile(join(staticDir, 'release.json')) : null,
        checkedAt: new Date().toISOString()
      };
      if (!isOperatorRequest(req)) {
        sendJson(res, 200, publicHealth);
        return;
      }
      sendJson(res, 200, {
        ...publicHealth,
        replay: replayOverlay.status(),
        staticDir: staticDir ? relative(root, staticDir) : null,
        storage: {
          latestSnapshot: await fileStatus(latestSnapshotPath),
          onboardCatalog: await fileStatus(onboardCatalogPath),
          history: await fileStatus(historyPath),
          sqlite: await fileStatus(sqlitePath),
          povProof: await fileStatus(povProofPath),
          audioProof: await fileStatus(audioProofPath),
          postraceAuto: await fileStatus(postraceAutoStatusPath)
        },
        // Counts only here; /api/postrace-status carries the per-session detail.
        postraceAuto: postraceAutoSummary(await readJsonFile(postraceAutoStatusPath), { compact: true })
      });
      return;
    }

    // Read-only projection of the unattended pipeline's own status file. This is
    // what a future "last automated update" line on the Data page reads. It is a
    // plain file read, like every other local-state route here, so a client poll
    // can never trigger pipeline work.
    if (pathname === '/api/postrace-status') {
      const payload = await readJsonFile(postraceAutoStatusPath);
      if (!payload) {
        const unavailable = {
          available: false,
          reason: 'The unattended post-race pipeline has not run on this host.'
        };
        sendJson(res, 200, isOperatorRequest(req)
          ? { ...unavailable, file: await fileStatus(postraceAutoStatusPath) }
          : unavailable);
        return;
      }
      if (!isOperatorRequest(req)) {
        sendJson(res, 200, { available: true, ...postraceAutoSummary(payload, { compact: true }) });
        return;
      }
      sendJson(
        res,
        200,
        {
          available: true,
          ...postraceAutoSummary(payload),
          sessions: payload.sessions ?? {},
          file: await fileStatus(postraceAutoStatusPath)
        },
        { 'x-brycecast-schema-version': String(payload.schemaVersion ?? 'unknown') }
      );
      return;
    }

    const archiveMatch = pathname.match(/^\/api\/timing-archive\/([^/]+)\/observations$/);
    if (req.method === 'GET' && archiveMatch) {
      if (!timingDownloadsEnabled) {
        sendError(res, 403, 'Timing data redistribution is disabled. See DATA_RELEASE.md.');
        return;
      }
      const sessionId = decodeURIComponent(archiveMatch[1]);
      const ledger = await readJsonFile(join(root, 'data/historical-data-lake/catalog/timing-coverage-ledger.json'));
      const sourceId = url.searchParams.get('source');
      const artifact = resolveTimingObservationArtifact(sessionId, ledger, sourceId);
      if (!artifact) {
        sendError(res, 404, 'No observed timing archive is published for this session.');
        return;
      }
      const info = await stat(artifact).catch(() => null);
      if (!info?.isFile()) {
        sendError(res, 503, 'The published timing artifact is temporarily unavailable.');
        return;
      }
      res.writeHead(200, {
        ...securityHeaders,
        'content-type': 'application/gzip',
        'content-disposition': `attachment; filename="${sessionId}${sourceId ? `-${sourceId}` : ''}-observations.ndjson.gz"`,
        'content-length': info.size,
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff'
      });
      const stream = createReadStream(artifact);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }

    if (pathname === '/api/replay/control') {
      if (!replayEnabled) {
        sendError(res, 404, 'Replay mode is disabled.');
        return;
      }
      // Retired. Replay is per-client/stateless now: the Live page owns the
      // virtual clock and appends ?replay=<sessionKey>&rt=<iso>&speed=<n> to the
      // live routes. This endpoint flips NO global state — there is no server
      // path left that can make one viewer's "watch" change another viewer's
      // Live page. Kept as a 200 so any stale client polling it degrades quietly.
      sendJson(res, 200, {
        enabled: true,
        active: false,
        retired: true,
        note: 'Replay is per-request now. Append ?replay=<sessionKey>&rt=<isoVirtualTime>&speed=<1|4|16> to /api/readiness, /api/timing, /api/snapshot, /api/bryce and /api/sources.'
      });
      return;
    }

    if (pathname === '/api/replay/available') {
      if (!replayEnabled) {
        sendError(res, 404, 'Replay mode is disabled.');
        return;
      }
      sendJson(res, 200, {
        schemaVersion: 'live-replay-available.v1',
        ...replayOverlay.available()
      });
      return;
    }

    if (pathname === '/api/snapshot' || pathname === '/api/race/snapshot') {
      const snapshot = await cachedRaceSnapshot(replayRecord());
      sendJson(res, 200, snapshot.noSession ? noSessionPayloads.snapshot(snapshot) : snapshot);
      return;
    }

    if (pathname === '/api/readiness') {
      sendJson(res, 200, await cachedReadinessPayload(replayRecord()));
      return;
    }

    if (pathname === '/api/next-session') {
      // Schedule-aware view from the live-runner status file (trackactivity/schedule
      // feeds); read-only. Day-to-day source for "when does Bryce run next".
      const status = await readJsonFile(runnerStatusPath);
      if (!status) {
        sendJson(res, 200, { available: false, reason: 'Live runner status not available on this host.' });
        return;
      }
      sendJson(res, 200, {
        available: true,
        checkedAt: status.updatedAt ?? null,
        statusAgeSeconds: ageSeconds(status.updatedAt),
        phase: status.phase ?? null,
        currentSession: status.currentSession ?? null,
        nextSession: status.nextSession ?? null,
        source: status.nextSession?.source ?? null
      });
      return;
    }

    if (pathname === '/api/session') {
      const snapshot = await cachedRaceSnapshot(replayRecord());
      if (snapshot.noSession) {
        sendJson(res, 200, noSessionPayloads.session(snapshot));
        return;
      }
      sendJson(res, 200, {
        checkedAt: snapshot.updatedAt,
        eventName: snapshot.heartbeat.eventName,
        eventId: snapshot.heartbeat.EventID,
        eventSessionId: snapshot.heartbeat.EventSessionID,
        sessionName: snapshot.heartbeat.SessionName,
        sessionType: snapshot.heartbeat.SessionType,
        sessionStatus: snapshot.heartbeat.SessionStatus,
        flag: snapshot.heartbeat.currentFlag,
        lap: snapshot.heartbeat.lapNumber,
        totalLaps: snapshot.heartbeat.totalLaps,
        trackName: snapshot.heartbeat.trackName,
        trackType: snapshot.heartbeat.trackType,
        sourceState: snapshot.sourceState,
        broadcastRoute: snapshot.broadcastRoute
      });
      return;
    }

    if (pathname === '/api/bryce') {
      const snapshot = await cachedRaceSnapshot(replayRecord());
      if (snapshot.noSession) {
        sendJson(res, 200, noSessionPayloads.bryce(snapshot));
        return;
      }
      sendJson(res, 200, {
        checkedAt: snapshot.updatedAt,
        sourceState: snapshot.sourceState,
        heartbeat: snapshot.heartbeat,
        bryce: snapshot.bryce,
        profile: snapshot.bryceProfile,
        broadcastRoute: snapshot.broadcastRoute
      });
      return;
    }

    if (pathname === '/api/timing') {
      const snapshot = await cachedRaceSnapshot(replayRecord());
      if (snapshot.noSession) {
        sendJson(res, 200, noSessionPayloads.timing(snapshot));
        return;
      }
      sendJson(res, 200, {
        checkedAt: snapshot.updatedAt,
        sourceState: snapshot.sourceState,
        rowCount: snapshot.timingRows.length,
        bryceNo: snapshot.bryce.no,
        heartbeat: heartbeatSummary(snapshot.heartbeat),
        rows: snapshot.timingRows.map((row) => compactTimingRowForReadiness(row, snapshot.heartbeat))
      });
      return;
    }

    if (pathname === '/api/sources') {
      const report = await cachedSourceReport(replayRecord());
      if (!isOperatorRequest(req)) {
        sendJson(res, 200, { ...report, local: {} });
        return;
      }
      sendJson(res, 200, {
        ...report,
        local: {
          latestSnapshot: await fileStatus(latestSnapshotPath),
          runnerStatus: await fileStatus(runnerStatusPath),
          onboardCatalog: await fileStatus(onboardCatalogPath),
          history: await fileStatus(historyPath),
          sqlite: await fileStatus(sqlitePath),
          povProof: await fileStatus(povProofPath),
          audioProof: await fileStatus(audioProofPath)
        }
      });
      return;
    }

    // Session weather, minute by minute (scripts/weather-recorder.mjs writes it).
    if (pathname === '/api/weather/now') {
      sendJson(res, 200, ageNowPayload(await readJsonFile(weatherMinuteFiles.nowPath, null)), { 'cache-control': 'no-store' });
      return;
    }

    if (pathname === '/api/weather/minute') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      if (!SESSION_ID_PATTERN.test(sessionId)) {
        sendError(res, 400, 'A sessionId like session_indy_nxt_2027_6983 is required.');
        return;
      }
      // The site's file (2024-2026, and a recorded session once the post-race
      // job has written it), else what the recorder closed, else the session so
      // far. All three are the format of docs/data/WEATHER_MINUTE_FORMAT.md.
      for (const candidate of [
        join(root, WEATHER_MINUTE_DIR, `${sessionId}.json`),
        join(weatherMinuteFiles.recordedDir, `${sessionId}.json`),
        join(weatherMinuteFiles.liveDir, `${sessionId}.json`)
      ]) {
        const payload = await readJsonFile(candidate, null);
        if (payload) {
          sendJson(res, 200, payload, { 'cache-control': 'no-store' });
          return;
        }
      }
      sendError(res, 404, 'No minute weather recorded for this session.');
      return;
    }

    if (pathname === '/api/weather/live') {
      const trackId = url.searchParams.get('trackId') ?? 'track_road_america';
      const forceRefresh = url.searchParams.get('cache') === '0' || url.searchParams.get('refresh') === '1';
      if (forceRefresh && !isOperatorRequest(req)) {
        sendError(res, 403, 'Operator access required for weather refresh.');
        return;
      }
      const track = await loadTrackMetadata(trackId);
      sendJson(res, 200, await fetchCachedLiveWeatherForTrack(track, { forceRefresh }));
      return;
    }

    if (pathname === '/api/weather/upcoming') {
      const forceRefresh = url.searchParams.get('cache') === '0' || url.searchParams.get('refresh') === '1';
      if (forceRefresh && !isOperatorRequest(req)) {
        sendError(res, 403, 'Operator access required for weather refresh.');
        return;
      }
      sendJson(res, 200, await buildUpcomingIndyNxtWeatherReport({ forceRefresh }));
      return;
    }

    if (pathname === '/api/log/latest' || pathname === '/api/race-log/latest' || pathname === '/api/race/latest') {
      const payload = await readJsonFile(latestSnapshotPath);
      if (!payload) {
        sendError(res, 404, 'No local race log snapshot found. Run npm run poll:race first.');
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/onboards/latest' || pathname === '/api/onboard-catalog' || pathname === '/api/pov/catalog') {
      const payload = await readJsonFile(onboardCatalogPath);
      if (!payload) {
        sendError(res, 404, 'No onboard catalog snapshot found. Run npm run probe:pov first.');
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/history/bryce') {
      const payload = await readJsonFile(historyPath);
      if (!payload) {
        sendError(res, 404, 'No Bryce history snapshot found. Run npm run ingest:history first.');
        return;
      }
      const headers = { 'x-brycecast-schema-version': historySchemaVersion };
      sendJson(res, 200, url.searchParams.get('compact') === '1' ? compactHistory(payload) : withHistoryMeta(payload), headers);
      return;
    }

    if (pathname === '/api/history/rank-series') {
      // Per-request: this route reuses the handler's ONE replay resolver. A call
      // that carries replay params gets its history windowed to the resolved
      // virtual now, through the exact same resolveReplay path the live routes
      // use; a call without them (absent params = untouched live behavior) reads
      // the active session up to the latest archived sample. The live-guard wins
      // unconditionally inside replayRecord(): a live runner ignores the params.
      const record = replayRecord();
      const mode = record ? 'replay' : 'live';
      const requestedSession = String(url.searchParams.get('session') ?? '').trim() || null;
      const sessionKey = record ? record.sessionKey ?? null : requestedSession ?? latestArchivedSessionKey();
      // `window=<seconds>` bounds a seed to the span the chart will paint;
      // `since=<iso>` (optionally `&dense=1`) asks only for what happened after
      // the frame the caller already holds. Both are clamped inside the builder,
      // so an absent, stale or absurd value can only ever narrow the read.
      const payload = buildRankSeriesResponse({
        sessionKey,
        clientSessionKeyHint: requestedSession,
        upperBoundCheckedAt: record?.archiveCheckedAt ?? null,
        virtualNow: record?.replay?.virtualNow ?? null,
        mode,
        windowSeconds: url.searchParams.get('window'),
        sinceCheckedAt: url.searchParams.get('since'),
        dense: url.searchParams.get('dense') === '1',
        denseFrameBudget: url.searchParams.get('frames')
      });
      // Sent compact: this is a chart feed a replaying client pulls up to once a
      // second, and the indentation every other route uses for readability is a
      // third of its bytes.
      sendJson(res, 200, payload, { 'x-brycecast-schema-version': RANK_SERIES_SCHEMA_VERSION }, { pretty: false });
      return;
    }

    if (pathname === '/api/replay/bryce') {
      // Per-request: if this call carries replay params, window the archive to
      // the resolved virtual frame; otherwise it is the plain latest-archive
      // data view (used by the static local-log view), unchanged.
      const record = replayRecord();
      sendJson(
        res,
        200,
        queryReplay({
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
          sessionKey: url.searchParams.get('sessionKey') ?? record?.sessionKey,
          sample: url.searchParams.get('sample'),
          beforeCheckedAt: record?.archiveCheckedAt ?? null
        })
      );
      return;
    }

    if (pathname === '/api/pov-proof') {
      if (req.method === 'POST') {
        sendJson(res, 200, await writeJsonFile(povProofPath, await readBodyJson(req)));
        return;
      }
      sendJson(res, 200, (await readJsonFile(povProofPath)) ?? { available: false, status: 'unproven', updatedAt: null });
      return;
    }

    if (pathname === '/api/audio-proof') {
      if (req.method === 'POST') {
        sendJson(res, 200, await writeJsonFile(audioProofPath, await readBodyJson(req)));
        return;
      }
      sendJson(res, 200, (await readJsonFile(audioProofPath)) ?? { available: false, status: 'frequency_only', updatedAt: null });
      return;
    }

    if (pathname === '/api/refresh' && req.method === 'POST') {
      if (runnerOnlyApi) {
        sendError(res, 409, 'The capture runner owns upstream refresh on this host.');
        return;
      }
      const refreshed = await refreshApiRuntimeCache({ reason: 'admin_refresh', force: true });
      sendJson(res, 200, {
        checkedAt: new Date().toISOString(),
        ...refreshed,
        snapshotUpdatedAt: apiRuntimeCache.snapshot?.updatedAt ?? null,
        sourceCount: apiRuntimeCache.sources?.endpoints?.length ?? 0,
        note: 'Explicit admin refresh completed through the server cache layer.'
      });
      return;
    }

    // A hard-navigation from a browser accepts text/html; that gate lets a SPA
    // route that collides with an asset directory (e.g. `/data`) fall through to
    // the app shell instead of 404-ing, while data fetches (accept JSON) don't.
    const acceptsHtml = (req.headers.accept ?? '').includes('text/html');
    if (await sendStatic(res, pathname, acceptsHtml, String(req.headers['accept-encoding'] ?? ''))) return;
    sendError(res, 404, 'Route not found', pathname);
  } catch (error) {
    if (error?.sourceGap) {
      sendJson(res, 409, { ok: false, error: 'source_gap', message: error.message, gap: error.sourceGap }, { 'cache-control': 'no-store' });
      return;
    }
    const statusCode = Number(error?.statusCode) || 500;
    sendError(res, statusCode, error instanceof Error ? error.message : 'Unexpected API error');
  }
};

export const startServer = () => {
  // Per-client replay is stateless — there is deliberately no server-side replay
  // auto-start here anymore. Nothing on the server flips a global replay state,
  // so a viewer's replay can never leak into another viewer's Live page.
  // The live runner is the sole upstream ingestor in runner-only mode. API
  // requests read its status and append-only SQLite cache without starting a
  // competing Race Control refresh loop.
  if (!replayEnabled && !runnerOnlyApi) startApiRuntimeCacheLoop();
  // Pay the archive scan once now, not on the first visitor's page load. A
  // missing or unreadable archive must never stop the server starting.
  setImmediate(() => {
    try {
      readinessReplaySummary();
    } catch (error) {
      console.warn('Readiness replay summary warm-up failed:', error instanceof Error ? error.message : error);
    }
  });
  const server = createServer(handler);

  server.listen(port, host, () => {
    const staticNote = staticDir ? `, static ${relative(root, staticDir)}` : '';
    console.log(`BryceCast API listening on http://${host}:${port}${staticNote}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startServer();
}
