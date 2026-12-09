// Minimal append-only Parquet lake on DuckDB.
//
// data/lake/<dataset>/date=YYYY-MM-DD/hour=HH/<uuid>.parquet   (UTC, zstd)
//
// Rows are buffered in memory per dataset and flushed every FLUSH_MS through a
// temporary NDJSON file → DuckDB COPY … PARTITION_BY (date, hour), APPEND.
// Query everything later with:
//   SELECT * FROM read_parquet('data/lake/hfp_vp/**/*.parquet', hive_partitioning = true)
import { DuckDBInstance } from '@duckdb/node-api';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const MAX_BUFFER = 200_000; // rows per dataset before an early flush
const COMPACT_AFTER_MS = 20 * 60_000; // an hour partition is compacted once it ended this long ago

// Row order inside compacted files: rows of one vehicle side by side compress ~2x better.
const SORT = {
  hfp_vp: 'mode, oper, veh, ts', vehicle_pos: 'mode, veh, ts', hfp_event: 'mode, oper, veh, ts', train_pos: 'train_number, ts',
  ship_pos: 'mmsi, ts', aircraft_pos: 'hex, ts', tms: 'station_id, sensor, ts', road_weather: 'station_id, sensor, ts',
};
// Retention: after `days`, a partition is rewritten once with only the rows `keep` selects (file prefix t-).
// Small datasets are kept in full forever.
const RETAIN = {
  hfp_vp: { days: 30, keep: 'QUALIFY row_number() OVER (PARTITION BY mode, oper, veh, CAST(epoch(ts) AS BIGINT) // 30 ORDER BY ts) = 1' },
  vehicle_pos: { days: 30, keep: 'QUALIFY row_number() OVER (PARTITION BY mode, veh, CAST(epoch(ts) AS BIGINT) // 30 ORDER BY ts) = 1' },
  aircraft_pos: { days: 30, keep: 'QUALIFY row_number() OVER (PARTITION BY hex, CAST(epoch(ts) AS BIGINT) // 60 ORDER BY ts) = 1' },
  ship_pos: { days: 30, keep: 'QUALIFY row_number() OVER (PARTITION BY mmsi, CAST(epoch(ts) AS BIGINT) // 60 ORDER BY ts) = 1' },
  train_pos: { days: 30, keep: 'QUALIFY row_number() OVER (PARTITION BY train_number, CAST(epoch(ts) AS BIGINT) // 60 ORDER BY ts) = 1' },
  hfp_event: { days: 90, keep: "WHERE event IN ('arr', 'dep', 'ars', 'pde', 'tlr', 'tla')" },
};
const PARQUET = 'FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 9';

export class Lake {
  constructor(root) {
    this.root = root;
    this.tmp = join(root, '_tmp');
    this.schemas = new Map(); // dataset → { col: duckdbType }
    this.buffers = new Map();
    this.stats = {}; // dataset → { written, lastFlush }
    this.chain = Promise.resolve();
    this.current = null; // { op, name, since } while a DuckDB statement runs
  }

  /** Queue work so COPYs never overlap; a failure is logged and never blocks later work. */
  enqueue(label, fn) {
    this.chain = this.chain.then(fn).catch((e) => {
      console.error(`[lake] ${label} failed:`, e?.stack ?? e);
      this.current = null;
    });
    return this.chain;
  }

  async exec(op, name, sql) {
    this.current = { op, name, since: new Date().toISOString() };
    try { await this.con.run(sql); } finally { this.current = null; }
  }

  async init() {
    mkdirSync(this.tmp, { recursive: true });
    // capped: DuckDB defaults to a thread per core plus 4 async I/O threads per core; ten city processes on a
    // 24-core host hit the container's 1000-task limit (spawn EAGAIN)
    const db = await DuckDBInstance.create(':memory:', { threads: '2', async_threads: '2' });
    this.con = await db.connect();
    await this.con.run("SET TimeZone = 'UTC'");
  }

  define(name, columns) {
    if (!('ts' in columns)) throw new Error(`${name}: every dataset needs a ts column`);
    this.schemas.set(name, columns);
    this.buffers.set(name, []);
    this.stats[name] = { buffered: 0, written: 0, lastFlush: null, error: null };
  }

  push(name, row) {
    const buf = this.buffers.get(name);
    if (!buf) throw new Error(`unknown dataset ${name}`);
    buf.push(row);
    this.stats[name].buffered = buf.length;
    if (buf.length >= MAX_BUFFER) this.flush(name);
  }

  /** Flush one dataset (or all). Serialized so COPYs never overlap. */
  flush(only) {
    return this.enqueue('flush', async () => {
      const t0 = Date.now();
      let total = 0;
      for (const [name, buf] of this.buffers) {
        if (only && name !== only) continue;
        if (!buf.length) continue;
        const rows = buf.splice(0, buf.length);
        const st = this.stats[name];
        const file = join(this.tmp, `${name}-${Date.now()}.ndjson`);
        try {
          writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n'));
          const cols = Object.entries(this.schemas.get(name))
            .map(([c, t]) => `"${c}": '${t}'`).join(', ');
          const out = join(this.root, name).replaceAll("'", "''");
          await this.exec('flush', name, `
            COPY (
              SELECT *, strftime(ts, '%Y-%m-%d') AS date, hour(ts) AS hour
              FROM read_json('${file.replaceAll("'", "''")}', format = 'newline_delimited', columns = {${cols}})
              WHERE ts IS NOT NULL
            ) TO '${out}' (FORMAT parquet, PARTITION_BY (date, hour), APPEND, COMPRESSION zstd)`);
          st.written += rows.length;
          total += rows.length;
          st.lastFlush = new Date().toISOString();
          st.error = null;
        } catch (e) {
          st.error = e.message;
          console.error(`[lake] ${name} flush failed:`, e.message);
        } finally {
          rmSync(file, { force: true });
          st.buffered = buf.length;
        }
      }
      if (total) console.log(`[lake] flushed ${total} rows in ${Date.now() - t0} ms`);
    });
  }

  /**
   * Merge each finished hour's 5-min part files into one file (better compression,
   * far fewer files). Late rows that land in an old hour later are merged next pass.
   */
  compact() {
    return this.enqueue('compact', async () => {
      const cutoff = Date.now() - COMPACT_AFTER_MS;
      let merged = 0;
      for (const name of this.schemas.keys()) {
        const base = join(this.root, name);
        if (!existsSync(base)) continue;
        for (const d of readdirSync(base)) {
          const date = /^date=(\d{4}-\d{2}-\d{2})$/.exec(d)?.[1];
          if (!date) continue;
          for (const h of readdirSync(join(base, d))) {
            const hour = /^hour=(\d+)$/.exec(h)?.[1];
            if (hour == null) continue;
            const hourEnd = Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`) + 3600e3;
            if (hourEnd > cutoff) continue;
            const dir = join(base, d, h);
            const parts = readdirSync(dir).filter((f) => f.endsWith('.parquet'));
            // done = one sorted (s-) or thinned (t-) file; older unsorted c- files are rewritten once
            if (parts.length < 2 && /^[st]-/.test(parts[0] ?? 's-')) continue;
            const list = parts.map((f) => `'${join(dir, f).replaceAll("'", "''")}'`).join(', ');
            const thinned = parts.some((f) => f.startsWith('t-'));
            const out = join(dir, `${thinned ? 't' : 's'}-${randomUUID()}.parquet`);
            try {
              await this.exec('compact', `${name}/${d}/${h}`, `COPY (SELECT * FROM read_parquet([${list}], hive_partitioning = false, union_by_name = true)
                ${SORT[name] ? `ORDER BY ${SORT[name]}` : 'ORDER BY ts'}) TO '${(out + '.part').replaceAll("'", "''")}' (${PARQUET})`);
              renameSync(out + '.part', out); // readers never see a half-written .parquet
              for (const f of parts) rmSync(join(dir, f));
              merged++;
            } catch (e) {
              rmSync(out + '.part', { force: true });
              console.error(`[lake] compact ${name}/${d}/${h} failed:`, e.message);
            }
          }
        }
      }
      if (merged) console.log(`[lake] compacted ${merged} hour partitions`);
    });
  }

  /** Thin old partitions per RETAIN (once per partition; result file prefix t-). */
  retain() {
    return this.enqueue('retain', async () => {
      let thinned = 0;
      for (const [name, rule] of Object.entries(RETAIN)) {
        const base = join(this.root, name);
        if (!existsSync(base)) continue;
        const cutoff = new Date(Date.now() - rule.days * 864e5).toISOString().slice(0, 10);
        for (const d of readdirSync(base)) {
          const date = /^date=(\d{4}-\d{2}-\d{2})$/.exec(d)?.[1];
          if (!date || date >= cutoff) continue;
          for (const h of readdirSync(join(base, d))) {
            const dir = join(base, d, h);
            const parts = readdirSync(dir).filter((f) => f.endsWith('.parquet'));
            if (!parts.length || parts.every((f) => f.startsWith('t-'))) continue;
            const list = parts.map((f) => `'${join(dir, f).replaceAll("'", "''")}'`).join(', ');
            const out = join(dir, `t-${randomUUID()}.parquet`);
            try {
              await this.exec('retain', `${name}/${d}/${h}`, `COPY (SELECT * FROM read_parquet([${list}], hive_partitioning = false, union_by_name = true)
                ${rule.keep} ORDER BY ${SORT[name] ?? 'ts'}) TO '${(out + '.part').replaceAll("'", "''")}' (${PARQUET})`);
              renameSync(out + '.part', out);
              for (const f of parts) rmSync(join(dir, f));
              thinned++;
            } catch (e) {
              rmSync(out + '.part', { force: true });
              console.error(`[lake] retain ${name}/${d}/${h} failed:`, e.message);
            }
          }
        }
      }
      if (thinned) console.log(`[lake] thinned ${thinned} old hour partitions`);
    });
  }
}
