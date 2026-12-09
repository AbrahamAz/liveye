/* global Cesium */
// Status strip, centre reticle readout, vision modes (post-process shaders) and the FMI rain radar overlay.
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);

/* ---------- map tone: slate, low saturation, so vehicle colours carry identity ---------- */
const base = viewer.imageryLayers.get(0);
// No hue shift: any hue on the base layer turns it black under a second imagery layer (flood maps, radar) in Cesium's globe shader.
if (base) Object.assign(base, { brightness: 0.62, contrast: 1.18, saturation: 0.15, gamma: 1.05 });
scene.globe.baseColor = Cesium.Color.fromCssColorString('#070d10');
scene.backgroundColor = Cesium.Color.fromCssColorString('#04080a');
const restyleBuildings = setInterval(() => {
  if (!window.buildings) return;
  clearInterval(restyleBuildings);
  if (window.buildings.customShader) return; // shaded by its own shader (swisstopo tiles: no height attribute)
  window.buildings.style = new Cesium.Cesium3DTileStyle({
    color: { conditions: [
      ['${height} === undefined', "color('#1f2b2f')"],
      ['${height} >= 45', "color('#5e7378')"],
      ['${height} >= 28', "color('#506569')"],
      ['${height} >= 18', "color('#44585c')"],
      ['${height} >= 10', "color('#3a4c50')"],
      ['true', "color('#314145')"],
    ] },
  });
}, 500);

/* ---------- status strip ---------- */
const pad = (n) => String(n).padStart(2, '0');
const fmtLat = (d) => `${Math.abs(d).toFixed(4)}°${d >= 0 ? 'N' : 'S'}`;
const fmtLon = (d) => `${Math.abs(d).toFixed(4)}°${d >= 0 ? 'E' : 'W'}`;
const centreRay = new Cesium.Cartesian2();
function tick() {
  const now = window.replay?.active && window.replay.t ? new Date(window.replay.t) : new Date(); // clocks follow the time machine
  $('hud-utc').textContent = `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}Z`;
  $('hud-local').textContent = now.toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour12: false });
  // what the reticle is on
  const c = scene.canvas;
  centreRay.x = c.clientWidth / 2; centreRay.y = c.clientHeight / 2;
  const ray = viewer.camera.getPickRay(centreRay);
  const hit = ray && scene.globe.pick(ray, scene);
  const cam = Cesium.Cartographic.fromCartesian(viewer.camera.positionWC);
  if (hit) {
    const g = Cesium.Cartographic.fromCartesian(hit);
    $('hud-pos').textContent = `${fmtLat(Cesium.Math.toDegrees(g.latitude))} ${fmtLon(Cesium.Math.toDegrees(g.longitude))}`;
    $('hud-range').textContent = `${(Cesium.Cartesian3.distance(viewer.camera.positionWC, hit) / 1000).toFixed(2)} km`;
  } else { $('hud-pos').textContent = 'Sky'; $('hud-range').textContent = '—'; }
  $('hud-alt').textContent = `${Math.round(cam?.height ?? 0).toLocaleString('en-GB')} m`;
  $('hud-hdg').textContent = `${pad(Math.round(Cesium.Math.toDegrees(viewer.camera.heading)) % 360).padStart(3, '0')}°`;
}
setInterval(tick, 250);

// feed health from /api/status
async function health() {
  try {
    const s = await (await fetch('api/status')).json();
    const feeds = Object.entries(s).filter(([, v]) => v && typeof v === 'object' && 'ok' in v);
    const down = feeds.filter(([, v]) => !v.ok).map(([k]) => k);
    const el = $('hud-feeds');
    el.textContent = `${feeds.length - down.length}/${feeds.length} feeds`;
    el.classList.toggle('warn', down.length > 0);
    el.title = down.length ? `Not responding: ${down.join(', ')}` : 'All feeds responding';
  } catch { $('hud-feeds').textContent = 'feeds ?'; }
}
health(); setInterval(health, 30_000);

$('hud-home').onclick = () => window.homeView?.();

/* ---------- vision modes ---------- */
const SHADERS = {
  nvg: `
    uniform sampler2D colorTexture;
    in vec2 v_textureCoordinates;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + czm_frameNumber * 0.37) * 43758.5453); }
    void main() {
      vec3 c = texture(colorTexture, v_textureCoordinates).rgb;
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      l = pow(clamp(l * 1.9, 0.0, 1.0), 0.75);                 // image-intensifier gain
      l += (hash(gl_FragCoord.xy) - 0.5) * 0.10;                 // tube noise
      float v = smoothstep(0.95, 0.35, length(v_textureCoordinates - 0.5)); // tube vignette
      out_FragColor = vec4(vec3(0.20, 1.0, 0.45) * l * v, 1.0);
    }`,
  flir: `
    uniform sampler2D colorTexture;
    in vec2 v_textureCoordinates;
    void main() {
      vec2 px = 1.0 / czm_viewport.zw;
      vec3 c = texture(colorTexture, v_textureCoordinates).rgb * 0.5
             + texture(colorTexture, v_textureCoordinates + vec2(px.x, 0.0)).rgb * 0.125
             + texture(colorTexture, v_textureCoordinates - vec2(px.x, 0.0)).rgb * 0.125
             + texture(colorTexture, v_textureCoordinates + vec2(0.0, px.y)).rgb * 0.125
             + texture(colorTexture, v_textureCoordinates - vec2(0.0, px.y)).rgb * 0.125;
      float l = dot(c, vec3(0.30, 0.59, 0.11));
      float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); // coloured tracks read as "hot"
      float heat = clamp(l * 1.4 + sat * 1.6, 0.0, 1.0);
      out_FragColor = vec4(vec3(pow(heat, 1.25)), 1.0);         // white-hot
    }`,
  crt: `
    uniform sampler2D colorTexture;
    in vec2 v_textureCoordinates;
    void main() {
      vec2 uv = v_textureCoordinates;
      vec2 px = 1.0 / czm_viewport.zw;
      float r = texture(colorTexture, uv + vec2(px.x * 1.5, 0.0)).r;
      float g = texture(colorTexture, uv).g;
      float b = texture(colorTexture, uv - vec2(px.x * 1.5, 0.0)).b;
      float scan = 0.82 + 0.18 * sin(gl_FragCoord.y * 3.14159);
      float v = smoothstep(1.0, 0.45, length(uv - 0.5));
      out_FragColor = vec4(vec3(r, g, b) * scan * v * 1.12, 1.0);
    }`,
};
let stage = null;
function setMode(mode) {
  if (stage) { scene.postProcessStages.remove(stage); stage = null; }
  if (SHADERS[mode]) stage = scene.postProcessStages.add(new Cesium.PostProcessStage({ fragmentShader: SHADERS[mode] }));
  document.body.dataset.vision = mode;
  window.dispatchEvent(new CustomEvent('visionmode', { detail: mode })); // realism.js switches the look for 'real'
  for (const b of document.querySelectorAll('#hud-modes button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  try { localStorage.setItem('hud.mode', mode); } catch { /* private mode */ }
}
for (const b of document.querySelectorAll('#hud-modes button')) b.onclick = () => setMode(b.dataset.mode);
let saved = 'std'; // new browsers open in Day: lighter than Real (aerial photos, textured buildings)
try { saved = localStorage.getItem('hud.mode') ?? 'std'; } catch { /* private mode */ }
setMode(SHADERS[saved] || saved === 'std' || saved === 'real' ? saved : 'std');

/* ---------- FMI rain radar (Finland composite, 5-min) ---------- */
const radar = { visible: false, layer: null, n: 0 };
// FMI covers Finland and the Baltics; elsewhere RainViewer's European composite (latest 10-min frame)
const FMI = !window.CITY || window.CITY.country === 'Finland' || window.CITY.id === 'tallinn';
async function rainViewer() {
  const j = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
  const f = j.radar?.past?.at(-1);
  if (!f || !radar.visible) return;
  const l = viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: `${j.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`, maximumLevel: 7, credit: 'RainViewer radar composite' }));
  l.alpha = 0.6;
  if (radar.layer) viewer.imageryLayers.remove(radar.layer);
  radar.layer = l;
  radar.at = f.time * 1000;
}
function radarLayer() {
  if (!FMI) { rainViewer().catch((e) => console.warn('radar', e.message)); return radar.layer; }
  const provider = new Cesium.WebMapServiceImageryProvider({
    url: 'https://openwms.fmi.fi/geoserver/Radar/wms',
    layers: 'Radar:suomi_dbz_eureffin',
    parameters: { transparent: true, format: 'image/png', _t: Math.floor(Date.now() / 300_000) }, // new frame every 5 min
    credit: 'Finnish Meteorological Institute radar (CC BY 4.0)',
  });
  const l = viewer.imageryLayers.addImageryProvider(provider);
  l.alpha = 0.6;
  return l;
}
function setRadar(on) {
  radar.visible = on;
  if (on && !FMI) { radarLayer(); radar.li?.classList.toggle('off', !on); return; } // swaps the frame in when it arrives
  if (radar.layer) { viewer.imageryLayers.remove(radar.layer); radar.layer = null; }
  if (on) radar.layer = radarLayer();
  radar.li?.classList.toggle('off', !on);
}
setInterval(() => { if (radar.visible) setRadar(true); }, 300_000);
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length) return;
  clearInterval(waitList);
  const li = document.createElement('li');
  li.className = 'off';
  li.innerHTML = `<span class="sw" style="background:#4fa3ff"></span>Rain radar (${FMI ? 'FMI' : 'RainViewer'})<span class="n">${FMI ? '5' : '10'} min</span>`;
  li.onclick = () => setRadar(!radar.visible);
  radar.li = li;
  ul.appendChild(li);
}, 300);

// People online (LivEye gateway, server/usage.js): here in this city, and on the whole site
if (/^\/[a-z]+\/$/.test(location.pathname)) {
  const city = location.pathname.slice(1, -1);
  const tick = async () => {
    try {
      const o = await (await fetch('/api/usage/online')).json();
      $('hud-online').textContent = `${o.byPlace?.[city] ?? 0} here · ${o.total} total`;
      $('hud-online-box').hidden = false;
      $('hud-online-box').title = 'People looking at LivEye now (one per browser). Details on /usage';
    } catch { /* single-city mode: no gateway */ }
  };
  setTimeout(tick, 3000); // after this page's own live connection has opened (it counts itself)
  setInterval(tick, 20_000);
}

// Under the LivEye gateway (/<city>/): a way back to the globe and the other cities
if (/^\/[a-z]+\/$/.test(location.pathname)) {
  const a = document.createElement('a');
  a.id = 'hud-cities';
  a.className = 'btn';
  a.href = '/';
  a.title = 'Back to the globe: all LivEye cities';
  a.textContent = '◂ Cities';
  const id = document.querySelector('#hud-top .hud-id');
  // make room: the city code + live dot is enough next to the Cities button
  for (const n of id?.childNodes ?? []) if (n.nodeType === 3 && /live picture/.test(n.textContent)) n.textContent = ' ';
  id?.after(a);
}
