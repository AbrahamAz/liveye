// History explorer API: aggregates the Parquet lake into H3 cell × time bucket
// cubes for one local (Europe/Helsinki) day, plus a city-wide series and context.
//
//   GET /api/analysis/dates                         → local dates with data
//   GET /api/analysis/day?date=&metric=&bucket=60   → cells + boundaries + rows
//   GET /api/analysis/context?date=                 → hourly weather, ferry arrivals
import { DuckDBInstance } from '@duckdb/node-api';
import { cellToBoundary } from 'h3-js';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CITY, IS_HELSINKI } from './cities.js';
import { LAKE_DIR } from './config.js';

const TZ = CITY.tz;
export const LAKE = resolve(IS_HELSINKI
  ? process.env.ANALYSIS_LAKE ?? (existsSync('data/lake-railway') ? 'data/lake-railway' : LAKE_DIR)
  : LAKE_DIR);
// live vehicle positions: HSL HFP in Helsinki, the city's own feed elsewhere (same h3/mode/spd/dl columns)
export const VP = IS_HELSINKI ? 'hfp_vp' : 'vehicle_pos';
const BASELINE_DAYS = 28;

// value: what colours the cell; weight: what sets its height (activity).
export const METRICS = {
  bus_speed: { label: 'Bus speed (moving)', unit: 'km/h', scale: 'sequential', src: 'vp', mode: 'bus',
    value: 'avg(spd * 3.6) FILTER (WHERE spd > 0.5)', weight: 'count(*)', weightLabel: 'position fixes' },
  bus_delay: { label: 'Bus delay', unit: 'min late', scale: 'diverging', src: 'vp', mode: 'bus',
    value: '-median(dl) / 60.0', weight: 'count(*)', weightLabel: 'position fixes', where: 'dl IS NOT NULL' },
  tram_speed: { label: 'Tram speed (moving)', unit: 'km/h', scale: 'sequential', src: 'vp', mode: 'tram',
    value: 'avg(spd * 3.6) FILTER (WHERE spd > 0.5)', weight: 'count(*)', weightLabel: 'position fixes' },
  tram_delay: { label: 'Tram delay', unit: 'min late', scale: 'diverging', src: 'vp', mode: 'tram',
    value: '-median(dl) / 60.0', weight: 'count(*)', weightLabel: 'position fixes', where: 'dl IS NOT NULL' },
  dwell: { label: 'Stop dwell time', unit: 's', scale: 'sequential', src: 'dwell',
    value: 'median(dwell_s)', weight: 'count(*)', weightLabel: 'stop visits' },
  tlp: { label: 'Traffic-light priority requests', unit: 'km/h at request', scale: 'sequential', src: 'tlp',
    value: 'median(spd * 3.6)', weight: 'count(*)', weightLabel: 'requests' },
  bus_speed_anomaly: { label: 'Bus slowdown vs typical', unit: 'σ', scale: 'diverging', src: 'anomaly', mode: 'bus',
    weightLabel: 'position fixes', bucketFixed: 60 },
  // Digitraffic TMS road counters (one H3 res-9 cell per station). Both directions summed.
  road_volume: { label: 'Road traffic volume', unit: 'vehicles/h', scale: 'sequential', src: 'tms', kind: 'volume',
    weightLabel: 'vehicles/h', seriesMean: true },
  road_speed: { label: 'Road traffic speed', unit: 'km/h', scale: 'sequential', src: 'tms', kind: 'speed',
    weightLabel: 'vehicles/h', seriesMean: true },
  // FMI hourly station averages (~11 stations, native H3 res-9 cell per station).
  air_no2: { label: 'Air quality: NO₂', unit: 'µg/m³', scale: 'sequential', src: 'air', param: 'NO2_PT1H_avg',
    weightLabel: 'hourly readings', bucketFixed: 60, seriesMean: true },
  air_pm25: { label: 'Air quality: PM2.5', unit: 'µg/m³', scale: 'sequential', src: 'air', param: 'PM25_PT1H_avg',
    weightLabel: 'hourly readings', bucketFixed: 60, seriesMean: true },
};
// Outside Helsinki only the vehicle-position metrics exist (no HFP events, Digitraffic or FMI recording),
// and only those modes the city's feed has; delays only where the feed reports them.
if (!IS_HELSINKI) {
  const modes = CITY.modes ?? ['bus', 'tram'];
  for (const [k, m] of Object.entries(METRICS)) {
    const keep = ((m.src === 'vp' || m.src === 'anomaly') && modes.includes(m.mode) && (!k.endsWith('delay') || CITY.delays))
      || (m.src === 'air' && CITY.id === 'tallinn');
    if (!keep) delete METRICS[k];
  }
}

let con;
async function db() {
  if (con) return con;
  const inst = await DuckDBInstance.create(':memory:', { memory_limit: '768MB', threads: '2', async_threads: '2' });
  con = await inst.connect();
  await con.run(`SET TimeZone = 'UTC'`);
  return con;
}

const q = (s) => `'${String(s).replaceAll("'", "''")}'`;
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// Parquet folders for a dataset covering a local day (UTC D-1 22:00 … D 22:00), plus `back` extra days.
function files(dataset, localDate, back = 0) {
  const out = [];
  for (let i = -1 - back; i <= 0; i++) {
    const dir = join(LAKE, dataset, `date=${addDays(localDate, i)}`);
    if (existsSync(dir)) out.push(q(join(dir, '**', '*.parquet')));
  }
  return out;
}
const src = (dataset, date, back = 0) => {
  const f = files(dataset, date, back);
  return f.length
    ? `read_parquet([${f.join(', ')}], hive_partitioning = false, union_by_name = true)`
    : null;
};

const localTs = `timezone('${TZ}', ts)`;
const dayFilter = (date) => `${localTs} >= TIMESTAMP ${q(date + ' 00:00:00')} AND ${localTs} < TIMESTAMP ${q(addDays(date, 1) + ' 00:00:00')}`;
const bucketExpr = (date, b) => `CAST(floor(date_diff('minute', TIMESTAMP ${q(date + ' 00:00:00')}, ${localTs}) / ${b}) AS INTEGER)`;

function baseQuery(m, date, b) {
  if (m.src === 'vp') {
    const s = src(VP, date);
    if (!s) return null;
    return `SELECT h3, ${bucketExpr(date, b)} AS bi, ${m.value} AS value, ${m.weight} AS weight
            FROM ${s} WHERE mode = ${q(m.mode)} AND ${dayFilter(date)} ${m.where ? 'AND ' + m.where : ''}
            GROUP BY ALL`;
  }
  if (m.src === 'tlp') {
    const s = src('hfp_event', date);
    if (!s) return null;
    return `SELECT h3, ${bucketExpr(date, b)} AS bi, ${m.value} AS value, ${m.weight} AS weight
            FROM ${s} WHERE event = 'tlr' AND h3 IS NOT NULL AND ${dayFilter(date)} GROUP BY ALL`;
  }
  if (m.src === 'dwell') {
    const s = src('hfp_event', date);
    if (!s) return null;
    return `WITH visit AS (
              SELECT oday, start, oper, veh, stop,
                     min(ts) FILTER (WHERE event IN ('arr','ars')) AS arrived,
                     max(ts) FILTER (WHERE event IN ('dep','pde')) AS departed,
                     any_value(h3) AS h3
              FROM ${s} WHERE event IN ('arr','ars','dep','pde') AND stop IS NOT NULL AND ${dayFilter(date)}
              GROUP BY ALL)
            SELECT h3, CAST(floor(date_diff('minute', TIMESTAMP ${q(date + ' 00:00:00')}, timezone('${TZ}', arrived)) / ${b}) AS INTEGER) AS bi,
                   ${m.value} AS value, ${m.weight} AS weight
            FROM (SELECT *, date_diff('second', arrived, departed) AS dwell_s FROM visit)
            WHERE dwell_s BETWEEN 0 AND 900 AND h3 IS NOT NULL GROUP BY ALL`;
  }
  if (m.src === 'anomaly') {
    const s = src(VP, date, BASELINE_DAYS);
    if (!s) return null;
    // per cell × local hour: today's moving speed vs the same hour on other days
    return `WITH h AS (
              SELECT h3, CAST(${localTs} AS DATE) AS d, hour(${localTs}) AS hr,
                     avg(spd * 3.6) FILTER (WHERE spd > 0.5) AS kmh, count(*) AS n
              FROM ${s} WHERE mode = ${q(m.mode)}
                AND ${localTs} >= TIMESTAMP ${q(addDays(date, -BASELINE_DAYS) + ' 00:00:00')}
                AND ${localTs} < TIMESTAMP ${q(addDays(date, 1) + ' 00:00:00')}
              GROUP BY ALL HAVING count(*) >= 5),
            base AS (
              SELECT h3, hr, avg(kmh) AS mu, stddev_samp(kmh) AS sd, count(*) AS days
              FROM h WHERE d <> DATE ${q(date)} GROUP BY ALL HAVING count(*) >= 3)
            SELECT h.h3, h.hr AS bi, (b.mu - h.kmh) / greatest(b.sd, 1.0) AS value, h.n AS weight -- + = slower than usual
            FROM h JOIN base b USING (h3, hr) WHERE h.d = DATE ${q(date)} AND h.kmh IS NOT NULL`;
  }
  if (m.src === 'tms') {
    const s = src('tms', date);
    if (!s) return null;
    // 5-min fixed-window counts: the recorder's OHITUKSET_5MIN_KIINTEA_SUUNTA1/2 plus the far more common
    // …_SUUNTA1_MS1/_SUUNTA2_MS2 naming; one value per station × direction × window, then directions summed.
    const vol = `WITH r AS (
              SELECT DISTINCT ON (station_id, sensor, ts) station_id, h3, ts, sensor, value FROM ${s}
              WHERE regexp_matches(sensor, '^OHITUKSET_5MIN_KIINTEA_SUUNTA[12](_MS[12])?$') AND value >= 0 AND ${dayFilter(date)}),
            win AS (
              SELECT station_id, ts, any_value(h3) AS h3, sum(vph) AS vph
              FROM (SELECT station_id, ts, any_value(h3) AS h3, regexp_extract(sensor, 'SUUNTA([12])', 1) AS dir, max(value) AS vph
                    FROM r GROUP BY ALL)
              GROUP BY station_id, ts),
            vol AS (SELECT h3, ${bucketExpr(date, b)} AS bi, avg(vph) AS vph FROM win GROUP BY ALL)`;
    if (m.kind === 'volume') return `${vol} SELECT h3, bi, vph AS value, round(vph) AS weight FROM vol`;
    // speed: sliding 5-min mean km/h (KESKINOPEUS_5MIN_LIUKUVA_SUUNTA1/2), both directions averaged;
    // height = volume where the station also counts vehicles (else the minimum column height)
    return `${vol},
            spd AS (
              SELECT h3, ${bucketExpr(date, b)} AS bi, avg(value) AS kmh
              FROM (SELECT DISTINCT ON (station_id, sensor, ts) * FROM ${s}
                    WHERE sensor IN ('KESKINOPEUS_5MIN_LIUKUVA_SUUNTA1', 'KESKINOPEUS_5MIN_LIUKUVA_SUUNTA2') AND value > 0 AND ${dayFilter(date)})
              GROUP BY ALL)
            SELECT spd.h3, spd.bi, kmh AS value, round(vph) AS weight FROM spd LEFT JOIN vol USING (h3, bi)`;
  }
  if (m.src === 'air') {
    const s = src('air_quality', date);
    if (!s) return null;
    // FMI stamps hourly averages at the END of the hour: shift back 1 h so 08:00–09:00 shows the 08–09 mean
    return `SELECT h3, ${bucketExpr(date, b)} AS bi, avg(value) AS value, count(*) AS weight
            FROM (SELECT DISTINCT ON (lat, lon, param, ts) h3, value, ts - INTERVAL 1 HOUR AS ts FROM ${s}
                  WHERE param = ${q(m.param)} AND value >= 0)
            WHERE ${dayFilter(date)} GROUP BY ALL`;
  }
  return null;
}

const boundaryCache = new Map();
function boundary(cell) {
  let b = boundaryCache.get(cell);
  if (!b) {
    b = cellToBoundary(cell).flatMap(([lat, lng]) => [Math.round(lng * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6]);
    boundaryCache.set(cell, b);
  }
  return b;
}

const cache = new Map(); // key → { at, ttl, data }
async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.data;
  const data = await fn();
  cache.set(key, { at: Date.now(), ttl, data });
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  return data;
}
const todayLocal = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const ttlFor = (date) => (date >= todayLocal() ? 5 * 60_000 : 24 * 3600e3);

export async function rows(sql) {
  const c = await db();
  try {
    return (await c.runAndReadAll(sql)).getRowObjectsJson();
  } catch (e) {
    // compaction may delete a file between listing and reading: retry once
    if (/No files found|Could not open|IO Error/i.test(e.message)) return (await c.runAndReadAll(sql)).getRowObjectsJson();
    throw e;
  }
}

export function analysisRoutes(app) {
  app.get('/api/analysis/meta', (_req, res) =>
    res.json({ lake: LAKE, city: CITY.name, metrics: Object.fromEntries(Object.entries(METRICS).map(([k, m]) =>
      [k, { label: m.label, unit: m.unit, scale: m.scale, weightLabel: m.weightLabel, bucketFixed: m.bucketFixed ?? null }])) }));

  app.get('/api/analysis/dates', (_req, res) => {
    const dir = join(LAKE, VP);
    const local = new Set();
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
    if (existsSync(dir)) for (const d of readdirSync(dir)) {
      const day = /^date=(.+)$/.exec(d)?.[1];
      if (!day) continue;
      for (const h of readdirSync(join(dir, d))) {
        const hr = /^hour=(\d+)$/.exec(h)?.[1];
        if (hr != null) local.add(fmt.format(new Date(`${day}T${hr.padStart(2, '0')}:30:00Z`)));
      }
    }
    res.json({ dates: [...local].sort(), today: todayLocal() });
  });

  app.get('/api/analysis/day', async (req, res) => {
    const { date, metric } = req.query;
    const m = METRICS[metric];
    if (!m || !isDate(date)) return res.status(400).json({ error: 'bad date or metric' });
    const b = m.bucketFixed ?? ([15, 30, 60].includes(+req.query.bucket) ? +req.query.bucket : 60);
    try {
      const data = await cached(`${metric}|${date}|${b}`, ttlFor(date), async () => {
        const base = baseQuery(m, date, b);
        if (!base) return { metric, date, bucket: b, cells: [], boundaries: [], rows: [], series: [] };
        const r = await rows(`WITH base AS (${base}) SELECT * FROM base WHERE value IS NOT NULL AND h3 IS NOT NULL AND bi >= 0 AND bi < ${1440 / b}`);
        const idx = new Map(), cells = [];
        const flat = [];
        for (const x of r) {
          let i = idx.get(x.h3);
          if (i == null) { i = cells.length; idx.set(x.h3, i); cells.push(x.h3); }
          flat.push(i, x.bi, Math.round(x.value * 10) / 10, x.weight == null ? null : +x.weight);
        }
        // city-wide series: weight-averaged value per bucket (seriesMean: plain mean across cells/stations);
        // the third element is always the summed weight
        const agg = new Map();
        for (const x of r) {
          const a = agg.get(x.bi) ?? { v: 0, n: 0, w: 0 };
          const k = m.seriesMean ? 1 : +x.weight;
          a.v += x.value * k; a.n += k; a.w += +(x.weight ?? 0); agg.set(x.bi, a);
        }
        const series = [...agg].sort((p, q2) => p[0] - q2[0])
          .map(([bi, a]) => [bi, Math.round((a.v / a.n) * 10) / 10, a.w]);
        return { metric, date, bucket: b, cells, boundaries: cells.map(boundary), rows: flat, series };
      });
      res.json(data);
    } catch (e) {
      console.error('[analysis]', e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.get('/api/analysis/context', async (req, res) => {
    const { date } = req.query;
    if (!isDate(date)) return res.status(400).json({ error: 'bad date' });
    try {
      const data = await cached(`ctx|${date}`, ttlFor(date), async () => {
        const out = { weather: [], ferries: [] };
        const w = src('weather', date);
        if (w) out.weather = await rows(`
          SELECT hour(obs_local::TIMESTAMP) AS hr, round(avg(temp_c), 1) AS temp_c,
                 round(sum(precip_mm), 2) AS precip_mm, max(weather_code) AS code, round(avg(wind_ms), 1) AS wind_ms
          FROM (SELECT DISTINCT ON (obs_local) * FROM ${w})
          WHERE obs_local LIKE ${q(date + '%')} GROUP BY ALL ORDER BY hr`);
        const p = src('port_call', date, 3);
        if (p) out.ferries = await rows(`
          SELECT vessel, port_area, berth, max(passengers) AS passengers,
                 strftime(timezone('${TZ}', arg_max(ata, ts)), '%H:%M') AS ata_local,
                 date_diff('minute', TIMESTAMP ${q(date + ' 00:00:00')}, timezone('${TZ}', arg_max(ata, ts))) AS minute
          FROM ${p} WHERE ata IS NOT NULL GROUP BY vessel, port_area, berth, port_call_id
          HAVING minute BETWEEN 0 AND 1439 ORDER BY minute`);
        return out;
      });
      res.json(data);
    } catch (e) {
      console.error('[analysis ctx]', e.message);
      res.status(500).json({ error: e.message });
    }
  });
}
