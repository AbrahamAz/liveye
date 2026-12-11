/* global Cesium */
// The "real world" layer of the map: everything that makes it look like Helsinki today rather than a
// tactical plot.
//
//   Real vision mode  aerial photos (City of Helsinki 5 cm orthophoto, Esri World Imagery outside the city),
//                     textured LOD2 buildings, the real sun for the current (or replayed) time, sky tinted by
//                     the cloud cover, lit windows at night, snow on roofs and ground when there is snow.
//   3D city layers    street & park trees and LiDAR-derived plot/forest trees (City of Helsinki tree registers,
//                     real height and crown size), LOD3 bridges, an animated sea surface clipped to the real
//                     shoreline.
//   Weather layers    clouds drifting with the wind, rain / sleet / snow, haze from the reported visibility,
//                     thunderstorm flashes. Driven by the Open-Meteo current conditions in the live feed.
const { Cartesian3, Cartesian2, Cartesian4, Color, Math: CMath, Matrix4, Transforms } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const PHONE = matchMedia('(max-width: 760px)').matches;
const $ = (id) => document.getElementById(id);

const DATA = 'https://kartta.hel.fi/3d/datasource-data';
const TILESETS = {
  texturedBuildings: `${DATA}/e5e7158a-52df-45a1-9be0-1be8f2828abd/tileset.json`,
  streetTrees: `${DATA}/7afdc4b9-9a23-4a6f-a1ae-cf71495a731e/tileset.json`, // street & park tree register
  forestTrees: `${DATA}/561e9651-878a-45a6-99e3-e4e4704d8001/tileset.json`, // plot & forest trees (from LiDAR)
  bridges: `${DATA}/b1300b5d-3ebb-4bd4-9ade-5c810c4a3a4b/tileset.json`,
};
const CITY = window.CITY ?? { id: 'helsinki', center: { lon: 24.94, lat: 60.17 } };
const HEL = CITY.id === 'helsinki';
// Outside Helsinki Real mode has the real sun, sky, Esri aerial photos and the weather layers; the textured
// buildings, tree registers, bridges and sea mask are City of Helsinki / HSY data.
const ORIGIN = HEL ? { lon: 24.94, lat: 60.17 } : { lon: CITY.center.lon, lat: CITY.center.lat };

/* ---------------- weather + time ---------------- */
const W = { code: 0, temp: 2, precip: 0, cloud: 30, low: 0, vis: 30000, snowDepth: 0, snowfall: 0, wind: 4, windDir: 230, gust: 6 };
function readWeather() {
  const w = window.currentWeather;
  if (!w) return;
  W.code = w.weather_code ?? 0;
  W.temp = w.temperature_2m ?? W.temp;
  W.precip = w.precipitation ?? 0;
  W.cloud = w.cloud_cover ?? W.cloud;
  W.low = w.cloud_cover_low ?? W.cloud;
  W.vis = w.visibility ?? (W.code === 45 || W.code === 48 ? 600 : W.precip > 0 ? 8000 : 25000);
  W.snowfall = w.snowfall ?? 0;
  // snow_depth isn't in recordings: when replaying, assume snow lies after a few cold, snowy observations
  W.snowDepth = w.snow_depth ?? (W.temp < 0.5 && isSnowCode(W.code) ? 0.03 : W.snowDepth);
  W.wind = w.wind_speed_10m ?? W.wind;
  W.windDir = w.wind_direction_10m ?? W.windDir;
  W.gust = w.wind_gusts_10m ?? W.wind * 1.5;
  window.seaState.wind = W.wind;
}
const isSnowCode = (c) => (c >= 71 && c <= 77) || c === 85 || c === 86;
const isRainCode = (c) => (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95;
const simTime = () => (window.replay?.active && window.replay.t ? window.replay.t : Date.now());

// Sun position (low-precision almanac, good to ~0.5°): elevation and azimuth from north, radians.
function sunAt(ms, lat = ORIGIN.lat, lon = ORIGIN.lon) {
  const r = Math.PI / 180, d = ms / 864e5 - 10957.5; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * r;
  const L = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r;
  const e = (23.439 - 3.6e-7 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = (gmst * 15 + lon) * r - ra, phi = lat * r;
  const el = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H) * Math.cos(dec), Math.sin(dec) * Math.cos(phi) - Math.cos(dec) * Math.sin(phi) * Math.cos(H));
  return { el, az };
}
const ENU = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(ORIGIN.lon, ORIGIN.lat, 0));
const ORIGIN_WC = Matrix4.getTranslation(ENU, new Cartesian3());
const EAST = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(ENU, Cartesian3.UNIT_X, new Cartesian3()), new Cartesian3());
const NORTH = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(ENU, Cartesian3.UNIT_Y, new Cartesian3()), new Cartesian3());
const UP = Cartesian3.normalize(Matrix4.multiplyByPointAsVector(ENU, Cartesian3.UNIT_Z, new Cartesian3()), new Cartesian3());
const enuToWC = (e, n, u) => Cartesian3.normalize(Matrix4.multiplyByPointAsVector(ENU, new Cartesian3(e, n, u), new Cartesian3()), new Cartesian3());

// Everything the scene needs from the sky, recomputed once a second.
const S = {
  real: false, day: 1, night: 0, sunEl: 0.3, sunWC: enuToWC(0, -1, 1), sunAmt: 1,
  overcast: 0.3, rain: 0, snow: 0, snowCover: 0, fogDensity: 0, skyFog: 0, thunder: false,
  skyCol: new Cartesian3(0.55, 0.65, 0.75), deepCol: new Cartesian3(0.03, 0.09, 0.12), lightCol: Color.WHITE,
};
function updateSky() {
  readWeather();
  const t = simTime();
  const { el, az } = sunAt(t);
  const elDeg = CMath.toDegrees(el);
  S.sunEl = el;
  S.day = CMath.clamp((elDeg + 6) / 14, 0, 1) ** 1.3; // civil twilight → full day at ~8°
  S.night = 1 - CMath.clamp((elDeg + 9) / 9, 0, 1); // darkness after −0°…−9°
  S.overcast = CMath.clamp(Math.max(W.cloud, W.low) / 100, 0, 1);
  S.sunAmt = S.day * (1 - 0.85 * S.overcast ** 1.5);
  S.sunENU = new Cartesian3(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el));
  S.sunWC = enuToWC(S.sunENU.x, S.sunENU.y, S.sunENU.z);
  // precipitation: Open-Meteo gives the last 15 min in mm → mm/h
  const mmh = W.precip * 4;
  const amount = W.precip > 0 ? CMath.clamp(0.25 + Math.log2(1 + mmh) / 3.2, 0.15, 1) : isRainCode(W.code) || isSnowCode(W.code) ? 0.3 : 0;
  const snowy = isSnowCode(W.code) || (amount > 0 && W.temp <= 0.3) || W.snowfall > 0;
  const sleet = !snowy && amount > 0 && W.temp < 2;
  S.snow = snowy ? amount : sleet ? amount * 0.5 : 0;
  S.rain = snowy ? 0 : sleet ? amount * 0.6 : amount;
  S.thunder = W.code >= 95;
  S.snowCover = CMath.clamp(W.snowDepth / 0.04, 0, 1) * (W.temp < 3 ? 1 : 0.4);
  // haze from visibility (Koschmieder: 2 % contrast at the visibility distance)
  S.fogDensity = 3.9 / Math.max(300, W.vis) * (S.real ? 0.6 : 0.25);
  S.skyFog = CMath.clamp(S.overcast * 0.55 + amount * 0.3 + (W.vis < 2000 ? 0.4 : 0), 0, 0.92) * (S.real ? 1 : 0);
  // sky / water colours: blue day sky → grey overcast → dark blue night; warm near the horizon at low sun
  const lowSun = CMath.clamp(1 - Math.abs(elDeg - 1) / 10, 0, 1) * (1 - S.overcast);
  const lerp3 = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
  let sky = lerp3([0.42, 0.58, 0.78], [0.62, 0.65, 0.68], S.overcast);
  sky = lerp3(sky, [0.85, 0.6, 0.45], lowSun * 0.6);
  sky = lerp3(sky, [0.03, 0.05, 0.09], 1 - S.day);
  S.skyCol = new Cartesian3(...sky);
  const deep = lerp3([0.05, 0.15, 0.2], [0.08, 0.13, 0.14], S.overcast).map((v) => v * (0.25 + 0.75 * S.day));
  S.deepCol = new Cartesian3(...deep);
  S.lightCol = Color.fromCartesian4(new Cartesian4(...lerp3([1, 0.98, 0.95], [1, 0.72, 0.5], lowSun), 1));
  if (S.real) applyRealLight(); else applySunlight();
  updateUniforms();
  updateClouds();
}

/* ---------------- Real vision mode ---------------- */
const studioLight = scene.light;
const sky = { atmo: scene.skyAtmosphere, box: scene.skyBox };
let aerial = null, texturedBuildings = null;

function aerialLayers() {
  if (aerial) return aerial;
  const L = viewer.imageryLayers;
  const world = L.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maximumLevel: 18, credit: 'Imagery © Esri, Maxar, Earthstar Geographics' }), 1);
  if (!HEL && CITY.aerial) { // national aerial photos where they're open (SWISSIMAGE), Esri outside them
    const a = CITY.aerial;
    const local = L.addImageryProvider(new Cesium.UrlTemplateImageryProvider({ url: a.url, maximumLevel: a.maximumLevel ?? 19,
      rectangle: a.rect ? Cesium.Rectangle.fromDegrees(...a.rect) : undefined, credit: a.credit }), 2);
    return (aerial = [world, local]);
  }
  if (!HEL) return (aerial = [world]);
  // City of Helsinki true-colour orthophoto (5 cm, 2025): only inside the city, Esri underneath elsewhere.
  const city = L.addImageryProvider(new Cesium.WebMapServiceImageryProvider({
    url: 'https://kartta.hel.fi/ws/geoserver/avoindata/wms',
    layers: 'avoindata:Ortoilmakuva_2025_5cm',
    parameters: { format: 'image/jpeg', transparent: false },
    rectangle: Cesium.Rectangle.fromDegrees(24.78, 60.09, 25.27, 60.30),
    minimumLevel: 11, maximumLevel: 20,
    credit: 'Orthophoto © City of Helsinki (CC BY 4.0)' }), 2);
  aerial = [world, city];
  return aerial;
}

function loadTexturedBuildings() {
  if (!HEL) return Promise.resolve(null);
  if (texturedBuildings) return texturedBuildings;
  texturedBuildings = Cesium.Cesium3DTileset.fromUrl(TILESETS.texturedBuildings, { maximumScreenSpaceError: PHONE ? 20 : 14 })
    .then((ts) => {
      ts.customShader = buildingShader;
      ts.show = S.real;
      window.texturedBuildings = scene.primitives.add(ts);
      return ts;
    })
    .catch((e) => { console.error('textured buildings failed', e); return null; });
  return texturedBuildings;
}

// Snow on roofs (faces pointing up) and, at night, lit windows on the walls: a window grid of ~2.8 m ×
// 3.2 m storeys laid along each wall, each window randomly lit, warm or cool.
const buildingShader = new Cesium.CustomShader({
  uniforms: {
    u_snow: { type: Cesium.UniformType.FLOAT, value: 0 },
    u_night: { type: Cesium.UniformType.FLOAT, value: 0 },
  },
  fragmentShaderText: `
    float h21(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
    void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
      vec3 up = normalize(fsInput.attributes.positionWC);
      vec3 nWC = normalize(czm_inverseViewRotation * fsInput.attributes.normalEC);
      float upness = dot(nWC, up);
      material.diffuse = mix(material.diffuse, vec3(0.92, 0.94, 0.97), u_snow * smoothstep(0.45, 0.8, upness));
      if (u_night > 0.01 && abs(upness) < 0.35) {
        vec3 pMC = fsInput.attributes.positionMC;
        vec3 upMC = normalize((czm_inverseModel * vec4(up, 0.0)).xyz);
        vec3 nMC = normalize((czm_inverseModel * vec4(nWC, 0.0)).xyz);
        vec3 side = normalize(cross(upMC, nMC));
        vec2 cell = vec2(dot(pMC, side) / 2.8, dot(pMC, upMC) / 3.2);
        vec2 id = floor(cell), f = fract(cell);
        float win = step(0.22, f.x) * step(f.x, 0.78) * step(0.28, f.y) * step(f.y, 0.8);
        float lit = step(0.52, h21(id + floor(nMC.xy * 7.0)));
        vec3 warm = mix(vec3(1.0, 0.74, 0.42), vec3(0.8, 0.88, 1.0), step(0.8, h21(id + 3.7)));
        material.diffuse *= 1.0 - 0.45 * u_night;
        material.emissive += warm * win * lit * u_night * (0.55 + 0.45 * h21(id + 9.1));
      }
    }`,
});

// Trees: snow on upward-facing foliage; in the leafless months crowns thin out and go grey-brown.
const treeShader = new Cesium.CustomShader({
  uniforms: {
    u_snow: { type: Cesium.UniformType.FLOAT, value: 0 },
    u_bare: { type: Cesium.UniformType.FLOAT, value: 0 },
    u_tactical: { type: Cesium.UniformType.FLOAT, value: 0 },
  },
  fragmentShaderText: `
    float h31(vec3 p) { return fract(sin(dot(p, vec3(12.99, 78.23, 37.71))) * 43758.5453); }
    void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
      vec3 c = material.diffuse;
      float sum = c.r + c.g + c.b + 1e-4;
      if (u_bare > 0.0 && c.g / sum > 0.39) { // green-dominant texels are foliage
        // Street & park trees (bright broadleaf crowns) drop their leaves. The forest layer uses one generic
        // dark-leaved model for every species (spruce, pine, birch…): it thins less and keeps some green.
        float evergreen = 1.0 - smoothstep(0.24, 0.34, sum);
        float drop = u_bare * mix(0.8, 0.55, evergreen);
        if (h31(floor(fsInput.attributes.positionMC * 2.5)) < drop) discard;
        vec3 twig = vec3(0.34, 0.30, 0.27) * (0.8 + sum);
        material.diffuse = mix(c, mix(twig, c * vec3(0.85, 0.85, 0.75), 0.45 * evergreen), u_bare);
      }
      vec3 up = normalize(fsInput.attributes.positionWC);
      float upness = dot(normalize(czm_inverseViewRotation * fsInput.attributes.normalEC), up);
      material.diffuse = mix(material.diffuse, vec3(0.93, 0.95, 0.98), u_snow * smoothstep(0.1, 0.7, upness) * 0.8);
      material.diffuse = mix(material.diffuse, vec3(0.16, 0.30, 0.27) * (0.4 + dot(c, vec3(0.6))), u_tactical);
    }`,
});

function applyRealLight() {
  // Direct sun while it's up; after dusk a dim, cool "moon + city glow" from high in the south so the city stays legible.
  const up = S.sunEl > CMath.toRadians(-2);
  const dir = up ? Cartesian3.negate(S.sunWC, new Cartesian3()) : Cartesian3.negate(enuToWC(0.2, -0.5, 0.85), new Cartesian3());
  scene.light = new Cesium.DirectionalLight({
    direction: dir,
    color: up ? S.lightCol : Color.fromCssColorString('#9fb3d9'),
    intensity: up ? 0.8 + 1.5 * S.sunAmt : 0.55,
  });
  const ibl = 0.25 + 0.75 * S.day;
  for (const ts of [window.texturedBuildings, window.buildings, ...trees.map((t) => t.ts)]) {
    if (ts?.imageBasedLighting) ts.imageBasedLighting.imageBasedLightingFactor = new Cartesian2(ibl, ibl);
  }
  // ground photo dims with the daylight (the globe isn't lit by the scene light)
  // snow cover: the summer photo is lifted and desaturated towards white (gamma < 1 brightens the darks)
  // (snow at night still glows under the street lights and the sky's city glow)
  const b = (0.16 + 0.9 * S.day * (1 - 0.3 * S.overcast)) * (1 + 0.35 * S.snowCover) + 0.22 * S.snowCover * (1 - S.day);
  for (const l of aerial ?? []) Object.assign(l, { brightness: b, contrast: 1.05 - 0.25 * S.snowCover,
    saturation: (0.75 + 0.25 * S.day - 0.3 * S.overcast) * (1 - 0.75 * S.snowCover), gamma: 1 - 0.35 * S.snowCover });
  scene.skyAtmosphere.show = true;
  scene.skyAtmosphere.saturationShift = -0.75 * S.overcast;
  scene.skyAtmosphere.brightnessShift = -0.35 * S.overcast;
  scene.skyBox.show = S.overcast < 0.85; // stars through the gaps
  if (scene.sun) scene.sun.show = S.overcast < 0.8;
  if (scene.moon) scene.moon.show = S.overcast < 0.8;
  scene.globe.showGroundAtmosphere = true;
  viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(simTime())); // Cesium's sky follows the same clock
  setShadows(up && S.sunEl > SUN_UP);
}

/* ---------------- Sunlight (every vision mode) ---------------- */
// The real sun for the current (or replayed) time lights the city while it's above the horizon, with real
// shadows on desktops (long and low in a Nordic December: Helsinki's noon sun is ~6° up). Weaker light and
// paler shadows under cloud. Once the sun is down the fixed studio light comes back so the city stays legible.
// Real mode always uses the real sun; this layer adds its shadows there too.
const sunlight = { on: false, li: null };
const SUN_UP = CMath.toRadians(0.5);
function setShadows(on) {
  const want = on && sunlight.on && !PHONE;
  if (viewer.shadows !== want) viewer.shadows = want;
  if (!want) return;
  const sm = scene.shadowMap;
  sm.maximumDistance = 6000; sm.size = 2048; sm.softShadows = true;
  sm.darkness = CMath.clamp(0.3 + 0.55 * S.overcast, 0.3, 0.85); // higher = paler; overcast light is diffuse
}
function applySunlight() {
  if (S.real) return;
  const up = sunlight.on && S.sunEl > SUN_UP;
  if (up) {
    // a floor under the intensity: the basemap palette was tuned for the 2.4 studio light, and a grazing
    // winter sun alone would leave every façade facing away from it black
    scene.light = new Cesium.DirectionalLight({ direction: Cartesian3.negate(S.sunWC, new Cartesian3()), color: S.lightCol,
      intensity: 1.3 + 1.4 * S.sunAmt });
    viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(simTime())); // Cesium's sun disc in the same place
  } else if (scene.light !== studioLight) scene.light = studioLight;
  setShadows(up);
  if (sunlight.li) {
    const n = sunlight.li.querySelector('.n'), deg = Math.round(CMath.toDegrees(S.sunEl));
    if (n) n.textContent = S.sunEl > SUN_UP ? `sun ${deg}° up` : 'sun down';
  }
}
function setSunlight(on) {
  sunlight.on = on;
  sunlight.li?.classList.toggle('off', !on);
  if (S.real) applyRealLight(); else applySunlight();
}

function setReal(on) {
  S.real = on;
  const base = viewer.imageryLayers.get(0);
  if (on) {
    for (const l of aerialLayers()) l.show = true;
    if (base) base.show = false;
    loadTexturedBuildings().then((ts) => {
      if (!ts) return;
      ts.show = S.real;
      if (window.buildings) window.buildings.show = !S.real;
    });
    scene.backgroundColor = Color.BLACK;
    applyRealLight();
  } else {
    for (const l of aerial ?? []) l.show = false;
    if (base) base.show = true;
    if (window.texturedBuildings) window.texturedBuildings.show = false;
    if (window.buildings) window.buildings.show = true;
    applySunlight();
    scene.skyBox.show = true;
    if (scene.sun) scene.sun.show = true;
    scene.skyAtmosphere.saturationShift = scene.skyAtmosphere.brightnessShift = 0;
    for (const ts of [window.buildings, ...trees.map((t) => t.ts)]) {
      if (ts?.imageBasedLighting) ts.imageBasedLighting.imageBasedLightingFactor = new Cartesian2(1, 1);
    }
  }
  for (const t of trees) if (t.ts) t.ts.style = treeStyle();
  updateSky();
}
window.addEventListener('visionmode', (e) => setReal(e.detail === 'real'));
// building clicks: the textured tileset carries the same attributes, so the dossier card keeps working
window.realism = { state: S, weather: W, setReal };

/* ---------------- 3D city: trees, bridges ---------------- */
const trees = [
  { label: 'Trees (street & park)', url: TILESETS.streetTrees, sse: 16 },
  { label: 'Trees (forest, LiDAR)', url: TILESETS.forestTrees, sse: PHONE ? 32 : 20 },
];
const treeStyle = () => (S.real ? undefined : new Cesium.Cesium3DTileStyle({ color: "color('#8fb5a3')" }));
function toggleTileset(entry, make) {
  entry.on = !entry.on;
  entry.li.classList.toggle('off', !entry.on);
  if (entry.on && !entry.loading) {
    entry.loading = Cesium.Cesium3DTileset.fromUrl(entry.url, { maximumScreenSpaceError: entry.sse })
      .then((ts) => { make?.(ts); entry.ts = scene.primitives.add(ts); ts.show = entry.on; })
      .catch((e) => console.error(`${entry.label} failed`, e));
  }
  if (entry.ts) entry.ts.show = entry.on;
}
for (const t of trees) t.toggle = () => toggleTileset(t, (ts) => { ts.customShader = treeShader; ts.style = treeStyle(); });
const bridges = { label: 'Bridges (3D)', url: TILESETS.bridges, sse: 16 };
bridges.toggle = () => toggleTileset(bridges);

/* ---------------- Sea surface ---------------- */
// The HSY sea-area polygon (islands as holes), draped on the terrain. Its material draws moving water:
// layered wave normals, sky reflection with Fresnel, sun glint, whitecaps in strong wind.
// Draped, not a flat sheet at sea level: the city's terrain fills harbour basins at 1–2 m (interpolated
// from the quays) and reads up to ~0.8 m of noise over open water, so no single height works.
// (A globe material with a mask texture was tried first: Cesium doesn't count material textures in the
// globe's 16 texture units, so with aerial imagery it fails to link.)
const sea = { on: false, prims: [], li: null, loading: null };
// A draped (ground) primitive gives its material no eye position, only texture coordinates spanning the
// polygon's bounding rectangle. So each sea polygon gets its own primitive + material that knows that
// rectangle, and the shader works in local east/north/up metres around the city centre.
const M_PER_RAD = new Cartesian2(111320 * Math.cos(CMath.toRadians(ORIGIN.lat)) * (180 / Math.PI), 110540 * (180 / Math.PI));
const SEA_GLSL = `
  float wh(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vn(vec2 p) {
    vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
    return mix(mix(wh(i), wh(i + vec2(1.0, 0.0)), u.x), mix(wh(i + vec2(0.0, 1.0)), wh(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float waves(vec2 p, float t, float detail) {
    float h = vn(p * 0.035 + vec2(t * 0.018, t * 0.011));
    h += 0.5 * vn(p * 0.09 - vec2(t * 0.03, -t * 0.021));
    h += 0.25 * vn(p * 0.27 + vec2(t * 0.055, t * 0.047)) * detail;
    h += 0.13 * vn(p * 0.8 - vec2(t * 0.09, t * 0.07)) * detail;
    return h;
  }
  czm_material czm_getMaterial(czm_materialInput mi) {
    czm_material m = czm_getDefaultMaterial(mi);
    // texture coordinates → lon/lat inside this polygon's rectangle → metres east/north of the city centre
    vec2 ll = mix(rect.xy, rect.zw, mi.st);
    vec2 p = (ll - origin) * mPerRad;
    vec3 toEye = camENU - vec3(p, 1.0);
    float dist = length(toEye);
    vec3 v = toEye / dist;
    float detail = 1.0 / (1.0 + dist / 900.0);
    float e = 0.8, amp = (0.8 + wind * 0.18) * (0.3 + 0.7 * detail);
    float hx = waves(p + vec2(e, 0.0), time, detail) - waves(p - vec2(e, 0.0), time, detail);
    float hy = waves(p + vec2(0.0, e), time, detail) - waves(p - vec2(0.0, e), time, detail);
    vec3 n = normalize(vec3(-hx * amp * 3.5, -hy * amp * 3.5, 2.0 * e));
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(n, v), 0.0), 5.0);
    float hgt = waves(p, time, detail) / 1.88;
    vec3 col = mix(deepCol * (0.8 + 0.45 * hgt), skyCol, clamp(0.05 + fres * 1.15, 0.0, 0.9));
    vec3 r = reflect(-v, n);
    float glint = pow(max(dot(r, sunENU), 0.0), 350.0) * 2.5 + pow(max(dot(r, sunENU), 0.0), 24.0) * 0.12;
    col += glint * sunAmt * vec3(1.0, 0.93, 0.8);
    float caps = smoothstep(1.35, 1.6, waves(p * 0.6, time * 1.3, 1.0)) * clamp((wind - 6.0) / 8.0, 0.0, 1.0) * detail;
    col = mix(col, vec3(0.85, 0.88, 0.9) * (0.3 + 0.7 * light), caps * 0.7);
    m.diffuse = col;
    m.alpha = seaAlpha;
    return m;
  }`;
const seaMaterial = (rect) => new Cesium.Material({
  fabric: {
    uniforms: {
      rect: new Cartesian4(rect.west, rect.south, rect.east, rect.north),
      origin: new Cartesian2(CMath.toRadians(ORIGIN.lon), CMath.toRadians(ORIGIN.lat)), mPerRad: M_PER_RAD,
      camENU: new Cartesian3(), sunENU: new Cartesian3(0, -0.6, 0.8),
      time: 0, wind: 4, light: 1, sunAmt: 1, seaAlpha: 0.85, skyCol: S.skyCol, deepCol: S.deepCol,
    },
    source: SEA_GLSL,
  },
  translucent: true,
});
async function buildSea() {
  const { polys } = await (await fetch('api/sea')).json();
  const ring = (r) => Cartesian3.fromDegreesArray(r.flat());
  for (const p of polys) {
    const outer = ring(p[0]);
    const material = seaMaterial(Cesium.Rectangle.fromCartesianArray(outer));
    const prim = scene.primitives.add(new Cesium.GroundPrimitive({
      geometryInstances: new Cesium.GeometryInstance({
        geometry: new Cesium.PolygonGeometry({
          polygonHierarchy: new Cesium.PolygonHierarchy(outer, p.slice(1).map((h) => new Cesium.PolygonHierarchy(ring(h)))),
          vertexFormat: Cesium.EllipsoidSurfaceAppearance.VERTEX_FORMAT,
        }),
      }),
      appearance: new Cesium.EllipsoidSurfaceAppearance({ material, aboveGround: false }),
      classificationType: Cesium.ClassificationType.TERRAIN,
      asynchronous: true,
    }));
    prim.show = sea.on;
    sea.prims.push({ prim, material });
  }
  updateUniforms();
}
function setSea(on) {
  sea.on = on;
  sea.li?.classList.toggle('off', !on);
  if (on && !sea.loading) sea.loading = buildSea().catch((e) => console.error('sea failed', e));
  for (const { prim } of sea.prims) prim.show = on;
}
// per frame: camera position (local metres, double precision on the CPU) and time
const _rel = new Cartesian3(), t0 = performance.now();
scene.preRender.addEventListener(() => {
  if (!sea.on || !sea.prims.length) return;
  Cartesian3.subtract(scene.camera.positionWC, ORIGIN_WC, _rel);
  const cam = new Cartesian3(Cartesian3.dot(_rel, EAST), Cartesian3.dot(_rel, NORTH), Cartesian3.dot(_rel, UP));
  const time = ((performance.now() - t0) / 1000) % 20000;
  for (const { material: m } of sea.prims) { m.uniforms.camENU = cam; m.uniforms.time = time; }
});

function updateUniforms() {
  const month = new Date(simTime()).getMonth(); // 0 = Jan
  const bare = month >= 10 || month <= 2 ? 1 : month === 3 ? 0.6 : 0; // Nov–Mar leafless, April budding
  treeShader.setUniform('u_snow', S.real ? S.snowCover : 0);
  treeShader.setUniform('u_bare', bare);
  treeShader.setUniform('u_tactical', S.real ? 0 : 0.55);
  buildingShader.setUniform('u_snow', S.snowCover);
  buildingShader.setUniform('u_night', S.real ? S.night : 0);
  const sun = S.real ? S.sunENU : new Cartesian3(-0.57, -0.43, 0.62);
  for (const { material: m } of sea.prims) {
    const u = m.uniforms;
    if (S.real) {
      Object.assign(u, { skyCol: S.skyCol, deepCol: S.deepCol, sunENU: sun, sunAmt: S.sunAmt, light: 0.2 + 0.8 * S.day, seaAlpha: 0.88 });
    } else { // tactical modes: a dark, quietly moving sea that doesn't compete with the tracks
      Object.assign(u, { skyCol: new Cartesian3(0.1, 0.17, 0.19), deepCol: new Cartesian3(0.015, 0.045, 0.055), sunENU: sun, sunAmt: 0.25, light: 0.35, seaAlpha: 0.75 });
    }
    u.wind = W.wind;
  }
}

/* ---------------- Clouds ---------------- */
// Cumulus impostors over a 44 km box around the city, drifting with the wind. Count follows the cloud
// cover. The deck sits at 1.9–3 km, higher than real winter stratus (often 300–800 m), so the city
// stays visible from the usual viewing heights.
const clouds = { on: false, coll: null, items: [], li: null, last: performance.now() };
const BOX = 22000; // half-size, m
function rnd(i, k) { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); }
function updateClouds() {
  if (!clouds.on) return;
  if (!clouds.coll) clouds.coll = scene.primitives.add(new Cesium.CloudCollection({ noiseDetail: 16.0 }));
  const want = Math.round((PHONE ? 80 : 180) * S.overcast ** 0.8);
  const c = clouds.coll;
  while (clouds.items.length < want) {
    const i = clouds.items.length;
    const w = 1400 + rnd(i, 1) * 2600, h = 500 + rnd(i, 2) * 700;
    clouds.items.push({
      w, h, e: (rnd(i, 3) * 2 - 1) * BOX, n: (rnd(i, 4) * 2 - 1) * BOX, alt: 1900 + rnd(i, 5) * 1100,
      cloud: c.add({ position: ORIGIN_WC, scale: new Cartesian2(w, h), maximumSize: new Cartesian3(w * 0.95, h, h * 0.9),
        slice: 0.3 + rnd(i, 6) * 0.12, brightness: 1 }),
    });
  }
  // never removed, only hidden: CloudCollection.remove leaves holes its next update trips over ("setting
  // '_dirty'"), which stopped the render loop when the sky cleared (seen in Boston at 2 % cloud)
  clouds.items.forEach((it, k) => { it.cloud.show = k < want; });
  const grey = CMath.clamp(1 - S.overcast * 0.15 - (S.rain + S.snow) * 0.25, 0.6, 1);
  const spread = 1 + 0.9 * S.overcast ** 2; // a heavy overcast merges into a deck
  const bright = (0.12 + 0.88 * S.day) * grey;
  const tint = S.real ? Color.fromCartesian4(new Cartesian4(1, 0.97 - (1 - S.day) * 0.1, 0.95 - (1 - S.day) * 0.15, 1)) : Color.fromCssColorString('#9fb6bb');
  for (const it of clouds.items) {
    if (!it.cloud.show) continue;
    it.cloud.brightness = S.real ? bright : 0.35;
    it.cloud.color = tint;
    it.cloud.scale = new Cartesian2(it.w * spread, it.h * Math.sqrt(spread));
    it.cloud.maximumSize = new Cartesian3(it.w * spread * 0.95, it.h * Math.sqrt(spread), it.h * 0.9);
  }
  placeClouds();
}
function placeClouds() {
  // wind direction is where it comes FROM: drift the other way
  const now = performance.now(), dt = Math.min(5, (now - clouds.last) / 1000);
  clouds.last = now;
  const to = CMath.toRadians(W.windDir + 180), speed = W.wind * 2.2; // winds aloft ≈ 2× surface wind
  const de = Math.sin(to) * speed * dt, dn = Math.cos(to) * speed * dt;
  for (const it of clouds.items) {
    it.e += de; it.n += dn;
    if (it.e > BOX) it.e -= 2 * BOX; if (it.e < -BOX) it.e += 2 * BOX;
    if (it.n > BOX) it.n -= 2 * BOX; if (it.n < -BOX) it.n += 2 * BOX;
    const lon = ORIGIN.lon + it.e / (111320 * Math.cos(CMath.toRadians(ORIGIN.lat))), lat = ORIGIN.lat + it.n / 110540;
    it.cloud.position = Cartesian3.fromDegrees(lon, lat, it.alt);
  }
}
setInterval(() => { if (clouds.on && clouds.items.length) placeClouds(); }, 250);
function setClouds(on) {
  clouds.on = on;
  clouds.li?.classList.toggle('off', !on);
  if (clouds.coll) clouds.coll.show = on;
  updateClouds();
}

/* ---------------- Rain, sleet, snow, haze ---------------- */
// One post-process pass ahead of the vision-mode shaders: depth haze from visibility (sky greys out with
// the cloud cover), wind-slanted rain streaks or drifting snowflakes in three depth layers, and
// lightning flashes in thunderstorms.
const FX_GLSL = `
  uniform sampler2D colorTexture;
  uniform sampler2D depthTexture;
  in vec2 v_textureCoordinates;
  uniform float u_time, u_rain, u_snow, u_slant, u_fog, u_skyFog, u_flash, u_day;
  uniform vec3 u_fogColor;
  float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float rainLayer(vec2 uv, float scale, float speed, float density) {
    uv.x += uv.y * u_slant;
    vec2 g = uv * vec2(scale, scale * 0.12);
    g.y += u_time * speed;
    vec2 id = floor(g), f = fract(g);
    float r = h(id);
    float x = abs(f.x - (0.15 + 0.7 * fract(r * 13.7)));
    float streak = (1.0 - smoothstep(0.0, 0.06, x)) * smoothstep(0.0, 0.35, f.y) * (1.0 - smoothstep(0.55, 1.0, f.y));
    return streak * step(1.0 - density, r);
  }
  float snowLayer(vec2 uv, float scale, float speed, float density) {
    uv.x += uv.y * u_slant * 0.6 + sin(u_time * 0.6 + uv.y * 4.0) * 0.015;
    vec2 g = uv * scale;
    g.y += u_time * speed;
    vec2 id = floor(g), f = fract(g) - 0.5;
    float r = h(id);
    vec2 o = vec2(h(id + 1.3), h(id + 7.1)) - 0.5;
    o.x += sin(u_time * (0.7 + r) + r * 6.28) * 0.18;
    float d = length(f - o * 0.6);
    return (1.0 - smoothstep(0.0, 0.11 * (0.45 + r), d)) * step(1.0 - density, r);
  }
  void main() {
    vec4 c = texture(colorTexture, v_textureCoordinates);
    float depth = czm_readDepth(depthTexture, v_textureCoordinates);
    if (depth >= 1.0) {
      c.rgb = mix(c.rgb, u_fogColor, u_skyFog);
    } else {
      vec4 ec = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
      float f = 1.0 - exp(-length(ec.xyz) * u_fog);
      c.rgb = mix(c.rgb, u_fogColor, clamp(f, 0.0, 0.97));
    }
    vec2 uv = gl_FragCoord.xy / czm_viewport.w;
    float lum = 0.35 + 0.65 * u_day;
    if (u_rain > 0.0) {
      float s = rainLayer(uv, 90.0, 9.0, 0.35 * u_rain) * 0.22
              + rainLayer(uv + 0.37, 55.0, 6.5, 0.30 * u_rain) * 0.28
              + rainLayer(uv + 0.71, 30.0, 4.5, 0.22 * u_rain) * 0.32;
      c.rgb = mix(c.rgb, vec3(0.78, 0.82, 0.88) * lum, clamp(s, 0.0, 0.6));
      c.rgb *= 1.0 - 0.12 * u_rain;
    }
    if (u_snow > 0.0) {
      float s = snowLayer(uv, 38.0, 0.55, 0.55 * u_snow) * 0.75
              + snowLayer(uv + 0.43, 22.0, 0.4, 0.5 * u_snow) * 0.85
              + snowLayer(uv + 0.19, 11.0, 0.28, 0.35 * u_snow);
      c.rgb = mix(c.rgb, vec3(0.95, 0.97, 1.0) * lum, clamp(s, 0.0, 0.9));
    }
    c.rgb += u_flash * vec3(0.75, 0.8, 1.0);
    out_FragColor = c;
  }`;
const fx = { on: false, li: null, flash: 0, nextFlash: 0 };
const fxStage = scene.postProcessStages.add(new Cesium.PostProcessStage({
  fragmentShader: FX_GLSL,
  uniforms: {
    u_time: () => ((performance.now() - t0) / 1000) % 3600,
    u_rain: () => (fx.on ? S.rain : 0),
    u_snow: () => (fx.on ? S.snow : 0),
    // wind across the view slants the streaks
    u_slant: () => CMath.clamp(Math.sin(CMath.toRadians(W.windDir + 180) - scene.camera.heading) * W.wind * 0.035, -0.45, 0.45),
    u_fog: () => (fx.on ? S.fogDensity : 0),
    u_skyFog: () => (fx.on ? S.skyFog : 0),
    // haze takes the colour of the horizon sky: pale blue on clear days, grey under cloud, dark at night
    u_fogColor: () => new Cartesian3(...[0.62, 0.7, 0.8].map((v, i) => (v + ([0.7, 0.72, 0.75][i] - v) * S.overcast) * (0.1 + 0.9 * S.day))),
    u_day: () => (S.real ? S.day : 0.6),
    u_flash: () => {
      if (!fx.on || !S.thunder) return 0;
      const now = performance.now();
      if (now > fx.nextFlash) { fx.flash = 0.9; fx.nextFlash = now + 4000 + Math.random() * 14000; }
      fx.flash *= 0.86;
      return fx.flash > 0.02 ? fx.flash * (Math.random() > 0.3 ? 1 : 0.2) : 0;
    },
  },
}));
fxStage.enabled = false;
function setFx(on) {
  fx.on = on;
  fx.li?.classList.toggle('off', !on);
  fxStage.enabled = on;
}

/* ---------------- sensor list rows ---------------- */
function row(label, color, note, onclick) {
  const li = document.createElement('li');
  li.className = 'off';
  li.innerHTML = `<span class="sw" style="background:${color}"></span>${label}<span class="n">${note}</span>`;
  li.onclick = onclick;
  $('layers').appendChild(li);
  return li;
}
// wait until app.js has drawn its own rows (it only builds them into an empty list)
const waitList = setInterval(() => {
  if (!$('layers').children.length) return;
  clearInterval(waitList);
  if (HEL) {
    for (const t of trees) t.li = row(t.label, '#5f9c6c', '3D', t.toggle);
    bridges.li = row(bridges.label, '#a9b4bd', 'LOD3', bridges.toggle);
    sea.li = row('Sea surface', '#2c7fa8', 'live wind', () => setSea(!sea.on));
  }
  clouds.li = row('Clouds', '#cfd8de', 'live', () => setClouds(!clouds.on));
  fx.li = row('Rain, snow & haze', '#9cc3e6', 'live', () => setFx(!fx.on));
  sunlight.li = row('Sunlight', '#ffd27a', '', () => setSunlight(!sunlight.on));
  applySunlight();
}, 300);

updateSky();
setInterval(updateSky, 1000);
