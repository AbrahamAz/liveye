// Slow-changing "intel" overlays, fetched server-side and cached:
//   satellites     CelesTrak TLEs (space stations + ~150 brightest), refreshed every 6 h
//   heritage       Finnish Heritage Agency register: shipwrecks + military fortifications, daily
//   lightning      FMI lightning strikes, last 60 min, southern Finland + Gulf of Finland, every 5 min
//   wildlife       iNaturalist verifiable observations, last 48 h, Helsinki area, every 15 min
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { BBOX, CACHE_DIR } from './config.js';
import { CITIES, CITY } from './cities.js';
import { hooks, mark, poll } from './sources.js';

const UA = { 'User-Agent': 'helsinki-live-3d (private dashboard)' };
async function fetchText(url, ms = 30_000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');

export const intel = { satellites: [], heritage: { wrecks: [], forts: [] }, lightning: [], wildlife: [] };

/* ---------- satellites (TLE, propagated in the browser) ---------- */
const SAT_GROUPS = ['stations', 'visual'];
// Every city process needs the same TLEs and CelesTrak refuses repeat downloads (403), so they share one
// copy on disk (data/cache/celestrak.json, under 6 h old), and each city starts a little later than the last.
const SAT_CACHE = `${CACHE_DIR}/celestrak.json`;
export const CITY_SLOT = Math.max(0, Object.keys(CITIES).indexOf(CITY.id));
async function loadSatellites() {
  try {
    if (existsSync(SAT_CACHE) && Date.now() - statSync(SAT_CACHE).mtimeMs < 6 * 3600e3) {
      intel.satellites = JSON.parse(readFileSync(SAT_CACHE, 'utf8'));
      if (intel.satellites.length) return mark('satellites', true, intel.satellites.length);
    }
  } catch { /* fetch below */ }
  const byId = new Map();
  for (const g of SAT_GROUPS) {
    const lines = (await fetchText(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=tle`)).split(/\r?\n/).map((l) => l.trimEnd());
    for (let i = 0; i + 2 < lines.length + 1; i += 3) {
      const [name, l1, l2] = [lines[i]?.trim(), lines[i + 1], lines[i + 2]];
      if (!l1?.startsWith('1 ') || !l2?.startsWith('2 ')) continue;
      const id = l1.slice(2, 7).trim();
      if (!byId.has(id)) byId.set(id, { id, name, l1, l2, group: g });
    }
  }
  intel.satellites = [...byId.values()];
  try { mkdirSync(CACHE_DIR, { recursive: true }); writeFileSync(SAT_CACHE, JSON.stringify(intel.satellites)); } catch { /* cache is optional */ }
  mark('satellites', true, intel.satellites.length);
}

/* ---------- heritage register: wrecks + fortifications ---------- */
async function loadHeritage() {
  const url = 'https://geoserver.museovirasto.fi/geoserver/rajapinta_suojellut/wfs?service=WFS&version=2.0.0&request=GetFeature'
    + '&typeNames=rajapinta_suojellut:muinaisjaannos_piste&outputFormat=application/json&srsName=EPSG:4326'
    + `&bbox=${BBOX.minLat},${BBOX.minLon},${BBOX.maxLat},${BBOX.maxLon},urn:ogc:def:crs:EPSG::4326`;
  const j = JSON.parse(await fetchText(url, 90_000));
  const wrecks = [], forts = [];
  for (const f of j.features ?? []) {
    const p = f.properties ?? {}, c = f.geometry?.coordinates;
    if (!c) continue;
    const [lat, lon] = c[0] > 40 ? [c[0], c[1]] : [c[1], c[0]]; // axis order differs by server version
    const item = {
      id: String(p.mjtunnus ?? p.OBJECTID), name: p.kohdenimi?.trim(), kind: p.alatyyppi?.trim(), group: p.tyyppi?.trim(),
      dating: p.ajoitus?.trim() || null, municipality: p.kunta?.trim() || null, underwater: /^k/i.test(String(p.vedenalainen ?? '')), // K = kyllä (yes), E = ei
      url: p.url?.trim() || null, lat, lon,
    };
    if (/hyl/i.test(p.tyyppi ?? '') || /hyl/i.test(p.alatyyppi ?? '')) wrecks.push(item);
    else if (/puolustusvarustu/i.test(p.tyyppi ?? '')) forts.push(item);
  }
  intel.heritage = { wrecks, forts };
  mark('heritage', true, wrecks.length + forts.length);
}

/* ---------- FMI lightning ---------- */
const LIGHTNING_BBOX = '21,58.8,30,61.8'; // lon/lat: southern Finland, Gulf of Finland, northern Estonia
async function loadLightning() {
  const start = iso(Date.now() - 60 * 60_000);
  const xml = await fetchText(`https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature&storedquery_id=fmi::observations::lightning::simple&bbox=${LIGHTNING_BBOX}&starttime=${start}`);
  // Simple features: one element per (strike, parameter); group by position + time.
  const strikes = new Map();
  for (const m of xml.matchAll(/<BsWfs:BsWfsElement[\s\S]*?<gml:pos>([^<]+)<\/gml:pos>[\s\S]*?<BsWfs:Time>([^<]+)<\/BsWfs:Time>[\s\S]*?<BsWfs:ParameterName>([^<]+)<\/BsWfs:ParameterName>[\s\S]*?<BsWfs:ParameterValue>([^<]+)<\/BsWfs:ParameterValue>/g)) {
    const [lat, lon] = m[1].trim().split(/\s+/).map(Number);
    const key = `${m[1]}|${m[2]}`;
    let s = strikes.get(key);
    if (!s) strikes.set(key, (s = { lat, lon, t: m[2] }));
    s[m[3]] = Number(m[4]);
  }
  intel.lightning = [...strikes.values()].map((s) => ({ lat: s.lat, lon: s.lon, t: s.t, kA: s.peak_current ?? null, cloud: s.cloud_indicator === 1 }));
  hooks.lightning?.(intel.lightning);
  mark('lightning', true, intel.lightning.length);
}

/* ---------- iNaturalist ---------- */
async function loadWildlife() {
  const d1 = new Date(Date.now() - 48 * 3600e3).toISOString().slice(0, 10);
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const q = `https://api.inaturalist.org/v1/observations?nelat=${BBOX.maxLat}&nelng=${BBOX.maxLon}&swlat=${BBOX.minLat}&swlng=${BBOX.minLon}`
      + `&d1=${d1}&verifiable=true&geoprivacy=open&per_page=200&page=${page}&order_by=observed_on`;
    const j = JSON.parse(await fetchText(q));
    for (const o of j.results ?? []) {
      if (!o.location || o.obscured) continue;
      const [lat, lon] = o.location.split(',').map(Number);
      out.push({
        id: o.id, lat, lon, t: o.time_observed_at ?? o.observed_on,
        name: o.taxon?.preferred_common_name ?? o.taxon?.name ?? 'Unknown', sci: o.taxon?.name ?? null,
        group: o.taxon?.iconic_taxon_name ?? 'Other', photo: o.photos?.[0]?.url?.replace('square', 'small') ?? null,
        license: o.photos?.[0]?.license_code ?? null, url: `https://www.inaturalist.org/observations/${o.id}`,
      });
    }
    if ((j.results ?? []).length < 200) break;
  }
  intel.wildlife = out;
  mark('wildlife', true, out.length);
}

export function startIntel() {
  setTimeout(() => poll('satellites', 6 * 3600e3, loadSatellites), CITY_SLOT * 20_000);
  poll('heritage', 24 * 3600e3, loadHeritage);
  poll('lightning', 5 * 60_000, loadLightning);
  poll('wildlife', 15 * 60_000, loadWildlife);
}
