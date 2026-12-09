/* global Cesium */
// LivEye landing: a slowly swaying globe to the right, the title and city list to the left. Picking a city
// flies the camera down to that city's opening view, then swaps in the city's page (its panels and modules
// from /<city>/) around the same viewer, so the flight runs straight into the live city without a reload.
const { Cartesian2, Cartesian3, Color, Math: CMath } = Cesium;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PHONE = matchMedia('(max-width: 760px)').matches;

/* ---------- viewer (app.js takes this one over once a city is picked) ---------- */
const viewer = new Cesium.Viewer('map', {
  baseLayer: new Cesium.ImageryLayer(new Cesium.UrlTemplateImageryProvider({
    url: 'https://services.arcgisonline.com/arcgis/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    maximumLevel: 16, credit: 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors',
  })),
  baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false,
  animation: false, timeline: false, fullscreenButton: false, infoBox: false, selectionIndicator: false, showRenderLoopErrors: false,
});
window.viewer = viewer;
const scene = viewer.scene, camera = viewer.camera;
scene.globe.baseColor = Color.fromCssColorString('#1b1d20');
scene.globe.enableLighting = false;
scene.globe.showGroundAtmosphere = false; // the haze washed the dark basemap out to pale blue; the rim glow (skyAtmosphere) stays
scene.postProcessStages.fxaa.enabled = true;

// Globe off-centre: right of the title on wide screens, below it on phones. The view is turned by the angle
// that puts the globe's centre at that fraction of the screen.
// Opening view: over western Europe, far enough out that the US east coast (Boston, New York) shows on the
// globe's left limb and the Nordic cities upper right.
function frame() {
  camera.setView({ destination: Cartesian3.fromDegrees(PHONE ? -8 : -4, PHONE ? 44 : 50, PHONE ? 2.2e7 : 1.3e7), orientation: { heading: 0, pitch: -CMath.PI_OVER_TWO, roll: 0 } });
  const half = camera.frustum.fov / 2; // horizontal when the screen is wider than tall, else vertical
  if (PHONE) camera.lookUp(Math.atan(2 * 0.2 * Math.tan(half)));
  else camera.lookLeft(Math.atan(2 * 0.19 * Math.tan(half)));
}
frame();
addEventListener('resize', () => { if (!leaving && sway) { frame(); lastA = 0; } });

// gentle sway east–west until someone touches the globe
let sway = !matchMedia('(prefers-reduced-motion: reduce)').matches, lastA = 0;
const t0 = performance.now();
const onTick = () => {
  if (!sway) return;
  const a = CMath.toRadians(9) * Math.sin((performance.now() - t0) / 9000);
  camera.rotate(Cartesian3.UNIT_Z, a - lastA);
  lastA = a;
};
viewer.clock.onTick.addEventListener(onTick);
const stopSway = () => { sway = false; $('ly-hint')?.classList.add('gone'); };
viewer.canvas.addEventListener('pointerdown', stopSway);
viewer.canvas.addEventListener('wheel', stopSway, { passive: true });

/* ---------- city pins ---------- */
function pinImage() {
  const c = document.createElement('canvas');
  c.width = c.height = 48;
  const g = c.getContext('2d');
  g.strokeStyle = 'rgba(134,217,196,0.55)'; g.lineWidth = 2;
  g.beginPath(); g.arc(24, 24, 16, 0, Math.PI * 2); g.stroke();
  g.fillStyle = '#86d9c4';
  g.beginPath(); g.arc(24, 24, 7, 0, Math.PI * 2); g.fill();
  return c;
}
const pins = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
const labels = scene.primitives.add(new Cesium.LabelCollection({ scene }));

let cities = [];
const LABEL_SIDE = { helsinki: 'ne', tallinn: 'se', tampere: 'nw', stockholm: 'n', oslo: 'w', copenhagen: 'sw',
  zurich: 'ne', basel: 'nw', bern: 'e', lausanne: 'se', geneva: 'sw', boston: 'ne', newyork: 'sw' };
// Cities in a region (Switzerland: five within 200 km) share one label from afar; their own labels appear
// once the camera is closer than REGION_NEAR, and clicking the region flies there.
const REGION_NEAR = 2.2e6;
const near = new Cesium.DistanceDisplayCondition(0, REGION_NEAR), far = new Cesium.DistanceDisplayCondition(REGION_NEAR, Number.MAX_VALUE);
async function loadCities() {
  try {
    const j = await (await fetch('/api/liveye')).json();
    cities = j.cities;
    cities.online = j.online ?? 0;
  } catch { setTimeout(loadCities, 5000); return; }
  renderList();
  showOnline();
  if (!pins.length) {
    const img = pinImage();
    // label side per city so neighbours (Helsinki–Tallinn: 80 km, the Nordic capitals) don't overlap;
    // cities without one alternate above / below
    [...cities].sort((a, b) => b.center.lat - a.center.lat).forEach((c, i) => {
      const side = LABEL_SIDE[c.id] ?? (i % 2 ? 'se' : 'ne');
      const [dx, dy] = { ne: [16, -14], se: [16, 14], nw: [-16, -14], sw: [-16, 14], w: [-16, 0], e: [16, 0], n: [0, -16], s: [0, 16] }[side];
      const position = Cartesian3.fromDegrees(c.center.lon, c.center.lat, 15_000);
      pins.add({ position, image: img, width: 24, height: 24, id: { city: c.id } });
      labels.add({ position, text: c.online ? `${c.name.toUpperCase()} · ${c.online} ●` : c.name.toUpperCase(), font: '600 17px "Barlow Condensed", sans-serif', fillColor: Color.fromCssColorString('#e8f4f1'),
        showBackground: true, backgroundColor: Color.fromCssColorString('rgba(7,15,18,0.78)'), backgroundPadding: new Cartesian2(7, 4),
        pixelOffset: new Cartesian2(dx, dy),
        verticalOrigin: dy > 0 ? Cesium.VerticalOrigin.TOP : dy < 0 ? Cesium.VerticalOrigin.BOTTOM : Cesium.VerticalOrigin.CENTER,
        horizontalOrigin: dx > 0 ? Cesium.HorizontalOrigin.LEFT : dx < 0 ? Cesium.HorizontalOrigin.RIGHT : Cesium.HorizontalOrigin.CENTER, id: { city: c.id },
        ...(c.region ? { distanceDisplayCondition: near } : {}) });
    });
    const regions = new Map();
    for (const c of cities) if (c.region) (regions.get(c.region) ?? regions.set(c.region, []).get(c.region)).push(c);
    for (const [name, list] of regions) {
      const lon = list.reduce((a, c) => a + c.center.lon, 0) / list.length, lat = list.reduce((a, c) => a + c.center.lat, 0) / list.length;
      labels.add({ position: Cartesian3.fromDegrees(lon, lat, 15_000), text: `${name.toUpperCase()} · ${list.length} CITIES`,
        font: '600 17px "Barlow Condensed", sans-serif', fillColor: Color.fromCssColorString('#e8f4f1'),
        showBackground: true, backgroundColor: Color.fromCssColorString('rgba(7,15,18,0.78)'), backgroundPadding: new Cartesian2(7, 4),
        pixelOffset: new Cartesian2(0, 18), verticalOrigin: Cesium.VerticalOrigin.TOP, horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        distanceDisplayCondition: far, id: { region: { lon, lat } } });
    }
  }
}
const n = (v) => (v == null ? null : v.toLocaleString('en-GB'));
// people online now (server/usage.js): a line under the intro, and a count on each city's label
let online = 0;
function showOnline() {
  online = cities.online ?? 0;
  const box = $('ly-online');
  if (box) { box.hidden = false; box.querySelector('span').textContent = `${online} ${online === 1 ? 'person' : 'people'} online now`; }
  for (let i = 0; i < labels.length; i++) {
    const l = labels.get(i), c = l.id?.city && cities.find((x) => x.id === l.id.city);
    if (c) l.text = c.online ? `${c.name.toUpperCase()} · ${c.online} ●` : c.name.toUpperCase();
  }
}
function renderList() {
  if (!$('ly-cities')) return; // the landing has no city list now: cities are picked on the globe
  $('ly-cities').innerHTML = cities.map((c) => {
    const l = c.live;
    const bits = l ? [l.vehicles != null && `${n(l.vehicles)} vehicles`, l.ships != null && `${n(l.ships)} ships`, l.aircraft != null && `${n(l.aircraft)} aircraft`].filter(Boolean) : [];
    return `<li><button data-city="${esc(c.id)}">
      <span class="ly-name">${esc(c.name)}<small>${esc(c.country)}</small></span>
      <span class="ly-blurb">${esc(c.blurb)}</span>
      <span class="ly-live">${bits.length ? `<i></i>Live now · ${esc(bits.join(' · '))}` : '<i class="off"></i>Starting…'}</span>
      <span class="ly-go" aria-hidden="true">Enter ›</span>
    </button></li>`;
  }).join('');
  for (const b of $('ly-cities').querySelectorAll('button')) {
    b.onclick = () => choose(b.dataset.city);
    b.onmouseenter = () => highlight(b.dataset.city);
    b.onmouseleave = () => highlight(null);
  }
}
function highlight(id) {
  for (let i = 0; i < pins.length; i++) { const p = pins.get(i); p.scale = p.id.city === id ? 1.5 : 1; }
}
loadCities();
const refresh = setInterval(() => { if (!leaving) loadCities(); }, 15_000);

// click / hover on the globe
const handler = new Cesium.ScreenSpaceEventHandler(viewer.canvas);
handler.setInputAction((e) => {
  const picked = scene.pick(e.position)?.id;
  const region = picked?.region;
  // a pin inside a region seen from afar zooms to the region first (its labels are hidden up there)
  const city = picked?.city && cities.find((c) => c.id === picked.city);
  if (region || (city?.region && camera.positionCartographic.height > REGION_NEAR)) {
    stopSway();
    const at = region ?? city.center;
    // top-down over the region, the camera west of it on wide screens so the cities clear the intro text
    camera.flyTo({ destination: Cartesian3.fromDegrees(at.lon - (PHONE ? 0 : 1.5), at.lat - (PHONE ? 0.3 : 0.1), PHONE ? 7e5 : 5.6e5),
      orientation: { heading: 0, pitch: -CMath.PI_OVER_TWO, roll: 0 }, duration: 2.2 });
    return;
  }
  if (picked?.city) choose(picked.city);
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);
handler.setInputAction((e) => {
  const picked = scene.pick(e.endPosition)?.id, id = picked?.city;
  viewer.canvas.style.cursor = id || picked?.region ? 'pointer' : '';
  highlight(id ?? null);
}, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

/* ---------- fly into a city ---------- */
let leaving = false;
async function choose(id) {
  const city = cities.find((c) => c.id === id);
  if (!city || leaving) return;
  leaving = true;
  clearInterval(refresh);
  stopSway();
  viewer.clock.onTick.removeEventListener(onTick);
  handler.destroy();
  viewer.canvas.style.cursor = '';
  document.body.classList.add('ly-leaving');
  history.pushState({ city: id }, '', `/${id}/`);
  const page = fetch(`/${id}/`).then((r) => r.text());

  const h = PHONE ? city.homePhone ?? city.home : city.home;
  await new Promise((done) => camera.flyTo({
    destination: Cartesian3.fromDegrees(h.lon, h.lat, h.alt),
    orientation: { heading: CMath.toRadians(h.heading), pitch: CMath.toRadians(h.pitch), roll: 0 },
    duration: 4.5, complete: done, cancel: done,
  }));
  scene.primitives.remove(pins);
  scene.primitives.remove(labels);
  try {
    await enterCity(await page);
  } catch (e) {
    console.error('city load failed', e);
    location.href = `/${id}/`; // fall back to a plain page load
  }
}

// Swap in the city's page around the existing viewer: its panels, window.CITY, then its modules in order.
async function enterCity(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const cfg = /window\.CITY = (\{.*?\});<\/script>/.exec(html);
  window.CITY = cfg ? JSON.parse(cfg[1]) : null;
  document.title = doc.title;
  for (const el of [...document.body.children]) if (el.id !== 'map') el.remove();
  document.body.className = doc.body.className;
  for (const el of [...doc.body.children]) {
    if (el.id === 'map' || el.tagName === 'SCRIPT') continue;
    document.body.appendChild(document.adoptNode(el));
  }
  scene.globe.showGroundAtmosphere = true; // Cesium's default, as on a direct /<city>/ load
  for (const s of doc.querySelectorAll('script[type="module"][src]')) await import(new URL(s.getAttribute('src'), location.href).href);
}

// Back button after entering a city: the landing state can't be rebuilt in place, so reload it.
addEventListener('popstate', () => { if (leaving) location.href = location.pathname; });
