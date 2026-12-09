// Flood scenarios for one city: a height grid (~10 m cells over the central city), and from it
//   sea / lake level   connected flooding: water spreads from the sea, lakes and rivers to land below the chosen
//                      level, but only where it can flow (a hollow behind higher ground stays dry). The level is
//                      a rise above each water's normal surface; where a live gauge can be related to that
//                      normal, `now` gives today's rise (the slider's "Now").
//   cloudburst         a "Bluespot" screening (the method Danish municipalities use for cloudburst maps):
//                      rain falls evenly, runs downhill over the terrain, and collects in the depressions it
//                      drains into; a full depression spills on downstream. No sewers, no infiltration, no
//                      timing: where water ends up after a heavy rain, not a forecast.
// and for either: a PNG overlay of water depth, and the stations, lines, places and districts under water
// (from the knowledge graph), which the map card lists and Ask <City> queries.
//
// Heights: the city's own bare-ground terrain where the app has one (Helsinki: City of Helsinki, N2000;
// Switzerland: swisstopo, metres above sea), decoded from its quantized-mesh tiles; elsewhere AWS Terrain
// Tiles (terrarium; mixed sources, some surface models that include buildings and trees, and ellipsoidal
// heights in the Nordics), so those cities work with heights relative to each water body and are coarser.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { CITY } from './cities.js';
import { CACHE_DIR } from './config.js';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import { graph } from './graph.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
const M_LAT = 111_320;
const DEM_VERSION = 3, WATER_VERSION = 2;

/* ---------- per-city setup ---------- */
const HEL_TERRAIN = 'https://kartta.hel.fi/3d/datasource-data/4383570b-33a3-4a9f-ae16-93373aff5ffa/';
// waters: the sea and lakes whose level the slider raises (flat surfaces); `at` is a point on the water, `normal`
// the normal level in the terrain's own heights when known (else read from the terrain at `at`). All other
// water (rivers, canals, ponds) comes from OpenStreetMap, each cell with its own surface height (rivers slope).
// `absolute`: the terrain has absolute heights in the gauge's datum though it isn't the city's own (US: AWS
// Terrarium is USGS 3DEP there, NAVD88; over water it holds bathymetry, so the surface can't be read from it).
// `forecast`: where the water level is forecast; `events`: past levels worth replaying (from the gauge's own
// archive), `rain`: past cloudbursts. `riversRise: false`: a storm-surge city, where the sea reaches up the rivers by
// itself (through the connected flooding) but the rivers don't rise on their own.
const SETUP = {
  helsinki: { box: [60.13, 24.84, 60.235, 25.08], terrain: HEL_TERRAIN, level: 15, tol: 1.2,
    waters: [{ name: 'Gulf of Finland', at: [60.155, 24.965], normal: 0, gauge: 'fmi', forecast: 'fmi',
      events: [{ label: 'Storm, 9 Jan 2005', level: 1.69, at: '2005-01-09T09:00:00Z', note: 'the record at the Kaivopuisto gauge (FMI)' }] }] },
  tallinn: { waters: [{ name: 'Tallinn Bay', at: [59.47, 24.74], normal: 0, gauge: 'ee-pirita' }] },
  copenhagen: { waters: [{ name: 'Øresund and the harbour', at: [55.69, 12.62], normal: 0, gauge: 'dmi', forecast: 'dmi' }],
    rain: [{ label: 'Cloudburst, 2 Jul 2011', mm: 135, note: '135.4 mm in a day at the Botanical Garden; the record' }] },
  stockholm: { waters: [{ name: 'Saltsjön (Baltic)', at: [59.322, 18.10], normal: 0, gauge: 'smhi' }, { name: 'Lake Mälaren', at: [59.322, 18.03] }] },
  oslo: { waters: [{ name: 'Oslofjord', at: [59.895, 10.735], normal: 0, gauge: 'kartverket', forecast: 'kartverket' }] },
  boston: { absolute: true, riversRise: false, waters: [{ name: 'Boston Harbor', at: [42.352, -71.035], normal: 0, gauge: 'noaa:8443970', forecast: 'noaa:8443970',
    events: [{ label: 'Average high tide', level: 1.45, note: 'mean higher high water at the NOAA Boston gauge' },
      { label: 'Blizzard, 4 Jan 2018', level: 2.94, at: '2018-01-04T17:42:00Z', note: 'the record at the NOAA Boston gauge' }] }] },
  newyork: { absolute: true, riversRise: false, waters: [{ name: 'New York Harbor', at: [40.685, -74.035], normal: 0, gauge: 'noaa:8518750', forecast: 'noaa:8518750',
    events: [{ label: 'Average high tide', level: 0.70, note: 'mean higher high water at the Battery (NOAA)' },
      { label: 'Hurricane Sandy, 29 Oct 2012', level: 3.44, at: '2012-10-30T01:24:00Z', note: 'the record at the Battery (NOAA)' }] }],
    rain: [{ label: 'Ida, 1 Sep 2021', mm: 168, note: '6.63 in in six hours in Central Park' }] },
  tampere: { waters: [{ name: 'Näsijärvi', at: [61.515, 23.745], gauge: 'syke:2230' }, { name: 'Pyhäjärvi', at: [61.488, 23.715], gauge: 'syke:2232' }] },
  zurich: { waters: [{ name: 'Lake Zurich', at: [47.345, 8.548], gauge: 'ch:2209' }] },
  geneva: { waters: [{ name: 'Lake Geneva', at: [46.215, 6.165], gauge: 'ch:2028' }] },
  basel: { waters: [], gauges: [{ name: 'Rhine at Basel (Rheinhalle)', gauge: 'ch:2289' }] },
  bern: { waters: [], gauges: [{ name: 'Aare at Bern (Schönau)', gauge: 'ch:2135' }] },
  lausanne: { waters: [{ name: 'Lake Geneva', at: [46.505, 6.625], gauge: 'ch:2027' }] },
};
const S = SETUP[CITY.id] ?? { waters: [] };
const TERRAIN = S.terrain ?? CITY.terrain ?? null; // quantized-mesh base URL, or null → terrarium
function cityBox() {
  if (S.box) return S.box;
  const { lat, lon } = CITY.center, h = 0.055, w = 0.055 / Math.cos((lat * Math.PI) / 180);
  return [lat - h, lon - w, lat + h, lon + w]; // ~12 × 12 km around the centre
}
const [S0, W0, N0, E0] = cityBox();
const CELL = 10; // metres
const NY = Math.round(((N0 - S0) * M_LAT) / CELL), NX = Math.round(((E0 - W0) * M_LAT * Math.cos((((S0 + N0) / 2) * Math.PI) / 180)) / CELL);
const DLAT = (N0 - S0) / NY, DLON = (E0 - W0) / NX;
const AREA = (DLAT * M_LAT) * (DLON * M_LAT * Math.cos((((S0 + N0) / 2) * Math.PI) / 180)); // m² per cell
const cellOf = (lat, lon) => { const r = Math.floor((N0 - lat) / DLAT), c = Math.floor((lon - W0) / DLON); return r >= 0 && r < NY && c >= 0 && c < NX ? r * NX + c : -1; };

/* ---------- height grid ---------- */
let H = null; // Float32Array NY × NX, row 0 = north; NaN = no data
const pool = async (items, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); };
async function fetchBuf(url, headers = {}) {
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 404 || (r.status === 403 && headers.Accept?.includes('quantized-mesh'))) return null; // swisstopo: 403 outside Switzerland
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      let b = Buffer.from(await r.arrayBuffer());
      if (b[0] === 0x1f && b[1] === 0x8b) b = gunzipSync(b); // some servers send gzip without saying so
      return b;
    } catch (e) { if (a === 2) throw e; }
  }
  return null;
}

// AWS Terrain Tiles, terrarium encoding: height = R·256 + G + B/256 − 32768 (Web Mercator tiles)
async function demTerrarium() {
  const z = 13, n = 2 ** z;
  const tx = (lon) => ((lon + 180) / 360) * n;
  const ty = (lat) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n; };
  const x0 = Math.floor(tx(W0)), x1 = Math.floor(tx(E0)), y0 = Math.floor(ty(N0)), y1 = Math.floor(ty(S0));
  const tiles = new Map(), list = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) list.push([x, y]);
  await pool(list, 6, async ([x, y]) => {
    const b = await fetchBuf(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`);
    if (b) tiles.set(`${x}/${y}`, PNG.sync.read(b).data);
  });
  const out = new Float32Array(NX * NY).fill(NaN);
  const px = (x, y) => { // terrarium height at global pixel (x, y)
    const t = tiles.get(`${Math.floor(x / 256)}/${Math.floor(y / 256)}`);
    if (!t) return NaN;
    const i = ((y % 256) * 256 + (x % 256)) * 4;
    return t[i] * 256 + t[i + 1] + t[i + 2] / 256 - 32768;
  };
  for (let r = 0; r < NY; r++) {
    const fy = ty(N0 - (r + 0.5) * DLAT) * 256 - 0.5, y = Math.floor(fy), v = fy - y;
    for (let c = 0; c < NX; c++) {
      const fx = tx(W0 + (c + 0.5) * DLON) * 256 - 0.5, x = Math.floor(fx), u = fx - x;
      out[r * NX + c] = (px(x, y) * (1 - u) + px(x + 1, y) * u) * (1 - v) + (px(x, y + 1) * (1 - u) + px(x + 1, y + 1) * u) * v;
    }
  }
  return out;
}

// quantized-mesh-1.0 (geographic TMS): header, then u / v / height zig-zag deltas, then triangle indices
// (high-water-mark coded); each triangle is rasterised onto the grid cells whose centres it covers.
function decodeQm(b) {
  let o = 88; // centre (3 doubles), min / max height (2 floats), bounding sphere (4 doubles), horizon point (3 doubles)
  const minH = b.readFloatLE(24), maxH = b.readFloatLE(28);
  const n = b.readUInt32LE(o); o += 4;
  const u = new Uint16Array(n), v = new Uint16Array(n), h = new Uint16Array(n);
  for (const arr of [u, v, h]) {
    let val = 0;
    for (let i = 0; i < n; i++) { const z = b.readUInt16LE(o); o += 2; val += (z >> 1) ^ -(z & 1); arr[i] = val; }
  }
  const big = n > 65536;
  if (big && o % 4) o += 4 - (o % 4); else if (!big && o % 2) o += 1;
  const t = b.readUInt32LE(o); o += 4;
  const idx = new Uint32Array(t * 3);
  let hw = 0;
  for (let i = 0; i < t * 3; i++) { const code = big ? b.readUInt32LE(o) : b.readUInt16LE(o); o += big ? 4 : 2; idx[i] = hw - code; if (code === 0) hw++; }
  return { u, v, h, idx, minH, maxH };
}
async function demQuantizedMesh() {
  const layer = JSON.parse((await fetchBuf(`${TERRAIN}layer.json`)).toString());
  const tpl = layer.tiles[0], ver = layer.version ?? '';
  const z = S.level ?? 15, size = 180 / 2 ** z; // geographic scheme: 2^(z+1) × 2^z tiles of `size`°
  const x0 = Math.floor((W0 + 180) / size), x1 = Math.floor((E0 + 180) / size), y0 = Math.floor((S0 + 90) / size), y1 = Math.floor((N0 + 90) / size);
  const out = new Float32Array(NX * NY).fill(NaN), list = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) list.push([x, y]);
  let got = 0;
  await pool(list, 8, async ([x, y]) => {
    const url = TERRAIN + tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y).replace('{version}', ver);
    const b = await fetchBuf(url, { Accept: 'application/vnd.quantized-mesh,application/octet-stream;q=0.9' });
    if (!b) return;
    got++;
    const m = decodeQm(b), w = x * size - 180, s = y * size - 90;
    const LON = (k) => w + (m.u[k] / 32767) * size, LAT = (k) => s + (m.v[k] / 32767) * size, HT = (k) => m.minH + (m.h[k] / 32767) * (m.maxH - m.minH);
    for (let i = 0; i < m.idx.length; i += 3) {
      const a = m.idx[i], bb = m.idx[i + 1], c = m.idx[i + 2];
      const ax = LON(a), ay = LAT(a), bx = LON(bb), by = LAT(bb), cx = LON(c), cy = LAT(c);
      const c0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - W0) / DLON - 0.5)), c1 = Math.min(NX - 1, Math.floor((Math.max(ax, bx, cx) - W0) / DLON - 0.5));
      const r0 = Math.max(0, Math.ceil((N0 - Math.max(ay, by, cy)) / DLAT - 0.5)), r1 = Math.min(NY - 1, Math.floor((N0 - Math.min(ay, by, cy)) / DLAT - 0.5));
      if (c0 > c1 || r0 > r1) continue;
      const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (!den) continue;
      const ha = HT(a), hb = HT(bb), hc = HT(c);
      for (let r = r0; r <= r1; r++) {
        const py = N0 - (r + 0.5) * DLAT;
        for (let cc = c0; cc <= c1; cc++) {
          const pxl = W0 + (cc + 0.5) * DLON;
          const l1 = ((by - cy) * (pxl - cx) + (cx - bx) * (py - cy)) / den, l2 = ((cy - ay) * (pxl - cx) + (ax - cx) * (py - cy)) / den, l3 = 1 - l1 - l2;
          if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
          out[r * NX + cc] = l1 * ha + l2 * hb + l3 * hc;
        }
      }
    }
  });
  if (!got) throw new Error(`terrain: no tiles of ${list.length}`);
  return out;
}

const file = join(CACHE_DIR, `${CITY.id}-dem.bin`), meta = join(CACHE_DIR, `${CITY.id}-dem.json`);
const KEY = JSON.stringify({ v: DEM_VERSION, box: [S0, W0, N0, E0], NX, NY, src: TERRAIN ?? 'terrarium', level: S.level ?? null });
async function loadDem() {
  try {
    if (existsSync(meta) && readFileSync(meta, 'utf8') === KEY) {
      const b = readFileSync(file);
      return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice();
    }
  } catch { /* rebuild */ }
  const t0 = Date.now();
  const g = TERRAIN ? await demQuantizedMesh() : await demTerrarium();
  for (let i = 0; i < g.length; i++) if (Number.isFinite(g[i]) && (g[i] < -500 || g[i] > 9000)) g[i] = NaN;
  // city terrain that stops at the border (Geneva, Basel): the rest from Terrarium, shifted to match it
  let holes = 0;
  for (let i = 0; i < g.length; i++) if (Number.isNaN(g[i])) holes++;
  if (TERRAIN && holes > g.length * 0.01) {
    const t = await demTerrarium(), d = [];
    for (let i = 0; i < g.length; i += 7) if (Number.isFinite(g[i]) && Number.isFinite(t[i])) d.push(g[i] - t[i]);
    d.sort((a, b) => a - b);
    const off = d.length ? d[d.length >> 1] : 0;
    for (let i = 0; i < g.length; i++) if (Number.isNaN(g[i]) && Number.isFinite(t[i])) g[i] = t[i] + off;
    console.log(`[flood] ${CITY.id}: ${(100 * holes / g.length).toFixed(0)} % outside the city terrain, from Terrarium (${off.toFixed(1)} m offset)`);
  }
  // fill gaps (a missing tile, a cell no triangle covered) from neighbours
  for (let pass = 0; pass < 4; pass++) for (let i = 0; i < g.length; i++) if (Number.isNaN(g[i])) {
    let s = 0, k = 0;
    for (const j of [i - 1, i + 1, i - NX, i + NX]) if (j >= 0 && j < g.length && !Number.isNaN(g[j])) { s += g[j]; k++; }
    if (k) g[i] = s / k;
  }
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, Buffer.from(g.buffer));
  writeFileSync(meta, KEY);
  console.log(`[flood] ${CITY.id}: ${NX}×${NY} height grid from ${TERRAIN ? 'city terrain' : 'terrarium'} in ${Math.round((Date.now() - t0) / 1000)} s`);
  return g;
}

/* ---------- waters, live levels ---------- */
const waters = []; // { name, cell, base, normal, gauge, live }
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
function setupWaters() {
  waters.length = 0;
  for (const w of S.waters) {
    const cell = cellOf(w.at[0], w.at[1]);
    if (cell < 0) continue;
    const r = Math.floor(cell / NX), c = cell % NX, around = [];
    for (let dr = -3; dr <= 3; dr++) for (let dc = -3; dc <= 3; dc++) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < NY && cc >= 0 && cc < NX) around.push(H[rr * NX + cc]); }
    // the surface: the normal level where the terrain has the same absolute heights (Helsinki: N2000 0), else the terrain over the water
    const base = (TERRAIN || S.absolute) && w.normal != null ? w.normal : median(around);
    waters.push({ name: w.name, cell, base, normal: w.normal ?? null, gauge: w.gauge ?? null, live: null, fc: w.forecast ?? null, forecast: null, events: w.events ?? [] });
  }
}
// Where the water is now: OpenStreetMap water areas (sea, lakes, rivers) and river / canal lines, from
// OpenFreeMap's keyless vector tiles (z14), rasterised onto the grid and cached. The terrain alone can't tell
// water from low land (Helsinki's reads 0–2 m over the sea).
let waterMask = null, riverNames = [];
const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2y = (lat, z) => ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
function fillRings(rings, mask) { // even-odd scanline over grid rows; rings [[lon, lat], …]
  let lo = Infinity, hi = -Infinity;
  for (const r of rings) for (const p of r) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
  const r0 = Math.max(0, Math.floor((N0 - hi) / DLAT)), r1 = Math.min(NY - 1, Math.floor((N0 - lo) / DLAT));
  for (let row = r0; row <= r1; row++) {
    const y = N0 - (row + 0.5) * DLAT, xs = [];
    for (const r of rings) for (let k = 0, j = r.length - 1; k < r.length; j = k++) {
      const [ax, ay] = r[j], [bx, by] = r[k];
      if ((ay > y) !== (by > y)) xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - W0) / DLON - 0.5)), c1 = Math.min(NX - 1, Math.floor((xs[k + 1] - W0) / DLON - 0.5));
      for (let c = c0; c <= c1; c++) mask[row * NX + c] = 1;
    }
  }
}
function drawLine(pts, mask, half, val = 1) {
  for (let k = 1; k < pts.length; k++) {
    const [a, b] = [pts[k - 1], pts[k]], steps = Math.ceil(Math.hypot((b[1] - a[1]) / DLAT, (b[0] - a[0]) / DLON) * 2) + 1;
    for (let t = 0; t <= steps; t++) {
      const i = cellOf(a[1] + ((b[1] - a[1]) * t) / steps, a[0] + ((b[0] - a[0]) * t) / steps);
      if (i < 0) continue;
      const r = (i / NX) | 0, c = i - r * NX;
      for (let dr = -half; dr <= half; dr++) for (let dc = -half; dc <= half; dc++) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < NY && cc >= 0 && cc < NX) mask[rr * NX + cc] = val; }
    }
  }
}
async function loadWaterMask() {
  const f = join(CACHE_DIR, `${CITY.id}-water.bin`), fm = join(CACHE_DIR, `${CITY.id}-water.json`);
  try {
    if (existsSync(fm)) { const m = JSON.parse(readFileSync(fm, 'utf8')); if (m.key === KEY && m.v === WATER_VERSION && Date.now() - m.at < 30 * 86400e3) { waterMask = new Uint8Array(readFileSync(f)); riverNames = m.rivers; return; } }
  } catch { /* rebuild */ }
  const plan = await (await fetch('https://tiles.openfreemap.org/planet', { headers: UA, signal: AbortSignal.timeout(20_000) })).json();
  const tpl = plan.tiles[0], z = 14;
  const x0 = Math.floor(lon2x(W0, z)), x1 = Math.floor(lon2x(E0, z)), y0 = Math.floor(lat2y(N0, z)), y1 = Math.floor(lat2y(S0, z));
  const list = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) list.push([x, y]);
  const mask = new Uint8Array(NX * NY), names = new Set(), lines = [];
  await pool(list, 6, async ([x, y]) => {
    const b = await fetchBuf(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
    if (!b) return;
    const t = new VectorTile(new Pbf(new Uint8Array(b)));
    const water = t.layers.water, ways = t.layers.waterway;
    for (let k = 0; water && k < water.length; k++) {
      const g = water.feature(k).toGeoJSON(x, y, z).geometry;
      for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []) fillRings(poly, mask);
    }
    for (let k = 0; ways && k < ways.length; k++) {
      const ft = ways.feature(k), cls = ft.properties.class;
      if (cls !== 'river' && cls !== 'canal') continue;
      if (cls === 'river' && ft.properties.name) names.add(ft.properties['name:latin'] ?? ft.properties.name);
      const g = ft.toGeoJSON(x, y, z).geometry; // 2 = a river channel: it rises with the scenario (canals don't)
      for (const line of g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []) lines.push([line, cls === 'river' ? 2 : 1]);
    }
  });
  for (const [line, val] of lines) drawLine(line, mask, 1, val); // after the areas, so river lines keep their mark
  waterMask = mask; riverNames = [...names].slice(0, 12);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(f, Buffer.from(mask));
  writeFileSync(fm, JSON.stringify({ key: KEY, v: WATER_VERSION, at: Date.now(), rivers: riverNames }));
}

// Live gauges (all keyless): { level (m, in the gauge's height system), at, source }. `now` relates a reading
// to the model: gauge − normal where the normal is known in the same system (the seas: national heights ≈
// mean sea level), gauge − the terrain's water surface where the terrain has absolute heights (Swiss lakes);
// otherwise the reading is shown for information only (Tampere's lakes on the relative global grid).
const text = async (url, h) => (await fetchBuf(url, h))?.toString() ?? '';
const json = async (url, h) => JSON.parse(await text(url, h));
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 19);
const GAUGES = {
  fmi: async () => { // FMI mareograph, Helsinki Kaivopuisto, N2000 mm
    const t = await text('https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature&storedquery_id=fmi::observations::mareograph::simple'
      + `&fmisid=132310&parameters=WLEVN2K_PT1S_INSTANT&starttime=${isoAgo(3 * 3600e3)}Z`);
    const last = [...t.matchAll(/<BsWfs:Time>([^<]+)<\/BsWfs:Time>[\s\S]*?<BsWfs:ParameterValue>([^<]+)</g)].filter((m) => Number.isFinite(Number(m[2]))).at(-1);
    return last ? { level: Number(last[2]) / 1000, at: last[1], source: 'FMI, Helsinki Kaivopuisto mareograph (N2000)' } : null;
  },
  'ee-pirita': async () => { // Estonian Environment Agency observations, Pirita, cm EH2000
    const t = await text('https://www.ilmateenistus.ee/ilma_andmed/xml/observations.php');
    const st = /<station>(?:(?!<\/station>)[\s\S])*?<name>Pirita<\/name>(?:(?!<\/station>)[\s\S])*?<\/station>/.exec(t)?.[0] ?? '';
    const v = /<waterlevel_eh2000>(-?[\d.]+)<\/waterlevel_eh2000>/.exec(st)?.[1], ts = /observations timestamp="(\d+)"/.exec(t)?.[1];
    return v != null ? { level: Number(v) / 100, at: ts ? new Date(Number(ts) * 1000).toISOString() : null, source: 'Estonian Environment Agency, Pirita (EH2000)' } : null;
  },
  smhi: async () => { // SMHI, Stockholm-Skeppsholmen, cm (RH2000 per SMHI's documentation)
    const j = await json('https://opendata-download-ocobs.smhi.se/api/version/latest/parameter/13/station/2069/period/latest-hour/data.json');
    const v = j.value?.at(-1);
    return v ? { level: Number(v.value) / 100, at: new Date(v.date).toISOString(), source: 'SMHI, Stockholm Skeppsholmen (RH2000)' } : null;
  },
  dmi: async () => { // DMI ocean observations, Københavns Havn, cm DVR90
    const j = await json('https://opendataapi.dmi.dk/v2/oceanObs/collections/observation/items?stationId=30336&parameterId=sealev_dvr&limit=1&sortorder=observed,DESC');
    const p = j.features?.[0]?.properties;
    return p ? { level: Number(p.value) / 100, at: p.observed, source: 'DMI, Københavns Havn (DVR90)' } : null;
  },
  kartverket: async () => { // Kartverket, Oslo, cm NN2000 (XML)
    const fmt = (t) => new Date(t).toISOString().slice(0, 16);
    const t = await text(`https://vannstand.kartverket.no/tideapi.php?tide_request=locationdata&lat=59.908&lon=10.734&datatype=OBS&refcode=NN2000&fromtime=${fmt(Date.now() - 3 * 3600e3)}&totime=${fmt(Date.now() + 3600e3)}&interval=10&lang=en&dst=0`);
    const last = [...t.matchAll(/<waterlevel value="(-?[\d.]+)" time="([^"]+)"/g)].at(-1);
    return last ? { level: Number(last[1]) / 100, at: last[2], source: 'Kartverket, Oslo (NN2000)' } : null;
  },
  syke: async (id) => { // SYKE hydrology API: daily water level, cm N2000
    const j = await json(`https://rajapinnat.ymparisto.fi/api/Hydrologiarajapinta/1.1/odata/Vedenkorkeus?$filter=${encodeURIComponent(`Paikka_Id eq ${id}`)}&$orderby=Aika%20desc&$top=1`);
    const v = j.value?.[0];
    return v ? { level: Number(v.Arvo) / 100, at: v.Aika, source: 'SYKE hydrology (N2000, daily)' } : null;
  },
};
GAUGES.noaa = async (id) => { // NOAA CO-OPS, 6-minute water level, metres NAVD88
  const j = await json(`https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${id}&product=water_level&datum=NAVD&units=metric&time_zone=gmt&format=json&date=latest&application=liveye`);
  const v = j.data?.at(-1);
  return v ? { level: Number(v.v), at: `${v.t.replace(' ', 'T')}:00Z`, source: `NOAA, ${j.metadata?.name ?? id} (NAVD88)` } : null;
};
// Forecasts of the water level, in the gauge's datum: hourly points over the next 2 days or so.
const FORECASTS = {
  fmi: async () => { // FMI sea level forecast for Kaivopuisto, cm N2000
    const t = await text('https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature&storedquery_id=fmi::forecast::sealevel::point::simple&fmisid=132310&parameters=SeaLevelN2000');
    const pts = [...t.matchAll(/<BsWfs:Time>([^<]+)<\/BsWfs:Time>[\s\S]*?<BsWfs:ParameterValue>([^<]+)</g)].map((m) => [m[1], Number(m[2]) / 100]);
    return { source: 'FMI sea level forecast', note: 'wind, air pressure and tide', pts };
  },
  dmi: async () => { // DMI storm surge model (DKSS), deviation from mean sea level, m
    const j = await json('https://opendataapi.dmi.dk/v1/forecastedr/collections/dkss_idw/position?coords=POINT(12.60%2055.69)&crs=crs84&parameter-name=sea-mean-deviation&f=CoverageJSON');
    const t = j.domain?.axes?.t?.values ?? [], v = j.ranges?.['sea-mean-deviation']?.values ?? [];
    return { source: 'DMI storm surge model (DKSS)', note: 'deviation from mean sea level', pts: t.map((x, i) => [x, Number(v[i])]) };
  },
  kartverket: async () => { // Kartverket's forecast (tide + weather effect), cm NN2000
    const fmt = (x) => new Date(x).toISOString().slice(0, 16);
    const t = await text(`https://vannstand.kartverket.no/tideapi.php?tide_request=locationdata&lat=59.908&lon=10.734&datatype=all&refcode=NN2000&fromtime=${fmt(Date.now())}&totime=${fmt(Date.now() + 54 * 3600e3)}&interval=60&lang=en&dst=0`);
    const fc = /<data type="forecast"[\s\S]*?<\/data>/.exec(t)?.[0] ?? '';
    return { source: 'Kartverket water level forecast', note: 'tide and weather', pts: [...fc.matchAll(/<waterlevel value="(-?[\d.]+)" time="([^"]+)"/g)].map((m) => [new Date(m[2]).toISOString(), Number(m[1]) / 100]) };
  },
  noaa: async (id) => { // NOAA tide predictions, hourly, metres NAVD88: the tide only, no storm surge
    const j = await json(`https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${id}&product=predictions&datum=NAVD&units=metric&time_zone=gmt&format=json&begin_date=${new Date(Date.now() - 3600e3).toISOString().slice(0, 13).replace(/-/g, '').replace('T', '%20')}:00&range=54&interval=h&application=liveye`);
    return { source: 'NOAA tide predictions', note: 'astronomical tide only, no storm surge', pts: (j.predictions ?? []).map((x) => [`${x.t.replace(' ', 'T')}:00Z`, Number(x.v)]) };
  },
};
async function refreshForecasts() {
  for (const w of waters) {
    if (!w.fc) continue;
    try {
      const [k, arg] = w.fc.split(':'), f = await FORECASTS[k](arg), now = Date.now();
      const pts = f.pts.filter(([t, v]) => Number.isFinite(v) && Date.parse(t) >= now - 3600e3 && Date.parse(t) <= now + 50 * 3600e3);
      if (!pts.length) { w.forecast = null; continue; }
      const peak = pts.reduce((a, p) => (p[1] > a[1] ? p : a));
      w.forecast = { source: f.source, note: f.note, at: new Date().toISOString(), points: pts.map(([t, v]) => [t, r2(v - (w.normal ?? 0))]),
        peak: { at: peak[0], level: r2(peak[1]), rise: r2(peak[1] - (w.normal ?? 0)) } };
    } catch (e) { console.warn('[flood] forecast', w.fc, e.message); }
  }
}
let chLatest = { at: 0, rows: [] };
GAUGES.ch = async (id) => { // BAFU hydrology via api.existenz.ch, m above sea level
  if (Date.now() - chLatest.at > 5 * 60_000) {
    const ids = [...new Set([...S.waters, ...(S.gauges ?? [])].map((w) => w.gauge).filter((g) => g?.startsWith('ch:')).map((g) => g.slice(3)))];
    const j = await json(`https://api.existenz.ch/apiv1/hydro/latest?locations=${ids.join(',')}&parameters=height&app=city-live-3d`);
    chLatest = { at: Date.now(), rows: j.payload ?? [] };
  }
  const r = chLatest.rows.find((x) => String(x.loc) === String(id) && x.par === 'height');
  return r ? { level: Number(r.val), at: new Date(r.timestamp * 1000).toISOString(), source: 'BAFU hydrology via existenz.ch (m a.s.l.)' } : null;
};
const gaugeInfo = []; // gauges that describe the city's water without a flat water to raise (rivers)
async function readGauge(g) { const [k, arg] = g.split(':'); return GAUGES[k]?.(arg) ?? null; }
async function refreshGauges() {
  for (const w of waters) if (w.gauge) { try { w.live = await readGauge(w.gauge); } catch (e) { console.warn('[flood] gauge', w.gauge, e.message); } }
  gaugeInfo.length = 0;
  for (const g of S.gauges ?? []) { try { const live = await readGauge(g.gauge); if (live) gaugeInfo.push({ name: g.name, live }); } catch (e) { console.warn('[flood] gauge', g.gauge, e.message); } }
}
// today's rise above normal, metres, when the gauge can be related to the model (else null)
const nowRise = (w) => (!w.live ? null : w.normal != null ? w.live.level - w.normal : TERRAIN ? w.live.level - w.base : null);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

/* ---------- sea / lake level ---------- */
// The water now: OSM water cells, plus (where OSM has none) the terrain around each named water up to its
// surface + a tolerance. Each water cell is a seed: the named sea / lakes flat at their level, other water
// (rivers, canals, ponds) at the lowest ground around it, since rivers slope.
const ready = () => H != null && seeds != null;
let permanent = null, seeds = null; // Uint8Array mask; { cell: Int32Array, surf: Float32Array, w: Int16Array: named water, -2 river, -1 other (ponds, canals: don't rise) }
function buildWater() {
  const tol = S.tol ?? 0.5, N = NX * NY;
  permanent = new Uint8Array(N);
  const owner = new Int16Array(N).fill(-1), q = new Int32Array(N);
  waters.forEach((w, k) => { // the named water: its OSM component, or the terrain's flat surface around its point
    if (owner[w.cell] >= 0) return;
    const lim = w.base + tol, osm = waterMask?.[w.cell];
    let head = 0, tail = 0;
    q[tail++] = w.cell; owner[w.cell] = k;
    while (head < tail) {
      const i = q[head++], r = (i / NX) | 0, c = i - r * NX;
      for (const j of [c > 0 ? i - 1 : -1, c < NX - 1 ? i + 1 : -1, r > 0 ? i - NX : -1, r < NY - 1 ? i + NX : -1]) {
        if (j < 0 || owner[j] >= 0) continue;
        if (osm ? !waterMask[j] : !(H[j] <= lim)) continue;
        // absolute heights (US): OSM water is one network, harbour to the ponds upstream; the sea only owns
        // what lies near its level (the terrain holds bathymetry or the flattened surface over water)
        if (osm && S.absolute && !(H[j] <= lim)) continue;
        owner[j] = k; q[tail++] = j;
      }
    }
  });
  const cell = [], surf = [], wi = [];
  for (let i = 0; i < N; i++) {
    if (owner[i] >= 0) { permanent[i] = 1; cell.push(i); surf.push(waters[owner[i]].base); wi.push(owner[i]); continue; }
    if (!waterMask?.[i]) continue;
    const r = (i / NX) | 0, c = i - r * NX;
    let m = Infinity;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < NY && cc >= 0 && cc < NX) m = Math.min(m, H[rr * NX + cc]); }
    permanent[i] = 1; cell.push(i); surf.push(m); wi.push(waterMask[i] === 2 && S.riversRise !== false ? -2 : -1);
  }
  // Water the mask misses: harbour basins just outside a lake's or the sea's outline, a river's bed beside
  // its one-cell OSM line. Ground next to water that lies at or below that water's surface (+0.2 m) is
  // water too, out to 300 m from a named water and 40 m from a river or pond (so it can't run down a
  // valley). Otherwise the cloudburst model takes them for empty pits and fills them from whole hillsides.
  const dist = new Uint16Array(N);
  for (let head = 0; head < cell.length; head++) {
    const i = cell[head], s0 = surf[head], w0 = wi[head], d = dist[i] + 1;
    if (d > (w0 >= 0 ? 30 : 4)) continue;
    const r = (i / NX) | 0, c = i - r * NX;
    for (const j of [c > 0 ? i - 1 : -1, c < NX - 1 ? i + 1 : -1, r > 0 ? i - NX : -1, r < NY - 1 ? i + NX : -1]) {
      if (j < 0 || permanent[j] || !(H[j] <= s0 + 0.2)) continue;
      permanent[j] = 1; dist[j] = d; cell.push(j); surf.push(s0); wi.push(w0);
    }
  }
  seeds = { cell: Int32Array.from(cell), surf: Float32Array.from(surf), w: Int16Array.from(wi) };
}
// Flooding from the nearest water: all water cells start at once (each at its own surface + the
// rise) and spread outwards one ring of cells at a time; a cell takes the level of the
// first water that reaches it, through cells below that level. So land by a river compares with that
// stretch of the river, and a lake's level never runs down the river that drains it.
const seaCache = new Map();
function seaScenario(rise) {
  const key = `v4|${rise.toFixed(1)}`;
  if (seaCache.has(key)) return seaCache.get(key);
  // a water spreads only over ground between its normal surface and the raised level: ground lower than
  // its surface (downhill of a stream, below a pond on a hill) is drained by it, not flooded from it
  const N = NX * NY, lv = new Float32Array(N).fill(NaN), sf = new Float32Array(N), q = new Int32Array(N);
  let head = 0, tail = 0;
  for (let k = 0; k < seeds.cell.length; k++) {
    const i = seeds.cell[k];
    lv[i] = seeds.surf[k] + (seeds.w[k] === -1 ? 0 : rise); sf[i] = seeds.surf[k];
    q[tail++] = i;
  }
  while (head < tail) {
    const i = q[head++], r = (i / NX) | 0, c = i - r * NX, l = lv[i], f = sf[i] - 0.3;
    for (const j of [c > 0 ? i - 1 : -1, c < NX - 1 ? i + 1 : -1, r > 0 ? i - NX : -1, r < NY - 1 ? i + NX : -1]) {
      if (j < 0 || !Number.isNaN(lv[j]) || !(H[j] < l) || H[j] < f) continue;
      lv[j] = l; sf[j] = sf[i]; q[tail++] = j;
    }
  }
  const depth = new Float32Array(N);
  // water above the source's normal surface only: ground a little below a pond's or the sea's surface (wet
  // already, or a terrain artefact) counts only for what the scenario adds, not as flooded at rise 0
  for (let i = 0; i < N; i++) if (!permanent[i] && !Number.isNaN(lv[i])) depth[i] = Math.max(0, lv[i] - Math.max(H[i], sf[i]));
  const res = { kind: 'sea', rise, depth, levels: waters.map((w) => ({ name: w.name, rise_now_m: r2(nowRise(w)) })) };
  if (seaCache.size > 60) seaCache.delete(seaCache.keys().next().value);
  seaCache.set(key, res);
  return res;
}

/* ---------- cloudburst (Bluespot screening) ---------- */
// Priority-flood (Barnes et al. 2014) from the grid edge and the permanent water: each cell is reached from
// a neighbour at a lower or equal filled level, which is the way its water runs out (`par`). Cells whose
// filled level is above their height are depressions. Walking the cells in the order they were reached
// (outlet first) labels each cell with the depression its water runs into first.
let bs = null; // { fill, par, dep (Int32: depression id or -1), order, deps: [{ cells, cap, catch, down }] }
class Heap { // min-heap of [key, cell, seq] in parallel arrays
  constructor(n) { this.k = new Float64Array(n); this.v = new Int32Array(n); this.n = 0; }
  push(k, v) { let i = this.n++; while (i > 0) { const p = (i - 1) >> 1; if (this.k[p] <= k) break; this.k[i] = this.k[p]; this.v[i] = this.v[p]; i = p; } this.k[i] = k; this.v[i] = v; }
  pop() {
    const v = this.v[0], k = this.k[--this.n], x = this.v[this.n];
    let i = 0;
    for (;;) { let c = 2 * i + 1; if (c >= this.n) break; if (c + 1 < this.n && this.k[c + 1] < this.k[c]) c++; if (this.k[c] >= k) break; this.k[i] = this.k[c]; this.v[i] = this.v[c]; i = c; }
    this.k[i] = k; this.v[i] = x;
    return v;
  }
}
function buildBluespot() {
  const N = NX * NY, fill = new Float32Array(N), par = new Int32Array(N).fill(-2), order = new Int32Array(N);
  const heap = new Heap(N), seen = new Uint8Array(N);
  let tick = 0; // ties broken by insertion order so flats drain in the order they were reached
  const EPS = 1e-6;
  for (let i = 0; i < N; i++) {
    const r = (i / NX) | 0, c = i - r * NX;
    if (permanent[i] || r === 0 || c === 0 || r === NY - 1 || c === NX - 1) { seen[i] = 1; fill[i] = H[i]; par[i] = -1; heap.push(H[i] + (tick++) * 1e-12, i); }
  }
  let n = 0;
  while (heap.n) {
    const i = heap.pop();
    order[n++] = i;
    const r = (i / NX) | 0, c = i - r * NX;
    for (const j of [c > 0 ? i - 1 : -1, c < NX - 1 ? i + 1 : -1, r > 0 ? i - NX : -1, r < NY - 1 ? i + NX : -1]) {
      if (j < 0 || seen[j]) continue;
      seen[j] = 1; par[j] = i;
      fill[j] = Math.max(H[j], fill[i] + EPS);
      heap.push(fill[j] + (tick++) * 1e-12, j);
    }
  }
  // depressions: connected cells filled ≥ 5 cm above the ground. Pits under 10 cells (1,000 m²) are left out:
  // in the terrain meshes they are mostly artefacts (swisstopo's has many 3-5 m deep, 2-3 cells wide), and
  // the rain on them runs on downstream instead.
  const dep = new Int32Array(N).fill(-1), deps = [];
  const q = new Int32Array(N);
  for (let s = 0; s < N; s++) {
    if (dep[s] !== -1 || fill[s] - H[s] < 0.05) continue; // -1: not yet seen; -2: a pit too small to count
    const id = deps.length, cells = [];
    let head = 0, tail = 0;
    q[tail++] = s; dep[s] = id;
    while (head < tail) {
      const i = q[head++]; cells.push(i);
      const r = (i / NX) | 0, c = i - r * NX;
      for (const j of [c > 0 ? i - 1 : -1, c < NX - 1 ? i + 1 : -1, r > 0 ? i - NX : -1, r < NY - 1 ? i + NX : -1]) {
        if (j < 0 || dep[j] !== -1 || fill[j] - H[j] < 0.05) continue;
        dep[j] = id; q[tail++] = j;
      }
    }
    if (cells.length < 10) { for (const i of cells) dep[i] = -2; continue; }
    let cap = 0;
    for (const i of cells) cap += (fill[i] - H[i]) * AREA;
    deps.push({ cells: Int32Array.from(cells), cap, catch: 0, down: -1, first: Infinity });
  }
  // catchments and where each depression spills to
  const lab = new Int32Array(N).fill(-1), pos = new Int32Array(N);
  for (let k = 0; k < n; k++) pos[order[k]] = k;
  for (let k = 0; k < n; k++) {
    const i = order[k];
    lab[i] = dep[i] >= 0 ? dep[i] : par[i] >= 0 ? lab[par[i]] : -1;
    if (lab[i] >= 0) deps[lab[i]].catch += AREA;
    if (dep[i] >= 0 && k < deps[dep[i]].first) deps[dep[i]].first = k;
  }
  for (const d of deps) { const i = order[d.first], p = par[i]; d.down = p >= 0 ? lab[p] : -1; }
  bs = { fill, par, dep, deps, pos };
  console.log(`[flood] ${CITY.id}: ${deps.length} depressions, ${(deps.reduce((s, d) => s + d.cap, 0) / 1e6).toFixed(2)} Mm³ storage`);
}
const rainCache = new Map();
function rainScenario(mm) {
  const key = mm.toFixed(0);
  if (rainCache.has(key)) return rainCache.get(key);
  const { deps } = bs, R = mm / 1000;
  const inflow = new Float64Array(deps.length), store = new Float64Array(deps.length);
  for (let d = 0; d < deps.length; d++) inflow[d] = R * deps[d].catch;
  // upstream first (reached last by the flood fill): fill, pass the overflow on
  const ord = deps.map((d, i) => i).sort((a, b) => deps[b].first - deps[a].first);
  for (const d of ord) {
    store[d] = Math.min(deps[d].cap, inflow[d]);
    const over = inflow[d] - store[d];
    if (over > 0 && deps[d].down >= 0) inflow[deps[d].down] += over;
  }
  const depth = new Float32Array(NX * NY);
  for (let d = 0; d < deps.length; d++) {
    if (store[d] <= 0) continue;
    const cells = deps[d].cells;
    if (store[d] >= deps[d].cap - 1e-6) { for (const i of cells) depth[i] = bs.fill[i] - H[i]; continue; }
    // the level that holds this volume: bisection between the lowest ground and the spill level
    let lo = Infinity, hi = -Infinity;
    for (const i of cells) { lo = Math.min(lo, H[i]); hi = Math.max(hi, bs.fill[i]); }
    for (let it = 0; it < 30; it++) {
      const mid = (lo + hi) / 2;
      let v = 0;
      for (const i of cells) v += Math.max(0, Math.min(mid, bs.fill[i]) - H[i]) * AREA;
      if (v > store[d]) hi = mid; else lo = mid;
    }
    for (const i of cells) depth[i] = Math.max(0, Math.min(lo, bs.fill[i]) - H[i]);
  }
  const res = { kind: 'rain', mm, depth };
  if (rainCache.size > 40) rainCache.delete(rainCache.keys().next().value);
  rainCache.set(key, res);
  return res;
}

/* ---------- outputs ---------- */
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export function floodInfo() {
  return {
    ready: ready(), box: { south: S0, west: W0, north: N0, east: E0 }, cell: CELL, nx: NX, ny: NY,
    source: TERRAIN ? (CITY.id === 'helsinki' ? 'City of Helsinki terrain model (N2000)' : 'swisstopo terrain (swissALTI3D)') : S.absolute ? 'AWS Terrain Tiles (USGS 3DEP, NAVD88)' : 'AWS Terrain Tiles (mixed global sources)',
    quality: TERRAIN ? 'bare ground from the city / national terrain model' : S.absolute ? 'USGS bare-earth elevation at ~10 m, resampled; levels relative to NAVD88 (about mean sea level)' : 'coarse: a global elevation mosaic that may include buildings and trees; heights relative to each water',
    waters: waters.map((w) => ({ name: w.name, normal: w.normal, now: r2(nowRise(w)), live: w.live, forecast: w.forecast, events: w.events })),
    rain_events: S.rain ?? [], gauges: gaugeInfo, rivers: riverNames,
  };
}
function scenario(q) {
  if (!ready()) return null;
  if (q.rain != null) return bs ? rainScenario(clamp(Number(q.rain) || 0, 0, 300)) : null;
  return seaScenario(clamp(Math.round((Number(q.rise) || 0) * 10) / 10, 0, 8));
}
// depth → RGBA: light blue at a few cm, deep blue past 2 m; under 3 cm left clear
export function floodPng(q) {
  const s = scenario(q);
  if (!s) return null;
  const png = new PNG({ width: NX, height: NY });
  const d = png.data;
  for (let i = 0; i < s.depth.length; i++) {
    const v = s.depth[i];
    if (!(v > 0.03)) continue;
    const t = clamp(v / 2, 0, 1), o = i * 4;
    d[o] = Math.round(120 - 100 * t); d[o + 1] = Math.round(200 - 120 * t); d[o + 2] = Math.round(255 - 60 * t); d[o + 3] = Math.round(120 + 110 * t);
  }
  return PNG.sync.write(png, { deflateLevel: 6 });
}
const depthAt = (s, lat, lon) => { // deepest water within ~20 m (a stop on the pavement next to a flooded street counts)
  const i = cellOf(lat, lon);
  if (i < 0) return null;
  const r = (i / NX) | 0, c = i - r * NX;
  let m = 0;
  for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < NY && cc >= 0 && cc < NX) m = Math.max(m, s.depth[rr * NX + cc]); }
  return m;
};
export function floodImpact(q, { limit = 40 } = {}) {
  const s = scenario(q);
  if (!s) return { error: ready() ? 'the cloudburst model is still being built' : 'the height grid is still loading' };
  let cells = 0, deep = 0, max = 0;
  for (const v of s.depth) if (v > 0.1) { cells++; if (v > 0.5) deep++; if (v > max) max = v; }
  const hit = (type) => [...graph.nodes.values()].filter((n) => n.type === type && n.lat != null)
    .map((n) => ({ n, d: depthAt(s, n.lat, n.lon) })).filter((x) => x.d != null && x.d > 0.1).sort((a, b) => b.d - a.d);
  const st = hit('station'), pl = hit('place');
  const lines = new Map(), districts = new Map();
  for (const { n } of [...st, ...pl]) for (const e of graph.out.get(n.id) ?? []) if (e.rel === 'IN') { const dn = graph.nodes.get(e.dst)?.name; if (dn) districts.set(dn, (districts.get(dn) ?? 0) + 1); }
  for (const { n } of st) for (const e of graph.inn.get(n.id) ?? []) if (e.rel === 'SERVES') { const l = graph.nodes.get(e.src); if (l) lines.set(l.name, l.props?.mode ?? null); }
  const brief = ({ n, d }) => ({ id: n.id, name: n.name, ...(n.props?.category ? { category: n.props.category } : {}), depth_m: Math.round(d * 100) / 100, lat: Math.round(n.lat * 1e5) / 1e5, lon: Math.round(n.lon * 1e5) / 1e5 });
  return {
    scenario: s.kind === 'sea' ? { kind: 'sea or lake level', rise_m: s.rise, waters: s.levels } : { kind: 'cloudburst', rain_mm: s.mm },
    flooded_km2: Math.round((cells * AREA) / 1e4) / 100, deeper_than_50cm_km2: Math.round((deep * AREA) / 1e4) / 100, max_depth_m: Math.round(max * 100) / 100,
    area_note: `inside the modelled area (${((E0 - W0) * M_LAT * Math.cos((((S0 + N0) / 2) * Math.PI) / 180) / 1000).toFixed(0)} × ${((N0 - S0) * M_LAT / 1000).toFixed(0)} km around the centre)`,
    stations: { count: st.length, list: st.slice(0, limit).map(brief) },
    lines: [...lines].map(([name, mode]) => ({ name, mode })).slice(0, 80),
    places: { count: pl.length, list: pl.slice(0, limit).map(brief) },
    districts: [...districts].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([name, n]) => ({ name, flooded_stations_and_places: n })),
    model: s.kind === 'sea'
      ? 'Connected flooding: water spreads from the sea / lake to land below the level only where it can flow. Defences, drainage and wave run-up are not modelled.'
      : 'Bluespot screening: rain runs downhill and fills the depressions it reaches, overflowing downstream. No sewers, infiltration or timing; where water collects, not a forecast.',
    heights: floodInfo().source,
  };
}
export function floodRoutes(app) {
  app.get('/api/flood', (_req, res) => res.json(floodInfo()));
  app.get('/api/flood/map.png', (req, res) => {
    const b = floodPng(req.query);
    if (!b) return res.status(503).json({ error: 'not ready' });
    res.type('png').set('Cache-Control', 'public, max-age=300').send(b);
  });
  app.get('/api/flood/impact', (req, res) => res.json(floodImpact(req.query, { limit: 25 })));
}

export function startFlood() {
  const go = async () => {
    try {
      H = await loadDem();
      setupWaters();
      await loadWaterMask().catch((e) => console.warn('[flood] water mask', e.message, '(terrain only)'));
      buildWater();
      await refreshGauges();
      setInterval(() => refreshGauges().catch(() => {}), 10 * 60_000).unref();
      await refreshForecasts();
      setInterval(() => refreshForecasts().catch(() => {}), 60 * 60_000).unref();
      setTimeout(() => { try { buildBluespot(); } catch (e) { console.warn('[flood] bluespot', e.message); } }, 1000);
    } catch (e) {
      console.warn('[flood]', e.message, '(retry in 10 min)');
      setTimeout(go, 10 * 60_000);
    }
  };
  setTimeout(go, 45_000 + Math.max(0, Object.keys(SETUP).indexOf(CITY.id)) * 20_000); // after start-up, cities staggered
}
