// Ghost-trip detector: scheduled departures that are not running.
//
// Every minute, every trip that (by today's GTFS timetable) started ≥ 15 min ago and has not
// yet ended is checked against the live HSL vehicles. A trip no vehicle has served at any
// point today is "missing". HSL's own GTFS-Realtime feeds tell announced cancellations
// (trip updates with CANCELED) and disruption notices (service alerts) apart from
// unannounced ones. Lines with no live vehicle at all today are skipped: their operator
// probably doesn't publish real-time positions, which is a data gap, not a cancellation.
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { hooks, mark, poll, state } from './sources.js';
import { tt } from './timetable.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LAKE, rows } from './analysis.js';

const { transit_realtime: rt } = GtfsRealtimeBindings;
const MIN = 60_000, GRACE = 15 * MIN;
const RT = 'https://realtime.hsl.fi/realtime';

export const ghosts = { at: null, summary: null, byRoute: [], list: [], alerts: [] };
const seenTrips = new Set(); // trip ids served by a live vehicle today
const seenRoutes = new Set(); // GTFS route ids with any live vehicle today
const canceled = new Map(); // trip key → true (from trip updates)
let day = null;
const recorded = new Set();
const unmatched = new Map(); // "route|dir" → [{ min: start minute of day, used }]
// A live vehicle on the same line and direction whose start is within ±3 min (and not already
// used for another trip) counts as serving this trip: HFP start times are sometimes a minute off.
function fuzzyServed(trip, start) {
  const list = unmatched.get(`${trip.route}|${trip.dir}`);
  if (!list) return false;
  const d = new Date(start), hm = Number(d.toLocaleString('en-GB', { timeZone: 'Europe/Helsinki', hour: '2-digit', hourCycle: 'h23' })) * 60
    + Number(d.toLocaleString('en-GB', { timeZone: 'Europe/Helsinki', minute: '2-digit' }));
  const hit = list.find((x) => !x.used && Math.min(Math.abs(x.min - hm), 1440 - Math.abs(x.min - hm)) <= 3);
  if (hit) hit.used = true;
  return !!hit;
}

// After a restart, rebuild "served today" from the lake so earlier service isn't forgotten.
async function seedFromLake() {
  const dir = join(LAKE, 'hfp_vp', `date=${new Date().toISOString().slice(0, 10)}`);
  if (!existsSync(dir) || !tt.ready) return;
  const r = await rows(`SELECT DISTINCT route_id, dir, start, CAST(oday AS VARCHAR) AS oday
    FROM read_parquet('${join(dir, '**', '*.parquet').replaceAll("'", "''")}', hive_partitioning = false) WHERE route_id IS NOT NULL`);
  for (const x of r) {
    seenRoutes.add(x.route_id);
    const id = tt.byKey.get(`${x.route_id}|${Number(x.dir) - 1}|${x.start}|${x.oday}`);
    if (id) seenTrips.add(id);
  }
  day = tt.day;
  mark('ghostSeed', true, seenTrips.size);
}

const text = (ts) => ts?.translation?.find((t) => t.language === 'en')?.text ?? ts?.translation?.find((t) => t.language === 'fi')?.text ?? ts?.translation?.[0]?.text ?? null;
const EFFECT = { 1: 'No service', 2: 'Reduced service', 3: 'Significant delays', 4: 'Detour', 5: 'Additional service', 6: 'Modified service', 7: 'Other effect', 8: 'Unknown effect', 9: 'Stop moved' };

async function decode(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return rt.FeedMessage.decode(new Uint8Array(await r.arrayBuffer()));
}
async function loadTripUpdates() {
  const f = await decode(`${RT}/trip-updates/v2/hsl`);
  canceled.clear();
  for (const e of f.entity) {
    const t = e.tripUpdate?.trip;
    if (!t || t.scheduleRelationship !== rt.TripDescriptor.ScheduleRelationship.CANCELED) continue;
    const d = String(t.startDate);
    canceled.set(`${t.routeId}|${t.directionId}|${String(t.startTime).slice(0, 5)}|${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, true);
  }
  mark('hslTripUpdates', true, canceled.size);
}
async function loadAlerts() {
  const f = await decode(`${RT}/service-alerts/v2/hsl`);
  const nowS = Date.now() / 1000;
  ghosts.alerts = f.entity.filter((e) => e.alert).map((e) => ({
    id: e.id, effect: EFFECT[e.alert.effect] ?? null,
    active: !(e.alert.activePeriod ?? []).length || e.alert.activePeriod.some((p) => (!Number(p.start) || Number(p.start) <= nowS) && (!Number(p.end) || Number(p.end) >= nowS)), header: text(e.alert.headerText), description: text(e.alert.descriptionText),
    routes: [...new Set((e.alert.informedEntity ?? []).map((x) => x.routeId).filter(Boolean))],
    stops: [...new Set((e.alert.informedEntity ?? []).map((x) => x.stopId).filter(Boolean))],
    trips: (e.alert.informedEntity ?? []).map((x) => x.trip).filter(Boolean).map((t) => `${t.routeId}|${t.directionId}|${String(t.startTime ?? '').slice(0, 5)}`),
  }));
  mark('hslAlerts', true, ghosts.alerts.length);
}

// expected position from the schedule: between the two stops around now
function expectedAt(trip, t) {
  const n = trip.times.length;
  for (let k = 0; k < n - 1; k++) {
    const a = trip.zero + trip.times[k] * 1000, b = trip.zero + trip.times[k + 1] * 1000;
    if (t >= a && t <= b) {
      const s0 = tt.stops.get(tt.stopIds[trip.stops[k]]), s1 = tt.stops.get(tt.stopIds[trip.stops[k + 1]]);
      const f = b > a ? (t - a) / (b - a) : 0;
      return { lat: s0.lat + (s1.lat - s0.lat) * f, lon: s0.lon + (s1.lon - s0.lon) * f, next: s1.name };
    }
  }
  const last = tt.stops.get(tt.stopIds[trip.stops[n - 1]]);
  return { lat: last.lat, lon: last.lon, next: last.name };
}

function tick() {
  if (!tt.ready) return;
  const now = Date.now();
  if (day !== tt.day) { day = tt.day; seenTrips.clear(); seenRoutes.clear(); recorded.clear(); }
  // what is live right now; vehicles whose start time matches no trip exactly are kept for a fuzzy match
  unmatched.clear();
  for (const k of state.hslTrip.values()) {
    const id = tt.byKey.get(`${k.rid}|${k.dir - 1}|${k.start}|${k.oday}`);
    if (id) seenTrips.add(id);
    else if (k.start) {
      const [h, m] = k.start.split(':').map(Number);
      const list = unmatched.get(`${k.rid}|${k.dir - 1}`) ?? [];
      list.push({ min: h * 60 + m, used: false });
      unmatched.set(`${k.rid}|${k.dir - 1}`, list);
    }
    if (k.rid) seenRoutes.add(k.rid);
  }
  const list = [], perRoute = new Map();
  let scheduledNow = 0, running = 0;
  for (const [id, trip] of tt.trips) {
    const start = trip.zero + trip.times[0] * 1000, end = trip.zero + trip.times.at(-1) * 1000;
    if (start > now - GRACE || end < now + MIN) continue; // not (yet) due, or about to finish
    if (!seenRoutes.has(trip.route)) continue; // no real-time data for this line today
    const r = tt.routes.get(trip.route) ?? {};
    scheduledNow++;
    const pr = perRoute.get(trip.route) ?? { route: r.short ?? trip.route, mode: r.mode, scheduled: 0, missing: 0, announced: 0 };
    pr.scheduled++;
    perRoute.set(trip.route, pr);
    if (seenTrips.has(id)) { running++; continue; }
    const startHm = new Date(start).toLocaleTimeString('en-GB', { timeZone: 'Europe/Helsinki', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const key = `${trip.route}|${trip.dir}|${startHm}|${trip.day}`;
    const isCanceled = canceled.has(key);
    // only notices in force now that take departures away count as "announced" (detours and moved stops don't)
    const alert = ghosts.alerts.find((a) => a.active && /No service|Reduced service/.test(a.effect ?? '')
      && (a.trips.some((x) => key.startsWith(x)) || a.routes.includes(trip.route)));
    const announced = isCanceled || !!alert;
    pr.missing++;
    if (announced) pr.announced++;
    const pos = expectedAt(trip, now);
    const g = { trip: id, route: r.short ?? trip.route, mode: r.mode, headsign: trip.headsign, start: new Date(start).toISOString(), end: new Date(end).toISOString(),
      lat: pos.lat, lon: pos.lon, next: pos.next, announced, reason: isCanceled ? 'Cancelled by HSL' : alert ? `HSL notice: ${alert.header ?? alert.effect}` : 'No vehicle seen on this trip and no notice from HSL: cancelled, or over 15 min late' };
    if (fuzzyServed(trip, start)) { running++; pr.missing--; if (announced) pr.announced--; seenTrips.add(id); continue; }
    list.push(g);
    // past its scheduled midpoint without ever appearing: count it as a missed departure (once)
    if (!recorded.has(id) && now > (start + end) / 2) { recorded.add(id); hooks.ghost?.({ ...g, dir: trip.dir, gtfsRoute: trip.route }); }
  }
  ghosts.at = new Date(now).toISOString();
  ghosts.summary = { scheduledNow, running, missing: list.length, unannounced: list.filter((g) => !g.announced).length,
    linesSeenToday: seenRoutes.size };
  ghosts.byRoute = [...perRoute.values()].filter((r) => r.missing).sort((a, b) => b.missing - a.missing);
  ghosts.list = list.sort((a, b) => a.announced - b.announced || a.start.localeCompare(b.start));
  mark('ghosts', true, list.length);
}

export function startGhosts() {
  poll('hslTripUpdates', MIN, loadTripUpdates);
  poll('hslAlerts', 2 * MIN, loadAlerts);
  const wait = setInterval(async () => {
    if (!tt.ready) return;
    clearInterval(wait);
    try { await seedFromLake(); } catch (e) { console.warn('[ghosts] seed:', e.message); }
    tick();
    setInterval(tick, MIN);
  }, 5000);
}
