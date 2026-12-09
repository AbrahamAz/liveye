// Stops + today's timetable from HSL static GTFS, for:
//   - the stops/stations map layer
//   - "click a vehicle → its whole trip with stops and times"
//   - "click a stop → next departures (with live delay when the vehicle is on the road)"
//
// stop_times.txt is ~1.1 GB, so it is streamed once per operating day and only
// the rows of trips running yesterday (after-midnight runs) or today are kept.
import { gtfs, readCsv, ensureZip } from './gtfs.js';
import { state } from './sources.js';

const TZ = 'Europe/Helsinki';
const ymd = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(t); // YYYY-MM-DD
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
// GTFS times are measured from "noon minus 12 h" of the service day (handles DST days correctly).
function serviceDayZero(d) {
  const noonUtc = Date.parse(`${d}T12:00:00Z`);
  const off = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' })
    .formatToParts(noonUtc).find((p) => p.type === 'timeZoneName').value; // "GMT+2"
  const h = Number(/GMT([+-]\d+)/.exec(off)?.[1] ?? 0);
  return noonUtc - h * 3600e3 - 12 * 3600e3;
}
const secs = (hms) => { const [h, m, s] = hms.split(':'); return h * 3600 + m * 60 + (+s || 0); };

// HSL route_type → mode used on the map
const MODE = { 0: 'tram', 1: 'metro', 109: 'train', 4: 'ferry', 3: 'bus', 700: 'bus', 701: 'bus', 702: 'bus', 704: 'bus', 715: 'bus', 900: 'tram' };
const STOP_MODE = { 0: 'tram', 1: 'metro', 109: 'train', 4: 'ferry', 3: 'bus' };

export const tt = {
  ready: false, building: false, day: null, error: null,
  stops: new Map(), // stop_id → { id, code, name, lat, lon, mode, parent, platform }
  routes: new Map(), // route_id → { short, long, mode }
  trips: new Map(), // trip_id → { route, dir, headsign, shape, day, t0, stops: Int32Array idx, times: Int32Array s, dist: Float32Array m }
  byKey: new Map(), // `${route}|${dir}|${HH:MM}|${day}` → trip_id
  stopIds: [], // index → stop_id (trips store indices)
  deps: new Map(), // stop_id → [[epochMs, trip_id], …] sorted
};

async function build() {
  if (tt.building) return;
  tt.building = true;
  const t0 = Date.now();
  try {
    await ensureZip();
    const today = ymd(Date.now()), days = [addDays(today, -1), today];
    const stops = new Map(), stopIdx = new Map(), stopIds = [];
    await readCsv('stops.txt', (f, i) => {
      const id = f[i.stop_id];
      const lat = +f[i.stop_lat], lon = +f[i.stop_lon];
      if (!Number.isFinite(lat)) return;
      stopIdx.set(id, stopIds.length); stopIds.push(id);
      stops.set(id, {
        id, code: f[i.stop_code]?.trim() || null, name: f[i.stop_name], lat, lon,
        mode: STOP_MODE[f[i.vehicle_type]?.trim()] ?? 'bus',
        station: f[i.location_type] === '1', parent: f[i.parent_station]?.trim() || null,
        platform: f[i.platform_code]?.trim() || null,
      });
    });
    const routes = new Map();
    await readCsv('routes.txt', (f, i) => routes.set(f[i.route_id], {
      short: f[i.route_short_name], long: f[i.route_long_name], mode: MODE[f[i.route_type]] ?? 'bus',
    }));
    // services active on each day
    const dow = (d) => ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date(`${d}T12:00:00Z`).getUTCDay()];
    const compact = (d) => d.replaceAll('-', '');
    const active = new Map(days.map((d) => [d, new Set()]));
    await readCsv('calendar.txt', (f, i) => {
      for (const d of days) {
        const c = compact(d);
        if (f[i[dow(d)]] === '1' && f[i.start_date] <= c && c <= f[i.end_date]) active.get(d).add(f[i.service_id]);
      }
    });
    await readCsv('calendar_dates.txt', (f, i) => {
      for (const d of days) if (f[i.date] === compact(d)) {
        if (f[i.exception_type] === '1') active.get(d).add(f[i.service_id]); else active.get(d).delete(f[i.service_id]);
      }
    });
    // trips running on those days (a trip id belongs to one service, so at most one of the two days)
    const trips = new Map();
    await readCsv('trips.txt', (f, i) => {
      const svc = f[i.service_id];
      const day = days.find((d) => active.get(d).has(svc));
      if (!day) return;
      trips.set(f[i.trip_id], {
        route: f[i.route_id], dir: Number(f[i.direction_id]), headsign: f[i.trip_headsign],
        shape: gtfs.shapeIndex.get(f[i.shape_id]) ?? null, day, rows: [],
      });
    });
    // stop_times: only rows for kept trips (cheap prefix check before splitting the line)
    let kept = 0, seen = 0;
    await readCsv('stop_times.txt', (f, i) => {
      const t = trips.get(f[i.trip_id]);
      if (!t) return;
      const si = stopIdx.get(f[i.stop_id]);
      if (si == null) return;
      t.rows.push(+f[i.stop_sequence], si, secs(f[i.departure_time] || f[i.arrival_time]), +f[i.shape_dist_traveled] * 1000 || 0);
      kept++;
    }, (line) => { seen++; const c = line.indexOf(','); return trips.has(line.slice(line.charCodeAt(0) === 0xfeff ? 1 : 0, c)); });
    const byKey = new Map(), deps = new Map();
    for (const [id, t] of trips) {
      const n = t.rows.length / 4;
      if (!n) { trips.delete(id); continue; }
      const order = [...Array(n).keys()].sort((a, b) => t.rows[a * 4] - t.rows[b * 4]);
      t.stops = Int32Array.from(order, (k) => t.rows[k * 4 + 1]);
      t.times = Int32Array.from(order, (k) => t.rows[k * 4 + 2]);
      t.dist = Float32Array.from(order, (k) => t.rows[k * 4 + 3]);
      delete t.rows;
      t.zero = serviceDayZero(t.day);
      const start = t.times[0];
      const hhmm = `${String(Math.floor(start / 3600) % 24).padStart(2, '0')}:${String(Math.floor(start / 60) % 60).padStart(2, '0')}`;
      byKey.set(`${t.route}|${t.dir}|${hhmm}|${t.day}`, id);
      for (let k = 0; k < n - 1; k++) { // the last stop has arrivals only
        const sid = stopIds[t.stops[k]];
        let a = deps.get(sid);
        if (!a) deps.set(sid, (a = []));
        a.push([t.zero + t.times[k] * 1000, id]);
      }
    }
    for (const a of deps.values()) a.sort((x, y) => x[0] - y[0]);
    Object.assign(tt, { stops, routes, trips, byKey, deps, stopIds, day: today, ready: true, error: null });
    console.log(`[timetable] ${today}: ${trips.size} trips, ${kept.toLocaleString()} of ${seen.toLocaleString()} stop times, ${stops.size} stops in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  } catch (e) {
    tt.error = e.message;
    console.error('[timetable] failed:', e.message);
  } finally { tt.building = false; }
}

export function startTimetable() {
  const tick = () => { if (gtfs.ready && !tt.building && tt.day !== ymd(Date.now())) build(); };
  setInterval(tick, 60_000);
  const wait = setInterval(() => { if (gtfs.ready) { clearInterval(wait); tick(); } }, 2000);
}

/* ---------- queries ---------- */
// Compact stop list for the map: [id, code, name, lat, lon, mode, station(0/1)]
let stopsCache = null, stopsCacheDay = null;
export function stopsForClient() {
  if (!tt.ready) return null;
  if (stopsCacheDay !== tt.day) {
    stopsCache = [...tt.stops.values()]
      .filter((s) => !s.station) // platforms carry the departures; stations only group them
      .map((s) => [s.id, s.code, s.name, Math.round(s.lat * 1e6) / 1e6, Math.round(s.lon * 1e6) / 1e6, s.mode, s.platform]);
    stopsCacheDay = tt.day;
  }
  return stopsCache;
}

const liveByTrip = () => { // trip_id → live vehicle (for delays on departure boards)
  const m = new Map();
  for (const [vid, k] of state.hslTrip) {
    const id = tt.byKey.get(`${k.rid}|${k.dir - 1}|${k.start}|${k.oday}`);
    const v = state.hsl.get(vid);
    if (id && v) m.set(id, v);
  }
  return m;
};

function tripJson(id, t) {
  const r = tt.routes.get(t.route) ?? {};
  return {
    trip: id, route: r.short ?? t.route, long: r.long, mode: r.mode, headsign: t.headsign, shape: t.shape,
    stops: [...t.stops].map((si, k) => {
      const s = tt.stops.get(tt.stopIds[si]);
      return { id: s.id, code: s.code, name: s.name, lat: s.lat, lon: s.lon, t: t.zero + t.times[k] * 1000, d: Math.round(t.dist[k]) };
    }),
  };
}

/** Trip of a live vehicle (HFP route/dir/start/oday → GTFS trip). */
export function tripForVehicle(vid) {
  if (!tt.ready) return { error: 'timetable loading' };
  const k = state.hslTrip.get(vid);
  if (!k) return { error: 'vehicle not on a journey' };
  const id = tt.byKey.get(`${k.rid}|${k.dir - 1}|${k.start}|${k.oday}`);
  if (!id) return { error: 'trip not in today\'s timetable' };
  return tripJson(id, tt.trips.get(id));
}

/** Next departures from a stop (scheduled, plus live delay when the vehicle is reporting). */
export function departures(stopId, n = 12) {
  if (!tt.ready) return { error: 'timetable loading' };
  const s = tt.stops.get(stopId);
  if (!s) return { error: 'unknown stop' };
  const all = tt.deps.get(stopId) ?? [];
  const now = Date.now(), live = liveByTrip();
  let lo = 0, hi = all.length; // first departure ≥ now − 2 min
  while (lo < hi) { const m = (lo + hi) >> 1; if (all[m][0] < now - 120_000) lo = m + 1; else hi = m; }
  const out = [];
  for (let k = lo; k < all.length && out.length < n; k++) {
    const [t, id] = all[k], trip = tt.trips.get(id), r = tt.routes.get(trip.route) ?? {};
    const v = live.get(id);
    const delayS = v?.delay != null ? -v.delay : null; // HFP dl: + ahead, − late → seconds late
    if (t + (delayS ?? 0) * 1000 < now - 60_000) continue; // already gone
    out.push({ t, route: r.short ?? trip.route, mode: r.mode, headsign: trip.headsign, live: !!v, late: delayS, vehicle: v?.id ?? null });
  }
  const routes = [...new Set(all.map(([, id]) => tt.routes.get(tt.trips.get(id).route)?.short).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'fi', { numeric: true }));
  return { stop: { id: s.id, code: s.code, name: s.name, mode: s.mode, platform: s.platform }, routes, departures: out };
}
