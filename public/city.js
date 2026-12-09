/* global Cesium */
// City works and air quality (server/city.js):
//   Construction sites      area rentals (building sites, scaffolding, cranes) + temporary traffic arrangements
//   Street & utility digs   excavation notices, coloured by what's being dug (water, district heat, power, telecom…)
//   Underground plans       underground detailed plans in force / pending
//   Air quality (model)     FMI-ENFUSER ~20 m air-quality index, current hour, draped on the ground
//   Air quality stations    HSY/FMI measuring stations: AQI, PM2.5, PM10, NO2, O3
const { Cartesian3, Color, NearFarScalar, DistanceDisplayCondition, LabelStyle, VerticalOrigin, Cartesian2 } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fiDate = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });

const CATS = {
  water: ['Water & sewer', '#3fa7f5'], heat: ['District heating / cooling', '#ff6b4a'], power: ['Electricity & lighting', '#f7d038'],
  telecom: ['Telecom & fibre', '#b47cff'], gas: ['Gas', '#ff9ed2'], tram: ['Tramway', '#4fd1c5'], street: ['Street & park works', '#c2c9cf'],
  building: ['Building site', '#f0a33c'], traffic: ['Temporary traffic arrangement', '#e86f8a'], other: ['Other works', '#8fa0a8'],
};
const catOf = (w) => (w.kind === 'traffic' ? 'traffic' : CATS[w.cat] ? w.cat : 'other');
const KIND = { dig: 'Street / utility dig', site: 'Construction site', traffic: 'Temporary traffic arrangement' };

/* ---------- layer plumbing (same pattern as intel.js) ---------- */
const layers = [];
let liveHidden = false;
function makeLayer(label, color, note, build) {
  const l = { label, color, note, on: false, built: false, building: null, prims: [], li: null, build };
  l.apply = () => { for (const p of l.prims) p.show = l.on && !liveHidden; l.onShow?.(l.on && !liveHidden); };
  l.toggle = () => {
    l.on = !l.on; l.li?.classList.toggle('off', !l.on);
    if (l.on && !l.built && !l.building) l.load();
    l.apply();
  };
  // the server may still be fetching right after a restart: retry while the layer stays on
  l.load = () => {
    l.building = l.build(l).then(() => { l.built = true; })
      .catch((e) => { console.warn(label, e.message ?? e); l.setNote('loading…'); setTimeout(() => { if (l.on && !l.built && !l.building) l.load(); }, 20_000); })
      .finally(() => { l.building = null; l.apply(); });
  };
  l.setNote = (n) => { l.note = n; if (l.li) l.li.querySelector('.n').textContent = n; };
  layers.push(l);
  return l;
}
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; for (const l of layers) l.apply(); };

function card(kind, title, rows, extraHtml = '') {
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(kind)}</h2><h3>${esc(title)}</h3><dl>${rows
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${extraHtml}`;
}

/* ---------- draped polygons: one GroundPrimitive per layer, colour per instance ---------- */
function hierarchy(rings) {
  const pos = (r) => Cartesian3.fromDegreesArray(r.flat());
  return new Cesium.PolygonHierarchy(pos(rings[0]), rings.slice(1).map((h) => new Cesium.PolygonHierarchy(pos(h))));
}
function drape(items, colorFor, alphaFor) {
  const fills = [], edges = [];
  for (const it of items) {
    const c = Color.fromCssColorString(colorFor(it));
    for (const rings of it.polys) {
      if (!rings?.[0] || rings[0].length < 4) continue;
      const id = { poi: { type: 'city', id: it.id } };
      fills.push(new Cesium.GeometryInstance({
        geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(rings) }), id,
        attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(c.withAlpha(alphaFor(it))) },
      }));
      edges.push(new Cesium.GeometryInstance({
        geometry: new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(rings[0].flat()), width: 2 }), id,
        attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(c.withAlpha(0.9)) },
      }));
    }
  }
  const out = [];
  if (fills.length) out.push(scene.primitives.add(new Cesium.GroundPrimitive({
    geometryInstances: fills, classificationType: Cesium.ClassificationType.TERRAIN, asynchronous: true,
    appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }), show: false,
  })));
  if (edges.length) out.push(scene.primitives.add(new Cesium.GroundPolylinePrimitive({
    geometryInstances: edges, classificationType: Cesium.ClassificationType.TERRAIN, asynchronous: true,
    appearance: new Cesium.PolylineColorAppearance(), show: false,
  })));
  return out;
}
// From a distance small digs vanish, so each work also gets a dot that only shows beyond ~1.2 km.
function centroid(polys) {
  let x = 0, y = 0, n = 0;
  for (const rings of polys) for (const [lon, lat] of rings[0] ?? []) { x += lon; y += lat; n++; }
  return n ? [x / n, y / n] : null;
}
// Dots are billboards, not points: only billboards can sit on the terrain (see GROUND_PIN in app.js).
const dotImgs = new Map();
function dotImg(color, size) {
  const k = `${color}|${size}`;
  if (!dotImgs.has(k)) {
    const c = document.createElement('canvas'), r = size / 2;
    c.width = c.height = size * 2;
    const g = c.getContext('2d');
    g.scale(2, 2);
    g.fillStyle = 'rgba(0,0,0,0.65)'; g.beginPath(); g.arc(r, r, r, 0, Math.PI * 2); g.fill();
    g.fillStyle = color; g.beginPath(); g.arc(r, r, r - 1.5, 0, Math.PI * 2); g.fill();
    dotImgs.set(k, c);
  }
  return dotImgs.get(k);
}
function dots(items, colorFor) {
  const bb = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
  bb.show = false;
  for (const it of items) {
    const c = centroid(it.polys);
    if (!c) continue;
    bb.add({ position: Cartesian3.fromDegrees(c[0], c[1], 4), image: dotImg(colorFor(it), 8), width: 8, height: 8,
      color: Color.WHITE.withAlpha(it.upcoming ? 0.5 : 1), id: { poi: { type: 'city', id: it.id } },
      distanceDisplayCondition: new DistanceDisplayCondition(1200, 60_000), scaleByDistance: new NearFarScalar(1500, 1.1, 40_000, 0.55),
      ...window.GROUND_PIN });
  }
  return bb;
}

/* ======================= works ======================= */
const byId = new Map();
let worksReq = null;
const getWorks = () => (worksReq ??= fetch('api/works').then((r) => r.json()).then((d) => {
  if (!d.at) throw new Error('works not loaded yet');
  for (const w of d.list) byId.set(w.id, w);
  return d;
}).catch((e) => { worksReq = null; throw e; }));
// permits change daily: drop the drawn areas every 3 h and redraw the layers that are on
setInterval(() => {
  worksReq = null;
  for (const l of [sites, digs]) {
    if (!l.built) continue;
    for (const p of l.prims) scene.primitives.remove(p);
    l.prims = []; l.built = false;
    if (l.on) l.load();
  }
}, 3 * 3600e3);

const colorOfWork = (w) => CATS[catOf(w)][1];
const alphaOfWork = (w) => (w.upcoming ? 0.12 : 0.32);
async function buildWorks(l, kinds) {
  const { list } = await getWorks();
  const mine = list.filter((w) => kinds.includes(w.kind));
  l.prims.push(...drape(mine, colorOfWork, alphaOfWork), dots(mine, colorOfWork));
  const running = mine.filter((w) => !w.upcoming).length;
  l.setNote(`${running}${mine.length > running ? ` +${mine.length - running}` : ''}`);
}
const sites = makeLayer('Construction sites', CATS.building[1], '', (l) => buildWorks(l, ['site', 'traffic']));
const digs = makeLayer('Street & utility digs', CATS.water[1], '', (l) => buildWorks(l, ['dig']));

function showWork(w) {
  const status = w.upcoming ? `Starts ${fiDate(w.start)}` : 'Running';
  const legend = w.kind === 'dig'
    ? `<div class="city-legend">${['water', 'heat', 'power', 'telecom', 'gas', 'tram', 'street', 'building', 'other'].map((k) => `<span><i style="background:${CATS[k][1]}"></i>${esc(CATS[k][0])}</span>`).join('')}</div>` : '';
  card(KIND[w.kind] ?? 'Works', w.address || w.title || 'Works area', [
    ['Type', CATS[catOf(w)][0]], ['Purpose (fi)', w.title], ['District', w.district?.replace(/^\d+\s+/, '').toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase())],
    ['Status', status], ['From', fiDate(w.start)], ['Until', fiDate(w.end)], ['Street usable', w.usable && w.usable !== w.end ? fiDate(w.usable) : null],
    ['Contractor', w.by], ['Permit', w.permit],
  ], `${legend}<div class="muted fl-note">City of Helsinki public-area permits (Allu), updated daily. The purpose is the permit's own Finnish text; the type is read from it and can be wrong.</div>`);
}

/* ======================= underground plans ======================= */
const ugById = new Map();
const underground = makeLayer('Underground plans', '#9b7bd6', '', async (l) => {
  const { at, list } = await (await fetch('api/underground')).json();
  if (!at) throw new Error('underground plans not loaded yet');
  for (const p of list) ugById.set(p.id, p);
  l.prims.push(...drape(list, (p) => (p.state === 'pending' ? '#d27bd6' : '#9b7bd6'), (p) => (p.state === 'pending' ? 0.18 : 0.26)));
  // The plan map itself, with each space's code and allowed levels, e.g. "maph (-27.0 - +10.0)".
  // Recoloured light by the server; only fetched from street-block zoom (tile level 14, ~600 m) inward.
  l.map = viewer.imageryLayers.addImageryProvider(new Cesium.WebMapServiceImageryProvider({
    url: 'api/ugplan', layers: 'underground', parameters: { format: 'image/png', transparent: true },
    rectangle: Cesium.Rectangle.fromDegrees(24.78, 60.13, 25.27, 60.30), minimumLevel: 14, maximumLevel: 19,
    credit: 'City of Helsinki combined detailed plan, underground (CC BY 4.0)',
  }));
  l.map.show = l.on && !liveHidden;
  l.setNote(`${list.length} · zoom in for levels`);
});
underground.onShow = (v) => { if (underground.map) underground.map.show = v; };
function showUnderground(p) {
  card('Underground plan', `Plan ${p.plan ?? ''}`, [
    ['Status', p.state === 'pending' ? 'Pending (in preparation)' : 'In force'], ['Approved', fiDate(p.approved)], ['In force since', fiDate(p.inForce)],
    ['Area', p.area ? `${p.area.toLocaleString('en-GB')} m²` : null], ['Height system', p.heightSystem],
  ], `<p class="ug-depth"><b>Depth:</b> zoom in to street level and the plan map appears on the ground, with each space's code and its allowed levels in metres above sea level, e.g. <i>maph (−27.0 – +10.0)</i> is a space from 27 m below sea level up to 10 m above it. Streets in central Helsinki are roughly 5–30 m above sea level, so subtract that to get the depth below the street.</p>
     <p>Full plan document: look up plan <b>${esc(p.plan ?? '')}</b> in the <a href="https://kartta.hel.fi/" target="_blank" rel="noopener noreferrer">city map service</a> (Asemakaava layers), or via the city's <a href="https://www.hel.fi/fi/kaupunkiymparisto-ja-liikenne/tontit-ja-rakentamisen-luvat/kaavat-kartat-ja-avustukset-rakentamiseen/kaavat-ja-kartat-rakentajalle" target="_blank" rel="noopener noreferrer">plans page</a> (Finnish).</p>
     <div class="muted fl-note">Detailed plans that zone space below ground: metro and rail tunnels, parking caverns, utility tunnels, shelters, technical spaces. They show planned space, not the built tunnels themselves; pipe and cable networks are not open data. Older plans use the old NN height system; it differs from today's N2000 by well under a metre. Source: City of Helsinki.</div>`);
}

/* ======================= air quality model (ENFUSER) ======================= */
const AQI_WORDS = ['', 'Good', 'Satisfactory', 'Fair', 'Poor', 'Very poor'];
const AQI_COLORS = ['', '#40c478', '#c4d640', '#f5c442', '#f08038', '#d63c60'];
const aqiWord = (v) => (v == null ? null : AQI_WORDS[Math.min(5, Math.max(1, Math.round(v)))]);
const legendEl = document.createElement('div');
legendEl.className = 'aq-legend';
legendEl.hidden = true;
document.body.appendChild(legendEl);
let gridLayer = null, gridMeta = null;
async function loadGrid() {
  gridMeta = await (await fetch('api/airq/grid')).json();
  if (!gridMeta) throw new Error('air-quality grid not ready yet');
  const { west, south, east, north } = gridMeta.bbox;
  const provider = await Cesium.SingleTileImageryProvider.fromUrl(`api/airq/grid.png?t=${encodeURIComponent(gridMeta.time + gridMeta.origin)}`, {
    rectangle: Cesium.Rectangle.fromDegrees(west, south, east, north), credit: 'FMI-ENFUSER air quality model (CC BY 4.0)',
  });
  const next = viewer.imageryLayers.addImageryProvider(provider);
  next.show = airModel.on && !liveHidden;
  if (gridLayer) viewer.imageryLayers.remove(gridLayer);
  gridLayer = next;
  airModel.setNote(`AQI ${gridMeta.mean} · ${hhmm(gridMeta.time)}`);
  legendEl.innerHTML = `<b>Air quality index</b> · ${esc(hhmm(gridMeta.time))} · 20 m model<div>${[1, 2, 3, 4, 5].map((i) => `<span><i style="background:${AQI_COLORS[i]}"></i>${AQI_WORDS[i]}</span>`).join('')}</div>`
    + `<div class="muted">Now: ${gridMeta.min}–${gridMeta.max}, mostly ${esc(aqiWord(gridMeta.mean)?.toLowerCase())}</div>`;
}
const airModel = makeLayer('Air quality (20 m model)', '#c4d640', '', async () => { await loadGrid(); });
airModel.onShow = (v) => { if (gridLayer) gridLayer.show = v; legendEl.hidden = !v; };
setInterval(() => { if (airModel.built) loadGrid().then(() => airModel.apply()).catch((e) => console.warn('air grid', e)); }, 30 * 60_000);

/* ======================= air quality stations ======================= */
const stById = new Map();
const airStations = makeLayer('Air quality stations', '#40c478', '', async (l) => {
  const pts = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
  const labels = scene.primitives.add(new Cesium.LabelCollection({ scene }));
  pts.show = labels.show = false;
  l.prims.push(pts, labels);
  l.pts = pts; l.labels = labels;
  await loadStations(l);
});
async function loadStations(l) {
  const { at, list } = await (await fetch('api/airq/stations')).json();
  if (!at) throw new Error('air stations not loaded yet');
  l.pts.removeAll(); l.labels.removeAll();
  for (const s of list) {
    const id = `aq:${s.name}`;
    stById.set(id, s);
    const color = AQI_COLORS[Math.min(5, Math.max(1, Math.round(s.aqi ?? 1)))];
    const pos = Cartesian3.fromDegrees(s.lon, s.lat, 5);
    l.pts.add({ position: pos, image: dotImg(color, 16), width: 16, height: 16,
      id: { poi: { type: 'city', id } }, scaleByDistance: new NearFarScalar(1000, 1.2, 40_000, 0.7), ...window.GROUND_PIN });
    l.labels.add({ position: pos, text: s.name.replace(/^(Helsinki|Espoo|Vantaa) /, ''), font: '12px "IBM Plex Mono", monospace',
      fillColor: Color.fromCssColorString('#cfe2e0'), outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
      pixelOffset: new Cartesian2(0, -12), verticalOrigin: VerticalOrigin.BOTTOM, distanceDisplayCondition: new DistanceDisplayCondition(0, 9000),
      ...window.GROUND_PIN });
  }
  const worst = list.reduce((m, s) => Math.max(m, s.aqi ?? 0), 0);
  l.setNote(list.length ? `${list.length} · worst ${aqiWord(worst)?.toLowerCase()}` : 'none');
}
setInterval(() => { if (airStations.built) loadStations(airStations).then(() => airStations.apply()).catch((e) => console.warn('air stations', e)); }, 20 * 60_000);
function showStation(s) {
  const f = (v, u) => (v == null ? null : `${v} ${u}`);
  card('Air quality station', s.name, [
    ['Index', s.aqi != null ? `${s.aqi} · ${aqiWord(s.aqi)}` : null], ['PM2.5', f(s.pm25, 'µg/m³')], ['PM10', f(s.pm10, 'µg/m³')],
    ['NO₂', f(s.no2, 'µg/m³')], ['O₃', f(s.o3, 'µg/m³')], ['Measured', s.t ? `${hhmm(s.t)} (hourly mean)` : null],
  ], '<div class="muted fl-note">HSY / FMI air-quality network. Index 1 good … 5 very poor. Not every station measures every pollutant.</div>');
}

/* ---------- picks: pois.js forwards anything it doesn't know to onIntelPick ---------- */
function onCityPick(poi) {
  const w = byId.get(poi.id);
  if (w) return showWork(w);
  const u = ugById.get(poi.id);
  if (u) return showUnderground(u);
  const s = stById.get(poi.id);
  if (s) return showStation(s);
}

/* ---------- sensor-list rows ---------- */
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length || !window.onIntelPick) return;
  clearInterval(waitList);
  const prevPick = window.onIntelPick;
  window.onIntelPick = (poi) => (poi?.type === 'city' ? onCityPick(poi) : prevPick(poi));
  for (const l of layers) {
    const li = document.createElement('li');
    li.className = 'off';
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${esc(l.label)}<span class="n">${esc(l.note)}</span>`;
    li.onclick = l.toggle;
    l.li = li;
    ul.appendChild(li);
  }
}, 300);
