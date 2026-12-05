// Radar rain over every INDY NXT circuit for the 2024-2026 minute weather files: each two-minute NOAA MRMS PrecipRate
// scan over each file's minutes, read straight from the public archive (AWS Open Data, `noaa-mrms-pds`, anonymous
// HTTPS) and reduced in memory to the track's footprint cells (data/weather/mrms-track-footprints.json) and its
// airports' cells. No GRIB file is written to disk: each is fetched, hashed, decoded and dropped.
//
// What is kept is git-ignored, beside the minute builder's other raw downloads, so the minute files can be rebuilt
// offline (scripts/build-weather-radar.mjs):
//   data/career/raw/weather/mrms-preciprate/<trackId>/<YYYY-MM-DD>.json
//     { schema, trackId, day, cells: [[row, col], …], airports: { KBNA: [row, col] }, listing: { url, retrievedAt, keys },
//       scans: { "<ISO minute>Z": { key, bytes, sha256, retrievedAt, values: [mm/h or code per cell], airports: { KBNA: v } } },
//       absent: ["<ISO minute>Z", …] }   // scans the archive's listing for that day does not have
//
//   node scripts/backfill-mrms-radar.mjs --estimate     list the archive, count the scans and bytes needed, fetch nothing
//   node scripts/backfill-mrms-radar.mjs                fetch what is not yet extracted (resumable)
//   options: --concurrency=8 (at most 8), --min-free-gb=40 (stop when the disk has less), --session=<id> (one file),
//            --limit=<n> (stop after n scans)
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MRMS_BUCKET, MRMS_SCAN_MINUTES, mrmsKey, mrmsKeyTime, mrmsListUrl, readMrmsCells, sha256Hex } from './lib/mrms.mjs';
import { WEATHER_MINUTE_DIR } from './lib/weather-minute.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const RADAR_RAW_DIR = join(root, 'data/career/raw/weather/mrms-preciprate');
const footprintsPath = join(root, 'data/weather/mrms-track-footprints.json');
const arg = (name, fallback = null) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const ESTIMATE = process.argv.includes('--estimate');
const CONCURRENCY = Math.min(8, Math.max(1, Number(arg('concurrency', 8))));
const MIN_FREE_GB = Number(arg('min-free-gb', 40));
const ONLY = arg('session');
const LIMIT = arg('limit') ? Number(arg('limit')) : Infinity;
const STEP_MS = MRMS_SCAN_MINUTES * 60000;
const UA = { 'user-agent': 'brycecast-weather-radar (research; https://github.com/riddlejack/brycecast)' };

const freeGb = () => {
  const s = statfsSync(root);
  return (s.bavail * s.bsize) / 1e9;
};
const iso = (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const writeJsonAtomic = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`);
  renameSync(`${path}.tmp`, path);
};

const fetchRetry = async (url, kind = 'buffer') => {
  let last;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return { status: 404 };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: res.status, body: kind === 'text' ? await res.text() : Buffer.from(await res.arrayBuffer()) };
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw new Error(`${url}: ${last?.message ?? last}`);
};

/** Every key and size the archive lists for one UTC day. */
const listDay = async (day) => {
  const ymd = day.replaceAll('-', '');
  const keys = new Map();
  let after = null;
  const url = mrmsListUrl(ymd);
  for (;;) {
    const { body } = await fetchRetry(mrmsListUrl(ymd, after), 'text');
    for (const m of body.matchAll(/<Key>([^<]+)<\/Key>.*?<Size>(\d+)<\/Size>/gs)) keys.set(m[1], Number(m[2]));
    if (!/<IsTruncated>true<\/IsTruncated>/.test(body)) break;
    after = [...keys.keys()].at(-1);
  }
  return { url, retrievedAt: new Date().toISOString(), keys };
};

/** The scans each track-day needs: every even minute from the first minute of a file to two minutes past its last. */
export const scansNeeded = (files) => {
  const need = new Map(); // `${trackId}|${day}` -> Set(ms)
  for (const f of files) {
    const first = Date.parse(f.minutes[0].t);
    const last = Date.parse(f.minutes.at(-1).t);
    for (let ms = first - (first % STEP_MS); ms <= last - (last % STEP_MS) + STEP_MS; ms += STEP_MS) {
      const k = `${f.trackId}|${dayOf(ms)}`;
      if (!need.has(k)) need.set(k, new Set());
      need.get(k).add(ms);
    }
  }
  return need;
};

const main = async () => {
  const footprints = JSON.parse(readFileSync(footprintsPath, 'utf8'));
  const venueOf = new Map(footprints.venues.map((v) => [v.trackId, v]));
  const dir = join(root, WEATHER_MINUTE_DIR);
  const files = readdirSync(dir)
    .filter((n) => n.startsWith('session_') && n.endsWith('.json') && (!ONLY || n === `${ONLY}.json`))
    .map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')));
  for (const f of files) if (!venueOf.has(f.trackId)) throw new Error(`${f.sessionId}: no footprint for ${f.trackId}`);
  const need = scansNeeded(files);
  const days = [...new Set([...need.keys()].map((k) => k.split('|')[1]))].sort();
  console.log(`${files.length} files, ${need.size} track-days, ${days.length} UTC days, ${[...need.values()].reduce((a, s) => a + s.size, 0)} scans; disk free ${freeGb().toFixed(1)} GB`);

  const listings = new Map();
  let i = 0;
  const listQueue = [...days];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (listQueue.length) {
        const day = listQueue.shift();
        listings.set(day, await listDay(day));
        i += 1;
        if (i % 20 === 0) console.log(`listed ${i}/${days.length} days`);
      }
    })
  );

  // what is still to fetch, and its bytes
  const jobs = [];
  let neededBytes = 0;
  let neededScans = 0;
  let absentScans = 0;
  const state = new Map(); // track-day -> extract object
  for (const [k, set] of [...need.entries()].sort()) {
    const [trackId, day] = k.split('|');
    const v = venueOf.get(trackId);
    const cells = v.cells.map((c) => [c.row, c.col]);
    const airports = Object.fromEntries(v.airports.map((a) => [a.id, [a.row, a.col]]));
    const path = join(RADAR_RAW_DIR, trackId, `${day}.json`);
    let ex = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (ex && (JSON.stringify(ex.cells) !== JSON.stringify(cells) || JSON.stringify(ex.airports) !== JSON.stringify(airports))) ex = null; // footprint changed: extract again
    const listing = listings.get(day);
    ex = ex ?? { schema: 'brycecast.mrms-extract.v1', product: 'MRMS CONUS PrecipRate_00.00 (mm/h; -3 no coverage, -1 missing)', trackId, day, cells, airports, scans: {}, absent: [] };
    ex.listing = { url: listing.url, retrievedAt: listing.retrievedAt, keys: listing.keys.size };
    ex.absent = [];
    state.set(k, { path, ex, cells, airports, pending: 0 });
    for (const ms of [...set].sort((a, b) => a - b)) {
      const key = mrmsKey(ms);
      neededScans += 1;
      if (!listing.keys.has(key)) {
        ex.absent.push(iso(ms));
        absentScans += 1;
        continue;
      }
      neededBytes += listing.keys.get(key);
      if (ex.scans[iso(ms)]?.sha256) continue;
      jobs.push({ k, ms, key, bytes: listing.keys.get(key) });
      state.get(k).pending += 1;
    }
    ex.absent.sort();
  }
  const toFetch = jobs.reduce((a, j) => a + j.bytes, 0);
  console.log(`needed: ${neededScans} scans (${absentScans} not in the archive), ${(neededBytes / 1e9).toFixed(2)} GB; still to fetch: ${jobs.length} scans, ${(toFetch / 1e9).toFixed(2)} GB`);
  if (ESTIMATE) return;

  // write the absent lists and listings even when nothing is left to fetch
  for (const s of state.values()) if (!s.pending) writeJsonAtomic(s.path, s.ex);
  let done = 0;
  let bytes = 0;
  let failed = 0;
  let stop = null;
  const t0 = Date.now();
  const queue = jobs.slice(0, Number.isFinite(LIMIT) ? LIMIT : jobs.length);
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length && !stop) {
        const job = queue.shift();
        const s = state.get(job.k);
        try {
          const { status, body } = await fetchRetry(`${MRMS_BUCKET}/${job.key}`);
          if (status === 404) {
            s.ex.absent.push(iso(job.ms));
          } else {
            const cells = [...s.cells, ...Object.values(s.airports)].map(([row, col]) => ({ row, col }));
            const r = readMrmsCells(body, cells);
            if (r.refTimeMs !== job.ms || mrmsKeyTime(job.key) !== job.ms) throw new Error(`${job.key}: reference time ${new Date(r.refTimeMs).toISOString()}`);
            const n = s.cells.length;
            s.ex.scans[iso(job.ms)] = {
              key: job.key,
              bytes: body.length,
              sha256: sha256Hex(body),
              retrievedAt: new Date().toISOString(),
              values: r.values.slice(0, n),
              airports: Object.fromEntries(Object.keys(s.airports).map((id, j) => [id, r.values[n + j]]))
            };
            bytes += body.length;
          }
        } catch (err) {
          failed += 1;
          console.error(`failed ${job.key}: ${err.message}`);
        }
        s.pending -= 1;
        done += 1;
        if (s.pending === 0) writeJsonAtomic(s.path, s.ex);
        if (done % 250 === 0) {
          const free = freeGb();
          const rate = bytes / ((Date.now() - t0) / 1000) / 1e6;
          console.log(`${done}/${jobs.length} scans, ${(bytes / 1e9).toFixed(2)} GB, ${rate.toFixed(1)} MB/s, ${failed} failed, disk free ${free.toFixed(1)} GB`);
          if (free < MIN_FREE_GB) stop = `disk free ${free.toFixed(1)} GB is under ${MIN_FREE_GB} GB`;
        }
      }
    })
  );
  for (const s of state.values()) if (s.pending !== 0 || stop) writeJsonAtomic(s.path, s.ex);
  console.log(`done: ${done} scans fetched, ${(bytes / 1e9).toFixed(2)} GB transferred, ${failed} failed, ${((Date.now() - t0) / 60000).toFixed(1)} min${stop ? `; STOPPED: ${stop}` : ''}`);
  if (stop || failed) process.exitCode = 1;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
