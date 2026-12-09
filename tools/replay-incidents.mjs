// Replays recorded HFP positions through the live incident detector, minute by minute,
// and prints what it would have flagged. Tuning aid.
//   node tools/replay-incidents.mjs [YYYY-MM-DD local] [lakeDir]
import { DuckDBInstance } from '@duckdb/node-api';
import { cellToLatLng } from 'h3-js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Detector } from '../server/incidents.js';

const date = process.argv[2] ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Helsinki' }).format(new Date());
const lake = process.argv[3] ?? (existsSync('data/lake-railway') ? 'data/lake-railway' : 'data/lake');
const inst = await DuckDBInstance.create(':memory:');
const con = await inst.connect();
await con.run("SET TimeZone='UTC'");
const prev = new Date(Date.parse(date) - 864e5).toISOString().slice(0, 10);
const glob = [prev, date].map((d) => join(lake, 'hfp_vp', `date=${d}`, '**', '*.parquet')).filter((p) => existsSync(p.split('**')[0])).map((p) => `'${p}'`).join(',');
const det = new Detector();
const incidents = [];
const active = new Map(); // cell → incident
for (let h = 0; h < 24; h++) {
  const r = (await con.runAndReadAll(`
    SELECT epoch_ms(ts) AS t, oper || '/' || veh AS id, mode, lat, lon, spd, dl, desi AS route
    FROM read_parquet([${glob}], hive_partitioning = false, union_by_name = true)
    WHERE mode IN ('bus','tram') AND shape_id IS NOT NULL
      AND timezone('Europe/Helsinki', ts) >= TIMESTAMP '${date} ${String(h).padStart(2, '0')}:00:00'
      AND timezone('Europe/Helsinki', ts) <  TIMESTAMP '${date} ${String(h).padStart(2, '0')}:00:00' + INTERVAL 1 HOUR
    ORDER BY ts`)).getRowObjectsJson();
  let nextEval = null;
  for (const s of r) {
    const t = Number(s.t);
    if (nextEval == null) nextEval = Math.ceil(t / 60_000) * 60_000;
    while (t >= nextEval) {
      const hot = det.evaluate(nextEval);
      const ts = new Date(nextEval).toLocaleTimeString('en-GB', { timeZone: 'Europe/Helsinki' });
      const hotCells = new Set(hot.map((x) => x.cell));
      for (const x of hot) {
        if (!active.has(x.cell)) {
          const [lat, lon] = cellToLatLng(x.cell);
          const inc = { start: ts, end: null, cell: x.cell, lat: lat.toFixed(4), lon: lon.toFixed(4), minRatio: x.ratio, reasons: new Set(x.reasons),
            routes: new Set([...x.now.routes.keys()]), vRef: x.ref.v, refSource: x.refSource, maxLosing: x.losing.length };
          active.set(x.cell, inc); incidents.push(inc);
        } else {
          const inc = active.get(x.cell);
          inc.minRatio = Math.min(inc.minRatio, x.ratio); x.reasons.forEach((r2) => inc.reasons.add(r2));
          for (const k of x.now.routes.keys()) inc.routes.add(k);
          inc.maxLosing = Math.max(inc.maxLosing, x.losing.length);
        }
      }
      for (const [cell, inc] of active) if (!hotCells.has(cell) && !det.firing.has(cell)) { inc.end = ts; active.delete(cell); }
      nextEval += 60_000;
    }
    det.feed({ t, id: s.id, mode: s.mode, lat: s.lat, lon: s.lon, spd: s.spd, dl: s.dl, route: s.route });
  }
}
console.log(`${incidents.length} cell-incidents on ${date}`);
for (const i of incidents) console.log(`${i.start}–${i.end ?? 'open'}  ${i.lat},${i.lon}  min ${(i.minRatio * 100).toFixed(0)}% of ${i.vRef.toFixed(0)} km/h (${i.refSource})  ${[...i.reasons].join('+')}  losing≤${i.maxLosing}  routes ${[...i.routes].slice(0, 6).join(',')}`);
