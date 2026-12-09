// OSM 3D buildings for cities without an open 3D model (Oslo, Stockholm, Copenhagen…), from OpenFreeMap's
// keyless OpenMapTiles vector tiles (ODbL, © OpenStreetMap contributors). Layer `building`: footprint plus
// render_height / render_min_height in metres (OSM height or levels, else a default), hide_3d for parts
// drawn by another feature.
//
// z14 tiles over the city's buildingBox are fetched once a week (cached on disk), each building is clipped
// to its tile (vector tiles repeat edge geometry in a buffer) and the result is served in z13 chunks in
// the same shape as Tallinn's ETAK buildings, so public/buildings.js draws both:
//   GET /api/buildings      → { at, source, tiles: [{ i, bbox, n }] }
//   GET /api/buildings/:i   → [[height, type, address, [lon,lat,…], minHeight], …]
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CACHE_DIR } from './config.js';
import { mark, poll } from './sources.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
const Z = 14, CHUNK_Z = 13; // z13 chunks: ~2–5k buildings each, so the nearest appear within seconds
const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
const r6 = (v) => Math.round(v * 1e6) / 1e6;

// Sutherland–Hodgman: clip a ring ([[lon,lat],…], not closed) to a lon/lat rectangle
function clip(ring, w, s, e, n) {
  const edges = [
    [(p) => p[0] >= w, (a, b) => [w, a[1] + ((b[1] - a[1]) * (w - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= e, (a, b) => [e, a[1] + ((b[1] - a[1]) * (e - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= s, (a, b) => [a[0] + ((b[0] - a[0]) * (s - a[1])) / (b[1] - a[1]), s]],
    [(p) => p[1] <= n, (a, b) => [a[0] + ((b[0] - a[0]) * (n - a[1])) / (b[1] - a[1]), n]],
  ];
  let out = ring;
  for (const [inside, cut] of edges) {
    const src = out; out = [];
    for (let i = 0; i < src.length; i++) {
      const a = src[i], b = src[(i + 1) % src.length];
      if (inside(b)) { if (!inside(a)) out.push(cut(a, b)); out.push(b); }
      else if (inside(a)) out.push(cut(a, b));
    }
    if (out.length < 3) return null;
  }
  return out;
}

let tileUrl = null;
async function template() {
  if (tileUrl) return tileUrl;
  const j = await (await fetch('https://tiles.openfreemap.org/planet', { headers: UA, signal: AbortSignal.timeout(20_000) })).json();
  tileUrl = j.tiles[0]; // dated path, e.g. …/planet/20261122_124456_pt/{z}/{x}/{y}.pbf
  return tileUrl;
}

async function fetchTile(x, y) {
  const url = (await template()).replace('{z}', Z).replace('{x}', x).replace('{y}', y);
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30_000) });
  if (r.status === 404 || r.status === 204) return [];
  if (!r.ok) throw new Error(`${r.status} OpenFreeMap`);
  const layer = new VectorTile(new Pbf(new Uint8Array(await r.arrayBuffer()))).layers.building;
  if (!layer) return [];
  const w = x2lon(x, Z), e = x2lon(x + 1, Z), n = y2lat(y, Z), s = y2lat(y + 1, Z);
  const out = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.properties.hide_3d) continue;
    const gj = f.toGeoJSON(x, y, Z).geometry;
    const polys = gj.type === 'Polygon' ? [gj.coordinates] : gj.type === 'MultiPolygon' ? gj.coordinates : [];
    const h = Number(f.properties.render_height) || 0, minH = Number(f.properties.render_min_height) || 0;
    for (const p of polys) {
      const ring = clip(p[0].slice(0, -1), w, s, e, n);
      if (!ring) continue;
      out.push([Math.round(h * 10) / 10, 0, null, ring.flatMap(([lo, la]) => [r6(lo), r6(la)]), Math.round(minH * 10) / 10]);
    }
  }
  return out;
}

const toTiles = (chunks) => [...chunks].map(([k, list]) => {
  const [cx, cy] = k.split('/').map(Number);
  return { bbox: [x2lon(cx, CHUNK_Z), y2lat(cy + 1, CHUNK_Z), x2lon(cx + 1, CHUNK_Z), y2lat(cy, CHUNK_Z)].map(r6), n: list.length, body: JSON.stringify(list) };
});

export function startOsmBuildings(city) {
  const store = { at: null, source: 'osm', chunkZ: null, tiles: [] };
  const CACHE = `${CACHE_DIR}/${city.id}-buildings.json`;
  const b = city.buildingBox ?? city.bbox;
  async function load() {
    const x0 = lon2x(b.minLon, Z), x1 = lon2x(b.maxLon, Z), y0 = lat2y(b.maxLat, Z), y1 = lat2y(b.minLat, Z);
    const chunks = new Map(); // chunk key → buildings
    let done = 0;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      let list;
      for (let tries = 0; ; tries++) {
        try { list = await fetchTile(x, y); break; } catch (e) { if (tries >= 2) throw e; }
      }
      const k = `${x >> (Z - CHUNK_Z)}/${y >> (Z - CHUNK_Z)}`;
      if (list.length) (chunks.get(k) ?? chunks.set(k, []).get(k)).push(...list);
      if (++done % 50 === 0) console.log(`[buildings] ${city.name}: ${done}/${(x1 - x0 + 1) * (y1 - y0 + 1)} tiles`);
    }
    store.tiles = toTiles(chunks);
    store.chunkZ = CHUNK_Z;
    store.at = new Date().toISOString();
    try { mkdirSync(dirname(CACHE), { recursive: true }); writeFileSync(CACHE, JSON.stringify(store)); } catch (e) { console.warn('[buildings] cache write', e.message); }
    mark('buildings', true, store.tiles.reduce((a, t) => a + t.n, 0));
  }
  try {
    Object.assign(store, JSON.parse(readFileSync(CACHE, 'utf8')));
    if (store.chunkZ !== CHUNK_Z) { // cache from an older chunk size: regroup without refetching
      const chunks = new Map();
      for (const t of store.tiles) for (const b2 of JSON.parse(t.body)) {
        const k = `${lon2x(b2[3][0], CHUNK_Z)}/${lat2y(b2[3][1], CHUNK_Z)}`;
        (chunks.get(k) ?? chunks.set(k, []).get(k)).push(b2);
      }
      store.tiles = toTiles(chunks);
      store.chunkZ = CHUNK_Z;
      writeFileSync(CACHE, JSON.stringify(store));
    }
    mark('buildings', true, store.tiles.reduce((a, t) => a + t.n, 0));
  } catch { /* first run */ }
  const age = store.at ? Date.now() - Date.parse(store.at) : Infinity;
  setTimeout(() => poll('buildings', 7 * 24 * 3600e3, load), age < 7 * 24 * 3600e3 ? 7 * 24 * 3600e3 - age : 0);
  return store;
}

// Shared routes for any { at, source, tiles } building store (OSM here, ETAK in server/tallinn.js)
export function buildingRoutes(app, store) {
  app.get('/api/buildings', (_req, res) => res.json({ at: store.at, source: store.source, tiles: store.tiles.map((t, i) => ({ i, bbox: t.bbox, n: t.n })) }));
  app.get('/api/buildings/:i', (req, res) => {
    const t = store.tiles[Number(req.params.i)];
    t ? res.type('json').set('Cache-Control', 'private, max-age=86400').send(t.body) : res.sendStatus(404);
  });
}
