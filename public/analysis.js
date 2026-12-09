/* global Cesium */
// History explorer: extruded H3 columns from the recorded lake.
//   colour = metric value (sequential blue, or diverging blue ↔ grey ↔ red)
//   height = activity (position fixes / visits / requests / vehicles per hour) on a fixed per-day scale
const { Cartesian3, Color } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/* ---------- colour scales (dataviz reference palette, dark-surface steps) ---------- */
const BLUE_RAMP = ['#0e3d7e', '#0f4a96', '#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced',
  '#519ced', '#6aabf1', '#84b9f3', '#9dc8f7', '#b6d5f8', '#cce3fd']; // low → high on a dark surface
const DIV_NEG = '#338ced', DIV_MID = '#383838', DIV_POS = '#eb6263'; // early/faster ← neutral → late/slower

const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => { const x = hexToRgb(a), y = hexToRgb(b); return x.map((v, i) => Math.round(v + (y[i] - v) * t)); };
const rgbCss = ([r, g, b]) => `rgb(${r},${g},${b})`;
function seqColor(t) {
  t = Math.min(1, Math.max(0, t)) * (BLUE_RAMP.length - 1);
  const i = Math.min(BLUE_RAMP.length - 2, Math.floor(t));
  return mix(BLUE_RAMP[i], BLUE_RAMP[i + 1], t - i);
}
const divColor = (t) => (t < 0 ? mix(DIV_MID, DIV_NEG, Math.min(1, -t)) : mix(DIV_MID, DIV_POS, Math.min(1, t)));

/* ---------- state ---------- */
const st = { on: false, meta: null, date: null, metric: 'bus_speed', bucket: 60, bi: 0, data: null, ctx: null,
  prim: null, pending: null, playing: null, domain: [0, 1], wmax: 1, byBucket: new Map() };
const pct = (arr, p) => { if (!arr.length) return 0; const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(p * a.length))]; };

async function api(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.status);
  return r.json();
}

/* ---------- loading ---------- */
async function init() {
  st.meta = await api('api/analysis/meta');
  $('an-metric').innerHTML = Object.entries(st.meta.metrics)
    .map(([k, m]) => `<option value="${k}">${esc(m.label)}</option>`).join('');
  $('an-metric').value = st.metric;
  const { dates, today } = await api('api/analysis/dates');
  $('an-date').innerHTML = dates.length
    ? dates.slice().reverse().map((d) => `<option>${d}</option>`).join('')
    : '<option value="">no data yet</option>';
  st.date = dates.includes(today) ? today : dates.at(-1) ?? null;
  if (st.date) $('an-date').value = st.date;
}

async function load() {
  if (!st.date) { status('No recorded data yet. Pull the lake or wait for the recorder.'); return; }
  const m = st.meta.metrics[st.metric];
  const bucket = m.bucketFixed ?? st.bucket;
  $('an-bucket').disabled = !!m.bucketFixed;
  status('Loading…');
  try {
    const [data, ctx] = await Promise.all([
      api(`api/analysis/day?date=${st.date}&metric=${st.metric}&bucket=${bucket}`),
      api(`api/analysis/context?date=${st.date}`),
    ]);
    st.data = data; st.ctx = ctx;
    index();
    const n = 1440 / data.bucket;
    $('an-time').max = n - 1;
    // start at the latest bucket with data (today) or the busiest bucket (past days)
    if (!data.series.length) st.bi = 0;
    else if (st.date === (await api('api/analysis/dates')).today) st.bi = data.series.at(-1)[0];
    else st.bi = data.series.reduce((a, b) => (b[2] > a[2] ? b : a))[0];
    $('an-time').value = st.bi;
    status(data.cells.length
      ? `${data.cells.length.toLocaleString()} cells · ${data.series.length} of ${n} time buckets have data`
      : st.metric.endsWith('anomaly') ? 'Not enough history yet (needs ≥3 other days at the same hour).' : 'No data for this metric on this day.');
    renderLegend(); renderChart(); render();
  } catch (e) {
    status(`Failed: ${e.message}`);
  }
}

function index() {
  const { rows, cells } = st.data;
  st.byBucket = new Map();
  const vals = [];
  let wmax = 1;
  for (let k = 0; k < rows.length; k += 4) {
    const bi = rows[k + 1];
    let a = st.byBucket.get(bi);
    if (!a) st.byBucket.set(bi, (a = []));
    a.push(k);
    vals.push(rows[k + 2]);
    wmax = Math.max(wmax, rows[k + 3]);
  }
  st.wmax = wmax;
  const m = st.meta.metrics[st.metric];
  if (m.scale === 'diverging') {
    const M = st.metric.endsWith('anomaly') ? 3 : Math.max(1, Math.abs(pct(vals, 0.05)), Math.abs(pct(vals, 0.95)));
    st.domain = [-M, M];
  } else st.domain = [pct(vals, 0.05), Math.max(pct(vals, 0.95), pct(vals, 0.05) + 1)];
  st.centres = cells.map((_, i) => {
    const b = st.data.boundaries[i];
    let x = 0, y = 0;
    for (let j = 0; j < b.length; j += 2) { x += b[j]; y += b[j + 1]; }
    return [x / (b.length / 2), y / (b.length / 2)];
  });
}

const colorOf = (v) => {
  const [lo, hi] = st.domain;
  return st.meta.metrics[st.metric].scale === 'diverging' ? divColor(v / hi) : seqColor((v - lo) / (hi - lo));
};

/* ---------- 3D columns ---------- */
function render() {
  updateClock();
  renderChartCursor();
  if (!st.data) return;
  const ks = st.byBucket.get(st.bi) ?? [];
  const { rows, boundaries, cells } = st.data;
  const instances = [];
  for (const k of ks) {
    const ci = rows[k], v = rows[k + 2], w = rows[k + 3];
    const b = boundaries[ci], [cx, cy] = st.centres[ci];
    // shrink 12 % towards the centre: a visible gap between neighbouring columns
    const pts = [];
    for (let j = 0; j < b.length; j += 2) pts.push(cx + (b[j] - cx) * 0.88, cy + (b[j + 1] - cy) * 0.88);
    const ground = window.groundAt(cx, cy);
    const h = 12 + 380 * Math.sqrt(w / st.wmax);
    const [r, g, bl] = colorOf(v);
    instances.push(new Cesium.GeometryInstance({
      geometry: new Cesium.PolygonGeometry({
        polygonHierarchy: new Cesium.PolygonHierarchy(Cartesian3.fromDegreesArray(pts)),
        height: Math.max(0, ground - 2), extrudedHeight: ground + h,
        vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
      }),
      attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Color.fromBytes(r, g, bl, 255)) },
      id: { analysis: true, cell: cells[ci], value: v, weight: w },
    }));
  }
  const prim = new Cesium.Primitive({
    geometryInstances: instances,
    appearance: new Cesium.PerInstanceColorAppearance({ translucent: false }),
    asynchronous: true,
  });
  // keep the previous frame on screen until the new one is ready (no flicker while scrubbing)
  if (st.pending) scene.primitives.remove(st.pending);
  st.pending = scene.primitives.add(prim);
  const swap = () => {
    if (st.pending !== prim) return scene.postRender.removeEventListener(swap);
    if (!prim.ready) return;
    scene.postRender.removeEventListener(swap);
    if (st.prim) scene.primitives.remove(st.prim);
    st.prim = prim; st.pending = null;
  };
  scene.postRender.addEventListener(swap);
}

function clearColumns() {
  for (const p of [st.prim, st.pending]) if (p) scene.primitives.remove(p);
  st.prim = st.pending = null;
}

/* ---------- UI ---------- */
const status = (t) => ($('an-status').textContent = t);
const fmtTime = (bi, b = st.data?.bucket ?? st.bucket) => {
  const m = bi * b;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
function updateClock() {
  const b = st.data?.bucket ?? st.bucket;
  $('an-clock').textContent = `${fmtTime(st.bi, b)}–${fmtTime(st.bi + 1, b)}`;
}

function renderLegend() {
  const m = st.meta.metrics[st.metric];
  const [lo, hi] = st.domain;
  const stops = Array.from({ length: 11 }, (_, i) => {
    const t = i / 10, v = lo + (hi - lo) * t;
    return `${rgbCss(colorOf(v))} ${t * 100}%`;
  }).join(', ');
  const f = (v) => (Math.abs(v) >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
  const mid = m.scale === 'diverging' ? `<span>0</span>` : '';
  // diverging metrics are signed so red always means worse (late / slower than usual)
  const ends = st.metric.includes('delay') ? ['early', 'late'] : st.metric.endsWith('anomaly') ? ['faster', 'slower'] : ['', ''];
  $('an-legend').innerHTML = `
    <div class="an-scale" style="background: linear-gradient(90deg, ${stops})"></div>
    <div class="an-ticks"><span>${f(lo)} ${ends[0]}</span>${mid}<span>${f(hi)} ${esc(m.unit)} ${ends[1]}</span></div>
    <div class="muted">Height = ${esc(m.weightLabel)} (fixed scale for the day)</div>`;
}

/* City-wide series for the day (one line), precipitation (bars, own chart), ferry arrivals (ticks). */
const CH = { w: 368, h: 120, pad: 4, ph: 36 };
function renderChart() {
  const el = $('an-chart');
  const d0 = st.data, n = 1440 / d0.bucket, m = st.meta.metrics[st.metric];
  // drop near-empty buckets (e.g. the first minutes after the recorder started): they distort the scale
  const wTop = Math.max(0, ...d0.series.map((s) => s[2]));
  const d = { ...d0, series: d0.series.filter((s) => s[2] >= wTop * 0.02) };
  if (!d.series.length) { el.innerHTML = ''; return; }
  const xs = (bi) => CH.pad + ((bi + 0.5) / n) * (CH.w - 2 * CH.pad);
  const vals = d.series.map((s) => s[1]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const vmin = lo, vmax = hi;
  // minimum span so a 0.5 km/h wiggle doesn't render as a spike
  const minSpan = Math.max(1, 0.2 * Math.abs((hi + lo) / 2));
  if (hi - lo < minSpan) { const mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
  const ys = (v) => CH.pad + (1 - (v - lo) / (hi - lo)) * (CH.h - 2 * CH.pad);
  // break the line where buckets are missing
  let path = '', prev = null;
  for (const [bi, v] of d.series) { path += `${prev != null && bi === prev + 1 ? 'L' : 'M'}${xs(bi).toFixed(1)},${ys(v).toFixed(1)}`; prev = bi; }
  const w = st.ctx?.weather ?? [];
  const pmax = Math.max(1, ...w.map((x) => x.precip_mm ?? 0));
  const bw = (CH.w - 2 * CH.pad) / 24 - 2;
  const bars = w.map((x) => {
    const h = ((x.precip_mm ?? 0) / pmax) * (CH.ph - 4);
    const x0 = CH.pad + (x.hr / 24) * (CH.w - 2 * CH.pad) + 1;
    return `<rect x="${x0.toFixed(1)}" y="${(CH.ph - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="1.5" class="an-bar"><title>${String(x.hr).padStart(2, '0')}:00 · ${x.precip_mm} mm · ${x.temp_c} °C</title></rect>`;
  }).join('');
  const ferries = (st.ctx?.ferries ?? []).map((f) => {
    const x = CH.pad + (f.minute / 1440) * (CH.w - 2 * CH.pad);
    return `<circle cx="${x.toFixed(1)}" cy="5" r="4" class="an-ferry"><title>${esc(f.vessel)} · ${esc(f.port_area)} ${f.ata_local}${f.passengers ? ` · ${Number(f.passengers).toLocaleString()} pax` : ''}</title></circle>`;
  }).join('');
  el.innerHTML = `
    <div class="an-ch-title">City-wide ${esc(m.label[0].toLowerCase() + m.label.slice(1))} <span class="muted">(${esc(m.unit)})</span></div>
    <svg id="an-svg" viewBox="0 0 ${CH.w} ${CH.h}" width="${CH.w}" height="${CH.h}">
      <line x1="${CH.pad}" x2="${CH.w - CH.pad}" y1="${CH.h - CH.pad}" y2="${CH.h - CH.pad}" class="an-axis"/>
      <path d="${path}" class="an-line"/>
      <line id="an-cursor" y1="0" y2="${CH.h}" class="an-cursor"/>
      <circle id="an-dot" r="4" class="an-dot"/>
    </svg>
    <div class="an-ticks"><span>${Math.round(vmax * 10) / 10} max</span><span>${Math.round(vmin * 10) / 10} min</span></div>
    <div class="an-ch-title">Precipitation <span class="muted">(mm per hour)</span> &amp; ferry arrivals</div>
    <svg viewBox="0 0 ${CH.w} ${CH.ph}" width="${CH.w}" height="${CH.ph}">${bars}${ferries}
      <line x1="${CH.pad}" x2="${CH.w - CH.pad}" y1="${CH.ph - 0.5}" y2="${CH.ph - 0.5}" class="an-axis"/></svg>
    <div class="an-ticks"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    <div id="an-tip" class="an-tip" hidden></div>`;
  st.chart = { xs, ys, n, series: d.series };
  const svg = $('an-svg'), tip = $('an-tip');
  const biAt = (e) => {
    const r = svg.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * CH.w;
    return Math.max(0, Math.min(n - 1, Math.floor(((x - CH.pad) / (CH.w - 2 * CH.pad)) * n)));
  };
  svg.onmousemove = (e) => {
    const bi = biAt(e), s = d.series.find((x) => x[0] === bi);
    tip.hidden = false;
    tip.textContent = s ? `${fmtTime(bi)} · ${s[1]} ${m.unit} · ${s[2].toLocaleString()} ${m.weightLabel}` : `${fmtTime(bi)} · no data`;
  };
  svg.onmouseleave = () => (tip.hidden = true);
  svg.onclick = (e) => setBucket(biAt(e));
  renderChartCursor();
}
function renderChartCursor() {
  const c = $('an-cursor'), dot = $('an-dot');
  if (!c || !st.chart) return;
  const x = st.chart.xs(st.bi);
  c.setAttribute('x1', x); c.setAttribute('x2', x);
  const s = st.chart.series.find((v) => v[0] === st.bi);
  dot.style.display = s ? '' : 'none';
  if (s) { dot.setAttribute('cx', x); dot.setAttribute('cy', st.chart.ys(s[1])); }
}

function setBucket(bi) {
  st.bi = bi;
  $('an-time').value = bi;
  render();
}

function togglePlay() {
  if (st.playing) { clearInterval(st.playing); st.playing = null; $('an-play').textContent = '▶'; return; }
  $('an-play').textContent = '❚❚';
  st.playing = setInterval(() => setBucket((st.bi + 1) % (1440 / (st.data?.bucket ?? 60))), 900);
}

async function setOn(on) {
  st.on = on;
  $('an-panel').hidden = !on;
  $('an-toggle').textContent = on ? 'Back to live' : 'Explore history';
  document.body.classList.toggle('analysis', on);
  window.setLiveHidden(on);
  if (window.buildings) window.buildings.show = on ? $('an-bld').checked : true;
  if (!on) { clearColumns(); if (st.playing) togglePlay(); return; }
  if (!st.meta) await init();
  await load();
}

// cell picking (the live click handler ignores these ids)
new Cesium.ScreenSpaceEventHandler(scene.canvas).setInputAction((e) => {
  if (!st.on) return;
  const id = scene.pick(e.position)?.id;
  const el = $('an-cell');
  if (!id?.analysis) { el.hidden = true; return; }
  const m = st.meta.metrics[st.metric];
  el.hidden = false;
  el.innerHTML = `<dl><dt>Cell</dt><dd>${esc(id.cell)}</dd><dt>${esc(m.label)}</dt><dd>${esc(id.value)} ${esc(m.unit)}</dd>
    <dt>${esc(m.weightLabel)}</dt><dd>${id.weight == null ? '—' : esc(id.weight)}</dd><dt>Time</dt><dd>${st.date} ${fmtTime(st.bi)}</dd></dl>`;
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

$('an-toggle').onclick = () => setOn(!st.on);
$('an-close').onclick = () => setOn(false);
$('an-date').onchange = (e) => { st.date = e.target.value; load(); };
$('an-metric').onchange = (e) => { st.metric = e.target.value; load(); };
$('an-bucket').onchange = (e) => { st.bucket = +e.target.value; load(); };
$('an-time').oninput = (e) => setBucket(+e.target.value);
$('an-play').onclick = togglePlay;
$('an-bld').onchange = (e) => { if (window.buildings) window.buildings.show = e.target.checked; };
