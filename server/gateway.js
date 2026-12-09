// LivEye: one site for every city.
//   /                 globe landing (public/landing.html + landing.js); pick a city to fly down into it
//   /<city>/…         that city's own server (server/index.js with CITY=<city>), run here as a child process
//   /api/liveye       city list + live counts for the landing
//   /api/…, /live     un-prefixed legacy paths → Helsinki (old links, `npm run lake:pull`)
// Each city keeps its own feeds and state in its own process; the gateway only routes, authenticates and
// forwards shutdown signals (Helsinki's recorder flushes its lake on SIGTERM).
import express from 'express';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { authEnabled, authorized, basicAuth } from './auth.js';
import { CITIES, publicCity } from './cities.js';
import { globePing, online, pageView, report, saveUsage, socketOpen, visitor } from './usage.js';

const PORT = Number(process.env.PORT ?? 3000);
const IDS = (process.env.CITIES ?? Object.keys(CITIES).join(',')).split(',').map((s) => s.trim()).filter((id) => CITIES[id]);
const BASE_PORT = Number(process.env.CITY_BASE_PORT ?? 4100);
const children = new Map(); // id -> { port, proc }
let stopping = false;

/* ---------- city processes ---------- */
function startChild(id, port) {
  // --v8-pool-size: V8 starts a worker thread per core in every process; ten cities on a many-core host hit
  // the container's thread limit (spawn EAGAIN), so each city gets two
  const proc = spawn(process.execPath, ['--v8-pool-size=2', fileURLToPath(new URL('./index.js', import.meta.url))], {
    env: { UV_THREADPOOL_SIZE: '4', ...process.env, CITY: id, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tag = `[${CITIES[id].code.toLowerCase()}] `;
  const relay = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) out.write(tag + l + '\n');
    });
  };
  relay(proc.stdout, process.stdout);
  relay(proc.stderr, process.stderr);
  // a failed spawn (EAGAIN) emits 'error' and no 'exit': retry instead of crashing the gateway and every city
  proc.on('error', (e) => {
    if (stopping || proc.pid) return;
    console.error(`${tag}could not start (${e.code ?? e.message}); retrying in 10 s`);
    if (!threadReport.last || Date.now() - threadReport.last > 60_000) { threadReport.last = Date.now(); threadReport(`${id} spawn failed`); }
    setTimeout(() => startChild(id, port), 10_000);
  });
  proc.on('exit', (code, sig) => {
    if (stopping) return;
    console.error(`${tag}exited (${code ?? sig}); restarting in 3 s`);
    setTimeout(() => startChild(id, port), 3000);
  });
  children.set(id, { port, proc });
}
// Thread budget (Linux): the container's task limit and each city's thread count, logged at start-up, every
// 10 min and when a spawn fails, to size the per-process thread caps.
function threadReport(why) {
  if (process.platform !== 'linux') return;
  const rd = (f) => { try { return readFileSync(f, 'utf8').trim(); } catch { return '?'; } };
  const th = (pid) => /Threads:\s+(\d+)/.exec(rd(`/proc/${pid}/status`))?.[1] ?? '?';
  const per = [...children].map(([id, c]) => `${id}=${c.proc.pid ? th(c.proc.pid) : '-'}`).join(' ');
  const one = [...children.values()].find((c) => c.proc.pid && c !== children.get('helsinki'));
  if (one) { // thread names of one city process, grouped
    const names = {};
    try { for (const t of readdirSync(`/proc/${one.proc.pid}/task`)) { const n = rd(`/proc/${one.proc.pid}/task/${t}/comm`); names[n] = (names[n] ?? 0) + 1; } } catch {}
    console.log(`[threads] names: ${Object.entries(names).sort((x, y) => y[1] - x[1]).map(([n, k]) => `${n}×${k}`).join(' ')}`);
  }
  console.log(`[threads] ${why}: limit ${rd('/sys/fs/cgroup/pids.max')} used ${rd('/sys/fs/cgroup/pids.current')} cpus ${availableParallelism()} gateway=${th(process.pid)} ${per}`);
}
setTimeout(() => threadReport('start'), 60_000);
setInterval(() => threadReport('periodic'), 10 * 60_000).unref();

IDS.forEach((id, i) => setTimeout(() => startChild(id, BASE_PORT + 1 + i), i * 1500)); // staggered: ten start-ups at once spike threads and memory

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  saveUsage();
  console.log(`[liveye] ${sig}: stopping cities`);
  const procs = [...children.values()].map((c) => c.proc).filter((p) => p.exitCode == null);
  let left = procs.length;
  if (!left) process.exit(0);
  for (const p of procs) { p.once('exit', () => { if (--left === 0) process.exit(0); }); p.kill(sig); }
  setTimeout(() => process.exit(0), 25_000).unref(); // Railway drains for 30 s
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* ---------- routing ---------- */
// '/tallinn/api/x?y' → ['tallinn', '/api/x?y']; legacy '/api/…' and '/live' → Helsinki
function route(url) {
  const m = /^\/([a-z]+)(\/.*)?$/.exec(url.split('?')[0]);
  if (m && children.has(m[1])) return { id: m[1], path: url.slice(m[1].length + 1) || '/' };
  if ((url.startsWith('/api/') && !url.startsWith('/api/liveye') && !url.startsWith('/api/usage')) || url === '/live' || url.startsWith('/live?')) {
    if (children.has('helsinki')) return { id: 'helsinki', path: url };
  }
  return null;
}

function proxy(req, res, { id, path }) {
  const { port } = children.get(id);
  const up = request({ host: '127.0.0.1', port, path, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' });
    res.end(`${CITIES[id].name} is starting, try again in a few seconds.`);
  });
  req.pipe(up);
}

const app = express();
app.disable('x-powered-by');
app.use(basicAuth);
app.use((req, res, next) => {
  const r = route(req.url);
  if (!r) return next();
  // '/helsinki' → '/helsinki/' so the page's relative URLs (api/…, app.js, live) resolve under the city
  if (r.path === '/' && !req.url.split('?')[0].endsWith('/')) return res.redirect(301, `/${r.id}/`);
  if (req.method === 'GET' && /^\/(index\.html)?(\?|$)/.test(r.path)) pageView(r.id, visitor(req, res)); // a city page view
  proxy(req, res, r);
});

// landing data: the cities and a few live numbers from each
const INTERNAL_AUTH = process.env.APP_PASSWORD
  ? { Authorization: `Basic ${Buffer.from(`${process.env.APP_USER ?? 'helsinki'}:${process.env.APP_PASSWORD}`).toString('base64')}` } : {};
const COUNTS = { helsinki: { vehicles: 'hsl' } }; // every other city marks its vehicles as 'transit'
async function live(id) {
  try {
    const r = await fetch(`http://127.0.0.1:${children.get(id).port}/api/status`, { headers: INTERNAL_AUTH, signal: AbortSignal.timeout(3000) });
    const s = await r.json();
    return { vehicles: s[COUNTS[id]?.vehicles ?? 'transit']?.count ?? null, ships: s.ships?.count ?? null, aircraft: s.planes?.count ?? null };
  } catch { return null; }
}
app.get('/api/liveye', async (req, res) => {
  globePing(visitor(req)); // the globe polls every 15 s: that is its presence
  const o = online();
  res.json({ online: o.total, cities: await Promise.all(IDS.map(async (id) => ({ ...publicCity(CITIES[id]), live: await live(id), online: o.byPlace[id] ?? 0 }))) });
});
// usage: who is looking (server/usage.js); the page at /usage
app.get('/api/usage', (req, res) => res.json({ ...report(Math.min(400, Number(req.query.days) || 30)), cities: IDS.map((id) => ({ id, name: CITIES[id].name })) }));
app.get('/api/usage/online', (_req, res) => res.json(online()));
app.get('/usage', (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(readFileSync(fileURLToPath(new URL('../public/usage.html', import.meta.url)), 'utf8')));

const LANDING = fileURLToPath(new URL('../public/landing.html', import.meta.url));
app.get(['/', '/index.html'], (req, res) => { pageView('globe', visitor(req, res)); res.type('html').set('Cache-Control', 'no-cache').send(readFileSync(LANDING, 'utf8')); });
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)), { index: false }));

const server = createServer(app);
// WebSocket upgrades (/<city>/live): pipe the raw socket through to the city
server.on('upgrade', (req, socket, head) => {
  const r = route(req.url);
  if (!r || !authorized(req)) { socket.destroy(); return; }
  socketOpen(r.id, visitor(req), socket); // a city page with its live feed open = online in that city
  const up = connect(children.get(r.id).port, '127.0.0.1', () => {
    let raw = `${req.method} ${r.path} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(raw + '\r\n');
    if (head?.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  const close = () => { socket.destroy(); up.destroy(); };
  up.on('error', close);
  socket.on('error', close);
});
server.listen(PORT, () => console.log(`LivEye → http://localhost:${PORT} (${IDS.join(', ')})${authEnabled ? ' (basic auth on)' : ''}`));
