// Time machine: recorded positions for a time window, as compact per-vehicle tracks.
//   GET /api/replay?from=<ISO>&minutes=<1..10>
// The browser rebuilds a live-format snapshot for any moment from these tracks and
// feeds it to the same rendering code as the live feed.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { LAKE, VP, rows } from './analysis.js';
import { IS_HELSINKI } from './cities.js';
import { gtfs } from './gtfs.js';
import { shipMeta } from './sources.js';

const HOUR = 3600e3;
// hour partitions (UTC) overlapping [from, to]
function parts(dataset, from, to) {
  const out = [];
  for (let t = Math.floor(from / HOUR) * HOUR; t <= to; t += HOUR) {
    const d = new Date(t).toISOString();
    const dir = join(LAKE, dataset, `date=${d.slice(0, 10)}`, `hour=${Number(d.slice(11, 13))}`);
    if (existsSync(dir)) out.push(`'${join(dir, '*.parquet').replaceAll("'", "''")}'`);
  }
  return out;
}
const src = (dataset, from, to) => {
  const p = parts(dataset, from, to);
  return p.length ? `read_parquet([${p.join(', ')}], hive_partitioning = false, union_by_name = true)` : null;
};
const range = (from, to) => `ts >= to_timestamp(${from / 1000}) AND ts < to_timestamp(${to / 1000})`;
const r5 = (x) => (x == null ? null : Math.round(x * 1e5) / 1e5);

export async function replayWindow(fromMs, minutes) {
  const lead = 60_000; // one minute before, so every vehicle has a position at the window start
  const from = fromMs - lead, to = fromMs + minutes * 60_000;
  const out = { from: fromMs, to, hsl: {}, planes: {}, ships: {}, trains: {}, weather: [] };

  const vp = src(VP, from, to);
  if (vp && !IS_HELSINKI) { // vehicle_pos: the city's own feed (no operator/shape columns)
    for (const r of await rows(`SELECT epoch_ms(ts) AS t, mode, veh, route, lat, lon, hdg, spd, dl
        FROM ${vp} WHERE ${range(from, to)} AND lat IS NOT NULL ORDER BY ts`)) {
      const tr = out.hsl[r.veh] ?? (out.hsl[r.veh] = { mode: r.mode, pts: [] });
      tr.pts.push([Number(r.t), r5(r.lat), r5(r.lon), r.hdg, r.spd == null ? null : Math.round(r.spd * 10) / 10, r.dl, null, r.route, null, null, null]);
    }
  } else if (vp) {
    for (const r of await rows(`SELECT epoch_ms(ts) AS t, mode, oper, veh, desi, dir, lat, lon, hdg, spd, dl, occu, shape_id, s_m
        FROM ${vp} WHERE ${range(from, to)} AND lat IS NOT NULL ORDER BY ts`)) {
      const id = `${r.oper}/${r.veh}`;
      const tr = out.hsl[id] ?? (out.hsl[id] = { mode: r.mode, pts: [] });
      const shape = r.shape_id != null ? gtfs.shapeIndex.get(r.shape_id) ?? null : null;
      // [t, lat, lon, hdg, spd, dl, occu, route, dir, shapeIdx, s]
      tr.pts.push([Number(r.t), r5(r.lat), r5(r.lon), r.hdg, r.spd == null ? null : Math.round(r.spd * 10) / 10, r.dl, r.occu, r.desi, r.dir, shape, r.s_m == null ? null : Math.round(r.s_m)]);
    }
  }
  const ac = src('aircraft_pos', from, to);
  if (ac) {
    for (const r of await rows(`SELECT epoch_ms(ts) AS t, hex, flight, reg, type, category, lat, lon, alt_m, on_ground, gs_kn, track, vrate_fpm
        FROM ${ac} WHERE ${range(from, to)} ORDER BY ts`)) {
      const tr = out.planes[r.hex] ?? (out.planes[r.hex] = { flight: r.flight, reg: r.reg, type: r.type, category: r.category, pts: [] });
      tr.pts.push([Number(r.t), r5(r.lat), r5(r.lon), r.alt_m == null ? 0 : Math.round(r.alt_m), r.on_ground, r.gs_kn, r.track, r.vrate_fpm]);
    }
  }
  const sh = src('ship_pos', from - 10 * 60_000, to); // ships report rarely: look back further
  if (sh) {
    for (const r of await rows(`SELECT epoch_ms(ts) AS t, mmsi, name, ship_type, lat, lon, sog_kn, cog, hdg
        FROM ${sh} WHERE ${range(from - 10 * 60_000, to)} ORDER BY ts`)) {
      let tr = out.ships[r.mmsi];
      if (!tr) { // dimensions aren't recorded: take them from today's AIS static data
        const m = shipMeta(r.mmsi) ?? {};
        tr = out.ships[r.mmsi] = { name: r.name, type: r.ship_type, len: m.len, beam: m.beam, a: m.a, c: m.c, pts: [] };
      }
      tr.pts.push([Number(r.t), r5(r.lat), r5(r.lon), r.sog_kn, r.cog, r.hdg]);
    }
  }
  const tp = src('train_pos', from, to);
  if (tp) {
    for (const r of await rows(`SELECT epoch_ms(ts) AS t, departure_date, train_number, lat, lon, spd_kmh
        FROM ${tp} WHERE ${range(from, to)} ORDER BY ts`)) {
      const id = `${r.departure_date}/${r.train_number}`;
      const tr = out.trains[id] ?? (out.trains[id] = { number: r.train_number, pts: [] });
      tr.pts.push([Number(r.t), r5(r.lat), r5(r.lon), r.spd_kmh]);
    }
  }
  const we = src('weather', from - 2 * HOUR, to);
  if (we) {
    out.weather = (await rows(`SELECT epoch_ms(ts) AS t, obs_local, temp_c, feels_c, rh, precip_mm, weather_code, cloud_pct, wind_ms, wind_dir
        FROM ${we} WHERE ${range(from - 2 * HOUR, to)} ORDER BY ts`)).map((r) => ({ ...r, t: Number(r.t) }));
  }
  return out;
}

export function replayRoutes(app) {
  app.get('/api/replay', async (req, res) => {
    const from = Date.parse(String(req.query.from ?? ''));
    const minutes = Math.max(1, Math.min(10, Number(req.query.minutes ?? 10)));
    if (!Number.isFinite(from)) return res.status(400).json({ error: 'from must be an ISO time' });
    if (from > Date.now()) return res.status(400).json({ error: 'that moment has not happened yet' });
    try {
      const body = JSON.stringify(await replayWindow(from, minutes), (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
      if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
        res.set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': from + minutes * 60_000 < Date.now() - 5 * 60_000 ? 'private, max-age=3600' : 'no-store' });
        res.end(gzipSync(body));
      } else res.type('json').send(body);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}
