// Public transport for cities without an open vehicle-position feed (Oslo, Stockholm, Copenhagen): the
// Transitous journey planner (https://transitous.org, community-run MOTIS over the national GTFS plus
// their realtime: Entur for Oslo, Rejseplanen/SIRI for Copenhagen, Trafiklab timetables for Stockholm).
//
// /api/v1/map/trips returns, for a bbox and time window, every stop-to-stop hop of every trip: departure and
// arrival (realtime where known, else scheduled) and the hop's track as an encoded polyline. We fetch a
// few-minute window every 45 s and, every 2 s, place each trip on the hop it is running now, by time
// along the polyline (dwelling at the stop between hops). So positions are predicted from live times, not
// GPS: the card says so, and whether the times are realtime or timetable only.
//
// Like Helsinki's HSL timetable it also gives: each trip's track (hops joined as they come into the window,
// so vehicles snap to it and 3D models follow the rails: `sn`), the stops layer (/v1/map/stops), departure
// boards (/v1/stoptimes) and a clicked vehicle's whole trip with stops and times (/v5/trip).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CITIES } from './cities.js';
import { CACHE_DIR } from './config.js';
import { hooks, mark, poll, state } from './sources.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
const BASE = 'https://api.transitous.org/api';
const API = `${BASE}/v1/map/trips`;
const MODE = {
  BUS: 'bus', COACH: 'bus', TRAM: 'tram', FUNICULAR: 'tram', SUBWAY: 'metro', FERRY: 'ferry',
  METRO: 'train', // MOTIS "METRO" = suburban rail (S-tog, pendeltåg)
  RAIL: 'train', REGIONAL_RAIL: 'train', REGIONAL_FAST_RAIL: 'train', HIGHSPEED_RAIL: 'train', LONG_DISTANCE: 'train', NIGHT_RAIL: 'train', SUBURBAN: 'train',
};
const BEFORE = 3 * 60_000, AHEAD = 3 * 60_000;

function decode(str, precision = 5) { // Google encoded polyline → [[lat, lon], …]
  const pts = [], f = 10 ** precision;
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const k of [0, 1]) {
      let b, shift = 0, res = 0;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = res & 1 ? ~(res >> 1) : res >> 1;
      if (k === 0) lat += d; else lon += d;
    }
    pts.push([lat / f, lon / f]);
  }
  return pts;
}
const M_LAT = 111_320;
const dist = (a, b) => Math.hypot((a[0] - b[0]) * M_LAT, (a[1] - b[1]) * M_LAT * Math.cos((a[0] * Math.PI) / 180));
const bearing = (a, b) => (Math.atan2((b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180), b[0] - a[0]) * 180) / Math.PI;

/* ---------- shapes: registry served at /api/shape/:idx (same format as the HSL GTFS shapes) ---------- */
const shapes = new Map(); // idx → { pts: delta-coded micro-degrees [lon, lat, …], used }
let nextShape = 1;
function addShape(pts) { // pts [[lat, lon], …]
  const out = [];
  let pl = 0, pa = 0;
  for (const [la, lo] of pts) { const x = Math.round(lo * 1e6), y = Math.round(la * 1e6); out.push(x - pl, y - pa); pl = x; pa = y; }
  const idx = nextShape++;
  shapes.set(idx, { idx, pts: out, used: Date.now() });
  return idx;
}
export function transitousShape(idx) {
  const s = shapes.get(idx);
  if (!s) return null;
  s.used = Date.now();
  return { idx: s.idx, pts: s.pts };
}
setInterval(() => { // shapes nobody asked for in 30 min are gone (a client still showing one just refetches the trip)
  const old = Date.now() - 30 * 60_000;
  for (const [k, v] of shapes) if (v.used < old) shapes.delete(k);
}, 5 * 60_000).unref();

// Per-trip track: the hops seen so far joined end to end. It only grows (later hops append), so distances
// along it stay valid and a vehicle glides on; a grown track gets a new shape idx.
const tracks = new Map(); // tripId → { hops: Map key → hop, idx, offs: Map key → metres, seen }
const hopKey = (h) => `${h.from}|${h.sdep}`;
function updateTrack(id, hops, now) {
  let tr = tracks.get(id);
  if (!tr) tracks.set(id, (tr = { hops: new Map(), idx: null, offs: new Map(), seen: now }));
  tr.seen = now;
  let grown = false;
  for (const h of hops) if (!tr.hops.has(hopKey(h))) { tr.hops.set(hopKey(h), h); grown = true; }
  if (!grown && tr.idx != null) return tr;
  const list = [...tr.hops.values()].sort((a, b) => a.sdep - b.sdep);
  const pts = [];
  let off = 0;
  tr.offs.clear();
  for (const h of list) {
    tr.offs.set(hopKey(h), off);
    for (let i = pts.length && dist(pts.at(-1), h.pts[0]) < 1 ? 1 : 0; i < h.pts.length; i++) pts.push(h.pts[i]);
    off += h.len;
    // a gap between hops (rare: a hop missing from the window) is bridged straight; count it in the offset
    const nx = list[list.indexOf(h) + 1];
    if (nx) off += dist(h.pts.at(-1), nx.pts[0]);
  }
  tr.idx = addShape(pts);
  tr.pts = pts; tr.cum = [0];
  for (let i = 1; i < pts.length; i++) tr.cum.push(tr.cum[i - 1] + dist(pts[i - 1], pts[i]));
  return tr;
}

let trips = new Map(); // tripId → { mode, route, color, rt, hops: [{ dep, arr, sdep, pts, cum, len, to }] }, hops sorted
const feed = { at: null, realtimeShare: null };

async function load(city) {
  const b = city.transitBox ?? city.bbox, now = Date.now();
  const url = `${API}?min=${b.minLat},${b.minLon}&max=${b.maxLat},${b.maxLon}&zoom=14`
    + `&startTime=${new Date(now - BEFORE).toISOString()}&endTime=${new Date(now + AHEAD).toISOString()}`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(25_000) });
  if (!r.ok) throw new Error(`${r.status} Transitous`);
  const segs = await r.json();
  if (!Array.isArray(segs)) throw new Error('Transitous: unexpected answer');
  const next = new Map(), seen = new Set(), seenHops = [];
  let rt = 0;
  for (const s of segs) {
    const mode = MODE[s.mode];
    const trip = s.trips?.[0];
    if (!mode || !trip || !s.polyline) continue;
    // the same train can come from two national feeds (e.g. Øresund trains): keep one copy
    const dedupe = `${mode}|${trip.routeShortName}|${s.departure}|${s.from?.name}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    // for the knowledge graph (server/graph.js): which line runs between which two stations
    if (s.from?.name && s.to?.name) seenHops.push({ mode, line: trip.routeShortName || trip.displayName || null,
      from: { name: s.from.name, lat: s.from.lat, lon: s.from.lon }, to: { name: s.to.name, lat: s.to.lat, lon: s.to.lon } });
    const pts = decode(s.polyline);
    if (pts.length < 2) continue;
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const t = next.get(trip.tripId) ?? next.set(trip.tripId, { mode, route: trip.routeShortName || trip.displayName || null, color: s.routeColor ? `#${s.routeColor}` : null, rt: !!s.realTime, hops: [] }).get(trip.tripId);
    t.hops.push({ dep: Date.parse(s.departure), arr: Date.parse(s.arrival), sdep: Date.parse(s.scheduledDeparture ?? s.departure), pts, cum, len: cum.at(-1), from: s.from?.name, to: s.to?.name });
    if (s.realTime) { t.rt = true; rt++; }
  }
  for (const t of next.values()) if (t.mode === 'tram' && t.route) tramRoutes.add(t.route);
  for (const [id, t] of next) { t.hops.sort((a, b2) => a.dep - b2.dep); t.track = updateTrack(id, t.hops, now); }
  for (const [id, tr] of tracks) if (now - tr.seen > 10 * 60_000) tracks.delete(id);
  hooks.hops?.(seenHops);
  trips = next;
  feed.at = new Date().toISOString();
  feed.realtimeShare = segs.length ? Math.round((rt / segs.length) * 100) / 100 : null;
}

function place() {
  const now = Date.now(), out = new Map();
  for (const [id, t] of trips) {
    let h = null, frac = 0, dwell = false;
    for (let i = 0; i < t.hops.length; i++) {
      const x = t.hops[i];
      if (now >= x.dep && now < x.arr) { h = x; frac = (now - x.dep) / Math.max(1, x.arr - x.dep); break; }
      const nx = t.hops[i + 1];
      if (now >= x.arr && nx && now < nx.dep) { h = x; frac = 1; dwell = true; break; } // at the stop
    }
    if (!h) continue;
    const want = frac * h.len;
    let k = 1;
    while (k < h.pts.length - 1 && h.cum[k] < want) k++;
    const a = h.pts[k - 1], b = h.pts[k], seg = h.cum[k] - h.cum[k - 1];
    const f = seg > 0 ? Math.min(1, Math.max(0, (want - h.cum[k - 1]) / seg)) : 0;
    const lat = a[0] + (b[0] - a[0]) * f, lon = a[1] + (b[1] - a[1]) * f;
    const prev = state.hsl.get(id);
    out.set(id, {
      id, mode: t.mode, route: t.route, color: t.color, dest: h.to ?? null, next: dwell ? null : h.to,
      sn: t.track?.offs.has(hopKey(h)) ? [t.track.idx, Math.round(t.track.offs.get(hopKey(h)) + want)] : null,
      lat, lon, hdg: (bearing(a, b) + 360) % 360,
      spd: dwell ? 0 : h.len / Math.max(1, (h.arr - h.dep) / 1000), // m/s, average over the hop
      delay: t.rt ? -Math.round((h.dep - h.sdep) / 1000) : null, // seconds ahead of schedule (HSL convention)
      predicted: true, realtime: t.rt,
      t: prev && prev.lat === lat && prev.lon === lon ? prev.t : now, seen: now,
    });
  }
  if (gps.list && Date.now() - gps.at < 60_000) mergeGps(out, trips);
  state.hsl.clear();
  for (const [k, v] of out) state.hsl.set(k, v);
  hooks.vehicles?.([...out.values()]);
  mark('transit', true, out.size);
}

/* ---------- real GPS where a city has an open feed (Tampere: ITS Factory; Boston: MBTA) ---------- */
// Each GPS vehicle takes over its predicted vehicle: the same trip where the feed names it (MBTA), else the
// nearest of the same line within 2 km (ITS Factory has no GTFS trip id). It inherits the trip (so the card
// shows the trip's stops and route line), its delay if the feed has none, and its track (the position is
// projected onto it, so 3D models follow the rails). Predicted vehicles the feed covers but that it didn't
// report are dropped: with GPS, a vehicle not reporting is more likely not running than missing.
// Tampere: buses, trams and (from Digitraffic) trains; Boston: every MBTA trip, not Amtrak or coaches.
const gps = { list: null, at: 0, source: null };
const GPS = {
  itsfactory: { source: 'ITS Factory', every: 5000, covers: (v) => v.mode === 'bus' || v.mode === 'tram' || v.mode === 'train' },
  mbta: { source: 'MBTA', every: 10_000, covers: (v) => v.id.includes('_us-ma-MBTA_'), tripOf: (id) => id.split('_us-ma-MBTA_')[1] },
};
let CITY_GPS = null;
const tramRoutes = new Set(); // lines seen running as trams, for GPS vehicles not matched to a trip
const isoSecs = (d) => { // SIRI duration "-P0Y0M0DT0H1M51.000S" → seconds
  const m = /^(-)?P(?:\d+Y)?(?:\d+M)?(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(d ?? '');
  return m ? (m[1] ? -1 : 1) * ((+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) : null;
};
async function loadItsFactory() {
  const r = await fetch('https://data.itsfactory.fi/journeys/api/1/vehicle-activity?exclude-fields=monitoredVehicleJourney.onwardCalls', { headers: UA, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status} ITS Factory`);
  const j = await r.json();
  gps.list = (j.body ?? []).map((v) => {
    const m = v.monitoredVehicleJourney ?? {}, loc = m.vehicleLocation ?? {};
    const late = isoSecs(m.delay);
    return { id: m.vehicleRef, route: m.lineRef, lat: Number(loc.latitude), lon: Number(loc.longitude), hdg: m.bearing != null ? Number(m.bearing) : null,
      spd: m.speed != null ? Number(m.speed) / 3.6 : null, delay: late == null ? null : -Math.round(late), t: Date.parse(v.recordedAtTime) || Date.now() };
  }).filter((v) => v.id && Number.isFinite(v.lat) && Number.isFinite(v.lon) && v.lat !== 0);
  gps.at = Date.now();
  gps.source = 'ITS Factory';
  mark('gps', true, gps.list.length);
}
// MBTA V3 API without a key: 20 requests a minute per IP, so every 10 s, plus the routes once a day.
const MBTA = 'https://api-v3.mbta.com';
const MBTA_MODE = { 0: 'tram', 1: 'metro', 2: 'train', 3: 'bus', 4: 'ferry' };
let mbtaRoutes = null, mbtaRoutesAt = 0;
async function loadMbta() {
  if (!mbtaRoutes || Date.now() - mbtaRoutesAt > 86400e3) {
    const r = await fetch(`${MBTA}/routes?fields[route]=type,short_name,long_name,color`, { headers: UA, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${r.status} MBTA routes`);
    mbtaRoutes = new Map((await r.json()).data.map((x) => [x.id, { name: x.attributes.short_name || x.attributes.long_name, mode: MBTA_MODE[x.attributes.type] ?? 'bus', color: x.attributes.color ? `#${x.attributes.color}` : null }]));
    mbtaRoutesAt = Date.now();
  }
  const r = await fetch(`${MBTA}/vehicles?fields[vehicle]=latitude,longitude,bearing,speed,updated_at,label`, { headers: UA, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status} MBTA`);
  const b = CITIES.boston.bbox;
  gps.list = (await r.json()).data.map((v) => {
    const a = v.attributes, route = v.relationships?.route?.data?.id, rt = mbtaRoutes.get(route);
    return { id: v.id, label: a.label, route: rt?.name ?? route, mode: rt?.mode, color: rt?.color, trip: v.relationships?.trip?.data?.id ?? null,
      lat: a.latitude, lon: a.longitude, hdg: a.bearing, spd: a.speed, delay: null, t: Date.parse(a.updated_at) || Date.now() };
  }).filter((v) => Number.isFinite(v.lat) && v.lat >= b.minLat && v.lat <= b.maxLat && v.lon >= b.minLon && v.lon <= b.maxLon);
  gps.at = Date.now();
  gps.source = 'MBTA';
  mark('gps', true, gps.list.length);
}
function project(tr, lat, lon) { // nearest point on a track → metres along it, and the distance off it
  let best = { off: null, d: Infinity };
  const p = [lat, lon];
  for (let i = 1; i < tr.pts.length; i++) {
    const a = tr.pts[i - 1], b = tr.pts[i], kx = M_LAT * Math.cos((a[0] * Math.PI) / 180);
    const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * M_LAT, px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * M_LAT;
    const L = bx * bx + by * by, f = L ? Math.max(0, Math.min(1, (px * bx + py * by) / L)) : 0;
    const d = Math.hypot(px - f * bx, py - f * by);
    if (d < best.d) best = { off: tr.cum[i - 1] + f * Math.sqrt(L), d };
  }
  return best;
}
function mergeGps(out, tripsNow) {
  const P = GPS[CITY_GPS], byRoute = new Map(), byTrip = new Map();
  for (const v of out.values()) {
    if (!P.covers(v)) continue;
    if (P.tripOf) byTrip.set(P.tripOf(v.id), v);
    if (v.mode !== 'train' || !P.tripOf) (byRoute.get(v.route) ?? byRoute.set(v.route, []).get(v.route)).push(v);
  }
  const taken = new Set(), now = Date.now();
  for (const [k, v] of out) if (P.covers(v)) out.delete(k);
  for (const g of gps.list) {
    let m = g.trip ? byTrip.get(g.trip) ?? null : null, md = 2000;
    if (m && taken.has(m.id)) m = null;
    if (!m) for (const v of byRoute.get(g.route) ?? []) { const d = dist([g.lat, g.lon], [v.lat, v.lon]); if (d < md && !taken.has(v.id)) { m = v; md = d; } }
    if (m) taken.add(m.id);
    const tr = m ? tracks.get(m.id) : null;
    const pr = tr?.pts?.length > 1 ? project(tr, g.lat, g.lon) : null;
    const id = `gps:${g.id}`, prev = state.hsl.get(id);
    out.set(id, {
      id, mode: m?.mode ?? g.mode ?? (tramRoutes.has(g.route) ? 'tram' : 'bus'), route: m?.route ?? g.route, color: m?.color ?? g.color ?? null, dest: m?.dest ?? null, next: m?.next ?? null,
      sn: pr && pr.d < 40 ? [tr.idx, Math.round(pr.off)] : null,
      lat: g.lat, lon: g.lon, hdg: g.hdg ?? m?.hdg ?? 0, spd: g.spd ?? m?.spd ?? null, delay: g.delay ?? m?.delay ?? null,
      trip: m && tripsNow.has(m.id) ? m.id : null, gps: gps.source, predicted: false, realtime: true,
      t: prev && prev.lat === g.lat && prev.lon === g.lon ? prev.t : g.t, seen: now,
    });
  }
}

export function startTransitous(city) {
  CITY_GPS = city.gps ?? null;
  if (city.gps === 'itsfactory') poll('gps', GPS.itsfactory.every, loadItsFactory); // ~15 kB gzipped a call
  if (city.gps === 'mbta') poll('gps', GPS.mbta.every, loadMbta);
  // every 45 s (a volunteer-run service; ten cities share it, so their first requests are spread out rather
  // than all at start-up, which Transitous answers with 429): the ±3 min window always covers the gap
  const slot = Math.max(0, Object.keys(CITIES).indexOf(city.id));
  setTimeout(() => poll('transitous', 45_000, () => load(city)), (slot % 10) * 4500);
  setInterval(place, 2000);
  // stops once a day (cached on disk), after this city's first trips poll
  const stops = () => loadStops(city).catch((e) => { console.warn('[transitous] stops', e.message); setTimeout(stops, 10 * 60_000); });
  setTimeout(stops, (slot % 10) * 4500 + 20_000);
  setInterval(stops, 24 * 3600_000).unref();
}
export const transitousFeed = feed;

/* ---------- stops, departures, trips (Transitous routing API) ---------- */
const STOP_MODE = [ // a stop's mode for the map: the most important it serves
  [/RAIL|SUBURBAN|^METRO$|LONG_DISTANCE/, 'train'], [/SUBWAY/, 'metro'], [/TRAM|FUNICULAR/, 'tram'], [/FERRY/, 'ferry'], [/BUS|COACH/, 'bus'],
];
const stopMode = (modes = []) => STOP_MODE.find(([re]) => modes.some((m) => re.test(m)))?.[1] ?? null;
const get = async (url) => {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${r.status} Transitous`);
  return r.json();
};

let stopRows = null; // [id, code, name, lat, lon, mode, platform] like the HSL list
async function loadStops(city) {
  const file = `${CACHE_DIR}/${city.id}-stops.json`;
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (Date.now() - c.at < 24 * 3600_000 && c.index) { stopRows = c.rows; stopIndex = new Map(c.index); return; }
  }
  // the map endpoint caps its answer per call, so the transit box is asked for in a 4 × 4 grid, one call at a time
  const b = city.transitBox ?? city.bbox, N = 4, rows = new Map(), seen = new Set(), index = new Map();
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const la0 = b.minLat + ((b.maxLat - b.minLat) * i) / N, la1 = b.minLat + ((b.maxLat - b.minLat) * (i + 1)) / N;
    const lo0 = b.minLon + ((b.maxLon - b.minLon) * j) / N, lo1 = b.minLon + ((b.maxLon - b.minLon) * (j + 1)) / N;
    const list = await get(`${BASE}/v1/map/stops?min=${la0},${lo0}&max=${la1},${lo1}`);
    for (const x of list) {
      const mode = stopMode(x.modes);
      if (mode) index.set(x.stopId, [Math.round(x.lat * 1e6) / 1e6, Math.round(x.lon * 1e6) / 1e6, x.name]);
      // the same station from two national feeds (Zürich HB in the Swiss and the German one): keep one
      const dup = `${x.name}|${mode}|${Math.round(x.lat * 500)}|${Math.round(x.lon * 500)}`;
      if (!mode || rows.has(x.stopId) || seen.has(dup)) continue;
      seen.add(dup);
      rows.set(x.stopId, [x.stopId, null, x.name, Math.round(x.lat * 1e6) / 1e6, Math.round(x.lon * 1e6) / 1e6, mode, null]);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  stopRows = [...rows.values()];
  stopIndex = index;
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ at: Date.now(), rows: stopRows, index: [...index] }));
  console.log(`[transitous] ${stopRows.length} stops`);
}
export const transitousStops = () => stopRows;
// every stop (before the merging above) for placing disruptions: id → [lat, lon, name]
let stopIndex = new Map();
export const stopById = (id) => stopIndex.get(id) ?? null;
export const stopsReady = () => stopIndex.size > 0;
export function stopByName(name) {
  const n = String(name ?? '').toLowerCase();
  for (const v of stopIndex.values()) if (v[2].toLowerCase() === n) return v;
  return null;
}

const cache = new Map(); // url → { at, p } (30 s for boards, 60 s for trips)
function cached(url, ms) {
  const c = cache.get(url);
  if (c && Date.now() - c.at < ms) return c.p;
  const p = get(url);
  cache.set(url, { at: Date.now(), p });
  p.catch(() => cache.delete(url));
  if (cache.size > 500) for (const [k, v] of cache) if (Date.now() - v.at > 120_000) cache.delete(k);
  return p;
}

export async function transitousDepartures(stopId) {
  const row = stopRows?.find((r) => r[0] === stopId);
  try {
    const d = await cached(`${BASE}/v1/stoptimes?stopId=${encodeURIComponent(stopId)}&n=14`, 30_000);
    const now = Date.now();
    const out = (d.stopTimes ?? []).filter((x) => !x.place?.cancelled && !x.tripCancelled).map((x) => {
      const t = Date.parse(x.place.scheduledDeparture ?? x.place.departure ?? x.place.scheduledArrival);
      const est = Date.parse(x.place.departure ?? x.place.arrival ?? x.place.scheduledDeparture);
      const live = state.hsl.get(x.tripId);
      return { t, route: x.routeShortName || x.displayName || x.tripShortName || '', mode: MODE[x.mode] ?? 'bus', headsign: x.headsign ?? x.tripTo?.name ?? '',
        live: !!x.realTime, late: x.realTime ? Math.round((est - t) / 1000) : null, vehicle: live ? x.tripId : null,
        track: x.place.track ?? null };
    }).filter((x) => x.t + (x.late ?? 0) * 1000 > now - 60_000);
    const name = d.place?.name ?? row?.[2] ?? 'Stop';
    return { stop: { id: stopId, code: null, name, mode: row?.[5] ?? out[0]?.mode ?? 'bus', platform: null },
      routes: [...new Set(out.map((x) => x.route).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), departures: out };
  } catch (e) { return { error: `departures unavailable (${e.message})` }; }
}

const tripShapes = new Map(); // tripId → shape idx of its full geometry
export async function transitousTrip(tripId) {
  if (!state.hsl.has(tripId) && !trips.has(tripId)) return { error: 'vehicle not on a journey' }; // GPS vehicles ask by their matched trip
  try {
    const d = await cached(`${BASE}/v5/trip?tripId=${encodeURIComponent(tripId)}`, 60_000);
    const leg = d.legs?.find((l) => l.tripId === tripId) ?? d.legs?.[0];
    if (!leg) return { error: 'trip not found' };
    let shape = tripShapes.get(tripId);
    if ((shape == null || !shapes.has(shape)) && leg.legGeometry?.points) {
      shape = addShape(decode(leg.legGeometry.points, leg.legGeometry.precision ?? 6));
      tripShapes.set(tripId, shape);
      if (tripShapes.size > 2000) tripShapes.delete(tripShapes.keys().next().value);
    }
    const stop = (p, dep = true) => ({ id: p.stopId, code: p.track ? `track ${p.track}` : null, name: p.name, lat: p.lat, lon: p.lon,
      t: Date.parse((dep ? p.scheduledDeparture : p.scheduledArrival) ?? p.scheduledArrival ?? p.scheduledDeparture ?? p.departure ?? p.arrival), d: null });
    const stops = [stop(leg.from), ...(leg.intermediateStops ?? []).map((p) => stop(p)), stop(leg.to, false)].filter((x) => Number.isFinite(x.t));
    return { trip: tripId, route: leg.routeShortName || leg.displayName || leg.tripShortName || "", long: leg.routeLongName ?? null,
      mode: MODE[leg.mode] ?? 'bus', headsign: leg.headsign ?? leg.to?.name, agency: leg.agencyName ?? null, shape: shape ?? null, stops };
  } catch (e) { return { error: `trip unavailable (${e.message})` }; }
}
