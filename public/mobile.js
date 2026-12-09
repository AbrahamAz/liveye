// Phone layout: full-screen map, a bottom tab bar, and one bottom sheet at a time.
// Desktop is untouched: everything here switches on only below 760 px (body.m).
const $ = (id) => document.getElementById(id);
const mq = matchMedia('(max-width: 760px)');

// panels that become bottom sheets on phones (#mmore is created here)
const SHEETS = ['panel', 'info', 'ask', 'an-panel', 'cam', 'mmore'];
const icon = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICONS = {
  map: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z M9 4v14 M15 6v14',
  layers: 'M12 3l9 5-9 5-9-5z M3 13l9 5 9-5',
  alerts: 'M12 3l10 18H2z M12 10v5 M12 18h.01',
  ask: 'M4 5h16v11H9l-5 4z M8 10h8 M8 13h5',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
};

/* ---------- build the bar and the "more" sheet ---------- */
// Outside Helsinki there is no alerts list or radio yet
const HEL = !window.CITY || window.CITY.id === 'helsinki';
const nav = document.createElement('nav');
nav.id = 'mnav';
nav.setAttribute('aria-label', 'Sections');
nav.innerHTML = [['map', 'Map'], ['layers', 'Layers'], ...(HEL ? [['alerts', 'Alerts']] : []), ['ask', 'Ask'], ['more', 'More']]
  .map(([k, label]) => `<button data-tab="${k}">${icon(ICONS[k])}<span>${label}</span>${k === 'alerts' ? '<i id="mnav-badge" hidden></i>' : ''}</button>`).join('');
document.body.appendChild(nav);

const more = document.createElement('aside');
more.id = 'mmore';
more.innerHTML = `<div class="mm-grid">
    <button data-act="tm"><b>Time machine</b><span>Replay any recorded moment</span></button>
    ${/^\/[a-z]+\/$/.test(location.pathname) ? '<button data-act="cities"><b>All cities</b><span>Back to the LivEye globe</span></button>' : ''}
    <button data-act="home"><b>Overview</b><span>Back to the view over ${window.CITY?.name ?? 'Helsinki'}</span></button>
    <button data-act="history"><b>History explorer</b><span>Patterns by area and hour</span></button>
    ${HEL ? '<button data-act="radio"><b>Radio</b><span>Live Finnish stations</span></button>' : ''}
    <button data-act="help"><b>How to move around</b><span>Gestures and the main controls</span></button>
  </div>
  <div class="mm-label">Vision</div>
  <div class="mm-modes">${['real:Real', 'std:Day', 'nvg:NVG', 'flir:FLIR', 'crt:CRT'].map((x) => { const [m, l] = x.split(':'); return `<button data-mode="${m}">${l}</button>`; }).join('')}</div>`;
document.body.appendChild(more);

// a drag handle on top of every sheet
for (const id of SHEETS) {
  const el = $(id);
  if (!el || el.querySelector(':scope > .m-handle')) continue;
  const h = document.createElement('div');
  h.className = 'm-handle';
  h.setAttribute('role', 'button');
  h.setAttribute('aria-label', 'Resize or close this panel');
  el.prepend(h);
}

/* ---------- which sheet is in front ---------- */
let active = null;
function show(id) {
  active = id;
  document.body.dataset.sheet = id ?? '';
  for (const s of SHEETS) $(s)?.classList.remove('tall');
  for (const b of nav.querySelectorAll('button')) b.classList.toggle('on', tabFor(id) === b.dataset.tab);
}
const tabFor = (id) => (id == null ? 'map' : id === 'info' ? ($('info').dataset.list ? 'alerts' : null) : { panel: 'layers', ask: 'ask', mmore: 'more' }[id] ?? null);
function closeActive() {
  if (active === 'info') $('info').hidden = true;
  else if (active === 'cam') $('cam-close')?.click();
  else if (active === 'ask') $('ask-close')?.click();
  show(null);
}

// a panel opened by the app (tap a bus, an alert, a camera…) comes to the front;
// when it closes, the map is shown again
const watched = ['info', 'ask', 'an-panel', 'cam'];
new MutationObserver((muts) => {
  if (!document.body.classList.contains('m')) return;
  for (const m of muts) {
    const id = m.target.id;
    if (!watched.includes(id)) continue;
    if (!m.target.hidden) show(id);
    else if (active === id) show(null);
  }
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
for (const id of watched) if ($(id) && !$(id).hidden && document.body.classList.contains('m')) show(id);

// A tap on the map that changes the details card (vehicle, building, stop, event, camera…)
// brings it to the front even if it was already open behind another sheet.
let before = null;
$('map').addEventListener('pointerdown', () => { before = $('info-main').innerHTML; }, true);
$('map').addEventListener('pointerup', () => {
  if (!document.body.classList.contains('m')) return;
  setTimeout(() => {
    if (!$('info').hidden && $('info-main').innerHTML !== before) { delete $('info').dataset.list; show('info'); }
    else if ($('info').hidden && active === 'info') show(null);
  }, 120);
}, true);

/* ---------- tabs ---------- */
nav.addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (!tab) return;
  if (tab === 'map') return closeActive();
  if (tab === 'layers') return show(active === 'panel' ? null : 'panel');
  if (tab === 'more') return show(active === 'mmore' ? null : 'mmore');
  if (tab === 'ask') {
    if ($('ask').hidden) $('hud-ask').click(); else show(active === 'ask' ? null : 'ask');
    return;
  }
  if (tab === 'alerts') {
    if (active === 'info' && $('info').dataset.list) return closeActive();
    $('hud-alerts-btn').click();
    $('info').dataset.list = '1';
    show('info');
  }
});
// a card that isn't the alerts list clears the flag (so the Alerts tab isn't highlighted)
new MutationObserver(() => { if (!/^Alerts/i.test($('info-main')?.textContent ?? '')) delete $('info').dataset.list; })
  .observe($('info-main'), { childList: true });

more.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.mode) { document.querySelector(`#hud-modes button[data-mode="${b.dataset.mode}"]`)?.click(); syncModes(); return; }
  const act = b.dataset.act;
  show(null);
  if (act === 'cities') { location.href = '/'; return; }
  if (act === 'tm') $('hud-tm').click();
  else if (act === 'home') $('hud-home').click();
  else if (act === 'history') { $('an-toggle').click(); }
  else if (act === 'help') window.showHelp?.();
  else if (act === 'radio') { show('panel'); $('radio')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
});
function syncModes() {
  const mode = document.body.dataset.vision ?? 'std';
  for (const b of more.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
}

// alert count on the tab
if (HEL) new MutationObserver(() => {
  const t = $('hud-alerts')?.textContent ?? '';
  const n = parseInt(t, 10);
  const badge = $('mnav-badge');
  badge.hidden = !(n > 0);
  badge.textContent = n > 0 ? String(n) : '';
}).observe($('hud-alerts'), { childList: true, characterData: true, subtree: true });

/* ---------- drag the handle: up = taller, down = smaller / close; tap = toggle ---------- */
let drag = null;
document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('.m-handle');
  if (!h) return;
  drag = { y: e.clientY, sheet: h.parentElement, moved: false };
  h.setPointerCapture(e.pointerId);
});
document.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dy = e.clientY - drag.y;
  if (Math.abs(dy) > 6) drag.moved = true;
  drag.sheet.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
});
document.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const { sheet, y, moved } = drag;
  drag = null;
  sheet.style.transform = '';
  const dy = e.clientY - y;
  if (!moved) sheet.classList.toggle('tall');
  else if (dy < -40) sheet.classList.add('tall');
  else if (dy > 80) { if (sheet.classList.contains('tall')) sheet.classList.remove('tall'); else closeActive(); }
});

/* ---------- switch layouts with the screen ---------- */
function apply() {
  document.body.classList.toggle('m', mq.matches);
  if (!mq.matches) show(null);
  syncModes();
}
mq.addEventListener('change', apply);
apply();
