// Snow on the ground, now: a grid of snow depth over the city plus the measuring stations.
//
//   grid      Open-Meteo, 7 × 7 points over a ≤50 km box around the centre: snow depth, the snow that fell in
//             the last 24 h, and the snow forecast for the next 6 h (MET Nordic / ICON-D2 / HRRR underneath,
//             whatever Open-Meteo's best match is). Weather models get the pattern right but often the amount
//             wrong (Helsinki 2026-12-11: model 4–7 cm, stations 19–34 cm), so where stations exist the grid
//             is corrected by them: each point gets the model depth plus the stations' error, spread by
//             distance (and altitude in Switzerland), fading back to the plain model ~25 km from any station.
//   stations  measured snow depth, keyless national open data:
//               Finland      FMI automatic stations (snow_aws), every 10 min
//               Sweden       SMHI (parameter 8), once a day at 06 UTC
//               Denmark      DMI (snow_depth_man), once a day at 07 UTC
//               Switzerland  MeteoSwiss manual network, once a day at 07 local
//             Norway (Frost needs a key), Estonia and the US have none here: the model alone (the US client also
//             draws NOAA's NOHRSC snow-depth analysis).
// Fetched on demand when someone turns the layer on, cached 30 min (Open-Meteo counts every grid point as
// a call, so polling 49 points for every city all day would eat its free daily allowance).
import { CITY } from './cities.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
const N = 7;
const TTL = 30 * 60_000;
const json = async (url, ms = 20_000) => {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
};
const text = async (url, ms = 20_000) => {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.text();
};

// The grid box: the city's bbox, cut to at most ~50 km across around the centre.
function gridBox() {
  const { lat, lon } = CITY.center, b = CITY.bbox;
  const dLat = Math.min(0.22, (b.maxLat - b.minLat) / 2), dLon = Math.min(0.22 / Math.cos(lat * Math.PI / 180), (b.maxLon - b.minLon) / 2);
  return { west: lon - dLon, east: lon + dLon, south: lat - dLat, north: lat + dLat };
}
const inBox = (b, lat, lon, pad = 0.1) => lat > b.south - pad && lat < b.north + pad && lon > b.west - pad && lon < b.east + pad;

async function modelGrid(box) {
  const lats = [], lons = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    lats.push((box.south + (box.north - box.south) * j / (N - 1)).toFixed(4));
    lons.push((box.west + (box.east - box.west) * i / (N - 1)).toFixed(4));
  }
  const d = await json('https://api.open-meteo.com/v1/forecast?' +
    `latitude=${lats.join(',')}&longitude=${lons.join(',')}` +
    '&current=snow_depth,snowfall,temperature_2m&hourly=snowfall&past_days=1&forecast_days=1&timezone=UTC', 30_000);
  const arr = Array.isArray(d) ? d : [d];
  return arr.map((p, k) => {
    const now = p.current.time.slice(0, 13), h = p.hourly;
    const i = h.time.findIndex((t) => t.slice(0, 13) === now);
    const sum = (a, b) => h.snowfall.slice(Math.max(0, a), b).reduce((s, v) => s + (v ?? 0), 0);
    return {
      lat: Number(lats[k]), lon: Number(lons[k]), elev: p.elevation,
      model: Math.round((p.current.snow_depth ?? 0) * 1000) / 10, // m → cm
      fell24: Math.round(sum(i - 23, i + 1) * 10) / 10, // cm of fresh snow (Open-Meteo snowfall is in cm)
      next6: Math.round(sum(i + 1, i + 7) * 10) / 10,
      temp: p.current.temperature_2m,
      time: `${p.current.time}Z`,
    };
  });
}

/* ---------- stations ---------- */
async function fmi(box) {
  const start = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 16) + ':00Z';
  const xml = await text('https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature' +
    `&storedquery_id=fmi::observations::weather::timevaluepair&bbox=${box.west - 0.1},${box.south - 0.1},${box.east + 0.1},${box.north + 0.1}` +
    `&parameters=snow_aws&starttime=${start}`);
  const out = [];
  // each station: <gml:name …locationcode/name">Name</gml:name> … <gml:pos>lat lon</gml:pos>, then its time series
  const members = xml.split('<wfs:member>').slice(1);
  for (const s of members) {
    const name = s.match(/locationcode\/name">([^<]+)/)?.[1];
    const pos = s.match(/<gml:pos>([\d.]+) ([\d.]+)/);
    const pts = [...s.matchAll(/<wml2:time>([^<]+)<\/wml2:time>\s*<wml2:value>([^<]+)</g)]
      .map((x) => ({ t: x[1], v: Number(x[2]) })).filter((x) => Number.isFinite(x.v) && x.v >= 0);
    if (!name || !pos || !pts.length) continue;
    const last = pts.at(-1);
    out.push({ name, lat: Number(pos[1]), lon: Number(pos[2]), cm: last.v, t: last.t, source: 'FMI', every: '10 min',
      change3h: Math.round((last.v - pts[0].v) * 10) / 10 });
  }
  return out;
}

let smhiStations = { at: 0, list: [] };
async function smhi(box) {
  if (Date.now() - smhiStations.at > 24 * 3600e3) {
    const d = await json('https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/8.json');
    smhiStations = { at: Date.now(), list: d.station.filter((s) => s.active && inBox(box, s.latitude, s.longitude, 0.05)) };
  }
  const got = await Promise.allSettled(smhiStations.list.map(async (s) => {
    const d = await json(`https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/8/station/${s.key}/period/latest-months/data.json`);
    const v = d.value?.filter((x) => x.value != null && Date.now() - x.date < 3 * 864e5).at(-1);
    if (!v) return null;
    return { name: s.name.replace(/ [A-D]$/, ''), lat: s.latitude, lon: s.longitude, alt: s.height, cm: Math.round(Number(v.value) * 1000) / 10,
      t: new Date(v.date).toISOString(), source: 'SMHI', every: 'daily, 06 UTC' };
  }));
  return got.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
}

let dmiNames = { at: 0, map: new Map() };
async function dmi(box) {
  const bbox = `${box.west - 0.1},${box.south - 0.1},${box.east + 0.1},${box.north + 0.1}`;
  if (Date.now() - dmiNames.at > 24 * 3600e3) {
    const s = await json(`https://opendataapi.dmi.dk/v2/metObs/collections/station/items?bbox=${bbox}&limit=1000`);
    dmiNames = { at: Date.now(), map: new Map(s.features.map((f) => [f.properties.stationId, f.properties.name])) };
  }
  const since = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 19) + 'Z';
  const d = await json(`https://opendataapi.dmi.dk/v2/metObs/collections/observation/items?parameterId=snow_depth_man&datetime=${since}/..&bbox=${bbox}&limit=1000`);
  const latest = new Map();
  for (const f of d.features) {
    const p = f.properties, cur = latest.get(p.stationId);
    if (!cur || p.observed > cur.t) latest.set(p.stationId, { name: dmiNames.map.get(p.stationId) ?? `DMI ${p.stationId}`,
      lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], cm: p.value, t: p.observed, source: 'DMI', every: 'daily, 07 UTC' });
  }
  return [...latest.values()];
}

// LV95 (EPSG:2056) → WGS84, swisstopo's approximate formulas (~1 m)
function lv95(e, n) {
  const y = (e - 2_600_000) / 1e6, x = (n - 1_200_000) / 1e6;
  const lon = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3;
  const lat = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.014 * x ** 3;
  return { lat: lat * 100 / 36, lon: lon * 100 / 36 };
}
async function meteoswiss(box) {
  const d = await json('https://data.geo.admin.ch/ch.meteoschweiz.messwerte-gesamtschnee-1d/ch.meteoschweiz.messwerte-gesamtschnee-1d_en.json');
  return d.features.flatMap((f) => {
    const { lat, lon } = lv95(...f.geometry.coordinates);
    const p = f.properties;
    if (!inBox(box, lat, lon, 0.05) || p.value == null || p.value < 0 || p.value >= 9999) return []; // 99999 = no reading
    return [{ name: p.station_name, lat, lon, alt: Number(p.altitude), cm: p.value, t: p.reference_ts, source: 'MeteoSwiss', every: 'daily, 07 local' }];
  });
}

const STATIONS = { Finland: fmi, Sweden: smhi, Denmark: dmi, Switzerland: meteoswiss };

/* ---------- correction ---------- */
const km = (a, b) => Math.hypot((a.lat - b.lat) * 111.32, (a.lon - b.lon) * 111.32 * Math.cos(a.lat * Math.PI / 180));
// model depth at a station: inverse-distance mean of the 4 nearest grid points
function modelAt(grid, p) {
  const near = grid.map((g) => ({ g, d: km(g, p) })).sort((a, b) => a.d - b.d).slice(0, 4);
  let w = 0, s = 0, e = 0;
  for (const { g, d } of near) { const k = 1 / (d * d + 0.25); w += k; s += k * g.model; e += k * (g.elev ?? 0); }
  return { model: s / w, elev: e / w };
}
function correct(grid, stations) {
  const res = stations.map((s) => { const m = modelAt(grid, s); return { ...s, model: Math.round(m.model * 10) / 10, residual: s.cm - m.model }; });
  const W0 = 1 / 25 ** 2; // "no station nearby" weight: beyond ~25 km the residual fades out
  for (const g of grid) {
    let w = W0, r = 0;
    for (const s of res) {
      const d = km(g, s);
      const alt = s.alt != null && g.elev != null ? Math.exp(-Math.abs(s.alt - g.elev) / 200) : 1;
      const k = alt / (d * d + 25);
      w += k; r += k * s.residual;
    }
    g.cm = Math.max(0, Math.round((g.model + (res.length ? r / w : 0)) * 10) / 10);
  }
  return res;
}

/* ---------- the weather panel's "Snow": the nearest station's measurement, not the model ---------- */
// Stations only (no Open-Meteo grid), cached 15 min; null where there are no stations or none within 20 km.
let near = { at: 0, v: null };
export async function measuredSnowNearCentre() {
  const f = STATIONS[CITY.country];
  if (!f) return null;
  if (Date.now() - near.at < 15 * 60_000) return near.v;
  const c = CITY.center;
  const list = (await f(gridBox())).filter((s) => Date.now() - Date.parse(s.t) < 36 * 3600e3)
    .map((s) => ({ ...s, km: km(c, s) })).sort((a, b) => a.km - b.km);
  near = { at: Date.now(), v: list[0] && list[0].km < 20 ? list[0] : null };
  return near.v;
}

/* ---------- API ---------- */
let cache = { at: 0, body: null, pending: null };
async function build() {
  const box = gridBox();
  const fetchStations = STATIONS[CITY.country];
  const [grid, st] = await Promise.all([
    modelGrid(box),
    fetchStations ? fetchStations(box).catch((e) => { console.warn('[snow] stations', e.message); return []; }) : [],
  ]);
  const stations = correct(grid, st.filter((s) => inBox(box, s.lat, s.lon, 0.05)));
  const cms = grid.map((g) => g.cm);
  return {
    at: new Date().toISOString(), box, n: N, grid,
    stations: stations.map(({ residual, ...s }) => s),
    corrected: stations.length > 0,
    stationSource: fetchStations ? { Finland: 'FMI', Sweden: 'SMHI', Denmark: 'DMI', Switzerland: 'MeteoSwiss' }[CITY.country] : null,
    nohrsc: CITY.country === 'United States',
    summary: {
      min: Math.min(...cms), max: Math.max(...cms), mean: Math.round(cms.reduce((a, b) => a + b, 0) / cms.length * 10) / 10,
      fell24: Math.round(Math.max(...grid.map((g) => g.fell24)) * 10) / 10,
      next6: Math.round(Math.max(...grid.map((g) => g.next6)) * 10) / 10,
      snowingNow: grid.some((g) => g.next6 > 0.3),
    },
  };
}
export async function snowNow() {
  if (cache.body && Date.now() - cache.at < TTL) return cache.body;
  cache.pending ??= build().then((b) => { cache = { at: Date.now(), body: b, pending: null }; return b; })
    .catch((e) => { cache.pending = null; throw e; });
  return cache.pending;
}
export function snowRoutes(app) {
  app.get('/api/snow', async (_req, res) => {
    try { res.set('Cache-Control', 'private, max-age=600').json(await snowNow()); }
    catch (e) {
      if (cache.body) return res.json({ ...cache.body, stale: true }); // keep showing the last good one
      res.status(502).json({ error: String(e.message ?? e) });
    }
  });
}
