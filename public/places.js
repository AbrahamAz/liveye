/* global Cesium */
// Places: City of Helsinki Service Map (server/places.js), OpenStreetMap in the other cities (server/extras.js): sights & museums, food & nightlife,
// hotels, hospitals & emergency, health stations & pharmacies. One pin per address; the card lists every
// unit there (a hospital's departments). All off by default, loaded on first use.
const { Cartesian2, Cartesian3, Color, NearFarScalar, DistanceDisplayCondition, LabelStyle } = Cesium;
const viewer = window.viewer, scene = viewer.scene;
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? '') ? u : null);

// category -> [label, colour, glyph]
const CATS = {
  sight: ['Sight', '#f2b544', '★'], museum: ['Museum', '#e08a5c', 'M'],
  restaurant: ['Restaurant', '#ef8fb0', 'R'], bar: ['Bar / nightlife', '#b48cff', 'B'],
  hotel: ['Hotel / accommodation', '#6fb7d9', 'H'],
  emergency: ['Emergency department', '#e5484d', '+'], hospital: ['Hospital', '#ff8a8a', 'H'],
  station: ['Health station', '#5fd3a5', '+'], pharmacy: ['Pharmacy', '#7bd88f', 'Rx'], dental: ['Dental care', '#9ad1ff', 'D'],
};
const LAYERS = [
  { key: 'sights', label: 'Sights & museums', color: CATS.sight[1], far: 25_000 },
  { key: 'food', label: 'Food & nightlife', color: CATS.restaurant[1], far: 5_000 },
  { key: 'hotels', label: 'Hotels', color: CATS.hotel[1], far: 15_000 },
  { key: 'hospitals', label: 'Hospitals & emergency', color: CATS.emergency[1], far: 40_000, labelCats: ['emergency'] }, // emergency departments get a name label
  { key: 'clinics', label: 'Health stations & pharmacies', color: CATS.station[1], far: 15_000 },
];

const icons = new Map();
function icon(cat) {
  if (icons.has(cat)) return icons.get(cat);
  const [, color, glyph] = CATS[cat] ?? CATS.sight;
  const s = 22, c = document.createElement('canvas');
  c.width = c.height = s * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.fillStyle = 'rgba(7,15,18,0.88)'; g.strokeStyle = color; g.lineWidth = 1.6;
  g.beginPath(); g.roundRect(1.5, 1.5, s - 3, s - 3, 5); g.fill(); g.stroke();
  g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `700 ${glyph.length > 1 ? 10 : glyph === '+' ? 17 : 12}px "IBM Plex Mono", monospace`;
  g.fillText(glyph, s / 2, s / 2 + 1);
  icons.set(cat, c);
  return c;
}

let liveHidden = false;
const byId = new Map();
for (const L of LAYERS) Object.assign(L, { on: false, built: false, loading: false, bb: null, labels: null, li: null });
const apply = (L) => { for (const p of [L.bb, L.labels]) if (p) p.show = L.on && !liveHidden; };
const prevSetLiveHidden = window.setLiveHidden;
window.setLiveHidden = (h) => { prevSetLiveHidden?.(h); liveHidden = h; LAYERS.forEach(apply); };
const note = (L, t) => { if (L.li) L.li.querySelector('.n').textContent = t; };

async function build(L) {
  L.loading = true;
  try {
    const { at, list } = await (await fetch(`api/places/${L.key}`)).json();
    if (!at) throw new Error('not loaded yet');
    L.bb ??= scene.primitives.add(new Cesium.BillboardCollection({ scene }));
    L.bb.removeAll();
    if (L.labels) L.labels.removeAll();
    for (const p of list) {
      byId.set(p.id, p);
      L.bb.add({ position: Cartesian3.fromDegrees(p.lon, p.lat, 3), image: icon(p.cat), width: 22, height: 22,
        id: { poi: { type: 'place', id: p.id } }, distanceDisplayCondition: new DistanceDisplayCondition(0, L.far),
        scaleByDistance: new NearFarScalar(500, 1.1, L.far, 0.6), ...window.GROUND_PIN });
      if (L.labelCats?.includes(p.cat)) {
        L.labels ??= scene.primitives.add(new Cesium.LabelCollection({ scene }));
        L.labels.add({ position: Cartesian3.fromDegrees(p.lon, p.lat, 3), text: p.entries[0].name ?? '', font: '600 12px "Barlow Condensed", sans-serif',
          fillColor: Color.WHITE, outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(0, -26), distanceDisplayCondition: new DistanceDisplayCondition(0, 12_000), ...window.GROUND_PIN });
      }
    }
    L.built = true;
    note(L, String(list.length));
  } catch (e) {
    console.warn(L.label, e.message ?? e);
    note(L, 'loading…');
    setTimeout(() => { if (L.on && !L.built && !L.loading) build(L); }, 20_000);
  } finally {
    L.loading = false;
    apply(L);
  }
}
function toggle(L) {
  L.on = !L.on;
  L.li?.classList.toggle('off', !L.on);
  if (L.on && !L.built && !L.loading) build(L);
  apply(L);
}
// the register changes slowly: refresh what has been loaded once a day
setInterval(() => { for (const L of LAYERS) if (L.built) build(L); }, 24 * 3600e3);

function showPlace(p) {
  const first = p.entries[0];
  const photo = safeUrl(p.entries.find((e) => e.photo)?.photo);
  const OSM = window.CITY && window.CITY.id !== 'helsinki'; // other cities: OpenStreetMap (server/extras.js)
  const link = (e) => (OSM ? `https://www.openstreetmap.org/${{ n: 'node', w: 'way', r: 'relation' }[e.id[0]]}/${e.id.slice(1)}` : `https://palvelukartta.hel.fi/en/unit/${encodeURIComponent(e.id)}`);
  const www = safeUrl(first.www);
  const more = p.entries.slice(1, 25);
  $('info').hidden = false;
  $('info-extra').innerHTML = '';
  $('info-main').innerHTML = `<h2>${esc(CATS[p.cat]?.[0] ?? 'Place')}</h2><h3>${esc(first.name ?? p.address ?? 'Place')}</h3>
    ${photo ? `<img class="intel-photo" src="${esc(photo)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}
    <dl>${[['Address', p.address], ['Phone', first.phone]].filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${first.desc ? `<p class="place-desc">${esc(first.desc)}</p>` : ''}
    <p>${www ? `<a href="${esc(www)}" target="_blank" rel="noopener noreferrer">Website</a> · ` : ''}<a href="${esc(link(first))}" target="_blank" rel="noopener noreferrer">${OSM ? 'OpenStreetMap' : 'Service Map'}</a></p>
    ${more.length ? `<div class="place-more"><b>Also at this address</b><ul>${more.map((e) => `<li><a href="${esc(link(e))}" target="_blank" rel="noopener noreferrer">${esc(e.name)}</a></li>`).join('')}</ul>${p.entries.length > 26 ? `<div class="muted">and ${p.entries.length - 26} more</div>` : ''}</div>` : ''}
    <div class="muted fl-note">${OSM ? '© OpenStreetMap contributors (ODbL), refreshed weekly.' : 'City of Helsinki Service Map (palvelukartta.hel.fi).'} ${p.cat === 'emergency' ? 'In an emergency call 112.' : ''}</div>`;
}

/* picks: pois.js forwards unknown types to onIntelPick */
const waitList = setInterval(() => {
  const ul = $('layers');
  if (!ul.children.length || !window.onIntelPick) return;
  clearInterval(waitList);
  const prevPick = window.onIntelPick;
  window.onIntelPick = (poi) => { if (poi?.type === 'place') { const p = byId.get(poi.id); if (p) showPlace(p); } else prevPick(poi); };
  for (const L of LAYERS) {
    const li = document.createElement('li');
    li.className = 'off';
    li.innerHTML = `<span class="sw" style="background:${L.color}"></span>${esc(L.label)}<span class="n"></span>`;
    li.onclick = () => toggle(L);
    L.li = li;
    ul.appendChild(li);
  }
}, 300);
