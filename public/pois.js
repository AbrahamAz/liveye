/* global Cesium */
// Road weather cameras + today's city events, as clickable map pins.
// Cameras open a viewer that follows the camera's latest photo.
const { Cartesian2, Cartesian3, Color, NearFarScalar, HeightReference, VerticalOrigin } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? '') ? u : null);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });

/* ---------- icons (drawn once on canvas) ---------- */
function icon(draw, size = 30) {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2; // 2× for crisp pins
  const g = c.getContext('2d');
  g.scale(2, 2);
  draw(g, size);
  return c;
}
const CAM_COLOR = '#5ec8f2', EVENT_COLOR = '#f2a65e';
const camIcon = icon((g, s) => {
  g.fillStyle = '#0e1116'; g.strokeStyle = CAM_COLOR; g.lineWidth = 2;
  g.beginPath(); g.roundRect(2, 2, s - 4, s - 4, 7); g.fill(); g.stroke();
  g.fillStyle = CAM_COLOR; // camera body + lens
  g.beginPath(); g.roundRect(7, 10, 13, 10, 2); g.fill();
  g.beginPath(); g.moveTo(20, 13); g.lineTo(24, 10.5); g.lineTo(24, 19.5); g.lineTo(20, 17); g.closePath(); g.fill();
});
const eventIcon = icon((g, s) => {
  g.fillStyle = '#0e1116'; g.strokeStyle = EVENT_COLOR; g.lineWidth = 2;
  g.beginPath(); g.arc(s / 2, s / 2, s / 2 - 2, 0, Math.PI * 2); g.fill(); g.stroke();
  g.fillStyle = EVENT_COLOR; // star
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? 4 : 9, a = -Math.PI / 2 + (i * Math.PI) / 5;
    g.lineTo(s / 2 + r * Math.cos(a), s / 2 + r * Math.sin(a));
  }
  g.closePath(); g.fill();
});

const VIDEO_COLOR = '#ff5a5a';
const videoIcon = icon((g, s) => {
  g.fillStyle = VIDEO_COLOR;
  g.beginPath(); g.roundRect(2, 5, s - 4, s - 10, 6); g.fill();
  g.fillStyle = '#fff'; // play triangle
  g.beginPath(); g.moveTo(12, 10); g.lineTo(20, 15); g.lineTo(12, 20); g.closePath(); g.fill();
});

const pinOpts = (img, lon, lat, id) => ({
  image: img, position: Cartesian3.fromDegrees(lon, lat, 4), id,
  width: 26, height: 26, verticalOrigin: VerticalOrigin.BOTTOM,
  heightReference: HeightReference.RELATIVE_TO_TERRAIN,
  scaleByDistance: new NearFarScalar(500, 1.15, 40_000, 0.55),
  disableDepthTestDistance: 0, // hidden behind buildings and hills, like everything else on the ground
});

/* ---------- layers + list entries ---------- */
const layers = {
  cameras: { label: 'Road cameras', color: CAM_COLOR, visible: true, bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), n: 0 },
  video: { label: 'Live video', color: VIDEO_COLOR, visible: true, bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), n: 0 },
  events: { label: 'Events today', color: EVENT_COLOR, visible: true, bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), n: 0 },
};
let liveHidden = false;
const applyVis = () => { for (const l of Object.values(layers)) l.bb.show = l.visible && !liveHidden; };
const origSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { origSetLiveHidden?.(h); liveHidden = h; applyVis(); if (h) closeCam(); };

function addListItems() {
  const ul = $('layers');
  for (const l of Object.values(layers)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${l.label}<span class="n"></span>`;
    li.onclick = () => { l.visible = !l.visible; li.classList.toggle('off', !l.visible); applyVis(); if (!l.visible && (l === layers.cameras || l === layers.video)) closeCam(); };
    l.li = li;
    ul.appendChild(li);
  }
}
const setCount = (l, n) => { l.n = n; if (l.li) l.li.querySelector('.n').textContent = n; };
// the layer list is built by app.js on the first live message
const waitList = setInterval(() => { if ($('layers').children.length) { clearInterval(waitList); addListItems(); for (const l of Object.values(layers)) setCount(l, l.n); } }, 300);

/* ---------- cameras ---------- */
let camStations = new Map();
async function loadCameras() {
  try {
    const { stations } = await (await fetch('api/cameras')).json();
    const fresh = !camStations.size;
    camStations = new Map(stations.map((s) => [s.id, s]));
    if (fresh || layers.cameras.bb.length !== stations.length) {
      layers.cameras.bb.removeAll();
      for (const s of stations) layers.cameras.bb.add(pinOpts(camIcon, s.lon, s.lat, { poi: { type: 'camera', id: s.id } }));
    }
    setCount(layers.cameras, stations.length);
    if (cam.station) updateCam();
  } catch (e) { console.warn('cameras', e); }
}

// viewer state: which station + preset is open
const cam = { station: null, preset: null, shownT: null, timer: null };
function setMode(video) {
  $('cam-img').hidden = video;
  $('cam-video').hidden = !video;
  if (!video) $('cam-video').removeAttribute('src');
  $('cam-credit').textContent = video ? '' : 'Fintraffic road weather camera · CC 4.0 BY';
}
function openCam(id) {
  closeVideo();
  setMode(false);
  cam.station = id;
  cam.preset = camStations.get(id)?.presets[0]?.id ?? null;
  cam.shownT = null;
  $('cam').hidden = false;
  renderCam();
}
function closeCam() {
  cam.station = null; video.open = null;
  $('cam').hidden = true;
  $('cam-img').removeAttribute('src');
  $('cam-video').removeAttribute('src'); // stops playback
}

function renderCam() {
  const s = camStations.get(cam.station);
  if (!s) return closeCam();
  $('cam-title').textContent = s.name;
  $('cam-tabs').innerHTML = s.presets.map((p) =>
    `<button class="cam-tab${p.id === cam.preset ? ' on' : ''}" data-id="${esc(p.id)}">${esc(p.name)}</button>`).join('');
  for (const b of $('cam-tabs').children) b.onclick = () => { cam.preset = b.dataset.id; cam.shownT = null; renderCam(); };
  updateCam();
}
function updateCam() {
  const s = camStations.get(cam.station), p = s?.presets.find((x) => x.id === cam.preset);
  if (!p) return;
  const t = p.t ?? '';
  if (t !== cam.shownT) { // new photo → swap once it has loaded (no flash)
    const src = `${p.url}?t=${Date.parse(t) || Date.now()}`;
    const img = new Image();
    img.onload = () => { if (cam.preset === p.id) { $('cam-img').src = src; cam.shownT = t; tickCam(); } };
    img.onerror = () => { $('cam-meta').textContent = 'Image not available right now.'; };
    img.src = src;
  }
  tickCam();
}
function tickCam() {
  const s = camStations.get(cam.station), p = s?.presets.find((x) => x.id === cam.preset);
  if (!p) return;
  const age = p.t ? Math.round((Date.now() - Date.parse(p.t)) / 60_000) : null;
  const every = s.interval ? Math.round(s.interval / 60) : 10;
  $('cam-meta').innerHTML = p.t
    ? `<span class="cam-live${age <= every + 2 ? ' on' : ''}"></span>Photo ${hhmm(p.t)} · ${age < 1 ? 'just now' : `${age} min ago`} · new photo about every ${every} min`
    : 'Waiting for the first photo…';
}
$('cam-close').onclick = closeCam;
window.openRoadCam = (id) => openCam(id);
window.openLiveVideo = (id) => openVideo(id);
window.camViewerReset = () => { cam.station = null; video.open = null; }; // other modules reusing the viewer (street.js)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('cam').hidden) closeCam(); });

/* ---------- live video (YouTube streams; ids resolved server-side) ---------- */
const video = { list: new Map(), open: null };
async function loadVideo() {
  try {
    const { list } = await (await fetch('api/livecams')).json();
    video.list = new Map(list.map((c) => [c.id, c]));
    const bb = layers.video.bb;
    bb.removeAll();
    for (const c of list) {
      const b = bb.add(pinOpts(videoIcon, c.lon, c.lat, { poi: { type: 'video', id: c.id } }));
      if (c.live === false) b.color = Color.WHITE.withAlpha(0.4); // stream currently offline
    }
    setCount(layers.video, list.filter((c) => c.live !== false).length);
  } catch (e) { console.warn('livecams', e); }
}
function closeVideo() { video.open = null; }
function openVideo(id) {
  const c = video.list.get(id);
  if (!c) return;
  cam.station = null;
  video.open = id;
  setMode(true);
  $('cam').hidden = false;
  $('cam-title').textContent = c.name;
  $('cam-tabs').innerHTML = '';
  const vid = encodeURIComponent(c.video);
  $('cam-video').src = `https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&mute=1&playsinline=1&rel=0`;
  const watch = `https://www.youtube.com/watch?v=${vid}`;
  $('cam-meta').innerHTML = c.live === false
    ? `<span class="cam-live"></span>Stream looks offline right now · <a href="${watch}" target="_blank" rel="noopener noreferrer">open on YouTube</a>`
    : `<span class="cam-live rec"></span>Live video · muted, unmute in the player · <a href="${watch}" target="_blank" rel="noopener noreferrer">open on YouTube</a>`;
  $('cam-credit').textContent = `Stream by ${c.owner} via YouTube · camera position on the map is approximate`;
}

/* ---------- events ---------- */
let eventPlaces = new Map(); // place key → { lat, lon, place, address, events[] }
async function loadEvents() {
  try {
    const { list } = await (await fetch('api/events')).json();
    const m = new Map();
    for (const e of list ?? []) {
      const k = e.place_id ?? `${e.lat},${e.lon}`;
      if (!m.has(k)) m.set(k, { key: k, lat: e.lat, lon: e.lon, place: e.place, address: e.address, events: [] });
      m.get(k).events.push(e);
    }
    eventPlaces = m;
    drawEvents();
  } catch (e) { console.warn('events', e); }
}
// Pins: bright while something is on now or starts within 2 h, dim later today, gone once all have ended.
function drawEvents() {
  const now = Date.now(), bb = layers.events.bb;
  bb.removeAll();
  let n = 0;
  for (const p of eventPlaces.values()) {
    const upcoming = p.events.filter((e) => (e.end ? Date.parse(e.end) : Date.parse(e.start) + 2 * 3600e3) > now);
    if (!upcoming.length) continue;
    n += upcoming.length;
    const soon = upcoming.some((e) => Date.parse(e.start) - now < 2 * 3600e3);
    const b = bb.add(pinOpts(eventIcon, p.lon, p.lat, { poi: { type: 'event', id: p.key } }));
    b.color = soon ? Color.WHITE : Color.WHITE.withAlpha(0.45);
  }
  setCount(layers.events, n);
}
function showEventPlace(key) {
  const p = eventPlaces.get(key), el = $('info');
  if (!p) return;
  const now = Date.now();
  const rows = p.events.map((e) => {
    const s = Date.parse(e.start), end = e.end ? Date.parse(e.end) : null;
    const state = e.status === 'EventCancelled' ? 'cancelled' : end && end < now ? 'ended' : s <= now ? 'on now' : '';
    const url = safeUrl(e.url);
    const name = url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(e.name)}</a>` : esc(e.name);
    return `<li><span class="ev-time">${hhmm(e.start)}${e.end ? `–${hhmm(e.end)}` : ''}</span>${name}${state ? ` <span class="ev-state">${state}</span>` : ''}${e.free ? ' <span class="muted">· free</span>' : ''}</li>`;
  }).join('');
  el.hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>Events today</h2><h3>${esc(p.place ?? 'Venue')}</h3>${p.address ? `<div class="muted">${esc(p.address)}</div>` : ''}<ul class="ev-list">${rows}</ul>`;
}

/* ---------- picking (app.js forwards clicks on our pins) ---------- */
window.onPoiPick = (poi) => {
  if (poi.type === 'camera') openCam(poi.id);
  else if (poi.type === 'video') openVideo(poi.id);
  else if (poi.type === 'event') showEventPlace(poi.id);
  else if (poi.type === 'stop') window.onTransitPick?.(poi); // transit.js
  else window.onIntelPick?.(poi); // satellites, heritage, lightning, wildlife (intel.js)
};

loadCameras();
loadEvents();
loadVideo();
setInterval(loadVideo, 5 * 60_000);
setInterval(loadCameras, 30_000); // picks up each new photo within ~30 s of Fintraffic publishing it
setInterval(loadEvents, 10 * 60_000);
setInterval(() => { drawEvents(); if (cam.station) tickCam(); }, 60_000);
