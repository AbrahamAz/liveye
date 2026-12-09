/* global Cesium */
// Live incidents: map markers + hexagons, an alert counter in the status strip,
// the incident dossier (what was measured + evidence nearby), and the alerts list.
const { Cartesian3, Color, VerticalOrigin, Math: CMath } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https:\/\//i.test(u ?? '') ? u : null);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });
const mins = (a, b = Date.now()) => Math.max(0, Math.round((b - Date.parse(a)) / 60_000));
const MODE_COLOR = { bus: '#007AC9', tram: '#00985F' };
const SEV = { 1: { label: 'Minor', color: '#f2b544' }, 2: { label: 'Moderate', color: '#ff8a3d' }, 3: { label: 'Severe', color: '#e5484d' } };

function ring(color) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.strokeStyle = color; g.lineWidth = 4;
  g.beginPath(); g.arc(32, 32, 24, 0, Math.PI * 2); g.stroke();
  g.fillStyle = color; g.beginPath(); g.arc(32, 32, 7, 0, Math.PI * 2); g.fill();
  g.font = '700 22px "Barlow Condensed", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  return c;
}
const RINGS = Object.fromEntries(Object.entries(SEV).map(([k, v]) => [k, ring(v.color)]));

const layer = { label: 'Incidents (live)', color: '#e5484d', visible: true, li: null,
  bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), ents: [] };
let liveHidden = false, data = { active: [], cleared: [] }, selected = null;
const applyVis = () => { const on = layer.visible && !liveHidden; layer.bb.show = on; for (const e of layer.ents) e.show = on; };
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; applyVis(); };
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length) return;
  clearInterval(waitList);
  const li = document.createElement('li');
  li.innerHTML = `<span class="sw" style="background:${layer.color}"></span>${layer.label}<span class="n"></span>`;
  li.onclick = () => { layer.visible = !layer.visible; li.classList.toggle('off', !layer.visible); applyVis(); };
  layer.li = li;
  ul.appendChild(li);
  render();
}, 300);

// slow pulse on the markers (a single, purposeful motion: something is happening here)
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
scene.preRender.addEventListener(() => {
  if (reduced || !layer.bb.length) return;
  const k = 0.85 + 0.25 * (0.5 + 0.5 * Math.sin(performance.now() / 380));
  for (let i = 0; i < layer.bb.length; i++) layer.bb.get(i).scale = k;
});

async function load() {
  try { data = await (await fetch('api/incidents')).json(); } catch { return; }
  render();
  if (selected) {
    const inc = [...data.active, ...data.cleared].find((x) => x.id === selected);
    if (inc && !$('info').hidden && $('info').dataset.incident === inc.id) showIncident(inc.id, false);
  }
}
function render() {
  layer.bb.removeAll();
  for (const e of layer.ents) viewer.entities.remove(e);
  layer.ents = [];
  for (const inc of data.active) {
    const sev = SEV[inc.severity] ?? SEV[1];
    layer.bb.add({ image: RINGS[inc.severity] ?? RINGS[1], width: 34, height: 34, position: Cartesian3.fromDegrees(inc.lon, inc.lat, 6),
      verticalOrigin: VerticalOrigin.CENTER, ...window.GROUND_PIN, id: { poi: { type: 'incident', id: inc.id } } });
    for (const ring of inc.hex ?? []) {
      layer.ents.push(viewer.entities.add({ polygon: {
        hierarchy: Cartesian3.fromDegreesArray(ring.flat()), material: Color.fromCssColorString(sev.color).withAlpha(0.16),
        outline: false, classificationType: Cesium.ClassificationType.TERRAIN,
      } }));
    }
  }
  applyVis();
  const n = data.active.length;
  if (layer.li) layer.li.querySelector('.n').textContent = n ? `${n} now` : 'none';
  const el = $('hud-alerts');
  el.textContent = n ? `${n} active` : 'clear';
  el.classList.toggle('warn', n > 0);
}

/* ---------- dossier ---------- */
const section = (title, body) => (body ? `<div class="al-sec"><div class="al-h">${esc(title)}</div>${body}</div>` : '');
function showIncident(id, fly = true) {
  const inc = [...data.active, ...data.cleared].find((x) => x.id === id);
  if (!inc) return;
  selected = id;
  window.selectVehicle?.(null);
  const sev = SEV[inc.severity] ?? SEV[1], ev = inc.evidence ?? {};
  const active = inc.status !== 'cleared';
  const head = `${inc.modes?.includes('tram') && !inc.modes.includes('bus') ? 'Trams' : inc.modes?.includes('tram') ? 'Buses and trams' : 'Buses'} at ${Math.round((inc.ratio ?? 0) * 100)}% of normal speed`;
  const routes = (inc.routes ?? []).map((r) => `<span class="tr-badge" style="--c:#3a5a64">${esc(r)}</span>`).join('');
  const traffic = (ev.traffic ?? []).map((t) => `<li><b>${esc(t.type === 'ROAD_WORK' ? 'Roadworks' : 'Traffic notice')}</b> · ${t.dist} m<br>${esc(t.title ?? '')}${t.where ? `<span class="muted"> — ${esc(t.where)}</span>` : ''}${t.features?.length ? `<br><span class="muted">${esc(t.features.join(', '))}</span>` : ''}</li>`).join('');
  // City of Helsinki permits (dig = excavation, site = area rental, traffic = temporary traffic arrangement)
  const WORK_KIND = { dig: 'Dig', site: 'Site', traffic: 'Traffic arrangement' };
  const WORK_CAT = { water: 'water', heat: 'district heat', power: 'power', telecom: 'telecom', gas: 'gas', tram: 'tram track', street: 'street', building: 'building', 'Yleisötilaisuus': 'public event' };
  const works = (ev.works ?? []).map((x) => { const cat = WORK_CAT[x.cat]; return `<li><b>${esc(WORK_KIND[x.kind] ?? x.kind)}${cat ? ` · ${esc(cat)}` : ''}</b> · ${x.dist ? `${x.dist} m` : 'on the spot'}<br>${esc(x.title ?? '')}${x.address ? `<span class="muted"> — ${esc(x.address)}</span>` : ''}${x.end ? `<br><span class="muted">until ${esc(x.end)}</span>` : ''}</li>`; }).join('');
  const newsL = (ev.news ?? []).map((n) => { const u = safeUrl(n.link); return `<li>${u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>` : esc(n.title)} <span class="muted">· ${esc(n.place ?? '')} ${n.dist} m · ${hhmm(n.t)}</span></li>`; }).join('');
  const evs = (ev.events ?? []).map((e) => `<li>${esc(e.name)} <span class="muted">· ${esc(e.place ?? '')} ${e.dist} m · ${hhmm(e.start)}${e.end ? `–${hhmm(e.end)}` : ''}</span></li>`).join('');
  const w = ev.weather, road = ev.road;
  const weather = [w ? `${Math.round(w.temp)}°, precipitation ${w.precip} mm, wind ${w.wind} m/s` : null,
    ev.lightning ? `${ev.lightning} lightning strikes within 10 km in the last 30 min` : null].filter(Boolean).map((x) => `<li>${esc(x)}</li>`).join('');
  const roadL = road?.sensors?.length ? `<li class="muted">${esc(road.station)} · ${road.dist} m</li>${road.sensors.map((s) => `<li>${esc(s.label)}: ${esc(s.text ?? `${s.value} ${s.unit ?? ''}`)}</li>`).join('')}` : '';
  const cams = (ev.cameras ?? []).filter((c) => c.preset).map((c) => `<button class="al-cam" data-cam="${esc(c.id)}" title="${esc(c.name)}"><img src="${esc(c.preset.url)}?t=${Date.parse(c.preset.t) || ''}" alt="${esc(c.name)}" loading="lazy" /><span>${esc(c.name)} · ${c.dist} m</span></button>`).join('')
    + (ev.video ?? []).map((v) => `<button class="al-cam al-vid" data-video="${esc(v.id)}"><span>▶ ${esc(v.name)} · live video · ${v.dist} m</span></button>`).join('');
  $('info').hidden = false;
  $('info').dataset.incident = id;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2 style="color:${sev.color}">${active ? 'Incident' : 'Cleared incident'} · ${sev.label}</h2>
    <h3>${esc(head)}</h3>
    <div class="muted">${inc.near ? `near ${esc(inc.near)} · ` : ''}${active ? `since ${hhmm(inc.startedAt)} (${mins(inc.startedAt)} min)` : `${hhmm(inc.startedAt)}–${hhmm(inc.endedAt)}`}</div>
    <dl class="al-dl">
      <dt>Speed</dt><dd>${inc.vNow} km/h now vs ${inc.vRef} km/h normal <span class="muted">(${esc(inc.refSource === 'history' ? 'usual for this hour' : 'previous 90 min')})</span></dd>
      <dt>Vehicles</dt><dd>${inc.vehicles} in the area${inc.losing ? `, ${inc.losing} lost over 2.5 min (avg ${Math.round(inc.avgLossS / 60)} min)` : ''}</dd>
      <dt>Standing</dt><dd>${Math.round((inc.stoppedShare ?? 0) * 100)}% of position reports stationary (normally ${Math.round((inc.stoppedRef ?? 0) * 100)}%)</dd>
      <dt>Lines</dt><dd class="tr-routes">${routes}</dd>
    </dl>
    <div class="al-cause"><span class="muted">Likely cause</span><b>${esc(inc.cause)}</b></div>
    ${section('Traffic notices nearby', traffic && `<ul class="al-list">${traffic}</ul>`)}
    ${section('City works nearby', works && `<ul class="al-list">${works}</ul>`)}
    ${section('News nearby (12 h)', newsL && `<ul class="al-list">${newsL}</ul>`)}
    ${section('Events nearby', evs && `<ul class="al-list">${evs}</ul>`)}
    ${section('Weather', weather && `<ul class="al-list">${weather}</ul>`)}
    ${section('Road surface', roadL && `<ul class="al-list">${roadL}</ul>`)}
    ${section('Look at it', cams && `<div class="al-cams">${cams}</div>`)}
    <button class="btn fl-btn" id="al-fly">Fly to the area</button>
    <button class="btn fl-btn" id="al-replay">Replay it from 5 minutes before</button>
    <div class="muted fl-note">Detected from live HSL vehicle positions; the cause is a best guess from what is nearby, not a confirmed report.</div>`;
  for (const b of $('info-main').querySelectorAll('[data-cam]')) b.onclick = () => window.openRoadCam?.(b.dataset.cam);
  for (const b of $('info-main').querySelectorAll('[data-video]')) b.onclick = () => window.openLiveVideo?.(b.dataset.video);
  $('al-fly').onclick = () => flyTo(inc);
  $('al-replay').onclick = () => { flyTo(inc); window.openTimeMachine?.(Date.parse(inc.startedAt) - 5 * 60_000); };
  if (fly) flyTo(inc);
}
function flyTo(inc) {
  viewer.camera.flyTo({ destination: Cartesian3.fromDegrees(inc.lon, inc.lat - 0.012, 1400),
    orientation: { heading: 0, pitch: CMath.toRadians(-45), roll: 0 }, duration: 1.4 });
}

/* ---------- alerts list (click the counter in the status strip) ---------- */
function showList() {
  selected = null;
  window.selectVehicle?.(null);
  const row = (inc) => {
    const sev = SEV[inc.severity] ?? SEV[1];
    return `<li data-inc="${esc(inc.id)}"><span class="al-dot" style="background:${sev.color}"></span>
      <span><b>${esc(inc.near ?? `${inc.lat.toFixed(3)}, ${inc.lon.toFixed(3)}`)}</b> · ${Math.round(inc.ratio * 100)}% speed<br>
      <span class="muted">${esc(inc.cause)} · ${inc.status === 'cleared' ? `${hhmm(inc.startedAt)}–${hhmm(inc.endedAt)}` : `${mins(inc.startedAt)} min`}</span></span></li>`;
  };
  $('info').hidden = false;
  $('info').dataset.incident = '';
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>Alerts</h2><h3>${data.active.length ? `${data.active.length} active` : 'Nothing unusual right now'}</h3>
    ${data.active.length ? `<ul class="al-rows">${data.active.map(row).join('')}</ul>` : '<div class="muted">Buses and trams are moving at their normal speeds everywhere.</div>'}
    ${data.cleared?.length ? `<div class="al-h" style="margin-top:12px">Earlier today</div><ul class="al-rows">${data.cleared.map(row).join('')}</ul>` : ''}
    ${(() => { const g = window.ghostSummary; if (!g?.summary) return ''; const s = g.summary;
      const pct = s.scheduledNow ? Math.round((100 * s.running) / s.scheduledNow) : 100;
      return `<div class="al-h" style="margin-top:12px">Service delivered now</div>
        <div class="al-cause"><b>${s.running} of ${s.scheduledNow} scheduled trips running (${pct}%)</b>
        <span class="muted">${s.missing} missing${s.missing ? `, ${s.unannounced} without an HSL notice` : ''}${g.byRoute?.length ? ` · lines: ${g.byRoute.slice(0, 8).map((r) => esc(r.route)).join(', ')}` : ''}</span></div>`; })()}
    <div class="muted fl-note">Baseline: ${data.baselineCells ? `${data.baselineCells.toLocaleString('en-GB')} area-hours from recorded history; areas with under 3 days use their previous 90 minutes` : 'previous 90 minutes per area (history still building)'}.</div>`;
  for (const li of $('info-main').querySelectorAll('[data-inc]')) li.onclick = () => showIncident(li.dataset.inc);
}
$('hud-alerts-btn').onclick = showList;

const prevIntel = window.onIntelPick;
window.onIntelPick = (poi) => { if (poi.type === 'incident') showIncident(poi.id); else prevIntel?.(poi); };

load();
setInterval(load, 30_000);
