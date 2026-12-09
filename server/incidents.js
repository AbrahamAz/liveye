// Live incident detector.
//
// Watches every bus and tram (HSL HFP) on an H3 resolution-8 grid (~0.7 km² hexagons).
// Each minute it compares the last 10 minutes in each hexagon with what is normal there:
//   - the historical baseline (same hexagon, hour, weekday/weekend, last 14 days) once
//     ≥ 3 days exist, otherwise
//   - the same hexagon's previous ~90 minutes.
// A hexagon fires when moving speed collapses, vehicles sit still far more than normal,
// or several vehicles lose schedule time while inside it. Neighbouring firing hexagons
// are merged into one incident, and the incident collects the evidence around it:
// traffic notices / roadworks, City of Helsinki street works (digs, sites, traffic
// arrangements), local news, events, weather, road surface, lightning, and the nearest cameras.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cellToBoundary, cellToLatLng, cellToParent, gridDisk, latLngToCell } from 'h3-js';
import { LAKE, rows } from './analysis.js';
import { city } from './city.js';
import { intel } from './intel.js';
import { news } from './news.js';
import { cameras, events, liveCams } from './pois.js';
import { getJSON, hooks, inBbox, mark, poll, state } from './sources.js';
import { tt } from './timetable.js';

const RES = 8, MIN = 60_000;
const NOW_WIN = 10, REF_FROM = 100, REF_TO = 15; // minutes
const MODES = new Set(['bus', 'tram']);

/* ---------------- detector core (pure; also used by the replay tool) ---------------- */
export class Detector {
  constructor({ baseline = new Map() } = {}) {
    this.cells = new Map(); // cell → Map(minute → agg)
    this.lastSample = new Map(); // vehicle → t (throttle 10 s)
    this.baseline = baseline; // `${cell}|${hour}|${weekend}|${mode}` → { v, stopped, days }
    this.firing = new Map(); // cell → { since, quiet }
  }

  feed({ t, id, mode, lat, lon, spd, dl, route }) {
    if (!MODES.has(mode) || lat == null || spd == null) return;
    if (t - (this.lastSample.get(id) ?? 0) < 10_000) return;
    this.lastSample.set(id, t);
    const cell = latLngToCell(lat, lon, RES), m = Math.floor(t / MIN);
    let buckets = this.cells.get(cell);
    if (!buckets) this.cells.set(cell, (buckets = new Map()));
    let a = buckets.get(m);
    if (!a) buckets.set(m, (a = { n: 0, moving: 0, sum: 0, stopped: 0, veh: new Set(), routes: new Map(), mode: new Map(), dl: new Map() }));
    a.n++;
    if (spd > 0.5) { a.moving++; a.sum += spd * 3.6; } else a.stopped++;
    a.veh.add(id);
    if (route) a.routes.set(route, (a.routes.get(route) ?? 0) + 1);
    a.mode.set(mode, (a.mode.get(mode) ?? 0) + 1);
    if (dl != null) { // first and last delay of this vehicle in this cell-minute
      const e = a.dl.get(id);
      if (!e) a.dl.set(id, [t, dl, t, dl, route]); else { e[2] = t; e[3] = dl; }
    }
  }

  window(buckets, m0, m1) {
    const w = { n: 0, moving: 0, sum: 0, stopped: 0, veh: new Set(), routes: new Map(), mode: new Map() };
    for (let m = m0; m <= m1; m++) {
      const a = buckets.get(m);
      if (!a) continue;
      w.n += a.n; w.moving += a.moving; w.sum += a.sum; w.stopped += a.stopped;
      for (const v of a.veh) w.veh.add(v);
      for (const [r, c] of a.routes) w.routes.set(r, (w.routes.get(r) ?? 0) + c);
      for (const [r, c] of a.mode) w.mode.set(r, (w.mode.get(r) ?? 0) + c);
    }
    w.v = w.moving ? w.sum / w.moving : null;
    w.stoppedShare = w.n ? w.stopped / w.n : null;
    return w;
  }

  // schedule time lost by vehicles while in this cell during the window (s)
  losses(buckets, m0, m1) {
    const span = new Map(); // vehicle → [tFirst, dlFirst, tLast, dlLast, route]
    for (let m = m0; m <= m1; m++) {
      const a = buckets.get(m);
      if (!a) continue;
      for (const [id, e] of a.dl) {
        const s = span.get(id);
        if (!s) span.set(id, [...e]); else { s[2] = e[2]; s[3] = e[3]; }
      }
    }
    const out = [];
    for (const [id, [t0, d0, t1, d1, route]] of span) {
      const mins = (t1 - t0) / MIN;
      if (mins >= 1) out.push({ id, lost: d0 - d1, mins, route }); // dl falls as a vehicle gets later
    }
    return out;
  }

  evaluate(t) {
    const m = Math.floor(t / MIN), d = new Date(t);
    const local = new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Helsinki' }));
    const hour = local.getHours(), weekend = [0, 6].includes(local.getDay()) ? 1 : 0;
    const hot = [];
    for (const [cell, buckets] of this.cells) {
      for (const k of buckets.keys()) if (k < m - REF_FROM - 5) buckets.delete(k); // prune
      if (!buckets.size) { this.cells.delete(cell); continue; }
      const now = this.window(buckets, m - NOW_WIN + 1, m);
      if (now.veh.size < 3 || now.n < 6) { this.cool(cell); continue; }
      const mainMode = [...now.mode].sort((a, b) => b[1] - a[1])[0][0];
      const hist = this.baseline.get(`${cell}|${hour}|${weekend}|${mainMode}`);
      let ref, refSource;
      if (hist && hist.days >= 3) { ref = { v: hist.v, stoppedShare: hist.stopped }; refSource = 'history'; }
      else {
        const live = this.window(buckets, m - REF_FROM, m - REF_TO);
        if (live.veh.size < 6 || live.moving < 10) { this.cool(cell); continue; }
        ref = live; refSource = 'last 90 min';
      }
      if (!ref.v || ref.v < 10) { this.cool(cell); continue; } // terminals, depots, stop-heavy streets
      const ratio = now.v != null ? now.v / ref.v : 0;
      const losses = this.losses(buckets, m - NOW_WIN + 1, m);
      const losing = losses.filter((x) => x.lost >= 150);
      // Speed is the primary signal; standing still and losing schedule time only count
      // when speed is also clearly down (busy stops make both common on normal days).
      const slow = now.moving >= 8 && ratio < 0.55;
      const slowish = now.moving >= 6 && ratio < 0.8;
      const stuck = slowish && now.stoppedShare > 0.6 && now.stoppedShare - (ref.stoppedShare ?? 0) > 0.35;
      const late = slowish && losing.length >= 4;
      if (!(slow || stuck || late)) { this.cool(cell); continue; }
      const f = this.firing.get(cell) ?? { since: t, streak: 0 };
      f.quiet = 0; f.streak++;
      this.firing.set(cell, f);
      if (f.streak < 3) continue; // must persist 3 consecutive minutes
      hot.push({ cell, since: f.since, now, ref, refSource, ratio, losses, losing, reasons: [slow && 'slow', stuck && 'stuck', late && 'losing time'].filter(Boolean) });
    }
    // keep recently-firing cells for 5 quiet evaluations so incidents don't flicker
    for (const [cell, f] of this.firing) if (!hot.some((h) => h.cell === cell) && f.quiet >= 5) this.firing.delete(cell);
    return hot;
  }
  cool(cell) { const f = this.firing.get(cell); if (f) { f.quiet = (f.quiet ?? 0) + 1; if (f.streak < 3) this.firing.delete(cell); } }
}

/* ---------------- grouping hot cells into incidents ---------------- */
function cluster(hot) {
  const left = new Map(hot.map((h) => [h.cell, h]));
  const groups = [];
  for (const h of hot) {
    if (!left.has(h.cell)) continue;
    const g = [], queue = [h.cell];
    left.delete(h.cell);
    while (queue.length) {
      const c = queue.pop();
      g.push(hot.find((x) => x.cell === c));
      for (const nb of gridDisk(c, 1)) if (left.has(nb)) { left.delete(nb); queue.push(nb); }
    }
    groups.push(g);
  }
  return groups;
}

const toRad = (d) => (d * Math.PI) / 180;
const distM = (a, b) => {
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lon - a.lon) / 2) ** 2;
  return 12742e3 * Math.asin(Math.sqrt(h));
};

/* ---------------- context sources (own polls, so this works without the recorder) ---------------- */
const DT = 'https://tie.digitraffic.fi/api';
const ctx = { traffic: [], roadStations: new Map(), roadData: new Map() };
function geomPoints(g) {
  if (!g) return [];
  if (g.type === 'Point') return [g.coordinates];
  if (g.type === 'LineString' || g.type === 'MultiPoint') return g.coordinates;
  if (g.type === 'MultiLineString' || g.type === 'Polygon') return g.coordinates.flat();
  if (g.type === 'MultiPolygon') return g.coordinates.flat(2);
  if (g.type === 'GeometryCollection') return g.geometries.flatMap(geomPoints);
  return [];
}
async function loadTraffic() {
  const out = [];
  for (const type of ['TRAFFIC_ANNOUNCEMENT', 'ROAD_WORK', 'EXEMPTED_TRANSPORT', 'WEIGHT_RESTRICTION']) {
    const fc = await getJSON(`${DT}/traffic-message/v1/messages?inactiveHours=0&situationType=${type}`);
    for (const f of fc.features ?? []) {
      const pts = geomPoints(f.geometry).map(([lon, lat]) => ({ lat, lon })).filter((p) => inBbox(p.lat, p.lon));
      if (!pts.length) continue;
      const a = f.properties.announcements?.[0] ?? {};
      out.push({ id: f.properties.situationId, type, title: a.title, where: a.location?.description ?? null,
        features: (a.features ?? []).map((x) => x.name).filter(Boolean).slice(0, 3), start: a.timeAndDuration?.startTime ?? null, end: a.timeAndDuration?.endTime ?? null, pts });
    }
  }
  ctx.traffic = out;
  mark('incidentContext', true, out.length);
}
async function loadRoadWeather() {
  if (!ctx.roadStations.size) {
    const st = await getJSON(`${DT}/weather/v1/stations`);
    for (const f of st.features ?? []) {
      const [lon, lat] = f.geometry.coordinates;
      if (inBbox(lat, lon)) ctx.roadStations.set(f.id, { id: f.id, name: f.properties.name, lat, lon });
    }
  }
  const d = await getJSON(`${DT}/weather/v1/stations/data`);
  ctx.roadData.clear();
  for (const s of d.stations ?? []) {
    if (!ctx.roadStations.has(s.id)) continue;
    ctx.roadData.set(s.id, (s.sensorValues ?? []).filter((v) => /^(KITKA3?_LUKU|TIE_1|KELI_1|ILMA|SADE|SADESUMMA|NAKYVYYS_M)$/i.test(v.name))
      .map((v) => ({ name: v.name, value: v.value, unit: v.unit, text: v.sensorValueDescriptionEn ?? null })));
  }
}

// City permits (server/city.js) running today whose polygons come within 600 m of the incident.
// Distance = from the incident centre or any affected cell centre to the nearest polygon edge
// (0 when inside), on a local flat projection; a bounding-box test skips far permits first.
const helsinkiDate = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Helsinki' });
const workBox = new WeakMap(); // work → [minLon, minLat, maxLon, maxLat]
function nearWorks(pts, max = 600) {
  const today = helsinkiDate(), lat0 = pts[0].lat;
  const kx = 111_320 * Math.cos(toRad(lat0)), ky = 110_574;
  const padLat = max / ky, padLon = max / kx;
  const out = [];
  for (const w of city.works?.list ?? []) {
    if ((w.start && w.start > today) || (w.end && w.end < today)) continue; // upcoming or finished
    let b = workBox.get(w);
    if (!b) {
      b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [lo, la] of w.polys.flat(2)) { b[0] = Math.min(b[0], lo); b[1] = Math.min(b[1], la); b[2] = Math.max(b[2], lo); b[3] = Math.max(b[3], la); }
      workBox.set(w, b);
    }
    const cand = pts.filter((p) => p.lon >= b[0] - padLon && p.lon <= b[2] + padLon && p.lat >= b[1] - padLat && p.lat <= b[3] + padLat);
    if (!cand.length) continue;
    let best = Infinity;
    for (const p of cand) {
      for (const poly of w.polys) {
        let inside = false;
        for (const ring of poly) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const ax = (ring[j][0] - p.lon) * kx, ay = (ring[j][1] - p.lat) * ky, bx = (ring[i][0] - p.lon) * kx, by = (ring[i][1] - p.lat) * ky;
            if ((ay > 0) !== (by > 0) && ax + ((0 - ay) * (bx - ax)) / (by - ay) > 0) inside = !inside; // even-odd, holes included
            const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
            const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
            best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
          }
        }
        if (inside) best = 0;
      }
    }
    if (best <= max) out.push({ w, d: best });
  }
  return out.sort((a, b) => a.d - b.d).slice(0, 8).map(({ w, d }) => ({ kind: w.kind, cat: w.cat, title: w.title, address: w.address, start: w.start, end: w.end, dist: Math.round(d) }));
}

const SENSOR_LABEL = { KITKA3_LUKU: 'Road friction', KITKA_LUKU: 'Road friction', TIE_1: 'Road surface temp', KELI_1: 'Road condition', ILMA: 'Air temp', SADE: 'Precipitation', SADESUMMA: 'Precipitation sum', NAKYVYYS_M: 'Visibility' };
function evidence(c, since, cells = []) {
  const near = (list, max, pos = (x) => x) => list.map((x) => ({ x, d: distM(c, pos(x)) })).filter((o) => o.d <= max).sort((a, b) => a.d - b.d);
  const traffic = ctx.traffic.map((m) => ({ m, d: Math.min(...m.pts.map((p) => distM(c, p))) })).filter((o) => o.d <= 600).sort((a, b) => a.d - b.d)
    .slice(0, 4).map(({ m, d }) => ({ type: m.type, title: m.title, where: m.where, features: m.features, start: m.start, end: m.end, dist: Math.round(d) }));
  const nws = near(news.items.filter((n) => n.precision !== 'city' && Date.now() - Date.parse(n.t) < 12 * 3600e3), 1500)
    .slice(0, 3).map(({ x, d }) => ({ title: x.title, link: x.link, t: x.t, place: x.place, dist: Math.round(d) }));
  const evs = near((events.list ?? []).filter((e) => {
    const s = Date.parse(e.start), en = e.end ? Date.parse(e.end) : s + 3 * 3600e3;
    return Date.now() > s - 90 * MIN && Date.now() < en + 60 * MIN;
  }), 900).slice(0, 3).map(({ x, d }) => ({ name: x.name, place: x.place, start: x.start, end: x.end, dist: Math.round(d) }));
  const bolts = (intel.lightning ?? []).filter((s) => Date.now() - Date.parse(s.t) < 30 * MIN && distM(c, s) < 10_000).length;
  const rw = near([...ctx.roadStations.values()], 4000)[0];
  const road = rw ? { station: rw.x.name, dist: Math.round(rw.d), sensors: (ctx.roadData.get(rw.x.id) ?? []).map((v) => ({ ...v, label: SENSOR_LABEL[v.name] ?? v.name })) } : null;
  const cams = near(cameras.stations ?? [], 2500).slice(0, 3).map(({ x, d }) => ({ id: x.id, name: x.name, dist: Math.round(d), preset: x.presets[0] && { id: x.presets[0].id, url: x.presets[0].url, t: x.presets[0].t } }));
  const video = near(liveCams.list ?? [], 2500).slice(0, 2).map(({ x, d }) => ({ id: x.id, name: x.name, dist: Math.round(d) }));
  const works = nearWorks([c, ...cells.map((x) => { const [lat, lon] = cellToLatLng(x); return { lat, lon }; })]);
  const w = state.weather;
  return { traffic, works, news: nws, events: evs, lightning: bolts, road, cameras: cams, video,
    weather: w ? { temp: w.temperature_2m, precip: w.precipitation, code: w.weather_code, wind: w.wind_speed_10m } : null };
}

// Best guess at the cause, from the evidence. Always phrased as a guess.
function guessCause(inc, ev) {
  const friction = ev.road?.sensors.find((s) => /KITKA/.test(s.name))?.value;
  if (ev.traffic.some((t) => t.type === 'TRAFFIC_ANNOUNCEMENT' && t.dist < 400)) return 'Traffic incident reported nearby';
  // City permits: a dig or traffic arrangement on / right next to the affected cells. One that started in the
  // last 14 days is not in the baseline yet, so it ranks high; older ones only explain what nothing else does
  // (permits running for over a year, e.g. standing signage, are never named).
  const ago = (x) => (x.start ? (Date.now() - Date.parse(x.start)) / 86400e3 : Infinity);
  const street = (ev.works ?? []).filter((x) => (x.kind === 'dig' || x.kind === 'traffic') && x.dist <= 150);
  const at = (x) => (x.address ? ` (${x.address.split(',')[0]})` : '');
  const what = (x) => (x.kind === 'dig' ? 'street dig' : 'temporary traffic arrangement');
  const fresh = street.find((x) => ago(x) <= 14);
  if (fresh) return `New ${what(fresh)} on the route${at(fresh)}`;
  if (ev.traffic.some((t) => t.type === 'ROAD_WORK' && t.dist < 300)) return 'Roadworks on the route';
  if (ev.events.length) return `Event nearby (${ev.events[0].place ?? ev.events[0].name})`;
  if (ev.lightning > 0) return 'Thunderstorm in the area';
  if (friction != null && friction < 0.4) return 'Slippery road surface';
  if ((ev.weather?.precip ?? 0) >= 1 || [71, 73, 75, 85, 86].includes(ev.weather?.code)) return 'Heavy rain or snow';
  const older = street.find((x) => ago(x) <= 365);
  if (older) return `${what(older).replace(/^./, (c) => c.toUpperCase())} on the route${at(older)}`;
  const site = (ev.works ?? []).find((x) => x.kind === 'site' && x.dist <= 50 && ago(x) <= 365);
  if (site) return `Building site on the street${at(site)}`;
  if (ev.news.length) return 'Possibly related to a news story nearby';
  if (inc.modes.length === 1 && inc.modes[0] === 'tram') return 'Tram line obstruction (no other evidence)';
  return 'Unexplained slowdown';
}

// "near Hakaniemi": the closest stop name, preferring metro / train / tram stations
function nearestPlace(c) {
  let best = null;
  for (const s of tt.stops?.values() ?? []) {
    const d = distM(c, s) * (s.mode === 'metro' || s.mode === 'train' ? 0.5 : s.mode === 'tram' ? 0.8 : 1);
    if (!best || d < best.d) best = { d, name: s.name };
  }
  return best && best.d < 1200 ? best.name : null;
}

/* ---------------- live wiring ---------------- */
export const incidents = { list: [], baselineAt: null, baselineCells: 0 };
const detector = new Detector();
let seq = 0;
const open = new Map(); // incident id → incident

async function loadBaseline() {
  try { await computeBaseline(); } catch (e) {
    setTimeout(() => loadBaseline().catch(() => {}), 10 * 60_000); // e.g. a file replaced mid-read: retry soon
    throw e;
  }
}
async function computeBaseline() {
  const root = join(LAKE, 'hfp_vp');
  if (!existsSync(root)) return;
  const dates = readdirSync(root).filter((d) => d.startsWith('date=')).map((d) => d.slice(5)).sort().slice(-15);
  if (!dates.length) return;
  const glob = dates.map((d) => `'${join(root, `date=${d}`, '**', '*.parquet').replaceAll("'", "''")}'`).join(', ');
  const r = await rows(`
    SELECT h3, mode,
      hour(timezone('Europe/Helsinki', ts)) AS hr,
      CAST(isodow(timezone('Europe/Helsinki', ts)) >= 6 AS INTEGER) AS weekend,
      sum(spd * 3.6) FILTER (WHERE spd > 0.5) AS vsum, count(*) FILTER (WHERE spd > 0.5) AS moving,
      count(*) FILTER (WHERE spd <= 0.5) AS stopped, count(*) AS n,
      count(DISTINCT CAST(timezone('Europe/Helsinki', ts) AS DATE)) AS days
    FROM read_parquet([${glob}], hive_partitioning = false, union_by_name = true)
    WHERE mode IN ('bus', 'tram') AND shape_id IS NOT NULL AND spd IS NOT NULL
    GROUP BY ALL`);
  // roll resolution-9 rows up to resolution 8
  const agg = new Map();
  for (const x of r) {
    if (!x.h3) continue;
    const k = `${cellToParent(x.h3, RES)}|${x.hr}|${x.weekend}|${x.mode}`;
    const a = agg.get(k) ?? { vsum: 0, moving: 0, stopped: 0, n: 0, days: 0 };
    a.vsum += Number(x.vsum ?? 0); a.moving += Number(x.moving); a.stopped += Number(x.stopped); a.n += Number(x.n); a.days = Math.max(a.days, Number(x.days));
    agg.set(k, a);
  }
  const base = new Map();
  for (const [k, a] of agg) if (a.moving >= 30) base.set(k, { v: a.vsum / a.moving, stopped: a.stopped / a.n, days: a.days });
  detector.baseline = base;
  incidents.baselineAt = new Date().toISOString();
  incidents.baselineCells = base.size;
  mark('incidentBaseline', true, base.size);
}

function tick() {
  const t = Date.now();
  const hot = detector.evaluate(t);
  const groups = cluster(hot);
  const seen = new Set();
  for (const g of groups) {
    // centroid weighted by vehicles in the window
    let w = 0, lat = 0, lon = 0;
    for (const h of g) { const [la, lo] = cellToLatLng(h.cell); const k = h.now.veh.size; lat += la * k; lon += lo * k; w += k; }
    const c = { lat: lat / w, lon: lon / w };
    // continue an open incident that shares a cell, else open a new one
    let inc = [...open.values()].find((i) => i.cells.some((x) => g.some((h) => h.cell === x)));
    if (!inc) { inc = { id: `inc-${Date.now().toString(36)}-${++seq}`, startedAt: new Date(Math.min(...g.map((h) => h.since))).toISOString(), status: 'active' }; open.set(inc.id, inc); }
    const routes = new Map(), modes = new Set();
    let nowV = 0, nowN = 0, refV = 0, refN = 0, stopped = 0, stoppedRef = 0, losing = [];
    for (const h of g) {
      for (const [r, n] of h.now.routes) routes.set(r, (routes.get(r) ?? 0) + n);
      for (const [mo] of h.now.mode) modes.add(mo);
      if (h.now.v != null) { nowV += h.now.v * h.now.moving; nowN += h.now.moving; }
      refV += h.ref.v * Math.max(1, h.now.moving); refN += Math.max(1, h.now.moving);
      stopped += h.now.stoppedShare; stoppedRef += h.ref.stoppedShare ?? 0;
      losing = losing.concat(h.losing);
    }
    const vNow = nowN ? nowV / nowN : 0, vRef = refV / refN, ratio = vRef ? vNow / vRef : 0;
    const avgLoss = losing.length ? losing.reduce((s, x) => s + x.lost, 0) / losing.length : 0;
    const vehicles = new Set(g.flatMap((h) => [...h.now.veh])).size;
    const severity = ratio < 0.3 || losing.length >= 6 || vehicles >= 12 ? 3 : ratio < 0.45 || losing.length >= 4 ? 2 : 1;
    Object.assign(inc, {
      updatedAt: new Date(t).toISOString(), lat: c.lat, lon: c.lon, cells: g.map((h) => h.cell),
      modes: [...modes], routes: [...routes].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([r]) => r),
      vNow: Math.round(vNow * 10) / 10, vRef: Math.round(vRef * 10) / 10, ratio: Math.round(ratio * 100) / 100,
      stoppedShare: Math.round((stopped / g.length) * 100) / 100, stoppedRef: Math.round((stoppedRef / g.length) * 100) / 100,
      losing: losing.length, avgLossS: Math.round(avgLoss), vehicles, severity,
      reasons: [...new Set(g.flatMap((h) => h.reasons))], refSource: g.some((h) => h.refSource === 'history') ? 'history' : 'last 90 min',
    });
    inc.near = nearestPlace(c);
    inc.hex = inc.cells.map((x) => cellToBoundary(x).map(([la, lo]) => [Math.round(lo * 1e5) / 1e5, Math.round(la * 1e5) / 1e5]));
    inc.evidence = evidence(c, inc.startedAt, inc.cells);
    inc.cause = guessCause(inc, inc.evidence);
    seen.add(inc.id);
    hooks.incident?.(inc);
  }
  for (const [id, inc] of open) {
    if (seen.has(id)) continue;
    inc.status = 'cleared'; inc.endedAt = new Date(t).toISOString();
    open.delete(id);
    hooks.incident?.(inc);
    incidents.cleared = [inc, ...(incidents.cleared ?? [])].filter((x) => t - Date.parse(x.endedAt) < 6 * 3600e3).slice(0, 50);
  }
  incidents.list = [...open.values()].sort((a, b) => b.severity - a.severity || a.startedAt.localeCompare(b.startedAt));
  mark('incidents', true, incidents.list.length);
}

// Development aid (disabled when NODE_ENV=production): a sample incident at a point,
// with real live evidence, to check the interface without waiting for a real one.
export function demoIncident(lat, lon) {
  const c = { lat, lon }, cell = latLngToCell(lat, lon, RES);
  const inc = { id: 'demo', status: 'active', startedAt: new Date(Date.now() - 7 * MIN).toISOString(), updatedAt: new Date().toISOString(),
    lat, lon, cells: [cell], modes: ['bus', 'tram'], routes: ['6', '7', '55', '71'], vNow: 6.2, vRef: 17.8, ratio: 0.35,
    stoppedShare: 0.71, stoppedRef: 0.3, losing: 5, avgLossS: 210, vehicles: 9, severity: 2, reasons: ['slow', 'losing time'], refSource: 'last 90 min' };
  inc.near = nearestPlace(c);
  inc.hex = [cellToBoundary(cell).map(([la, lo]) => [lo, la])];
  inc.evidence = evidence(c, inc.startedAt, inc.cells);
  inc.cause = guessCause(inc, inc.evidence);
  return inc;
}

export function startIncidents() {
  const prev = hooks.hfp; // chain after the recorder
  hooks.hfp = (event, mode, id, m, sn) => {
    prev?.(event, mode, id, m, sn);
    if (event !== 'vp' || !sn) return; // only vehicles matched to their route (skips depots / dead runs)
    detector.feed({ t: Date.parse(m.tst), id, mode, lat: m.lat, lon: m.long, spd: m.spd, dl: m.dl, route: m.desi });
  };
  poll('incidentContext', 5 * 60_000, loadTraffic);
  poll('roadWeatherNow', 10 * 60_000, loadRoadWeather);
  poll('incidentBaseline', 6 * 3600e3, loadBaseline);
  setInterval(tick, MIN);
}
