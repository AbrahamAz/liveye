/* global Cesium */
// Flood simulator (server/flood.js): raise the sea and lakes, or drop a cloudburst, and see where water goes
// in the city, with the stations, lines, places and districts it reaches; plus the official flood hazard maps
// where the country publishes them openly. Rows in the sensor list: "Flood simulator", and one per official map.
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const CITY = window.CITY ?? { id: 'helsinki', country: 'Finland', tz: 'Europe/Helsinki' };
const when = (t) => (t ? new Date(t).toLocaleString('en-GB', { timeZone: CITY.tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null);
const n2 = (v) => (v == null ? '—' : v.toLocaleString('en-GB', { maximumFractionDigits: 2 }));

/* ---------- official hazard maps (keyless WMS / WMTS) ---------- */
const SYKE = 'https://paikkatiedot.ymparisto.fi/geoserver/wms';
const CH = (layer) => ({ wmts: `https://wmts.geo.admin.ch/1.0.0/${layer}/default/current/3857/{z}/{x}/{y}.png`, credit: 'Flood maps © BAFU / geo.admin.ch' });
const SLR = (ft) => ({ wmts: `https://coast.noaa.gov/arcgis/rest/services/dc_slr/slr_${ft}ft/MapServer/tile/{z}/{y}/{x}`, maxLevel: 16, credit: 'Sea level rise maps © NOAA Office for Coastal Management' });
const MCF = 'https://gis-tjanster.mcf.se/arcgis/services/Oversvamningskarteringar/hotkartor_2026/MapServer/WMSServer';
const OFFICIAL = {
  'United States': [
    { label: 'Sea level rise +1 ft (NOAA)', ...SLR(1), legend: 'land under water at high tide (MHHW) with the sea 1 ft (0.3 m) higher; deeper water darker' },
    { label: 'Sea level rise +3 ft (NOAA)', ...SLR(3), legend: 'land under water at high tide (MHHW) with the sea 3 ft (0.9 m) higher' },
    { label: 'Sea level rise +6 ft (NOAA)', ...SLR(6), legend: 'land under water at high tide (MHHW) with the sea 6 ft (1.8 m) higher' },
  ],
  Finland: {
    helsinki: [
      { label: 'Flood zones: sea (SYKE)', wms: SYKE, layers: 'tulva_perus_peittama:tulvanpeittama_meritulva', legend: 'red 1-in-20 years · salmon 1-in-100 · pale 1-in-1000 (light blue: the sea itself)', credit: 'Flood hazard maps © SYKE' },
      { label: 'Flood zones: lakes & rivers (SYKE)', wms: SYKE, layers: 'tulva_perus_peittama:tulvanpeittama_vesistotulva', legend: 'red 1-in-20 years · salmon 1-in-100 · pale 1-in-1000', credit: 'Flood hazard maps © SYKE' },
    ],
    tampere: [
      { label: 'Näsijärvi emergency high water (SYKE)', wms: SYKE, layers: 'tulva_erikoisskenaariot:maartlverikoiskohde000113ske000460syv', legend: 'depth of water in the emergency high-water scenario; shown when zoomed in', credit: 'Flood scenarios © SYKE' },
      { label: 'Pyhäjärvi emergency high water (SYKE)', wms: SYKE, layers: 'tulva_erikoisskenaariot:maartlverikoiskohde000114ske000462syv', legend: 'depth of water in the emergency high-water scenario; shown when zoomed in', credit: 'Flood scenarios © SYKE' },
    ],
  },
  Switzerland: [
    { label: 'Flood areas, 100-year (BAFU Aquaprotect)', ...CH('ch.bafu.aquaprotect_100'), legend: 'areas a 100-year flood can reach (modelled nationally, 25 m)' },
    { label: 'Flood areas, 500-year (BAFU Aquaprotect)', ...CH('ch.bafu.aquaprotect_500'), legend: 'areas a 500-year flood can reach' },
    { label: 'Surface runoff hazard (BAFU)', ...CH('ch.bafu.gefaehrdungskarte-oberflaechenabfluss'), legend: 'where heavy rain runs off and collects, by water depth', maxLevel: 19 },
  ],
  Sweden: [
    { label: 'Sea level, 50-year (MCF)', wms: MCF, layers: '69', geo: true, legend: 'a 50-year high sea level today (+1.2 m)', credit: 'Flood maps © MCF (Swedish Civil Contingencies Agency)' },
    { label: 'Sea level, 500-year in 2150 (MCF)', wms: MCF, layers: '66', geo: true, legend: '500-year sea level in 2150, SSP2-4.5', credit: 'Flood maps © MCF' },
    { label: 'Mälaren, 100-year flow (MCF)', wms: MCF, layers: '78', geo: true, legend: 'Lake Mälaren at a 100-year flow', credit: 'Flood maps © MCF' },
    { label: 'Cloudburst, 100-year (MCF)', wms: MCF, layers: '57', geo: true, legend: 'water depth after a 100-year cloudburst', credit: 'Flood maps © MCF' },
  ],
  Norway: [
    { label: 'Storm surge, 200-year in 2100 (Kartverket)', wms: 'https://wms.geonorge.no/skwms1/wms.stormflo_havniva', layers: 'stormflo200ar_klimaar2100', legend: '200-year storm surge with 2100 sea level; shown when zoomed in', credit: 'Storm surge © Kartverket' },
    { label: 'Storm surge, 1000-year in 2100 (Kartverket)', wms: 'https://wms.geonorge.no/skwms1/wms.stormflo_havniva', layers: 'stormflo1000ar_klimaar2100', legend: '1000-year storm surge with 2100 sea level', credit: 'Storm surge © Kartverket' },
    { label: 'River flood zones, 200-year (NVE)', wms: 'https://kart.nve.no/enterprise/services/Flomsoner2/MapServer/WMSServer', layers: 'Flomsone_200arsflom', legend: 'river flood zones (few in Oslo); shown when zoomed in', credit: 'Flood zones © NVE' },
  ],
};
const official = (() => { const o = OFFICIAL[CITY.country]; return Array.isArray(o) ? o : o?.[CITY.id] ?? []; })();
function hazardLayer(h) {
  const provider = h.wmts
    ? new Cesium.UrlTemplateImageryProvider({ url: h.wmts, maximumLevel: h.maxLevel ?? 18, credit: h.credit })
    : new Cesium.WebMapServiceImageryProvider({ url: h.wms, layers: h.layers, credit: h.credit,
      parameters: { transparent: true, format: 'image/png', ...(h.geo ? { version: '1.1.1' } : {}) },
      tilingScheme: h.geo ? new Cesium.GeographicTilingScheme() : new Cesium.WebMercatorTilingScheme() });
  const l = viewer.imageryLayers.addImageryProvider(provider);
  l.alpha = 0.7;
  return l;
}

/* ---------- the simulator ---------- */
const sim = { on: false, info: null, mode: 'sea', rise: 1, rain: 60, layer: null, impact: null, seq: 0, timer: null, li: null };
const url = (path) => `api/flood/${path}?${sim.mode === 'sea' ? `rise=${sim.rise}` : `rain=${sim.rain}`}`;
async function draw() {
  const seq = ++sim.seq, b = sim.info.box;
  try {
    const provider = await Cesium.SingleTileImageryProvider.fromUrl(url('map.png'), { rectangle: Cesium.Rectangle.fromDegrees(b.west, b.south, b.east, b.north), credit: 'LivEye flood model' });
    if (seq !== sim.seq || !sim.on) return;
    const l = viewer.imageryLayers.addImageryProvider(provider);
    l.alpha = 0.85;
    if (sim.layer) viewer.imageryLayers.remove(sim.layer);
    sim.layer = l;
  } catch (e) { console.warn('flood map', e.message); }
  try {
    const d = await (await fetch(url('impact'))).json();
    if (seq !== sim.seq) return;
    sim.impact = d;
    renderImpact();
  } catch { /* keep the last */ }
}
const later = () => { clearTimeout(sim.timer); sim.timer = setTimeout(draw, 250); };

// the next ~2 days of the forecast, as a line over "normal" (0) with the peak marked
const sign = (v) => `${v >= 0 ? '+' : ''}${n2(v)}`;
function forecastHtml(w) {
  const f = w.forecast;
  if (!f?.points?.length) return '';
  const W = 260, Hh = 46, t0 = Date.parse(f.points[0][0]), t1 = Date.parse(f.points.at(-1)[0]);
  const vs = f.points.map((p) => p[1]), lo = Math.min(0, ...vs), hi = Math.max(0.1, ...vs);
  const x = (t) => ((Date.parse(t) - t0) / Math.max(1, t1 - t0)) * (W - 4) + 2, y = (v) => Hh - 4 - ((v - lo) / (hi - lo)) * (Hh - 10);
  const line = f.points.map((p) => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const pk = f.peak, nowX = x(new Date().toISOString());
  return `<div class="fl-fc"><div>Forecast peak <b>${sign(pk.rise)} m</b> ${esc(when(pk.at))} <span class="muted">(${esc(f.source)}: ${esc(f.note)})</span>
      ${pk.rise > 0 ? `<button class="fl-btn" data-rise="${pk.rise}">Peak</button>` : ''}</div>
    <svg class="fl-spark" viewBox="0 0 ${W} ${Hh}" width="100%" height="${Hh}" role="img" aria-label="Water level forecast for ${esc(w.name)}, next two days">
      <line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" class="fl-zero"/>${nowX > 2 && nowX < W ? `<line x1="${nowX}" x2="${nowX}" y1="0" y2="${Hh}" class="fl-nowline"/>` : ''}
      <polyline points="${line}" class="fl-line"/><circle cx="${x(pk.at)}" cy="${y(pk.rise)}" r="3" class="fl-peak"/>
    </svg></div>`;
}
function panel() {
  const i = sim.info;
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  const nows = i.waters.filter((w) => w.live);
  $('info-main').innerHTML = `<h2>Flood simulator</h2><h3>${esc(CITY.name ?? '')}</h3>
    <div class="fl-tabs"><button data-m="sea" class="${sim.mode === 'sea' ? 'on' : ''}">Sea &amp; lakes</button><button data-m="rain" class="${sim.mode === 'rain' ? 'on' : ''}">Cloudburst</button></div>
    <div class="fl-ctl" ${sim.mode === 'sea' ? '' : 'hidden'}>
      <label>Water level <b id="fl-rise">+${sim.rise.toFixed(1)} m</b> above normal</label>
      <input type="range" id="fl-rise-in" min="0" max="5" step="0.1" value="${sim.rise}" aria-label="Water level above normal, metres">
      ${nows.map((w) => `<div class="fl-now">${esc(w.name)}: ${w.now != null ? `<b>${w.now >= 0 ? '+' : ''}${n2(w.now)} m</b> now` : `<b>${n2(w.live.level)} m</b>`} <span class="muted">(${esc(w.live.source)}, ${esc(when(w.live.at))})</span>${w.now != null ? ` <button class="fl-btn" data-now="${w.now}">Now</button>` : ''}</div>`).join('')}
      ${i.waters.map(forecastHtml).join('')}
      ${(i.gauges ?? []).map((g) => `<div class="fl-now">${esc(g.name)}: <b>${n2(g.live.level)} m</b> <span class="muted">(${esc(g.live.source)}, ${esc(when(g.live.at))})</span></div>`).join('')}
      <div class="fl-presets">${[0.5, 1, 2, 3].map((v) => `<button class="fl-btn" data-rise="${v}">+${v} m</button>`).join('')}</div>
      ${i.waters.some((w) => w.events?.length) ? `<div class="fl-presets fl-events">${i.waters.flatMap((w) => (w.events ?? []).map((e) =>
    `<button class="fl-btn" data-rise="${e.level - (w.normal ?? 0)}" title="${esc(e.note ?? '')}">${esc(e.label)} · ${sign(e.level)} m</button>`)).join('')}</div>` : ''}
    </div>
    <div class="fl-ctl" ${sim.mode === 'rain' ? '' : 'hidden'}>
      <label>Rain <b id="fl-rain">${sim.rain} mm</b> falling at once</label>
      <input type="range" id="fl-rain-in" min="10" max="200" step="5" value="${sim.rain}" aria-label="Rainfall, millimetres">
      <div class="fl-presets">${[[30, 'heavy'], [60, 'cloudburst'], [100, '100-year'], [150, 'extreme']].map(([v, t]) => `<button class="fl-btn" data-rain="${v}">${v} mm · ${t}</button>`).join('')}</div>
      ${(i.rain_events ?? []).length ? `<div class="fl-presets fl-events">${i.rain_events.map((e) => `<button class="fl-btn" data-rain="${e.mm}" title="${esc(e.note ?? '')}">${esc(e.label)} · ${e.mm} mm</button>`).join('')}</div>` : ''}
    </div>
    <div id="fl-impact" class="fl-impact muted">Computing…</div>
    <p class="muted fl-note">${sim.mode === 'sea'
    ? 'Connected flooding: water spreads from the sea, lakes and rivers only where it can flow; a hollow behind higher ground stays dry. Defences, pumps and waves are not modelled.'
    : 'Screening, not a forecast (the “Bluespot” method used for Danish cloudburst maps): rain runs downhill and fills the hollows it reaches, overflowing downstream. Sewers, soil and timing are not modelled, so real ponding is usually less.'}
    Heights: ${esc(i.source)} (${esc(i.quality)}), ${i.cell} m cells over ${Math.round((i.box.east - i.box.west) * 111.32 * Math.cos((i.box.north * Math.PI) / 180))} × ${Math.round((i.box.north - i.box.south) * 111.32)} km.</p>
    ${official.length ? `<p class="muted fl-note">Official flood maps for ${esc(CITY.country)} are rows of their own in the sensor list (Flood).</p>` : ''}`;
  const m = $('info-main');
  for (const b of m.querySelectorAll('.fl-tabs button')) b.onclick = () => { sim.mode = b.dataset.m; panel(); draw(); };
  const rise = $('fl-rise-in'), rain = $('fl-rain-in');
  rise.oninput = () => { sim.rise = Number(rise.value); $('fl-rise').textContent = `+${sim.rise.toFixed(1)} m`; later(); };
  rain.oninput = () => { sim.rain = Number(rain.value); $('fl-rain').textContent = `${sim.rain} mm`; later(); };
  for (const b of m.querySelectorAll('[data-rise],[data-now]')) b.onclick = () => { sim.rise = Math.max(0, Math.round(Number(b.dataset.rise ?? b.dataset.now) * 10) / 10); rise.value = sim.rise; $('fl-rise').textContent = `+${sim.rise.toFixed(1)} m`; draw(); };
  for (const b of m.querySelectorAll('[data-rain]')) b.onclick = () => { sim.rain = Number(b.dataset.rain); rain.value = sim.rain; $('fl-rain').textContent = `${sim.rain} mm`; draw(); };
  renderImpact();
}
function renderImpact() {
  const box = $('fl-impact'), d = sim.impact;
  if (!box || !d) return;
  if (d.error) { box.textContent = d.error; return; }
  const item = (x) => `<li class="click" data-lat="${x.lat}" data-lon="${x.lon}"><span>${esc(x.name)}</span><span class="muted">${x.depth_m.toFixed(1)} m</span></li>`;
  box.classList.remove('muted');
  box.innerHTML = `<dl><dt>Flooded land</dt><dd>${n2(d.flooded_km2)} km²</dd><dt>Deeper than 0.5 m</dt><dd>${n2(d.deeper_than_50cm_km2)} km²</dd><dt>Deepest</dt><dd>${n2(d.max_depth_m)} m</dd>
    <dt>Stations / stops</dt><dd>${d.stations.count}</dd><dt>Lines touched</dt><dd>${d.lines.length}</dd><dt>Places</dt><dd>${d.places.count}</dd></dl>
    ${d.stations.count ? `<h4>Stations under water</h4><ul class="fl-list">${d.stations.list.slice(0, 10).map(item).join('')}</ul>` : ''}
    ${d.lines.length ? `<p class="fl-lines">${d.lines.slice(0, 30).map((l) => `<span class="tr-badge">${esc(l.name)}</span>`).join(' ')}</p>` : ''}
    ${d.places.count ? `<h4>Places under water</h4><ul class="fl-list">${d.places.list.slice(0, 8).map(item).join('')}</ul>` : ''}
    ${d.districts.length ? `<p class="muted">Districts: ${d.districts.slice(0, 8).map((x) => esc(x.name)).join(', ')}</p>` : ''}`;
  for (const li of box.querySelectorAll('li.click')) li.onclick = () => viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(Number(li.dataset.lon), Number(li.dataset.lat) - 0.006, 700), orientation: { heading: 0, pitch: Cesium.Math.toRadians(-40) }, duration: 1.5 });
}
async function start() {
  try { sim.info = await (await fetch('api/flood')).json(); } catch { sim.info = null; }
  if (!sim.on) return; // switched off while loading
  if (!sim.info?.ready) { if (sim.li) sim.li.querySelector('.n').textContent = 'building…'; setTimeout(() => sim.on && start(), 20_000); return; }
  if (sim.li) sim.li.querySelector('.n').textContent = '';
  panel();
  draw();
}
function stop() {
  sim.seq++;
  if (sim.layer) viewer.imageryLayers.remove(sim.layer);
  sim.layer = null;
  if ($('info-main').querySelector('.fl-tabs')) $('info').hidden = true;
}

/* ---------- rows ---------- */
const wait = setInterval(() => {
  if (!$('layers')?.children.length) return;
  clearInterval(wait);
  const row = (label, color, toggle) => {
    const li = document.createElement('li');
    li.className = 'off';
    li.innerHTML = `<span class="sw" style="background:${color}"></span>${esc(label)}<span class="n"></span>`;
    li.onclick = () => { const on = li.classList.contains('off'); li.classList.toggle('off', !on); toggle(on); };
    $('layers').appendChild(li);
    return li;
  };
  sim.li = row('Flood simulator', '#3d8bfd', (on) => { sim.on = on; if (on) start(); else stop(); });
  for (const h of official) row(h.label, '#7fb3ff', (on) => {
    if (on) { h.layer = hazardLayer(h); $('info').hidden = false; $('info-extra').innerHTML = ''; $('info-main').innerHTML = `<h2>Official flood map</h2><h3>${esc(h.label)}</h3><p class="muted">${esc(h.legend)}</p><p class="muted fl-note">${esc(h.credit ?? '')}. Drawn as published; the simulator (Flood simulator row) is LivEye's own model.</p>`; }
    else if (h.layer) { viewer.imageryLayers.remove(h.layer); h.layer = null; }
  });
}, 300);
