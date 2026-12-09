// Usage: who is looking at LivEye, counted in the gateway (every page, globe poll and city WebSocket passes it).
//
// A visitor is a browser: an anonymous random cookie (lv, 400 days), stored only as a salted hash; no IPs, no
// user agents. "Online" = a city page with its live WebSocket open, or the globe polled in the last 45 s; one
// visitor with three tabs is one person (per place and in the total).
// Kept per day (USAGE_TZ, default Europe/Helsinki) and place (city id or 'globe'): unique visitors, page views,
// peak online; plus all-time unique visitors. Saved to <data dir>/usage.json every 5 min and on shutdown.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const TZ = process.env.USAGE_TZ ?? 'Europe/Helsinki';
const FILE = join(dirname(process.env.LAKE_DIR ?? 'data/lake'), 'usage.json');
const KEEP_DAYS = 400;

let data = { salt: randomBytes(16).toString('hex'), days: {}, allTime: [] };
try { if (existsSync(FILE)) data = { ...data, ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch (e) { console.warn('[usage] load', e.message); }
const allTime = new Set(data.allTime);
const daySets = new Map(); // `${day}|${place}` → Set(hash), rebuilt from the file
for (const [day, places] of Object.entries(data.days)) for (const [p, v] of Object.entries(places)) daySets.set(`${day}|${p}`, new Set(v.ids ?? []));

const dayOf = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD
const hash = (vid) => createHash('sha256').update(data.salt + vid).digest('hex').slice(0, 16);
function slot(place, day = dayOf()) {
  const d = (data.days[day] ??= {});
  return (d[place] ??= { views: 0, visitors: 0, peak: 0, ids: [] });
}
function seen(place, h) {
  const day = dayOf(), k = `${day}|${place}`;
  const set = daySets.get(k) ?? daySets.set(k, new Set()).get(k);
  if (!set.has(h)) { set.add(h); const s = slot(place, day); s.visitors = set.size; s.ids.push(h); }
  const tot = `${day}|*`, all = daySets.get(tot) ?? daySets.set(tot, new Set()).get(tot);
  if (!all.has(h)) { all.add(h); const s = slot('*', day); s.visitors = all.size; s.ids.push(h); }
  if (!allTime.has(h)) { allTime.add(h); data.allTime.push(h); }
}

/* ---------- cookie ---------- */
export function visitor(req, res) {
  const m = /(?:^|;\s*)lv=([a-f0-9]{32})/.exec(req.headers.cookie ?? '');
  if (m) return m[1];
  if (!res) return null;
  const vid = randomBytes(16).toString('hex');
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  res.append('Set-Cookie', `lv=${vid}; Path=/; Max-Age=${400 * 86400}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  return vid;
}

/* ---------- events ---------- */
export function pageView(place, vid) {
  if (!vid) return;
  const h = hash(vid);
  slot(place).views++;
  slot('*').views++;
  seen(place, h);
}
const sockets = new Map(); // socket → { place, h }
const globe = new Map(); // h → last poll ms
export function socketOpen(place, vid, socket) {
  if (!vid) return;
  const h = hash(vid);
  sockets.set(socket, { place, h });
  seen(place, h);
  peaks();
  socket.once('close', () => { sockets.delete(socket); });
}
export function globePing(vid) {
  if (!vid) return;
  const h = hash(vid);
  if (!globe.has(h)) seen('globe', h);
  globe.set(h, Date.now());
  peaks();
}

export function online() {
  const by = new Map(), all = new Set(), cut = Date.now() - 45_000;
  const add = (place, h) => { (by.get(place) ?? by.set(place, new Set()).get(place)).add(h); all.add(h); };
  for (const { place, h } of sockets.values()) add(place, h);
  for (const [h, t] of globe) if (t > cut) add('globe', h); else globe.delete(h);
  return { total: all.size, byPlace: Object.fromEntries([...by].map(([p, s]) => [p, s.size])) };
}
function peaks() {
  const o = online(), day = dayOf();
  const s = slot('*', day);
  if (o.total > s.peak) { s.peak = o.total; s.peakAt = new Date().toISOString(); }
  for (const [p, n] of Object.entries(o.byPlace)) { const x = slot(p, day); if (n > x.peak) { x.peak = n; x.peakAt = new Date().toISOString(); } }
}
setInterval(peaks, 30_000).unref();

/* ---------- report ---------- */
export function report(days = 30) {
  const list = Object.keys(data.days).sort().slice(-days);
  const strip = (p) => ({ visitors: p.visitors, views: p.views, peak: p.peak, peakAt: p.peakAt ?? null });
  return {
    tz: TZ, now: online(), allTimeVisitors: allTime.size,
    days: list.map((d) => ({ day: d, ...Object.fromEntries(Object.entries(data.days[d]).map(([p, v]) => [p, strip(v)])) })),
  };
}

/* ---------- persistence ---------- */
function save() {
  const keep = Object.keys(data.days).sort().slice(-KEEP_DAYS);
  for (const d of Object.keys(data.days)) if (!keep.includes(d)) { delete data.days[d]; for (const k of daySets.keys()) if (k.startsWith(`${d}|`)) daySets.delete(k); }
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, JSON.stringify(data));
  } catch (e) { console.warn('[usage] save', e.message); }
}
setInterval(save, 5 * 60_000).unref();
export const saveUsage = save;
