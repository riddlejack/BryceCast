// Radar rain in the minute weather files (docs/data/WEATHER_MINUTE_FORMAT.md, source `radar_mrms`): NOAA MRMS
// PrecipRate over each circuit's footprint (data/weather/mrms-track-footprints.json), every two minutes.
//
// Three producers use this module, so a minute's radar value is decided one way everywhere:
//   - scripts/build-weather-radar.mjs and scripts/build-weather-minute.mjs, the 2024-2026 files, from the extracts
//     scripts/backfill-mrms-radar.mjs saved (data/career/raw/weather/mrms-preciprate/, git-ignored);
//   - the live recorder (scripts/lib/weather-recorder.mjs), from the newest scans while a session runs;
//   - the post-race job (scripts/lib/weather-minute-final.mjs), from the archived scans after it.
// The rule (radarScanForMinute in scripts/lib/weather-minute.mjs): a minute takes the scan nearest its middle,
// within 90 seconds, that has a value; a minute with none keeps the airport or HRRR value, and the airport or HRRR
// value is kept beside every radar minute (precipFallbackMm, precipFallbackSrc), which the wet or dry call reads.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MRMS_BUCKET, footprintFigures, mrmsKey, readMrmsCells, sha256Hex } from './mrms.mjs';
import { RADAR_SCAN_MIN, RADAR_SRC, minuteMs, radarScanForMinute } from './weather-minute.mjs';

export const FOOTPRINTS_FILE = 'data/weather/mrms-track-footprints.json';
export const RADAR_RAW_REL = 'data/career/raw/weather/mrms-preciprate';
export const RADAR_PRODUCT = 'MRMS CONUS PrecipRate_00.00';
const STEP_MS = RADAR_SCAN_MIN * 60000;
const isoMin = (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const r2 = (v) => Math.round(v * 100) / 100;

export const readFootprints = (root) => JSON.parse(readFileSync(join(root, FOOTPRINTS_FILE), 'utf8'));
export const footprintFor = (footprints, trackId) => footprints.venues.find((v) => v.trackId === trackId) ?? null;

/** Every scan time (UTC ms) a file's minutes can draw on: even minutes from its first minute to two past its last. */
export const scanTimesFor = (firstMs, lastMs) => {
  const out = [];
  for (let ms = firstMs - (firstMs % STEP_MS); ms <= lastMs - (lastMs % STEP_MS) + STEP_MS; ms += STEP_MS) out.push(ms);
  return out;
};

/** One scan's figures over a footprint from its cell values (mm/h or the product's codes). */
export const scanFigures = (t, values) => {
  const f = footprintFigures(values);
  return { t, meanMmH: f.meanMmH, maxMmH: f.maxMmH, cells: f.cells, status: f.status };
};
export const absentScan = (t) => ({ t, meanMmH: null, maxMmH: null, cells: 0, status: 'absent' });

/* ---------------------------------------------------------------- the saved extracts (2024-2026, post-race) */

export const extractPath = (root, trackId, day) => join(root, RADAR_RAW_REL, trackId, `${day}.json`);

/** The scans of a track over [firstMs, lastMs] from the saved extracts, with the extract files they came from.
 *  `missing` lists scan times no extract holds or names absent (the backfill has not covered them). */
export const scansFromExtracts = (root, footprint, firstMs, lastMs) => {
  const times = scanTimesFor(firstMs, lastMs);
  const cells = JSON.stringify(footprint.cells.map((c) => [c.row, c.col]));
  const byDay = new Map();
  const files = [];
  const extractOf = (day) => {
    if (!byDay.has(day)) {
      const path = extractPath(root, footprint.trackId, day);
      let ex = null;
      if (existsSync(path)) {
        const buf = readFileSync(path);
        ex = JSON.parse(buf.toString('utf8'));
        if (JSON.stringify(ex.cells) !== cells) throw new Error(`${path}: extracted for other cells than the footprint; run scripts/backfill-mrms-radar.mjs`);
        files.push({ path: `${RADAR_RAW_REL}/${footprint.trackId}/${day}.json`, sha256: sha256Hex(buf) });
      }
      byDay.set(day, ex);
    }
    return byDay.get(day);
  };
  const scans = [];
  const missing = [];
  for (const ms of times) {
    const t = isoMin(ms);
    const ex = extractOf(dayOf(ms));
    const hit = ex?.scans?.[t];
    if (hit) scans.push(scanFigures(t, hit.values));
    else if (ex?.absent?.includes(t)) scans.push(absentScan(t));
    else missing.push(t);
  }
  return { scans, missing, files };
};

/** Write a track-day's extract (the backfill's layout), merging into what is there. */
export const saveExtractScans = (root, footprint, entries) => {
  const byDay = new Map();
  for (const e of entries) {
    const day = dayOf(minuteMs(e.t));
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(e);
  }
  const written = [];
  for (const [day, list] of byDay) {
    const path = extractPath(root, footprint.trackId, day);
    const cells = footprint.cells.map((c) => [c.row, c.col]);
    const airports = Object.fromEntries((footprint.airports ?? []).map((a) => [a.id, [a.row, a.col]]));
    let ex = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (ex && JSON.stringify(ex.cells) !== JSON.stringify(cells)) ex = null;
    ex = ex ?? { schema: 'brycecast.mrms-extract.v1', product: `${RADAR_PRODUCT} (mm/h; -3 no coverage, -1 missing)`, trackId: footprint.trackId, day, cells, airports, scans: {}, absent: [] };
    for (const e of list) {
      if (e.absent) {
        if (!ex.absent.includes(e.t)) ex.absent.push(e.t);
      } else {
        ex.scans[e.t] = { key: e.key, bytes: e.bytes, sha256: e.sha256, retrievedAt: e.retrievedAt, values: e.values, airports: e.airports ?? {} };
        ex.absent = ex.absent.filter((t) => t !== e.t);
      }
    }
    ex.absent.sort();
    ex.scans = Object.fromEntries(Object.entries(ex.scans).sort(([a], [b]) => a.localeCompare(b)));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(ex)}\n`);
    renameSync(`${path}.tmp`, path);
    written.push(path);
  }
  return written;
};

/* ---------------------------------------------------------------- fetching scans (live, post-race) */

/**
 * Fetch one scan from the archive bucket and read the footprint's and the airports' cells. Returns
 * `{ t, key, bytes, sha256, values, airports, retrievedAt }`, `{ t, key, absent: true }` on 404, or throws.
 * `fetchBytes(url)` -> { ok, status, body: Buffer } is injectable for tests.
 */
export const fetchScan = async ({ footprint, ms, fetchBytes = defaultFetchBytes, nowMs = Date.now }) => {
  const key = mrmsKey(ms);
  const res = await fetchBytes(`${MRMS_BUCKET}/${key}`);
  if (res.status === 404 || res.status === 403) return { t: isoMin(ms), key, absent: true };
  if (!res.ok || !res.body) throw new Error(`${key}: ${res.error ?? `HTTP ${res.status}`}`);
  const cells = footprint.cells.map((c) => ({ row: c.row, col: c.col }));
  const airports = footprint.airports ?? [];
  const r = readMrmsCells(res.body, [...cells, ...airports.map((a) => ({ row: a.row, col: a.col }))]);
  if (r.refTimeMs !== ms) throw new Error(`${key}: reference time ${new Date(r.refTimeMs).toISOString()}`);
  return {
    t: isoMin(ms),
    key,
    bytes: res.body.length,
    sha256: sha256Hex(res.body),
    retrievedAt: new Date(nowMs()).toISOString(),
    values: r.values.slice(0, cells.length),
    airports: Object.fromEntries(airports.map((a, i) => [a.id, r.values[cells.length + i]]))
  };
};

export const defaultFetchBytes = async (url) => {
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'BryceCast session weather (non-commercial fan site)' }, signal: AbortSignal.timeout(60000) });
    if (!res.ok) return { ok: false, status: res.status, body: null, error: `HTTP ${res.status}` };
    return { ok: true, status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  } catch (error) {
    return { ok: false, status: null, body: null, error: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? error) };
  }
};

/** Fetch many scans, at most `concurrency` at a time; failures are returned, never thrown. */
export const fetchScans = async ({ footprint, times, fetchBytes = defaultFetchBytes, concurrency = 8, nowMs = Date.now }) => {
  const queue = [...times];
  const got = [];
  const failed = [];
  await Promise.all(
    Array.from({ length: Math.min(8, Math.max(1, concurrency)) }, async () => {
      while (queue.length) {
        const ms = queue.shift();
        try {
          got.push(await fetchScan({ footprint, ms, fetchBytes, nowMs }));
        } catch (error) {
          failed.push({ t: isoMin(ms), error: String(error?.message ?? error) });
        }
      }
    })
  );
  got.sort((a, b) => a.t.localeCompare(b.t));
  return { got, failed };
};

/* ---------------------------------------------------------------- scans the recorder archived (2027 on) */

/** The recorder archive's endpoint for a track's radar scans: each payload is one scan entry as JSON (never GRIB). */
export const radarEndpoint = (trackId) => `mrms_preciprate:${trackId}`;

/** A fetched scan entry (fetchScan's shape) as a file's scan. */
export const scanOfEntry = (entry) => (entry.absent ? absentScan(entry.t) : scanFigures(entry.t, entry.values));

/** Scan entries (any order, possibly repeated) as the sorted scans of a file, the last entry for a time winning. */
export const scansOfEntries = (entries) => {
  const byT = new Map();
  for (const e of entries) byT.set(e.t, e);
  return [...byT.keys()].sort().map((t) => scanOfEntry(byT.get(t)));
};

/** The scan entries a recorder archive holds for a track (optionally one venue weekend's), by time. */
export const recordedScanEntries = (archive, trackId, venueKey = null) => {
  const byT = new Map();
  for (const payload of archive.payloadsFor({ endpointId: radarEndpoint(trackId), ...(venueKey ? { venueKey } : {}) })) {
    try {
      const e = JSON.parse(payload.text);
      if (e && typeof e.t === 'string') byT.set(e.t, e);
    } catch {
      /* a payload that is not an entry is skipped */
    }
  }
  return byT;
};

/* ---------------------------------------------------------------- minutes */

const RADAR_KEYS = ['radarMmH', 'radarMaxMmH', 'precipFallbackMm', 'precipFallbackSrc'];

/** A minute as it was before any radar: its airport or HRRR precipitation back in place. */
export const stripRadarMinute = (m) => {
  if (m.precipSrc !== RADAR_SRC && !RADAR_KEYS.some((k) => k in m)) return m;
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (RADAR_KEYS.includes(k)) continue;
    if (k === 'precipMm') out.precipMm = m.precipSrc === RADAR_SRC ? m.precipFallbackMm ?? null : v;
    else if (k === 'precipSrc') out.precipSrc = m.precipSrc === RADAR_SRC ? m.precipFallbackSrc ?? null : v;
    else out[k] = v;
  }
  return out;
};

/**
 * The minutes with radar rain wherever a scan covers them (radarScanForMinute), the airport or HRRR value kept beside
 * it. The radar fields follow precipSrc in each row. Idempotent: radar already present is stripped first.
 */
export const applyRadarToMinutes = (minutes, scans) => {
  const byMs = new Map(scans.map((s) => [minuteMs(s.t), s]));
  return minutes.map((raw) => {
    const m = stripRadarMinute(raw);
    const scan = radarScanForMinute(byMs, minuteMs(m.t));
    if (!scan) return m;
    const out = {};
    for (const [k, v] of Object.entries(m)) {
      if (k === 'precipMm') out.precipMm = Math.round((scan.meanMmH / 60) * 1000) / 1000;
      else if (k === 'precipSrc') {
        out.precipSrc = RADAR_SRC;
        out.radarMmH = scan.meanMmH;
        out.radarMaxMmH = scan.maxMmH;
        out.precipFallbackMm = m.precipMm ?? null;
        out.precipFallbackSrc = m.precipMm == null ? null : m.precipSrc ?? null;
      } else out[k] = v;
    }
    return out;
  });
};

/** The file's `radar` block: the footprint and every scan the minutes could draw on, with the inputs behind them. */
export const radarBlock = ({ footprint, scans, inputs = null }) => ({
  source: RADAR_SRC,
  product: RADAR_PRODUCT,
  footprint: { file: FOOTPRINTS_FILE, cells: footprint.cells.map((c) => [c.row, c.col]), lengthM: footprint.lengthM },
  scanMinutes: RADAR_SCAN_MIN,
  scans,
  ...(inputs ? { inputs } : {})
});

/** Totals for a report line. */
export const radarCounts = (minutes) => {
  const radar = minutes.filter((m) => m.precipSrc === RADAR_SRC);
  return { minutes: minutes.length, radar: radar.length, changed: radar.length, wetMinutes: radar.filter((m) => m.radarMmH >= 0.1).length, mm: r2(radar.reduce((s, m) => s + m.radarMmH / 60, 0)) };
};

/**
 * A finished minute file with its radar rain, from scans already in hand: the minutes, the summary (recomputed), the
 * sources and the `radar` block. The wet or dry call is not touched; it is recomputed from the minutes' airport and
 * HRRR values and must come out the same, or this throws.
 */
export const withRadar = ({ file, footprint, scans, inputs = null, summarize, wetDryOf, sourcesTable }) => {
  const minutes = applyRadarToMinutes(file.minutes, scans);
  const wd = file.wetDry;
  const again = wetDryOf({ minutes, window: file.window, seriesReport: wd.source === 'series_report' ? { conditionRaw: wd.seriesReport?.conditionRaw ?? wd.call } : null, modelMm: wd.modelMm ?? null });
  for (const k of ['call', 'source', 'mm', 'rainMinutes', 'words']) {
    if (wd.source !== 'series_report' && (again[k] ?? null) !== (wd[k] ?? null)) throw new Error(`${file.sessionId}: the radar would move wetDry.${k} from ${wd[k]} to ${again[k]}`);
  }
  const used = new Set(file.sources.map((s) => s.id));
  if (minutes.some((m) => m.precipSrc === RADAR_SRC)) used.add(RADAR_SRC);
  for (const m of minutes) if (m.precipFallbackSrc) used.add(m.precipFallbackSrc);
  const order = Object.keys(sourcesTable);
  const sources = [...used].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((id) => file.sources.find((s) => s.id === id) ?? { id, ...sourcesTable[id] });
  const out = {};
  for (const [k, v] of Object.entries(file)) {
    if (k === 'radar') continue;
    if (k === 'minutes') {
      out.radar = radarBlock({ footprint, scans, inputs });
      out.minutes = minutes;
    } else if (k === 'summary') out.summary = summarize({ minutes, wetDry: wd });
    else if (k === 'sources') out.sources = sources;
    else out[k] = v;
  }
  return out;
};
