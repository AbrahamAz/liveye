// More city feeds, fetched server-side and cached (README "More city data"):
//   maintenance  Fintraffic road-maintenance tracking (state roads: ring roads, motorways), last 3 h, every 5 min
//   bikes        HSL city-bike stations (HSL open data, static) + live availability from Digitransit when
//                DIGITRANSIT_KEY is set (free key: portal-api.digitransit.fi); stations change rarely, daily
//   parking      Helsinki parking areas + occupancy (pubapi.parkkiopas.fi); areas daily, occupancy every 15 min
//   slip         Pedestrian slip warnings for Helsinki (liukasbotti.fi, from the city / FMI), every 30 min
//   feedback     City of Helsinki feedback (Open311), last 7 days, every 10 min
//   population   HSY population grid 250 m (latest year), weekly
//   flood        FMI site-specific sea flood levels for 2100 along the shore (City of Helsinki WFS), weekly
//   coach        Tourist coach stops + coach parking (City of Helsinki WFS), daily
import { mark, poll } from './sources.js';

const UA = { 'User-Agent': 'helsinki-live-3d (private dashboard)' };
async function get(url, { ms = 60_000, headers = {}, json = true } = {}) {
  const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return json ? r.json() : r.text();
}
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const HEL_WFS = 'https://kartta.hel.fi/ws/geoserver/avoindata/wfs?service=WFS&version=2.0.0&request=GetFeature&outputFormat=application/json&srsName=EPSG:4326&typeNames=avoindata:';

export const urban = {
  maintenance: { at: null, list: [] },
  bikes: { at: null, live: false, list: [] },
  parking: { at: null, statsAt: null, statsError: null, statsMap: null, list: [] },
  slip: { at: null, active: null, latest: null },
  feedback: { at: null, list: [] },
  population: { at: null, year: null, cells: [] },
  flood: { at: null, list: [] },
  coach: { at: null, list: [] },
};

/* ---------- road maintenance (Fintraffic) ---------- */
async function loadMaintenance() {
  const from = new Date(Date.now() - 3 * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z');
  const j = await get(`https://tie.digitraffic.fi/api/maintenance/v1/tracking/routes?endFrom=${from}&xMin=24.55&yMin=60.05&xMax=25.35&yMax=60.4&domain=all`,
    { headers: { 'Digitraffic-User': 'helsinki-live-3d', 'Accept-Encoding': 'gzip' } });
  urban.maintenance = {
    at: new Date().toISOString(),
    list: (j.features ?? []).filter((f) => f.geometry?.type === 'LineString' && f.geometry.coordinates.length > 1).map((f) => ({
      id: f.properties.id, t: f.properties.endTime ?? f.properties.startTime, tasks: f.properties.tasks ?? [],
      source: f.properties.source ?? null, line: f.geometry.coordinates.map(([x, y]) => [r5(x), r5(y)]),
    })),
  };
  mark('maintenance', true, urban.maintenance.list.length);
}

/* ---------- city bikes ---------- */
const BIKE_STATIONS = 'https://opendata.arcgis.com/datasets/726277c507ef4914b0aec3cbcfcbfafc_0.geojson';
let bikeStations = [];
async function loadBikeStations() {
  const j = await get(BIKE_STATIONS, { ms: 90_000 });
  bikeStations = (j.features ?? []).map((f) => {
    const p = f.properties ?? {};
    return { id: String(p.ID), name: p.Name || p.Nimi, address: p.Osoite || null, city: p.Kaupunki || null, capacity: p.Kapasiteet ?? null,
      lon: p.x ?? f.geometry?.coordinates?.[0], lat: p.y ?? f.geometry?.coordinates?.[1] };
  }).filter((s) => s.lat && s.lon);
  await loadBikeLive();
}
async function loadBikeLive() {
  const key = process.env.DIGITRANSIT_KEY;
  let live = null;
  if (key) {
    const r = await fetch('https://api.digitransit.fi/routing/v2/hsl/gtfs/v1', {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { ...UA, 'Content-Type': 'application/json', 'digitransit-subscription-key': key },
      body: JSON.stringify({ query: '{ vehicleRentalStations { stationId name lat lon operative allowPickup allowDropoff availableVehicles { total } availableSpaces { total } } }' }),
    });
    if (!r.ok) throw new Error(`${r.status} digitransit`);
    const j = await r.json();
    live = new Map((j.data?.vehicleRentalStations ?? []).map((s) => [String(s.stationId).replace(/^[^:]*:/, ''), s]));
  }
  urban.bikes = {
    at: new Date().toISOString(), live: !!live,
    list: bikeStations.map((s) => {
      const l = live?.get(s.id);
      return l ? { ...s, bikes: l.availableVehicles?.total ?? null, spaces: l.availableSpaces?.total ?? null, operative: l.operative !== false } : s;
    }),
  };
  mark('bikes', true, urban.bikes.list.length);
}

/* ---------- parking (Parkkiopas) ---------- */
// The areas endpoint is slow (~50 s per 200 areas) and the statistics endpoint has been timing out;
// both are fetched in the background and the layer says when occupancy isn't available.
const PARK = 'https://pubapi.parkkiopas.fi/public/v1';
let parkAreas = [];
async function loadParkingAreas() {
  const out = [];
  let url = `${PARK}/parking_area/?page_size=500`;
  for (let i = 0; url && i < 10; i++) {
    const j = await get(url, { ms: 180_000 });
    for (const f of j.features ?? []) {
      const g = f.geometry;
      const polys = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
      if (polys.length) out.push({ id: f.id, capacity: f.properties?.capacity_estimate ?? null, polys: polys.map((p) => p.map((ring) => ring.map(([x, y]) => [r5(x), r5(y)]))) });
    }
    url = j.next;
  }
  parkAreas = out;
  mergeParking(urban.parking.statsMap);
  mark('parkingAreas', true, out.length);
}
async function loadParkingStats() {
  try {
    const m = new Map();
    let url = `${PARK}/parking_area_statistics/?page_size=1000`;
    for (let i = 0; url && i < 5; i++) {
      const j = await get(url, { ms: 90_000 });
      for (const s of j.results ?? []) m.set(s.id, s.current_parking_count ?? null);
      url = j.next;
    }
    urban.parking.statsMap = m; urban.parking.statsAt = new Date().toISOString(); urban.parking.statsError = null;
    mergeParking(m);
    mark('parkingStats', true, m.size);
  } catch (e) {
    urban.parking.statsError = e.message;
    mergeParking(urban.parking.statsMap);
    throw e;
  }
}
function mergeParking(stats) {
  urban.parking.at = new Date().toISOString();
  urban.parking.list = parkAreas.map((a) => ({ ...a, parked: stats?.get(a.id) ?? null }));
}

/* ---------- pedestrian slip warnings ---------- */
async function loadSlip() {
  const j = await get('https://www.liukasbotti.fi/api/warnings?limit=5&offset=0', { ms: 30_000 });
  const parse = (w) => { const [d, m, y] = String(w.date ?? '').split('.'); return y ? new Date(`${y}-${m}-${d}T${w.time || '00:00'}:00+02:00`).toISOString() : null; };
  const list = (j.warnings ?? []).filter((w) => /helsinki/i.test(w.area ?? '')).map((w) => ({ id: w.id, at: parse(w), area: w.area }))
    .filter((w) => w.at).sort((a, b) => (a.at < b.at ? 1 : -1));
  const latest = list[0] ?? null;
  // a warning covers the day it's issued for: treat it as active for 24 h
  urban.slip = { at: new Date().toISOString(), latest, active: latest && Date.now() - Date.parse(latest.at) < 24 * 3600e3 ? latest : null };
  mark('slip', true, urban.slip.active ? 1 : 0);
}

/* ---------- city feedback (Open311) ---------- */
// The API returns at most 25 reports per call, so time windows are split until each returns < 25.
const FB = 'https://palautteet.hel.fi/public-api/open311-public-service/v1/requests.json';
const fbById = new Map();
const isoS = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
async function fbWindow(a, b, depth = 0) {
  const list = await get(`${FB}?start_date=${isoS(a)}&end_date=${isoS(b)}&extensions=true`, { ms: 30_000 });
  if (Array.isArray(list) && list.length >= 25 && b - a > 10 * 60_000 && depth < 12) {
    const mid = a + (b - a) / 2;
    await fbWindow(a, mid, depth + 1);
    await fbWindow(mid, b, depth + 1);
    return;
  }
  for (const x of Array.isArray(list) ? list : []) {
    const lat = Number(x.lat), lon = Number(x.long);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    fbById.set(x.service_request_id, {
      id: x.service_request_id, lat, lon, status: x.status, title: x.extended_attributes?.title || null,
      text: String(x.description ?? '').slice(0, 1200), address: x.address || null, service: x.service_name || null,
      at: x.requested_datetime, updated: x.updated_datetime, notes: x.status_notes || null,
      photo: (x.extended_attributes?.media_urls ?? [])[0] || x.media_url || null,
    });
  }
}
let fbFrom = 0;
async function loadFeedback() {
  const now = Date.now(), week = now - 7 * 86400e3;
  // first run: the last 7 days in 6-hour steps; later: since the last run (with an hour of overlap for edits)
  const from = fbFrom ? Math.max(week, fbFrom - 3600e3) : week;
  for (let a = from; a < now; a += 6 * 3600e3) await fbWindow(a, Math.min(now, a + 6 * 3600e3));
  fbFrom = now;
  for (const [id, f] of fbById) if (Date.parse(f.at) < week) fbById.delete(id);
  urban.feedback = { at: new Date().toISOString(), list: [...fbById.values()] };
  mark('feedback', true, fbById.size);
}

/* ---------- HSY population grid ---------- */
async function loadPopulation() {
  // newest year first; HSY publishes one layer per year
  for (let y = new Date().getFullYear(); y >= 2023; y--) {
    try {
      const j = await get(`https://kartta.hsy.fi/geoserver/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=asuminen_ja_maankaytto:Vaestotietoruudukko_${y}&outputFormat=application/json&srsName=EPSG:4326`, { ms: 180_000 });
      if (!j.features?.length) continue;
      const AGES = ['ika0_9', 'ika10_19', 'ika20_29', 'ika30_39', 'ika40_49', 'ika50_59', 'ika60_69', 'ika70_79', 'ika_yli80'];
      const cells = [];
      for (const f of j.features) {
        const ring = f.geometry?.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates[0][0] : null;
        const p = f.properties ?? {};
        if (!ring || !p.asukkaita || p.asukkaita > 8000) continue; // one sea cell holds a catch-all count (~33k)
        const xs = ring.map((c) => c[0]), ys = ring.map((c) => c[1]);
        // HSY hides small counts (shown as 99); keep them as null
        cells.push([r5(Math.min(...xs)), r5(Math.min(...ys)), r5(Math.max(...xs)), r5(Math.max(...ys)), p.asukkaita,
          p.asvaljyys ?? null, AGES.map((k) => (p[k] === 99 ? null : p[k] ?? null))]);
      }
      urban.population = { at: new Date().toISOString(), year: y, cells };
      mark('population', true, cells.length);
      return;
    } catch (e) {
      if (!/^4\d\d /.test(e.message)) throw e;
    }
  }
  throw new Error('no population grid layer found');
}

/* ---------- 2100 flood levels, tourist coach stops ---------- */
async function loadFlood() {
  const j = await get(`${HEL_WFS}FMI_Paikkakohtainen_tulvakorkeus_vuonna_2100_piste`);
  urban.flood = { at: new Date().toISOString(), list: (j.features ?? []).filter((f) => f.geometry?.type === 'Point').map((f) => ({
    lon: r5(f.geometry.coordinates[0]), lat: r5(f.geometry.coordinates[1]), level: f.properties.tk, gauge: !!f.properties.mittauspiste })) };
  mark('flood', true, urban.flood.list.length);
}
async function loadCoach() {
  const list = [];
  for (const [kind, layer] of [['stop', 'Matkailuliikenne_pysakit_piste'], ['parking', 'Matkailuliikenne_pysakointipaikat_piste']]) {
    const j = await get(HEL_WFS + layer);
    for (const f of j.features ?? []) {
      const p = f.properties ?? {}, c = f.geometry?.coordinates;
      if (!c) continue;
      list.push({ id: `${kind}:${p.id}`, kind, lon: r5(c[0]), lat: r5(c[1]), ref: p.p_numero ?? p.p_kirjain ?? null,
        name: p.p_nimi_en || p.p_nimi, info: p.lisati_eng || p.lisati_en || p.lisatieto || null, limit: p.aika_en || p.aika_eng || p.aika || null, season: p.kausi || null });
    }
  }
  urban.coach = { at: new Date().toISOString(), list };
  mark('coach', true, list.length);
}

export function startUrban() {
  poll('maintenance', 5 * 60_000, loadMaintenance);
  poll('bikes', 24 * 3600e3, loadBikeStations);
  if (process.env.DIGITRANSIT_KEY) poll('bikesLive', 60_000, async () => { if (bikeStations.length) await loadBikeLive(); });
  poll('parkingAreas', 24 * 3600e3, loadParkingAreas);
  poll('parkingStats', 15 * 60_000, loadParkingStats);
  poll('slip', 30 * 60_000, loadSlip);
  poll('feedback', 10 * 60_000, loadFeedback);
  poll('population', 7 * 24 * 3600e3, loadPopulation);
  poll('flood', 7 * 24 * 3600e3, loadFlood);
  poll('coach', 24 * 3600e3, loadCoach);
}
