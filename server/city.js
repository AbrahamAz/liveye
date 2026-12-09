// City works, underground plans and air quality: slow-changing overlays, fetched server-side and cached.
//   works        City of Helsinki permit register (Allu, via kartta.hel.fi WFS, updated daily):
//                  dig    excavation notices (Kaivuilmoitus): water, district heat, power, telecom, gas, tram, street works
//                  site   area rentals (Aluevuokraus): building sites, scaffolding, cranes, site huts on public land
//                  traffic temporary traffic arrangements (Tilapäinen liikennejärjestely)
//                Only permits running today or starting within 7 days. Refreshed every 3 h.
//   underground  Underground detailed plans in force + pending (Kaavahakemisto, maanalainen kaava), daily
//   airStations  FMI urban air-quality stations (HSY network): latest hourly AQI, PM2.5, PM10, NO2, O3, every 20 min
//   airGrid      FMI-ENFUSER modelled air-quality index, ~20 m grid over the metro area, rendered to a PNG, every 30 min
import { fromArrayBuffer } from 'geotiff';
import { PNG } from 'pngjs';
import { mark, poll } from './sources.js';

const UA = { 'User-Agent': 'helsinki-live-3d (private dashboard)' };
async function fetchRes(url, ms = 60_000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
}
const HEL_WFS = 'https://kartta.hel.fi/ws/geoserver/avoindata/wfs?service=WFS&version=2.0.0&request=GetFeature&outputFormat=application/json&srsName=EPSG:4326&typeNames=avoindata:';
const round = (c) => (typeof c[0] === 'number' ? [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5] : c.map(round));
const polysOf = (g) => (!g ? [] : g.type === 'Polygon' ? [round(g.coordinates)] : g.type === 'MultiPolygon' ? round(g.coordinates) : []);

export const city = {
  works: { at: null, list: [] },
  underground: { at: null, list: [] },
  airStations: { at: null, list: [] },
  airGrid: null, // { png: Buffer, meta: { bbox, time, origin, min, max } }
};

/* ---------- permit register: digs, sites, traffic arrangements ---------- */
// What is being dug, from the first line of the permit's purpose (Finnish). First match wins.
const DIG_CATS = [
  ['tram', /raitio|raide|ratik/],
  ['heat', /kaukol|kaukoj|lämpö|jäähdy/],
  ['water', /vesi|viemär|hulev|vesijohto|hsy/],
  ['gas', /kaasu/],
  ['power', /sähkö|\bkv\b|muuntamo|valaistu|katuvalo|maakaapeli|keskijännite|pienjännite/],
  ['telecom', /tele|kuitu|tiedonsiir|valokaap|mobiil|\b5g\b|antenni|kaapelikanav/],
  ['street', /katu|kadun|jalkakäy|pyörätie|puisto|aluerakent|silta|tunneli|muuri|portaa|kiveys|päällyst/],
  ['building', /rakennus|työmaa|teline|nosturi|kontti|piha|julkisivu|kiinteistö|saneeraus|remontti|purku|purka|tontti|louhin|paalu/],
];
const SITE_CATS = [
  ['building', /rakennus|työmaa|teline|nosturi|kontti|piha|julkisivu|kiinteistö|saneeraus|remontti|purku|purka|tontti|katto|ikkuna|nosto/],
  ['traffic', /liikennemerk|pysäk|suojatie|liikennejärj/],
  ['power', /sähkö|muuntamo/],
];
const catOf = (cats, text) => cats.find(([, re]) => re.test(text))?.[0] ?? 'other';
// The purpose field keeps a change log ("LISÄYS 1.6.2026: …") after the first line: show the first line only.
const firstLine = (s) => String(s ?? '').split('\n')[0].trim().replace(/^(päätöksen ?saaja|työstä vastaava) varaa tilaa[:,]?\s*/i, '').replace(/^kaivutyölle[.;:,]?\s*/i, '').replace(/^./, (c) => c.toUpperCase());

const WORK_LAYERS = [
  { kind: 'dig', layer: 'Kaivuilmoitus_alue', start: 'tyo_alkaa', end: 'tyo_paattyy', cats: DIG_CATS },
  { kind: 'site', layer: 'Aluevuokraus_alue', start: 'tyo_alkaa', end: 'tyo_paattyy', cats: SITE_CATS },
  { kind: 'traffic', layer: 'Tilapainen_liikennejarjestely_alue', start: 'liikennejarjestely_alkaa', end: 'liikennejarjestely_paattyy', cats: null },
];
const helsinkiDate = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Helsinki' }); // YYYY-MM-DD

async function loadWorks() {
  const today = helsinkiDate(), soon = helsinkiDate(Date.now() + 7 * 86400e3);
  const byId = new Map();
  for (const L of WORK_LAYERS) {
    const gj = await (await fetchRes(HEL_WFS + L.layer, 120_000)).json();
    for (const f of gj.features ?? []) {
      const p = f.properties ?? {};
      const start = p[L.start] ?? null, end = p[L.end] ?? null;
      if (end && end < today) continue; // finished
      if (start && start > soon) continue; // not for a while
      const id = `${L.kind}:${p.hakemustunnus ?? f.id}`;
      let w = byId.get(id);
      if (!w) {
        const purpose = String(p.tyon_tarkoitus ?? '');
        const head = firstLine(purpose);
        byId.set(id, (w = {
          id, kind: L.kind, permit: p.hakemustunnus ?? null,
          cat: L.cats ? catOf(L.cats, purpose.split('\n')[0].toLowerCase()) : (p.hakemuksen_laji || 'traffic'),
          title: head || null, address: p.osoite?.trim() || null, district: p.kaupunginosa?.trim() || null,
          start, end, usable: p.toiminnallinen_kunto ?? null, // dig: date the street is back in use
          upcoming: !!start && start > today, by: p.tyon_suorittaja?.trim() || p.hakija?.trim() || null,
          polys: [],
        }));
      }
      w.polys.push(...polysOf(f.geometry));
    }
  }
  const list = [...byId.values()].filter((w) => w.polys.length);
  city.works = { at: new Date().toISOString(), list };
  mark('cityWorks', true, list.length);
}

/* ---------- underground detailed plans ---------- */
// the register mixes 30.03.1990 and 1990-04-12
const isoDate = (d) => { const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(d ?? ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : (d ? String(d).slice(0, 10) : null); };
async function loadUnderground() {
  const list = [];
  for (const [state, layer] of [['in force', 'Kaavahakemisto_alue_maanalainenkaava_voimassa'], ['pending', 'Kaavahakemisto_alue_maanalainenkaava_vireilla']]) {
    const gj = await (await fetchRes(HEL_WFS + layer)).json();
    for (const f of gj.features ?? []) {
      const p = f.properties ?? {};
      const polys = polysOf(f.geometry);
      if (!polys.length) continue;
      list.push({
        id: `ug:${p.kaavatunnus ?? f.id}`, plan: p.kaavatunnus ?? null, state,
        approved: isoDate(p.hyvaksymispvm), inForce: isoDate(p.voimaantulopvm), heightSystem: p.korkeusjarjestelma ?? null, area: p.pintaala ? Math.round(p.pintaala) : null,
        polys,
      });
    }
  }
  city.underground = { at: new Date().toISOString(), list };
  mark('underground', true, list.length);
}

/* ---------- underground plan map tiles (with the plans' level markings) ---------- */
// The city's combined plan map, underground layer, is only published as WMS images: dark grey lines and
// labels such as "maph (-27.0 - +10.0)" (allowed levels, m above sea level) on transparent. That is
// invisible on the dark basemap, so tiles are proxied and recoloured light. Only GetMap with a fixed layer.
const UG_WMS = 'https://kartta.hel.fi/ws/geoserver/avoindata/wms?service=WMS&request=GetMap&layers=avoindata:Ajantasa_asemakaava_maanalainen&styles=&format=image/png&transparent=true';
const ugTiles = new Map(); // key -> Buffer, small LRU
export async function undergroundTile(q) {
  const num = (v) => /^-?\d+(\.\d+)?$/.test(String(v ?? ''));
  const bbox = String(q.bbox ?? '').split(',');
  const w = Number(q.width), h = Number(q.height);
  if (bbox.length !== 4 || !bbox.every(num) || !(w > 0 && w <= 512 && h > 0 && h <= 512)) throw new Error('400 bad tile request');
  const version = q.version === '1.3.0' ? '1.3.0' : '1.1.1';
  const crs = String(q.srs ?? q.crs ?? 'EPSG:4326');
  if (!/^EPSG:(4326|3857)$/.test(crs)) throw new Error('400 bad crs');
  const key = `${version}|${crs}|${bbox.join(',')}|${w}x${h}`;
  if (ugTiles.has(key)) { const b = ugTiles.get(key); ugTiles.delete(key); ugTiles.set(key, b); return b; }
  const url = `${UG_WMS}&version=${version}&${version === '1.3.0' ? 'crs' : 'srs'}=${crs}&bbox=${bbox.join(',')}&width=${w}&height=${h}`;
  const png = PNG.sync.read(Buffer.from(await (await fetchRes(url, 30_000)).arrayBuffer()));
  for (let i = 0; i < png.data.length; i += 4) {
    if (!png.data[i + 3]) continue;
    png.data[i] = 226; png.data[i + 1] = 210; png.data[i + 2] = 255; // light lavender, the layer's colour family
  }
  const out = PNG.sync.write(png, { colorType: 6 });
  ugTiles.set(key, out);
  if (ugTiles.size > 600) ugTiles.delete(ugTiles.keys().next().value);
  return out;
}

/* ---------- FMI urban air-quality stations ---------- */
const AQ_PARAMS = { AQINDEX_PT1H_avg: 'aqi', PM25_PT1H_avg: 'pm25', PM10_PT1H_avg: 'pm10', NO2_PT1H_avg: 'no2', O3_PT1H_avg: 'o3' };
async function loadAirStations() {
  const start = new Date(Date.now() - 4 * 3600e3).toISOString().slice(0, 13) + ':00:00Z';
  const xml = await (await fetchRes('https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature'
    + '&storedquery_id=urban::observations::airquality::hourly::timevaluepair&bbox=24.4,59.95,25.5,60.45'
    + `&parameters=${Object.keys(AQ_PARAMS).join(',')}&starttime=${start}`, 30_000)).text();
  // One <wml2:MeasurementTimeseries> per station × parameter; keep the latest finite value.
  const byStation = new Map();
  for (const m of xml.split('<omso:PointTimeSeriesObservation').slice(1)) {
    const name = /locationcode\/name">([^<]+)/.exec(m)?.[1]?.trim();
    const pos = /<gml:pos>\s*([\d.]+)\s+([\d.]+)/.exec(m);
    const param = /MeasurementTimeseries gml:id="[^"]*?-([A-Za-z0-9_]+)"/.exec(m)?.[1] ?? /param=([A-Za-z0-9_]+)/.exec(m)?.[1];
    if (!name || !pos) continue;
    const key = AQ_PARAMS[param] ?? Object.entries(AQ_PARAMS).find(([k]) => m.includes(k))?.[1];
    if (!key) continue;
    let latest = null;
    for (const t of m.matchAll(/<wml2:time>([^<]+)<\/wml2:time>\s*<wml2:value>([^<]+)<\/wml2:value>/g)) {
      const v = Number(t[2]);
      if (Number.isFinite(v)) latest = { t: t[1], v };
    }
    let s = byStation.get(name);
    if (!s) byStation.set(name, (s = { name, lat: +pos[1], lon: +pos[2], t: null }));
    if (latest) { s[key] = latest.v; if (!s.t || latest.t > s.t) s.t = latest.t; }
  }
  const list = [...byStation.values()].filter((s) => s.t);
  city.airStations = { at: new Date().toISOString(), list };
  mark('airStations', true, list.length);
}

/* ---------- FMI-ENFUSER modelled AQI grid → coloured PNG ---------- */
// AQI 1 good · 2 satisfactory · 3 fair · 4 poor · 5 very poor (FMI/HSY index). Good air stays nearly clear
// so the map isn't washed green; colour and opacity rise together as the air gets worse.
const AQI_STOPS = [
  [1.0, [64, 196, 120], 0.10], [2.0, [196, 214, 64], 0.32], [3.0, [245, 196, 66], 0.50],
  [4.0, [240, 128, 56], 0.62], [5.0, [214, 60, 96], 0.72],
];
function aqiRgba(v) {
  if (!Number.isFinite(v) || v < 0.5 || v > 10) return null;
  const x = Math.min(5, Math.max(1, v));
  let i = 0;
  while (i < AQI_STOPS.length - 2 && x > AQI_STOPS[i + 1][0]) i++;
  const [a, b] = [AQI_STOPS[i], AQI_STOPS[i + 1]];
  const f = (x - a[0]) / (b[0] - a[0]);
  const lerp = (p, q) => p + (q - p) * f;
  return [lerp(a[1][0], b[1][0]), lerp(a[1][1], b[1][1]), lerp(a[1][2], b[1][2]), lerp(a[2], b[2]) * 255];
}
const ENF = 'https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature&storedquery_id=fmi::forecast::enfuser::airquality::helsinki-metropolitan::grid&parameters=AQIndex';
async function loadAirGrid() {
  // The query lists one NetCDF download per model run; take the newest run and ask for the current hour as GeoTIFF.
  const xml = await (await fetchRes(ENF, 30_000)).text();
  const refs = [...xml.matchAll(/fileReference>(https:[^<]+)</g)].map((m) => m[1].replace(/&amp;/g, '&'));
  const latest = refs.map((u) => ({ u, origin: /origintime=([^&]+)/.exec(u)?.[1] })).filter((r) => r.origin).sort((a, b) => (a.origin < b.origin ? 1 : -1))[0];
  if (!latest) throw new Error('enfuser: no model run listed');
  const hour = new Date(Math.floor(Date.now() / 3600e3) * 3600e3).toISOString().replace('.000Z', 'Z');
  if (city.airGrid?.meta.time === hour && city.airGrid.meta.origin === latest.origin) return; // already have it
  const url = latest.u.replace(/starttime=[^&]+/, `starttime=${hour}`).replace(/endtime=[^&]+/, `endtime=${hour}`).replace(/format=[^&]+/, 'format=geotiff');
  const buf = await (await fetchRes(url, 90_000)).arrayBuffer();
  const tiff = await fromArrayBuffer(buf);
  const img = await tiff.getImage(0);
  const [w, h] = [img.getWidth(), img.getHeight()];
  const [raster] = await img.readRasters();
  const nodata = img.getGDALNoData();
  const png = new PNG({ width: w, height: h });
  let min = Infinity, max = -Infinity, sum = 0, n = 0;
  for (let i = 0; i < raster.length; i++) {
    const v = raster[i];
    const c = v === nodata ? null : aqiRgba(v);
    const o = i * 4;
    if (!c) { png.data[o + 3] = 0; continue; }
    png.data[o] = c[0]; png.data[o + 1] = c[1]; png.data[o + 2] = c[2]; png.data[o + 3] = c[3];
    if (v < min) min = v; if (v > max) max = v; sum += v; n++;
  }
  const [west, south, east, north] = img.getBoundingBox();
  city.airGrid = {
    png: PNG.sync.write(png, { colorType: 6, deflateLevel: 6 }),
    meta: { bbox: { west, south, east, north }, time: hour, origin: latest.origin, min: n ? +min.toFixed(2) : null, max: n ? +max.toFixed(2) : null, mean: n ? +(sum / n).toFixed(2) : null, width: w, height: h },
  };
  mark('airGrid', true, n);
}

export function startCity() {
  poll('cityWorks', 3 * 3600e3, loadWorks);
  poll('underground', 24 * 3600e3, loadUnderground);
  poll('airStations', 20 * 60_000, loadAirStations);
  poll('airGrid', 30 * 60_000, loadAirGrid);
}
