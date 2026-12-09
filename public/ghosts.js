/* global Cesium */
// Missing departures ("ghost trips"): drawn where the vehicle should be according to the
// timetable, as a hollow marker in the line's colour. Data from /api/ghosts (server/ghosts.js).
const { Cartesian2, Cartesian3, VerticalOrigin } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: (window.CITY?.tz ?? 'Europe/Helsinki'), hour: '2-digit', minute: '2-digit' });
const MODE_COLOR = { bus: '#007AC9', tram: '#00985F', metro: '#FF6319', train: '#8C4799', ferry: '#00B9E4' };

function ghostIcon(color, announced) {
  const c = document.createElement('canvas');
  c.width = c.height = 56;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.setLineDash([3, 2.5]); g.lineWidth = 2; g.strokeStyle = color;
  g.fillStyle = 'rgba(7,15,18,0.75)';
  g.beginPath(); g.arc(14, 14, 11, 0, Math.PI * 2); g.fill(); g.stroke();
  g.setLineDash([]); g.strokeStyle = announced ? '#8a9a9c' : '#e5484d'; g.lineWidth = 2.2;
  g.beginPath(); g.moveTo(9, 9); g.lineTo(19, 19); g.moveTo(19, 9); g.lineTo(9, 19); g.stroke();
  return c;
}
const icons = new Map();
const iconFor = (mode, announced) => {
  const k = `${mode}|${announced}`;
  if (!icons.has(k)) icons.set(k, ghostIcon(MODE_COLOR[mode] ?? '#c9d1db', announced));
  return icons.get(k);
};

const layer = { label: 'Missing departures', color: '#e5484d', visible: true, li: null,
  bb: scene.primitives.add(new Cesium.BillboardCollection({ scene })), labels: scene.primitives.add(new Cesium.LabelCollection({ scene })) };
let liveHidden = false, data = null;
const applyVis = () => { const on = layer.visible && !liveHidden && !window.replay?.active; layer.bb.show = layer.labels.show = on; };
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

async function load() {
  try { data = await (await fetch('api/ghosts')).json(); } catch { return; }
  render();
}
function render() {
  layer.bb.removeAll(); layer.labels.removeAll();
  for (const g of data?.list ?? []) {
    const position = Cartesian3.fromDegrees(g.lon, g.lat, 6);
    layer.bb.add({ image: iconFor(g.mode, g.announced), width: 28, height: 28, position, verticalOrigin: VerticalOrigin.CENTER,
      ...window.GROUND_PIN, id: { poi: { type: 'ghost', id: g.trip } } });
    layer.labels.add({ position, text: g.route, font: '600 12px "Barlow Condensed", sans-serif', fillColor: Cesium.Color.WHITE,
      outlineColor: Cesium.Color.BLACK, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(16, -10),
      horizontalOrigin: Cesium.HorizontalOrigin.LEFT, ...window.GROUND_PIN,
      distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 25_000) });
  }
  applyVis();
  const s = data?.summary;
  if (layer.li) layer.li.querySelector('.n').textContent = s ? `${s.missing} now` : '';
  window.ghostSummary = data; // alerts.js shows the service-delivered line in the alerts list
}

function showGhost(id) {
  const g = data?.list.find((x) => x.trip === id);
  if (!g) return;
  window.selectVehicle?.(null);
  $('info').hidden = false;
  $('info').dataset.incident = '';
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2 style="color:${g.announced ? 'var(--muted)' : 'var(--bad)'}">Missing departure${g.announced ? ' · announced' : ''}</h2>
    <h3><span class="tr-badge" style="--c:${MODE_COLOR[g.mode] ?? '#888'}">${esc(g.route)}</span> → ${esc(g.headsign)}</h3>
    <dl class="al-dl">
      <dt>Scheduled</dt><dd>${hhmm(g.start)}–${hhmm(g.end)}</dd>
      <dt>Should be</dt><dd>near ${esc(g.next)} now (by the timetable)</dd>
      <dt>Status</dt><dd>${esc(g.reason)}</dd>
    </dl>
    <div class="muted fl-note">Compared each minute: today's HSL timetable vs the live HSL vehicles. Lines with no live vehicle all day are left out (no real-time data).</div>`;
}
const prevIntel = window.onIntelPick;
window.onIntelPick = (poi) => { if (poi.type === 'ghost') showGhost(poi.id); else prevIntel?.(poi); };

load();
setInterval(load, 60_000);
setInterval(applyVis, 1000); // hide while the time machine is active
