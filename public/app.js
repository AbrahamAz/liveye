/* global Cesium */
const { Cartesian3, Color, Math: CMath, Matrix4, Transforms, HeadingPitchRoll, DistanceDisplayCondition } = Cesium;

// City of Helsinki open 3D data (same sources as kartta.hel.fi/3d, CORS-enabled).
const HELSINKI_BUILDINGS = // LOD2 (real roof shapes), untextured, ~14 MB for the centre
  'https://kartta.hel.fi/3d/datasource-data/16fc3fd5-df6d-4f48-bfd5-9aeee430a02f/tileset.json';
const HELSINKI_TERRAIN = 'https://kartta.hel.fi/3d/datasource-data/4383570b-33a3-4a9f-ae16-93373aff5ffa/';
const BASEMAP = 'https://services.arcgisonline.com/arcgis/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';

// Heights are N2000-style (sea level ≈ 0), matching Helsinki's terrain + buildings.
const ABOVE_GROUND = 3; // point markers float this far above the street
// Ground range per city (absolute metres): Helsinki 0–90 m; Swiss cities sit 250–900 m up (server/cities.js)
const GROUND = (window.CITY ?? {}).ground ?? { min: 0, max: 90, fallback: 8, water: 1.0 };
const FALLBACK_GROUND = GROUND.fallback;
const MODEL_RANGE = 2500; // m: closer than this → 3D models; farther → dots
// window.CITY is set in index.html by the server (server/cities.js); Helsinki when missing.
const CITY = window.CITY ?? { id: 'helsinki', name: 'Helsinki', center: { lat: 60.1699, lon: 24.9384 },
  home: { lon: 24.958, lat: 60.128, alt: 1700, heading: -12, pitch: -22 }, homePhone: { lon: 24.950, lat: 60.135, alt: 2300, heading: -8, pitch: -38 } };
const HEL_CITY = CITY.id === 'helsinki';

/* ---------------- Viewer ---------------- */
// The LivEye globe page (landing.js) creates the viewer and flies down; this module then takes it over.
const viewer = window.viewer ?? new Cesium.Viewer('map', {
  baseLayer: new Cesium.ImageryLayer(
    new Cesium.UrlTemplateImageryProvider({
      url: BASEMAP,
      maximumLevel: 16,
      credit: 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors',
    }),
  ),
  baseLayerPicker: false,
  geocoder: false,
  homeButton: false,
  sceneModePicker: false,
  navigationHelpButton: false,
  animation: false,
  timeline: false,
  fullscreenButton: false,
  infoBox: false,
  selectionIndicator: false,
  showRenderLoopErrors: false, // handled below (logged and restarted) instead of a blocking error panel
});
const scene = viewer.scene;
window.viewer = viewer; // handy in devtools
// Cesium stops rendering for good after one failed frame. Seen once in Tallinn while building tiles streamed
// in ("Invalid array length" in the frustum split, i.e. one non-finite bounding volume for a frame): log what
// was drawn, then restart; at most 5 restarts a minute so a persistent fault can't spin.
const renderRestarts = [];
scene.renderError.addEventListener((_s, e) => {
  const bad = scene.frameState.commandList.filter((c) => c.boundingVolume && !(Number.isFinite(c.boundingVolume.radius) && Number.isFinite(c.boundingVolume.center?.x)));
  console.error('render error', e?.message ?? e, bad.length ? { badCommands: bad.map((c) => c.owner?.constructor?.name) } : '');
  const now = Date.now();
  while (renderRestarts.length && now - renderRestarts[0] > 60_000) renderRestarts.shift();
  if (renderRestarts.length < 5) { renderRestarts.push(now); setTimeout(() => { viewer.useDefaultRenderLoop = true; }, 500); }
});
window.groundAt = (lon, lat) => groundAt(lon, lat);
window.groundKnown = (lon, lat) => groundKnown(lon, lat);

scene.globe.baseColor = Color.fromCssColorString('#1b1d20');
scene.backgroundColor = Color.fromCssColorString('#0b0d10');
scene.globe.enableLighting = false; // keep the basemap evenly lit day and night
scene.globe.depthTestAgainstTerrain = true; // vehicles hide behind hills/buildings properly
scene.globe.maximumScreenSpaceError = matchMedia('(max-width: 760px)').matches ? 4 : 2.5; // lighter terrain/imagery loading (lighter still on phones)
scene.postProcessStages.fxaa.enabled = true;

// Fixed, flattering "studio sun" from the south-west so façades read clearly
// (the real December sun in Helsinki barely clears the horizon).
{
  const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(CITY.center.lon, CITY.center.lat));
  const az = CMath.toRadians(215), el = CMath.toRadians(38);
  const toSun = new Cartesian3(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el));
  const dir = Matrix4.multiplyByPointAsVector(enu, Cartesian3.negate(toSun, new Cartesian3()), new Cartesian3());
  scene.light = new Cesium.DirectionalLight({ direction: Cartesian3.normalize(dir, dir), intensity: 2.4 });
}

// Other cities: flat ellipsoid ground (their buildings are extruded from it, public/buildings.js)
// Terrain: Helsinki's own, swisstopo's in Switzerland; elsewhere the flat ellipsoid
const TERRAIN = HEL_CITY ? HELSINKI_TERRAIN : CITY.terrain;
if (TERRAIN) Cesium.CesiumTerrainProvider.fromUrl(TERRAIN, { requestVertexNormals: !HEL_CITY })
  .then((tp) => (viewer.terrainProvider = tp))
  .catch((e) => console.error('terrain failed', e));

// Buildings: shaded by measured height, from dark low-rise to bright towers.
let buildings;
// 3D buildings as 3D Tiles: Helsinki's LOD2 model, swissBUILDINGS3D in Switzerland (else public/buildings.js)
const TILESET = HEL_CITY ? HELSINKI_BUILDINGS : CITY.tileset;
if (TILESET) Cesium.Cesium3DTileset.fromUrl(TILESET, { maximumScreenSpaceError: HEL_CITY ? 12 : 16 }) // same on phones: coarser settings never load the city at overview distance
  .then((ts) => {
    // swissBUILDINGS3D has no height attribute and no usable normals (the height style made it near-black): shade it,
    // unlit, from face normals taken from screen-space derivatives — light roofs, walls by their angle to the sun.
    if (!HEL_CITY) ts.customShader = new Cesium.CustomShader({
      lightingModel: Cesium.LightingModel.UNLIT,
      fragmentShaderText: `
        void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
          vec3 p = fsInput.attributes.positionEC;
          vec3 n = normalize(cross(dFdx(p), dFdy(p)));
          float sun = max(dot(n, normalize(czm_lightDirectionEC)), 0.0);
          float roof = smoothstep(0.6, 0.9, abs(dot(n, normalize((czm_view * vec4(normalize(fsInput.attributes.positionWC), 0.0)).xyz))));
          // the slate palette of the other cities' buildings (hud.js): darker walls, lighter roofs
          vec3 base = mix(vec3(0.20, 0.26, 0.28), vec3(0.33, 0.42, 0.44), roof);
          material.diffuse = base * (0.75 + 0.6 * sun);
        }`,
    });
    else ts.style = new Cesium.Cesium3DTileStyle({
      color: {
        conditions: [
          ['${height} === undefined', 'color("#66707d")'], // some features lack a measured height
          ['${height} >= 45', 'color("#eef3fa")'],
          ['${height} >= 28', 'color("#c3ceda")'],
          ['${height} >= 18', 'color("#9eabba")'],
          ['${height} >= 10', 'color("#7f8b9a")'],
          ['true', 'color("#66707d")'],
        ],
      },
    });
    buildings = window.buildings = scene.primitives.add(ts);
  })
  .catch((e) => console.error('buildings failed', e));

// Terrain height at a point (from loaded terrain tiles; cheap, CPU-side).
// Clamped to Helsinki's real relief: coarse tiles during load can return junk.
const groundAt = (lon, lat) => groundKnown(lon, lat) ?? FALLBACK_GROUND;
// null while no terrain tile covers the spot yet: markers stay hidden until they can sit in the right place
const groundKnown = (lon, lat) => {
  const h = scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat));
  return h == null ? null : CMath.clamp(h, GROUND.min, GROUND.max);
};
// Ground markers in every layer: pinned to the terrain (a marker floating at a fixed height slides off its
// spot when the camera tilts) and depth-tested, so anything behind a building or hill is hidden.
// Anchored at the bottom edge: a billboard is drawn at its anchor's depth, so with a centred anchor the
// ground just in front of the spot clips the lower half in tilted views.
window.GROUND_PIN = { heightReference: Cesium.HeightReference.RELATIVE_TO_TERRAIN, disableDepthTestDistance: 0, verticalOrigin: Cesium.VerticalOrigin.BOTTOM };

// Opening view per city (server/cities.js: home / homePhone). Portrait phones start further back.
const PHONE = matchMedia('(max-width: 760px)').matches;
const cityHome = (h) => ({ destination: Cartesian3.fromDegrees(h.lon, h.lat, h.alt),
  orientation: { heading: CMath.toRadians(h.heading), pitch: CMath.toRadians(h.pitch), roll: 0 } });
const HOME = cityHome(PHONE ? CITY.homePhone ?? CITY.home : CITY.home);
viewer.camera.setView(HOME);
window.homeView = () => viewer.camera.flyTo({ ...HOME, duration: 1.6 });

/* ---------------- Layers ---------------- */
// HSL brand colours for public transport modes.
// `fleet` → vehicle drawn as real-size model section(s) placed along its GTFS route.
const LAYERS = {
  metro: { label: 'Metro', color: '#FF6319', size: 11 },
  tram: { label: 'Tram', color: '#00985F', size: 9 },
  train: { label: 'Commuter train (HSL)', color: '#8C4799', size: 10 },
  bus: { label: 'Bus', color: '#007AC9', size: 6 },
  ferry: { label: 'Ferry (HSL)', color: '#00B9E4', size: 10 },
  vrTrain: { label: 'Trains (Digitraffic)', color: '#d4a5ff', size: 10 },
  ships: { label: 'Ships (AIS)', color: '#7fe3ff', size: 9 },
  planes: { label: 'Aircraft', color: '#ffd84d', size: 0, model: 'models/airliner.glb' },
};

// lane: metres right of the route centreline (Finland drives on the right).
// pitch: spacing between section centres. Rear cab = cab model turned 180°.
const TRAM_CAB = { url: 'models/tram-cab.glb', len: 9.0 }, TRAM_MID = { url: 'models/tram-mid.glb', len: 9.0 };
const METRO_CAB = { url: 'models/metro-cab.glb', len: 22.0 }, METRO_MID = { url: 'models/metro-mid.glb', len: 22.0 };
LAYERS.bus.fleet = { lane: 1.75, pitch: 12, sections: [{ url: 'models/bus.glb', len: 12 }] };
LAYERS.tram.fleet = { lane: 1.5, pitch: 9.2, sections: [TRAM_CAB, TRAM_MID, { ...TRAM_CAB, flip: true }] };
LAYERS.metro.fleet = { lane: 2.0, pitch: 22.5, sections: [METRO_CAB, METRO_MID, METRO_MID, { ...METRO_CAB, flip: true }] };
// trains: four 25 m cars (SBB red in Switzerland), kept on the track
const SWISS = CITY.region === 'Switzerland';
const TRAIN_CAB = { url: `models/${SWISS ? 'sbb' : 'train'}-cab.glb`, len: 25.0 }, TRAIN_MID = { url: `models/${SWISS ? 'sbb' : 'train'}-mid.glb`, len: 25.0 };
LAYERS.train.fleet = { lane: 2.2, pitch: 25.4, sections: [TRAIN_CAB, TRAIN_MID, TRAIN_MID, { ...TRAIN_CAB, flip: true }] };
if (!HEL_CITY) { // only the modes the city's feed has; Finnish rail (Digitraffic) is Helsinki's
  const modes = CITY.modes ?? ['bus', 'tram'];
  for (const m of ['metro', 'tram', 'train', 'bus', 'ferry']) if (!modes.includes(m)) delete LAYERS[m];
  delete LAYERS.vrTrain;
  if (LAYERS.train) LAYERS.train.label = CITY.trainsLabel ?? 'Trains';
  if (LAYERS.ferry) LAYERS.ferry.label = 'Ferry';
  if (CITY.ais === 'none') delete LAYERS.ships;
}
if (LAYERS.ships) LAYERS.ships.vessel = true;
if (LAYERS.ferry) LAYERS.ferry.vessel = true; // drawn as real-size ships near the camera (see placeVessel)

function dotImage(color, size) {
  const c = document.createElement('canvas'), r = Math.max(size, 2) / 2;
  c.width = c.height = Math.ceil(r * 2 + 2) * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.fillStyle = 'rgba(0,0,0,0.6)'; g.beginPath(); g.arc(r + 1, r + 1, r + 1, 0, Math.PI * 2); g.fill();
  g.fillStyle = color; g.beginPath(); g.arc(r + 1, r + 1, r, 0, Math.PI * 2); g.fill();
  return c;
}
const DOT_EYE_OFFSET = new Cartesian3(0, 0, -4);
// bottom-anchored like every ground pin: from far away a centred dot's lower half sank into the terrain
const dotOpts = (layer) => ({ image: layer.dot, width: layer.size + 2, height: layer.size + 2, eyeOffset: DOT_EYE_OFFSET,
  verticalOrigin: Cesium.VerticalOrigin.BOTTOM });

for (const [key, l] of Object.entries(LAYERS)) {
  l.key = key;
  // Billboards, not points: a point can't be nudged toward the camera, so the street just in front of it
  // clipped its lower half in tilted views. eyeOffset pulls the dot ~10 m forward: the nearby ground no
  // longer cuts it, buildings in front still hide it.
  l.points = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
  l.cesiumColor = Color.fromCssColorString(l.color);
  l.dot = dotImage(l.color, l.size);
  l.items = new Map();
  l.visible = true;
}
window.LAYERS = LAYERS; // devtools

// History mode hides the live layers without touching their on/off toggles.
let liveHidden = false;
function applyLiveVisibility() {
  for (const l of Object.values(LAYERS)) {
    const on = l.visible && !liveHidden;
    l.points.show = on;
    if (l.labels) l.labels.show = l.stems.show = on;
    for (const it of l.items.values()) if (Array.isArray(it.models)) it.models.forEach((m) => (m.show = on));
  }
}
window.setLiveHidden = (hidden) => { liveHidden = hidden; applyLiveVisibility(); };
LAYERS.planes.labels = scene.primitives.add(new Cesium.LabelCollection());
LAYERS.planes.stems = scene.primitives.add(new Cesium.PolylineCollection());

// Airliner model is A320-sized (37.6 m); scale by ADS-B emitter category.
const MIL_COLOR = Color.fromCssColorString('#ff6b5e');
const PLANE_SCALE = { A1: 0.28, A2: 0.7, A3: 1, A4: 1.2, A5: 1.75, A7: 0.4 };
const NOSE_UP_LIMIT = CMath.toRadians(15);

const farOnly = new DistanceDisplayCondition(MODEL_RANGE, Number.MAX_VALUE);
const nearOnly = new DistanceDisplayCondition(0, MODEL_RANGE);

function initialMatrix(it) {
  const pos = it.pos ?? (it.ll && Cartesian3.fromDegrees(it.ll[0], it.ll[1], it.ground ?? 0));
  return pos && Number.isFinite(pos.x) ? Transforms.eastNorthUpToFixedFrame(pos) : Matrix4.clone(Matrix4.IDENTITY);
}
function loadModel(url, it, layer, opts = {}) {
  return Cesium.Model.fromGltfAsync({
    url,
    forwardAxis: Cesium.Axis.X, // our models are built nose-along-+X (Cesium's glTF default is +Z)
    id: { layer, it },
    // Start at the vehicle's spot, never an all-zero matrix: a model drawn before its first placement with a
    // zero matrix (and minimumPixelSize) gets a NaN bounding volume, and Cesium's frustum split then throws
    // "Invalid array length" and stops rendering. Seen with ship models in Tallinn.
    modelMatrix: initialMatrix(it),
    scale: opts.scale ?? 1,
    minimumPixelSize: opts.minimumPixelSize ?? 0,
    distanceDisplayCondition: opts.distanceDisplayCondition,
    silhouetteColor: Color.WHITE,
    silhouetteSize: it === selected ? 2 : 0,
  }).then((m) => {
    m.show = layer.visible && !liveHidden;
    return scene.primitives.add(m);
  });
}

/* ---------------- Route geometry (GTFS shapes from the server) ---------------- */
const M_LAT = 110540, M_LON = 111320 * Math.cos(CMath.toRadians(CITY.center.lat)); // metres per degree
const shapes = new Map(); // idx → { lon, lat, cum } | 'loading'
const _e0 = [0, 0], _e1 = [0, 0];

function getShape(idx) {
  const s = shapes.get(idx);
  if (s && s !== 'loading') return s;
  if (!s) {
    shapes.set(idx, 'loading');
    fetch(`api/shape/${idx}`)
      .then((r) => r.json())
      .then(({ pts }) => {
        const n = pts.length / 2, lon = new Float64Array(n), lat = new Float64Array(n), cum = new Float64Array(n);
        let a = 0, b = 0;
        for (let k = 0; k < n; k++) {
          a += pts[2 * k]; b += pts[2 * k + 1];
          lon[k] = a / 1e6; lat[k] = b / 1e6;
          if (k) cum[k] = cum[k - 1] + Math.hypot((lon[k] - lon[k - 1]) * M_LON, (lat[k] - lat[k - 1]) * M_LAT);
        }
        shapes.set(idx, { lon, lat, cum });
      })
      .catch(() => shapes.delete(idx));
  }
  return null;
}

// Point at distance s along a shape → out[0]=lon, out[1]=lat.
// Beyond either end the line is extended straight, so a tram waiting at a
// terminus (s ≈ 0) still has somewhere to put its rear sections.
function along(sh, s, out) {
  const { cum, lon, lat } = sh, n = cum.length, total = cum[n - 1];
  if (s < 0 || s > total) {
    const atStart = s < 0;
    const end = atStart ? 0 : total, ref = atStart ? Math.min(8, total) : Math.max(0, total - 8);
    along(sh, end, _e0); along(sh, ref, _e1);
    const d = Math.hypot((_e0[0] - _e1[0]) * M_LON, (_e0[1] - _e1[1]) * M_LAT) || 1;
    const over = atStart ? -s : s - total; // metres past the end, extending away from `ref`
    out[0] = _e0[0] + ((_e0[0] - _e1[0]) * over) / d;
    out[1] = _e0[1] + ((_e0[1] - _e1[1]) * over) / d;
    return out;
  }
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  const t = (s - cum[lo]) / (cum[hi] - cum[lo] || 1);
  out[0] = lon[lo] + (lon[hi] - lon[lo]) * t;
  out[1] = lat[lo] + (lat[hi] - lat[lo]) * t;
  return out;
}

// Point at s, shifted `lane` metres to the right of the local direction of travel.
const _a = [0, 0], _b = [0, 0];
function alongLane(sh, s, lane, out) {
  along(sh, s, out);
  if (!lane) return out;
  along(sh, s - 2, _a); along(sh, s + 2, _b);
  const e = (_b[0] - _a[0]) * M_LON, nn = (_b[1] - _a[1]) * M_LAT, len = Math.hypot(e, nn) || 1;
  // right of forward (e, n) is (n, -e)
  out[0] += ((nn / len) * lane) / M_LON;
  out[1] += ((-e / len) * lane) / M_LAT;
  return out;
}

/* ---------------- Update + tween ---------------- */
// Shortest-path angle interpolation (radians)
const lerpAngle = (a, b, k) => a + (((b - a + Math.PI * 3) % (Math.PI * 2)) - Math.PI) * k;
const now = () => performance.now();

// Ground-hugging HSL vehicles (bus, tram, metro, commuter train).
function upsertFleet(layer, v) {
  let it = layer.items.get(v.id);
  const known = groundKnown(v.lon, v.lat);
  const ground = known ?? it?.ground ?? FALLBACK_GROUND;
  const hdg = v.hdg == null ? null : CMath.toRadians(v.hdg);
  if (!it) {
    it = { data: v, models: null, ll0: [v.lon, v.lat], ll1: [v.lon, v.lat], ll: [v.lon, v.lat],
      h0: hdg ?? 0, h1: hdg ?? 0, h: hdg ?? 0, shape: null, s0: 0, s1: 0, s: 0, t0: now(), dur: 1000, ground };
    it.prim = layer.points.add({ position: Cartesian3.fromDegrees(v.lon, v.lat, ground + ABOVE_GROUND), ...dotOpts(layer),
      id: { layer, it }, distanceDisplayCondition: layer.fleet.sections.length ? farOnly : undefined });
    layer.items.set(v.id, it);
  }
  const t = now();
  const k = Math.min(1, (t - it.t0) / it.dur);
  // raw GPS fallback track
  it.ll0 = [...it.ll]; it.ll1 = [v.lon, v.lat];
  it.h0 = it.h; if (hdg != null) it.h1 = hdg;
  // route-snapped track
  const [shape, s] = v.sn ?? [null, 0];
  const cur = it.s0 + (it.s1 - it.s0) * k;
  if (shape != null && shape === it.shape && s - cur > -15 && s - cur < 400) {
    it.s0 = cur;
    it.s1 = Math.max(s, cur); // GPS jitter must never drive a vehicle backwards
  } else {
    it.shape = shape; it.s0 = it.s1 = s; // new route variant or a jump: place directly
  }
  it.t0 = t; it.dur = 1000; it.data = v; it.ground = ground; it.seen = true;
  if (known != null) it.placed = true;
  it.prim.show = !!it.placed; // no dot until the ground under it is known
}

// Everything else (ships, Digitraffic trains, aircraft): straight-line tween.
function upsert(layer, id, lon, lat, height, data, dur, headingDeg) {
  const ground = groundAt(lon, lat);
  const to = Cartesian3.fromDegrees(lon, lat, height ?? ground + ABOVE_GROUND);
  const hdg = headingDeg == null ? null : CMath.toRadians(headingDeg - 90);
  let it = layer.items.get(id);
  if (!it) {
    it = { from: to, to, t0: now(), dur, data, pos: Cartesian3.clone(to), hFrom: hdg ?? 0, hTo: hdg ?? 0, h: hdg ?? 0, pitch: 0 };
    if (layer.key === 'planes') {
      it.label = layer.labels.add({ position: to, text: '', font: '12px system-ui', fillColor: Color.WHITE,
        outlineColor: Color.BLACK, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cesium.Cartesian2(18, -10), horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        disableDepthTestDistance: Number.POSITIVE_INFINITY, id: { layer, it } });
      it.stem = layer.stems.add({ positions: [to, to], width: 1,
        material: Cesium.Material.fromType('Color', { color: layer.cesiumColor.withAlpha(0.35) }) });
      loadModel(layer.model, it, layer, { scale: PLANE_SCALE[data.category] ?? 1, minimumPixelSize: 36 })
        .then((m) => (it.removed ? scene.primitives.remove(m) : (it.models = [m])));
    } else {
      it.prim = layer.points.add({ position: to, ...dotOpts(layer), id: { layer, it },
        distanceDisplayCondition: layer.vessel ? shipFarOnly : undefined });
    }
    layer.items.set(id, it);
  } else {
    it.from = Cartesian3.clone(it.pos);
    it.to = to;
    it.hFrom = it.h;
    if (hdg != null) it.hTo = hdg;
    it.t0 = now(); it.dur = dur; it.data = data;
  }
  it.seen = true;
  it.lon = lon; it.lat = lat; it.ground = ground;
  return it;
}

function dropModels(it) {
  if (Array.isArray(it.models)) for (const m of it.models) scene.primitives.remove(m);
  it.models = null;
  withModels.delete(it);
  withShips.delete(it);
}
// Model budget: from ~3 km up over the centre hundreds of vehicles are "near",
// and creating ~900 models at once locks the page. Cap concurrent vehicles with
// models and how many start loading per frame; the rest stay dots until closer.
const MAX_MODEL_VEHICLES = matchMedia('(max-width: 760px)').matches ? 50 : 160, LOADS_PER_FRAME = 3; // phones: smaller GPU budget
const withModels = new Set();
let loadsThisFrame = 0;

function sweep(layer) {
  for (const [id, it] of layer.items) {
    if (!it.seen) {
      it.removed = true;
      if (it.prim) layer.points.remove(it.prim);
      dropModels(it);
      if (it.label) { layer.labels.remove(it.label); layer.stems.remove(it.stem); }
      layer.items.delete(id);
      if (selected === it) select(null);
    } else it.seen = false;
  }
}


/* ---------------- Ships: real-size models by AIS type ---------------- */
// Sea level in this terrain's heights (N2000 ≈ 0). The terrain reads 0–2 m over water (harbour basins
// are filled from the quays), so hulls sit a little high: a sunken hull looks worse than a floating one.
// Models have their waterline at y = 0.
const SEA_LEVEL = GROUND.water ?? 1.0; // lakes and rivers in Swiss cities
const SHIP_RANGE = 7000; // m: closer → ship models; farther → dots
const shipFarOnly = new DistanceDisplayCondition(SHIP_RANGE, Number.MAX_VALUE);
const MAX_SHIPS = PHONE ? 30 : 90;
const withShips = new Set();
// model, nominal length the model was built at, and a typical length when AIS doesn't report one
const HULLS = {
  passenger: { url: 'models/ship-passenger.glb', nominal: 100, typical: 180 },
  ferry: { url: 'models/ship-ferry.glb', nominal: 40, typical: 35 },
  cargo: { url: 'models/ship-cargo.glb', nominal: 100, typical: 120 },
  tanker: { url: 'models/ship-tanker.glb', nominal: 100, typical: 130 },
  tug: { url: 'models/ship-tug.glb', nominal: 30, typical: 28 },
  motor: { url: 'models/boat-motor.glb', nominal: 12, typical: 10 },
  sail: { url: 'models/boat-sail.glb', nominal: 12, typical: 11 },
};
// AIS ship type codes (ITU-R M.1371): 30 fishing, 31/32 towing, 36 sailing, 37 pleasure, 40s high speed,
// 50 pilot, 51 SAR, 52 tug, 53 port tender, 55 law enforcement, 60s passenger, 70s cargo, 80s tanker.
function hullFor(d, layer) {
  const t = d.type ?? 0, L = d.len;
  if (layer.key === 'ferry') return 'ferry';
  if (t >= 60 && t < 70) return (L ?? 999) < 75 ? 'ferry' : 'passenger';
  if (t >= 70 && t < 80) return 'cargo';
  if (t >= 80 && t < 90) return 'tanker';
  if (t === 36) return 'sail';
  if (t === 30 || t === 37 || (t >= 40 && t < 50)) return 'motor';
  if ([31, 32, 33, 50, 51, 52, 53, 54, 55, 58, 59].includes(t)) return 'tug';
  if (L == null) return 'motor';
  return L < 20 ? 'motor' : L < 60 ? 'tug' : 'cargo';
}
window.seaState = { wind: 4 }; // realism.js keeps this current (m/s): drives the roll of small boats

const _carto = new Cesium.Cartographic(), _ship = new Cartesian3();
function placeVessel(layer, it, camPos, t) {
  const dist = Cartesian3.distance(camPos, it.pos);
  if (dist > SHIP_RANGE * 1.3) { if (it.models) dropModels(it); return; }
  if (!it.models) {
    if (dist > SHIP_RANGE * 1.1 || loadsThisFrame >= LOADS_PER_FRAME || withShips.size >= MAX_SHIPS) return;
    loadsThisFrame++;
    withShips.add(it);
    const kind = hullFor(it.data, layer), hull = HULLS[kind];
    const len = it.data.len ?? hull.typical;
    it.hull = { kind, len, scale: len / hull.nominal };
    it.models = 'loading';
    const token = (it.loadToken = (it.loadToken ?? 0) + 1);
    const near = new DistanceDisplayCondition(0, SHIP_RANGE);
    Promise.all([
      loadModel(hull.url, it, layer, { scale: it.hull.scale, minimumPixelSize: 14, distanceDisplayCondition: near }),
      loadModel('models/wake.glb', it, layer, { scale: 1, distanceDisplayCondition: near }),
    ]).then((ms) => {
      if (it.removed || it.models !== 'loading' || it.loadToken !== token) ms.forEach((m) => scene.primitives.remove(m));
      else { ms[1].show = false; it.models = ms; }
    });
    return;
  }
  if (!Array.isArray(it.models)) return;
  const [hullM, wakeM] = it.models, d = it.data, { len } = it.hull;
  // heading (Cesium: bearing − 90°) → forward / left unit vectors in metres east/north
  const brg = it.h + CMath.PI_OVER_TWO, fe = Math.sin(brg), fn = Math.cos(brg);
  // AIS reports the antenna position: shift to the hull centre (a = antenna→bow, c = antenna→port side)
  const scale = len / (d.len ?? len);
  const along = d.a != null ? (d.a - d.len / 2) * scale : 0, side = d.c != null ? (d.c - d.beam / 2) * scale : 0;
  Cesium.Cartographic.fromCartesian(it.pos, undefined, _carto);
  const lon = CMath.toDegrees(_carto.longitude) + (fe * along - fn * side) / M_LON;
  const lat = CMath.toDegrees(_carto.latitude) + (fn * along + fe * side) / M_LAT;
  // gentle roll / pitch in the swell: small boats more, wind picks it up
  const sea = CMath.clamp((window.seaState.wind ?? 4) / 10, 0.15, 1.2);
  const amp = CMath.toRadians(len < 25 ? 5 : len < 80 ? 1.6 : 0.4) * sea, ph = (it.phase ??= Math.random() * 6.28), ts = t / 1000;
  hpr.heading = it.h; hpr.pitch = amp * 0.35 * Math.sin(ts * 0.7 + ph * 2); hpr.roll = amp * Math.sin(ts * 0.9 + ph);
  Cartesian3.fromDegrees(lon, lat, SEA_LEVEL, undefined, _ship);
  Transforms.headingPitchRollToFixedFrame(_ship, hpr, undefined, undefined, hullM.modelMatrix);
  // wake from the stern, length growing with speed (Kelvin angle is fixed, so uniform scale is right)
  const sog = d.sog ?? 0;
  wakeM.show = hullM.show && sog > 0.8 && sog < 60;
  if (wakeM.show) {
    wakeM.scale = len * CMath.clamp(sog / 5, 0.5, 4.5);
    hpr.pitch = 0; hpr.roll = 0;
    Cartesian3.fromDegrees(lon - (fe * len * 0.5) / M_LON, lat - (fn * len * 0.5) / M_LAT, SEA_LEVEL + 0.12, undefined, _ship);
    Transforms.headingPitchRollToFixedFrame(_ship, hpr, undefined, undefined, wakeM.modelMatrix);
  }
}

/* ---------------- Per-frame placement ---------------- */
const hpr = new HeadingPitchRoll();
const _p = [0, 0], _f = [0, 0], _r = [0, 0], _c = new Cartesian3();

// Position of a point `ds` metres ahead of the vehicle centre (negative = behind).
function fleetPoint(it, fleet, sh, ds, out) {
  if (sh) return alongLane(sh, it.s + ds, fleet.lane, out);
  // no route match: straight line along the (raw) heading
  out[0] = it.ll[0] + (Math.sin(it.h) * ds) / M_LON;
  out[1] = it.ll[1] + (Math.cos(it.h) * ds) / M_LAT;
  return out;
}

function placeFleet(layer, it, t, camPos) {
  const fleet = layer.fleet;
  const k = Math.min(1, (t - it.t0) / it.dur);
  it.ll[0] = it.ll0[0] + (it.ll1[0] - it.ll0[0]) * k;
  it.ll[1] = it.ll0[1] + (it.ll1[1] - it.ll0[1]) * k;
  it.h = lerpAngle(it.h0, it.h1, Math.min(1, k * 2));
  it.s = it.s0 + (it.s1 - it.s0) * k;
  // Transitous tracks change every few minutes per trip: fetch them only for vehicles near enough for models
  // (the predicted position is already on the track, so far-off dots need none)
  const near = !it.data?.predicted || Cartesian3.distance(camPos, Cartesian3.fromDegrees(it.ll[0], it.ll[1], it.ground, undefined, _c)) < MODEL_RANGE * 1.6;
  const sh = it.shape != null && near ? getShape(it.shape) : null;

  fleetPoint(it, fleet, sh, 0, _p);
  const centre = Cartesian3.fromDegrees(_p[0], _p[1], it.ground + ABOVE_GROUND, undefined, _c);
  it.prim.position = centre;
  if (!fleet.sections.length) return;

  // Models only near the camera; created lazily, released when far away.
  const dist = Cartesian3.distance(camPos, centre);
  if (dist > MODEL_RANGE * 1.6) { if (it.models) dropModels(it); return; }
  if (!it.models) {
    if (dist > MODEL_RANGE * 1.3 || loadsThisFrame >= LOADS_PER_FRAME || withModels.size >= MAX_MODEL_VEHICLES) return;
    loadsThisFrame++;
    withModels.add(it);
    it.models = 'loading';
    const token = (it.loadToken = (it.loadToken ?? 0) + 1); // a drop + re-load must not adopt the stale batch
    Promise.all(fleet.sections.map((sec) => loadModel(sec.url, it, layer, { distanceDisplayCondition: nearOnly })))
      .then((ms) => { if (it.removed || it.models !== 'loading' || it.loadToken !== token) ms.forEach((m) => scene.primitives.remove(m)); else it.models = ms; });
    return;
  }
  if (!Array.isArray(it.models) || dist > MODEL_RANGE * 1.1) return;

  // Each section sits on the chord between its two bogies, so long vehicles bend through curves.
  const n = fleet.sections.length, half = (n * fleet.pitch) / 2;
  for (let i = 0; i < n; i++) {
    const sec = fleet.sections[i], c = half - (i + 0.5) * fleet.pitch, b = sec.len * 0.35;
    fleetPoint(it, fleet, sh, c + b, _f);
    fleetPoint(it, fleet, sh, c - b, _r);
    const bearing = Math.atan2((_f[0] - _r[0]) * M_LON, (_f[1] - _r[1]) * M_LAT);
    hpr.heading = bearing - CMath.PI_OVER_TWO + (sec.flip ? Math.PI : 0);
    hpr.pitch = 0; hpr.roll = 0;
    const pos = Cartesian3.fromDegrees((_f[0] + _r[0]) / 2, (_f[1] + _r[1]) / 2, it.ground, undefined, _c);
    Transforms.headingPitchRollToFixedFrame(pos, hpr, undefined, undefined, it.models[i].modelMatrix);
  }
}

scene.preRender.addEventListener(() => {
  loadsThisFrame = 0;
  const t = now();
  const camPos = scene.camera.positionWC;
  for (const layer of Object.values(LAYERS)) {
    if (layer.fleet) { for (const it of layer.items.values()) placeFleet(layer, it, t, camPos); continue; }
    for (const it of layer.items.values()) {
      const k = Math.min(1, (t - it.t0) / it.dur);
      Cartesian3.lerp(it.from, it.to, k, it.pos);
      if (it.prim) it.prim.position = it.pos;
      if (layer.vessel) { it.h = lerpAngle(it.hFrom, it.hTo, Math.min(1, k)); placeVessel(layer, it, camPos, t); }
      else if (Array.isArray(it.models)) {
        it.h = lerpAngle(it.hFrom, it.hTo, Math.min(1, k * 2));
        hpr.heading = it.h; hpr.pitch = it.pitch; hpr.roll = 0;
        Transforms.headingPitchRollToFixedFrame(it.pos, hpr, undefined, undefined, it.models[0].modelMatrix);
      }
      if (it.label) {
        it.label.position = it.pos;
        it.stem.positions = [it.pos, Cartesian3.fromDegrees(it.lon, it.lat, it.ground)];
      }
    }
  }
});

/* ---------------- Live feed ---------------- */
function apply(snap) {
  for (const v of snap.hsl) {
    const layer = LAYERS[v.mode];
    if (!layer) continue; // ubus/robot etc. — add to LAYERS to show them
    const data = { kind: `${HEL_CITY ? 'HSL' : CITY.code === 'TLL' ? 'TLT' : CITY.name} ${v.mode}`, ...v };
    if (layer.fleet) upsertFleet(layer, data);
    else upsert(layer, v.id, v.lon, v.lat, null, data, 1000, v.hdg);
  }
  if (LAYERS.vrTrain) for (const t of snap.trains)
    upsert(LAYERS.vrTrain, t.id, t.lon, t.lat, null, { kind: 'Train', ...t }, 10_000);
  if (LAYERS.ships) for (const s of snap.ships)
    upsert(LAYERS.ships, s.id, s.lon, s.lat, 2, { kind: 'Vessel', ...s }, 15_000, s.hdg ?? s.cog);
  for (const p of snap.planes) {
    // On the ground: lift by gear height so the belly sits on the apron.
    const scale = PLANE_SCALE[p.category] ?? 1;
    const h = p.onGround ? groundAt(p.lon, p.lat) + 3.2 * scale : p.alt;
    const it = upsert(LAYERS.planes, p.id, p.lon, p.lat, h, { kind: 'Aircraft', ...p }, 10_000, p.track);
    // Pitch from climb/descent rate vs ground speed (ft/min, knots → m/s).
    const vz = (p.vrate ?? 0) * 0.00508, vx = Math.max(30, (p.gs ?? 0) * 0.5144);
    it.pitch = p.onGround ? 0 : CMath.clamp(Math.atan2(vz, vx), -NOSE_UP_LIMIT, NOSE_UP_LIMIT);
    it.label.text = `${p.mil ? 'MIL ' : ''}${p.flight}  ${p.onGround ? 'GND' : Math.round(p.alt) + ' m'}`;
    it.label.fillColor = p.mil ? MIL_COLOR : Color.WHITE;
  }
  Object.values(LAYERS).forEach(sweep);
  renderLayerList();
  renderWeather(snap.weather);
  if (selected) renderInfo(selected.data);
}

function connect() {
  // relative to the page: /live alone, /helsinki/live behind the LivEye gateway
  const ws = new WebSocket(new URL('live', location.href).href.replace(/^http/, 'ws'));
  ws.onopen = () => setConn(true);
  ws.onclose = () => { setConn(false); setTimeout(connect, 2000); };
  ws.onmessage = (e) => { if (!window.replay?.active) apply(JSON.parse(e.data)); }; // the time machine drives apply() while active
}
window.applySnapshot = apply; // used by the time machine (replay.js)
const setConn = (on) => document.getElementById('conn').classList.toggle('on', on);
connect();

/* ---------------- UI ---------------- */
function renderLayerList() {
  const ul = document.getElementById('layers');
  if (!ul.children.length) {
    for (const l of Object.values(LAYERS)) {
      const li = document.createElement('li');
      li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${l.label}<span class="n"></span>`;
      li.onclick = () => {
        l.visible = !l.visible;
        li.classList.toggle('off', !l.visible);
        applyLiveVisibility();
      };
      l.li = li;
      ul.appendChild(li);
    }
  }
  for (const l of Object.values(LAYERS)) l.li.querySelector('.n').textContent = l.items.size;
}

const WMO = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Rain showers',
  81: 'Rain showers', 82: 'Violent showers', 85: 'Snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
};
let lastWeather;
function renderWeather(w) {
  if (w) window.currentWeather = w; // realism.js: sky, sea, clouds, rain/snow
  if (!w || w.time === lastWeather) return;
  lastWeather = w.time;
  document.getElementById('weather').innerHTML = `
    <div class="row"><div class="temp">${Math.round(w.temperature_2m)}°</div>
      <div>${WMO[w.weather_code] ?? '—'}<br><span class="muted">feels ${Math.round(w.apparent_temperature)}°</span></div></div>
    <div class="grid">
      <span>Wind <b>${w.wind_speed_10m.toFixed(1)} m/s</b></span><span>Dir <b>${w.wind_direction_10m}°</b></span>
      <span>Humidity <b>${w.relative_humidity_2m}%</b></span><span>Cloud <b>${w.cloud_cover}%</b></span>
      <span>Precip <b>${w.precipitation} mm</b></span><span>${w.time.slice(11)}</span>
      ${w.visibility != null ? `<span>Visibility <b>${w.visibility >= 10000 ? Math.round(w.visibility / 1000) : (w.visibility / 1000).toFixed(1)} km</b></span>` : ''}${w.snow_depth != null ? `<span${w.snow_station ? ` title="Measured at ${esc(w.snow_station)}; the weather model says ${Math.round((w.snow_depth_model ?? 0) * 100)} cm"` : ' title="Weather model (no measuring station nearby)"'}>Snow <b>${Math.round(w.snow_depth * 100)} cm</b></span>` : ''}
    </div>`;
}

/* ---------------- Picking ---------------- */
let selected = null; // vehicle item
let selectedFeature = null; // { feature, color }
const HIGHLIGHT = Color.fromCssColorString('#ffcf5a');

function select(it) {
  const outline = (v, px) => Array.isArray(v?.models) && v.models.forEach((m) => (m.silhouetteSize = px));
  outline(selected, 0);
  selected = it;
  outline(it, 2);
  renderInfo(it?.data);
  window.onVehicleSelect?.(it); // transit.js: trip / flight details (null = cleared)
}
window.selectVehicle = select;

const handler = new Cesium.ScreenSpaceEventHandler(scene.canvas);
handler.setInputAction((e) => {
  const picked = scene.pick(e.position);
  if (selectedFeature) {
    selectedFeature.feature.color = selectedFeature.color;
    selectedFeature = null;
  }
  if (picked instanceof Cesium.Cesium3DTileFeature) {
    selectedFeature = { feature: picked, color: Color.clone(picked.color) };
    picked.color = HIGHLIGHT;
    select(null);
    renderInfo(buildingInfo(picked));
    return;
  }
  if (picked?.id?.poi) { select(null); window.onPoiPick?.(picked.id.poi); return; } // cameras / events (pois.js)
  select(picked?.id?.it ?? null);
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

function buildingInfo(f) {
  const p = (k) => f.getProperty(k);
  const built = p('dateOfConstruction');
  return {
    kind: 'Building',
    address: p('address')?.replace(/ Finland$/, ''),
    usage: p('usage'),
    height: p('height'),
    storeys: p('storeysAboveGround'),
    // stored as Finnish local midnight in UTC (e.g. 1988-12-30T22:00Z) → shift back to local date
    built: built ? new Date(Date.parse(built) + 3 * 3600e3).getUTCFullYear() : null,
  };
}

function renderInfo(d) {
  const el = document.getElementById('info');
  if (!d) { el.hidden = true; return; }
  const main = document.getElementById('info-main');
  const rows = {
    'Building': [['Use', d.usage], ['Height', d.height != null ? d.height + ' m' : null], ['Storeys', d.storeys], ['Built', d.built]],
    'Vessel': [['MMSI', d.id], ['Type', aisType(d.type)], ['Size', d.len ? `${d.len} × ${d.beam} m` : null], ['To', d.dest], ['Speed', d.sog?.toFixed(1) + ' kn'], ['Course', d.cog + '°']],
    'Aircraft': [['Class', d.mil ? 'Military' : null], ['Reg', d.reg], ['Type', d.desc ?? d.type], ['Squawk', d.squawk ? d.squawk + ({ 7500: ' hijack', 7600: ' radio failure', 7700: ' emergency' }[d.squawk] ?? '') : null], ['Altitude', d.onGround ? 'ground' : d.alt + ' m'],
      ['Speed', Math.round(d.gs ?? 0) + ' kn'], ['Vertical', Math.round((d.vrate ?? 0) * 0.00508 * 10) / 10 + ' m/s'],
      ['Track', Math.round(d.track ?? 0) + '°']],
    'Train': [['Speed', d.spd + ' km/h']],
  }[d.kind] ?? [['Line', d.route], [d.predicted ? 'Next stop' : 'Towards', d.dest], ['Speed', kmh(d.spd)], ['Delay', delay(d.delay)], ['Occupancy', d.occu],
    ...(d.predicted ? [['Position', d.realtime ? 'predicted from live times' : 'from the timetable']] : d.gps ? [['Position', `live GPS (${d.gps})`]] : [])];
  const title = d.kind === 'Aircraft' ? d.flight : d.kind === 'Vessel' ? d.name : d.kind === 'Building' ? (d.address ?? 'Building')
    : d.kind === 'Train' ? `Train ${d.number}` : `${d.mode} ${d.route ?? ''}`;
  el.hidden = false;
  main.innerHTML = `<h2>${esc(d.kind)}</h2><h3>${esc(title)}</h3><dl>${rows
    .filter(([, v]) => v != null && v !== 'undefined')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
}
const aisType = (t) => (t == null ? null : t >= 60 && t < 70 ? 'Passenger' : t >= 70 && t < 80 ? 'Cargo' : t >= 80 && t < 90 ? 'Tanker'
  : ({ 30: 'Fishing', 31: 'Towing', 32: 'Towing', 33: 'Dredging', 35: 'Military', 36: 'Sailing', 37: 'Pleasure craft', 50: 'Pilot', 51: 'Search & rescue',
    52: 'Tug', 53: 'Port tender', 55: 'Law enforcement' })[t] ?? (t >= 40 && t < 50 ? 'High-speed craft' : null));
// Feed values (ship names, callsigns, addresses) are external input — escape before innerHTML.
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const kmh = (ms) => (ms == null ? null : Math.round(ms * 3.6) + ' km/h');
// HSL "dl": seconds ahead (+) or behind (−) schedule.
const delay = (s) => (s == null ? null : s === 0 ? 'on time' : s < 0 ? `${Math.round(-s / 60)} min late` : `${Math.round(s / 60)} min early`);
