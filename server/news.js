// Geolocated local news: Yle's Helsinki/Uusimaa feed + latest-news feed, placed on the map
// from each story's place tags (Yle tags stories with nominative place names).
//   1. Helsinki district names (City of Helsinki open WFS) and metro / train station names (HSL GTFS)
//   2. street / landmark tags (…katu, …tie, …tori, …talo…) → OpenStreetMap Nominatim, bounded to the area, cached
//   3. otherwise the municipality (Helsinki / Espoo / Vantaa / Kauniainen), marked approximate
import { BBOX } from './config.js';
import { hooks, mark, poll } from './sources.js';
import { tt } from './timetable.js';

const FEEDS = ['https://yle.fi/rss/t/18-147345/fi', 'https://yle.fi/rss/uutiset/tuoreimmat'];
const UA = { 'User-Agent': 'helsinki-live-3d/1.0 (private dashboard)' };
const KEEP_MS = 48 * 3600e3;
const MUNICIPALITIES = {
  helsinki: [60.1699, 24.9384], espoo: [60.2055, 24.6559], vantaa: [60.2934, 25.0378], kauniainen: [60.2105, 24.7289],
  'helsingin ydinkeskusta': [60.1695, 24.9415],
};
const REGION = /^(Uusimaa|Helsinki|Espoo|Vantaa|Kauniainen|Helsingin seutu|pääkaupunkiseutu)$/i;
const LANDMARK = /(katu|tie|kuja|polku|tori|puisto|ranta|talo|saari|niemi|mäki|lahti|kenttä|asema|kirkko|silta|halli|areena|stadion|satama|linna|museo|kirjasto|sairaala|tunneli|väylä|aukio|esplanadi|terminaali|kampus|ostoskeskus)$/i;

export const news = { items: [] };
const gazetteer = new Map(); // lowercase name → { lat, lon, kind }
let gazetteerAt = 0;

async function loadAreas(typeName, kind) {
  const r = await fetch(`https://kartta.hel.fi/ws/geoserver/avoindata/wfs?service=WFS&version=2.0.0&request=GetFeature&typeName=avoindata:${typeName}&outputFormat=application/json&srsName=EPSG:4326`, { headers: UA, signal: AbortSignal.timeout(60_000) });
  const j = await r.json();
  for (const f of j.features ?? []) {
    const ring = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates[0][0] : f.geometry.coordinates[0];
    let x = 0, y = 0;
    for (const [lon, lat] of ring) { x += lon; y += lat; }
    const pos = { lat: y / ring.length, lon: x / ring.length, kind };
    for (const [n, lang] of [[f.properties.nimi_fi, 'fi'], [f.properties.nimi_se, 'sv']]) {
      if (!n) continue;
      const name = n.charAt(0) + n.slice(1).toLowerCase(); // KALLIO → Kallio
      if (!gazetteer.has(name.toLowerCase())) gazetteer.set(name.toLowerCase(), { ...pos, name, lang });
    }
  }
}
async function loadGazetteer() {
  gazetteer.clear();
  for (const [t, k] of [['Piirijako_osaalue', 'district'], ['Kaupunginosajako', 'district']]) {
    try { await loadAreas(t, k); } catch (e) { console.warn('[news] areas', t, e.message); }
  }
  for (const s of tt.stops?.values() ?? []) { // station names (metro + rail)
    const k = s.name.toLowerCase();
    if ((s.mode === 'metro' || s.mode === 'train') && !gazetteer.has(k) && !MUNICIPALITIES[k]) gazetteer.set(k, { lat: s.lat, lon: s.lon, kind: 'station', name: s.name });
  }
  buildStems();
  gazetteerAt = Date.now();
}

// Finnish place names inflect (Kallio → Kalliossa, Kamppi → Kampissa, Vanhakaupunki → Vanhassakaupungissa),
// so headline words are matched against stems: the name minus its ending, plus common consonant-gradation forms.
let stems = []; // [stem, entry]
function stemsOf(name) {
  const n = name.toLowerCase();
  const out = new Set([n]);
  const grad = [[/kaupunki$/, 'kaupung'], [/mäki$/, 'mäe'], [/lahti$/, 'lahde'], [/nen$/, 'se'], [/([ptk])\1([aeiouyäö])$/, '$1$2'], [/nki$/, 'ngi']];
  for (const [re, rep] of grad) if (re.test(n)) out.add(n.replace(re, rep));
  for (const v of [...out]) if (v.length >= 6) out.add(v.slice(0, Math.max(5, v.length - 2)));
  return [...out].filter((x) => x.length >= 5);
}
function buildStems() {
  stems = [];
  // headlines are Finnish: Finnish district names only; station names only when long enough not to be a first name
  for (const e of gazetteer.values()) {
    if (!e.name || e.lang === 'sv' || (e.kind === 'station' ? e.name.length < 7 : e.name.length < 5)) continue;
    for (const st of stemsOf(e.name)) stems.push([st, e]);
  }
  stems.sort((a, b) => b[0].length - a[0].length); // longest (most specific) first
}
function placeInText(text) {
  // compound forms like "Vanhassakaupungissa" inflect both parts: also try the word with "ssa"/"lla" removed mid-word
  const words = (text.match(/[A-ZÅÄÖ][a-zåäö-]{3,}/g) ?? []).map((w) => w.toLowerCase());
  for (const w of words) {
    const variants = [w, w.replace(/^(\w+?)(ssa|ssä|sta|stä|lla|llä|an|en|in)(?=\w{5,})/, '$1')];
    for (const v of variants) for (const [st, e] of stems) if (v.startsWith(st) && v.length <= st.length + 8) return e;
  }
  return null;
}

// Nominatim: ≤ 1 request/s, results (and misses) cached for the process lifetime
const geoCache = new Map();
let lastGeo = 0;
async function geocode(name) {
  const key = name.toLowerCase();
  if (geoCache.has(key)) return geoCache.get(key);
  const wait = lastGeo + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeo = Date.now();
  let hit = null;
  try {
    const q = new URLSearchParams({ q: name, format: 'jsonv2', limit: '1', bounded: '1', countrycodes: 'fi',
      viewbox: `${BBOX.minLon},${BBOX.maxLat},${BBOX.maxLon},${BBOX.minLat}` });
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${q}`, { headers: UA, signal: AbortSignal.timeout(15_000) });
    const j = r.ok ? await r.json() : [];
    if (j[0]) hit = { lat: +j[0].lat, lon: +j[0].lon, kind: 'street' };
  } catch { return null; } // network error: don't cache
  geoCache.set(key, hit);
  return hit;
}

const tagText = (s, t) => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(s); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : null; };
const decode = (s) => s?.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<[^>]+>/g, '');

async function locate(tags) {
  let best = null; // { lat, lon, kind, place, rank }
  const RANK = { street: 3, station: 2, district: 2, city: 1 };
  for (const raw of tags) {
    const t = raw.replace(/\s*\(.*\)\s*$/, '').trim();
    const k = t.toLowerCase();
    let hit = null;
    if (MUNICIPALITIES[k]) hit = { lat: MUNICIPALITIES[k][0], lon: MUNICIPALITIES[k][1], kind: 'city' }; // before stations: "Helsinki" is also a station
    else if (gazetteer.has(k)) hit = gazetteer.get(k);
    else if (LANDMARK.test(t) && /^[A-ZÅÄÖ]/.test(t)) hit = await geocode(`${t}, Uusimaa`);
    if (hit && (!best || RANK[hit.kind] > best.rank)) best = { ...hit, place: hit.name ?? t, rank: RANK[hit.kind] };
  }
  return best;
}
async function locateItem(tags, text) {
  const best = await locate(tags);
  if (best && best.rank >= 2) return best;
  const e = placeInText(text); // finer than the municipality tag?
  if (e) return { lat: e.lat, lon: e.lon, kind: e.kind, place: e.name, rank: 2 };
  return best;
}

async function refresh() {
  if (Date.now() - gazetteerAt > 24 * 3600e3 || (gazetteer.size < 80 && tt.ready)) await loadGazetteer();
  const prev = new Map(news.items.map((i) => [i.id, i]));
  const out = new Map();
  for (const url of FEEDS) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const xml = await r.text();
    for (const it of xml.split('<item>').slice(1)) {
      const link = decode(tagText(it, 'link'));
      if (!link || out.has(link)) continue;
      const t = Date.parse(tagText(it, 'pubDate'));
      if (!(Date.now() - t < KEEP_MS)) continue;
      const tags = [...it.matchAll(/<category[^>]*>([^<]*)<\/category>/g)].map((m) => decode(m[1]).trim());
      // stories from the national feed must be tagged to the Helsinki region
      if (url !== FEEDS[0] && !tags.some((x) => REGION.test(x))) continue;
      const old = prev.get(link);
      const loc = old ? old.loc : await locateItem(tags, `${decode(tagText(it, 'title'))} ${decode(tagText(it, 'description'))}`);
      if (!loc) continue; // not tied to a place in the area
      out.set(link, {
        id: link, link, t: new Date(t).toISOString(), title: decode(tagText(it, 'title')), summary: decode(tagText(it, 'description'))?.slice(0, 300),
        topics: tags.filter((x) => x !== loc.place && !LANDMARK.test(x) && !gazetteer.has(x.toLowerCase()) && !MUNICIPALITIES[x.toLowerCase()] && x !== 'Uusimaa' && x !== 'Kotimaa').slice(0, 4),
        loc, lat: loc.lat, lon: loc.lon, place: loc.place, precision: loc.kind,
        // (topics never repeat the place itself)
      });
    }
  }
  news.items = [...out.values()].sort((a, b) => b.t.localeCompare(a.t));
  hooks.news?.(news.items);
  mark('news', true, news.items.length);
}

export function startNews() {
  // wait for the timetable so station names are in the gazetteer
  const go = () => poll('news', 10 * 60_000, refresh);
  const wait = setInterval(() => { if (tt.ready) { clearInterval(wait); go(); } }, 5000);
  setTimeout(() => { if (!tt.ready) { clearInterval(wait); go(); } }, 120_000);
}
