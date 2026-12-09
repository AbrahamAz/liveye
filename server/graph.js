// A knowledge graph per city, for Ask <City> (graph-backed retrieval next to the SQL lake).
//
// Nodes (id prefix):  station:  line:  district:  place:  disruption:
// Edges (rel):        SERVES      line → station          (the line calls there)
//                     NEXT        station → station       (consecutive calls; props.lines lists the lines)
//                     IN          station|place → district
//                     NEAR        place → station         (nearest station within 600 m; props.m)
//                     WALK        station ↔ station       (within 250 m; props.m)
//                     AFFECTS     disruption → line|station
//
// Where it comes from:
//   Helsinki             HSL GTFS timetable (server/timetable.js): every trip's stop sequence
//   Transitous cities    the stop-to-stop hops in each Transitous poll (hooks.hops), accumulated on disk, so the
//                        network fills in over the first day (lines not run since the server started are missing)
//   all                  places (Service Map / OpenStreetMap), districts (OpenStreetMap admin boundaries via
//                        Overpass, weekly), disruptions (server/extras.js)
// Tallinn: stations, places and districts, no line topology yet (its feed has no stop sequences).
//
// Rebuilt every 15 min; saved to CACHE_DIR/<city>-graph.json (and the hop memory to <city>-hops.json).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CITY, IS_HELSINKI } from './cities.js';
import { CACHE_DIR } from './config.js';
import { extras } from './extras.js';
import { places } from './places.js';
import { hooks, mark } from './sources.js';
import { tln } from './tallinn.js';
import { tt } from './timetable.js';
import { transitousStops } from './transitous.js';

const UA = { 'User-Agent': 'city-live-3d (private dashboard)' };
export const graph = { at: null, version: 0, nodes: new Map(), edges: [], out: new Map(), inn: new Map() };

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const M_LAT = 111_320;
const metres = (a, b) => Math.hypot((a.lat - b.lat) * M_LAT, (a.lon - b.lon) * M_LAT * Math.cos((a.lat * Math.PI) / 180));

/* ---------------- hop memory (Transitous cities) ---------------- */
const HOPS_FILE = `${CACHE_DIR}/${CITY.id}-hops.json`;
const hops = new Map(); // `${mode}|${line}|${from}|${to}` → { mode, line, from:{name,lat,lon}, to:{…}, seen }
try { for (const h of JSON.parse(readFileSync(HOPS_FILE, 'utf8'))) hops.set(`${h.mode}|${h.line}|${h.from.name}|${h.to.name}`, h); } catch { /* none yet */ }
hooks.hops = (list) => {
  const now = Date.now();
  for (const h of list) {
    if (!h.line || !h.from?.name || !h.to?.name || h.from.name === h.to.name) continue;
    const k = `${h.mode}|${h.line}|${h.from.name}|${h.to.name}`;
    const x = hops.get(k);
    if (x) x.seen = now; else hops.set(k, { ...h, seen: now });
  }
};
function saveHops() {
  const old = Date.now() - 21 * 24 * 3600e3; // a hop not seen for three weeks is gone (timetable change)
  for (const [k, h] of hops) if (h.seen < old) hops.delete(k);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(HOPS_FILE, JSON.stringify([...hops.values()]));
}

/* ---------------- districts (OpenStreetMap admin boundaries) ---------------- */
let districts = []; // [{ name, level, rings: [[[lon, lat], …], …], bbox }]
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
function joinRings(ways) { // outer member ways → closed rings
  const segs = ways.map((w) => w.map((p) => [p.lon, p.lat])), rings = [];
  const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
  while (segs.length) {
    let ring = segs.shift();
    for (let guard = 0; key(ring[0]) !== key(ring.at(-1)) && guard < 5000; guard++) {
      const end = key(ring.at(-1));
      const i = segs.findIndex((s) => key(s[0]) === end || key(s.at(-1)) === end);
      if (i < 0) break;
      const s = segs.splice(i, 1)[0];
      ring = ring.concat(key(s[0]) === end ? s.slice(1) : s.reverse().slice(1));
    }
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}
const inRing = (lon, lat, r) => {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    if ((r[i][1] > lat) !== (r[j][1] > lat) && lon < ((r[j][0] - r[i][0]) * (lat - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c;
  }
  return c;
};
function districtAt(lon, lat) {
  for (const d of districts) {
    if (lon < d.bbox[0] || lon > d.bbox[2] || lat < d.bbox[1] || lat > d.bbox[3]) continue;
    let inside = false;
    for (const r of d.rings) if (inRing(lon, lat, r)) inside = !inside; // holes flip back
    if (inside) return d;
  }
  return null;
}
async function loadDistricts() {
  const file = `${CACHE_DIR}/${CITY.id}-districts.json`;
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (Date.now() - c.at < 30 * 24 * 3600e3) { districts = c.districts; return; }
  }
  const b = CITY.transitBox ?? CITY.bbox;
  const q = `[out:json][timeout:170];rel["boundary"="administrative"]["admin_level"~"^(7|8|9|10)$"]["name"](${b.minLat},${b.minLon},${b.maxLat},${b.maxLon});out geom;`;
  let j, last;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: q }), headers: UA, signal: AbortSignal.timeout(180_000) });
      if (!r.ok) throw new Error(`${r.status} ${new URL(url).host}`);
      j = await r.json();
      break;
    } catch (e) { last = e; }
  }
  if (!j) throw last;
  const all = (j.elements ?? []).map((e) => {
    const rings = joinRings((e.members ?? []).filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry).map((m) => m.geometry))
      .concat(joinRings((e.members ?? []).filter((m) => m.type === 'way' && m.role === 'inner' && m.geometry).map((m) => m.geometry)));
    const pts = rings.flat();
    return { name: e.tags.name, level: Number(e.tags.admin_level), rings, bbox: [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))] };
  }).filter((d) => d.rings.length);
  // the finest level that splits the city centre into a usable number of districts (Zurich: Kreise at 9 vs
  // 34 Quartiere at 10, Oslo: bydeler at 9, …): it must contain the centre and have 4–150 parts
  const centre = CITY.center;
  const levels = [10, 9, 8].map((lv) => all.filter((d) => d.level === lv)).filter((ds) => ds.length >= 4 && ds.length <= 150
    && ds.some((d) => d.rings.some((r) => inRing(centre.lon, centre.lat, r))));
  // fallback (a boundary whose ways did not join into rings around the centre): any level with 4–150 parts
  districts = levels[0] ?? [10, 9, 8, 7].map((lv) => all.filter((d) => d.level === lv)).find((ds) => ds.length >= 4 && ds.length <= 150) ?? [];
  if (!districts.length) throw new Error('no usable district boundaries'); // retried; never cached empty
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ at: Date.now(), districts }));
  console.log(`[graph] ${districts.length} districts (admin level ${districts[0]?.level ?? '—'})`);
}

/* ---------------- build ---------------- */
function build() {
  const nodes = new Map(), edges = [], edgeKey = new Set();
  const node = (id, type, name, lat, lon, props = {}) => {
    const n = nodes.get(id);
    if (n) { Object.assign(n.props, props); return n; }
    const x = { id, type, name, lat: lat ?? null, lon: lon ?? null, props };
    nodes.set(id, x);
    return x;
  };
  const edge = (src, rel, dst, props = {}) => {
    const k = `${src}|${rel}|${dst}`;
    if (edgeKey.has(k)) return;
    edgeKey.add(k);
    edges.push({ src, rel, dst, props });
  };
  const stationId = (name) => `station:${norm(name)}`;
  const station = (name, lat, lon, mode) => {
    const n = node(stationId(name), 'station', name, lat, lon, {});
    if (mode) (n.props.modes ??= []).includes(mode) || n.props.modes.push(mode);
    return n;
  };
  const nexts = new Map(); // `${a}|${b}` → Set(lines)

  if (IS_HELSINKI && tt.ready) {
    // HSL GTFS: parent stations group platforms; every trip pattern gives SERVES and NEXT edges
    for (const s of tt.stops.values()) if (!s.station) station(s.name, s.lat, s.lon, s.mode);
    const seen = new Set();
    for (const t of tt.trips.values()) {
      const r = tt.routes.get(t.route);
      if (!r?.short) continue;
      const pat = `${t.route}|${t.stops.join(',')}`;
      if (seen.has(pat)) continue;
      seen.add(pat);
      const lineId = `line:${r.mode}:${norm(r.short)}`;
      node(lineId, 'line', r.short, null, null, { mode: r.mode, long: r.long ?? null });
      let prev = null;
      for (const si of t.stops) {
        const s = tt.stops.get(tt.stopIds[si]);
        if (!s) continue;
        const sid = stationId(s.name);
        edge(lineId, 'SERVES', sid);
        if (prev && prev !== sid) { const k = `${prev}|${sid}`; (nexts.get(k) ?? nexts.set(k, new Set()).get(k)).add(r.short); }
        prev = sid;
      }
    }
  } else if (CITY.id === 'tallinn') {
    for (const s of tln.stops) station(s.name, s.lat, s.lon, null); // TLT GTFS stops (no stop sequences in the live feed)
  } else {
    for (const r of transitousStops() ?? []) station(r[2], r[3], r[4], r[5]);
    for (const h of hops.values()) {
      const a = station(h.from.name, h.from.lat, h.from.lon, h.mode), b = station(h.to.name, h.to.lat, h.to.lon, h.mode);
      const lineId = `line:${h.mode}:${norm(h.line)}`;
      node(lineId, 'line', h.line, null, null, { mode: h.mode });
      edge(lineId, 'SERVES', a.id); edge(lineId, 'SERVES', b.id);
      const k = `${a.id}|${b.id}`;
      (nexts.get(k) ?? nexts.set(k, new Set()).get(k)).add(h.line);
    }
  }
  for (const [k, lines] of nexts) { const [a, b] = k.split('|'); edge(a, 'NEXT', b, { lines: [...lines].sort() }); }
  // WALK: stations within 250 m of each other (a rail station and the bus stop named after it, two sides of a square)
  const served = [...nodes.values()].filter((n) => n.type === 'station' && n.lat != null && nexts.size && [...nexts.keys()].length);
  const wgrid = new Map(), wcell = (lat, lon) => `${Math.floor(lat * 400)}|${Math.floor(lon * 250)}`; // ~280 m × ~300 m
  for (const n of served) { const c = wcell(n.lat, n.lon); (wgrid.get(c) ?? wgrid.set(c, []).get(c)).push(n); }
  for (const a of served) {
    const la = Math.floor(a.lat * 400), lo = Math.floor(a.lon * 250);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const b of wgrid.get(`${la + i}|${lo + j}`) ?? []) {
      if (b.id <= a.id) continue;
      const m = metres(a, b);
      if (m <= 250) edge(a.id, 'WALK', b.id, { m: Math.round(m) });
    }
  }

  // districts
  for (const d of districts) node(`district:${norm(d.name)}`, 'district', d.name, null, null, { level: d.level });
  const stations = [...nodes.values()].filter((n) => n.type === 'station' && n.lat != null);
  for (const s of stations) { const d = districtAt(s.lon, s.lat); if (d) edge(s.id, 'IN', `district:${norm(d.name)}`); }

  // places: IN district, NEAR the nearest station (grid lookup)
  const cell = (lat, lon) => `${Math.floor(lat * 200)}|${Math.floor(lon * 100)}`; // ~550 m × ~750 m cells
  const grid = new Map();
  for (const s of stations) { const c = cell(s.lat, s.lon); (grid.get(c) ?? grid.set(c, []).get(c)).push(s); }
  const nearest = (lat, lon) => {
    let best = null, bm = 600;
    const la = Math.floor(lat * 200), lo = Math.floor(lon * 100);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const s of grid.get(`${la + i}|${lo + j}`) ?? []) {
      const m = metres(s, { lat, lon });
      if (m < bm) { bm = m; best = s; }
    }
    return best ? [best, Math.round(bm)] : null;
  };
  for (const [layer, list] of Object.entries(places.layers ?? {})) for (const p of list) {
    const e0 = p.entries?.[0];
    const id = `place:${p.id}`;
    node(id, 'place', e0?.name ?? p.address ?? p.cat, p.lat, p.lon, { layer, category: p.cat, address: p.address ?? null, website: e0?.www ?? null,
      ...(p.entries.length > 1 ? { entries: p.entries.slice(0, 8).map((e) => e.name) } : {}), ...(e0?.desc ? { info: e0.desc.slice(0, 200) } : {}) });
    const d = districtAt(p.lon, p.lat);
    if (d) edge(id, 'IN', `district:${norm(d.name)}`);
    const n = nearest(p.lat, p.lon);
    if (n) edge(id, 'NEAR', n[0].id, { m: n[1] });
  }

  // live disruptions
  for (const x of extras.disruptions?.list ?? []) {
    const id = `disruption:${x.id}`;
    node(id, 'disruption', x.title, null, null, { text: x.text?.slice(0, 400) ?? null, from: x.from ? new Date(x.from).toISOString() : null, to: x.to ? new Date(x.to).toISOString() : null, severity: x.severity, source: x.source });
    for (const l of x.lines ?? []) for (const n of nodes.values()) if (n.type === 'line' && norm(n.name) === norm(l)) edge(id, 'AFFECTS', n.id);
    for (const s of x.stops ?? []) if (nodes.has(stationId(s[2]))) edge(id, 'AFFECTS', stationId(s[2]));
  }

  // degree + adjacency
  const out = new Map(), inn = new Map();
  for (const e of edges) { (out.get(e.src) ?? out.set(e.src, []).get(e.src)).push(e); (inn.get(e.dst) ?? inn.set(e.dst, []).get(e.dst)).push(e); }
  // drop stations with no edges at all (outside the network the hops have reached, and not near anything)
  if (CITY.id !== 'tallinn') for (const n of [...nodes.values()]) if (n.type === 'station' && !out.has(n.id) && !inn.has(n.id)) nodes.delete(n.id);
  Object.assign(graph, { at: new Date().toISOString(), version: graph.version + 1, nodes, edges, out, inn });
  mark('graph', true, nodes.size);
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(`${CACHE_DIR}/${CITY.id}-graph.json`, JSON.stringify({ at: graph.at, nodes: [...nodes.values()], edges }));
  } catch (e) { console.warn('[graph] save', e.message); }
}

/* ---------------- queries (the Ask tools) ---------------- */
const brief = (n) => n && ({ id: n.id, type: n.type, name: n.name, ...(n.lat != null ? { lat: Math.round(n.lat * 1e5) / 1e5, lon: Math.round(n.lon * 1e5) / 1e5 } : {}), ...n.props });
export function stats() {
  const by = (xs, f) => xs.reduce((m, x) => ((m[f(x)] = (m[f(x)] ?? 0) + 1), m), {});
  return { builtAt: graph.at, nodes: by([...graph.nodes.values()], (n) => n.type), edges: by(graph.edges, (e) => e.rel), hopsKnown: hops.size };
}
export function search(q, type, limit = 12) {
  const k = norm(q);
  if (!k) return [];
  const out = [];
  for (const n of graph.nodes.values()) {
    if (type && n.type !== type) continue;
    const nm = norm(n.name);
    const score = nm === k ? 0 : nm.startsWith(k) ? 1 : nm.includes(k) ? 2 : k.split(' ').every((w) => nm.includes(w)) ? 3 : -1;
    if (score >= 0) out.push([score, (graph.out.get(n.id)?.length ?? 0) + (graph.inn.get(n.id)?.length ?? 0), n]);
  }
  return out.sort((a, b) => a[0] - b[0] || b[1] - a[1]).slice(0, limit).map(([, deg, n]) => ({ ...brief(n), degree: deg }));
}
export function neighbors(id, rel, limit = 60) {
  const n = graph.nodes.get(id);
  if (!n) return { error: `no node ${id}; use graph_search to find ids` };
  const group = {};
  const add = (dir, e, other) => {
    if (rel && e.rel !== rel) return;
    const k = `${dir === 'out' ? '' : '←'}${e.rel}`;
    const g = (group[k] ??= { count: 0, items: [] });
    g.count++;
    if (g.items.length < limit) g.items.push({ ...brief(graph.nodes.get(other)) ?? { id: other }, ...(Object.keys(e.props).length ? { edge: e.props } : {}) });
  };
  for (const e of graph.out.get(id) ?? []) add('out', e, e.dst);
  for (const e of graph.inn.get(id) ?? []) add('in', e, e.src);
  return { node: brief(n), relations: group };
}
// Fewest changes, then fewest stops, between two stations: Dijkstra over (station, line) states along NEXT edges
// (either direction); staying on a line costs 1 per stop, changing line adds CHANGE.
const CHANGE = 12, WALK = 'walk';
export function path(fromId, toId) {
  if (!graph.nodes.has(fromId) || !graph.nodes.has(toId)) return { error: 'both ends must be station ids from graph_search' };
  if (fromId === toId) return { stops: 0, changes: 0, legs: [] };
  const adj = (id) => [...(graph.out.get(id) ?? []).filter((e) => e.rel === 'NEXT' || e.rel === 'WALK').map((e) => [e.dst, e.rel === 'WALK' ? [WALK] : e.props.lines]),
    ...(graph.inn.get(id) ?? []).filter((e) => e.rel === 'NEXT' || e.rel === 'WALK').map((e) => [e.src, e.rel === 'WALK' ? [WALK] : e.props.lines])];
  const dist = new Map(), prev = new Map(), heap = [[0, fromId, '']];
  const push = (x) => { heap.push(x); for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; for (let i = 0; ;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  dist.set(`${fromId}|`, 0);
  let goal = null;
  while (heap.length) {
    const [d, id, line] = pop();
    const key = `${id}|${line}`;
    if (d > (dist.get(key) ?? Infinity)) continue;
    if (id === toId) { goal = key; break; }
    for (const [nb, lines] of adj(id)) for (const l of lines) {
      // a walk is a change of its own (and never two in a row); boarding after a walk is free
      if (l === WALK && line === WALK) continue;
      const nd = d + 1 + (line && l !== line && line !== WALK ? CHANGE : 0) + (l === WALK ? 2 : 0), nk = `${nb}|${l}`;
      if (nd < (dist.get(nk) ?? Infinity)) { dist.set(nk, nd); prev.set(nk, key); push([nd, nb, l]); }
    }
  }
  if (!goal) return { error: 'no connection known between these stations (the network fills in as lines run)' };
  const chain = [];
  for (let k = goal; k; k = prev.get(k)) chain.unshift(k.split('|'));
  const name = (id) => graph.nodes.get(id)?.name ?? id;
  const legs = [];
  for (let i = 1; i < chain.length; i++) {
    const [id, line] = chain[i], leg = legs.at(-1);
    if (leg && leg.line === line) { leg.to = id; leg.stops++; } else legs.push({ line, from: chain[i - 1][0], to: id, stops: 1 });
  }
  return { stops: legs.filter((l) => l.line !== WALK).reduce((n, l) => n + l.stops, 0), changes: legs.filter((l) => l.line !== WALK).length - 1,
    legs: legs.map((l) => (l.line === WALK ? { walk: `${name(l.from)} → ${name(l.to)}`, m: (graph.out.get(l.from) ?? []).concat(graph.inn.get(l.from) ?? []).find((e) => e.rel === 'WALK' && (e.src === l.to || e.dst === l.to))?.props.m ?? null } : { ride: l.line, mode: graph.nodes.get([...graph.nodes.keys()].find((k) => k.startsWith('line:') && graph.nodes.get(k).name === l.line))?.props.mode ?? null, from: name(l.from), to: name(l.to), stops: l.stops })),
    note: 'network only: no timetable, frequency or walking between nearby stations' };
}
export const nodesForSql = () => [...graph.nodes.values()].map((n) => ({ id: n.id, type: n.type, name: n.name, lat: n.lat, lon: n.lon, props: JSON.stringify(n.props) }));
export const edgesForSql = () => graph.edges.map((e) => ({ src: e.src, rel: e.rel, dst: e.dst, props: JSON.stringify(e.props) }));

export function startGraph() {
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { try { saveHops(); } catch { /* best effort */ } });
  const districtsTry = () => loadDistricts().then(build).catch((e) => {
    console.warn('[graph] districts', e.message);
    setTimeout(districtsTry, /no usable/.test(e.message) ? 24 * 3600e3 : 10 * 60_000); // Overpass busy: soon; no boundaries: tomorrow
  });
  setTimeout(districtsTry, 90_000);
  // early rebuilds while stops, places (Overpass can be slow) and hops arrive, then every 15 min
  for (const m of [3, 6, 10]) setTimeout(() => { try { saveHops(); build(); } catch (e) { console.warn('[graph]', e.message); } }, m * 60_000);
  setInterval(() => { try { saveHops(); build(); } catch (e) { console.warn('[graph]', e.message); } }, 15 * 60_000).unref();
}
