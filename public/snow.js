/* global Cesium */
// Snow cover (Weather group): snow depth on the ground right now, as a draped colour map over the city, with
// the measuring stations labelled in cm. The grid is Open-Meteo's model corrected by the national stations
// (FMI, SMHI, DMI, MeteoSwiss; server/snow.js); Boston and New York show NOAA's NOHRSC snow-depth analysis.
// A legend gives the range, the fresh snow of the last 24 h and what's still forecast to fall in the next 6 h.
const { Cartesian3, Cartesian2, Color, LabelStyle, VerticalOrigin, DistanceDisplayCondition, NearFarScalar } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const tz = window.CITY?.tz ?? 'Europe/Helsinki';
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
const dayHhmm = (t) => {
  const d = new Date(t), today = new Date().toLocaleDateString('en-GB', { timeZone: tz }) === d.toLocaleDateString('en-GB', { timeZone: tz });
  return today ? hhmm(t) : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: tz })} ${hhmm(t)}`;
};

// depth (cm) → colour: bare ground clear, a dusting faint, then pale → deep blue → violet for heavy cover
const STOPS = [[0, [200, 225, 255, 0]], [0.5, [205, 228, 255, 50]], [5, [190, 222, 255, 110]], [15, [130, 190, 255, 140]],
  [30, [70, 135, 255, 160]], [50, [125, 95, 255, 170]], [80, [190, 90, 240, 180]]];
const LEGEND = [1, 5, 15, 30, 50];
function ramp(cm) {
  if (cm <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) {
    const [b, cb] = STOPS[i], [a, ca] = STOPS[i - 1];
    if (cm <= b) { const k = (cm - a) / (b - a); return ca.map((v, j) => v + (cb[j] - v) * k); }
  }
  return STOPS.at(-1)[1];
}
const css = (cm) => { const [r, g, b] = ramp(cm); return `rgb(${r | 0},${g | 0},${b | 0})`; };

const snow = { on: false, li: null, data: null, layer: null, nohrsc: null, pts: null, labels: null, timer: 0 };
const legend = document.createElement('div');
legend.className = 'aq-legend';
legend.hidden = true;
document.body.appendChild(legend);

// the 7 × 7 grid, interpolated bilinearly into a smooth 256 × 256 picture (north up)
function gridImage(d) {
  const N = d.n, S = 256, c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d'), img = ctx.createImageData(S, S);
  const at = (i, j) => d.grid[j * N + i].cm;
  for (let y = 0; y < S; y++) {
    const gy = (1 - y / (S - 1)) * (N - 1), j = Math.min(N - 2, Math.floor(gy)), fy = gy - j;
    for (let x = 0; x < S; x++) {
      const gx = x / (S - 1) * (N - 1), i = Math.min(N - 2, Math.floor(gx)), fx = gx - i;
      const v = (at(i, j) * (1 - fx) + at(i + 1, j) * fx) * (1 - fy) + (at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx) * fy;
      const [r, g, b, a] = ramp(v), o = (y * S + x) * 4;
      // soft edge so the box doesn't end in a hard line
      const edge = Math.min(x, y, S - 1 - x, S - 1 - y) / 18;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = a * Math.min(1, edge);
    }
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}

async function draw(d) {
  const { west, south, east, north } = d.box;
  const next = d.nohrsc
    ? null // US: NOAA's analysis (below) instead of the coarser model picture
    : viewer.imageryLayers.addImageryProvider(await Cesium.SingleTileImageryProvider.fromUrl(gridImage(d), {
      rectangle: Cesium.Rectangle.fromDegrees(west, south, east, north),
      credit: d.corrected ? `Snow depth: Open-Meteo model corrected by ${d.stationSource} stations` : 'Snow depth: Open-Meteo model' }));
  if (snow.layer) viewer.imageryLayers.remove(snow.layer);
  snow.layer = next;
  if (d.nohrsc && !snow.nohrsc) {
    snow.nohrsc = viewer.imageryLayers.addImageryProvider(await Cesium.ArcGisMapServerImageryProvider.fromUrl(
      'https://mapservices.weather.noaa.gov/raster/rest/services/snow/NOHRSC_Snow_Analysis/MapServer',
      { layers: '0', enablePickFeatures: false, credit: 'NOAA NOHRSC snow depth analysis' }));
    snow.nohrsc.alpha = 0.6;
  }
  // stations
  if (!snow.pts) {
    snow.pts = scene.primitives.add(new Cesium.PointPrimitiveCollection());
    snow.labels = scene.primitives.add(new Cesium.LabelCollection({ scene }));
  }
  snow.pts.removeAll(); snow.labels.removeAll();
  for (const s of d.stations) {
    const ground = window.groundAt?.(s.lon, s.lat) ?? 0;
    const pos = Cartesian3.fromDegrees(s.lon, s.lat, ground + 4);
    snow.pts.add({ position: pos, pixelSize: 9, color: Color.fromCssColorString(css(Math.max(s.cm, 3))),
      outlineColor: Color.fromCssColorString('#0b0d10'), outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    snow.labels.add({ position: pos, text: `${Math.round(s.cm)} cm\n${s.name.replace(/^(Helsinki|Espoo|Vantaa|Tampere) /, '')}`,
      font: '12px "IBM Plex Mono", monospace', fillColor: Color.fromCssColorString('#e6f1ff'), outlineColor: Color.BLACK, outlineWidth: 3,
      style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -10), verticalOrigin: VerticalOrigin.BOTTOM,
      scaleByDistance: new NearFarScalar(2000, 1, 60_000, 0.75), distanceDisplayCondition: new DistanceDisplayCondition(0, 120_000),
      disableDepthTestDistance: Number.POSITIVE_INFINITY });
  }
  const sm = d.summary, r = (v) => (v < 10 ? Math.round(v * 10) / 10 : Math.round(v));
  const measured = d.stations.length ? d.stations.reduce((a, s) => [Math.min(a[0], s.cm), Math.max(a[1], s.cm)], [Infinity, -Infinity]) : null;
  snow.li?.querySelector('.n') && (snow.li.querySelector('.n').textContent = sm.max < 0.5 && !measured?.[1] ? 'no snow' : `${r(sm.min)}–${r(sm.max)} cm`);
  const latest = d.stations.reduce((m, s) => (s.t > m ? s.t : m), '');
  legend.innerHTML = `<b>Snow depth</b> · ${esc(hhmm(d.at))}${d.stale ? ' (last good)' : ''}`
    + `<div>${LEGEND.map((v) => `<span><i style="background:${css(v)}"></i>${v}${v === 50 ? '+' : ''} cm</span>`).join('')}</div>`
    + `<div class="muted">${measured ? `Measured ${r(measured[0])}–${r(measured[1])} cm at ${d.stations.length} ${esc(d.stationSource)} station${d.stations.length > 1 ? 's' : ''} (${esc(dayHhmm(latest))})`
      : d.nohrsc ? 'NOAA NOHRSC analysis (updated 4× a day)' : 'Model only (no open station data here)'}</div>`
    + `<div class="muted">Fresh snow, last 24 h: up to ${r(sm.fell24)} cm${sm.next6 > 0.2 ? ` · next 6 h: up to ${r(sm.next6)} cm more` : ' · none forecast for the next 6 h'}</div>`;
  apply();
}
function apply() {
  const v = snow.on && !window.replay?.active;
  if (snow.layer) snow.layer.show = v;
  if (snow.nohrsc) snow.nohrsc.show = v;
  if (snow.pts) snow.pts.show = snow.labels.show = v;
  legend.hidden = !v;
}
async function load() {
  const r = await fetch('api/snow');
  if (!r.ok) throw new Error(`snow ${r.status}`);
  snow.data = await r.json();
  await draw(snow.data);
}
function setSnow(on) {
  snow.on = on;
  snow.li?.classList.toggle('off', !on);
  clearInterval(snow.timer);
  if (on) {
    load().catch((e) => { console.warn('snow', e.message); const n = snow.li?.querySelector('.n'); if (n) n.textContent = 'unavailable'; });
    snow.timer = setInterval(() => load().catch((e) => console.warn('snow', e.message)), 30 * 60_000);
  }
  apply();
}
// live-only: hidden while the time machine replays (replay.js toggles body.replaying)
new MutationObserver(apply).observe(document.body, { attributes: true, attributeFilter: ['class'] });

const waitList = setInterval(() => {
  if (!$('layers')?.children.length) return;
  clearInterval(waitList);
  const li = document.createElement('li');
  li.className = 'off';
  li.innerHTML = '<span class="sw" style="background:#8fc4ff"></span>Snow cover<span class="n">live</span>';
  li.title = 'Snow depth on the ground now: model grid corrected by measuring stations, plus fresh snow in the last 24 h';
  li.onclick = () => setSnow(!snow.on);
  snow.li = li;
  $('layers').appendChild(li);
}, 300);
window.snowLayer = snow;
