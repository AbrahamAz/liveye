// Groups the sensor list and sets which layers start on.
// Every module adds its own <li> (with an onclick that toggles it and the "off" class);
// this module moves each row into its group as it appears, applies the default /
// remembered state by clicking it, and remembers what the viewer turns on or off.
const $ = (id) => document.getElementById(id);

const GROUPS = [
  { key: 'alerts', label: 'Alerts', match: /^(Incidents|Missing departures|Disruptions)/ },
  { key: 'transit', label: 'Transit', match: /^(Metro|Tram|Commuter train|Bus|Ferry|Trains|SBB|Stops|City bikes|Bikes & scooters)/ },
  { key: 'air', label: 'Air & space', match: /^(Aircraft|Satellites)/ },
  { key: 'sea', label: 'Sea', match: /^(Ships)/ },
  { key: 'cams', label: 'Cameras', match: /^(Road cameras|Live video|Street photos)/ },
  { key: 'city', label: 'City', match: /^(Events|Local news|Wildlife|Sights & museums|Food & nightlife|Hotels|Tourist coach stops|City feedback)/ },
  { key: 'health', label: 'Health', match: /^(Hospitals & emergency|Health stations)/ },
  { key: 'weather', label: 'Weather', match: /^(Lightning|Rain radar|Clouds|Rain, snow|Snow cover|Sunlight|Slip warnings)/ },
  { key: 'streets', label: 'Streets & parking', match: /^(Road maintenance|Road works & incidents|Parking occupancy)/ },
  { key: 'flood', label: 'Flood', match: /^(Flood simulator|Flood zones|Flood areas|Surface runoff|Sea level, |Sea level rise |Mälaren, |Cloudburst, |Storm surge|River flood|Näsijärvi emergency|Pyhäjärvi emergency|Sea flood 2100)/ },
  { key: 'context', label: 'Noise, people & flood risk', match: /^(Traffic noise|Population|Sea flood)/ },
  { key: 'airq', label: 'Air quality', match: /^Air quality/ },
  { key: 'works', label: 'Works & underground', match: /^(Construction sites|Street & utility digs|Underground plans|Works & closures)/ },
  { key: 'city3d', label: '3D city', match: /^(Trees|Bridges|Sea surface|Buildings)/ },
  { key: 'heritage', label: 'History & heritage', match: /^(Shipwrecks|Fortifications)/ },
  { key: 'other', label: 'Other', match: /./ },
];
// A calm first view: core movement only. Everything else is one click away
// (trees and the animated sea are heavy and busy, so they start off too).
// Works & underground and air quality start off as well.
const DEFAULT_ON = /^(Incidents|Missing departures|Metro|Tram|Commuter train|Ferry \(HSL\)|Ships|Aircraft|Lightning|Bridges|Clouds|Rain, snow|Sunlight|Live video|Local news|Stops|Slip warnings|Buildings)/;
// Tallinn has ~400 buses in the whole feed (Helsinki ~1,500): light enough to start on there.
const CITY_ON = window.CITY && window.CITY.id !== 'helsinki' ? /^(Bus|Trains$|SBB|Ferry$)/ : null;
// Groups that start unfolded; every other group starts folded (the viewer's own fold/unfold is remembered).
const OPEN_GROUPS = new Set(['alerts', 'transit', 'cams', 'city']);
// phones: the LiDAR forest (thousands of trees per tile) stays off unless turned on
const PHONE_OFF = /^Trees \(forest/;

const STORE = 'layers.v2'; // v2 (2026-12-09): new defaults; earlier per-browser choices are dropped once
const load = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? {}; } catch { return {}; } };
const prefs = load();
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(prefs)); } catch { /* private mode */ } };

const ul = $('layers');
const groups = new Map();
const nameOf = (li) => li.dataset.layer ?? (li.dataset.layer = li.childNodes[1]?.textContent?.trim() ?? li.textContent.trim());
const isOn = (li) => !li.classList.contains('off');

function groupFor(name) {
  const g = GROUPS.find((x) => x.match.test(name));
  if (groups.has(g.key)) return groups.get(g.key);
  const wrap = document.createElement('li');
  wrap.className = 'lg';
  wrap.dataset.group = g.key;
  const collapsed = (prefs[`group:${g.key}`] ?? (OPEN_GROUPS.has(g.key) ? 'open' : 'collapsed')) === 'collapsed';
  wrap.innerHTML = `<div class="lg-head"><button class="lg-fold" aria-expanded="${!collapsed}">${g.label}</button><span class="lg-n"></span><button class="lg-all" title="Turn this group on or off">all</button></div><ul class="lg-items"${collapsed ? ' hidden' : ''}></ul>`;
  const entry = { ...g, wrap, items: wrap.querySelector('.lg-items'), rows: [] };
  wrap.querySelector('.lg-fold').onclick = () => {
    const hide = !entry.items.hidden;
    entry.items.hidden = hide;
    wrap.querySelector('.lg-fold').setAttribute('aria-expanded', String(!hide));
    prefs[`group:${g.key}`] = hide ? 'collapsed' : 'open'; save();
  };
  wrap.querySelector('.lg-all').onclick = () => {
    const turnOn = entry.rows.some((li) => !isOn(li));
    for (const li of entry.rows) if (isOn(li) !== turnOn) li.click();
  };
  groups.set(g.key, entry);
  // keep groups in the declared order
  const order = GROUPS.map((x) => x.key);
  const after = [...ul.children].find((el) => el.classList.contains('lg') && order.indexOf(el.dataset.group) > order.indexOf(g.key));
  ul.insertBefore(wrap, after ?? null);
  return entry;
}
function updateCounts() {
  for (const g of groups.values()) g.wrap.querySelector('.lg-n').textContent = `${g.rows.filter(isOn).length}/${g.rows.length}`;
}

function adopt(li) {
  if (li.classList.contains('lg') || li.dataset.adopted) return;
  li.dataset.adopted = '1';
  const name = nameOf(li);
  const g = groupFor(name);
  g.items.appendChild(li);
  g.rows.push(li);
  // default / remembered state
  const phone = matchMedia('(max-width: 760px)').matches;
  const want = prefs[name] ?? ((DEFAULT_ON.test(name) || CITY_ON?.test(name)) && !(phone && PHONE_OFF.test(name)) ? 'on' : 'off');
  if ((want === 'on') !== isOn(li)) li.click();
  // remember the viewer's own toggles (state is read after the module's handler ran)
  li.addEventListener('click', () => setTimeout(() => { prefs[name] = isOn(li) ? 'on' : 'off'; save(); updateCounts(); }));
  updateCounts();
}

new MutationObserver((muts) => {
  for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1 && n.tagName === 'LI' && n.parentElement === ul) adopt(n);
}).observe(ul, { childList: true });
for (const li of [...ul.children]) adopt(li);
