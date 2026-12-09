// Route geometry from HSL static GTFS, used to snap live vehicles onto their route.
//
// - Downloads hsl.zip (~90 MB) into data/, re-downloads when older than 24 h.
// - Keeps only shapes (route polylines) + (route_id, direction) → shape variants.
// - snap() projects a GPS fix onto the right variant and returns the distance
//   along it; the client then animates along the polyline instead of in a straight line.
import { createWriteStream, existsSync, mkdirSync, statSync, renameSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

const GTFS_URL = 'https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip';
const DATA_DIR = (process.env.GTFS_DIR ?? fileURLToPath(new URL('../data/', import.meta.url))).replace(/\/?$/, '/');
const ZIP = DATA_DIR + 'hsl.zip';
const MAX_AGE_MS = 24 * 3600e3;

// Local equirectangular metres around Helsinki (exactly invertible).
const LAT0 = 60.17, LON0 = 24.94;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180), KY = 110540;
const toX = (lon) => (lon - LON0) * KX;
const toY = (lat) => (lat - LAT0) * KY;
const toLon = (x) => x / KX + LON0;
const toLat = (y) => y / KY + LAT0;

const WINDOW_BACK = 30, WINDOW_FWD = 200; // segments searched around last match
const STICKY_MAX_M = 25; // keep current variant while within this distance
const MATCH_MAX_M = 35; // otherwise reject (detour, depot run, unknown route)

export const gtfs = {
  ready: false,
  shapes: [], // { id, x: Float32Array, y: Float32Array, cum: Float32Array }
  routeShapes: new Map(), // `${route_id}|${direction_id}` → shape indices
  shapeIndex: new Map(), // shape_id → index in shapes
  error: null,
};
const matchState = new Map(); // vehicle id → { shape, seg }

/* ---------------- loading ---------------- */
export async function ensureZip() {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(ZIP) && Date.now() - statSync(ZIP).mtimeMs < MAX_AGE_MS) return;
  console.log('[gtfs] downloading', GTFS_URL);
  const res = await fetch(GTFS_URL);
  if (!res.ok) throw new Error(`GTFS ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(ZIP + '.part'));
  renameSync(ZIP + '.part', ZIP);
}

export const openZip = () => new Promise((ok, fail) =>
  yauzl.open(ZIP, { lazyEntries: true, autoClose: false }, (e, zip) => (e ? fail(e) : ok(zip))));

export async function entryLines(zip, name) {
  const entry = await new Promise((ok, fail) => {
    zip.on('entry', function onEntry(en) {
      if (en.fileName === name) { zip.off('entry', onEntry); ok(en); } else zip.readEntry();
    });
    zip.once('end', () => fail(new Error(`${name} not in zip`)));
    zip.readEntry();
  });
  const stream = await new Promise((ok, fail) => zip.openReadStream(entry, (e, s) => (e ? fail(e) : ok(s))));
  return readline.createInterface({ input: stream, crlfDelay: Infinity });
}

// Minimal CSV splitter (handles quoted fields with commas).
function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

// keep(line) — optional cheap filter run before the CSV split (header always passes)
export async function readCsv(name, onRow, keep) {
  const zip = await openZip(); // fresh handle per file: entries are read sequentially
  try {
    let idx;
    for await (const line of await entryLines(zip, name)) {
      if (!line) continue;
      if (idx && keep && !keep(line)) continue;
      const f = splitCsv(line);
      if (!idx) { idx = Object.fromEntries(f.map((h, i) => [h.trim().replace(/^﻿/, ''), i])); continue; }
      onRow(f, idx);
    }
  } finally { zip.close(); }
}

export async function loadGtfs() {
  const t0 = Date.now();
  try {
    await ensureZip();
    // shapes.txt → polylines
    const raw = new Map(); // shape_id → [[seq, lat, lon], ...]
    await readCsv('shapes.txt', (f, i) => {
      const id = f[i.shape_id];
      let a = raw.get(id);
      if (!a) raw.set(id, (a = []));
      a.push([+f[i.shape_pt_sequence], +f[i.shape_pt_lat], +f[i.shape_pt_lon]]);
    });
    const shapeIndex = gtfs.shapeIndex;
    for (const [id, pts] of raw) {
      pts.sort((a, b) => a[0] - b[0]);
      const n = pts.length;
      const x = new Float32Array(n), y = new Float32Array(n), cum = new Float32Array(n);
      for (let k = 0; k < n; k++) {
        x[k] = toX(pts[k][2]); y[k] = toY(pts[k][1]);
        if (k) cum[k] = cum[k - 1] + Math.hypot(x[k] - x[k - 1], y[k] - y[k - 1]);
      }
      shapeIndex.set(id, gtfs.shapes.length);
      gtfs.shapes.push({ id, x, y, cum });
    }
    raw.clear();
    // trips.txt → (route, direction) → shape variants
    await readCsv('trips.txt', (f, i) => {
      const si = shapeIndex.get(f[i.shape_id]);
      if (si == null) return;
      const key = `${f[i.route_id]}|${f[i.direction_id]}`;
      let s = gtfs.routeShapes.get(key);
      if (!s) gtfs.routeShapes.set(key, (s = new Set()));
      s.add(si);
    });
    for (const [k, s] of gtfs.routeShapes) gtfs.routeShapes.set(k, [...s]);
    gtfs.ready = true;
    console.log(`[gtfs] ${gtfs.shapes.length} shapes, ${gtfs.routeShapes.size} route-directions in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    gtfs.error = e.message;
    console.error('[gtfs] failed:', e.message, '— vehicles stay on raw GPS');
  }
}

/* ---------------- snapping ---------------- */
function nearest(sh, px, py, i0, i1) {
  const { x, y, cum } = sh;
  let best = { d2: Infinity, seg: 0, s: 0 };
  const lo = Math.max(0, i0), hi = Math.min(x.length - 1, i1);
  for (let i = lo; i < hi; i++) {
    const ax = x[i], ay = y[i], dx = x[i + 1] - ax, dy = y[i + 1] - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + t * dx - px, qy = ay + t * dy - py, d2 = qx * qx + qy * qy;
    if (d2 < best.d2) best = { d2, seg: i, s: cum[i] + t * Math.sqrt(l2) };
  }
  best.d = Math.sqrt(best.d2);
  return best;
}

/**
 * @returns [shapeIndex, distanceAlongShapeMetres] or null
 * HFP dir is 1|2, GTFS direction_id is 0|1.
 */
export function snap(vehicleId, routeId, hfpDir, lat, lon) {
  if (!gtfs.ready) return null;
  const variants = gtfs.routeShapes.get(`${routeId}|${hfpDir - 1}`);
  if (!variants) return null;
  const px = toX(lon), py = toY(lat);
  const st = matchState.get(vehicleId);
  if (st && variants.includes(st.shape)) {
    const r = nearest(gtfs.shapes[st.shape], px, py, st.seg - WINDOW_BACK, st.seg + WINDOW_FWD);
    if (r.d < STICKY_MAX_M) { st.seg = r.seg; st.t = Date.now(); return [st.shape, Math.round(r.s * 10) / 10]; }
  }
  let best = null, bestShape = -1;
  for (const si of variants) {
    const r = nearest(gtfs.shapes[si], px, py, 0, Infinity);
    if (!best || r.d < best.d) { best = r; bestShape = si; }
  }
  if (!best || best.d > MATCH_MAX_M) { matchState.delete(vehicleId); return null; }
  matchState.set(vehicleId, { shape: bestShape, seg: best.seg, t: Date.now() });
  return [bestShape, Math.round(best.s * 10) / 10];
}

export function forgetVehicle(id) { matchState.delete(id); }

/** Compact polyline for the client: [lon0e6, lat0e6, dLon, dLat, ...] (1e-6° ≈ 0.1 m). */
const encoded = new Map();
export function shapeForClient(idx) {
  const sh = gtfs.shapes[idx];
  if (!sh) return null;
  let out = encoded.get(idx);
  if (out) return out;
  const pts = [];
  let pl = 0, pa = 0;
  for (let k = 0; k < sh.x.length; k++) {
    const lo = Math.round(toLon(sh.x[k]) * 1e6), la = Math.round(toLat(sh.y[k]) * 1e6);
    pts.push(lo - pl, la - pa); pl = lo; pa = la;
  }
  out = { idx, id: sh.id, pts };
  encoded.set(idx, out);
  return out;
}
