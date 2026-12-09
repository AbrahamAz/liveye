// Free live radio: official public streams of Helsinki / national stations.
// Only HTTPS streams (plain-HTTP audio is blocked on the HTTPS site).
// Bauer stations (NRJ, Nova, Basso…) are left out: their streams only answer
// recognised third-party players.
const STATIONS = [
  { group: 'Yle', name: 'Yle Radio Suomi Helsinki', url: 'https://icecast.live.yle.fi/radio/YleRS/icecast.audio' },
  { group: 'Yle', name: 'Yle Radio 1', url: 'https://icecast.live.yle.fi/radio/YleRadio1/icecast.audio' },
  { group: 'Yle', name: 'YleX', url: 'https://icecast.live.yle.fi/radio/YleX/icecast.audio' },
  { group: 'Yle', name: 'Yle X3M', url: 'https://icecast.live.yle.fi/radio/YleX3M/icecast.audio' },
  { group: 'Yle', name: 'Yle Vega', url: 'https://icecast.live.yle.fi/radio/YleVega/icecast.audio' },
  { group: 'Yle', name: 'Yle Klassinen', url: 'https://icecast.live.yle.fi/radio/YleKlassinen/icecast.audio' },
  { group: 'Helsinki', name: 'Radio Helsinki', url: 'https://stream.radiohelsinki.fi/stream' },
  { group: 'Helsinki', name: 'Radio City', url: 'https://streaming.radioplay.fi/fi_radiocity_128.mp3' },
  { group: 'Helsinki', name: 'Radio Voima', url: 'https://cast2.radiovoima.fi/voima.mp3' },
  { group: 'Nelonen Media', name: 'Radio SuomiPop', url: 'https://aud-stream-suomipop.nm-elemental.nelonenmedia.fi/playlist-256000.m3u8' },
  { group: 'Nelonen Media', name: 'Radio Rock', url: 'https://aud-stream-radiorock.nm-elemental.nelonenmedia.fi/playlist-256000.m3u8' },
  { group: 'Nelonen Media', name: 'Loop', url: 'https://aud-stream-loop.nm-elemental.nelonenmedia.fi/playlist-256000.m3u8' },
  { group: 'Nelonen Media', name: 'HitMix', url: 'https://aud-stream-hitmix.nm-elemental.nelonenmedia.fi/playlist-256000.m3u8' },
  { group: 'Nelonen Media', name: 'Groove FM', url: 'https://aud-stream-groove.nm-elemental.nelonenmedia.fi/playlist-256000.m3u8' },
];
const HLS_JS = { src: 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js', integrity: 'sha384-9v3HcdYrO3D+OPDTjZ40RXocgE4GtXVCd3/mCS62JsM93JXgI1afJVuwjFvsu6ni' };

const $ = (id) => document.getElementById(id);
// One <audio> per play: tearing down a stream fires a late "error" event on its
// element, which must not stop the next station.
let audio = null, hls = null, playing = false;
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };

const sel = $('radio-station');
let lastGroup = null, og = null;
STATIONS.forEach((s, i) => {
  if (s.group !== lastGroup) { og = document.createElement('optgroup'); og.label = lastGroup = s.group; sel.appendChild(og); }
  const o = document.createElement('option');
  o.value = i; o.textContent = s.name;
  og.appendChild(o);
});
sel.value = store.get('radio.station') ?? '0';
const vol = $('radio-vol');
vol.value = store.get('radio.vol') ?? '0.7';

let hlsLoading = null;
const loadHls = () => hlsLoading ??= new Promise((ok, fail) => {
  const s = document.createElement('script');
  Object.assign(s, { src: HLS_JS.src, integrity: HLS_JS.integrity, crossOrigin: 'anonymous', onload: ok, onerror: () => fail(new Error('hls.js failed to load')) });
  document.head.appendChild(s);
});

const status = (t) => ($('radio-status').textContent = t);
function setBtn() { $('radio-play').textContent = playing ? '■' : '▶'; $('radio-play').setAttribute('aria-label', playing ? 'Stop radio' : 'Play radio'); }

function stop() {
  playing = false;
  hls?.destroy(); hls = null;
  if (audio) { const a = audio; audio = null; a.onerror = a.onwaiting = a.onplaying = null; a.pause(); a.removeAttribute('src'); a.load(); }
  status(''); setBtn();
}
function newAudio(name) {
  const a = new Audio();
  a.volume = +vol.value;
  a.onerror = () => { if (a === audio && !hls) { stop(); status(`${name} is not reachable right now`); } };
  a.onwaiting = () => a === audio && status(`Buffering ${name}…`);
  a.onplaying = () => a === audio && status(`On air: ${name}`);
  return a;
}
async function play() {
  stop();
  const s = STATIONS[+sel.value];
  const a = (audio = newAudio(s.name));
  playing = true; setBtn(); status(`Connecting to ${s.name}…`);
  try {
    if (s.url.endsWith('.m3u8') && !a.canPlayType('application/vnd.apple.mpegurl')) {
      await loadHls();
      if (a !== audio) return; // switched or stopped meanwhile
      const h = (hls = new window.Hls());
      h.on(window.Hls.Events.ERROR, (_e, d) => { if (d.fatal && h === hls) { stop(); status(`${s.name} is not reachable right now`); } });
      h.loadSource(s.url);
      h.attachMedia(a);
    } else a.src = s.url;
    await a.play();
    if (a === audio) status(`On air: ${s.name}`);
  } catch (e) {
    if (a === audio) { stop(); status(`${s.name} could not start (${e.name === 'NotAllowedError' ? 'blocked by the browser, press ▶ again' : 'stream unavailable'})`); }
  }
}
$('radio-play').onclick = () => (playing ? stop() : play());
sel.onchange = () => { store.set('radio.station', sel.value); if (playing) play(); };
vol.oninput = () => { if (audio) audio.volume = +vol.value; store.set('radio.vol', vol.value); };
