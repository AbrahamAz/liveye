// Run SQL against the lake with the views preloaded.
//   node analysis/sql.mjs "SELECT count(*) FROM hfp_vp"
//   node analysis/sql.mjs analysis/examples.sql        (runs each ;-separated query)
//   node analysis/sql.mjs --csv out.csv "SELECT …"     (write the last result to CSV)
process.env.TZ = 'UTC'; // the client formats TIMESTAMPTZ in the process time zone
import { DuckDBInstance } from '@duckdb/node-api';
import { existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
let csv = null;
if (args[0] === '--csv') { csv = args[1]; args.splice(0, 2); }
const input = args.join(' ');
if (!input) { console.error('usage: node analysis/sql.mjs [--csv out.csv] "<sql>" | file.sql'); process.exit(1); }

const db = await DuckDBInstance.create(':memory:', { TimeZone: 'UTC' });
const con = await db.connect();
await con.run("SET TimeZone = 'UTC'"); // show and bucket times in UTC
const LAKE = process.env.LAKE ?? (existsSync('data/lake-railway') ? 'data/lake-railway' : 'data/lake');
await con.run(`SET VARIABLE lake_dir = '${LAKE.replaceAll("'", "''")}'`);
console.error(`lake: ${LAKE}`);
// one statement at a time, so a dataset with no files yet only drops its own view
for (const stmt of readFileSync(new URL('./views.sql', import.meta.url), 'utf8').split(/;\s*\n/).map((x) => x.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean)) {
  try { await con.run(stmt); } catch (e) { if (!/No files found/i.test(e.message)) console.error('[views]', e.message.split('\n')[0]); }
}

const text = input.endsWith('.sql') && existsSync(input) ? readFileSync(input, 'utf8') : input;
// split on ; at line ends, keep -- title comments for display
const stmts = text.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter((s) => s.replace(/--.*$/gm, '').trim());

let last;
for (const sql of stmts) {
  const title = /^--\s*(.+)$/m.exec(sql)?.[1];
  if (title) console.log(`\n== ${title}`);
  const t0 = Date.now();
  const r = await con.runAndReadAll(sql);
  const rows = r.getRowObjectsJson();
  if (rows.length) console.table(rows.slice(0, 25));
  console.log(`(${rows.length} rows, ${Date.now() - t0} ms)`);
  last = sql;
}
if (csv && last) {
  await con.run(`COPY (${last.replace(/^--.*$/gm, '')}) TO '${csv.replaceAll("'", "''")}' (HEADER)`);
  console.log(`wrote ${csv}`);
}
