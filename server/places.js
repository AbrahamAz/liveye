// Places from the City of Helsinki Service Map (api.hel.fi/servicemap, open, no key), refreshed daily.
// Each layer is a list of categories, each one or more Service Map "service nodes" (a node includes its
// sub-nodes). A unit listed under several categories keeps the first. Units at the same address (a
// hospital's departments, a museum's cafe) become one place with several entries. Helsinki only.
import { mark, poll } from './sources.js';

const LAYERS = {
  sights: [['museum', [745]], ['sight', [749]]],
  food: [['bar', [2174]], ['restaurant', [751]]],
  hotels: [['hotel', [736]]],
  hospitals: [['emergency', [1000]], ['hospital', [1009]]],
  clinics: [['station', [991, 2190]], ['pharmacy', [990]], ['dental', [995]]],
};
const FIELDS = 'name,location,www,description,picture_url,street_address,phone';
const API = 'https://api.hel.fi/servicemap/v2/unit/?municipality=helsinki&page_size=1000&only=' + FIELDS;
const UA = { 'User-Agent': 'helsinki-live-3d (private dashboard)' };

export const places = { at: null, layers: {} };

const pick = (o) => (o == null ? null : typeof o === 'string' ? o : o.en || o.fi || o.sv || null);
const trim = (s, n) => (s && s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s);

async function fetchNode(ids) {
  const out = [];
  let url = `${API}&service_node=${ids.join(',')}`;
  for (let page = 0; url && page < 10; page++) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`${r.status} servicemap`);
    const j = await r.json();
    out.push(...(j.results ?? []));
    url = j.next;
  }
  return out;
}

async function loadPlaces() {
  const layers = {};
  for (const [key, cats] of Object.entries(LAYERS)) {
    const seen = new Set(), byAddr = new Map();
    for (const [cat, nodes] of cats) {
      for (const u of await fetchNode(nodes)) {
        const c = u.location?.coordinates;
        if (!c || seen.has(u.id)) continue;
        seen.add(u.id);
        const addr = pick(u.street_address);
        const k = addr ? `${addr.toLowerCase()}` : `${c[0].toFixed(4)},${c[1].toFixed(4)}`;
        let p = byAddr.get(k);
        if (!p) byAddr.set(k, (p = { id: `${key}:${u.id}`, cat, lon: c[0], lat: c[1], address: addr, entries: [] }));
        p.entries.push({
          id: u.id, cat, name: pick(u.name), desc: trim(pick(u.description), 700), photo: u.picture_url || null,
          www: pick(u.www), phone: u.phone || null,
        });
      }
    }
    // a place takes the most important category among its entries (order as listed above)
    const rank = Object.fromEntries(cats.map(([c], i) => [c, i]));
    for (const p of byAddr.values()) {
      p.entries.sort((a, b) => rank[a.cat] - rank[b.cat] || (a.name ?? '').length - (b.name ?? '').length);
      p.cat = p.entries[0].cat; // the card's title is the first entry: emergency department before X-ray unit
    }
    layers[key] = [...byAddr.values()];
  }
  places.layers = layers;
  places.at = new Date().toISOString();
  mark('places', true, Object.values(layers).reduce((n, l) => n + l.length, 0));
}

export function startPlaces() {
  poll('places', 24 * 3600e3, loadPlaces);
}
