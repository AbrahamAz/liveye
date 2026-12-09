// Tallinn feeds (CITY=tallinn):
//   transit    Tallinn public transport live positions, transport.tallinn.ee/gps.txt (TLT trams and buses), every 3 s.
//              CSV: type (1, 2 = bus, 3 = tram), line, lon×1e6, lat×1e6, -, heading, vehicle no., -, -, destination
//   buildings  ETAK topographic database buildings (Maa- ja Ruumiamet WFS, gsavalik.envir.ee) with measured height
//              `korgus_m`, fetched in 4 km tiles (EPSG:3301), cached on disk, refreshed weekly. Served as compact
//              JSON tiles that the browser extrudes on a flat ground (heights are relative to the ground).
//   cams       Transpordiamet Tark Tee road cameras with their road-weather readings (ArcGIS REST), every 5 min
//   works      active Tallinn digs and street closures (opinfo.tallinn.ee via Tark Tee) and national roadworks, 10 min
//   air        Keskkonnaagentuur (ohuseire.ee) hourly NO2 / O3 / PM10 / PM2.5 at the Tallinn stations, 30 min
//   stops      TLT GTFS stops (transport.tallinn.ee/data/gtfs.zip), daily; departures per stop on click
//              (transport.tallinn.ee/siri-stop-departures.php: expected vs scheduled, seconds after midnight)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import yauzl from 'yauzl';
import { CACHE_DIR } from './config.js';
import { hooks, inBbox, mark, poll, state } from './sources.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
const STALE_MS = 90_000;

/* ---------- live transit ---------- */
const MODE = { 1: 'bus', 2: 'bus', 3: 'tram' };
async function loadTransit() {
  const r = await fetch('https://transport.tallinn.ee/gps.txt', { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${r.status} transport.tallinn.ee`);
  const now = Date.now();
  for (const line of (await r.text()).split('\n')) {
    const c = line.trim().split(',');
    if (c.length < 7 || !MODE[c[0]]) continue;
    const lon = Number(c[2]) / 1e6, lat = Number(c[3]) / 1e6;
    if (!(lat > 59 && lat < 60 && lon > 24 && lon < 25.5)) continue;
    const id = `tln/${c[0]}/${c[6]}`;
    const prev = state.hsl.get(id);
    const moved = !prev || prev.lat !== lat || prev.lon !== lon;
    state.hsl.set(id, {
      id, mode: MODE[c[0]], route: c[1], dest: c[9] || null, sn: null,
      lat, lon, hdg: Number(c[5]) || 0,
      // the feed has no speed or time stamp: estimate speed from the last move
      spd: prev && moved ? Math.min(25, dist(prev, { lat, lon }) / Math.max(1, (now - prev.t) / 1000)) : prev?.spd ?? 0,
      t: moved ? now : prev.t, seen: now,
    });
  }
  for (const [k, v] of state.hsl) if (now - v.seen > STALE_MS) state.hsl.delete(k);
  hooks.vehicles?.([...state.hsl.values()]); // recorder: only vehicles with a new fix are written
  mark('transit', true, state.hsl.size);
}
const dist = (a, b) => Math.hypot((a.lat - b.lat) * 111_320, (a.lon - b.lon) * 111_320 * Math.cos(a.lat * Math.PI / 180));

/* ---------- ETAK buildings ---------- */
const WFS = 'https://gsavalik.envir.ee/geoserver/etak/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=etak:e_401_hoone_ka'
  + '&outputFormat=application/json&srsName=EPSG:4326&propertyName=shape,korgus_m,tyyp,ads_lahiaadress';
const TILE = 4000, X0 = 528_000, X1 = 556_000, Y0 = 6_578_000, Y1 = 6_598_000; // Tallinn, EPSG:3301 metres
const CACHE = `${CACHE_DIR}/tallinn-buildings.json`;
export const buildings = { at: null, tiles: [] }; // tiles: { bbox:[w,s,e,n] (deg), n, body (JSON string) }

const r6 = (v) => Math.round(v * 1e6) / 1e6;
async function fetchTile(x, y) {
  const out = [];
  let w = 180, s = 90, e = -180, n = -90;
  for (let start = 0; start < 100_000; start += 5000) {
    const r = await fetch(`${WFS}&count=5000&startIndex=${start}&bbox=${x},${y},${x + TILE},${y + TILE},EPSG:3301`, { headers: UA, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`${r.status} ETAK WFS`);
    const j = await r.json();
    for (const f of j.features ?? []) {
      const p = f.properties ?? {}, g = f.geometry;
      if (p.tyyp === 30) continue; // foundations only
      const rings = g?.type === 'Polygon' ? g.coordinates : g?.type === 'MultiPolygon' ? g.coordinates[0] : null;
      if (!rings?.[0] || rings[0].length < 4) continue;
      const outer = rings[0].slice(0, -1).map(([lon, lat]) => { w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat); return [r6(lon), r6(lat)]; });
      // [height m (0 = unknown), type, address, outer ring [[lon,lat],…] (not closed)]
      out.push([p.korgus_m ?? 0, p.tyyp ?? 0, p.ads_lahiaadress ?? null, outer.flat()]);
    }
    if ((j.features?.length ?? 0) < 5000) break;
  }
  return out.length ? { bbox: [w, s, e, n].map(r6), n: out.length, body: JSON.stringify(out) } : null;
}
async function loadBuildings() {
  const tiles = [];
  for (let x = X0; x < X1; x += TILE) for (let y = Y0; y < Y1; y += TILE) {
    const t = await fetchTile(x, y);
    if (t) tiles.push(t);
  }
  buildings.at = new Date().toISOString();
  buildings.tiles = tiles;
  try { mkdirSync(dirname(CACHE), { recursive: true }); writeFileSync(CACHE, JSON.stringify(buildings)); } catch (e) { console.warn('[buildings] cache write', e.message); }
  mark('buildings', true, tiles.reduce((a, t) => a + t.n, 0));
}

export function startTallinn() {
  poll('transit', 3000, loadTransit);
  startTallinnExtras();
  try {
    Object.assign(buildings, JSON.parse(readFileSync(CACHE, 'utf8')));
    mark('buildings', true, buildings.tiles.reduce((a, t) => a + t.n, 0));
  } catch { /* first run: fetch below */ }
  const age = buildings.at ? Date.now() - Date.parse(buildings.at) : Infinity;
  setTimeout(() => poll('buildings', 7 * 24 * 3600e3, loadBuildings), age < 7 * 24 * 3600e3 ? 7 * 24 * 3600e3 - age : 0);
}

/* ---------- Tark Tee: road cameras, digs / closures, roadworks ---------- */
const TT = 'https://tarktee.ee/tarktee/rest/services/tram';
export const tln = { cams: [], works: [], air: { at: null, stations: [] }, stops: [] };
async function arcgis(path, where = '1=1') {
  const out = [];
  for (let off = 0; off < 20_000; off += 1000) {
    const r = await fetch(`${TT}/${path}/query?where=${encodeURIComponent(where)}&outFields=*&outSR=4326&f=geojson&resultOffset=${off}&resultRecordCount=1000`,
      { headers: UA, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`${r.status} Tark Tee ${path}`);
    const j = await r.json();
    out.push(...(j.features ?? []));
    if ((j.features?.length ?? 0) < 1000) break;
  }
  return out;
}
const pt = (f) => (f.geometry?.type === 'Point' ? f.geometry.coordinates : f.geometry?.type === 'LineString' ? f.geometry.coordinates[Math.floor(f.geometry.coordinates.length / 2)]
  : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates[0]?.[0] : null);
const STATUS = { DRY: 'dry', MOIST: 'moist', WET: 'wet', MOIST_AND_CHEMICAL: 'moist, salted', WET_AND_CHEMICAL: 'wet, salted', FROST: 'frost', SNOW: 'snow', ICE: 'ice', SLUSH: 'slush', HOAR_FROST: 'hoar frost' };
async function loadCams() {
  tln.cams = (await arcgis('road_cameras/MapServer/0')).flatMap((f) => {
    const p = f.properties ?? {}, c = pt(f);
    if (!c || !inBbox(c[1], c[0]) || !p.image_path) return [];
    return [{ id: String(p.objectid), name: p.site_name, lon: c[0], lat: c[1], img: `https://tarktee.ee/images/${p.image_path}`, imgAt: p.image_time,
      air: p.air_temp, road: p.road_temp, status: STATUS[p.road_status] ?? p.road_status?.toLowerCase().replaceAll('_', ' ') ?? null, at: p.weather_time }];
  });
  mark('cams', true, tln.cams.length);
}
async function loadWorks() {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const where = `end_time > TIMESTAMP '${now}' AND start_time < TIMESTAMP '${now}'`;
  const city = (await arcgis('restrictions_tallinn/MapServer/0', where)).flatMap((f) => {
    const p = f.properties ?? {}, c = pt(f);
    if (!c) return [];
    return [{ id: `tln-${p.id}`, kind: /Kaeve/.test(p.work_type ?? '') ? 'dig' : 'closure', title: p.name, type: p.work_type, reason: p.reason, address: p.address,
      text: p.description, from: p.start_time, to: p.end_time, url: p.proceeding_url, lon: c[0], lat: c[1] }];
  });
  let roads = [];
  try {
    roads = (await arcgis('restrictions_traffic/MapServer/0', `date_to > TIMESTAMP '${now}' AND date_from < TIMESTAMP '${now}'`)).flatMap((f) => {
      const p = f.properties ?? {}, c = pt(f);
      if (!c || !inBbox(c[1], c[0])) return [];
      return [{ id: `tt-${f.id ?? p.objectid}`, kind: 'roadwork', title: p.road_name ?? 'Roadworks', type: p.cause, reason: p.effect, text: p.extra_info,
        from: p.date_from, to: p.date_to, lon: c[0], lat: c[1] }];
    });
  } catch (e) { console.warn('[works] national roadworks:', e.message); }
  tln.works = [...city, ...roads];
  mark('works', true, tln.works.length);
}

/* ---------- air quality (ohuseire.ee) ---------- */
const AQ = 'https://www.ohuseire.ee/api';
const AQ_IND = { 3: 'NO2', 6: 'O3', 21: 'PM10', 23: 'PM2.5' };
let aqStations = null;
async function loadAir() {
  if (!aqStations) {
    const j = await (await fetch(`${AQ}/station/et?type=INDICATOR`, { headers: UA, signal: AbortSignal.timeout(20_000) })).json();
    aqStations = (j.features ?? []).filter((f) => inBbox(f.geometry.coordinates[1], f.geometry.coordinates[0]))
      .map((f) => ({ id: f.id, name: f.properties.name, kind: f.properties.type, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
  }
  const d = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Tallinn', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date()).replaceAll('/', '.');
  const y = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Tallinn', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(Date.now() - 864e5)).replaceAll('/', '.');
  const r = await fetch(`${AQ}/monitoring/et?stations=${aqStations.map((x) => x.id).join(',')}&indicators=${Object.keys(AQ_IND).join(',')}&range=${y},${d}&type=INDICATOR`, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${r.status} ohuseire`);
  const rows = await r.json();
  const latest = new Map(); // station|param → { t, v }
  const toUtc = (local) => { // "2026-12-09 11:00:00" Tallinn time → ISO UTC
    const guess = Date.parse(local.replace(' ', 'T') + 'Z');
    const off = Date.parse(new Date(guess).toLocaleString('en-US', { timeZone: 'Europe/Tallinn' }) + ' UTC') - guess;
    return new Date(guess - off).toISOString();
  };
  const out = [];
  for (const x of rows) {
    const param = AQ_IND[x.indicator], v = Number(x.value);
    if (!param || !Number.isFinite(v)) continue;
    const st = aqStations.find((s2) => s2.id === x.station);
    const t = toUtc(x.measured);
    const k = `${x.station}|${param}`;
    if (!latest.has(k) || latest.get(k).t < t) latest.set(k, { t, v });
    // recorded with FMI's parameter names, so the history explorer's air metrics work for both cities
    if (st) out.push({ t, param: { NO2: 'NO2_PT1H_avg', O3: 'O3_PT1H_avg', PM10: 'PM10_PT1H_avg', 'PM2.5': 'PM25_PT1H_avg' }[param], value: v, lat: st.lat, lon: st.lon });
  }
  tln.air = { at: new Date().toISOString(), stations: aqStations.map((s2) => ({ ...s2,
    values: Object.fromEntries(Object.values(AQ_IND).map((p) => [p, latest.get(`${s2.id}|${p}`) ?? null]).filter(([, v]) => v)) })) };
  hooks.air?.(out);
  mark('air', true, aqStations.length);
}

/* ---------- stops (TLT GTFS) and live departures ---------- */
async function loadStops() {
  const r = await fetch('https://transport.tallinn.ee/data/gtfs.zip', { headers: UA, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${r.status} TLT GTFS`);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = await new Promise((res, rej) => yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
    if (err) return rej(err);
    zip.on('entry', (e) => {
      if (e.fileName !== 'stops.txt') return zip.readEntry();
      zip.openReadStream(e, (e2, st) => { if (e2) return rej(e2); const parts = []; st.on('data', (c) => parts.push(c)); st.on('end', () => res(Buffer.concat(parts).toString('utf8'))); });
    });
    zip.on('end', () => rej(new Error('stops.txt missing')));
    zip.readEntry();
  }));
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const head = lines.shift().split(',');
  const col = (n) => head.indexOf(n);
  const [ID, CODE, NAME, LAT, LON] = ['stop_id', 'stop_code', 'stop_name', 'stop_lat', 'stop_lon'].map(col);
  const split = (l) => { const o = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { o.push(cur); cur = ''; } else cur += ch; } o.push(cur); return o; };
  tln.stops = lines.map(split).map((c) => ({ id: c[ID], code: c[CODE], name: c[NAME], lat: Number(c[LAT]), lon: Number(c[LON]) }))
    .filter((x) => x.id && inBbox(x.lat, x.lon));
  mark('stops', true, tln.stops.length);
}
async function departures(stop) {
  const r = await fetch(`https://transport.tallinn.ee/siri-stop-departures.php?stopid=${encodeURIComponent(stop)}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${r.status} TLT departures`);
  const rows = (await r.text()).trim().split(/\r?\n/).map((l) => l.split(','));
  const now = Number(rows[0]?.[4]); // server time, seconds after local midnight
  return rows.slice(2).filter((c) => c.length >= 5).map(([mode, line, exp, sched, dest, , lowFloor]) => ({
    mode: { trol: 'bus', tram: 'tram', bus: 'bus' }[mode] ?? mode, line, dest, inMin: Math.max(0, Math.round((Number(exp) - now) / 60)),
    delayMin: Math.round((Number(exp) - Number(sched)) / 60), lowFloor: lowFloor === 'Z' })).slice(0, 12);
}

export function startTallinnExtras() {
  poll('cams', 5 * 60_000, loadCams);
  poll('works', 10 * 60_000, loadWorks);
  poll('air', 30 * 60_000, loadAir);
  poll('stops', 24 * 3600e3, loadStops);
}

// Tallinn's own API routes; returns the ETAK building store, served by buildingRoutes (server/osm.js)
export function tallinnRoutes(app) {
  app.get('/api/tln/cams', (_req, res) => res.json(tln.cams));
  app.get('/api/tln/works', (_req, res) => res.json(tln.works));
  app.get('/api/tln/air', (_req, res) => res.json(tln.air));
  app.get('/api/tln/stops', (_req, res) => res.json(tln.stops));
  app.get('/api/tln/departures', async (req, res) => {
    const stop = String(req.query.stop ?? '');
    if (!/^\d{1,6}$/.test(stop)) return res.status(400).json({ error: 'bad stop' });
    try { res.json(await departures(stop)); } catch (e) { res.status(502).json({ error: e.message }); }
  });
  return Object.assign(buildings, { source: 'etak' });
}
