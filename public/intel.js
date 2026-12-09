/* global Cesium, satellite */
// Intel overlays: satellites (live orbits), shipwrecks + fortifications (Finnish Heritage
// Agency register), FMI lightning, iNaturalist wildlife sightings.
const { Cartesian2, Cartesian3, Color, NearFarScalar, DistanceDisplayCondition, VerticalOrigin, Math: CMath } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https:\/\//i.test(u ?? '') ? u : null);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });
const ago = (t) => { const m = Math.round((Date.now() - Date.parse(t)) / 60_000); return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const HEL = { ...(window.CITY?.center ?? { lat: 60.1699, lon: 24.9384 }), h: 0.02 }; // observer for "overhead" (km)

/* ---------- icons ---------- */
function icon(draw, size = 22) {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2); g.lineWidth = 1.6;
  draw(g, size);
  return c;
}
const COLORS = { sat: '#c6a8ff', wreck: '#6fb7d9', fort: '#c9b768', wild: '#7bd88f', bolt: '#fff27a' };
const ICONS = {
  wreck: icon((g, s) => { // diamond with a keel line
    g.strokeStyle = COLORS.wreck; g.fillStyle = 'rgba(7,15,18,0.85)';
    g.beginPath(); g.moveTo(s / 2, 2); g.lineTo(s - 2, s / 2); g.lineTo(s / 2, s - 2); g.lineTo(2, s / 2); g.closePath(); g.fill(); g.stroke();
    g.beginPath(); g.moveTo(6, s / 2 + 2); g.quadraticCurveTo(s / 2, s - 5, s - 6, s / 2 + 2); g.stroke();
  }),
  fort: icon((g, s) => { // square with crenellations
    g.strokeStyle = COLORS.fort; g.fillStyle = 'rgba(7,15,18,0.85)';
    g.fillRect(4, 6, s - 8, s - 10); g.strokeRect(4, 6, s - 8, s - 10);
    g.fillStyle = COLORS.fort;
    for (let x = 4; x < s - 6; x += 5) g.fillRect(x, 3, 3, 3);
  }),
  wild: icon((g, s) => { // ring with dot
    g.strokeStyle = COLORS.wild; g.fillStyle = 'rgba(7,15,18,0.85)';
    g.beginPath(); g.arc(s / 2, s / 2, s / 2 - 3, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = COLORS.wild; g.beginPath(); g.arc(s / 2, s / 2, 2.5, 0, Math.PI * 2); g.fill();
  }, 18),
};

/* ---------- layer plumbing ---------- */
const layers = {};
function makeLayer(key, label, color, visible, extra = {}) {
  layers[key] = { key, label, color, visible, n: '', li: null, prims: [], ...extra };
  return layers[key];
}
let liveHidden = false;
const applyVis = () => { for (const l of Object.values(layers)) for (const p of l.prims) p.show = l.visible && !liveHidden; };
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; applyVis(); if (h) clearSelection(); };
const setCount = (l, n) => { l.n = n; if (l.li) l.li.querySelector('.n').textContent = n; };
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length) return;
  clearInterval(waitList);
  for (const l of Object.values(layers)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${esc(l.label)}<span class="n">${esc(l.n)}</span>`;
    li.classList.toggle('off', !l.visible);
    li.onclick = () => { l.visible = !l.visible; li.classList.toggle('off', !l.visible); applyVis(); l.onToggle?.(l.visible); };
    l.li = li;
    ul.appendChild(li);
  }
}, 300);

function card(kind, title, rows, extraHtml = '') {
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(kind)}</h2><h3>${esc(title)}</h3><dl>${rows
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${extraHtml}`;
}

/* ======================= satellites ======================= */
const sats = makeLayer('sats', 'Satellites', COLORS.sat, true, {
  points: scene.primitives.add(new Cesium.PointPrimitiveCollection()),
  labels: scene.primitives.add(new Cesium.LabelCollection()),
  list: [], overhead: 0,
});
sats.prims.push(sats.points, sats.labels);
let satLib = null;
const loadSatLib = () => satLib ??= new Promise((ok, fail) => {
  const s = document.createElement('script');
  Object.assign(s, { src: 'https://cdn.jsdelivr.net/npm/satellite.js@4.1.4/dist/satellite.min.js',
    integrity: 'sha384-iXS/X3cyp9vK+HE7+wcEFAdSTXLG+BWR5UnM6H2qvwYGcFvTodbPuUQ78FM3EC1e', crossOrigin: 'anonymous',
    onload: () => ok(window.satellite), onerror: () => fail(new Error('satellite.js failed to load')) });
  document.head.appendChild(s);
});
const observer = { longitude: CMath.toRadians(HEL.lon), latitude: CMath.toRadians(HEL.lat), height: HEL.h };
// docked craft and modules share the station's position, so only the station itself is labelled
const MAIN_STATIONS = /^(ISS \(ZARYA\)|CSS \(TIANHE\))$/;
const satColor = Color.fromCssColorString(COLORS.sat), satHot = Color.fromCssColorString('#f2b544');

function propagate(rec, date) {
  const pv = satellite.propagate(rec, date);
  if (!pv.position) return null;
  const gmst = satellite.gstime(date);
  const geo = satellite.eciToGeodetic(pv.position, gmst);
  const look = satellite.ecfToLookAngles(observer, satellite.eciToEcf(pv.position, gmst));
  const v = pv.velocity;
  return { lon: geo.longitude, lat: geo.latitude, alt: geo.height, el: CMath.toDegrees(look.elevation), az: CMath.toDegrees(look.azimuth),
    speed: v ? Math.hypot(v.x, v.y, v.z) : null };
}
async function loadSats() {
  try {
    await loadSatLib();
    const tles = await (await fetch('api/satellites')).json();
    sats.points.removeAll(); sats.labels.removeAll();
    sats.list = tles.map((t) => {
      const rec = satellite.twoline2satrec(t.l1, t.l2);
      const s = { ...t, rec, state: null };
      s.point = sats.points.add({ pixelSize: t.group === 'stations' ? 7 : 4, color: satColor, outlineColor: Color.BLACK, outlineWidth: 1, id: { poi: { type: 'sat', id: t.id } } });
      s.label = sats.labels.add({ text: t.name, font: '11px "IBM Plex Mono", monospace', fillColor: satColor, outlineColor: Color.BLACK, outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(8, -6), horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        show: MAIN_STATIONS.test(t.name) });
      return s;
    }).filter((s) => !s.rec.error);
    stepSats();
  } catch (e) { console.warn('satellites', e); }
}
function stepSats() {
  if (!sats.list.length) return;
  const now = new Date();
  let overhead = 0;
  for (const s of sats.list) {
    const st = propagate(s.rec, now);
    s.state = st;
    if (!st) { s.point.show = false; s.label.show = false; continue; }
    const p = Cartesian3.fromRadians(st.lon, st.lat, st.alt * 1000);
    s.point.position = p; s.label.position = p;
    const up = st.el > 10;
    if (up) overhead++;
    s.point.color = up ? satHot : satColor;
    s.label.show = MAIN_STATIONS.test(s.name) || (up && s.group !== 'stations') || selected?.id === s.id;
    s.label.fillColor = up ? satHot : satColor;
  }
  sats.overhead = overhead;
  setCount(sats, `${overhead} overhead`);
  if (selected?.type === 'sat') renderSatCard();
}
setInterval(stepSats, 1000);

let selected = null; // { type, id, ents[] }
function clearSelection() {
  if (!selected) return;
  for (const e of selected.ents ?? []) viewer.entities.remove(e);
  selected = null;
}
function selectSat(id) {
  clearSelection();
  const s = sats.list.find((x) => x.id === id);
  if (!s) return;
  selected = { type: 'sat', id, ents: [] };
  // next ~1.6 orbits as a line in space
  const period = (2 * Math.PI) / s.rec.no; // minutes
  const pts = [];
  for (let m = 0; m <= period * 1.6; m += 1) {
    const st = propagate(s.rec, new Date(Date.now() + m * 60_000));
    if (st) pts.push(Cartesian3.fromRadians(st.lon, st.lat, st.alt * 1000));
  }
  selected.ents.push(viewer.entities.add({ polyline: { positions: pts, width: 1.5, arcType: Cesium.ArcType.NONE,
    material: new Cesium.PolylineDashMaterialProperty({ color: satHot.withAlpha(0.8), dashLength: 12 }) } }));
  renderSatCard();
}
function renderSatCard() {
  const s = sats.list.find((x) => x.id === selected.id), st = s?.state;
  if (!st) return;
  card('Satellite', s.name, [
    ['NORAD id', s.id], ['Altitude', `${Math.round(st.alt).toLocaleString('en-GB')} km`],
    ['Speed', st.speed ? `${st.speed.toFixed(2)} km/s` : null], ['Period', `${Math.round((2 * Math.PI) / s.rec.no)} min`],
    [`From ${window.CITY?.name ?? 'Helsinki'}`, st.el > 0 ? `above horizon, ${Math.round(st.el)}° up, bearing ${Math.round((st.az + 360) % 360)}°` : `below horizon (${Math.round(st.el)}°)`],
  ], `<button class="btn fl-btn" id="sat-fly">View from orbit</button><div class="muted fl-note">Orbit: CelesTrak element sets, propagated in your browser (SGP4). Dashed line = next 1.6 orbits.</div>`);
  $('sat-fly').onclick = () => viewer.camera.flyTo({
    destination: Cartesian3.fromRadians(st.lon, st.lat, st.alt * 1000 + 1_800_000), duration: 2,
  });
}

/* ======================= heritage: wrecks + fortifications ======================= */
const FI = { // register vocabulary → English
  'hylyt (puu)': 'wooden wreck', 'hylyt (metalli)': 'metal wreck', 'hylyt (ei määritelty)': 'wreck (unspecified)', 'alusten hylyt': 'shipwrecks',
  taistelukaivannot: 'battle trenches', tykkiasemat: 'gun positions', linnoitukset: 'fortress', 'puolustusvarustukset': 'defensive works',
  vallit: 'ramparts', luolat: 'caves / shelters', kasarmit: 'barracks', 'ei määritelty': 'unspecified', varustukset: 'fortifications',
  historiallinen: 'historical', esihistoriallinen: 'prehistoric', ajoittamaton: 'undated', moniperiodinen: 'multi-period',
  keskiaikainen: 'medieval', 'uusi aika': 'early modern', 'ensimmäinen maailmansota': 'First World War', 'toinen maailmansota': 'Second World War',
};
const en = (t) => (t ? FI[t.toLowerCase()] ?? t : null);
const wrecks = makeLayer('wrecks', 'Shipwrecks', COLORS.wreck, false, { bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), items: [] });
const forts = makeLayer('forts', 'Fortifications', COLORS.fort, false, { bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), items: [] });
wrecks.prims.push(wrecks.bb); forts.prims.push(forts.bb);
// Finnish Heritage Agency register: Finland only, so no rows in other cities
const HAS_HERITAGE = !window.CITY || window.CITY.id === 'helsinki';
if (!HAS_HERITAGE) { delete layers.wrecks; delete layers.forts; }
const heritage = new Map();
async function loadHeritage() {
  if (!HAS_HERITAGE) return;
  try {
    const { wrecks: w, forts: f } = await (await fetch('api/heritage')).json();
    for (const [layer, list, img] of [[wrecks, w, ICONS.wreck], [forts, f, ICONS.fort]]) {
      layer.bb.removeAll(); layer.items = [];
      for (const x of list) {
        heritage.set(x.id, x);
        const b = layer.bb.add({
          image: img, width: 20, height: 20, position: Cartesian3.fromDegrees(x.lon, x.lat, 3),
          verticalOrigin: VerticalOrigin.CENTER, id: { poi: { type: 'heritage', id: x.id } },
          distanceDisplayCondition: new DistanceDisplayCondition(0, 40_000), scaleByDistance: new NearFarScalar(500, 1.1, 30_000, 0.6),
          ...window.GROUND_PIN, // on the terrain (water surface for wrecks), hidden when out of sight
        });
        layer.items.push({ b, lat: x.lat, lon: x.lon, fixed: x.underwater, h: null, ecef: Cartesian3.fromDegrees(x.lon, x.lat, 0) });
      }
      setCount(layer, list.length);
    }
    applyVis();
  } catch (e) { console.warn('heritage', e); }
}
function showHeritage(id) {
  const x = heritage.get(id);
  if (!x) return;
  const url = safeUrl(x.url);
  card(/hyl/i.test(x.group ?? '') ? 'Shipwreck' : 'Fortification', x.name || 'Unnamed site', [
    ['Type', en(x.kind)], ['Dating', en(x.dating)], ['Underwater', x.underwater ? 'yes' : null], ['Municipality', x.municipality], ['Register id', x.id],
  ], `${url ? `<p><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open in the heritage register</a></p>` : ''}<div class="muted fl-note">Finnish Heritage Agency, protected ancient monuments register (CC BY 4.0).</div>`);
}

/* ======================= lightning ======================= */
const bolts = makeLayer('bolts', 'Lightning (60 min)', COLORS.bolt, true, { points: scene.primitives.add(new Cesium.PointPrimitiveCollection()) });
bolts.prims.push(bolts.points);
async function loadLightning() {
  try {
    const list = await (await fetch('api/lightning')).json();
    bolts.points.removeAll();
    for (const s of list) {
      const age = (Date.now() - Date.parse(s.t)) / 3600e3; // 0..1 h
      const c = Color.fromCssColorString(age < 0.1 ? '#ffffff' : age < 0.35 ? '#fff27a' : age < 0.7 ? '#ffb347' : '#ff7a45').withAlpha(1 - age * 0.6);
      bolts.points.add({ position: Cartesian3.fromDegrees(s.lon, s.lat, window.groundAt(s.lon, s.lat) + 5), pixelSize: s.cloud ? 4 : 7, color: c,
        outlineColor: Color.BLACK.withAlpha(0.6), outlineWidth: 1,
        id: { poi: { type: 'bolt', s } } });
    }
    setCount(bolts, list.length ? `${list.length} strikes` : 'none');
    applyVis();
  } catch (e) { console.warn('lightning', e); }
}

/* ======================= wildlife ======================= */
const wild = makeLayer('wild', 'Wildlife (48 h)', COLORS.wild, false, { bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), items: [], byId: new Map() });
wild.prims.push(wild.bb);
async function loadWildlife() {
  try {
    const list = await (await fetch('api/wildlife')).json();
    wild.bb.removeAll(); wild.items = []; wild.byId = new Map(list.map((o) => [String(o.id), o]));
    for (const o of list) {
      const b = wild.bb.add({ image: ICONS.wild, width: 16, height: 16, position: Cartesian3.fromDegrees(o.lon, o.lat, 3),
        verticalOrigin: VerticalOrigin.CENTER, id: { poi: { type: 'wild', id: String(o.id) } },
        distanceDisplayCondition: new DistanceDisplayCondition(0, 30_000), ...window.GROUND_PIN });
      wild.items.push({ b, lat: o.lat, lon: o.lon, h: null, ecef: Cartesian3.fromDegrees(o.lon, o.lat, 0) });
    }
    setCount(wild, list.length);
    applyVis();
  } catch (e) { console.warn('wildlife', e); }
}
function showWild(id) {
  const o = wild.byId.get(id);
  if (!o) return;
  const photo = safeUrl(o.photo), url = safeUrl(o.url);
  card('Wildlife sighting', o.name, [['Species', o.sci], ['Group', o.group], ['Seen', o.t ? `${hhmm(o.t)} · ${ago(o.t)}` : null]],
    `${photo ? `<img class="intel-photo" src="${esc(photo)}" alt="${esc(o.name)}" loading="lazy" />` : ''}
     ${url ? `<p><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Observation on iNaturalist</a></p>` : ''}
     <div class="muted fl-note">iNaturalist community observation${o.license ? ` · photo ${esc(o.license.toUpperCase())}` : ''}. Locations of sensitive species are hidden by iNaturalist.</div>`);
}

/* ---------- picks (forwarded by pois.js) ---------- */
window.onIntelPick = (poi) => {
  if (poi.type === 'sat') selectSat(poi.id);
  else { clearSelection(); if (poi.type === 'heritage') showHeritage(poi.id); else if (poi.type === 'wild') showWild(poi.id);
    else if (poi.type === 'bolt') card('Lightning', poi.s.cloud ? 'Cloud flash' : 'Ground strike', [['Time', `${hhmm(poi.s.t)} · ${ago(poi.s.t)}`], ['Peak current', poi.s.kA != null ? `${poi.s.kA} kA` : null]], '<div class="muted fl-note">FMI lightning location network.</div>'); }
};
const prevVehicleSelect = window.onVehicleSelect;
window.onVehicleSelect = (it) => { if (it) clearSelection(); prevVehicleSelect?.(it); };

loadSats(); setInterval(loadSats, 6 * 3600e3);
loadHeritage();
loadLightning(); setInterval(loadLightning, 2 * 60_000);
loadWildlife(); setInterval(loadWildlife, 15 * 60_000);
