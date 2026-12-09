// Records every live feed into the Parquet lake, keyed by time + H3 cell, so
// patterns can be found later by joining datasets on (h3 cell, time bucket).
//
// Datasets (see README "Recorder" for column meanings):
//   hfp_vp        HSL vehicle positions, ≤1 per vehicle per 5 s, with route snap (Helsinki)
//   vehicle_pos   other cities' transit positions (Tallinn GPS ≤1/5 s; Transitous-predicted ≤1/15 s)
//   hfp_event     HSL stop / door / traffic-light-priority events (all of them)
//   train_pos     Digitraffic train GPS (Helsinki region)
//   ship_pos      AIS positions within 25 km (new fixes only)
//   aircraft_pos  ADS-B positions within 60 nm of EFHK
//   weather       Open-Meteo current conditions (city centre)
//   tms           Digitraffic road traffic counters: 5-min counts + speeds
//   road_weather  Digitraffic road weather stations: air/road temp, friction…
//   traffic_msg   Digitraffic traffic announcements + roadworks (each version once)
//   air_quality   FMI urban air quality, hourly PM2.5/PM10/NO2/O3
//   port_call     Port of Helsinki calls (ETA/ATA/ETD/ATD per berth)
//   city_event    City of Helsinki LinkedEvents: today's timed events (each version once)
//   missing_trip  Scheduled trips no live vehicle served by their midpoint (announced by HSL or not)
//   incident      Live incident detector: opened / every 5 min while active / cleared, with its evidence
//   news          Yle local news items with their map placement (each story once)
//   lightning     FMI lightning strikes in southern Finland + Gulf of Finland (each strike once)
//   flight_hel    Finavia HEL arrivals/departures: schedule, estimates, actuals, gate, status (each change once)
//   city_work     City of Helsinki permits (digs, sites, traffic arrangements): one snapshot row per permit per day
import { latLngToCell } from 'h3-js';
import { LAKE_DIR, LAKE_FLUSH_MS, VP_SAMPLE_MS } from '../config.js';
import { city } from '../city.js';
import { gtfs } from '../gtfs.js';
import { getJSON, hooks, inBbox, mark, poll } from '../sources.js';
import { CITY, IS_HELSINKI } from '../cities.js';
import { Lake } from './lake.js';

const H3_RES = 9; // ≈ 0.1 km² hexagons; coarser levels via h3_cell_to_parent
const h3 = (lat, lon) => (lat == null || lon == null ? null : latLngToCell(lat, lon, H3_RES));
const iso = (t) => (t == null ? null : new Date(t).toISOString());
const num = (v) => (v == null || v === '' || Number.isNaN(+v) ? null : +v);

// Seen-keys with expiry, for feeds that return overlapping snapshots.
class Seen {
  constructor(ttlMs) { this.ttl = ttlMs; this.m = new Map(); }
  first(key) {
    if (this.m.has(key)) return false;
    this.m.set(key, Date.now());
    if (this.m.size % 5000 === 0) this.prune();
    return true;
  }
  prune() { const cut = Date.now() - this.ttl; for (const [k, t] of this.m) if (t < cut) this.m.delete(k); }
}

const HFP_COMMON = {
  ts: 'TIMESTAMPTZ', oday: 'DATE', mode: 'VARCHAR', oper: 'INTEGER', veh: 'INTEGER',
  route_id: 'VARCHAR', desi: 'VARCHAR', dir: 'TINYINT', start: 'VARCHAR', jrn: 'INTEGER',
  lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', hdg: 'SMALLINT', spd: 'FLOAT', dl: 'INTEGER',
  drst: 'TINYINT', occu: 'TINYINT', odo: 'DOUBLE', stop: 'VARCHAR', loc: 'VARCHAR',
};

export async function startRecorder() {
  const lake = new Lake(LAKE_DIR);
  await lake.init();

  lake.define('hfp_vp', { ...HFP_COMMON, shape_id: 'VARCHAR', s_m: 'FLOAT' });
  lake.define('hfp_event', {
    ...HFP_COMMON, event: 'VARCHAR', ttarr: 'TIMESTAMPTZ', ttdep: 'TIMESTAMPTZ',
    // traffic light priority (tlr = request, tla = answer)
    sid: 'INTEGER', signal_group_id: 'INTEGER', tlp_request_id: 'INTEGER', tlp_request_type: 'VARCHAR',
    tlp_priority_level: 'VARCHAR', tlp_decision: 'VARCHAR', tlp_att_seq: 'INTEGER',
  });
  lake.define('train_pos', { ts: 'TIMESTAMPTZ', departure_date: 'DATE', train_number: 'INTEGER', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', spd_kmh: 'FLOAT' });
  lake.define('ship_pos', { ts: 'TIMESTAMPTZ', mmsi: 'INTEGER', name: 'VARCHAR', ship_type: 'SMALLINT', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', sog_kn: 'FLOAT', cog: 'FLOAT', hdg: 'FLOAT' });
  lake.define('aircraft_pos', { ts: 'TIMESTAMPTZ', hex: 'VARCHAR', flight: 'VARCHAR', reg: 'VARCHAR', type: 'VARCHAR', category: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', alt_m: 'FLOAT', on_ground: 'BOOLEAN', gs_kn: 'FLOAT', track: 'FLOAT', vrate_fpm: 'FLOAT' });
  // Cities other than Helsinki (no HSL HFP): live transit positions from the city's own feed (server/<city>.js
  // calls hooks.vehicles with its vehicle list). ≤1 row per vehicle per 5 s, only when it reported a new fix.
  lake.define('vehicle_pos', { ts: 'TIMESTAMPTZ', mode: 'VARCHAR', route: 'VARCHAR', veh: 'VARCHAR', dest: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', hdg: 'SMALLINT', spd: 'FLOAT', dl: 'INTEGER' });
  const lastVeh = new Map();
  // positions predicted from timetables (Transitous) carry no extra detail at 5 s: one row per 15 s is enough
  const VEH_SAMPLE_MS = CITY.transit === 'transitous' ? 15_000 : VP_SAMPLE_MS;
  hooks.vehicles = (list) => {
    for (const v of list) {
      if (v.t - (lastVeh.get(v.id) ?? 0) < VEH_SAMPLE_MS) continue;
      lastVeh.set(v.id, v.t);
      lake.push('vehicle_pos', { ts: iso(v.t), mode: v.mode, route: v.route ?? null, veh: v.id, dest: v.dest ?? null, lat: v.lat, lon: v.lon, h3: h3(v.lat, v.lon), hdg: num(v.hdg), spd: num(v.spd), dl: num(v.delay) });
    }
    if (lastVeh.size > 5000) { const cut = Date.now() - 10 * 60_000; for (const [k, t] of lastVeh) if (t < cut) lastVeh.delete(k); }
  };
  // Air quality from a city's own stations (Tallinn: ohuseire.ee), same columns as Helsinki's FMI rows
  const airSeen = new Seen(3 * 24 * 3600e3);
  hooks.air = (rows) => { for (const r of rows) if (airSeen.first(`${r.lat}|${r.lon}|${r.param}|${r.t}`)) lake.push('air_quality', { ts: r.t, param: r.param, value: r.value, lat: r.lat, lon: r.lon, h3: h3(r.lat, r.lon) }); };
  lake.define('weather', { ts: 'TIMESTAMPTZ', obs_local: 'VARCHAR', temp_c: 'FLOAT', feels_c: 'FLOAT', rh: 'FLOAT', precip_mm: 'FLOAT', weather_code: 'SMALLINT', cloud_pct: 'FLOAT', wind_ms: 'FLOAT', wind_dir: 'FLOAT', is_day: 'BOOLEAN' });
  lake.define('tms', { ts: 'TIMESTAMPTZ', window_end: 'TIMESTAMPTZ', station_id: 'INTEGER', station: 'VARCHAR', sensor: 'VARCHAR', value: 'DOUBLE', unit: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR' });
  lake.define('road_weather', { ts: 'TIMESTAMPTZ', station_id: 'INTEGER', station: 'VARCHAR', sensor: 'VARCHAR', value: 'DOUBLE', unit: 'VARCHAR', description: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR' });
  lake.define('traffic_msg', { ts: 'TIMESTAMPTZ', situation_id: 'VARCHAR', version: 'INTEGER', situation_type: 'VARCHAR', announcement_type: 'VARCHAR', title: 'VARCHAR', description: 'VARCHAR', start_time: 'TIMESTAMPTZ', end_time: 'TIMESTAMPTZ', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', geometry: 'VARCHAR' });
  lake.define('air_quality', { ts: 'TIMESTAMPTZ', param: 'VARCHAR', value: 'DOUBLE', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR' });
  lake.define('port_call', { ts: 'TIMESTAMPTZ', port_call_id: 'BIGINT', vessel: 'VARCHAR', mmsi: 'INTEGER', imo: 'INTEGER', vessel_type: 'SMALLINT', prev_port: 'VARCHAR', next_port: 'VARCHAR', port_area: 'VARCHAR', berth: 'VARCHAR', eta: 'TIMESTAMPTZ', ata: 'TIMESTAMPTZ', etd: 'TIMESTAMPTZ', atd: 'TIMESTAMPTZ', passengers: 'INTEGER', crew: 'INTEGER' });

  lake.define('city_event', { ts: 'TIMESTAMPTZ', event_id: 'VARCHAR', name: 'VARCHAR', place: 'VARCHAR', place_id: 'VARCHAR', address: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', start_time: 'TIMESTAMPTZ', end_time: 'TIMESTAMPTZ', status: 'VARCHAR', is_free: 'BOOLEAN', capacity: 'INTEGER', publisher: 'VARCHAR', keywords: 'VARCHAR', url: 'VARCHAR', modified: 'TIMESTAMPTZ' });

  lake.define('flight_hel', { ts: 'TIMESTAMPTZ', dir: 'VARCHAR', flight: 'VARCHAR', callsign: 'VARCHAR', sdate: 'VARCHAR', sched: 'TIMESTAMPTZ', est: 'TIMESTAMPTZ', act: 'TIMESTAMPTZ', block: 'TIMESTAMPTZ', other: 'VARCHAR', other_name: 'VARCHAR', gate: 'VARCHAR', stand: 'VARCHAR', belt: 'VARCHAR', status: 'VARCHAR', status_code: 'VARCHAR', ac_type: 'VARCHAR', ac_reg: 'VARCHAR', codeshares: 'VARCHAR' });
  // ts = when we saw this version; a flight gets a new row whenever its times, gate or status change.
  const flightSeen = new Seen(3 * 24 * 3600e3);
  hooks.finavia = (list) => {
    const now = new Date().toISOString();
    for (const f of list) {
      if (!flightSeen.first([f.dir, f.flight, f.sched, f.est, f.act, f.block, f.gate, f.statusCode].join('|'))) continue;
      lake.push('flight_hel', { ts: now, dir: f.dir, flight: f.flight, callsign: f.callsign, sdate: f.sdate, sched: f.sched, est: f.est, act: f.act, block: f.block, other: f.other, other_name: f.otherName, gate: f.gate, stand: f.stand, belt: f.belt, status: f.status, status_code: f.statusCode, ac_type: f.acType, ac_reg: f.acReg, codeshares: f.codeshares.join(',') });
    }
  };

  lake.define('missing_trip', { ts: 'TIMESTAMPTZ', trip_id: 'VARCHAR', route: 'VARCHAR', gtfs_route: 'VARCHAR', mode: 'VARCHAR', dir: 'TINYINT', headsign: 'VARCHAR', start_time: 'TIMESTAMPTZ', end_time: 'TIMESTAMPTZ', announced: 'BOOLEAN', reason: 'VARCHAR' });
  hooks.ghost = (g) => lake.push('missing_trip', { ts: g.start, trip_id: g.trip, route: g.route, gtfs_route: g.gtfsRoute, mode: g.mode, dir: g.dir, headsign: g.headsign, start_time: g.start, end_time: g.end, announced: g.announced, reason: g.reason });
  lake.define('incident', { ts: 'TIMESTAMPTZ', incident_id: 'VARCHAR', status: 'VARCHAR', started_at: 'TIMESTAMPTZ', ended_at: 'TIMESTAMPTZ', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', cells: 'VARCHAR', modes: 'VARCHAR', routes: 'VARCHAR', v_now: 'FLOAT', v_ref: 'FLOAT', ratio: 'FLOAT', ref_source: 'VARCHAR', stopped_share: 'FLOAT', losing: 'INTEGER', avg_loss_s: 'INTEGER', vehicles: 'INTEGER', severity: 'TINYINT', cause: 'VARCHAR', evidence: 'VARCHAR' });
  const incLast = new Map(); // id → last write ms
  hooks.incident = (i) => {
    const t = Date.now(), last = incLast.get(i.id);
    if (i.status === 'active' && last && t - last < 5 * 60_000) return;
    incLast.set(i.id, t);
    if (i.status === 'cleared') incLast.delete(i.id);
    lake.push('incident', { ts: new Date(t).toISOString(), incident_id: i.id, status: last ? i.status : 'opened', started_at: i.startedAt, ended_at: i.endedAt ?? null, lat: i.lat, lon: i.lon, h3: h3(i.lat, i.lon), cells: i.cells.join(','), modes: i.modes.join(','), routes: i.routes.join(','), v_now: i.vNow, v_ref: i.vRef, ratio: i.ratio, ref_source: i.refSource, stopped_share: i.stoppedShare, losing: i.losing, avg_loss_s: i.avgLossS, vehicles: i.vehicles, severity: i.severity, cause: i.cause, evidence: JSON.stringify(i.evidence) });
  };
  lake.define('news', { ts: 'TIMESTAMPTZ', link: 'VARCHAR', title: 'VARCHAR', summary: 'VARCHAR', place: 'VARCHAR', precision: 'VARCHAR', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', topics: 'VARCHAR' });
  const newsSeen = new Seen(7 * 24 * 3600e3);
  hooks.news = (items) => { for (const n of items) if (newsSeen.first(n.link)) lake.push('news', { ts: n.t, link: n.link, title: n.title, summary: n.summary, place: n.place, precision: n.precision, lat: n.lat, lon: n.lon, h3: h3(n.lat, n.lon), topics: (n.topics ?? []).join(',') }); };
  lake.define('lightning', { ts: 'TIMESTAMPTZ', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', peak_ka: 'FLOAT', cloud: 'BOOLEAN' });
  const boltSeen = new Seen(6 * 3600e3);
  hooks.lightning = (list) => { for (const b of list) if (boltSeen.first(`${b.t}|${b.lat}|${b.lon}`)) lake.push('lightning', { ts: b.t, lat: b.lat, lon: b.lon, h3: h3(b.lat, b.lon), peak_ka: b.kA, cloud: b.cloud }); };

  /* ---------- City events (pushed by server/pois.js every 30 min) ---------- */
  // ts = event start, so an event lands in the partition of the day it happens.
  const eventSeen = new Seen(3 * 24 * 3600e3);
  hooks.events = (list) => {
    for (const e of list) {
      if (!eventSeen.first(`${e.id}|${e.modified}`)) continue;
      lake.push('city_event', { ts: e.start, event_id: e.id, name: e.name, place: e.place, place_id: e.place_id, address: e.address, lat: e.lat, lon: e.lon, h3: h3(e.lat, e.lon), start_time: e.start, end_time: e.end, status: e.status, is_free: e.free, capacity: num(e.capacity), publisher: e.publisher, keywords: e.keywords.join(','), url: e.url, modified: e.modified });
    }
  };

  /* ---------- City works (server/city.js reloads the permit register every 3 h) ---------- */
  // ts = when recorded; day = Helsinki date of the snapshot. Each permit version (start/end/title) is
  // written once per day, so the dataset is a daily snapshot of what was running or about to start.
  lake.define('city_work', { ts: 'TIMESTAMPTZ', day: 'DATE', work_id: 'VARCHAR', permit: 'VARCHAR', kind: 'VARCHAR', cat: 'VARCHAR', title: 'VARCHAR', address: 'VARCHAR', district: 'VARCHAR', contractor: 'VARCHAR', start_date: 'DATE', end_date: 'DATE', usable_date: 'DATE', upcoming: 'BOOLEAN', lat: 'DOUBLE', lon: 'DOUBLE', h3: 'VARCHAR', geometry: 'VARCHAR' });
  const workSeen = new Seen(2 * 24 * 3600e3);
  const ymd = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d ?? '') ? d : null);
  let workAt = null;
  poll('cityWorkRec', 5 * 60_000, () => {
    const { at, list } = city.works;
    if (!at || at === workAt) return; // not loaded yet, or this load already recorded
    workAt = at;
    const now = new Date().toISOString(), day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Helsinki' });
    workSeen.prune();
    let n = 0;
    for (const w of list) {
      if (!workSeen.first([day, w.id, w.start, w.end, w.title].join('|'))) continue;
      const pts = w.polys.map((poly) => poly[0].slice(0, -1)).flat(); // outer rings, closing vertex dropped
      const lon = pts.length ? pts.reduce((s, p) => s + p[0], 0) / pts.length : null, lat = pts.length ? pts.reduce((s, p) => s + p[1], 0) / pts.length : null;
      lake.push('city_work', { ts: now, day, work_id: w.id, permit: w.permit, kind: w.kind, cat: w.cat, title: w.title, address: w.address, district: w.district, contractor: w.by, start_date: ymd(w.start), end_date: ymd(w.end), usable_date: ymd(w.usable), upcoming: w.upcoming, lat, lon, h3: h3(lat, lon), geometry: JSON.stringify({ type: 'MultiPolygon', coordinates: w.polys }) });
      n++;
    }
    mark('cityWorkRec', true, n);
  });

  /* ---------- HSL HFP (push) ---------- */
  const lastVp = new Map(); // vehicle → last recorded ms
  const hfpRow = (mode, id, m) => {
    const [oper, veh] = id.split('/').map(Number);
    return {
      ts: m.tst, oday: m.oday, mode, oper, veh, route_id: m.route, desi: m.desi, dir: num(m.dir),
      start: m.start, jrn: num(m.jrn), lat: m.lat, lon: m.long, h3: h3(m.lat, m.long), hdg: num(m.hdg),
      spd: num(m.spd), dl: num(m.dl), drst: num(m.drst), occu: num(m.occu), odo: num(m.odo),
      stop: m.stop == null ? null : String(m.stop), loc: m.loc,
    };
  };
  hooks.hfp = (event, mode, id, m, sn) => {
    if (event === 'vp') {
      const t = Date.parse(m.tst);
      if (t - (lastVp.get(id) ?? 0) < VP_SAMPLE_MS) return;
      lastVp.set(id, t);
      lake.push('hfp_vp', { ...hfpRow(mode, id, m), shape_id: sn ? gtfs.shapes[sn[0]]?.id : null, s_m: sn?.[1] ?? null });
      return;
    }
    lake.push('hfp_event', {
      ...hfpRow(mode, id, m), event, ttarr: m.ttarr ?? null, ttdep: m.ttdep ?? null,
      sid: num(m.sid), signal_group_id: num(m['signal-groupid']), tlp_request_id: num(m['tlp-requestid']),
      tlp_request_type: m['tlp-requesttype'] ?? null, tlp_priority_level: m['tlp-prioritylevel'] ?? null,
      tlp_decision: m['tlp-decision'] ?? null, tlp_att_seq: num(m['tlp-att-seq']),
    });
  };
  setInterval(() => { const cut = Date.now() - 10 * 60_000; for (const [k, t] of lastVp) if (t < cut) lastVp.delete(k); }, 60_000);

  /* ---------- existing pollers ---------- */
  hooks.trains = (rows) => {
    for (const t of rows) {
      lake.push('train_pos', { ts: iso(t.t), departure_date: t.id.split('/')[0], train_number: t.number, lat: t.lat, lon: t.lon, h3: h3(t.lat, t.lon), spd_kmh: t.spd });
    }
  };
  const shipSeen = new Seen(3600e3);
  hooks.ships = (rows) => {
    for (const s of rows) {
      if (!shipSeen.first(`${s.id}|${s.t}`)) continue; // only new AIS fixes
      lake.push('ship_pos', { ts: iso(s.t), mmsi: +s.id, name: s.name, ship_type: s.type ?? null, lat: s.lat, lon: s.lon, h3: h3(s.lat, s.lon), sog_kn: s.sog, cog: s.cog, hdg: s.hdg });
    }
  };
  hooks.planes = (rows) => {
    const ts = new Date().toISOString();
    for (const p of rows) {
      lake.push('aircraft_pos', { ts, hex: p.id, flight: p.flight, reg: p.reg ?? null, type: p.type ?? null, category: p.category ?? null, lat: p.lat, lon: p.lon, h3: h3(p.lat, p.lon), alt_m: p.alt, on_ground: p.onGround, gs_kn: p.gs ?? null, track: p.track ?? null, vrate_fpm: p.vrate ?? null });
    }
  };
  const wxSeen = new Seen(24 * 3600e3);
  hooks.weather = (w) => {
    if (!wxSeen.first(w.time)) return;
    lake.push('weather', { ts: new Date().toISOString(), obs_local: w.time, temp_c: w.temperature_2m, feels_c: w.apparent_temperature, rh: w.relative_humidity_2m, precip_mm: w.precipitation, weather_code: w.weather_code, cloud_pct: w.cloud_cover, wind_ms: w.wind_speed_10m, wind_dir: w.wind_direction_10m, is_day: !!w.is_day });
  };

  /* ---------- new recording-only feeds (Finnish: Digitraffic, FMI, Port of Helsinki) ---------- */
  if (IS_HELSINKI) {
  const DT = 'https://tie.digitraffic.fi/api';

  // Station locations (refreshed daily)
  const stations = { tms: new Map(), weather: new Map() };
  const loadStations = async (kind, url) => {
    const fc = await getJSON(url);
    stations[kind].clear();
    for (const f of fc.features) {
      const [lon, lat] = f.geometry?.coordinates ?? [];
      if (lat != null && inBbox(lat, lon)) stations[kind].set(f.id, { lat, lon, name: f.properties?.name });
    }
  };
  poll('tmsStations', 24 * 3600e3, () => loadStations('tms', `${DT}/tms/v1/stations`));
  poll('roadWeatherStations', 24 * 3600e3, () => loadStations('weather', `${DT}/weather/v1/stations`));

  // Road traffic counters: 5-min fixed-window counts (kpl/h) and speeds per direction.
  const TMS_SENSORS = /^(OHITUKSET_5MIN_KIINTEA_SUUNTA[12](_MS[12])?|KESKINOPEUS_5MIN_KIINTEA_SUUNTA[12](_VVAPAAS[12])?|KESKINOPEUS_5MIN_LIUKUVA_SUUNTA[12])$/;
  const tmsSeen = new Seen(6 * 3600e3);
  poll('tms', 5 * 60_000, async () => {
    if (!stations.tms.size) await loadStations('tms', `${DT}/tms/v1/stations`);
    const d = await getJSON(`${DT}/tms/v1/stations/data`);
    let n = 0;
    for (const st of d.stations) {
      const loc = stations.tms.get(st.id);
      if (!loc) continue;
      for (const v of st.sensorValues ?? []) {
        if (!TMS_SENSORS.test(v.name)) continue;
        const ts = v.timeWindowStart ?? v.measuredTime;
        if (!tmsSeen.first(`${st.id}|${v.name}|${ts}`)) continue;
        lake.push('tms', { ts, window_end: v.timeWindowEnd ?? null, station_id: st.id, station: loc.name, sensor: v.name, value: v.value, unit: v.unit, lat: loc.lat, lon: loc.lon, h3: h3(loc.lat, loc.lon) });
        n++;
      }
    }
    mark('tms', true, n);
  });

  // Road weather: every sensor (air/road temperature, friction, precipitation, warnings…)
  const rwSeen = new Seen(6 * 3600e3);
  poll('roadWeather', 10 * 60_000, async () => {
    if (!stations.weather.size) await loadStations('weather', `${DT}/weather/v1/stations`);
    const d = await getJSON(`${DT}/weather/v1/stations/data`);
    let n = 0;
    for (const st of d.stations) {
      const loc = stations.weather.get(st.id);
      if (!loc) continue;
      for (const v of st.sensorValues ?? []) {
        if (!rwSeen.first(`${st.id}|${v.name}|${v.measuredTime}`)) continue;
        lake.push('road_weather', { ts: v.measuredTime, station_id: st.id, station: loc.name, sensor: v.name, value: v.value, unit: v.unit, description: v.sensorValueDescriptionEn ?? v.sensorValueDescriptionFi ?? null, lat: loc.lat, lon: loc.lon, h3: h3(loc.lat, loc.lon) });
        n++;
      }
    }
    mark('roadWeather', true, n);
  });

  // Traffic announcements + roadworks: each (situation, version) once, if its centroid is in the region.
  const centroid = (g) => {
    let sx = 0, sy = 0, n = 0;
    const walk = (c) => (typeof c[0] === 'number' ? (sx += c[0], sy += c[1], n++) : c.forEach(walk));
    if (g?.coordinates) walk(g.coordinates);
    return n ? [sy / n, sx / n] : [null, null];
  };
  const msgSeen = new Seen(30 * 24 * 3600e3);
  poll('trafficMsg', 5 * 60_000, async () => {
    let n = 0;
    for (const type of ['TRAFFIC_ANNOUNCEMENT', 'ROAD_WORK']) {
      const fc = await getJSON(`${DT}/traffic-message/v1/messages?inactiveHours=0&situationType=${type}`);
      for (const f of fc.features) {
        const p = f.properties;
        const [lat, lon] = centroid(f.geometry);
        if (lat == null || !inBbox(lat, lon)) continue;
        if (!msgSeen.first(`${p.situationId}|${p.version}`)) continue;
        const a = p.announcements?.[0] ?? {};
        lake.push('traffic_msg', { ts: p.versionTime ?? p.releaseTime, situation_id: p.situationId, version: p.version, situation_type: p.situationType, announcement_type: p.trafficAnnouncementType ?? null, title: a.title ?? null, description: a.location?.description ?? null, start_time: a.timeAndDuration?.startTime ?? null, end_time: a.timeAndDuration?.endTime ?? null, lat, lon, h3: h3(lat, lon), geometry: JSON.stringify(f.geometry) });
        n++;
      }
    }
    mark('trafficMsg', true, n);
  });

  // FMI urban air quality (hourly). Simple-feature XML → rows.
  const aqSeen = new Seen(3 * 24 * 3600e3);
  poll('airQuality', 30 * 60_000, async () => {
    const start = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 13) + ':00:00Z';
    const url = 'https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=getFeature' +
      '&storedquery_id=urban::observations::airquality::hourly::simple&bbox=24.4,59.95,25.5,60.45' +
      `&parameters=PM25_PT1H_avg,PM10_PT1H_avg,NO2_PT1H_avg,O3_PT1H_avg&starttime=${start}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`FMI ${res.status}`);
    const xml = await res.text();
    let n = 0;
    for (const el of xml.split('<BsWfs:BsWfsElement').slice(1)) {
      const pos = /<gml:pos>([\d.]+)\s+([\d.]+)/.exec(el);
      const time = /<BsWfs:Time>([^<]+)/.exec(el)?.[1];
      const param = /<BsWfs:ParameterName>([^<]+)/.exec(el)?.[1];
      const value = num(/<BsWfs:ParameterValue>([^<]+)/.exec(el)?.[1]);
      if (!pos || !time || !param || value == null) continue; // NaN = no measurement
      const lat = +pos[1], lon = +pos[2];
      if (!aqSeen.first(`${pos[1]},${pos[2]}|${param}|${time}`)) continue;
      lake.push('air_quality', { ts: time, param, value, lat, lon, h3: h3(lat, lon) });
      n++;
    }
    mark('airQuality', true, n);
  });

  // Port of Helsinki calls: a row whenever a call's record changes (portCallTimestamp).
  const portSeen = new Seen(60 * 24 * 3600e3);
  poll('portCalls', 15 * 60_000, async () => {
    const d = await getJSON('https://meri.digitraffic.fi/api/port-call/v1/port-calls?locode=FIHEL');
    let n = 0;
    for (const c of d.portCalls) {
      if (!portSeen.first(`${c.portCallId}|${c.portCallTimestamp}`)) continue;
      const imo = (c.imoInformation ?? []).find((i) => i.numberOfPassangers != null || i.numberOfCrew != null) ?? {};
      for (const a of c.portAreaDetails?.length ? c.portAreaDetails : [{}]) {
        lake.push('port_call', { ts: c.portCallTimestamp, port_call_id: c.portCallId, vessel: c.vesselName, mmsi: c.mmsi || null, imo: c.imoLloyds || null, vessel_type: c.vesselTypeCode ?? null, prev_port: c.prevPort ?? null, next_port: c.nextPort ?? null, port_area: a.portAreaName ?? a.portAreaCode ?? null, berth: a.berthName ?? a.berthCode ?? null, eta: a.eta ?? null, ata: a.ata ?? null, etd: a.etd ?? null, atd: a.atd ?? null, passengers: imo.numberOfPassangers ?? null, crew: imo.numberOfCrew ?? null });
        n++;
      }
    }
    mark('portCalls', true, n);
  });

  /* ---------- flushing ---------- */
  } // IS_HELSINKI
  console.log(`[lake] recording ${CITY.name} → ${LAKE_DIR}`);
  setInterval(() => lake.flush(), LAKE_FLUSH_MS);
  setInterval(() => lake.compact(), 15 * 60_000);
  lake.compact(); // catch up on hours left uncompacted by a restart
  lake.retain(); setInterval(() => lake.retain(), 6 * 3600e3); // thin partitions past their retention age
  const shutdown = async (sig) => {
    console.log(`[lake] ${sig}: flushing before exit…`);
    await lake.flush();
    process.exit(0);
  };
  globalThis.__recorderOwnsExit = true; // server/analyst.js leaves the exit to us
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  console.log(`[lake] recording to ${LAKE_DIR} (flush every ${LAKE_FLUSH_MS / 60_000} min)`);
  return lake;
}
