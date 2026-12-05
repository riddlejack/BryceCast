// The radar footprint of every INDY NXT venue: the MRMS 0.01 degree grid cells the circuit passes through, from the
// site's own 3D track models (public/tracks-3d/models/<slug>.json, OpenStreetMap centrelines in metres about a
// latitude/longitude), and the cell over each of the venue's airports, so radar can be compared with the gauges.
//
//   node scripts/build-mrms-footprints.mjs          write data/weather/mrms-track-footprints.json
//   node scripts/build-mrms-footprints.mjs --check  fail if the file differs from what the models give
//
// The centreline is walked in 5 m steps; a cell joins the footprint when any step falls in it, and keeps the metres
// of track inside it. At about 1.1 km by 0.9 km a cell is coarser than any of these circuits' widths, so the track's
// own width (10-15 m) never adds a cell the centreline misses by more than a few metres; such slivers are counted
// in `metres` and can be told apart.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MRMS_CONUS_GRID, cellCentre, cellOf } from './lib/mrms.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const venuesPath = join(root, 'data/weather/indy-nxt-weather-venues.json');
const outPath = join(root, 'data/weather/mrms-track-footprints.json');
const EARTH_R = 6378137;
const STEP_M = 5;

const slugOf = (trackId) => trackId.replace(/^track_/, '').replaceAll('_', '-');

/** The circuit's centreline as [lat, lon] points, from a site model. */
const centreline = (slug) => {
  const file = JSON.parse(readFileSync(join(root, `public/tracks-3d/models/${slug}.json`), 'utf8'));
  const m = file.model;
  if (m.meta?.centre && m.circuit?.pts) {
    // venue models: metres, x east, z south, about meta.centre (an equirectangular projection at the centre)
    const [lat0, lon0] = m.meta.centre;
    const k = Math.cos((lat0 * Math.PI) / 180);
    return {
      how: `model.circuit.pts about model.meta.centre ${lat0}, ${lon0} (public/tracks-3d/models/${slug}.json)`,
      pts: m.circuit.pts.map(([x, z]) => [lat0 + ((-z / EARTH_R) * 180) / Math.PI, lon0 + ((x / (EARTH_R * k)) * 180) / Math.PI])
    };
  }
  if (m.track?.x && m.originLatLon && Number.isFinite(m.turnY)) {
    // the Laguna Seca model (film-v8-rig/tools/laguna_build.py): model = rotY(turnY)(map - mapCentre) - shift, the
    // map in metres x east, z south about originLatLon
    const [lat0, lon0] = m.originLatLon;
    const ca = Math.cos(m.turnY);
    const sa = Math.sin(m.turnY);
    const [cx, cz] = m.mapCentre;
    const [sx, sz] = m.shift;
    const k = Math.cos((lat0 * Math.PI) / 180);
    return {
      how: `model.track un-rotated by turnY about mapCentre and shift, about model.originLatLon ${lat0}, ${lon0} (public/tracks-3d/models/${slug}.json)`,
      pts: m.track.x.map((mx, i) => {
        const x = mx + sx;
        const z = m.track.z[i] + sz;
        const ex = x * ca - z * sa + cx;
        const ez = x * sa + z * ca + cz;
        return [lat0 + ((-ez / EARTH_R) * 180) / Math.PI, lon0 + ((ex / (EARTH_R * k)) * 180) / Math.PI];
      })
    };
  }
  throw new Error(`${slug}: no centreline in the model`);
};

const metresBetween = ([a1, o1], [a2, o2]) => {
  const k = Math.cos((((a1 + a2) / 2) * Math.PI) / 180);
  return Math.hypot(((a2 - a1) * Math.PI * EARTH_R) / 180, ((o2 - o1) * Math.PI * EARTH_R * k) / 180);
};

const footprintOf = (venue) => {
  const slug = slugOf(venue.trackId);
  const { how, pts } = centreline(slug);
  const ring = [...pts, pts[0]];
  const byCell = new Map();
  let length = 0;
  for (let i = 1; i < ring.length; i += 1) {
    const d = metresBetween(ring[i - 1], ring[i]);
    length += d;
    const steps = Math.max(1, Math.ceil(d / STEP_M));
    for (let s = 0; s < steps; s += 1) {
      const f = (s + 0.5) / steps;
      const lat = ring[i - 1][0] + (ring[i][0] - ring[i - 1][0]) * f;
      const lon = ring[i - 1][1] + (ring[i][1] - ring[i - 1][1]) * f;
      const c = cellOf(lat, lon);
      const key = `${c.row}/${c.col}`;
      byCell.set(key, (byCell.get(key) ?? 0) + d / steps);
    }
  }
  const lats = pts.map((p) => p[0]);
  const lons = pts.map((p) => p[1]);
  const centre = [(Math.min(...lats) + Math.max(...lats)) / 2, (Math.min(...lons) + Math.max(...lons)) / 2];
  const cells = [...byCell.entries()]
    .map(([key, metres]) => {
      const [row, col] = key.split('/').map(Number);
      return { row, col, ...cellCentre({ row, col }), metres: Math.round(metres) };
    })
    .sort((a, b) => a.row - b.row || a.col - b.col);
  const airports = venue.stations.map((s) => {
    const c = cellOf(s.latitude, s.longitude);
    return { id: s.icao, row: c.row, col: c.col, ...cellCentre(c), distanceKm: s.distanceKm };
  });
  const offKm = metresBetween(centre, [venue.latitude, venue.longitude]) / 1000;
  return {
    trackId: venue.trackId,
    name: venue.name,
    centreline: how,
    lengthM: Math.round(length),
    bbox: { south: Math.round(Math.min(...lats) * 1e5) / 1e5, north: Math.round(Math.max(...lats) * 1e5) / 1e5, west: Math.round(Math.min(...lons) * 1e5) / 1e5, east: Math.round(Math.max(...lons) * 1e5) / 1e5 },
    venueCoordinateOffKm: Math.round(offKm * 100) / 100,
    cells,
    airports
  };
};

const venues = JSON.parse(readFileSync(venuesPath, 'utf8')).venues;
const out = {
  schema: 'brycecast.mrms-footprints.v1',
  description:
    "The MRMS 0.01 degree grid cells each INDY NXT circuit passes through (the radar footprint whose mean and wettest cell the minute weather files carry as radar rain), and the cell over each of the venue's airports. Built by scripts/build-mrms-footprints.mjs from the site's 3D track models; regenerate, never edit.",
  grid: { ...MRMS_CONUS_GRID, rowFrom: 'north edge (row 0 = 54.995 N)', colFrom: 'west edge (col 0 = 129.995 W)', product: 'MRMS CONUS PrecipRate_00.00' },
  stepM: STEP_M,
  venues: venues.map(footprintOf)
};
for (const v of out.venues) {
  // the model's centre must sit on the venue's published coordinate (within a kilometre, a cell)
  if (v.venueCoordinateOffKm > 1.5) throw new Error(`${v.trackId}: the model's circuit is ${v.venueCoordinateOffKm} km from the venue coordinate`);
  if (!v.cells.length) throw new Error(`${v.trackId}: empty footprint`);
}
const text = `${JSON.stringify(out, null, 1)}\n`;
if (process.argv.includes('--check')) {
  const now = readFileSync(outPath, 'utf8');
  if (now !== text) {
    console.error('data/weather/mrms-track-footprints.json differs from what the models give; run node scripts/build-mrms-footprints.mjs');
    process.exit(1);
  }
  console.log(`footprints match the models (${out.venues.length} venues)`);
} else {
  writeFileSync(outPath, text);
  for (const v of out.venues) console.log(`${v.trackId.padEnd(48)} ${String(v.lengthM).padStart(5)} m  ${String(v.cells.length).padStart(2)} cells  off ${v.venueCoordinateOffKm} km`);
}
