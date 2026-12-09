/* global Cesium */
// Stops & stations layer, departure boards, the trip of a clicked vehicle
// (line from start to end with stops and times), flight details and cockpit view.
const { Cartesian2, Cartesian3, Color, Matrix4, NearFarScalar, DistanceDisplayCondition, HeightReference,
  VerticalOrigin, Transforms, Math: CMath } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });
const MODE_COLOR = { bus: '#007AC9', tram: '#00985F', metro: '#FF6319', train: '#8C4799', ferry: '#00B9E4' };
const TRANSIT = new Set(Object.keys(MODE_COLOR));
const TRANSITOUS = window.CITY?.transit === 'transitous';

/* ======================= stops & stations ======================= */
function ring(color, size) {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.fillStyle = '#0e1116'; g.strokeStyle = color; g.lineWidth = Math.max(2, size / 5);
  g.beginPath(); g.arc(size / 2, size / 2, size / 2 - g.lineWidth / 2 - 0.5, 0, Math.PI * 2); g.fill(); g.stroke();
  return c;
}
// size px, and the camera distance (m) up to which each kind of stop is drawn
const STOP_STYLE = {
  metro: { size: 14, far: 60_000 }, train: { size: 14, far: 60_000 }, ferry: { size: 12, far: 30_000 },
  tram: { size: 10, far: 6_000 }, bus: { size: 9, far: 2_500 },
};
const stopLayer = {
  label: 'Stops & stations', color: '#c9d1db', visible: true, n: 0,
  bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })),
  labels: scene.primitives.add(new Cesium.LabelCollection({ scene })),
};
const stops = new Map(); // id → { id, code, name, lat, lon, mode, platform, b?, label? }

// ~8k platforms as pins froze the page, so only a window of them exists at a time:
// metro, train and ferry stops always; bus and tram stops only within NEAR_M of the point
// the camera looks at, and only when the camera is low enough to tell them apart.
// The window is rebuilt when the camera stops moving.
const ALWAYS = new Set(['metro', 'train', 'ferry']);
const NEAR_M = 1500, NEAR_MAX_ALT = 4000;
let stopIcons = null;
async function loadStops() {
  const r = await fetch('api/stops');
  if (r.status === 503) { setTimeout(loadStops, 15_000); return; } // timetable still building
  const rows = await r.json();
  stopIcons = Object.fromEntries(Object.entries(STOP_STYLE).map(([m, s]) => [m, ring(MODE_COLOR[m], s.size)]));
  stops.clear();
  stopLayer.bb.removeAll(); stopLayer.labels.removeAll();
  const labelled = new Set();
  for (const [id, code, name, lat, lon, mode, platform] of rows) {
    const rec = { id, code, name, lat, lon, mode, platform, b: null, label: null };
    stops.set(id, rec);
    if (ALWAYS.has(mode)) {
      addStop(rec);
      // one name label per metro / train station (platforms share the name)
      const key = `${mode}|${name}`;
      if ((mode === 'metro' || mode === 'train') && !labelled.has(key)) {
        labelled.add(key);
        rec.label = stopLayer.labels.add({
          position: Cartesian3.fromDegrees(lon, lat, 2), text: name, font: '600 12px system-ui', fillColor: Color.WHITE,
          outlineColor: Color.BLACK, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(10, -10), horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          distanceDisplayCondition: new DistanceDisplayCondition(0, 9_000), ...window.GROUND_PIN,
        });
      }
    }
  }
  stopLayer.n = rows.length;
  if (stopLayer.li) stopLayer.li.querySelector('.n').textContent = 'click for departures';
  updateNearStops();
}
function addStop(rec) {
  const st = STOP_STYLE[rec.mode] ?? STOP_STYLE.bus;
  rec.b = stopLayer.bb.add({
    image: stopIcons[rec.mode] ?? stopIcons.bus, position: Cartesian3.fromDegrees(rec.lon, rec.lat, 2), width: st.size, height: st.size,
    id: { poi: { type: 'stop', id: rec.id } }, distanceDisplayCondition: new DistanceDisplayCondition(0, st.far),
    scaleByDistance: new NearFarScalar(300, 1.3, 20_000, 0.7), ...window.GROUND_PIN,
  });
}
const M_LAT = 111_320, M_LON = 111_320 * Math.cos(CMath.toRadians(60.2));
function updateNearStops() {
  if (!stops.size || !stopIcons) return;
  const carto = viewer.camera.positionCartographic;
  // the ground point in the middle of the view, or below the camera when looking at the sky
  const c = viewer.camera.pickEllipsoid(new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2));
  const focus = c ? Cesium.Cartographic.fromCartesian(c) : carto;
  const lat0 = CMath.toDegrees(focus.latitude), lon0 = CMath.toDegrees(focus.longitude);
  const low = carto.height < NEAR_MAX_ALT && stopLayer.visible;
  for (const rec of stops.values()) {
    if (ALWAYS.has(rec.mode)) continue;
    const near = low && Math.hypot((rec.lat - lat0) * M_LAT, (rec.lon - lon0) * M_LON) < NEAR_M;
    if (near && !rec.b) addStop(rec);
    else if (!near && rec.b) { stopLayer.bb.remove(rec.b); rec.b = null; }
  }
}
viewer.camera.moveEnd.addEventListener(updateNearStops);

let liveHidden = false;
const applyVis = () => { stopLayer.bb.show = stopLayer.labels.show = stopLayer.visible && !liveHidden; };
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; applyVis(); if (h) { clearTrip(); exitCockpit(); } };
const waitList = setInterval(() => {
  if (!stops.size) return; // layer disabled
  const ul = $('layers');
  if (!ul.children.length) return;
  clearInterval(waitList);
  const li = document.createElement('li');
  li.innerHTML = `<span class="sw" style="background:${stopLayer.color}"></span>${stopLayer.label}<span class="n">${stopLayer.n ? 'click for departures' : ''}</span>`;
  li.onclick = () => { stopLayer.visible = !stopLayer.visible; li.classList.toggle('off', !stopLayer.visible); applyVis(); updateNearStops(); };
  stopLayer.li = li;
  ul.appendChild(li);
}, 300);

/* ---------- departure board ---------- */
let board = null; // { id, timer }
async function showStop(id) {
  closeBoard();
  clearTrip();
  board = { id, timer: setInterval(() => renderBoard(id), 20_000) };
  await renderBoard(id);
}
function closeBoard() { if (board) clearInterval(board.timer); board = null; }
const lateText = (s) => (s == null ? '' : s >= 60 ? `+${Math.round(s / 60)} min` : s <= -60 ? `${Math.round(s / 60)} min` : 'on time');
async function renderBoard(id) {
  const d = await (await fetch(`api/departures?stop=${encodeURIComponent(id)}`)).json();
  if (!board || board.id !== id) return;
  const el = $('info');
  el.hidden = false;
  if (d.error) { $('info-main').innerHTML = `<h2>Stop</h2><div class="muted">${esc(d.error)}</div>`; return; }
  const s = d.stop;
  $('info-main').innerHTML = `<h2>${esc(s.mode)} stop</h2><h3>${esc(s.name)}</h3>
    <div class="muted">${[s.code, s.platform ? `platform ${s.platform}` : null].filter(Boolean).map(esc).join(' · ')}</div>
    <div class="tr-routes">${d.routes.slice(0, 40).map((r) => `<span class="tr-badge" style="--c:${MODE_COLOR[s.mode]}">${esc(r)}</span>`).join('')}</div>`;
  $('info-extra').innerHTML = `<div class="tr-sub">Next departures</div><ul class="tr-deps">${d.departures.map((x) => {
    const est = x.late != null ? x.t + x.late * 1000 : x.t;
    const cls = x.late >= 120 ? ' late' : '';
    return `<li${x.vehicle ? ` data-v="${esc(x.vehicle)}" data-m="${esc(x.mode)}" class="click"` : ''}>
      <span class="tr-time">${hhmm(est)}</span>
      <span class="tr-badge" style="--c:${MODE_COLOR[x.mode] ?? '#888'}">${esc(x.route)}</span>
      <span class="tr-head">${esc(x.headsign)}${x.track ? ` <span class="muted">· ${esc(/^\d/.test(x.track) ? `track ${x.track}` : x.track)}</span>` : ''}</span>
      <span class="tr-live${cls}">${x.live ? `<i></i>${esc(lateText(x.late) || 'live')}` : 'scheduled'}</span></li>`;
  }).join('') || '<li class="muted">No more departures today</li>'}</ul>`;
  for (const li of $('info-extra').querySelectorAll('li.click')) {
    li.onclick = () => { // jump to that vehicle and show its trip
      const it = window.LAYERS?.[li.dataset.m]?.items.get(li.dataset.v);
      if (!it) return;
      closeBoard();
      window.selectVehicle(it);
      const [lon, lat] = it.ll ?? [it.lon, it.lat]; // fleet vehicles keep their position in it.ll
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
      viewer.camera.flyTo({ destination: Cartesian3.fromDegrees(lon, lat - 0.006, 900), orientation: { heading: 0, pitch: CMath.toRadians(-50), roll: 0 }, duration: 1.2 });
    };
  }
}

window.onTransitPick = (poi) => { if (poi.type === 'stop') showStop(poi.id); };

/* ======================= trip of a clicked vehicle ======================= */
let trip = null; // { it, data, ents[], timer }
async function getShape(idx) {
  const r = await fetch(`api/shape/${idx}`);
  if (!r.ok) return null;
  const { pts } = await r.json();
  const out = [];
  let lo = 0, la = 0;
  for (let k = 0; k < pts.length; k += 2) { lo += pts[k]; la += pts[k + 1]; out.push(lo / 1e6, la / 1e6); }
  return out;
}
function clearTrip() {
  if (!trip) return;
  clearInterval(trip.timer);
  for (const e of trip.ents) viewer.entities.remove(e);
  trip = null;
  $('info-extra').innerHTML = '';
}
async function showTrip(it) {
  clearTrip();
  const vid = it.data.trip ?? it.data.id; // GPS vehicles (Tampere) carry the timetable trip they were matched to
  const d = await (await fetch(`api/trip?v=${encodeURIComponent(vid)}`)).json();
  if (window.__sel !== it) return; // selection changed meanwhile
  if (d.error) { $('info-extra').innerHTML = `<div class="tr-sub muted">${esc(d.error)}</div>`; return; }
  trip = { it, data: d, ents: [], timer: setInterval(renderTrip, 5000) };
  const color = Color.fromCssColorString(MODE_COLOR[d.mode] ?? '#ffffff');
  if (d.shape != null) {
    const pts = await getShape(d.shape);
    if (pts && trip?.data === d) trip.ents.push(viewer.entities.add({
      polyline: { positions: Cartesian3.fromDegreesArray(pts), width: 5, clampToGround: true, material: color.withAlpha(0.85) },
    }));
  }
  d.stops.forEach((s, k) => trip?.data === d && trip.ents.push(viewer.entities.add({
    position: Cartesian3.fromDegrees(s.lon, s.lat, 3),
    point: { pixelSize: k === 0 || k === d.stops.length - 1 ? 11 : 8, color: Color.fromCssColorString('#0e1116'), outlineColor: color, outlineWidth: 3,
      heightReference: HeightReference.RELATIVE_TO_TERRAIN, disableDepthTestDistance: 0 },
    label: { text: s.name, font: '12px system-ui', fillColor: Color.WHITE, outlineColor: Color.BLACK, outlineWidth: 3,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(9, -9), horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
      heightReference: HeightReference.RELATIVE_TO_TERRAIN, disableDepthTestDistance: 0,
      distanceDisplayCondition: new DistanceDisplayCondition(0, k === 0 || k === d.stops.length - 1 ? 40_000 : 6_000) },
  })));
  renderTrip(true);
}
// Where is the vehicle on its trip? Distance along the route when snapped to the same shape, else by time.
function progress(d, v) {
  const late = v.delay != null ? -v.delay : 0; // s
  let next;
  if (v.sn && v.sn[0] === d.shape) next = d.stops.findIndex((s) => s.d > v.sn[1] - 20);
  else next = d.stops.findIndex((s) => s.t + late * 1000 > Date.now());
  return { next: next < 0 ? d.stops.length : next, late };
}
function renderTrip(scroll) {
  if (!trip) return;
  const d = trip.data, v = trip.it.data;
  const { next, late } = progress(d, v);
  const rows = d.stops.map((s, k) => {
    const passed = k < next, est = s.t + late * 1000, diff = Math.round(late / 60);
    const cls = passed ? 'passed' : k === next ? 'next' : '';
    return `<li class="${cls}"><span class="tr-time">${hhmm(s.t)}</span><span class="tr-est${diff >= 2 ? ' late' : ''}">${!passed && Math.abs(diff) >= 1 ? hhmm(est) : ''}</span><span class="tr-dot"></span><span class="tr-name">${esc(s.name)}</span></li>`;
  }).join('');
  const lateTxt = v.delay == null ? '' : ` · ${lateText(late)}`;
  $('info-extra').innerHTML = `<div class="tr-sub"><span class="tr-badge" style="--c:${MODE_COLOR[d.mode] ?? '#888'}">${esc(d.route)}</span> → ${esc(d.headsign)}</div>
    <div class="muted tr-meta">${d.agency ? `${esc(d.agency)} · ` : ''}${d.long && d.long !== d.route ? `${esc(d.long)} · ` : ''}${d.stops.length} stops · ${hhmm(d.stops[0].t)}–${hhmm(d.stops.at(-1).t)} scheduled${esc(lateTxt)}</div>
    <ol class="tr-stops" style="--c:${MODE_COLOR[d.mode] ?? '#888'}">${rows}</ol>`;
  if (scroll) { // scroll only the stop list itself, never the page or the sheet
    const list = $('info-extra').querySelector('.tr-stops'), next = list?.querySelector('li.next');
    if (list && next) list.scrollTop = next.offsetTop - list.offsetTop - list.clientHeight / 2;
  }
}

/* ======================= flights ======================= */
let flight = null; // { it, data, ents[], timer }
function clearFlight() {
  if (!flight) return;
  clearInterval(flight.timer); clearInterval(flight.refetch);
  for (const e of flight.ents) viewer.entities.remove(e);
  flight = null;
  $('info-extra').innerHTML = '';
}
const km = (a, b) => { // great-circle distance
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
// Aircraft photo by ICAO hex from Planespotters.net (browser-direct; credit + link required by their terms)
const photoCache = new Map();
async function aircraftPhoto(hex) {
  if (!hex) return null;
  if (photoCache.has(hex)) return photoCache.get(hex);
  let out = null;
  try {
    const j = await (await fetch(`https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(hex)}`)).json();
    const p = j.photos?.[0];
    if (p?.thumbnail_large?.src && /^https:\/\//.test(p.thumbnail_large.src)) out = { src: p.thumbnail_large.src, link: p.link, by: p.photographer };
  } catch { /* no photo */ }
  photoCache.set(hex, out);
  return out;
}
async function showFlight(it) {
  clearFlight();
  const cs = (it.data.flight ?? '').trim();
  flight = { it, data: null, photo: undefined, ents: [], timer: setInterval(renderFlight, 5000) };
  flight.refetch = setInterval(async () => { const x = await (await fetch(`api/flight?cs=${encodeURIComponent(cs)}`)).json(); if (flight?.it === it) { flight.data = x; renderFlight(); } }, 120_000);
  renderFlight();
  aircraftPhoto(it.data.id).then((p) => { if (flight?.it === it) { flight.photo = p; renderFlight(); } });
  if (!cs) return;
  const r = await (await fetch(`api/flight?cs=${encodeURIComponent(cs)}`)).json();
  if (flight?.it !== it) return;
  flight.data = r;
  if (r.origin && r.destination) {
    flight.ents.push(viewer.entities.add({
      polyline: { positions: Cartesian3.fromDegreesArray([r.origin.lon, r.origin.lat, r.destination.lon, r.destination.lat]),
        arcType: Cesium.ArcType.GEODESIC, width: 2, clampToGround: true,
        material: new Cesium.PolylineDashMaterialProperty({ color: Color.fromCssColorString('#ffd84d').withAlpha(0.8), dashLength: 18 }) },
    }));
  }
  renderFlight();
}
// Finavia schedule block: times at Helsinki-Vantaa for this flight
const STATUS_CLS = { DEL: 'late', CNL: 'late', DIV: 'late' };
function schedHtml(f) {
  if (!f) return '';
  const arr = f.dir === 'arr';
  const best = f.act ?? f.block ?? f.est;
  const diffMin = best && f.sched ? Math.round((Date.parse(best) - Date.parse(f.sched)) / 60_000) : null;
  const diffTxt = diffMin == null ? '' : diffMin >= 5 ? `${diffMin} min late` : diffMin <= -5 ? `${-diffMin} min early` : 'on time';
  const rows = [
    ['Flight', [f.flight, ...(f.codeshares ?? []).slice(0, 3)].filter(Boolean).join(' / ')],
    [arr ? 'From' : 'To', [f.other, f.otherName].filter(Boolean).join(' ')],
    ['Scheduled', f.sched ? hhmm(f.sched) : null],
    ['Estimated', f.est && f.est !== f.sched ? hhmm(f.est) : null],
    [arr ? 'Landed' : 'Took off', f.act ? hhmm(f.act) : null],
    [arr ? 'At gate' : 'Off-block', f.block ? hhmm(f.block) : null],
    ['Gate', f.gate ? `${f.gate}${f.stand && f.stand !== f.gate ? ` (stand ${f.stand})` : ''}` : null],
    ['Baggage belt', arr ? f.belt : null],
    ['Status', [f.status, diffTxt].filter(Boolean).join(' · ')],
  ].filter(([, v]) => v);
  return `<div class="tr-sub">${arr ? 'Arrival at' : 'Departure from'} ${esc(window.CITY?.airport?.name ?? 'Helsinki-Vantaa')}</div>
    <dl class="fl-dl${STATUS_CLS[f.statusCode] || diffMin >= 15 ? ' fl-late' : ''}">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    <div class="muted fl-note">Finavia flight data · times in Helsinki time</div>`;
}
function renderFlight() {
  if (!flight) return;
  const v = flight.it.data, r = flight.data;
  let html = '';
  if (!r) html = `<div class="tr-sub muted">Looking up the route…</div>`;
  else if (!r.origin) html = r.finavia ? '' : `<div class="tr-sub muted">No route known for ${esc(v.flight || 'this aircraft')}</div>`;
  else {
    const here = { lat: v.lat ?? flight.it.lat, lon: v.lon ?? flight.it.lon };
    const flown = km(r.origin, here), left = km(here, r.destination);
    const gsKmh = (v.gs ?? 0) * 1.852;
    const eta = !v.onGround && gsKmh > 150 ? Date.now() + (left / gsKmh) * 3600e3 : null;
    const ap = (a) => `<b>${esc(a.iata ?? a.icao)}</b> <span class="muted">${esc(a.city ?? a.name)}</span>`;
    html = `<div class="tr-sub">${esc(r.airline ?? '')}</div>
      <div class="fl-route"><div>${ap(r.origin)}</div><div class="fl-arrow">→</div><div>${ap(r.destination)}</div></div>
      <div class="fl-bar"><i style="width:${Math.min(100, (100 * flown) / Math.max(1, flown + left)).toFixed(1)}%"></i></div>
      <dl class="fl-dl"><dt>Flown</dt><dd>${Math.round(flown)} km</dd><dt>To go</dt><dd>${Math.round(left)} km</dd>
      ${eta ? `<dt>ETA</dt><dd>~${hhmm(eta)} <span class="muted">(from current speed)</span></dd>` : ''}</dl>
      ${r.finavia ? '' : `<div class="muted fl-note">Usual route for this callsign (adsbdb.com).${window.CITY && window.CITY.id !== 'helsinki' ? '' : ' Not a Helsinki-Vantaa flight, so no Finavia schedule.'}</div>`}`;
  }
  const ph = flight.photo;
  const photoHtml = ph ? `<a class="fl-photo" href="${esc(/^https:\/\//.test(ph.link ?? '') ? ph.link : 'https://www.planespotters.net')}" target="_blank" rel="noopener noreferrer"><img src="${esc(ph.src)}" alt="Photo of this aircraft" loading="lazy" /><span>© ${esc(ph.by ?? 'unknown')} / Planespotters.net</span></a>` : '';
  $('info-extra').innerHTML = `${photoHtml}${html}${schedHtml(r?.finavia)}<button id="cockpit-btn" class="btn fl-btn">${cockpit ? 'Exit cockpit view' : 'Cockpit view'}</button>`;
  $('cockpit-btn').onclick = () => (cockpit ? exitCockpit() : enterCockpit(flight.it));
}

/* ---------- cockpit view ---------- */
let cockpit = null; // { it, saved, remove }
function enterCockpit(it) {
  exitCockpit();
  const cam = viewer.camera;
  cockpit = { it, saved: { destination: Cartesian3.clone(cam.positionWC), orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll } } };
  scene.screenSpaceCameraController.enableInputs = false;
  if (it.label) it.label.show = false;
  $('cockpit').hidden = false;
  const enu = new Matrix4(), off = new Cartesian3(), dest = new Cartesian3();
  let pitch = 0;
  cockpit.remove = scene.preRender.addEventListener(() => {
    if (!cockpit) return;
    if (it.removed || !it.pos) { exitCockpit(); return; }
    const v = it.data, hdg = CMath.toRadians(v.track ?? 0);
    const gs = Math.max(1, (v.gs ?? 0) * 0.5144), vz = v.onGround ? 0 : (v.vrate ?? 0) * 0.00508;
    pitch += (Math.atan2(vz, gs) - pitch) * 0.05; // smoothed climb / descent angle
    Transforms.eastNorthUpToFixedFrame(it.pos, undefined, enu);
    // just ahead of the nose, a little above the fuselage centre line
    const ahead = 26, up = 3;
    Cartesian3.fromElements(Math.sin(hdg) * ahead, Math.cos(hdg) * ahead, up + Math.tan(pitch) * ahead, off);
    Matrix4.multiplyByPoint(enu, off, dest);
    cam.setView({ destination: dest, orientation: { heading: hdg, pitch: pitch - CMath.toRadians(4), roll: 0 } });
    $('cockpit-hud').textContent = `${(v.flight || '').trim() || 'Aircraft'} · ${v.onGround ? 'on ground' : `${Math.round(v.alt ?? 0).toLocaleString()} m`} · ${Math.round(v.gs ?? 0)} kn · heading ${Math.round(v.track ?? 0)}°`;
  });
  if (flight) renderFlight();
}
function exitCockpit() {
  if (!cockpit) return;
  cockpit.remove?.();
  if (cockpit.it.label) cockpit.it.label.show = true;
  scene.screenSpaceCameraController.enableInputs = true;
  viewer.camera.setView(cockpit.saved);
  cockpit = null;
  $('cockpit').hidden = true;
  if (flight) renderFlight();
}
$('cockpit-exit').onclick = exitCockpit;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') exitCockpit(); });

/* ======================= selection hook (from app.js) ======================= */
window.onVehicleSelect = (it) => {
  window.__sel = it;
  closeBoard();
  if (!it) { clearTrip(); clearFlight(); return; }
  const d = it.data ?? {};
  if (d.kind === 'Aircraft') { clearTrip(); showFlight(it); }
  // trip + stops: HSL timetable in Helsinki, Transitous in the Transitous cities (Tallinn: its own stop boards)
  else if (TRANSIT.has(d.mode) && (TRANSITOUS ? d.predicted || d.trip : String(d.id).includes('/') && (!window.CITY || window.CITY.id === 'helsinki'))) { clearFlight(); showTrip(it); }
  else { clearTrip(); clearFlight(); }
};

if (!window.CITY || window.CITY.id === 'helsinki' || TRANSITOUS) loadStops(); // HSL timetable or Transitous; windowed (see updateNearStops): only nearby bus/tram stops exist at a time
