import { measuredSnowNearCentre } from './snow.js';
import mqtt from 'mqtt';
import { BBOX, DIGITRAFFIC_USER, HFP_STALE_MS, POLL, SOURCES } from './config.js';
import { CITIES, CITY } from './cities.js';
import { forgetVehicle, snap } from './gtfs.js';

export const inBbox = (lat, lon) =>
  lat >= BBOX.minLat && lat <= BBOX.maxLat && lon >= BBOX.minLon && lon <= BBOX.maxLon;

const headers = { 'Digitraffic-User': DIGITRAFFIC_USER, 'Accept-Encoding': 'gzip' };

export async function getJSON(url) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** Shared live state, read by the broadcaster. */
export const state = {
  hsl: new Map(), // key oper/veh -> vehicle
  trains: [],
  ships: [],
  planes: [],
  weather: null,
  hslTrip: new Map(), // vehicle id → { rid, dir, start, oday } (server-side only, for trip lookups)
  status: {}, // source -> { ok, at, error, count }
};

/** Optional listeners (the recorder sets these). */
export const hooks = { hfp: null, trains: null, ships: null, planes: null, weather: null, events: null, finavia: null, incident: null, news: null, lightning: null, ghost: null };

export const mark = (name, ok, count, error) =>
  (state.status[name] = { ok, at: Date.now(), count, error: error?.message });

/* ---------- HSL high-frequency positioning (MQTT push) ---------- */
export function startHfp() {
  const client = mqtt.connect(SOURCES.hfp, { reconnectPeriod: 5000 });
  client.on('connect', () => {
    client.subscribe(SOURCES.hfpTopic);
    mark('hsl', true, 0);
    console.log('[hfp] connected');
  });
  client.on('error', (e) => mark('hsl', false, state.hsl.size, e));
  client.on('message', (topic, payload) => {
    // /hfp/v2/journey/ongoing/<event>/<mode>/<oper>/<veh>/...
    // event: vp (position) or doo/doc/arr/dep/ars/pde/pas/tlr/tla/due/wait/…
    const p = topic.split('/');
    const event = p[5], mode = p[6];
    let msg;
    try {
      msg = JSON.parse(payload)[event.toUpperCase()];
    } catch {
      return;
    }
    if (!msg) return;
    const id = `${p[7]}/${p[8]}`;
    if (event !== 'vp') { hooks.hfp?.(event, mode, id, msg, null); return; }
    const vp = msg;
    if (vp.lat == null || vp.long == null) return;
    const sn = snap(id, vp.route, Number(vp.dir), vp.lat, vp.long);
    hooks.hfp?.('vp', mode, id, vp, sn);
    state.hslTrip.set(id, { rid: vp.route, dir: Number(vp.dir), start: vp.start, oday: vp.oday });
    state.hsl.set(id, {
      id,
      mode, // bus | tram | metro | train | ferry | ubus | robot
      route: vp.desi,
      // [shapeIndex, metres along it] when matched to its GTFS route, else null
      sn,
      dir: vp.dir,
      lat: vp.lat,
      lon: vp.long,
      hdg: vp.hdg,
      spd: vp.spd, // m/s
      delay: vp.dl, // s vs schedule: + ahead, − late
      occu: vp.occu,
      t: Date.parse(vp.tst),
    });
  });

  // prune vehicles that stopped reporting
  setInterval(() => {
    const cutoff = Date.now() - HFP_STALE_MS;
    for (const [k, v] of state.hsl) if (v.t < cutoff) { state.hsl.delete(k); state.hslTrip.delete(k); forgetVehicle(k); }
    state.status.hsl = { ...state.status.hsl, count: state.hsl.size };
  }, 5000);
}

/* ---------- Pollers ---------- */
export function poll(name, ms, fn) {
  // On 429/5xx back off exponentially (up to 10 min) instead of hammering the API.
  let backoff = 0, skipUntil = 0;
  const run = async () => {
    if (Date.now() < skipUntil) return;
    try {
      await fn();
      backoff = 0;
    } catch (e) {
      const status = Number(/^(\d{3}) /.exec(e.message)?.[1]);
      if (status === 429 || status >= 500) {
        backoff = Math.min(10 * 60_000, Math.max(ms * 2, backoff * 2));
        skipUntil = Date.now() + backoff;
      }
      mark(name, false, undefined, e);
      console.warn(`[${name}]`, e.message, backoff ? `(backing off ${Math.round(backoff / 1000)}s)` : '');
    }
  };
  run();
  setInterval(run, ms);
}

const shipNames = new Map(); // mmsi -> { name, type, len, beam, a, c, dest }
// AIS static data: antenna is `a` m behind the bow and `c` m from the port side; length = a+b, beam = c+d.
// 0 / out-of-range values mean "not reported".
export const shipMeta = (mmsi) => shipNames.get(Number(mmsi));

export function startPollers() {
  // Finnish rail (Digitraffic) only near Finnish cities; ships from the city's AIS source (CITY.ais)
  if (CITY.country === 'Finland') poll('trains', POLL.trains, async () => {
    const data = await getJSON(SOURCES.trains);
    state.trains = data
      .filter((t) => inBbox(t.location.coordinates[1], t.location.coordinates[0]))
      .map((t) => ({
        id: `${t.departureDate}/${t.trainNumber}`,
        number: t.trainNumber,
        lat: t.location.coordinates[1],
        lon: t.location.coordinates[0],
        spd: t.speed, // km/h
        t: Date.parse(t.timestamp),
      }));
    hooks.trains?.(state.trains);
    mark('trains', true, state.trains.length);
  });

  const AIS = CITY.ais ?? 'digitraffic';
  if (AIS === 'digitraffic') poll('shipMeta', POLL.shipMeta, async () => {
    const data = await getJSON(SOURCES.shipMeta);
    for (const v of data) {
      const len = (v.referencePointA ?? 0) + (v.referencePointB ?? 0), beam = (v.referencePointC ?? 0) + (v.referencePointD ?? 0);
      const dims = len >= 3 && len < 450 && beam >= 1 && beam < 70;
      shipNames.set(v.mmsi, { name: v.name?.trim(), type: v.shipType, dest: v.destination?.trim() || undefined,
        len: dims ? len : undefined, beam: dims ? beam : undefined, a: dims ? v.referencePointA : undefined, c: dims ? v.referencePointC : undefined });
    }
    mark('shipMeta', true, shipNames.size);
  });

  // Norwegian Coastal Administration (Kystverket): keyless realtime AIS for all of Norway (last 2 positions
  // per ship, ~3,500 ships); filtered to the city's bbox here.
  if (AIS === 'kystverket') poll('ships', 30_000, async () => {
    const r = await fetch('https://kystdatahuset.kystverket.no/ws/api/ais/realtime/geojson', { headers: { 'User-Agent': 'city-live-3d (private dashboard)' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`${r.status} Kystverket`);
    const data = await r.json();
    state.ships = [];
    for (const f of data.features ?? []) {
      const p = f.properties ?? {}, c = f.geometry?.coordinates;
      const pos = f.geometry?.type === 'LineString' ? c?.at(-1) : c;
      if (!pos || !inBbox(pos[1], pos[0])) continue;
      const len = p.length > 2 && p.length < 450 ? p.length : undefined, beam = p.breadth > 0 && p.breadth < 70 ? p.breadth : undefined;
      state.ships.push({ id: String(p.mmsi), name: p.ship_name?.trim() || String(p.mmsi), type: p.ship_type, len, beam,
        a: len && beam ? len / 2 : undefined, c: len && beam ? beam / 2 : undefined, dest: p.destination?.trim() || undefined,
        lat: pos[1], lon: pos[0], sog: p.speed, cog: p.cog, hdg: p.true_heading == null || p.true_heading === 511 ? p.cog : p.true_heading,
        t: Date.parse(`${p.date_time_utc}Z`) });
    }
    hooks.ships?.(state.ships);
    mark('ships', true, state.ships.length);
  });
  if (AIS === 'digitraffic') poll('ships', POLL.ships, async () => {
    const data = await getJSON(SOURCES.ships);
    state.ships = data.features.map((f) => {
      const meta = shipNames.get(f.mmsi) ?? {};
      return {
        id: String(f.mmsi),
        name: meta.name ?? String(f.mmsi),
        type: meta.type,
        len: meta.len, beam: meta.beam, a: meta.a, c: meta.c, dest: meta.dest,
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
        sog: f.properties.sog, // knots
        cog: f.properties.cog,
        hdg: f.properties.heading === 511 ? f.properties.cog : f.properties.heading,
        t: f.properties.timestampExternal,
      };
    });
    hooks.ships?.(state.ships);
    mark('ships', true, state.ships.length);
  });

  // readsb aircraft → our shape. mil = flagged military by the adsb.fi database.
  const mapPlane = (a, mil = false) => ({
    id: a.hex,
    flight: a.flight?.trim() || a.r || a.hex,
    reg: a.r,
    type: a.t,
    desc: a.desc,
    lat: a.lat,
    lon: a.lon,
    // feet -> metres; "ground" means on the runway/apron
    alt: a.alt_baro === 'ground' ? 0 : Math.round((a.alt_geom ?? a.alt_baro ?? 0) * 0.3048),
    onGround: a.alt_baro === 'ground',
    gs: a.gs, // knots
    track: a.track ?? a.true_heading,
    vrate: a.geom_rate ?? a.baro_rate ?? 0, // ft/min
    category: a.category, // ADS-B emitter category: A1 light … A5 heavy, A7 rotorcraft
    squawk: a.squawk,
    mil,
  });
  // Military aircraft worldwide (adsb.fi) — flags local ones and adds those over the wider region around the
  // city (Helsinki: Gulf of Finland / northern Baltic) that are outside the 60 nm local feed.
  const MIL_BOX = CITY.id === 'helsinki' ? { minLat: 58.5, maxLat: 62, minLon: 20.5, maxLon: 30.5 }
    : { minLat: CITY.center.lat - 1.7, maxLat: CITY.center.lat + 1.7, minLon: CITY.center.lon - 5, maxLon: CITY.center.lon + 5 };
  // adsb.fi allows ~1 request/s per IP and every city process shares one: stagger them
  const slot = Math.max(0, Object.keys(CITIES).indexOf(CITY.id));
  setTimeout(() => {
  let mil = []; // regional military aircraft (raw)
  const milHex = new Set();
  poll('military', CITY.id === 'helsinki' ? 120_000 : 300_000, async () => {
    const d = await getJSON(SOURCES.military);
    const all = (d.aircraft ?? d.ac ?? []).filter((a) => a.hex);
    milHex.clear();
    for (const a of all) milHex.add(a.hex);
    mil = all.filter((a) => a.lat != null && a.lat >= MIL_BOX.minLat && a.lat <= MIL_BOX.maxLat && a.lon >= MIL_BOX.minLon && a.lon <= MIL_BOX.maxLon);
    mark('military', true, mil.length);
  });
  // ten city processes share adsb.fi's ~1 request/s per IP: Helsinki every 10 s, the others every 20 s
  poll('planes', CITY.id === 'helsinki' ? POLL.planes : 2 * POLL.planes, async () => {
    let data;
    try { data = await getJSON(SOURCES.planes); } catch (e) { console.warn('[planes] adsb.fi:', e.message, '→ adsb.lol'); data = await getJSON(SOURCES.planesFallback); }
    const local = (data.aircraft ?? data.ac ?? []).filter((a) => a.lat != null && a.lon != null);
    const seen = new Set(local.map((a) => a.hex));
    state.planes = [
      ...local.map((a) => mapPlane(a, milHex.has(a.hex) || (a.dbFlags & 1) === 1)),
      ...mil.filter((a) => !seen.has(a.hex)).map((a) => mapPlane(a, true)),
    ];
    hooks.planes?.(state.planes);
    mark('planes', true, state.planes.length);
  });
  }, slot * 1900);

  poll('weather', POLL.weather, async () => {
    const data = await getJSON(SOURCES.weather);
    // the model's snow depth is often far off (Helsinki 2026-12-11: 4 cm modelled, 19 cm measured): use the
    // nearest measuring station where there is one (server/snow.js); the 3D scene's snow cover follows it too
    const st = await measuredSnowNearCentre().catch(() => null);
    if (st) Object.assign(data.current, { snow_depth_model: data.current.snow_depth, snow_depth: st.cm / 100, snow_station: `${st.name} (${st.source})` });
    state.weather = data.current;
    hooks.weather?.(data.current);
    mark('weather', true, 1);
  });
}

export function snapshot() {
  return {
    t: Date.now(),
    hsl: [...state.hsl.values()],
    trains: state.trains,
    ships: state.ships,
    planes: state.planes,
    weather: state.weather,
    status: state.status,
  };
}
