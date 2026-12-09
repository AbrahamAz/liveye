/* global Cesium */
// Layers for the cities outside Helsinki (server/extras.js):
//   Bikes & scooters   shared bikes, e-scooters, cargo bikes, car-sharing (Transitous rentals); stations with
//                      their available count, free-floating vehicles as small dots near the camera
//   Disruptions        Oslo (Entur) and Stockholm (SL): pins at the affected stops, the full list on turning it on
//   Road cameras       Sweden (Trafikverket): the latest still from each traffic camera
//   Road works & incidents  Sweden (Trafikverket): roadworks, accidents, closures, ferries
//   Air quality        modelled (Open-Meteo / CAMS), European AQI on a 4 × 4 grid
// Places (sights, food, hotels, health) come through places.js with OpenStreetMap data.
const { Cartesian3, DistanceDisplayCondition, NearFarScalar } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? '') ? u : null);
const TZ = window.CITY?.tz ?? 'Europe/Helsinki';
const when = (t) => (t ? new Date(t).toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null);
const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); };

const imgs = new Map();
function dot(color, glyph = '', size = 18, ring = true) {
  const k = `${color}|${glyph}|${size}|${ring}`;
  if (imgs.has(k)) return imgs.get(k);
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.beginPath(); g.arc(size / 2, size / 2, size / 2 - 1.5, 0, Math.PI * 2);
  if (ring) { g.fillStyle = 'rgba(7,15,18,0.88)'; g.fill(); g.strokeStyle = color; g.lineWidth = 1.6; g.stroke(); } else { g.fillStyle = color; g.fill(); g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 1; g.stroke(); }
  if (glyph) {
    g.fillStyle = ring ? color : '#0b1114'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `700 ${glyph.length > 2 ? 8 : glyph.length > 1 ? 9 : 11}px "IBM Plex Mono", monospace`;
    g.fillText(glyph, size / 2, size / 2 + 1);
  }
  imgs.set(k, c);
  return c;
}
function tri(color, size = 22) {
  const k = `tri|${color}`;
  if (imgs.has(k)) return imgs.get(k);
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.beginPath(); g.moveTo(size / 2, 2); g.lineTo(size - 2, size - 3); g.lineTo(2, size - 3); g.closePath();
  g.fillStyle = 'rgba(7,15,18,0.9)'; g.fill(); g.strokeStyle = color; g.lineWidth = 2; g.stroke();
  g.fillStyle = color; g.font = '700 12px "IBM Plex Mono", monospace'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('!', size / 2, size / 2 + 2);
  imgs.set(k, c);
  return c;
}
function card(kind, title, rows, extraHtml = '') {
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(kind)}</h2><h3>${esc(title)}</h3><dl>${rows.filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${extraHtml}`;
}
const note = (t) => `<div class="muted fl-note">${t}</div>`;

/* ---------- layer plumbing: one row in the sensor list each ---------- */
const layers = [];
function makeLayer(label, color, load, { on = false, every = 0 } = {}) {
  const l = { label, color, on, coll: scene.primitives.add(new Cesium.BillboardCollection({ scene })), li: null, load, data: null, loaded: false };
  l.coll.show = on;
  l.note = (n) => { if (l.li) l.li.querySelector('.n').textContent = n; };
  l.run = () => l.load(l).then(() => { l.loaded = true; }).catch((e) => { console.warn(label, e.message); l.note('loading…'); setTimeout(() => l.on && l.run(), 30_000); });
  if (every) setInterval(() => { if (l.on && l.loaded) l.run(); }, every);
  layers.push(l);
  return l;
}
const add = (l, lon, lat, image, poi, size, far, extra = {}) => l.coll.add({ position: Cartesian3.fromDegrees(lon, lat, 0), image, width: size, height: size,
  id: { poi }, distanceDisplayCondition: new DistanceDisplayCondition(0, far), scaleByDistance: new NearFarScalar(500, 1.1, far, 0.6), ...window.GROUND_PIN, ...extra });

/* ---------- shared mobility ---------- */
const KIND = { bike: ['Bike', '#f7d038', 'b'], cargo: ['Cargo bike', '#f59f45', 'c'], scooter: ['E-scooter', '#45d0c8', 's'], moped: ['Moped', '#7fb3ff', 'm'], car: ['Car-sharing', '#c58cff', 'C'], other: ['Vehicle', '#9aa7b4', 'v'] };
const mob = makeLayer('Bikes & scooters', KIND.bike[1], async (l) => {
  const d = (l.data = await get('api/x/mobility'));
  l.coll.removeAll();
  d.stations.forEach((s, i) => {
    const [label, color] = KIND[d.kinds[s[3]]] ?? KIND.other;
    void label;
    // empty stations (most car-sharing spots at any moment) small and grey, and only up close
    if (s[4] === 0) add(l, s[0], s[1], dot('#6b7580', '', 10, false), { type: 'xstation', i }, 10, 2_500);
    else add(l, s[0], s[1], dot(color, s[4] == null ? KIND[d.kinds[s[3]]]?.[2] ?? 'v' : String(Math.min(99, s[4]))), { type: 'xstation', i }, 18, 6_000);
  });
  d.vehicles.forEach((v, i) => add(l, v[0], v[1], dot((KIND[d.kinds[v[3]]] ?? KIND.other)[1], '', 8, false), { type: 'xveh', i }, 8, 3_000));
  l.note(`${d.stations.length + d.vehicles.length}`);
}, { every: 10 * 60_000 });

/* ---------- disruptions ---------- */
const SEV = (s) => (/severe|7/.test(s ?? '') ? '#e5484d' : '#f0a43a');
const dis = makeLayer('Disruptions', '#f0a43a', async (l) => {
  const d = (l.data = await get('api/x/disruptions'));
  l.coll.removeAll();
  d.list.forEach((x, i) => { for (const [lat, lon] of x.stops) add(l, lon, lat, tri(SEV(x.severity)), { type: 'xdis', i }, 22, 30_000); });
  l.note(String(d.list.length));
}, { every: 5 * 60_000 });
function disCard(x) {
  card(`Disruption · ${x.source}`, x.title ?? 'Disruption', [['Lines', x.lines?.length ? x.lines.join(', ') : null], ['Affects', x.scope], ['From', when(x.from)], ['Until', when(x.to)]],
    `${x.text ? `<p class="muted" style="white-space:pre-line">${esc(x.text)}</p>` : ''}${x.stops?.length ? note(`At ${[...new Set(x.stops.map((s) => s[2]))].slice(0, 8).map(esc).join(', ')}`) : ''}`);
}
function disList(l) {
  const list = l.data?.list ?? [];
  card('Disruptions', `${list.length} active`, [], `<ul class="tr-deps">${list.slice(0, 60).map((x, i) => `<li class="click" data-i="${i}">
    <span class="tr-badge" style="--c:${SEV(x.severity)}">${esc((x.lines ?? []).slice(0, 3).join(' ') || '!')}</span><span class="tr-head">${esc(x.title)}</span></li>`).join('') || '<li class="muted">None reported</li>'}</ul>
    ${note(`${l.data?.list?.[0]?.source ?? ''} · pins mark the stops each one affects`)}`);
  for (const li of $('info-main').querySelectorAll('li.click')) li.onclick = () => disCard(list[Number(li.dataset.i)]);
}

/* ---------- Sweden: Trafikverket road cameras and road situations ---------- */
const cams = makeLayer('Road cameras', '#6cc4ff', async (l) => {
  const d = (l.data = await get('api/x/cams'));
  l.coll.removeAll();
  d.list.forEach((c, i) => add(l, c.lon, c.lat, dot('#6cc4ff', '◉', 18), { type: 'xcam', i }, 18, 40_000));
  l.note(String(d.list.length));
}, { every: 10 * 60_000 });
const ROAD = { MaintenanceWorks: ['#f0a43a', 'W'], ConstructionWorks: ['#f0a43a', 'W'], RoadOrCarriagewayOrLaneManagement: ['#e6c54f', '⇄'], SpeedManagement: ['#e6c54f', 'S'],
  Accident: ['#e5484d', '!'], GeneralObstruction: ['#e5484d', '!'], VehicleObstruction: ['#e5484d', '!'], RoadClosed: ['#e5484d', '×'], TransitInformation: ['#7fb3ff', 'F'], Restriction: ['#e6c54f', 'R'] };
const roadStyle = (x) => ROAD[x.kind] ?? (x.sev >= 4 ? ['#e5484d', '!'] : ['#e6c54f', 'i']);
const roads = makeLayer('Road works & incidents', '#f0a43a', async (l) => {
  const d = (l.data = await get('api/x/roads'));
  l.coll.removeAll();
  if (!l.lines) l.lines = scene.primitives.add(new Cesium.PolylineCollection());
  l.lines.removeAll();
  d.list.forEach((x, i) => {
    const [color, g] = roadStyle(x);
    add(l, x.lon, x.lat, dot(color, g, 18), { type: 'xroad', i }, 18, 30_000);
    if (x.line?.length > 1) l.lines.add({ positions: Cartesian3.fromDegreesArray(x.line.flat()), width: 4, material: Cesium.Material.fromType('Color', { color: Cesium.Color.fromCssColorString(color).withAlpha(0.75) }) });
  });
  l.lines.show = l.on;
  l.note(String(d.list.length));
}, { every: 5 * 60_000 });

/* ---------- modelled air quality ---------- */
const AQI = (v) => (v == null ? '#9aa7b4' : v <= 20 ? '#4fc08d' : v <= 40 ? '#9ccf5a' : v <= 60 ? '#e6c54f' : v <= 80 ? '#f08c3a' : v <= 100 ? '#e5484d' : '#a64ac9');
const AQI_TEXT = (v) => (v == null ? null : `${Math.round(v)} · ${v <= 20 ? 'good' : v <= 40 ? 'fair' : v <= 60 ? 'moderate' : v <= 80 ? 'poor' : v <= 100 ? 'very poor' : 'extremely poor'}`);
const air = makeLayer('Air quality (modelled)', '#4fc08d', async (l) => {
  const d = (l.data = await get('api/x/air'));
  l.coll.removeAll();
  d.points.forEach((p, i) => add(l, p.lon, p.lat, dot(AQI(p.aqi), p.aqi == null ? '?' : String(Math.round(p.aqi)), 26), { type: 'xair', i }, 26, 80_000));
  const vals = d.points.map((p) => p.aqi).filter((v) => v != null);
  l.note(vals.length ? `AQI ${Math.round(Math.min(...vals))}–${Math.round(Math.max(...vals))}` : '—');
}, { every: 30 * 60_000 });

/* ---------- picking ---------- */
function pick(poi) {
  if (poi.type === 'xstation') {
    const d = mob.data, s = d.stations[poi.i], [label] = KIND[d.kinds[s[3]]] ?? KIND.other, url = safeUrl(d.groupUrl[s[2]]);
    card(`${label} station`, s[5] || d.groups[s[2]], [['Operator', d.groups[s[2]]], ['Available now', s[4]], ['Where', s[6]]],
      `${url ? `<p><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Operator website</a></p>` : ''}${note(`Live from the operator's GBFS feed${window.CITY?.id === 'copenhagen' ? '' : ' via Transitous'} · ${when(d.at)}`)}`);
  } else if (poi.type === 'xveh') {
    const d = mob.data, v = d.vehicles[poi.i], [label] = KIND[d.kinds[v[3]]] ?? KIND.other, url = safeUrl(d.groupUrl[v[2]]);
    card(label, d.groups[v[2]], [['Operator', d.groups[v[2]]], ['Type', 'free-floating, available']],
      `${url ? `<p><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Operator website</a></p>` : ''}${note(`Live from the operator's GBFS feed${window.CITY?.id === 'copenhagen' ? '' : ' via Transitous'} · ${when(d.at)}`)}`);
  } else if (poi.type === 'xdis') disCard(dis.data.list[poi.i]);
  else if (poi.type === 'xcam') {
    const c = cams.data.list[poi.i], src = safeUrl(c.photo);
    const fi = cams.data.source === 'Fintraffic', bust = Date.now() >> 16;
    const img = (u, w) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer"><img src="${esc(u)}${u.includes('?') ? '&' : '?'}t=${bust}" alt="Latest still from ${esc(c.name)}" style="width:${w};border-radius:4px;margin-top:6px" loading="lazy"></a>`;
    const photos = (c.photos ?? [src]).map(safeUrl).filter(Boolean);
    card(`Road camera · ${cams.data.source}`, c.name, [['Where', c.where], ['Type', c.kind], ['Photo taken', when(c.photoAt)]],
      `${photos.length > 1 ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px">${photos.slice(0, 6).map((u) => img(u, '100%')).join('')}</div>` : photos.length ? img(photos[0], '100%') : ''}${note(fi ? 'Latest stills from Fintraffic road weather cameras (one per direction), re-shot about every 10 minutes.' : 'Latest still from the Swedish Transport Administration (Trafikverket), refreshed every few minutes.')}`);
  } else if (poi.type === 'xroad') {
    const x = roads.data.list[poi.i];
    const fi = roads.data.source === 'Fintraffic';
    card(`${x.type ?? 'Road'} · ${roads.data.source}`, x.road ?? x.code ?? 'Road situation', [['What', x.code], ['Where', x.where], ['Impact', x.severity], ['From', when(x.from)], ['Until', when(x.to)]],
      `${x.text ? `<p class="muted" style="white-space:pre-line">${esc(x.text)}</p>` : ''}${note(fi ? 'Fintraffic (Digitraffic) traffic messages, in Finnish.' : 'Swedish Transport Administration (Trafikverket) road traffic information, in Swedish.')}`);
  }
  else if (poi.type === 'xair') {
    const p = air.data.points[poi.i], u = (v) => (v == null ? null : `${Math.round(v)} µg/m³`);
    card('Air quality (modelled)', AQI_TEXT(p.aqi) ?? '—', [['European AQI', AQI_TEXT(p.aqi)], ['PM2.5', u(p.pm25)], ['PM10', u(p.pm10)], ['NO₂', u(p.no2)], ['O₃', u(p.o3)], ['Hour', when(p.t)]],
      note('Model values (CAMS European air quality forecast, ~10 km grid, via Open-Meteo), not measurements: street-level pollution can be much higher.'));
  } else return false;
  return true;
}
const prevPick = window.onPoiPick;
window.onPoiPick = (poi) => { if (!/^x(station|veh|dis|air|cam|road)$/.test(poi?.type ?? '') || !pick(poi)) prevPick?.(poi); };

/* ---------- rows ---------- */
const ROADS = window.CITY?.country === 'Sweden' || (window.CITY?.country === 'Finland' && window.CITY?.id !== 'helsinki');
const HAS = { cams: ROADS, roads: ROADS, disruptions: ['oslo', 'stockholm'].includes(window.CITY?.id), mobility: window.CITY?.transit === 'transitous' && window.CITY?.id !== 'stockholm', air: window.CITY?.id !== 'tallinn' };
const wait = setInterval(() => {
  if (!$('layers')?.children.length) return;
  clearInterval(wait);
  for (const l of layers) {
    if ((l === dis && !HAS.disruptions) || (l === mob && !HAS.mobility) || (l === air && !HAS.air) || (l === cams && !HAS.cams) || (l === roads && !HAS.roads)) { scene.primitives.remove(l.coll); continue; }
    const li = document.createElement('li');
    li.className = l.on ? '' : 'off';
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${l.label}<span class="n">${l.on ? '…' : ''}</span>`;
    li.onclick = () => {
      l.on = !l.on; l.coll.show = l.on; if (l.lines) l.lines.show = l.on; li.classList.toggle('off', !l.on);
      if (l.on && !l.loaded) l.run().then(() => l === dis && l.on && disList(l));
      else if (l.on && l === dis) disList(l);
    };
    l.li = li;
    $('layers').appendChild(li);
    if (l.on) l.run();
  }
}, 300);
