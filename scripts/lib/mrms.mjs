// NOAA MRMS (Multi-Radar Multi-Sensor) PrecipRate: a radar rain rate every two minutes on a 0.01 degree grid over the
// lower 48 and southern Canada. Public domain; the archive is the public AWS Open Data bucket `noaa-mrms-pds`
// (anonymous HTTPS), the realtime feed the same bucket's newest key or https://mrms.ncep.noaa.gov/data/2D/PrecipRate/.
//
// This module reads one scan without any native tool: a GRIB2 file (edition 2) whose data section is a PNG image
// (Data Representation Template 5.41), decoded with node:zlib alone, keeping only the grid cells asked for. The
// product table (https://nssl.noaa.gov/projects/mrms/operational/tables.php, MRMS v12.2): PrecipRate is discipline
// 209, category 6, parameter 1, mm/hr, missing -1, no coverage -3. A scan's values are (R + X * 2^E) / 10^D with
// R = -30, E = 0, D = 1 in every file read so far, so the codes -3 and -1 are X = 0 and X = 20 and the rate's step is
// 0.1 mm/h. Nothing here assumes those constants: they are read from each file.
//
// Used by scripts/backfill-mrms-radar.mjs (the 2024-2026 archive), scripts/build-mrms-footprints.mjs (the grid) and
// the live recorder and the post-race job, through scripts/lib/weather-radar.mjs.
import { createHash } from 'node:crypto';
import { gunzipSync, inflateSync, constants as zc } from 'node:zlib';

export const MRMS_BUCKET = 'https://noaa-mrms-pds.s3.amazonaws.com';
export const MRMS_PRODUCT = 'PrecipRate_00.00';
export const MRMS_PREFIX = `CONUS/${MRMS_PRODUCT}`;
export const MRMS_REALTIME = 'https://mrms.ncep.noaa.gov/data/2D/PrecipRate';
/** The product's codes: a cell the radars could not see, and a cell with no value. */
export const MRMS_NO_COVERAGE = -3;
export const MRMS_MISSING = -1;
/** PrecipRate's identity in the GRIB2 file (discipline 209 is MRMS's local table). */
export const MRMS_PRECIPRATE_ID = { discipline: 209, category: 6, number: 1 };
/** The CONUS 0.01 degree grid every scan is on (checked against each file's grid section). */
export const MRMS_CONUS_GRID = { ni: 7000, nj: 3500, la1: 54.995, lo1: -129.995, di: 0.01, dj: 0.01 };
export const MRMS_SCAN_MINUTES = 2;

/** The archive key of the scan at a UTC time (seconds 00, even minutes). */
export const mrmsKey = (ms) => {
  const iso = new Date(ms).toISOString();
  const day = iso.slice(0, 10).replaceAll('-', '');
  const hms = iso.slice(11, 19).replaceAll(':', '');
  return `${MRMS_PREFIX}/${day}/MRMS_${MRMS_PRODUCT}_${day}-${hms}.grib2.gz`;
};
/** A key's scan time (UTC ms), or null. */
export const mrmsKeyTime = (key) => {
  const m = /_(\d{8})-(\d{6})\.grib2(\.gz)?$/.exec(key);
  if (!m) return null;
  const [d, t] = [m[1], m[2]];
  return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
};
export const mrmsListUrl = (dayYmd, startAfter = null) =>
  `${MRMS_BUCKET}/?list-type=2&prefix=${encodeURIComponent(`${MRMS_PREFIX}/${dayYmd}/`)}${startAfter ? `&start-after=${encodeURIComponent(startAfter)}` : ''}`;

/** The grid cell (row from the north edge, column from the west) holding a point, or null outside the grid. */
export const cellOf = (lat, lon, grid = MRMS_CONUS_GRID) => {
  const row = Math.round((grid.la1 - lat) / grid.dj);
  const col = Math.round((lon - grid.lo1) / grid.di);
  if (row < 0 || row >= grid.nj || col < 0 || col >= grid.ni) return null;
  return { row, col };
};
/** A cell's centre. */
export const cellCentre = ({ row, col }, grid = MRMS_CONUS_GRID) => ({
  lat: Math.round((grid.la1 - row * grid.dj) * 1000) / 1000,
  lon: Math.round((grid.lo1 + col * grid.di) * 1000) / 1000
});

/* ---------------------------------------------------------------- GRIB2 */

const lon180 = (deg) => (deg > 180 ? deg - 360 : deg);
/** A GRIB2 sign-magnitude integer (the top bit is the sign), as the grid template stores latitudes. */
const signMag32 = (buf, at) => {
  const v = buf.readUInt32BE(at);
  return v & 0x80000000 ? -(v & 0x7fffffff) : v;
};

/**
 * The sections of one GRIB2 message (MRMS files hold one): reference time, grid (template 3.0, a regular lat/lon
 * grid), product identity, data representation (5.0 simple packing or 5.41 PNG) and the data section's bytes.
 */
export const parseGrib2 = (buf) => {
  if (buf.length < 16 || buf.toString('latin1', 0, 4) !== 'GRIB') throw new Error('not a GRIB file');
  const edition = buf[7];
  if (edition !== 2) throw new Error(`GRIB edition ${edition}, not 2`);
  const out = { discipline: buf[6], length: Number(buf.readBigUInt64BE(8)) };
  let p = 16;
  while (p + 4 <= buf.length) {
    if (buf.toString('latin1', p, p + 4) === '7777') return out;
    const len = buf.readUInt32BE(p);
    const num = buf[p + 4];
    if (len < 5 || p + len > buf.length) throw new Error(`GRIB section ${num} runs past the file`);
    const s = buf.subarray(p, p + len);
    if (num === 1) {
      out.refTimeMs = Date.UTC(s.readUInt16BE(12), s[14] - 1, s[15], s[16], s[17], s[18]);
      out.centre = s.readUInt16BE(5);
    } else if (num === 3) {
      const template = s.readUInt16BE(12);
      if (template !== 0) throw new Error(`grid template ${template}, not 0 (regular lat/lon)`);
      const basic = s.readUInt32BE(38);
      const sub = s.readUInt32BE(42);
      const unit = basic === 0 || sub === 0xffffffff || sub === 0 ? 1e-6 : basic / sub;
      out.grid = {
        ni: s.readUInt32BE(30),
        nj: s.readUInt32BE(34),
        la1: Math.round(signMag32(s, 46) * unit * 1e6) / 1e6,
        lo1: Math.round(lon180(s.readUInt32BE(50) * unit) * 1e6) / 1e6,
        la2: Math.round(signMag32(s, 55) * unit * 1e6) / 1e6,
        lo2: Math.round(lon180(s.readUInt32BE(59) * unit) * 1e6) / 1e6,
        di: Math.round(s.readUInt32BE(63) * unit * 1e6) / 1e6,
        dj: Math.round(s.readUInt32BE(67) * unit * 1e6) / 1e6,
        scanMode: s[71]
      };
    } else if (num === 4) {
      out.product = { template: s.readUInt16BE(7), category: s[9], number: s[10] };
    } else if (num === 5) {
      out.drs = { points: s.readUInt32BE(5), template: s.readUInt16BE(9), R: s.readFloatBE(11), E: s.readInt16BE(15), D: s.readInt16BE(17), bits: s[19] };
    } else if (num === 6) {
      out.bitmap = s[5];
    } else if (num === 7) {
      out.data = s.subarray(5);
    }
    p += len;
  }
  throw new Error('GRIB file has no end section');
};

/* ---------------------------------------------------------------- PNG (template 5.41) */

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * Rows of a greyscale PNG (8- or 16-bit, not interlaced) as packed integers. Only the rows in `wanted` are returned;
 * the image is inflated and unfiltered only up to the last of them (PNG filters reach back one row, never further).
 */
export const pngRows = (png, wanted) => {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('data section is not a PNG');
  let p = 8;
  let ihdr = null;
  const idat = [];
  while (p + 8 <= png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString('latin1', p + 4, p + 8);
    const body = png.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') ihdr = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colour: body[9], interlace: body[12] };
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!ihdr) throw new Error('PNG has no header');
  if (ihdr.colour !== 0 || ihdr.interlace !== 0 || (ihdr.depth !== 8 && ihdr.depth !== 16)) {
    throw new Error(`PNG colour ${ihdr.colour}, depth ${ihdr.depth}, interlace ${ihdr.interlace}: only plain greyscale 8/16-bit is read`);
  }
  const bpp = ihdr.depth / 8;
  const stride = ihdr.width * bpp;
  const rows = [...wanted].sort((a, b) => a - b);
  const last = rows.at(-1);
  if (!(last < ihdr.height)) throw new Error(`row ${last} is outside the ${ihdr.height}-row image`);
  // inflating the whole image takes about 15 ms (49 MB for the CONUS grid); unfiltering is what costs, so only the
  // rows a wanted row depends on are unfiltered (filters 2-4 read the row above; 0 and 1 stand alone)
  const raw = inflateSync(Buffer.concat(idat), { finishFlush: zc.Z_SYNC_FLUSH });
  if (raw.length < (last + 1) * (stride + 1)) throw new Error(`PNG inflated to ${raw.length} bytes, too short for row ${last}`);
  const wantedSet = new Set(rows);
  const need = new Uint8Array(last + 1);
  for (const y of rows) need[y] = 1;
  for (let y = last; y > 0; y -= 1) if (need[y] && raw[y * (stride + 1)] >= 2) need[y - 1] = 1;
  const out = new Map();
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y <= last; y += 1) {
    if (!need[y]) continue;
    const at = y * (stride + 1);
    const filter = raw[at];
    const line = raw.subarray(at + 1, at + 1 + stride);
    switch (filter) {
      case 0:
        cur.set(line);
        break;
      case 1:
        for (let i = 0; i < stride; i += 1) cur[i] = (line[i] + (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
        break;
      case 2:
        for (let i = 0; i < stride; i += 1) cur[i] = (line[i] + prev[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < stride; i += 1) cur[i] = (line[i] + (((i >= bpp ? cur[i - bpp] : 0) + prev[i]) >> 1)) & 0xff;
        break;
      case 4:
        for (let i = 0; i < stride; i += 1) cur[i] = (line[i] + paeth(i >= bpp ? cur[i - bpp] : 0, prev[i], i >= bpp ? prev[i - bpp] : 0)) & 0xff;
        break;
      default:
        throw new Error(`PNG row ${y} has filter ${filter}`);
    }
    if (wantedSet.has(y)) {
      const values = new Uint32Array(ihdr.width);
      for (let x = 0; x < ihdr.width; x += 1) values[x] = bpp === 2 ? (cur[2 * x] << 8) | cur[2 * x + 1] : cur[x];
      out.set(y, values);
    }
    [prev, cur] = [cur, prev];
  }
  return { width: ihdr.width, height: ihdr.height, depth: ihdr.depth, rows: out };
};

/* ---------------------------------------------------------------- simple packing (template 5.0) */

const simpleRows = (data, grid, bits, wanted) => {
  const out = new Map();
  for (const row of wanted) {
    const values = new Uint32Array(grid.ni);
    for (let x = 0; x < grid.ni; x += 1) {
      const bit = (row * grid.ni + x) * bits;
      let v = 0;
      for (let b = 0; b < bits; b += 1) {
        const at = bit + b;
        v = v * 2 + ((data[at >> 3] >> (7 - (at & 7))) & 1);
      }
      values[x] = v;
    }
    out.set(row, values);
  }
  return out;
};

/* ---------------------------------------------------------------- one scan */

const sameGrid = (a, b) =>
  a.ni === b.ni && a.nj === b.nj && Math.abs(a.la1 - b.la1) < 1e-6 && Math.abs(a.lo1 - b.lo1) < 1e-6 && Math.abs(a.di - b.di) < 1e-9 && Math.abs(a.dj - b.dj) < 1e-9;

export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * The values of some cells in one PrecipRate scan, from its bytes as served (gzip or not): mm/h, with the product's
 * codes kept as they are (-3 no coverage, -1 missing). Throws on any file that is not PrecipRate on the CONUS grid,
 * so a wrong file never passes as rain.
 *
 *   readMrmsCells(bytes, [{ row, col }, …]) -> { refTimeMs, values: [mm/h or code, …], grid, packing }
 */
export const readMrmsCells = (bytes, cells, { expectGrid = MRMS_CONUS_GRID } = {}) => {
  const buf = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  const g = parseGrib2(buf);
  if (g.discipline !== MRMS_PRECIPRATE_ID.discipline || g.product?.category !== MRMS_PRECIPRATE_ID.category || g.product?.number !== MRMS_PRECIPRATE_ID.number) {
    throw new Error(`not PrecipRate: discipline ${g.discipline}, category ${g.product?.category}, parameter ${g.product?.number}`);
  }
  if (!g.grid || !sameGrid(g.grid, expectGrid)) throw new Error(`grid ${JSON.stringify(g.grid)} is not the CONUS 0.01 degree grid`);
  if ((g.grid.scanMode & 0xe0) !== 0) throw new Error(`scan mode ${g.grid.scanMode}: rows must run west to east, north to south`);
  if (g.bitmap !== 255) throw new Error(`bitmap indicator ${g.bitmap}: a bitmap is not expected`);
  const { R, E, D, bits, template } = g.drs ?? {};
  const wanted = [...new Set(cells.map((c) => c.row))];
  let rows;
  if (template === 41) {
    const png = pngRows(g.data, wanted);
    if (png.width !== g.grid.ni || png.height !== g.grid.nj) throw new Error(`PNG is ${png.width}x${png.height}, grid ${g.grid.ni}x${g.grid.nj}`);
    rows = png.rows;
  } else if (template === 0) {
    rows = simpleRows(g.data, g.grid, bits, wanted);
  } else {
    throw new Error(`data representation template ${template} is not read (0 and 41 are)`);
  }
  const scale = 2 ** E;
  const tens = 10 ** D;
  const values = cells.map(({ row, col }) => {
    const x = rows.get(row)[col];
    return Math.round(((R + x * scale) / tens) * 1000) / 1000;
  });
  return { refTimeMs: g.refTimeMs, values, grid: g.grid, packing: template === 41 ? 'png' : 'simple', drs: { R, E, D, bits } };
};

/** One cell's value to a rate: null for the codes (no coverage, missing) or anything below zero. */
export const rateOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * A scan's figures over a footprint: the mean rate over the cells with a value, the wettest cell, and how many cells
 * had a value. `status`: `ok` (every cell), `partial` (some), `no_coverage` (every cell -3), `missing` (none with a
 * value otherwise).
 */
export const footprintFigures = (values) => {
  const rates = values.map(rateOf).filter((v) => v !== null);
  const n = values.length;
  if (!rates.length) {
    return { meanMmH: null, maxMmH: null, cells: 0, of: n, status: values.every((v) => v === MRMS_NO_COVERAGE) ? 'no_coverage' : 'missing' };
  }
  const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
  return { meanMmH: Math.round(mean * 100) / 100, maxMmH: Math.round(Math.max(...rates) * 10) / 10, cells: rates.length, of: n, status: rates.length === n ? 'ok' : 'partial' };
};
