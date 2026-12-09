// Mirror the Railway recorder's Parquet lake to this machine.
//   npm run lake:pull                      (reads LAKE_URL + APP_PASSWORD from .env)
//   npm run lake:pull -- --days 14         only the last 14 days (default 14; --days all for everything)
// Downloads new/changed files, removes local files that compaction removed remotely.
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE = process.env.LAKE_URL?.replace(/\/$/, '');
const DEST = process.env.LAKE_PULL_DIR ?? 'data/lake-railway';
if (!BASE) { console.error('Set LAKE_URL (and APP_PASSWORD) in .env'); process.exit(1); }
const auth = 'Basic ' + Buffer.from(`${process.env.APP_USER ?? 'helsinki'}:${process.env.APP_PASSWORD ?? ''}`).toString('base64');

const res = await fetch(`${BASE}/api/lake/files`, { headers: { authorization: auth } });
if (!res.ok) { console.error(`listing failed: ${res.status}`); process.exit(1); }
const all = (await res.json()).files;
// Keep the laptop copy bounded: only partitions from the last N days (UTC date folders).
const daysArg = process.argv.includes('--days') ? process.argv[process.argv.indexOf('--days') + 1] : (process.env.LAKE_PULL_DAYS ?? '14');
const since = daysArg === 'all' ? '' : new Date(Date.now() - Number(daysArg) * 864e5).toISOString().slice(0, 10);
const dateOf = (p) => /date=(\d{4}-\d{2}-\d{2})/.exec(p)?.[1] ?? '9999';
const files = all.filter((f) => dateOf(f.path) >= since);

const local = new Map();
const walk = (d) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true })) {
  const p = join(d, e.name);
  if (e.isDirectory()) walk(p); else if (e.name.endsWith('.parquet')) local.set(relative(DEST, p).split(sep).join('/'), statSync(p).size);
} };
walk(DEST);

const todo = files.filter((f) => local.get(f.path) !== f.size);
let done = 0, bytes = 0;
async function get(f) {
  const out = join(DEST, f.path);
  mkdirSync(dirname(out), { recursive: true });
  const r = await fetch(`${BASE}/api/lake/file?path=${encodeURIComponent(f.path)}`, { headers: { authorization: auth } });
  if (!r.ok) throw new Error(`${r.status} ${f.path}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(out + '.part'));
  renameSync(out + '.part', out);
  done++; bytes += f.size;
  if (done % 25 === 0 || done === todo.length) process.stdout.write(`\r${done}/${todo.length} files, ${(bytes / 1e6).toFixed(1)} MB`);
}
const queue = [...todo];
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await get(queue.shift()); }));
if (todo.length) process.stdout.write('\n');

// files compacted away on the server
const remote = new Set(files.map((f) => f.path));
let removed = 0;
// also drops local partitions older than the window
for (const p of local.keys()) if (!remote.has(p)) { rmSync(join(DEST, p)); removed++; }
const total = files.reduce((s, f) => s + f.size, 0);
console.log(`${DEST}: ${files.length} files, ${(total / 1e6).toFixed(1)} MB (${todo.length} downloaded, ${removed} removed)`);
