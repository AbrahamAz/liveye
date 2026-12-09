// Open data for the cities outside Helsinki, from sources that cover many cities at once (all keyless):
//   places        OpenStreetMap via Overpass: sights & museums, food & nightlife, hotels, hospitals, clinics &
//                 pharmacies, in the same format as Helsinki's Service Map places (server/places.js), weekly
//   mobility      shared bikes, e-scooters, cargo bikes and car-sharing: Transitous rentals (GBFS from every
//                 operator it ingests: sharedmobility.ch, Oslo Bysykkel, Donkey, Voi, Lime, Bolt, …), 10 min
//   disruptions   Oslo: Entur SIRI-SX situations; Stockholm: SL deviations; 5 min
//   air           modelled air quality (Open-Meteo, CAMS Europe ~10 km) on a 4 × 4 grid, hourly.
//                 Tallinn keeps its measured stations (server/tallinn.js)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CITIES } from './cities.js';
import { CACHE_DIR } from './config.js';
import { places } from './places.js';
import { mark, poll } from './sources.js';
import { stopById, stopByName, stopsReady } from './transitous.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
export const extras = { mobility: null, disruptions: null, air: null, cams: null, roads: null };

const getText = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: { ...UA, ...opts.headers }, signal: AbortSignal.timeout(opts.timeout ?? 60_000) });
  if (!r.ok) throw new Error(`${r.status} ${new URL(url).host}`);
  return r.text();
};
const getJson = async (url, opts) => JSON.parse(await getText(url, opts));

/* ======================= places (OpenStreetMap) ======================= */
// [layer, category, Overpass selector]; the first category a feature matches wins
const OSM = [
  ['sights', 'museum', 'nwr["tourism"~"^(museum|gallery)$"]["name"]'],
  ['sights', 'sight', 'nwr["tourism"~"^(attraction|viewpoint)$"]["name"]'],
  ['sights', 'sight', 'nwr["historic"~"^(castle|monument|fort|city_gate)$"]["name"]'],
  ['food', 'bar', 'nwr["amenity"~"^(bar|pub|nightclub|biergarten)$"]["name"]'],
  ['food', 'restaurant', 'nwr["amenity"~"^(restaurant|cafe)$"]["name"]'],
  ['hotels', 'hotel', 'nwr["tourism"~"^(hotel|hostel|guest_house|motel)$"]["name"]'],
  ['hospitals', 'emergency', 'nwr["amenity"="hospital"]["emergency"="yes"]["name"]'],
  ['hospitals', 'hospital', 'nwr["amenity"="hospital"]["name"]'],
  ['clinics', 'pharmacy', 'nwr["amenity"="pharmacy"]'],
  ['clinics', 'dental', 'nwr["amenity"="dentist"]'],
  ['clinics', 'station', 'nwr["amenity"~"^(clinic|doctors)$"]'],
];
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const KIND = { amenity: { pharmacy: 'Pharmacy', dentist: 'Dentist', clinic: 'Clinic', doctors: 'Doctors' } };

async function overpass(q) {
  let last;
  for (const url of OVERPASS) {
    try { return await getJson(url, { method: 'POST', body: new URLSearchParams({ data: q }), timeout: 180_000 }); } catch (e) { last = e; }
  }
  throw last;
}

async function loadPlaces(city) {
  const file = `${CACHE_DIR}/${city.id}-places.json`;
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (Date.now() - c.at < 7 * 24 * 3600_000) { Object.assign(places, { at: new Date(c.at).toISOString(), layers: c.layers }); return count(); }
  }
  const b = city.transitBox ?? city.bbox, box = `(${b.minLat},${b.minLon},${b.maxLat},${b.maxLon})`;
  const sel = [...new Set(OSM.map(([, , s]) => s))];
  const j = await overpass(`[out:json][timeout:170];(${sel.map((s) => `${s}${box};`).join('')});out center tags;`);
  const layers = Object.fromEntries([...new Set(OSM.map(([l]) => l))].map((l) => [l, []]));
  const matches = (t, sel1) => [...sel1.matchAll(/\["([^"]+)"(=|~)"([^"]+)"\]/g)].every(([, k, op, v]) => (op === '=' ? t[k] === v : new RegExp(v).test(t[k] ?? '')))
    && [...sel1.matchAll(/\["([^"]+)"\](?!=|~)/g)].every(([, k]) => t[k] != null);
  for (const e of j.elements ?? []) {
    const t = e.tags ?? {}, lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (lat == null) continue;
    const hit = OSM.find(([, , s]) => matches(t, s));
    if (!hit) continue;
    const [layer, cat] = hit;
    const addr = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ') || null;
    const name = t.name ?? t.brand ?? KIND.amenity[t.amenity] ?? null;
    const desc = [t.description, t.cuisine ? `Cuisine: ${t.cuisine.replace(/;/g, ', ').replace(/_/g, ' ')}` : null,
      t.opening_hours ? `Open: ${t.opening_hours}` : null, t.stars ? `${t.stars}★` : null].filter(Boolean).join(' · ') || null;
    layers[layer].push({ id: `${layer}:${e.type[0]}${e.id}`, cat, lon, lat, address: addr, entries: [{
      id: `${e.type[0]}${e.id}`, cat, name, desc, photo: null,
      www: t.website ?? t['contact:website'] ?? (t.wikipedia ? `https://${t.wikipedia.split(':')[0]}.wikipedia.org/wiki/${encodeURIComponent(t.wikipedia.split(':').slice(1).join(':'))}` : null),
      phone: t.phone ?? t['contact:phone'] ?? null,
    }] });
  }
  Object.assign(places, { at: new Date().toISOString(), layers });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ at: Date.now(), layers }));
  return count();
}
const count = () => mark('places', true, Object.values(places.layers).reduce((n, l) => n + l.length, 0));

/* ======================= shared mobility (Transitous rentals) ======================= */
const FORM = { BICYCLE: 'bike', CARGO_BICYCLE: 'cargo', SCOOTER_STANDING: 'scooter', SCOOTER_SEATED: 'moped', MOPED: 'moped', CAR: 'car', OTHER: 'other' };
async function loadMobility(city) {
  const b = city.transitBox ?? city.bbox;
  const d = await getJson(`https://api.transitous.org/api/v1/rentals?min=${b.minLat},${b.minLon}&max=${b.maxLat},${b.maxLon}&withZones=false`, { timeout: 90_000 });
  const groups = [...new Set([...(d.stations ?? []), ...(d.vehicles ?? [])].map((x) => x.providerGroupId))];
  const gi = Object.fromEntries(groups.map((g, i) => [g, i]));
  const kinds = Object.values(FORM).filter((v, i, a) => a.indexOf(v) === i), ki = Object.fromEntries(kinds.map((k, i) => [k, i]));
  const provider = Object.fromEntries((d.providers ?? []).map((p) => [p.id, p]));
  extras.mobility = {
    at: new Date().toISOString(), groups, kinds,
    groupUrl: groups.map((g) => (d.providers ?? []).find((p) => p.groupId === g)?.url ?? null),
    // stations: [lon, lat, group, kind, available, name, address]
    stations: (d.stations ?? []).map((s) => [Math.round(s.lon * 1e5) / 1e5, Math.round(s.lat * 1e5) / 1e5, gi[s.providerGroupId],
      ki[FORM[s.formFactors?.[0]] ?? 'other'], s.numVehiclesAvailable ?? null, s.name ?? '', s.address || provider[s.providerId]?.name || '']),
    // free-floating vehicles (docked ones are counted at their station): [lon, lat, group, kind]
    vehicles: (d.vehicles ?? []).filter((v) => !v.stationId && !v.isDisabled && !v.isReserved)
      .map((v) => [Math.round(v.lon * 1e5) / 1e5, Math.round(v.lat * 1e5) / 1e5, gi[v.providerGroupId], ki[FORM[v.formFactor] ?? 'other']]),
  };
  mark('mobility', true, extras.mobility.stations.length + extras.mobility.vehicles.length);
}

// Cities Transitous has no rental data for: the operators' own GBFS 2.x feeds
const GBFS = { copenhagen: [['Donkey Republic', 'https://stables.donkey.bike/api/public/gbfs/2/donkey_copenhagen/gbfs.json', 'https://www.donkey.bike']] };
async function loadGbfs(city) {
  const groups = [], groupUrl = [], stations = [], vehicles = [], kinds = Object.values(FORM).filter((v, i, a) => a.indexOf(v) === i);
  for (const [name, url, site] of GBFS[city.id]) {
    const root = await getJson(url);
    const feeds = Object.fromEntries((root.data?.en ?? Object.values(root.data ?? {})[0])?.feeds?.map((f) => [f.name, f.url]) ?? []);
    const gi = groups.push(name) - 1;
    groupUrl.push(site);
    const info = feeds.station_information ? (await getJson(feeds.station_information)).data.stations : [];
    const status = feeds.station_status ? Object.fromEntries((await getJson(feeds.station_status)).data.stations.map((x) => [x.station_id, x])) : {};
    for (const st of info) stations.push([Math.round(st.lon * 1e5) / 1e5, Math.round(st.lat * 1e5) / 1e5, gi, kinds.indexOf('bike'), status[st.station_id]?.num_bikes_available ?? null, st.name ?? '', st.address ?? '']);
    const free = feeds.free_bike_status ?? feeds.vehicle_status;
    if (free) for (const v of (await getJson(free)).data.bikes ?? []) if (!v.station_id && !v.is_disabled && !v.is_reserved) vehicles.push([Math.round(v.lon * 1e5) / 1e5, Math.round(v.lat * 1e5) / 1e5, gi, kinds.indexOf('bike')]);
  }
  extras.mobility = { at: new Date().toISOString(), groups, groupUrl, kinds, stations, vehicles };
  mark('mobility', true, stations.length + vehicles.length);
}

/* ======================= disruptions ======================= */
const tag = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(?: [^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))];
const lang = (xml, name) => { // English if there is one, else the first
  const all = tag(xml, name);
  return (all.find((m) => /xml:lang="EN"/i.test(m[0])) ?? all[0])?.[1]?.trim() ?? null;
};
const unxml = (s) => s?.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'") ?? null;

async function entur() { // Ruter (Oslo) situations
  const xml = await getText('https://api.entur.io/realtime/v1/rest/sx?datasetId=RUT', { headers: { 'ET-Client-Name': 'private-dashboard' } });
  const now = Date.now(), out = [];
  for (const [el] of tag(xml, 'PtSituationElement')) {
    if (/<Progress>closed<\/Progress>/.test(el)) continue;
    const start = Date.parse(tag(el, 'StartTime')[0]?.[1]), end = Date.parse(tag(el, 'EndTime')[0]?.[1]);
    if (start > now + 3600_000 || end < now) continue;
    const stops = [...new Set(tag(el, 'StopPointRef').concat(tag(el, 'StopPlaceRef')).map((m) => m[1]))]
      .map((ref) => stopById(`no-Entur_${ref}`)).filter(Boolean);
    const lines = [...new Set(tag(el, 'LineRef').map((m) => m[1].replace(/^RUT:Line:/, '')))];
    out.push({ id: tag(el, 'SituationNumber')[0]?.[1], title: unxml(lang(el, 'Summary')), text: unxml(lang(el, 'Description')),
      severity: tag(el, 'Severity')[0]?.[1] ?? null, from: start || null, to: end || null, lines, stops: stops.slice(0, 30), source: 'Ruter via Entur' });
  }
  return out;
}

async function sl() { // Stockholm: SL deviations (Swedish only)
  const list = await getJson('https://deviations.integration.sl.se/v1/messages?future=false');
  const now = Date.now();
  return list.filter((m) => Date.parse(m.publish?.upto ?? 0) > now).map((m) => {
    const v = m.message_variants?.find((x) => x.language === 'en') ?? m.message_variants?.[0] ?? {};
    return { id: String(m.deviation_case_id), title: v.header ?? v.scope_alias, text: v.details, severity: m.priority?.importance_level >= 7 ? 'severe' : 'normal',
      from: Date.parse(m.publish?.from) || null, to: Date.parse(m.publish?.upto) || null,
      lines: (m.scope?.lines ?? []).map((l) => `${l.designation}`), stops: (m.scope?.stop_areas ?? []).map((s) => stopByName(s.name)).filter(Boolean).slice(0, 30),
      scope: v.scope_alias ?? null, source: 'SL' };
  });
}
const DISRUPTIONS = { oslo: entur, stockholm: sl };

/* ======================= Sweden: Trafikverket road cameras and road situations (TRAFIKVERKET_API_KEY) ======================= */
const TV_KEY = process.env.TRAFIKVERKET_API_KEY?.trim();
async function trafikverket(obj, ns, sv, filter) {
  const body = `<REQUEST><LOGIN authenticationkey="${TV_KEY}"/><QUERY objecttype="${obj}"${ns ? ` namespace="${ns}"` : ''} schemaversion="${sv}" limit="2000"><FILTER>${filter}</FILTER></QUERY></REQUEST>`;
  const r = await fetch('https://api.trafikinfo.trafikverket.se/v2/data.json', { method: 'POST', headers: { ...UA, 'Content-Type': 'text/xml' }, body, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${r.status} Trafikverket ${obj}`);
  const j = await r.json(), res = j.RESPONSE?.RESULT?.[0] ?? {};
  if (res.ERROR) throw new Error(`Trafikverket ${obj}: ${res.ERROR.MESSAGE}`);
  return res[obj] ?? [];
}
const wkt = (s) => [...String(s ?? '').matchAll(/(-?\d+\.?\d*) (-?\d+\.?\d*)/g)].map((m) => [Number(m[1]), Number(m[2])]);
const tvBox = (b) => `${b.minLon} ${b.minLat}, ${b.maxLon} ${b.maxLat}`;
async function tvCams(city) {
  const list = await trafikverket('Camera', null, '1', `<WITHIN name="Geometry.WGS84" shape="box" value="${tvBox(city.bbox)}"/><EQ name="Active" value="true"/>`);
  extras.cams = { at: new Date().toISOString(), source: 'Trafikverket', list: list.filter((c) => c.PhotoUrl).map((c) => {
    const [[lon, lat] = []] = wkt(c.Geometry?.WGS84);
    return { id: c.Id, name: c.Name, where: c.Location?.trim() || c.Description, lon, lat, dir: c.Direction ?? null, kind: c.Type ?? null,
      photo: `${c.PhotoUrl}${c.HasFullSizePhoto ? '?type=fullsize' : ''}`, photoAt: c.PhotoTime ?? null };
  }).filter((c) => c.lon != null) };
  mark('cams', true, extras.cams.list.length);
}
async function tvRoads(city) {
  const list = await trafikverket('Situation', 'Road.TrafficInfo', '1.6', `<WITHIN name="Deviation.Geometry.WGS84" shape="box" value="${tvBox(city.bbox)}"/>`);
  const now = Date.now(), out = [];
  for (const sit of list) for (const d of sit.Deviation ?? []) {
    if (d.EndTime && Date.parse(d.EndTime) < now) continue;
    const pt = wkt(d.Geometry?.Point?.WGS84 ?? d.Geometry?.WGS84)[0];
    if (!pt) continue;
    out.push({ id: d.Id, kind: d.MessageTypeValue ?? d.MessageType, type: d.MessageType, code: d.MessageCode, road: [d.RoadNumber, d.RoadName].filter(Boolean).join(' · ') || null,
      where: d.LocationDescriptor ?? null, text: d.Message?.trim() ?? null, severity: d.SeverityText ?? null, sev: d.SeverityCode ?? null,
      from: d.StartTime ?? null, to: d.EndTime ?? null, lon: pt[0], lat: pt[1], line: wkt(d.Geometry?.Line?.WGS84).slice(0, 400) });
  }
  extras.roads = { at: new Date().toISOString(), source: 'Trafikverket', list: out };
  mark('roads', true, out.length);
}

/* ======================= Finland outside Helsinki: Fintraffic road cameras and traffic messages (keyless) ======================= */
// Same shapes as the Trafikverket layers above, so the browser draws both with one code path.
const DT_UA = { 'Digitraffic-User': 'city-live-3d' };
const inBox = (b, lon, lat) => lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
let fiStations = { at: 0, list: [] };
async function fiCams(city) {
  const base = 'https://tie.digitraffic.fi/api/weathercam/v1/stations';
  if (Date.now() - fiStations.at > 24 * 3600_000) { // the station list and names once a day; ~30 detail calls, one at a time
    const all = await (await fetch(base, { headers: { ...UA, ...DT_UA }, signal: AbortSignal.timeout(60_000) })).json();
    const list = [];
    for (const f of all.features ?? []) {
      const [lon, lat] = f.geometry?.coordinates ?? [];
      if (f.properties?.collectionStatus !== 'GATHERING' || !inBox(city.bbox, lon, lat)) continue;
      let name = f.properties.name;
      try { const d = await (await fetch(`${base}/${f.id}`, { headers: { ...UA, ...DT_UA }, signal: AbortSignal.timeout(20_000) })).json(); name = d.properties?.names?.en ?? d.properties?.names?.fi ?? name; } catch { /* keep the code name */ }
      list.push({ id: f.id, name, lon, lat, presets: (f.properties.presets ?? []).filter((x) => x.inCollection).map((x) => x.id) });
    }
    fiStations = { at: Date.now(), list: list.filter((x) => x.presets.length) };
  }
  const data = await (await fetch(`${base}/data`, { headers: { ...UA, ...DT_UA }, signal: AbortSignal.timeout(60_000) })).json();
  const t = new Map((data.stations ?? []).flatMap((x) => (x.presets ?? []).map((p) => [p.id, p.measuredTime])));
  extras.cams = { at: new Date().toISOString(), source: 'Fintraffic', list: fiStations.list.map((c) => ({
    id: c.id, name: c.name, where: null, lon: c.lon, lat: c.lat, dir: null, kind: 'Road weather camera',
    photos: c.presets.map((p) => `https://weathercam.digitraffic.fi/${p}.jpg`), photo: `https://weathercam.digitraffic.fi/${c.presets[0]}.jpg`,
    photoAt: c.presets.map((p) => t.get(p)).filter(Boolean).sort().at(-1) ?? null })) };
  mark('cams', true, extras.cams.list.length);
}
const FI_KIND = (p) => (p.situationType === 'ROAD_WORK' ? 'MaintenanceWorks' : /ACCIDENT/.test(p.trafficAnnouncementType ?? '') ? 'Accident'
  : p.situationType === 'WEIGHT_RESTRICTION' || p.situationType === 'EXEMPTED_TRANSPORT' ? 'Restriction' : 'TrafficInfo');
const FI_TYPE = { ROAD_WORK: 'Road works', TRAFFIC_ANNOUNCEMENT: 'Traffic announcement', WEIGHT_RESTRICTION: 'Weight restriction', EXEMPTED_TRANSPORT: 'Oversize transport' };
async function fiRoads(city) {
  const url = 'https://tie.digitraffic.fi/api/traffic-message/v1/messages?inactiveHours=0&includeAreaGeometry=false'
    + '&situationType=TRAFFIC_ANNOUNCEMENT&situationType=ROAD_WORK&situationType=EXEMPTED_TRANSPORT&situationType=WEIGHT_RESTRICTION';
  const r = await fetch(url, { headers: { ...UA, ...DT_UA }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${r.status} Digitraffic traffic messages`);
  const out = [];
  for (const f of (await r.json()).features ?? []) {
    const g = f.geometry, p = f.properties ?? {};
    if (!g) continue;
    const lines = g.type === 'Point' ? [[g.coordinates]] : g.type === 'LineString' || g.type === 'MultiPoint' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const pt = lines.flat().find(([lon, lat]) => inBox(city.bbox, lon, lat));
    if (!pt) continue;
    const a = p.announcements?.find((x) => x.language === 'EN') ?? p.announcements?.[0] ?? {};
    const feats = (a.features ?? []).map((x) => x.name).filter(Boolean);
    const phase = a.roadWorkPhases?.[0];
    out.push({ id: p.situationId, kind: FI_KIND(p), type: FI_TYPE[p.situationType] ?? p.situationType, code: a.title?.trim() ?? null,
      road: a.locationDetails?.roadAddressLocation?.primaryPoint?.roadAddress?.road ? `Road ${a.locationDetails.roadAddressLocation.primaryPoint.roadAddress.road}` : null,
      where: a.location?.description ?? null, text: [a.comment, ...feats, ...(phase?.workTypes ?? []).map((w) => w.description)].filter(Boolean).join('\n') || null,
      severity: phase?.severity ?? null, sev: null, from: a.timeAndDuration?.startTime ?? null, to: a.timeAndDuration?.endTime ?? null,
      lon: pt[0], lat: pt[1], line: (lines.find((l) => l.length > 1) ?? []).slice(0, 400).map(([lon, lat]) => [lon, lat]) });
  }
  extras.roads = { at: new Date().toISOString(), source: 'Fintraffic', list: out };
  mark('roads', true, out.length);
}

/* ======================= modelled air quality ======================= */
async function loadAir(city) {
  const b = city.transitBox ?? city.bbox, N = 4, pts = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) pts.push([b.minLat + ((b.maxLat - b.minLat) * (i + 0.5)) / N, b.minLon + ((b.maxLon - b.minLon) * (j + 0.5)) / N]);
  const d = await getJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${pts.map((p) => p[0].toFixed(4)).join(',')}`
    + `&longitude=${pts.map((p) => p[1].toFixed(4)).join(',')}&current=european_aqi,pm2_5,pm10,nitrogen_dioxide,ozone&timezone=UTC`);
  const arr = Array.isArray(d) ? d : [d];
  extras.air = { at: new Date().toISOString(), points: arr.map((x, k) => ({ lat: pts[k][0], lon: pts[k][1], t: x.current?.time ? `${x.current.time}Z` : null,
    aqi: x.current?.european_aqi ?? null, pm25: x.current?.pm2_5 ?? null, pm10: x.current?.pm10 ?? null, no2: x.current?.nitrogen_dioxide ?? null, o3: x.current?.ozone ?? null })) };
  mark('airModel', true, extras.air.points.length);
}

/* ======================= start + routes ======================= */
export function startExtras(city) {
  const slot = Math.max(0, Object.keys(CITIES).indexOf(city.id));
  // places: one Overpass query per city per week, spread over the first few minutes (Overpass is shared and busy)
  const placesTry = () => loadPlaces(city).catch((e) => { console.warn('[places]', e.message); mark('places', false, 0, e.message); setTimeout(placesTry, 5 * 60_000); });
  setTimeout(placesTry, 30_000 + slot * 25_000);
  setInterval(placesTry, 7 * 24 * 3600_000).unref();
  if (GBFS[city.id]) poll('mobility', 5 * 60_000, () => loadGbfs(city));
  else if (city.transit === 'transitous') setTimeout(() => poll('mobility', 10 * 60_000, () => loadMobility(city)), 60_000 + slot * 7_000);
  if (DISRUPTIONS[city.id]) { // after the stop list, which places them (at most 5 min wait)
    const t0 = Date.now();
    const go = setInterval(() => {
      if (!stopsReady() && Date.now() - t0 < 5 * 60_000) return;
      clearInterval(go);
      poll('disruptions', 5 * 60_000, async () => {
        const list = await DISRUPTIONS[city.id]();
        extras.disruptions = { at: new Date().toISOString(), list };
        mark('disruptions', true, list.length);
      });
    }, 5_000);
  }
  if (city.country === 'Finland' && city.id !== 'helsinki') {
    poll('cams', 10 * 60_000, () => fiCams(city));
    poll('roads', 5 * 60_000, () => fiRoads(city));
  }
  if (city.country === 'Sweden' && TV_KEY) {
    poll('cams', 10 * 60_000, () => tvCams(city));
    poll('roads', 5 * 60_000, () => tvRoads(city));
  }
  if (city.id !== 'tallinn') setTimeout(() => poll('airModel', 3600_000, () => loadAir(city)), slot * 3_000);
}

export function extrasRoutes(app) {
  app.get('/api/x/mobility', (_req, res) => (extras.mobility ? res.json(extras.mobility) : res.status(503).json({ error: 'loading' })));
  app.get('/api/x/disruptions', (_req, res) => res.json(extras.disruptions ?? { list: [] }));
  app.get('/api/x/cams', (_req, res) => res.json(extras.cams ?? { list: [] }));
  app.get('/api/x/roads', (_req, res) => res.json(extras.roads ?? { list: [] }));
  app.get('/api/x/air', (_req, res) => (extras.air ? res.json(extras.air) : res.status(503).json({ error: 'loading' })));
}
