import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverSeasons, seasonIdPrefixPattern } from './lib/indy-nxt-seasons.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const datasetPath = join(root, 'data/career/career.dataset.json');
const rawDir = join(root, 'data/career/raw/indy-nxt');
const reportPath = join(root, 'data/career/reports/indy-nxt-import-report.json');

const seriesId = '09341e09-3216-4f89-a45f-db697d72ee13';
const bryceDriverOverrideId = '4959';
const bryceRaceControlDriverId = '2143';
// Seasons come from the official SeasonDropDown feed at run time — see
// scripts/lib/indy-nxt-seasons.mjs. There is deliberately no hardcoded list.
const api = (path) => `https://www.indynxt.com/api/results/${path}`;
const argValue = (name, fallback) => {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
};
const concurrency = Math.max(1, Number(argValue('concurrency', '64')));
const retries = Math.max(0, Number(argValue('retries', '2')));
const refresh = process.argv.includes('--refresh');

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const safeNumber = (value) => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const qualifyingLapsCompleted = (record) => {
  const lapsComplete = safeNumber(record?.LapsComplete);
  if (lapsComplete !== null && lapsComplete > 0) return lapsComplete;
  const timedOvalLaps = [record?.QualLap1, record?.QualLap2, record?.QualLap3, record?.QualLap4]
    .filter((value) => nullableGap(value) !== null)
    .length;
  return timedOvalLaps > 0 ? timedOvalLaps : null;
};

const slug = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_');

const trackTypeLabel = (trackType) => {
  if (trackType === 'S') return 'street';
  if (trackType === 'O') return 'oval';
  if (trackType === 'R') return 'road';
  return 'unknown';
};

const statusCategory = (status) => {
  const normalized = String(status ?? '').toLowerCase();
  if (!normalized) return 'unknown';
  if (normalized.includes('running')) return 'running';
  if (normalized.includes('mechanical')) return 'mechanical';
  if (normalized.includes('contact')) return 'contact';
  if (normalized.includes('crash')) return 'crash';
  if (normalized.includes('dns')) return 'dns';
  if (normalized.includes('dsq') || normalized.includes('disqualified')) return 'dsq';
  return normalized.includes('dnf') ? 'dnf' : 'unknown';
};

const officialStatusIncidentTypes = new Set(['contact', 'mechanical', 'dns']);
const statusIncidentPrefix = 'incident_indy_nxt_status_';
const indyNxtReportDetailGapDescription = 'EventsSessionDetails imports official race/session result rows, qualifyingResults for official SessionType=Q records, and official terminal-status incident rows for contact/mechanical/dns outcomes. Season rollups reconcile the official schedule and EventsSessionDetails rows against DriverYearDetails because that driver-history endpoint can omit completed races. Official Race Lap Chart, Event Summary, Leader Lap Summary, Top Section Times, Section Results, and Results PDFs provide the supported report-detail categories; the report-detail backfill records current discovered, parsed, partial, and held-out counts. Section Results rows are merged across continuation pages and terminal partial rows beyond each car\'s official completed-lap count are excluded from completed-lap facts. The remaining known section-results holdout is session_indy_nxt_2024_6325, where the official Section Results PDF URL returns corrupt non-PDF bytes; canceled/no-row reports remain held out rather than treated as missing data. Source-visible rows without canonical API timing rows keep car/name text with null canonical IDs. Detailed pit-lane sequence context is source-unavailable in the current official report family; use official/API pit-stop counts as the production-safe pit metric unless a new official pit-summary source appears.';

const nullableGap = (value) => {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized === '--.----' || /^-+\.-+$/.test(normalized)) return null;
  return normalized;
};

const normalizeDateOnly = (value) => {
  const normalized = String(value ?? '').trim();
  if (!normalized) return null;
  const iso = normalized.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const mdy = normalized.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!mdy) return null;
  const [, month, day, year] = mdy;
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
};

const eventDateSpan = (current, sourceDate) => {
  const dates = [
    normalizeDateOnly(current?.eventStartDate),
    normalizeDateOnly(current?.eventEndDate),
    normalizeDateOnly(sourceDate)
  ]
    .filter(Boolean)
    .sort();
  return {
    eventStartDate: dates[0] ?? null,
    eventEndDate: dates.at(-1) ?? dates[0] ?? null
  };
};

const raceNumberFromName = (name) => {
  const match = String(name ?? '').match(/Race\s+(\d+)/i);
  return match ? Number(match[1]) : null;
};

const trackNameFromEvent = (eventName) => {
  const name = String(eventName ?? '');
  const rules = [
    [/St\.?\s*Petersburg/i, 'Streets of St. Petersburg'],
    [/Alabama/i, 'Barber Motorsports Park'],
    [/Indianapolis Grand Prix/i, 'Indianapolis Motor Speedway Road Course'],
    [/Detroit/i, 'Streets of Detroit'],
    [/Road America/i, 'Road America'],
    [/Monterey/i, 'WeatherTech Raceway Laguna Seca'],
    [/Mid-Ohio/i, 'Mid-Ohio Sports Car Course'],
    [/Iowa/i, 'Iowa Speedway'],
    [/OUTFRONT|World Wide Technology|WWTR/i, 'World Wide Technology Raceway'],
    [/Portland/i, 'Portland International Raceway'],
    [/Milwaukee/i, 'The Milwaukee Mile'],
    [/Music City|Nashville/i, 'Nashville Superspeedway'],
    [/Arlington/i, 'Streets of Arlington']
  ];
  return rules.find(([pattern]) => pattern.test(name))?.[1] ?? name;
};

const sessionType = (value, typeCode = null) => {
  const code = String(typeCode ?? '').toUpperCase();
  if (code === 'R') return 'race';
  if (code === 'Q') return 'qualifying';
  if (code === 'P') return 'practice';

  const normalized = String(value ?? '').toUpperCase();
  if (normalized === 'R' || normalized.includes('RACE')) return 'race';
  if (normalized === 'Q' || normalized.includes('QUAL')) return 'qualifying';
  if (normalized === 'P' || normalized.includes('PRACT')) return 'practice';
  return 'unknown';
};

const reportUrl = (url) => {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return `http://www.imscdn.com/${String(url).replace(/^\/+/, '')}`;
};

const readJsonIfExists = async (path, fallback) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchJson = async (url, attempt = 0) => {
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
    return response.json();
  } catch (error) {
    if (attempt >= retries) throw error;
    await sleep(250 * 2 ** attempt);
    return fetchJson(url, attempt + 1);
  }
};

const fetchJsonCached = async (url, path) => {
  if (!refresh) {
    const cached = await readJsonIfExists(path, null);
    if (cached) return { payload: cached, fromCache: true };
  }
  const payload = await fetchJson(url);
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return { payload, fromCache: false };
};

const mapLimit = async (items, limit, mapper) => {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const mergeValue = (current, next) => {
  if (next === null || next === undefined || next === '') return current;
  if (Array.isArray(current) || Array.isArray(next)) {
    return Array.from(new Set([...(asArray(current)), ...(asArray(next))]));
  }
  if (current && next && typeof current === 'object' && typeof next === 'object') {
    return { ...current, ...next };
  }
  return next;
};

const upsert = (map, row) => {
  if (!row?.id) return;
  const current = map.get(row.id);
  if (!current) {
    map.set(row.id, row);
    return;
  }
  const merged = { ...current };
  for (const [key, value] of Object.entries(row)) merged[key] = mergeValue(current[key], value);
  merged.provenanceRefs = Array.from(new Set([...(current.provenanceRefs ?? []), ...(row.provenanceRefs ?? [])]));
  map.set(row.id, merged);
};

const sourceEvidence = ({ id, sourceType, sourceName, url, retrievedAt, coverage, parser, rawArtifactPath, notes }) => ({
  id,
  sourceType,
  sourceName,
  url,
  retrievedAt,
  publishedAt: null,
  accessedBy: 'scripts/import-indy-nxt-career.mjs',
  licenseNotes: 'Public official INDY NXT results API; store extracted facts and source URL.',
  confidenceTier: 'official',
  coverage,
  parser,
  rawArtifactPath,
  notes
});

const main = async () => {
  await mkdir(rawDir, { recursive: true });
  await mkdir(dirname(reportPath), { recursive: true });

  const existing = await readJsonIfExists(datasetPath, {});
  const retrievedAt = new Date().toISOString();

  // Season discovery runs first: every later id prefix, purge filter and
  // per-year fetch is derived from it. The feed is the series' own drop-down,
  // so a newly published season joins the import with no code change, and a
  // season the feed has not published yet is simply not in the list.
  const seasonDropDownUrl = api(`SeasonDropDown?id=${seriesId}`);
  const seasonDropDownPath = join(rawDir, 'season-drop-down.json');
  const { payload: seasonDropDown, fromCache: seasonDropDownFromCache } = await fetchJsonCached(
    seasonDropDownUrl,
    seasonDropDownPath
  );
  const years = discoverSeasons(seasonDropDown);
  if (!years.length) {
    throw new Error(
      `SeasonDropDown returned no INDY NXT season at or after the floor season; refusing to purge the existing import. URL: ${seasonDropDownUrl}`
    );
  }
  const importedEventIdPattern = seasonIdPrefixPattern(years, 'event_indy_nxt_');

  const sourceEvidenceMap = new Map(asArray(existing.sourceEvidence).map((row) => [row.id, row]));
  const drivers = new Map(asArray(existing.drivers).map((row) => [row.id, row]));
  const series = new Map(asArray(existing.series).map((row) => [row.id, row]));
  const teams = new Map(asArray(existing.teams).map((row) => [row.id, row]));
  const cars = new Map(asArray(existing.cars).map((row) => [row.id, row]));
  const tracks = new Map(asArray(existing.tracks).map((row) => [row.id, row]));
  const seasons = new Map(asArray(existing.seasons).map((row) => [row.id, row]));
  const events = new Map(asArray(existing.events).map((row) => [row.id, row]));
  const sessions = new Map(asArray(existing.sessions).map((row) => [row.id, row]));
  for (const [eventId, event] of events) {
    if (importedEventIdPattern.test(eventId)) {
      events.set(eventId, {
        ...event,
        provenanceRefs: asArray(event.provenanceRefs).filter((ref) => !/^source_indynxt_events_session_/.test(ref))
      });
    }
  }
  const sanitizeResultIncidentRefs = (row) => ({
    ...row,
    incidentRefs: asArray(row.incidentRefs).filter((id) => !String(id).startsWith(statusIncidentPrefix))
  });
  const refreshedIndyNxtResultPrefixes = years.map((year) => `result_indy_nxt_${year}_`);
  const results = new Map(
    asArray(existing.results)
      .filter((row) => !refreshedIndyNxtResultPrefixes.some((prefix) => String(row.id ?? '').startsWith(prefix)))
      .map((row) => sanitizeResultIncidentRefs(row))
      .map((row) => [row.id, row])
  );
  const qualifyingResults = new Map(asArray(existing.qualifyingResults).map((row) => [row.id, row]));
  for (const id of qualifyingResults.keys()) {
    if (String(id).startsWith('qualifying_indy_nxt_')) qualifyingResults.delete(id);
  }
  const mediaAssets = new Map(asArray(existing.mediaAssets).map((row) => [row.id, row]));
  const incidents = asArray(existing.incidents).filter((row) => !String(row.id ?? '').startsWith(statusIncidentPrefix));

  upsert(sourceEvidenceMap, sourceEvidence({
    id: 'source_indynxt_results_api_namespace',
    sourceType: 'official_api',
    sourceName: 'INDY NXT official results API',
    url: 'https://www.indynxt.com/api/results/',
    retrievedAt,
    coverage: 'Official INDY NXT results namespace used for standings, driver-year details, and event-session details.',
    parser: 'scripts/import-indy-nxt-career.mjs',
    rawArtifactPath: 'data/career/raw/indy-nxt/',
    notes: 'API-first source; preferred over scraping INDY NXT pages.'
  }));

  upsert(series, {
    id: 'series_indy_nxt',
    name: 'INDY NXT',
    category: 'formula',
    ladderLevel: 'IndyCar development ladder',
    governingBody: 'INDYCAR',
    countryScope: 'United States',
    officialWebsite: 'https://www.indynxt.com/',
    externalIds: { indynxtSeriesId: seriesId },
    provenanceRefs: ['source_indynxt_results_api_namespace']
  });

  upsert(drivers, {
    id: 'driver_bryce_aron',
    displayName: 'Bryce Aron',
    givenName: 'Bryce',
    familyName: 'Aron',
    nationality: 'United States',
    hometown: 'Winnetka, Illinois',
    dateOfBirth: null,
    externalIds: {
      indynxtDriverId: bryceDriverOverrideId,
      raceControlDriverId: bryceRaceControlDriverId
    },
    provenanceRefs: ['source_indynxt_results_api_namespace']
  });

  const importReport = {
    checkedAt: retrievedAt,
    years,
    sessionsImported: 0,
    resultsImported: 0,
    qualifyingResultsImported: 0,
    bryceQualifyingResultsImported: 0,
    bryceResultsImported: 0,
    officialStatusIncidentsImported: 0,
    mediaAssetsImported: 0,
    concurrency,
    fetchMode: 'global_bounded_parallel',
    maxParallelSessionDetailRequests: 0,
    refresh,
    fetched: 0,
    cached: 0,
    rawArtifacts: [],
    seasonReconciliation: [],
    gaps: []
  };

  // The drop-down itself was fetched at the top of main() — season discovery has
  // to precede the id-prefix purges above. Account for it here, where the report
  // exists.
  importReport[seasonDropDownFromCache ? 'cached' : 'fetched'] += 1;
  importReport.rawArtifacts.push(seasonDropDownPath.replace(`${root}/`, ''));
  upsert(sourceEvidenceMap, sourceEvidence({
    id: 'source_indynxt_season_drop_down',
    sourceType: 'official_api',
    sourceName: 'INDY NXT SeasonDropDown',
    url: seasonDropDownUrl,
    retrievedAt,
    coverage: 'Official event and session ID discovery for INDY NXT result sessions.',
    parser: 'scripts/import-indy-nxt-career.mjs',
    rawArtifactPath: seasonDropDownPath.replace(`${root}/`, ''),
    notes: 'API-first discovery route, preferred over scraping result pages for session IDs.'
  }));
  const sessionsByYear = new Map(
    asArray(seasonDropDown)
      .filter((yearRow) => years.includes(Number(yearRow.Year)))
      .map((yearRow) => [
        Number(yearRow.Year),
        asArray(yearRow.Events).flatMap((event) =>
          asArray(event.Sessions).map((session) => ({
            year: Number(yearRow.Year),
            eventId: event.EventID,
            eventName: event.EventName,
            eventsSessionId: String(session.EventsSessionID),
            sessionName: session.SessionName
          }))
        )
      ])
  );

  const yearDetails = await mapLimit(years, Math.min(concurrency, years.length * 2), async (year) => {
    const yearPointUrl = api(`YearPointSummary?year=${year}&id=${seriesId}`);
    const driverYearUrl = api(`DriverYearDetails?year=${year}&series=${seriesId}&driverID=${bryceDriverOverrideId}`);
    const yearPointPath = join(rawDir, `${year}-year-point-summary.json`);
    const driverYearPath = join(rawDir, `${year}-driver-year-details-bryce.json`);
    // A season the drop-down has just started listing can exist before its
    // standings/driver-history endpoints do. That is a not-yet state, not a
    // failure: record the gap, carry empty payloads, and let the rest of the
    // import proceed. Only the endpoints for THIS year are softened — a
    // network failure on an established season still surfaces as a gap and the
    // downstream reconciliation counts will show the shortfall.
    const [yearPointResult, driverYearResult] = await Promise.all([
      fetchJsonCached(yearPointUrl, yearPointPath).catch((error) => ({ payload: {}, fromCache: false, error })),
      fetchJsonCached(driverYearUrl, driverYearPath).catch((error) => ({ payload: {}, fromCache: false, error }))
    ]);
    for (const [label, result, url] of [
      ['YearPointSummary', yearPointResult, yearPointUrl],
      ['DriverYearDetails', driverYearResult, driverYearUrl]
    ]) {
      if (result.error) {
        importReport.gaps.push({
          year,
          status: 'season_endpoint_unavailable',
          note: `${label} is not published for ${year} yet (${String(result.error.message ?? result.error)}).`,
          url
        });
      }
    }
    const yearPointSummary = yearPointResult.payload;
    const driverYearDetails = driverYearResult.payload;
    importReport[yearPointResult.fromCache ? 'cached' : 'fetched'] += 1;
    importReport[driverYearResult.fromCache ? 'cached' : 'fetched'] += 1;
    importReport.rawArtifacts.push(yearPointPath.replace(`${root}/`, ''), driverYearPath.replace(`${root}/`, ''));

    const yearEvidenceId = `source_indynxt_${year}_year_point_summary`;
    const driverYearEvidenceId = `source_indynxt_${year}_driver_year_details_bryce`;
    return {
      year,
      yearPointUrl,
      driverYearUrl,
      yearPointPath,
      driverYearPath,
      yearEvidenceId,
      driverYearEvidenceId,
      yearPointSummary,
      driverYearDetails
    };
  });

  for (const {
    year,
    yearPointUrl,
    driverYearUrl,
    yearPointPath,
    driverYearPath,
    yearEvidenceId,
    driverYearEvidenceId,
    yearPointSummary,
    driverYearDetails
  } of yearDetails) {
    upsert(sourceEvidenceMap, sourceEvidence({
      id: yearEvidenceId,
      sourceType: 'official_api',
      sourceName: `INDY NXT ${year} YearPointSummary`,
      url: yearPointUrl,
      retrievedAt,
      coverage: `${year} driver standings and EventsSessionsID point rows.`,
      parser: 'scripts/import-indy-nxt-career.mjs',
      rawArtifactPath: yearPointPath.replace(`${root}/`, ''),
      notes: 'Used for season standings and official EventsSessionsID discovery.'
    }));
    upsert(sourceEvidenceMap, sourceEvidence({
      id: driverYearEvidenceId,
      sourceType: 'official_api',
      sourceName: `INDY NXT ${year} DriverYearDetails for Bryce Aron`,
      url: driverYearUrl,
      retrievedAt,
      coverage: `${year} Bryce Aron race-by-race official summary rows.`,
      parser: 'scripts/import-indy-nxt-career.mjs',
      rawArtifactPath: driverYearPath.replace(`${root}/`, ''),
      notes: 'Used as cross-check against EventsSessionDetails records.'
    }));

    const officialSessions = sessionsByYear.get(year) ?? [];
    if (!officialSessions.length) {
      importReport.gaps.push({ year, status: 'missing_session_discovery', note: 'SeasonDropDown returned no sessions for this year.' });
    }
  }

  const officialSessions = years.flatMap((year) => sessionsByYear.get(year) ?? []);
  importReport.maxParallelSessionDetailRequests = Math.min(concurrency, officialSessions.length);
  const sessionDetails = await mapLimit(officialSessions, concurrency, async (discoveredSession) => {
    const year = discoveredSession.year;
    const sessionIdRaw = String(discoveredSession.eventsSessionId);
    const detailsUrl = api(`EventsSessionDetails?id=${sessionIdRaw}`);
    const detailPath = join(rawDir, `${year}-events-session-${sessionIdRaw}.json`);
    const { payload: details, fromCache } = await fetchJsonCached(detailsUrl, detailPath);
    importReport[fromCache ? 'cached' : 'fetched'] += 1;
    importReport.rawArtifacts.push(detailPath.replace(`${root}/`, ''));
    return { year, discoveredSession, sessionIdRaw, detailsUrl, detailPath, details };
  });

  for (const { year, discoveredSession, sessionIdRaw, detailsUrl, detailPath, details } of sessionDetails) {
      const sessionEvidenceId = `source_indynxt_events_session_${sessionIdRaw}`;
      upsert(sourceEvidenceMap, sourceEvidence({
        id: sessionEvidenceId,
        sourceType: 'official_api',
        sourceName: `INDY NXT EventsSessionDetails ${sessionIdRaw}`,
        url: detailsUrl,
        retrievedAt,
        coverage: `${details.EventName ?? 'Unknown event'} ${details.SessionName ?? 'session'} full result records.`,
        parser: 'scripts/import-indy-nxt-career.mjs',
        rawArtifactPath: detailPath.replace(`${root}/`, ''),
        notes: 'Primary row-level source for event/session/result records.'
      }));

      const trackName = trackNameFromEvent(details.EventName ?? discoveredSession.eventName);
      const trackId = `track_${slug(trackName)}`;
      const currentTrack = tracks.get(trackId);
      const keep = (key, fallback = null) => currentTrack?.[key] ?? fallback;
      const keepKnown = (key, fallback = 'unknown') => {
        const value = currentTrack?.[key];
        return value && value !== 'unknown' ? value : fallback;
      };
      upsert(tracks, {
        id: trackId,
        name: trackName,
        canonicalName: keep('canonicalName', trackName),
        country: keep('country', 'United States'),
        region: keep('region'),
        city: keep('city'),
        latitude: keep('latitude'),
        longitude: keep('longitude'),
        timezone: keep('timezone'),
        trackType: keep('trackType', trackTypeLabel(details.TrackType)),
        configuration: keep('configuration'),
        lengthKm: keep('lengthKm'),
        lengthMi: keep('lengthMi'),
        direction: keepKnown('direction'),
        surface: keep('surface'),
        elevationM: keep('elevationM'),
        cornerCount: keep('cornerCount'),
        passingDifficulty: keep('passingDifficulty'),
        brakingSeverity: keep('brakingSeverity'),
        temporary: keep('temporary', trackTypeLabel(details.TrackType) === 'street'),
        altitudeM: keep('altitudeM'),
        aliases: Array.from(new Set([details.EventName, discoveredSession.eventName].filter(Boolean))),
        provenanceRefs: [sessionEvidenceId]
      });

      const eventId = `event_indy_nxt_${year}_${discoveredSession.eventId ?? slug(trackName)}`;
      const currentEvent = events.get(eventId);
      const normalizedEventDates = eventDateSpan(currentEvent, details.SessionDate);
      if (
        currentEvent &&
        (currentEvent.eventStartDate !== normalizedEventDates.eventStartDate ||
          currentEvent.eventEndDate !== normalizedEventDates.eventEndDate)
      ) {
        importReport.gaps.push({
          year,
          eventId,
          status: 'event_date_normalized_from_official_api',
          oldEventStartDate: currentEvent.eventStartDate ?? null,
          oldEventEndDate: currentEvent.eventEndDate ?? null,
          eventStartDate: normalizedEventDates.eventStartDate,
          eventEndDate: normalizedEventDates.eventEndDate,
          sourceField: 'EventsSessionDetails.SessionDate',
          sourceValue: details.SessionDate ?? null,
          sourceEvidenceId: sessionEvidenceId
        });
      }
      upsert(events, {
        id: eventId,
        seriesId: 'series_indy_nxt',
        seasonYear: year,
        name: details.EventName ?? discoveredSession.eventName,
        round: null,
        eventStartDate: normalizedEventDates.eventStartDate,
        eventEndDate: normalizedEventDates.eventEndDate,
        trackId,
        country: 'United States',
        officialEventId: discoveredSession.eventId ? String(discoveredSession.eventId) : null,
        provenanceRefs: ['source_indynxt_season_drop_down', sessionEvidenceId]
      });

      const canonicalSessionId = `session_indy_nxt_${year}_${sessionIdRaw}`;
      const sessionRaceNumber = raceNumberFromName(details.SessionName) ?? raceNumberFromName(discoveredSession.sessionName) ?? raceNumberFromName(details.EventName);
      const canonicalSessionType = sessionType(details.SessionName ?? discoveredSession.sessionName ?? details.SessionType, details.SessionType);
      // Session-window backfills stamp precise local-datetime starts from Race
      // Control feeds/PDFs; the API's date-only SessionDate must never downgrade
      // them (the trackactivity feed is rolling, so past stamps can't be re-derived).
      const existingSessionRow = sessions.get(canonicalSessionId);
      const preservedScheduledStart =
        existingSessionRow?.timePrecision === 'local_datetime' &&
        typeof existingSessionRow.scheduledStart === 'string' &&
        existingSessionRow.scheduledStart.includes('T')
          ? existingSessionRow.scheduledStart
          : null;
      // The API dates a session "3/7/2027". A race or practice no schedule has timed
      // yet keeps that day in ISO form, so it still sorts after earlier sessions and
      // reads as a date; group qualifying keeps the API's own text, as published.
      const officialDate = canonicalSessionType === 'qualifying'
        ? details.SessionDate ?? null
        : normalizeDateOnly(details.SessionDate) ?? details.SessionDate ?? null;
      upsert(sessions, {
        id: canonicalSessionId,
        eventId,
        sessionType: canonicalSessionType,
        sessionName: details.SessionName ?? discoveredSession.sessionName ?? details.EventName,
        raceNumber: sessionRaceNumber,
        scheduledStart: preservedScheduledStart ?? officialDate,
        actualStart: null,
        timezone: null,
        lapsScheduled: null,
        distanceScheduled: null,
        status: 'official',
        officialSessionId: sessionIdRaw,
        weatherObservationRefs: [],
        provenanceRefs: ['source_indynxt_season_drop_down', sessionEvidenceId]
      });
      importReport.sessionsImported += 1;

      for (const report of asArray(details.SessionReports)) {
        const url = reportUrl(report.Url);
        const reportId = `asset_indy_nxt_${year}_${sessionIdRaw}_${slug(report.Name ?? report.ReportType ?? report.DocumentType ?? report.Url ?? 'report')}`;
        upsert(mediaAssets, {
          id: reportId,
          assetType: 'pdf',
          title: report.Name ?? report.ReportType ?? `Session report ${sessionIdRaw}`,
          url,
          rightsStatus: 'link_only',
          publishedAt: details.SessionDate ?? null,
          eventId,
          sessionId: canonicalSessionId,
          driverId: null,
          summary: `Official INDY NXT session report for ${details.EventName ?? discoveredSession.eventName} ${details.SessionName ?? discoveredSession.sessionName}.`,
          quoteText: null,
          raw: {
            documentId: report.DocumentID ?? report.DocumentId ?? null,
            documentType: report.DocumentType ?? report.ReportType ?? null,
            fileType: report.FileType ?? null,
            sortOrder: report.SortOrder ?? null,
            isActive: report.IsActive ?? null,
            modifiedAt: report.ModifiedDate ?? null
          },
          provenanceRefs: [sessionEvidenceId]
        });
        importReport.mediaAssetsImported += 1;
      }

      const records = asArray(details.records).filter((record) => !record.IsDeleted);
      if (records.length) {
        const importedSession = sessions.get(canonicalSessionId);
        const raceControlWindow = importedSession?.raw?.raceControlTrackActivityWindow;
        if (importedSession) {
          delete importedSession.ingestionState;
          if (importedSession.timeSource === 'official_race_control_trackactivity_schedule_only') {
            importedSession.timeSource = 'official_race_control_trackactivity';
          }
          if (raceControlWindow) {
            importedSession.raw = {
              ...(importedSession.raw ?? {}),
              raceControlTrackActivityWindow: {
                ...raceControlWindow,
                resultImported: true,
                resultOfficial: true,
                scheduleOnly: false
              }
            };
          }
          sessions.set(canonicalSessionId, importedSession);
        }
      }
      const fieldSize = records.length;
      const bestLapRankByDriver = new Map(
        records
          .map((record) => ({ driverId: String(record.DriverOverrideID), speed: safeNumber(record.BestSpeed) }))
          .filter((record) => record.speed !== null && record.speed > 0)
          .sort((left, right) => right.speed - left.speed)
          .map((record, index) => [record.driverId, index + 1])
      );

      for (const record of records) {
        const driverName = record.DriverName ?? `${record.FirstName ?? ''} ${record.LastName ?? ''}`.trim();
        const driverId = String(record.DriverOverrideID) === bryceDriverOverrideId ? 'driver_bryce_aron' : `driver_${slug(driverName || record.DriverOverrideID)}`;
        upsert(drivers, {
          id: driverId,
          displayName: driverName || `Driver ${record.DriverOverrideID}`,
          givenName: record.FirstName ?? null,
          familyName: record.LastName ?? null,
          nationality: null,
          hometown: null,
          dateOfBirth: null,
          externalIds: { indynxtDriverId: String(record.DriverOverrideID), indynxtDriversId: String(record.DriversID) },
          provenanceRefs: [sessionEvidenceId]
        });

        const teamName = record.TeamName || 'Unknown Team';
        const teamId = `team_${slug(teamName)}`;
        upsert(teams, {
          id: teamId,
          name: teamName,
          seriesIds: ['series_indy_nxt'],
          country: null,
          officialWebsite: null,
          provenanceRefs: [sessionEvidenceId]
        });

        const carId = `car_indy_nxt_${year}_${slug(teamName)}_${slug(record.CarNumber ?? 'unknown')}`;
        upsert(cars, {
          id: carId,
          seriesId: 'series_indy_nxt',
          seasonYear: year,
          chassis: 'Dallara IL-15',
          engine: 'AER turbocharged engine',
          tireSupplier: 'Firestone',
          class: 'INDY NXT',
          carNumber: String(record.CarNumber ?? ''),
          entrant: teamName,
          teamId,
          liveryNotes: null,
          provenanceRefs: [sessionEvidenceId]
        });

        const finish = safeNumber(record.PositionFinish);
        const resultId = `result_indy_nxt_${year}_${sessionIdRaw}_${driverId}`;
        const resultStatus = statusCategory(record.Status);
        const incidentId = `${statusIncidentPrefix}${year}_${sessionIdRaw}_${driverId}`;
        const incidentRefs = [];
        if (canonicalSessionType === 'race' && officialStatusIncidentTypes.has(resultStatus)) {
          incidentRefs.push(incidentId);
          incidents.push({
            id: incidentId,
            sessionId: canonicalSessionId,
            driverId,
            lapNumber: null,
            incidentType: resultStatus,
            description: `Official INDY NXT result status reported "${record.Status ?? resultStatus}" for ${driverName || driverId}.`,
            outcome: `finish_position_${finish ?? 'unknown'}_laps_${safeNumber(record.LapsComplete) ?? 'unknown'}`,
            otherDriverIds: [],
            raw: {
              source: 'INDY NXT EventsSessionDetails Status field',
              statusRaw: record.Status ?? null,
              carNumber: String(record.CarNumber ?? ''),
              finishPosition: finish,
              lapsCompleted: safeNumber(record.LapsComplete),
              eventsSessionsDetailsId: record.EventsSessionsDetailsID ? String(record.EventsSessionsDetailsID) : null
            },
            confidence: 'official_status_label',
            provenanceRefs: [sessionEvidenceId]
          });
          importReport.officialStatusIncidentsImported += 1;
        }
        upsert(results, {
          id: resultId,
          sessionId: canonicalSessionId,
          driverId,
          teamId,
          carId,
          carNumber: String(record.CarNumber ?? ''),
          class: 'INDY NXT',
          gridPosition: safeNumber(record.PositionStart),
          startPosition: safeNumber(record.PositionStart),
          finishPosition: finish,
          classifiedPosition: finish,
          finishPercentile: finish && fieldSize ? Number(((fieldSize - finish + 1) / fieldSize).toFixed(4)) : null,
          fieldSize,
          lapsCompleted: safeNumber(record.LapsComplete),
          lapsScheduled: null,
          lapsLed: safeNumber(record.LapsLed),
          points: safeNumber(record.PointsEarned),
          status: resultStatus,
          statusRaw: record.Status ?? null,
          totalTime: record.ElapsedTime ?? null,
          gapToLeader: record.Difference ?? null,
          gapToAhead: record.Gap ?? null,
          averageSpeed: safeNumber(record.SpeedAvg),
          bestLapTime: record.BestLapTime ?? null,
          bestLapNumber: safeNumber(record.InLap),
          bestLapRank: bestLapRankByDriver.get(String(record.DriverOverrideID)) ?? null,
          pitStops: safeNumber(record.PitStops),
          penaltyRefs: [],
          incidentRefs,
          sourceResultId: record.EventsSessionsDetailsID ? String(record.EventsSessionsDetailsID) : null,
          raw: {
            driversId: record.DriversID ?? null,
            eventsEntrylistId: record.EventsEntrylistID ?? null,
            timesLed: safeNumber(record.TimesLed),
            lapsDown: safeNumber(record.LapsDown),
            qualLap1: record.QualLap1 ?? null,
            qualLap2: record.QualLap2 ?? null,
            qualLap3: record.QualLap3 ?? null,
            qualLap4: record.QualLap4 ?? null
          },
          provenanceRefs: [sessionEvidenceId]
        });
        importReport.resultsImported += 1;
        if (driverId === 'driver_bryce_aron') importReport.bryceResultsImported += 1;

        if (canonicalSessionType === 'qualifying') {
          upsert(qualifyingResults, {
            id: `qualifying_indy_nxt_${year}_${sessionIdRaw}_${driverId}`,
            sessionId: canonicalSessionId,
            driverId,
            teamId,
            carId,
            position: finish,
            bestLapTime: record.BestLapTime ?? null,
            gapToPole: nullableGap(record.Difference),
            carNumber: String(record.CarNumber ?? ''),
            laps: qualifyingLapsCompleted(record),
            sessionSegment: details.SessionName ?? discoveredSession.sessionName ?? null,
            penaltyApplied: false,
            gridPositionResulting: safeNumber(record.PositionStart),
            raw: {
              carNumber: String(record.CarNumber ?? ''),
              gapToAhead: nullableGap(record.Gap),
              bestLapNumber: safeNumber(record.InLap),
              bestLapSpeedMph: safeNumber(record.BestSpeed),
              bestSpeedFormatted: record.BestSpeedFormatted ?? null,
              officialSessionType: details.SessionType ?? null,
              eventsSessionsDetailsId: record.EventsSessionsDetailsID ? String(record.EventsSessionsDetailsID) : null,
              qualLap1: record.QualLap1 ?? null,
              qualLap2: record.QualLap2 ?? null,
              qualLap3: record.QualLap3 ?? null,
              qualLap4: record.QualLap4 ?? null
            },
            provenanceRefs: [sessionEvidenceId]
          });
          importReport.qualifyingResultsImported += 1;
          if (driverId === 'driver_bryce_aron') importReport.bryceQualifyingResultsImported += 1;
        }
      }
  }

  for (const {
    year,
    yearEvidenceId,
    driverYearEvidenceId,
    yearPointSummary,
    driverYearDetails
  } of yearDetails) {
    const bryceStanding = asArray(yearPointSummary.DriverList).find((driver) => driver.DriverName === 'Bryce Aron');
    const officialRaceSessions = asArray(sessionsByYear.get(year))
      .map((row) => sessions.get(`session_indy_nxt_${year}_${row.eventsSessionId}`))
      .filter((row) => row?.sessionType === 'race');
    const officialRaceSessionIds = new Set(officialRaceSessions.map((row) => row.id));
    const bryceRaceRows = Array.from(results.values())
      .filter((row) => row.driverId === 'driver_bryce_aron' && officialRaceSessionIds.has(row.sessionId))
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    const bryceRowsBySessionId = new Map(bryceRaceRows.map((row) => [row.sessionId, row]));
    const missingBryceResultSessionIds = officialRaceSessions
      .map((row) => row.id)
      .filter((sessionId) => !bryceRowsBySessionId.has(sessionId));
    const historyNameCounts = new Map();
    for (const row of asArray(driverYearDetails.Results)) {
      const key = slug(row.RaceName);
      historyNameCounts.set(key, (historyNameCounts.get(key) ?? 0) + 1);
    }
    const missingFromDriverYearDetails = [];
    for (const session of officialRaceSessions) {
      const event = events.get(session.eventId);
      const key = slug(event?.name);
      const remaining = historyNameCounts.get(key) ?? 0;
      if (remaining > 0) historyNameCounts.set(key, remaining - 1);
      else missingFromDriverYearDetails.push(session.id);
    }
    const standingsRaceSessionIds = asArray(bryceStanding?.Points)
      .map((row) => safeNumber(row.EventsSessionsID))
      .filter((id) => id !== null && id > 0)
      .map((id) => `session_indy_nxt_${year}_${id}`);
    const standingsSessionsMissingResults = standingsRaceSessionIds.filter((sessionId) => !bryceRowsBySessionId.has(sessionId));
    const finishes = bryceRaceRows.map((row) => row.finishPosition).filter((value) => value !== null);
    const reconciliation = {
      year,
      scheduledOfficialRaceSessions: officialRaceSessions.length,
      eventsSessionDetailsBryceRaceRows: bryceRaceRows.length,
      driverYearDetailsRows: asArray(driverYearDetails.Results).length,
      yearPointSummaryRaceSessionIds: standingsRaceSessionIds.length,
      missingBryceResultSessionIds,
      missingFromDriverYearDetails,
      standingsSessionsMissingResults,
      authoritativeSeasonRollup: 'official_schedule_plus_events_session_details',
      driverYearDetailsRole: 'cross_check_only'
    };
    importReport.seasonReconciliation.push(reconciliation);
    if (missingBryceResultSessionIds.length || standingsSessionsMissingResults.length) {
      importReport.gaps.push({
        year,
        status: 'official_race_reconciliation_incomplete',
        ...reconciliation
      });
    }
    if (missingFromDriverYearDetails.length) {
      importReport.gaps.push({
        year,
        status: 'driver_year_details_incomplete',
        missingSessionIds: missingFromDriverYearDetails,
        note: 'DriverYearDetails is retained as a cross-check and does not control season starts or race-derived rollups.'
      });
    }
    upsert(seasons, {
      id: `season_indy_nxt_${year}_bryce_aron`,
      year,
      seriesId: 'series_indy_nxt',
      driverId: 'driver_bryce_aron',
      teamIds: Array.from(new Set(bryceRaceRows.map((row) => row.teamId).filter(Boolean))),
      carIds: Array.from(new Set(bryceRaceRows.map((row) => row.carId).filter(Boolean))),
      championshipPosition: safeNumber(bryceStanding?.OverallPosition),
      points: safeNumber(bryceStanding?.TotalPoints),
      starts: bryceRaceRows.length,
      wins: bryceRaceRows.filter((row) => row.finishPosition === 1).length,
      poles: safeNumber(bryceStanding?.TotalPoles),
      podiums: bryceRaceRows.filter((row) => row.finishPosition !== null && row.finishPosition <= 3).length,
      top5: bryceRaceRows.filter((row) => row.finishPosition !== null && row.finishPosition <= 5).length,
      top10: bryceRaceRows.filter((row) => row.finishPosition !== null && row.finishPosition <= 10).length,
      dnfs: bryceRaceRows.filter((row) => row.status !== 'running').length,
      bestFinish: finishes.length ? Math.min(...finishes) : safeNumber(bryceStanding?.BestFinish),
      raw: {
        reconciliation
      },
      provenanceRefs: [
        yearEvidenceId,
        driverYearEvidenceId,
        ...officialRaceSessions.flatMap((session) => asArray(session.provenanceRefs).filter((ref) => ref.startsWith('source_indynxt_events_session_')))
      ]
    });
  }

  const imsaImported = series.has('series_imsa_weathertech');
  const remainingCareerGap = {
    id: imsaImported ? 'gap_remaining_career_rows_after_imsa' : 'gap_remaining_non_indy_nxt_career_rows',
    scope: 'career_dataset',
    status: 'open',
    description: imsaImported
      ? 'Later source families, karting race-by-race records, media narrative beyond imported Team USA 2020 context and structured Team USA/Badger Kart Club milestone and record facts, non-official ambient weather enrichment, session-window precision, and track metadata for future imported tracks remain open.'
      : 'IMSA, later open-wheel and early-career source families, karting, media narrative, weather enrichment, session-window precision, and track metadata for future imported tracks remain open.'
  };
  const currentGaps = asArray(existing.gaps).filter(
    (gap) =>
      ![
        'gap_initial_dataset_unpopulated',
        'gap_indy_nxt_qualifying_lap_reports',
        'gap_non_indy_nxt_career_rows',
        'gap_remaining_non_indy_nxt_career_rows',
        'gap_remaining_career_rows_after_imsa'
      ].includes(gap.id)
  );
  const dataset = {
    schemaVersion: 'bryce-career.v1',
    updatedAt: retrievedAt,
    drivers: Array.from(drivers.values()).sort((a, b) => a.id.localeCompare(b.id)),
    series: Array.from(series.values()).sort((a, b) => a.id.localeCompare(b.id)),
    teams: Array.from(teams.values()).sort((a, b) => a.id.localeCompare(b.id)),
    cars: Array.from(cars.values()).sort((a, b) => a.id.localeCompare(b.id)),
    tracks: Array.from(tracks.values()).sort((a, b) => a.id.localeCompare(b.id)),
    seasons: Array.from(seasons.values()).sort((a, b) => a.id.localeCompare(b.id)),
    events: Array.from(events.values()).sort((a, b) => a.id.localeCompare(b.id)),
    sessions: Array.from(sessions.values()).sort((a, b) => a.id.localeCompare(b.id)),
    results: Array.from(results.values()).sort((a, b) => a.id.localeCompare(b.id)),
    qualifyingResults: Array.from(qualifyingResults.values()).sort((a, b) => a.id.localeCompare(b.id)),
    lapSamples: asArray(existing.lapSamples),
    racecraftEvents: asArray(existing.racecraftEvents),
    penalties: asArray(existing.penalties),
    incidents: incidents.sort((a, b) => a.id.localeCompare(b.id)),
    weatherObservations: asArray(existing.weatherObservations),
    mediaAssets: Array.from(mediaAssets.values()).sort((a, b) => a.id.localeCompare(b.id)),
    broadcastRoutes: asArray(existing.broadcastRoutes),
    notificationRules: asArray(existing.notificationRules),
    notificationEvents: asArray(existing.notificationEvents),
    derivedMetrics: asArray(existing.derivedMetrics),
    sourceEvidence: Array.from(sourceEvidenceMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
    gaps: [
      ...currentGaps,
      {
        id: 'gap_indy_nxt_qualifying_lap_reports',
        scope: 'indy_nxt_official',
        status: 'open',
        description: indyNxtReportDetailGapDescription
      },
      remainingCareerGap
    ]
  };

  await writeFile(datasetPath, `${JSON.stringify(dataset, null, 2)}\n`);
  await writeFile(reportPath, `${JSON.stringify(importReport, null, 2)}\n`);
  console.log(JSON.stringify({
    wrote: datasetPath,
    report: reportPath,
    counts: {
      drivers: dataset.drivers.length,
      teams: dataset.teams.length,
      cars: dataset.cars.length,
      tracks: dataset.tracks.length,
      seasons: dataset.seasons.length,
      events: dataset.events.length,
      sessions: dataset.sessions.length,
      results: dataset.results.length,
      qualifyingResults: dataset.qualifyingResults.length,
      sourceEvidence: dataset.sourceEvidence.length
    },
    importReport
  }, null, 2));
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
