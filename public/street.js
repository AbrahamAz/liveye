/* global Cesium */
// Geolocated local news (Yle, placed by server/news.js) and street-level photos (Panoramax).
const { Cartesian2, Cartesian3, Color, NearFarScalar, DistanceDisplayCondition, VerticalOrigin, Math: CMath } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https:\/\//i.test(u ?? '') ? u : null);
const when = (t) => {
  const d = new Date(t), today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit', ...(today ? {} : { weekday: 'short' }) });
};
const NEWS_COLOR = '#e8e1c9', PHOTO_COLOR = '#ff9edb';

function icon(draw, size = 24) {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2); g.lineWidth = 1.6;
  draw(g, size);
  return c;
}
const newsIcon = (n) => icon((g, s) => { // folded sheet with a count
  g.fillStyle = 'rgba(7,15,18,0.9)'; g.strokeStyle = NEWS_COLOR;
  g.beginPath(); g.moveTo(3, 3); g.lineTo(s - 8, 3); g.lineTo(s - 3, 8); g.lineTo(s - 3, s - 3); g.lineTo(3, s - 3); g.closePath(); g.fill(); g.stroke();
  g.fillStyle = NEWS_COLOR; g.font = '600 11px "IBM Plex Mono", monospace'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(n > 9 ? '9+' : String(n), s / 2, s / 2 + 1);
});
const photoIcon = icon((g, s) => { // view cone dot (rotated per photo)
  g.fillStyle = PHOTO_COLOR; g.globalAlpha = 0.35;
  g.beginPath(); g.moveTo(s / 2, s / 2); g.arc(s / 2, s / 2, s / 2 - 1, -Math.PI / 2 - 0.5, -Math.PI / 2 + 0.5); g.closePath(); g.fill();
  g.globalAlpha = 1; g.beginPath(); g.arc(s / 2, s / 2, 3, 0, Math.PI * 2); g.fill();
}, 22);

/* ---------- layer plumbing ---------- */
const layers = {
  news: { label: 'Local news (48 h)', color: NEWS_COLOR, visible: true, n: '', bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })) },
  photos: { label: 'Street photos', color: PHOTO_COLOR, visible: false, n: 'zoom in', bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })) },
};
let liveHidden = false;
const applyVis = () => { for (const l of Object.values(layers)) l.bb.show = l.visible && !liveHidden; };
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; applyVis(); };
const setCount = (l, n) => { l.n = n; if (l.li) l.li.querySelector('.n').textContent = n; };
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length) return;
  clearInterval(waitList);
  for (const l of Object.values(layers)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${esc(l.label)}<span class="n">${esc(l.n)}</span>`;
    li.classList.toggle('off', !l.visible);
    li.onclick = () => { l.visible = !l.visible; li.classList.toggle('off', !l.visible); applyVis(); if (l === layers.photos && l.visible) loadPhotos(); };
    l.li = li;
    ul.appendChild(li);
  }
  applyVis();
}, 300);

/* ======================= news ======================= */
let newsPlaces = new Map(); // key → { lat, lon, place, precision, items[] }
async function loadNews() {
  try {
    const items = await (await fetch('api/news')).json();
    const m = new Map();
    for (const it of items) {
      const k = `${it.lat.toFixed(4)},${it.lon.toFixed(4)}`;
      if (!m.has(k)) m.set(k, { key: k, lat: it.lat, lon: it.lon, place: it.place, precision: it.precision, items: [] });
      m.get(k).items.push(it);
    }
    newsPlaces = m;
    const bb = layers.news.bb;
    bb.removeAll();
    for (const p of m.values()) {
      const b = bb.add({
        image: newsIcon(p.items.length), width: 24, height: 24, position: Cartesian3.fromDegrees(p.lon, p.lat, 6),
        verticalOrigin: VerticalOrigin.CENTER, id: { poi: { type: 'news', id: p.key } },
        scaleByDistance: new NearFarScalar(1000, 1.1, 40_000, 0.7), ...window.GROUND_PIN,
      });
      if (p.precision === 'city') b.color = Color.WHITE.withAlpha(0.6); // approximate: municipality only
    }
    setCount(layers.news, items.length);
  } catch (e) { console.warn('news', e); }
}
const PRECISION = { street: 'street / landmark', district: 'district', station: 'station area', city: 'city (approximate)' };
function showNews(key) {
  const p = newsPlaces.get(key);
  if (!p) return;
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>Local news</h2><h3>${esc(p.place)}</h3>
    <div class="muted">Placed by ${esc(PRECISION[p.precision] ?? p.precision)} from the story's place tags</div>
    <ul class="news-list">${p.items.map((it) => {
      const url = safeUrl(it.link);
      return `<li><span class="ev-time">${esc(when(it.t))}</span>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(it.title)}</a>` : esc(it.title)}
        ${it.summary ? `<p>${esc(it.summary)}</p>` : ''}${it.topics?.length ? `<div class="news-tags">${it.topics.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}</li>`;
    }).join('')}</ul>
    <div class="muted fl-note">Yle Uutiset RSS (Helsinki/Uusimaa and latest news). Headlines in Finnish.</div>`;
}

/* ======================= street photos (Panoramax) ======================= */
const photos = new Map(); // id → feature
let photoReq = 0;
async function loadPhotos() {
  if (!layers.photos.visible) return;
  const cart = Cesium.Cartographic.fromCartesian(viewer.camera.positionWC);
  if (!cart || cart.height > 4000) { layers.photos.bb.removeAll(); setCount(layers.photos, 'zoom in'); return; }
  const rect = viewer.camera.computeViewRectangle(scene.globe.ellipsoid);
  if (!rect) return;
  // clamp the box to ~3 km around the view so the request stays small
  const c = { lon: CMath.toDegrees((rect.west + rect.east) / 2), lat: CMath.toDegrees((rect.south + rect.north) / 2) };
  const dLon = Math.min(CMath.toDegrees(rect.east - rect.west) / 2, 0.03), dLat = Math.min(CMath.toDegrees(rect.north - rect.south) / 2, 0.015);
  const bbox = [c.lon - dLon, c.lat - dLat, c.lon + dLon, c.lat + dLat].map((x) => x.toFixed(5)).join(',');
  const req = ++photoReq;
  setCount(layers.photos, 'loading…');
  try {
    const j = await (await fetch(`https://api.panoramax.xyz/api/search?bbox=${bbox}&limit=500`)).json();
    if (req !== photoReq) return;
    const bb = layers.photos.bb;
    bb.removeAll(); photos.clear();
    for (const f of j.features ?? []) {
      const [lon, lat] = f.geometry.coordinates;
      photos.set(f.id, f);
      bb.add({
        image: photoIcon, width: 22, height: 22, position: Cartesian3.fromDegrees(lon, lat, 2),
        rotation: -CMath.toRadians(f.properties['view:azimuth'] ?? 0), alignedAxis: Cartesian3.UNIT_Z,
        verticalOrigin: VerticalOrigin.CENTER, id: { poi: { type: 'photo', id: f.id } }, ...window.GROUND_PIN,
        distanceDisplayCondition: new DistanceDisplayCondition(0, 6000),
      });
    }
    setCount(layers.photos, `${photos.size} here`);
  } catch (e) { if (req === photoReq) setCount(layers.photos, 'unavailable'); }
}
let moveTimer = null;
viewer.camera.moveEnd.addEventListener(() => { clearTimeout(moveTimer); moveTimer = setTimeout(loadPhotos, 400); });

function showPhoto(id) {
  const f = photos.get(id);
  if (!f) return;
  const p = f.properties, src = safeUrl(f.assets?.sd?.href ?? f.assets?.hd?.href);
  const who = f.providers?.find((x) => x.roles?.includes('producer'))?.name ?? 'unknown';
  // reuse the camera viewer: hide video, show the photo
  window.camViewerReset?.();
  $('cam').hidden = false;
  $('cam-video').hidden = true; $('cam-video').removeAttribute('src');
  $('cam-img').hidden = false;
  if (src) $('cam-img').src = src;
  $('cam-title').textContent = 'Street-level photo';
  $('cam-tabs').innerHTML = '';
  const taken = p.datetime ? new Date(p.datetime).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' }) : 'unknown date';
  $('cam-meta').innerHTML = `<span class="cam-live"></span>Taken ${esc(taken)} · facing ${Math.round(p['view:azimuth'] ?? 0)}° · <a href="https://api.panoramax.xyz/#focus=pic&pic=${encodeURIComponent(f.id)}" target="_blank" rel="noopener noreferrer">open in Panoramax</a>`;
  $('cam-credit').textContent = `© ${who} · ${p.license ?? 'licence unknown'} · Panoramax (open street-level imagery)`;
}

/* ---------- picks (forwarded by pois.js) ---------- */
const prevIntel = window.onIntelPick;
window.onIntelPick = (poi) => {
  if (poi.type === 'news') showNews(poi.id);
  else if (poi.type === 'photo') showPhoto(poi.id);
  else prevIntel?.(poi);
};

loadNews(); setInterval(loadNews, 10 * 60_000);
