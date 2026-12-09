/* global Cesium */
// 3D buildings for cities without a 3D city model (every city but Helsinki): footprints extruded on flat
// ground, coloured by height like Helsinki's, loaded chunk by chunk nearest the opening view first.
//   Tallinn  ETAK (Estonian topographic database) with measured heights (server/tallinn.js)
//   others   OpenStreetMap via OpenFreeMap vector tiles, OSM height / levels (server/osm.js)
const { Cartesian3, Color } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const TYPE = { 10: 'Residential or public building', 20: 'Outbuilding or industrial building', 40: 'Ruin' };
const UNKNOWN_H = 6; // m, for the few buildings without a measured height
const SHADES = [[45, '#eef3fa'], [28, '#c3ceda'], [18, '#9eabba'], [10, '#7f8b9a'], [0, '#66707d']].map(([h, c]) => [h, Color.fromCssColorString(c)]);
const shade = (h) => SHADES.find(([min]) => h >= min)[1];
const colorAttr = (h) => Cesium.ColorGeometryInstanceAttribute.fromColor(shade(h));

const tiles = []; // { prim, data }
let source = 'etak';
const layer = { visible: true, li: null, count: 0 };
const buildingsApi = { show: true }; // window.buildings stand-in for hud.js / other modules
Object.defineProperty(buildingsApi, 'show', { get: () => layer.visible, set: (v) => { layer.visible = !!v; apply(); } });
window.buildings = buildingsApi;
function apply() { for (const t of tiles) t.prim.show = layer.visible; layer.li?.classList.toggle('off', !layer.visible); }

async function loadBuildings() {
  let index;
  try {
    index = await (await fetch('api/buildings')).json();
  } catch { index = null; }
  source = index?.source ?? source;
  if (!index?.tiles?.length) { setNote('loading…'); setTimeout(loadBuildings, 30_000); return; } // server still fetching
  const c = window.CITY.home ?? window.CITY.center;
  const d2 = (t) => ((t.bbox[0] + t.bbox[2]) / 2 - c.lon) ** 2 * 0.25 + ((t.bbox[1] + t.bbox[3]) / 2 - c.lat) ** 2;
  for (const t of [...index.tiles].sort((a, b) => d2(a) - d2(b))) {
    let data;
    try { data = await (await fetch(`api/buildings/${t.i}`)).json(); } catch { continue; }
    const instances = [];
    data.forEach(([h, type, , ring, minH = 0], k) => {
      if (ring.length < 6) return;
      const height = h > 0 ? Math.min(h, 330) : UNKNOWN_H;
      if (height <= minH) return;
      instances.push(new Cesium.GeometryInstance({
        geometry: new Cesium.PolygonGeometry({ polygonHierarchy: new Cesium.PolygonHierarchy(Cartesian3.fromDegreesArray(ring)),
          height: minH, extrudedHeight: height, vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT }),
        id: { poi: { type: 'tbld', tile: t.i, k } }, attributes: { color: colorAttr(type === 40 ? 0 : height) },
      }));
    });
    const prim = scene.primitives.add(new Cesium.Primitive({ geometryInstances: instances, show: layer.visible,
      appearance: new Cesium.PerInstanceColorAppearance({ translucent: false, closed: true }), asynchronous: true, releaseGeometryInstances: true }));
    tiles.push({ prim, data, i: t.i });
    layer.count += instances.length;
    setNote(layer.count.toLocaleString('en-GB'));
  }
}
const setNote = (n) => { if (layer.li) layer.li.querySelector('.n').textContent = n; };

function showBuilding(poi) {
  const t = tiles.find((x) => x.i === poi.tile);
  const b = t?.data[poi.k];
  if (!b) return;
  const [h, type, addr, , minH] = b;
  if (source === 'osm') {
    document.getElementById('info').hidden = false;
    document.getElementById('info-extra').innerHTML = '';
    document.getElementById('info-main').innerHTML = `<h2>Building</h2><h3>${esc(window.CITY.name)}</h3><dl>
      <dt>Height</dt><dd>${h > 0 ? `${h} m` : '—'}</dd>${minH > 0 ? `<dt>Starts at</dt><dd>${minH} m (building part)</dd>` : ''}</dl>
      <div class="muted fl-note">OpenStreetMap (© OpenStreetMap contributors, ODbL) via OpenFreeMap. Height from the OSM height or number of floors, else a default; roofs drawn flat.</div>`;
    return;
  }
  document.getElementById('info').hidden = false;
  document.getElementById('info-extra').innerHTML = '';
  document.getElementById('info-main').innerHTML = `<h2>Building</h2><h3>${esc(addr || 'No address')}</h3><dl>
    <dt>Type</dt><dd>${esc(TYPE[type] ?? '—')}</dd><dt>Height</dt><dd>${h > 0 ? `${h} m` : 'not measured'}</dd></dl>
    <div class="muted fl-note">Estonian topographic database (ETAK), Maa- ja Ruumiamet. Footprint extruded to its measured height; roofs drawn flat.</div>`;
}

// Click routing (pois.js isn't loaded outside Helsinki): buildings here, the rest to the shared modules.
const prevPick = window.onPoiPick;
window.onPoiPick = (poi) => {
  if (poi?.type === 'tbld') showBuilding(poi);
  else if (prevPick) prevPick(poi);
  else if (poi?.type === 'stop') window.onTransitPick?.(poi);
  else window.onIntelPick?.(poi);
};

// Row in the sensor list (after app.js has filled it)
const waitList = setInterval(() => {
  const ul = document.getElementById('layers');
  if (!ul?.children.length) return;
  clearInterval(waitList);
  const li = document.createElement('li');
  li.innerHTML = '<span class="sw" style="background:#9eabba"></span>Buildings (3D)<span class="n">loading…</span>';
  li.onclick = () => { layer.visible = !layer.visible; apply(); };
  layer.li = li;
  ul.appendChild(li);
  setNote(layer.count ? layer.count.toLocaleString('en-GB') : 'loading…');
}, 300);

loadBuildings();
