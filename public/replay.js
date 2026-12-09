// Time machine: replay any recorded moment through the live renderer.
// Loads 10-minute windows of tracks from /api/replay, rebuilds a live-format snapshot
// for the replay clock once per wall-clock second, and prefetches the next window.
const $ = (id) => document.getElementById(id);
const WINDOW_MIN = 10;
const STALE = { hsl: 45_000, planes: 60_000, ships: 15 * 60_000, trains: 60_000 };
const SPEEDS = [1, 5, 15, 60];

const rp = window.replay = { active: false, t: null, speed: 5, playing: true, chunks: new Map(), loading: new Set() };
const fmt = (t) => new Date(t).toLocaleString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const toLocalInput = (t) => { // value for <input type=datetime-local> in Helsinki time
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
function fromLocalInput(v) { // Helsinki wall time → epoch ms
  const guess = Date.parse(`${v}:00Z`);
  const off = Date.parse(new Date(guess).toLocaleString('en-US', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki') }) + ' UTC') - guess;
  return guess - off;
}

/* ---------- data ---------- */
const chunkKey = (t) => Math.floor(t / (WINDOW_MIN * 60_000)) * WINDOW_MIN * 60_000;
async function ensureChunk(start) {
  if (rp.chunks.has(start) || rp.loading.has(start) || start > Date.now()) return;
  rp.loading.add(start);
  status('Loading recorded data…');
  try {
    const r = await fetch(`api/replay?from=${new Date(start).toISOString()}&minutes=${WINDOW_MIN}`);
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    rp.chunks.set(start, j);
    for (const k of rp.chunks.keys()) if (k < start - 2 * WINDOW_MIN * 60_000 || k > start + 2 * WINDOW_MIN * 60_000) rp.chunks.delete(k);
    status('');
  } catch (e) { status(`Could not load this time: ${e.message}`); }
  finally { rp.loading.delete(start); }
}
// last point at or before t (points are sorted by time)
function at(pts, t, maxAge) {
  let lo = 0, hi = pts.length - 1, best = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m][0] <= t) { best = m; lo = m + 1; } else hi = m - 1; }
  if (best < 0 || t - pts[best][0] > maxAge) return null;
  return pts[best];
}
function snapshot(t) {
  const c = rp.chunks.get(chunkKey(t));
  if (!c) return null;
  const snap = { t, hsl: [], planes: [], ships: [], trains: [], weather: null };
  for (const [id, tr] of Object.entries(c.hsl)) {
    const p = at(tr.pts, t, STALE.hsl);
    if (!p) continue;
    const [, lat, lon, hdg, spd, dl, occu, route, dir, shape, s] = p;
    snap.hsl.push({ id, mode: tr.mode, route, dir, lat, lon, hdg, spd, delay: dl, occu, t: p[0], sn: shape != null && s != null ? [shape, s] : null });
  }
  for (const [id, tr] of Object.entries(c.planes)) {
    const p = at(tr.pts, t, STALE.planes);
    if (!p) continue;
    const [, lat, lon, alt, onGround, gs, track, vrate] = p;
    snap.planes.push({ id, flight: tr.flight || tr.reg || id, reg: tr.reg, type: tr.type, category: tr.category, lat, lon, alt, onGround, gs, track, vrate });
  }
  for (const [id, tr] of Object.entries(c.ships)) {
    const p = at(tr.pts, t, STALE.ships);
    if (p) snap.ships.push({ id, name: tr.name ?? id, type: tr.type, len: tr.len, beam: tr.beam, a: tr.a, c: tr.c, lat: p[1], lon: p[2], sog: p[3], cog: p[4], hdg: p[5] });
  }
  for (const [id, tr] of Object.entries(c.trains)) {
    const p = at(tr.pts, t, STALE.trains);
    if (p) snap.trains.push({ id, number: tr.number, lat: p[1], lon: p[2], spd: p[3] });
  }
  const w = [...c.weather].reverse().find((x) => x.t <= t) ?? c.weather[0];
  if (w) snap.weather = { time: w.obs_local, temperature_2m: w.temp_c, apparent_temperature: w.feels_c, relative_humidity_2m: w.rh,
    precipitation: w.precip_mm, weather_code: w.weather_code, cloud_cover: w.cloud_pct, wind_speed_10m: w.wind_ms, wind_direction_10m: w.wind_dir };
  return snap;
}

/* ---------- clock ---------- */
let timer = null;
async function step() {
  if (!rp.active) return;
  if (rp.playing) rp.t += rp.speed * 1000;
  if (rp.t > Date.now() - 30_000) { rp.t = Date.now() - 30_000; rp.playing = false; status('Caught up with the present. Press "Back to live" to follow it live.'); syncUi(); }
  const key = chunkKey(rp.t);
  await ensureChunk(key);
  if (rp.t - key > (WINDOW_MIN - 4) * 60_000) ensureChunk(key + WINDOW_MIN * 60_000); // prefetch
  const snap = snapshot(rp.t);
  if (snap) window.applySnapshot(snap);
  $('tm-clock').textContent = fmt(rp.t);
  $('tm-range').value = Math.round((rp.t - rangeStart()) / 60_000);
}
const rangeStart = () => rp.earliest ?? Date.now() - 7 * 864e5;

async function enter(t) {
  rp.active = true; rp.playing = true;
  rp.t = t ?? Date.now() - 60 * 60_000;
  document.body.classList.add('replaying');
  $('tm').hidden = false;
  window.selectVehicle?.(null);
  await setupRange();
  syncUi();
  clearInterval(timer);
  timer = setInterval(step, 1000);
  step();
}
function exit() {
  rp.active = false;
  clearInterval(timer);
  document.body.classList.remove('replaying');
  $('tm').hidden = true;
  status('');
  // the next live message repopulates the map; stale replay vehicles are swept away by it
}
async function setupRange() {
  if (!rp.earliest) {
    try {
      const d = await (await fetch('api/analysis/dates')).json();
      const first = (d.dates ?? d)[0];
      if (first) rp.earliest = fromLocalInput(`${first}T00:00`);
    } catch { /* default range */ }
  }
  const total = Math.round((Date.now() - rangeStart()) / 60_000);
  $('tm-range').max = total;
  $('tm-when').min = toLocalInput(rangeStart());
  $('tm-when').max = toLocalInput(Date.now());
}
function syncUi() {
  $('tm-play').textContent = rp.playing ? '❚❚' : '▶';
  $('tm-play').setAttribute('aria-label', rp.playing ? 'Pause' : 'Play');
  for (const b of document.querySelectorAll('#tm-speeds button')) b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === rp.speed));
  $('tm-when').value = toLocalInput(rp.t);
}
function jump(t) {
  rp.t = Math.max(rangeStart(), Math.min(Date.now() - 30_000, t));
  syncUi(); step();
}
const status = (s) => { $('tm-status').textContent = s; };

/* ---------- controls ---------- */
$('hud-tm').onclick = () => (rp.active ? exit() : enter());
$('tm-live').onclick = exit;
$('tm-play').onclick = () => { rp.playing = !rp.playing; syncUi(); };
$('tm-back').onclick = () => jump(rp.t - 10 * 60_000);
$('tm-fwd').onclick = () => jump(rp.t + 10 * 60_000);
$('tm-when').onchange = () => { const t = fromLocalInput($('tm-when').value); if (Number.isFinite(t)) jump(t); };
$('tm-range').oninput = () => jump(rangeStart() + Number($('tm-range').value) * 60_000);
$('tm-speeds').innerHTML = SPEEDS.map((s) => `<button data-speed="${s}">${s}×</button>`).join('');
for (const b of document.querySelectorAll('#tm-speeds button')) b.onclick = () => { rp.speed = Number(b.dataset.speed); syncUi(); };
document.addEventListener('keydown', (e) => {
  if (!rp.active || e.target.closest('input, select, textarea')) return;
  if (e.key === ' ') { e.preventDefault(); rp.playing = !rp.playing; syncUi(); }
});
window.openTimeMachine = (t) => enter(t); // e.g. "replay this incident"
