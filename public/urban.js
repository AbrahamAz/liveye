/* global Cesium */
// More city layers (server/urban.js): road maintenance, city bikes, parking, slip warnings, city feedback,
// traffic noise, population grid, 2100 sea flood level, tourist coach stops. All lazy: nothing is fetched
// until a layer is turned on (except the slip-warning status, which is tiny and drives a banner).
const { Cartesian2, Cartesian3, Color, NearFarScalar, DistanceDisplayCondition } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https:\/\//i.test(u ?? '') ? u : null);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });
const dayTime = (t) => new Date(t).toLocaleString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const ago = (t) => { const m = Math.round((Date.now() - Date.parse(t)) / 60_000); return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const getJson = async (key) => (await fetch(`api/urban/${key}`)).json();

/* ---------- plumbing ---------- */
const layers = [];
let liveHidden = false;
const picks = new Map(); // id -> () => card
function layer(label, color, build, extra = {}) {
  const l = { label, color, on: false, built: false, loading: false, prims: [], li: null, note: '', build, ...extra };
  l.apply = () => { const v = l.on && !liveHidden; for (const p of l.prims) p.show = v; l.onShow?.(v); };
  l.setNote = (n) => { l.note = n; if (l.li) l.li.querySelector('.n').textContent = n; };
  l.clear = () => { for (const p of l.prims) (p instanceof Cesium.ImageryLayer ? viewer.imageryLayers.remove(p) : scene.primitives.remove(p)); l.prims = []; };
  l.load = async () => {
    l.loading = true;
    try { await l.build(l); l.built = true; } catch (e) {
      console.warn(label, e.message ?? e); l.setNote('loading…');
      setTimeout(() => { if (l.on && !l.built && !l.loading) l.load(); }, 20_000);
    } finally { l.loading = false; l.apply(); }
  };
  l.toggle = () => { l.on = !l.on; l.li?.classList.toggle('off', !l.on); if (l.on && !l.built && !l.loading) l.load(); l.apply(); };
  // refresh while on (rebuild in place)
  if (extra.every) setInterval(() => { if (l.built && l.on && !l.loading) l.load(); }, extra.every);
  layers.push(l);
  return l;
}
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; for (const l of layers) l.apply(); };

function card(kind, title, rows, extraHtml = '') {
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(kind)}</h2><h3>${esc(title)}</h3><dl>${rows
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${extraHtml}`;
}
const note = (html) => `<div class="muted fl-note">${html}</div>`;

const pinImgs = new Map();
function pin(color, glyph, size = 20) {
  const k = `${color}|${glyph}|${size}`;
  if (pinImgs.has(k)) return pinImgs.get(k);
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.fillStyle = 'rgba(7,15,18,0.88)'; g.strokeStyle = color; g.lineWidth = 1.6;
  g.beginPath(); g.arc(size / 2, size / 2, size / 2 - 1.5, 0, Math.PI * 2); g.fill(); g.stroke();
  g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `700 ${glyph.length > 1 ? 9 : 11}px "IBM Plex Mono", monospace`;
  g.fillText(glyph, size / 2, size / 2 + 1);
  pinImgs.set(k, c);
  return c;
}
function pins(items, { far = 20_000, size = 20 } = {}) {
  const bb = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
  for (const it of items) {
    bb.add({ position: Cartesian3.fromDegrees(it.lon, it.lat, 2), image: pin(it.color, it.glyph, size), width: size, height: size,
      id: { poi: { type: 'urban', id: it.id } }, distanceDisplayCondition: new DistanceDisplayCondition(0, far),
      scaleByDistance: new NearFarScalar(500, 1.1, far, 0.6), ...window.GROUND_PIN });
  }
  return bb;
}
const instColor = (css, a) => Cesium.ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString(css).withAlpha(a));
function drapePolys(instances) {
  return scene.primitives.add(new Cesium.GroundPrimitive({ geometryInstances: instances, classificationType: Cesium.ClassificationType.TERRAIN,
    appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }), asynchronous: true }));
}
const hierarchy = (rings) => new Cesium.PolygonHierarchy(Cartesian3.fromDegreesArray(rings[0].flat()),
  rings.slice(1).map((h) => new Cesium.PolygonHierarchy(Cartesian3.fromDegreesArray(h.flat()))));
function legendBox(id) {
  const el = document.createElement('div');
  el.className = 'aq-legend urban-legend';
  el.id = id;
  el.hidden = true;
  document.body.appendChild(el);
  return el;
}

/* ======================= road maintenance ======================= */
// Fintraffic tracking covers state roads only (ring roads, motorways, main exits); the city's own
// plough fleet (Stara) isn't open data.
const TASK = [
  [/PLOUGH|SLUSH|SNOW/, 'Snow ploughing', '#e8f4ff'], [/SALT|SAND|FRICTION|ANTI_?SKID|ANTISKID/, 'Gritting / salting', '#ffb347'],
  [/BRUSH|SWEEP|CLEAN/, 'Brushing / cleaning', '#7bd88f'], [/PATCH|PAV|REPAIR/, 'Patching / repairs', '#c9a0ff'],
  [/CHECK|INSPECT|MONITOR/, 'Inspection', '#8fa0a8'],
];
const taskInfo = (tasks) => { for (const [re, label, color] of TASK) if (tasks.some((t) => re.test(t))) return { label, color }; return { label: 'Other maintenance', color: '#5fb3c9' }; };
const prettyTask = (t) => t.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const maint = layer('Road maintenance (3 h)', '#ffb347', async (l) => {
  const d = await getJson('maintenance');
  if (!d.at) throw new Error('not loaded yet');
  const inst = [];
  for (const r of d.list) {
    const { color } = taskInfo(r.tasks);
    const age = Math.min(1, (Date.now() - Date.parse(r.t)) / (3 * 3600e3));
    const id = `mt:${r.id}`;
    picks.set(id, () => card('Road maintenance', taskInfo(r.tasks).label, [
      ['Tasks', r.tasks.map(prettyTask).join(', ')], ['When', `${hhmm(r.t)} · ${ago(r.t)}`], ['Source', r.source],
    ], note('Fintraffic road-maintenance tracking: state roads only (ring roads, motorways, main exits). The city\'s own street ploughs are not open data. Lines fade with age over 3 h.')));
    inst.push(new Cesium.GeometryInstance({ geometry: new Cesium.GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(r.line.flat()), width: 4 }),
      id: { poi: { type: 'urban', id } }, attributes: { color: instColor(color, 1 - age * 0.65) } }));
  }
  l.clear();
  if (inst.length) l.prims.push(scene.primitives.add(new Cesium.GroundPolylinePrimitive({ geometryInstances: inst, classificationType: Cesium.ClassificationType.TERRAIN,
    appearance: new Cesium.PolylineColorAppearance(), asynchronous: true })));
  const winter = d.list.filter((r) => /PLOUGH|SLUSH|SNOW|SALT|SAND/.test(r.tasks.join())).length;
  l.setNote(`${d.list.length}${winter ? ` · ${winter} winter` : ''}`);
}, { every: 5 * 60_000 });

/* ======================= city bikes ======================= */
const bikes = layer('City bikes', '#f7d038', async (l) => {
  const d = await getJson('bikes');
  if (!d.at) throw new Error('not loaded yet');
  const month = new Date().getMonth(); // HSL city bikes run April–October
  const season = month >= 3 && month <= 9;
  const items = d.list.map((s) => {
    const id = `bk:${s.id}`;
    picks.set(id, () => card('City bike station', s.name, [
      ['Address', s.address], ['City', s.city], ['Docks', s.capacity],
      ['Bikes now', d.live ? s.bikes : null], ['Free docks', d.live ? s.spaces : null],
    ], note(`${d.live ? 'Live availability from Digitransit.' : 'Live bike counts need a Digitransit key (DIGITRANSIT_KEY); this shows the stations only.'} HSL city bikes run April–October${season ? '' : ', so the stations are empty now'}.`)));
    const glyph = d.live && s.bikes != null ? String(Math.min(99, s.bikes)) : 'b';
    return { id, lon: s.lon, lat: s.lat, color: !season ? '#8f8a5a' : d.live && s.bikes === 0 ? '#e5484d' : '#f7d038', glyph };
  });
  l.clear();
  l.prims.push(pins(items, { far: 12_000, size: 18 }));
  l.setNote(`${d.list.length}${d.live ? ' · live' : season ? '' : ' · off season'}`);
}, { every: 2 * 60_000 });

/* ======================= parking ======================= */
const parking = layer('Parking occupancy', '#5fb3c9', async (l) => {
  const d = await getJson('parking');
  if (!d.at || !d.list.length) throw new Error('not loaded yet');
  const inst = [];
  for (const a of d.list) {
    const ratio = a.parked != null && a.capacity ? Math.min(1.2, a.parked / a.capacity) : null;
    const color = ratio == null ? '#8fa0a8' : ratio < 0.6 ? '#40c478' : ratio < 0.85 ? '#f5c442' : '#e5484d';
    const id = `pk:${a.id}`;
    picks.set(id, () => card('Parking area', ratio == null ? 'Occupancy unknown' : `${Math.round(ratio * 100)} % full`, [
      ['Parked now', a.parked], ['Capacity (estimate)', a.capacity],
    ], note(`Parkkiopas (City of Helsinki parking API). Occupancy comes from parking payments, so free or permit parking isn't counted.${d.statsError ? ' The occupancy feed is not responding right now; areas only.' : ''}`)));
    for (const rings of a.polys) {
      if (!rings?.[0] || rings[0].length < 4) continue;
      inst.push(new Cesium.GeometryInstance({ geometry: new Cesium.PolygonGeometry({ polygonHierarchy: hierarchy(rings) }), id: { poi: { type: 'urban', id } },
        attributes: { color: instColor(color, ratio == null ? 0.3 : 0.55) } }));
    }
  }
  l.clear();
  if (inst.length) l.prims.push(drapePolys(inst));
  const known = d.list.filter((a) => a.parked != null).length;
  l.setNote(d.statsError || !known ? `${d.list.length} · occupancy n/a` : `${d.list.length} · ${hhmm(d.statsAt)}`);
}, { every: 15 * 60_000 });

/* ======================= slip warnings ======================= */
const banner = document.createElement('div');
banner.id = 'slip-banner';
banner.hidden = true;
document.body.appendChild(banner);
let slipState = null;
const slip = layer('Slip warnings (pedestrians)', '#9cc3e6', async (l) => {
  slipState = await getJson('slip');
  if (!slipState.at) throw new Error('not loaded yet');
  const a = slipState.active;
  banner.innerHTML = a ? `<b>Slippery pavements</b> · pedestrian slip warning for Helsinki, issued ${esc(dayTime(a.at))}` : '';
  l.setNote(a ? 'ACTIVE' : slipState.latest ? `none · last ${new Date(slipState.latest.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : 'none');
}, { every: 30 * 60_000, onShow: (v) => { banner.hidden = !(v && slipState?.active); } });

/* ======================= city feedback ======================= */
const STATUS = { READY: ['Handled', '#8fa0a8'], PROCESSING: ['Being handled', '#f2b544'], OPEN: ['Open', '#f2b544'], RECEIVED: ['Received', '#f2b544'] };
const feedback = layer('City feedback (7 days)', '#f2b544', async (l) => {
  const d = await getJson('feedback');
  if (!d.at) throw new Error('not loaded yet');
  const items = d.list.map((f) => {
    const id = `fb:${f.id}`;
    const [word, color] = STATUS[f.status] ?? [f.status ?? 'Unknown', '#f2b544'];
    picks.set(id, () => {
      const photo = safeUrl(f.photo);
      card('City feedback', f.title || f.address || 'Feedback', [
        ['Where', f.address], ['Sent', `${dayTime(f.at)} · ${ago(f.at)}`], ['Status', word], ['Updated', f.updated ? dayTime(f.updated) : null],
      ], `${photo ? `<img class="intel-photo" src="${esc(photo)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}
         ${f.text ? `<p class="place-desc">${esc(f.text)}</p>` : ''}${f.notes ? `<p class="place-desc"><b>City's reply:</b> ${esc(f.notes)}</p>` : ''}
         ${note('Feedback residents sent to the City of Helsinki and the city chose to publish (Open311). Text as written, usually Finnish.')}`);
    });
    return { id, lon: f.lon, lat: f.lat, color, glyph: '!' };
  });
  l.clear();
  l.prims.push(pins(items, { far: 15_000, size: 18 }));
  l.setNote(String(d.list.length));
}, { every: 10 * 60_000 });

/* ======================= traffic noise ======================= */
const noiseLegend = legendBox('noise-legend');
noiseLegend.innerHTML = `<b>Traffic noise, daytime</b> · dB L<sub>Aeq</sub> 7–22 · all traffic, 2022
  <img src="https://kartta.hel.fi/ws/geoserver/avoindata/wms?service=WMS&version=1.1.1&request=GetLegendGraphic&format=image/png&layer=avoindata:Meluselvitys_2022_Helsinki_yhteismelu_LAeg_7-22_NPM" alt="40 to 85 dB colour scale" />`;
const noise = layer('Traffic noise (day)', '#e04f8a', async (l) => {
  const lyr = viewer.imageryLayers.addImageryProvider(new Cesium.WebMapServiceImageryProvider({
    url: 'https://kartta.hel.fi/ws/geoserver/avoindata/wms', layers: 'avoindata:Meluselvitys_2022_Helsinki_yhteismelu_LAeg_7-22_NPM',
    parameters: { format: 'image/png', transparent: true }, rectangle: Cesium.Rectangle.fromDegrees(24.78, 60.13, 25.27, 60.30),
    credit: 'City of Helsinki noise survey 2022 (CC BY 4.0)',
  }));
  lyr.alpha = 0.55;
  l.prims.push(lyr);
  l.setNote('2022 survey');
}, { onShow: (v) => { noiseLegend.hidden = !v; } });

/* ======================= population grid ======================= */
const POP_RAMP = ['#1d3b53', '#2a6f97', '#3fa7c9', '#8fd3c4', '#f2e394', '#f2b544', '#e5484d'];
const popLegend = legendBox('pop-legend');
const AGE_LABELS = ['0–9', '10–19', '20–29', '30–39', '40–49', '50–59', '60–69', '70–79', '80+'];
const population = layer('Population (250 m grid)', '#3fa7c9', async (l) => {
  const d = await getJson('population');
  if (!d.at) throw new Error('not loaded yet');
  const steps = [25, 100, 250, 500, 800, 1200]; // residents per 250 m cell
  const colorOf = (n) => POP_RAMP[steps.findIndex((s) => n < s) === -1 ? POP_RAMP.length - 1 : steps.findIndex((s) => n < s)];
  const inst = d.cells.map(([w, s, e, n, pop, space, ages], i) => {
    const id = `pop:${i}`;
    picks.set(id, () => {
      const known = ages.some((a) => a != null);
      const max = Math.max(...ages.map((a) => a ?? 0), 1);
      card('Population', `${pop.toLocaleString('en-GB')} residents`, [
        ['Per km²', Math.round(pop / 0.0625).toLocaleString('en-GB')], ['Floor area per resident', space != null ? `${space} m²` : null], ['Year', d.year],
      ], `${known ? `<div class="pop-ages">${ages.map((a, k) => `<div><span>${AGE_LABELS[k]}</span><i style="width:${Math.round(((a ?? 0) / max) * 100)}%"></i><b>${a ?? '–'}</b></div>`).join('')}</div>`
        : '<p class="muted">Age groups are hidden for small cells (privacy).</p>'}${note('HSY population grid, 250 m cells, residents on 1 Jan.')}`);
    });
    return new Cesium.GeometryInstance({ geometry: new Cesium.RectangleGeometry({ rectangle: Cesium.Rectangle.fromDegrees(w, s, e, n) }),
      id: { poi: { type: 'urban', id } }, attributes: { color: instColor(colorOf(pop), 0.45) } });
  });
  l.clear();
  l.prims.push(drapePolys(inst));
  popLegend.innerHTML = `<b>Residents per 250 m cell</b> · ${d.year}<div>${POP_RAMP.map((c, i) => `<span><i style="background:${c}"></i>${i === 0 ? `<${steps[0]}` : i < steps.length ? `${steps[i - 1]}–` : `${steps.at(-1)}+`}</span>`).join('')}</div>`;
  l.setNote(`${d.year}`);
}, { onShow: (v) => { popLegend.hidden = !v; } });

/* ======================= sea flood level 2100 ======================= */
// FMI's site-specific flood levels for 2100 along the shore (2.9–3.1 m, N2000). Shown as a translucent
// water surface at the median level over the coastal area: wherever the terrain is lower, it floods.
const flood = layer('Sea flood 2100', '#4fa3ff', async (l) => {
  const d = await getJson('flood');
  if (!d.at || !d.list.length) throw new Error('not loaded yet');
  const levels = d.list.map((p) => p.level).sort((a, b) => a - b);
  const level = levels[Math.floor(levels.length / 2)];
  picks.set('flood:plane', () => card('Sea flood level, year 2100', `+${level.toFixed(2)} m`, [
    ['Range along the shore', `${levels[0].toFixed(2)}–${levels.at(-1).toFixed(2)} m`], ['Height system', 'N2000 (≈ sea level)'],
  ], note('FMI estimate of the local sea flood level in 2100, used by the city for safe building heights. Drawn as water at the median level: land below it shows as flooded. The terrain model is coarse, so treat edges as approximate.')));
  const plane = scene.primitives.add(new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({ geometry: new Cesium.RectangleGeometry({ rectangle: Cesium.Rectangle.fromDegrees(24.82, 60.10, 25.26, 60.27), height: level,
        // fine granularity: with corner vertices only, the flat 25 km sheet sags ~12 m under the curved earth and vanishes
        granularity: Cesium.Math.toRadians(0.005), vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT }),
      id: { poi: { type: 'urban', id: 'flood:plane' } }, attributes: { color: instColor('#2f7fd1', 0.42) } }),
    appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }), asynchronous: true,
  }));
  const items = d.list.filter((_, i) => i % 3 === 0).map((p, i) => {
    const id = `fl:${i}`;
    picks.set(id, () => card('Sea flood level, year 2100', `+${p.level.toFixed(2)} m here`, [['Measured at a tide gauge', p.gauge ? 'yes' : null]],
      note('FMI site-specific flood level for 2100 (N2000).')));
    return { id, lon: p.lon, lat: p.lat, color: '#4fa3ff', glyph: p.level.toFixed(1) };
  });
  l.clear();
  l.prims.push(plane, pins(items, { far: 4000, size: 22 }));
  l.setNote(`+${level.toFixed(1)} m`);
});

/* ======================= tourist coach stops ======================= */
const coach = layer('Tourist coach stops', '#d6a2e8', async (l) => {
  const d = await getJson('coach');
  if (!d.at) throw new Error('not loaded yet');
  const items = d.list.map((c) => {
    const id = `co:${c.id}`;
    picks.set(id, () => card(c.kind === 'stop' ? 'Tourist coach stop' : 'Coach parking', `${c.ref ? `${c.ref} · ` : ''}${c.name ?? ''}`, [
      ['Time limit', c.limit], ['Season', c.season?.replace(/[()]/g, '')], ['Note', c.info],
    ], note('City of Helsinki tourist traffic stops and coach parking.')));
    return { id, lon: c.lon, lat: c.lat, color: '#d6a2e8', glyph: c.kind === 'stop' ? 'C' : 'P' };
  });
  l.clear();
  l.prims.push(pins(items, { far: 20_000 }));
  l.setNote(String(d.list.length));
});

/* ---------- picks + sensor-list rows ---------- */
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length || !window.onIntelPick) return;
  clearInterval(waitList);
  const prevPick = window.onIntelPick;
  window.onIntelPick = (poi) => { if (poi?.type === 'urban') picks.get(poi.id)?.(); else prevPick(poi); };
  for (const l of layers) {
    const li = document.createElement('li');
    li.className = 'off';
    li.innerHTML = `<span class="sw" style="background:${l.color}"></span>${esc(l.label)}<span class="n">${esc(l.note)}</span>`;
    li.onclick = l.toggle;
    l.li = li;
    ul.appendChild(li);
  }
}, 300);
void maint; void bikes; void parking; void slip; void feedback; void noise; void population; void flood; void coach;
