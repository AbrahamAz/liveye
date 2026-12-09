/* global Cesium */
// Tallinn-only layers (server/tallinn.js):
//   Road cameras        Transpordiamet Tark Tee cameras with the latest picture and road weather
//   Works & closures    active Tallinn digs and street closures (opinfo.tallinn.ee) and national roadworks
//   Air quality         ohuseire.ee stations, latest hourly NO2 / O3 / PM10 / PM2.5
//   Stops               TLT stops; a click shows live departures (expected vs timetable)
const { Cartesian2, Cartesian3, Color } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hhmm = (t) => (t ? new Date(t).toLocaleString('en-GB', { timeZone: 'Europe/Tallinn', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const day = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { timeZone: 'Europe/Tallinn', day: 'numeric', month: 'short', year: 'numeric' }) : '—');

function icon(color, shape = 'circle', size = 14) {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2 + 4;
  const g = c.getContext('2d'), m = size + 2;
  g.fillStyle = 'rgba(0,0,0,0.65)'; g.strokeStyle = color; g.lineWidth = 3;
  g.beginPath();
  if (shape === 'square') g.rect(m - size + 2, m - size + 2, size * 2 - 4, size * 2 - 4);
  else if (shape === 'diamond') { g.moveTo(m, 2); g.lineTo(m * 2 - 2, m); g.lineTo(m, m * 2 - 2); g.lineTo(2, m); g.closePath(); }
  else g.arc(m, m, size - 1, 0, Math.PI * 2);
  g.fill(); g.stroke();
  g.fillStyle = color; g.beginPath(); g.arc(m, m, size / 3, 0, Math.PI * 2); g.fill();
  return c;
}
const AQ_COL = (no2) => (no2 == null ? '#9aa7b4' : no2 < 40 ? '#4fc08d' : no2 < 90 ? '#e6c54f' : no2 < 120 ? '#f08c3a' : '#e5484d');

// One billboard collection per layer, each with a row in the sensor list.
const layers = {};
function makeLayer(key, label, color, note, on) {
  const coll = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
  coll.show = on;
  layers[key] = { key, label, color, coll, on, li: null, note };
  return layers[key];
}
function addRow(l) {
  const li = document.createElement('li');
  li.className = l.on ? '' : 'off';
  li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${l.label}<span class="n">${l.note}</span>`;
  li.onclick = () => { l.on = !l.on; l.coll.show = l.on; li.classList.toggle('off', !l.on); if (l.on && l.load) l.load(); };
  l.li = li;
  $('layers').appendChild(li);
}
const setNote = (l, n) => { l.note = n; if (l.li) l.li.querySelector('.n').textContent = n; };
const pos = (lon, lat) => Cartesian3.fromDegrees(lon, lat, 6);
const bb = (lon, lat, image, poi, size = 18) => ({ position: pos(lon, lat), image, width: size, height: size, id: { poi },
  verticalOrigin: Cesium.VerticalOrigin.CENTER, disableDepthTestDistance: 4000, scaleByDistance: new Cesium.NearFarScalar(800, 1.2, 20000, 0.6) });

const data = { cams: [], works: [], air: [], stops: [] };
const get = async (u) => (await fetch(u)).json();

/* ---------- road cameras ---------- */
const cams = makeLayer('cams', 'Road cameras', '#ffd166', '…', true);
const camIcon = icon('#ffd166', 'square');
cams.load = async () => {
  data.cams = await get('api/tln/cams');
  cams.coll.removeAll();
  data.cams.forEach((c, i) => cams.coll.add(bb(c.lon, c.lat, camIcon, { type: 'tcam', i })));
  setNote(cams, data.cams.length);
};

/* ---------- works & closures ---------- */
const works = makeLayer('works', 'Works & closures', '#f08c3a', '…', true);
const WORK_ICON = { dig: icon('#f08c3a', 'diamond'), closure: icon('#e5484d', 'diamond'), roadwork: icon('#ffb347', 'diamond') };
works.load = async () => {
  data.works = await get('api/tln/works');
  works.coll.removeAll();
  data.works.forEach((w, i) => works.coll.add(bb(w.lon, w.lat, WORK_ICON[w.kind] ?? WORK_ICON.dig, { type: 'twork', i }, 16)));
  setNote(works, data.works.length);
};

/* ---------- air quality ---------- */
const air = makeLayer('air', 'Air quality', '#4fc08d', '…', true);
air.load = async () => {
  const j = await get('api/tln/air');
  data.air = j.stations ?? [];
  air.coll.removeAll();
  data.air.forEach((s, i) => air.coll.add(bb(s.lon, s.lat, icon(AQ_COL(s.values?.NO2?.v)), { type: 'tair', i }, 22)));
  setNote(air, data.air.length ? `${data.air.length} stations` : 'none');
};

/* ---------- stops ---------- */
const stops = makeLayer('stops', 'Stops', '#86d9c4', '…', false);
const stopIcon = icon('#86d9c4', 'circle', 8);
stops.load = async () => {
  if (data.stops.length) return;
  data.stops = await get('api/tln/stops');
  data.stops.forEach((s, i) => stops.coll.add({ ...bb(s.lon, s.lat, stopIcon, { type: 'tstop', i }, 10),
    scaleByDistance: new Cesium.NearFarScalar(500, 1.3, 8000, 0.35), translucencyByDistance: new Cesium.NearFarScalar(6000, 1, 14000, 0) }));
  setNote(stops, data.stops.length);
};

/* ---------- cards ---------- */
function card(title, sub, rows, extra = '') {
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(title)}</h2><h3>${esc(sub)}</h3><dl>${rows.filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${extra}`;
}
async function showStop(s) {
  card('Stop', s.name, [['Stop no.', s.code]], '<div id="tln-dep" class="muted">Loading departures…</div>');
  try {
    const list = await get(`api/tln/departures?stop=${encodeURIComponent(s.id)}`);
    const el = $('tln-dep');
    if (!el) return;
    el.classList.remove('muted');
    el.innerHTML = list.length ? `<table class="dep"><tr><th>Line</th><th>To</th><th>In</th><th></th></tr>${list.map((d) =>
      `<tr><td><b>${esc(d.line)}</b></td><td>${esc(d.dest)}</td><td>${d.inMin} min</td><td class="muted">${d.delayMin > 0 ? `+${d.delayMin}` : d.delayMin < 0 ? d.delayMin : ''}</td></tr>`).join('')}</table>
      <div class="muted fl-note">Live from TLT: minutes to departure; +n = late vs the timetable.</div>` : '<div class="muted">No departures in the next hour.</div>';
  } catch { const el = $('tln-dep'); if (el) el.textContent = 'Departures unavailable.'; }
}
function pick(poi) {
  if (poi.type === 'tcam') {
    const c = data.cams[poi.i];
    card('Road camera', c.name, [['Road', c.status], ['Road temp', c.road != null ? `${c.road.toFixed(1)} °C` : null], ['Air temp', c.air != null ? `${c.air.toFixed(1)} °C` : null], ['Picture', hhmm(c.imgAt)]],
      `<img class="cam-img" src="${esc(c.img)}" alt="Road camera ${esc(c.name)}" style="width:100%;margin-top:8px" /><div class="muted fl-note">Transpordiamet Tark Tee</div>`);
  } else if (poi.type === 'twork') {
    const w = data.works[poi.i];
    card({ dig: 'Excavation', closure: 'Street closure', roadwork: 'Roadworks' }[w.kind], w.address ?? w.title, [['What', w.title], ['Reason', w.reason], ['From', day(w.from)], ['Until', day(w.to)]],
      `${w.text ? `<p class="muted" style="white-space:pre-line">${esc(String(w.text).slice(0, 600))}</p>` : ''}${w.url ? `<a href="${esc(w.url)}" target="_blank" rel="noopener">Permit details ›</a>` : ''}
      <div class="muted fl-note">${w.kind === 'roadwork' ? 'Transpordiamet Tark Tee' : 'City of Tallinn (opinfo.tallinn.ee) via Tark Tee'}</div>`);
  } else if (poi.type === 'tair') {
    const s = data.air[poi.i], v = s.values ?? {};
    const row = (p) => [p, v[p] ? `${v[p].v} µg/m³ · ${hhmm(v[p].t)}` : null];
    card('Air quality', s.name, [row('NO2'), row('PM2.5'), row('PM10'), row('O3')], '<div class="muted fl-note">Keskkonnaagentuur (ohuseire.ee), hourly averages.</div>');
  } else if (poi.type === 'tstop') showStop(data.stops[poi.i]);
  else return false;
  return true;
}
const prevPick = window.onPoiPick;
window.onPoiPick = (poi) => { if (!/^t(cam|work|air|stop)$/.test(poi?.type ?? '') || !pick(poi)) prevPick?.(poi); };

/* ---------- rows + refresh ---------- */
const waitList = setInterval(() => {
  if (!$('layers')?.children.length) return;
  clearInterval(waitList);
  for (const l of Object.values(layers)) addRow(l);
  for (const l of Object.values(layers)) if (l.on) l.load().catch((e) => setNote(l, 'unavailable') ?? console.warn(l.key, e));
}, 300);
setInterval(() => { for (const l of [cams, works, air]) if (l.on) l.load().catch(() => {}); }, 5 * 60_000);
