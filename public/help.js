// "How to get around": a short card, opened by the ? button (top bar; More sheet on phones).
// Shown once on a browser's first visit, then only on request.
const $ = (id) => document.getElementById(id);
const touch = () => document.body.classList.contains('m') || matchMedia('(pointer: coarse)').matches;

const MOUSE = [
  ['Drag', 'move the map'],
  ['Scroll or right-drag', 'zoom in and out'],
  ['Ctrl + drag (or middle-drag)', 'tilt and turn the view'],
  ['Click a vehicle, pin or building', 'open its details card'],
];
const TOUCH = [
  ['One finger', 'move the map'],
  ['Pinch', 'zoom in and out'],
  ['Two fingers: twist / slide up or down', 'turn / tilt the view'],
  ['Tap a vehicle, pin or building', 'open its details card'],
];

// Data sources tab: [group, [[what, provider, link, how often, caveat?], ...]]
const SOURCES = [
  ['Transit', [
    ['Metro, trams, buses, commuter trains, HSL ferries', 'HSL high-frequency positioning (HFP)', 'https://digitransit.fi/en/developers/apis/5-realtime-api/vehicle-positions/', 'live, ~1 s'],
    ['Stops, timetables, departure boards', 'HSL GTFS timetable + live positions', 'https://www.hsl.fi/en/hsl/open-data', 'daily / live'],
    ['Missing departures, cancellations', 'HSL GTFS-Realtime trip updates and service alerts', 'https://www.hsl.fi/en/hsl/open-data', '1 min', 'a trip with no vehicle 15 min after its start'],
    ['National trains', 'Fintraffic Digitraffic (rail)', 'https://www.digitraffic.fi/en/railway-traffic/', '10 s'],
    ['City bikes', 'HSL city-bike stations', 'https://www.hsl.fi/en/hsl/open-data', 'daily', 'stations only; season April–October'],
  ]],
  ['Air, sea and space', [
    ['Aircraft', 'adsb.fi (adsb.lol as fallback)', 'https://adsb.fi/', '10 s'],
    ['Flights at Helsinki-Vantaa', 'Finavia flight API', 'https://www.finavia.fi/en/', '2 min'],
    ['Military aircraft', 'adsb.fi military list', 'https://adsb.fi/', '2 min'],
    ['Aircraft photos and routes', 'Planespotters.net, adsbdb', 'https://www.planespotters.net/', 'on click'],
    ['Ships (AIS) and port calls', 'Fintraffic Digitraffic (marine), Port of Helsinki', 'https://www.digitraffic.fi/en/marine-traffic/', '15 s'],
    ['Satellites', 'CelesTrak orbital elements', 'https://celestrak.org/', '6 h', 'positions computed in your browser'],
  ]],
  ['Alerts and roads', [
    ['Incidents (slowdowns)', 'Computed here from bus and tram speeds vs the last 14 days', null, '1 min', 'the likely cause is always a guess'],
    ['Traffic notices, roadworks, road weather', 'Fintraffic Digitraffic (road)', 'https://www.digitraffic.fi/en/road-traffic/', '1–10 min'],
    ['Road maintenance (ploughing, gritting)', 'Fintraffic maintenance tracking', 'https://www.digitraffic.fi/en/road-traffic/', '5 min', 'state roads only, not city streets'],
    ['Road cameras', 'Fintraffic weather cameras', 'https://www.digitraffic.fi/en/road-traffic/', 'photo ~10 min', 'still photos, not video'],
    ['Parking occupancy', 'City of Helsinki Parkkiopas', 'https://pubapi.parkkiopas.fi/public/v1/', '15 min', 'paid parking only'],
  ]],
  ['Cameras and city', [
    ['Live video', 'Port of Helsinki and EK YouTube streams', 'https://www.portofhelsinki.fi/', 'live', 'pins are approximate'],
    ['Local news', 'Yle Helsinki / Uusimaa, placed with OpenStreetMap Nominatim', 'https://yle.fi/', '10 min', 'placement is automatic'],
    ['Events', 'City of Helsinki LinkedEvents', 'https://api.hel.fi/linkedevents/v1/', '30 min'],
    ['Sights, food, hotels, hospitals, health stations', 'City of Helsinki Service Map', 'https://palvelukartta.hel.fi/en/', 'daily'],
    ['City feedback', 'City of Helsinki feedback (Open311)', 'https://palautteet.hel.fi/', '10 min', 'published reports only'],
    ['Tourist coach stops', 'City of Helsinki map service', 'https://kartta.hel.fi/', 'daily'],
    ['Wildlife', 'iNaturalist observations', 'https://www.inaturalist.org/', '15 min'],
    ['Street photos', 'Panoramax', 'https://panoramax.fr/', 'on view'],
    ['Radio', 'Station streams listed by Radio Browser', 'https://www.radio-browser.info/', 'live'],
  ]],
  ['Works, underground and environment', [
    ['Construction sites, digs, temporary traffic arrangements', 'City of Helsinki permit register (Allu) via kartta.hel.fi', 'https://kartta.hel.fi/', '3 h'],
    ['Underground plans', 'City of Helsinki detailed plans (underground)', 'https://kartta.hel.fi/', 'daily', 'depths are printed on the plan map; no pipes or cables'],
    ['Air quality model (20 m) and stations', 'FMI ENFUSER model, HSY stations via FMI', 'https://en.ilmatieteenlaitos.fi/open-data', '20–30 min'],
    ['Traffic noise', 'City of Helsinki noise survey 2022', 'https://kartta.hel.fi/', 'fixed', 'daytime average, all traffic'],
    ['Population grid', 'HSY population grid, 250 m', 'https://www.hsy.fi/en/environmental-information/open-data/', 'yearly'],
    ['Sea flood 2100', 'FMI flood levels via City of Helsinki', 'https://kartta.hel.fi/', 'fixed', 'edges approximate'],
    ['Shipwrecks, fortifications', 'Finnish Heritage Agency register', 'https://www.museovirasto.fi/en/', 'daily'],
  ]],
  ['Weather', [
    ['Weather, clouds, rain and snow', 'Open-Meteo', 'https://open-meteo.com/', '10 min'],
    ['Rain radar, lightning', 'Finnish Meteorological Institute (FMI)', 'https://en.ilmatieteenlaitos.fi/open-data', '5 min'],
    ['Snow cover', 'FMI snow-depth stations + Open-Meteo model grid', 'https://en.ilmatieteenlaitos.fi/open-data', '10 min / 30 min', 'model corrected by the stations'],
    ['Pedestrian slip warnings', 'Liukasbotti (city / FMI warnings)', 'https://www.liukasbotti.fi/', '30 min'],
  ]],
  ['Flood', [
    ['Flood simulator', 'LivEye model on City of Helsinki terrain (N2000) and the OpenStreetMap water mask', 'https://openfreemap.org/', 'on demand', 'screening model, not a forecast; ~10 m grid'],
    ['Sea level now', 'FMI mareograph, Kaivopuisto (N2000)', 'https://en.ilmatieteenlaitos.fi/open-data', '10 min'],
    ['Sea level forecast', 'FMI sea level forecast, Kaivopuisto', 'https://en.ilmatieteenlaitos.fi/open-data', 'hourly', 'next two days'],
    ['Official flood maps', 'SYKE flood hazard maps (WMS)', 'https://www.syke.fi/en/open-information-and-data', 'fixed'],
  ]],
  ['Map', [
    ['3D buildings, terrain, bridges, trees', 'City of Helsinki 3D city model', 'https://kartta.hel.fi/3d/', 'fixed'],
    ['Basemap', 'Esri World Dark Gray Canvas', 'https://www.esri.com/', 'fixed'],
    ['History, time machine, Ask Helsinki', 'Recorded here from the feeds above', null, 'continuous', 'only while the server runs'],
  ]],
];
// Other cities: only the feeds that run there (server/cities.js: transit, ais; buildings by city)
function citySources(c) {
  const tln = c.id === 'tallinn';
  const transit = c.id === 'boston'
    ? [['Subway, Green Line, buses, commuter rail, ferries', 'MBTA V3 API, live vehicle positions', 'https://www.mbta.com/developers/v3-api', '10 s', 'GPS; joined to its Transitous trip for stops, delay and route'],
      ['Amtrak, coaches; stops, departures, trips', 'Transitous over MBTA and Amtrak GTFS + realtime', 'https://transitous.org/', '30 s / on click']]
    : c.id === 'tampere'
    ? [['Buses and trams (Nysse)', 'ITS Factory Journeys API, Tampere public transport live GPS', 'https://data.itsfactory.fi/', '5 s', 'GPS; matched to the timetable trip for route and stops'],
      ['Stops, departures, trips', 'Transitous over Digitransit / Waltti GTFS', 'https://transitous.org/', 'on click']]
    : tln
    ? [['Trams and buses', 'Tallinn public transport live positions (TLT, transport.tallinn.ee)', 'https://transport.tallinn.ee/', '3 s', 'GPS positions; not snapped to routes'],
      ['Stops and departures', 'TLT GTFS and live stop departures (transport.tallinn.ee)', 'https://transport.tallinn.ee/', 'daily / on click', 'expected vs scheduled times']]
    : [[`${(c.modes ?? []).join(', ')}`, `Transitous (community MOTIS journey planner) over ${({ oslo: 'Entur (Norway) GTFS + realtime', copenhagen: 'Rejseplanen GTFS + Danish SIRI realtime', stockholm: 'Trafiklab / SL GTFS', newyork: 'MTA, PATH, NJ Transit and NYC Ferry GTFS + realtime' })[c.id] ?? (c.region === 'Switzerland' ? 'opentransportdata.swiss: SBB and every Swiss operator, GTFS + realtime' : 'the national GTFS')}`, 'https://transitous.org/', '30 s',
      c.id === 'stockholm' ? 'positions placed from the timetable (no open SL realtime without a key)' : 'positions placed from live departure/arrival times along each line, not GPS']];
  const ships = { kystverket: ['Ships (AIS)', 'Norwegian Coastal Administration (Kystverket) realtime AIS', 'https://kystdatahuset.no/', '30 s'],
    none: null }[c.ais] ?? ['Ships (AIS)', 'Fintraffic Digitraffic (marine), Baltic receivers', 'https://www.digitraffic.fi/en/marine-traffic/', '15 s', c.id === 'stockholm' ? 'partial coverage in the archipelago' : null];
  return [
    ['Transit', transit],
    ['Air, sea and space', [
      ['Aircraft', 'adsb.fi (adsb.lol as fallback)', 'https://adsb.fi/', '10 s'],
      ['Military aircraft', 'adsb.fi military list', 'https://adsb.fi/', '2 min'],
      ['Aircraft photos and routes', 'Planespotters.net, adsbdb', 'https://www.planespotters.net/', 'on click'],
      ...(ships ? [ships] : []),
      ['Satellites', 'CelesTrak orbital elements', 'https://celestrak.org/', '6 h', 'positions computed in your browser'],
    ]],
    ...(tln ? [['Roads and city', [
      ['Road cameras, road weather', 'Transpordiamet Tark Tee', 'https://tarktee.ee/', '5 min'],
      ['Roadworks, digs and street closures', 'Transpordiamet Tark Tee (incl. Tallinn opinfo)', 'https://tarktee.ee/', '10 min'],
      ['Air quality', 'Keskkonnaagentuur (ohuseire.ee) stations', 'https://www.ohuseire.ee/', '30 min'],
    ]]] : []),
    ['City', [
      ['Wildlife', 'iNaturalist observations', 'https://www.inaturalist.org/', '15 min'],
      ['Sights, food, hotels, hospitals, pharmacies', 'OpenStreetMap (© OpenStreetMap contributors) via Overpass', 'https://www.openstreetmap.org/', 'weekly'],
      ...(c.transit === 'transitous' && c.id !== 'stockholm' ? [['Bikes, e-scooters, car-sharing', c.id === 'copenhagen' ? 'Donkey Republic GBFS' : 'Operators\' GBFS feeds via Transitous', c.id === 'copenhagen' ? 'https://www.donkey.bike/' : 'https://transitous.org/', c.id === 'copenhagen' ? '5 min' : '10 min']] : []),
      ...({ oslo: [['Service disruptions', 'Ruter situations via Entur (SIRI-SX)', 'https://developer.entur.org/', '5 min']], stockholm: [['Service disruptions', 'SL deviations API', 'https://www.trafiklab.se/', '5 min', 'in Swedish']] }[c.id] ?? []),
    ]],
    ['Weather', [
      ['Weather', 'Open-Meteo', 'https://open-meteo.com/', '10 min'],
      tln ? ['Rain radar, lightning', 'Finnish Meteorological Institute (FMI)', 'https://en.ilmatieteenlaitos.fi/open-data', '5 min', 'Finland and Baltic coverage']
        : ['Rain radar', 'RainViewer composite', 'https://www.rainviewer.com/', '10 min', 'coarse (zoom 7)'],
      ...(window.CITY?.country === 'Finland' && window.CITY?.id !== 'helsinki' ? [['Road cameras', 'Fintraffic road weather cameras (Digitraffic)', 'https://www.digitraffic.fi/en/road-traffic/', '10 min', 'still photos per direction'],
        ['Road works & incidents', 'Fintraffic traffic messages (Digitraffic)', 'https://www.digitraffic.fi/en/road-traffic/', '5 min', 'in Finnish']] : []),
      ...(window.CITY?.country === 'Sweden' ? [['Road cameras', 'Trafikverket', 'https://data.trafikverket.se/', '10 min', 'latest still per camera'],
        ['Road works & incidents', 'Trafikverket', 'https://data.trafikverket.se/', '5 min']] : []),
      ((st) => ['Snow cover', st ? `${st[0]} snow-depth stations + Open-Meteo model grid` : c.country === 'United States' ? 'NOAA NOHRSC snow analysis + Open-Meteo' : 'Open-Meteo model grid', st ? st[1] : c.country === 'United States' ? 'https://www.nohrsc.noaa.gov/nsa/' : 'https://open-meteo.com/', st ? st[2] : '30 min', st ? 'model corrected by the stations' : 'model only'])(
        { Finland: ['FMI', 'https://en.ilmatieteenlaitos.fi/open-data', '10 min'], Sweden: ['SMHI', 'https://www.smhi.se/data', 'daily'], Denmark: ['DMI', 'https://opendatadocs.dmi.govcloud.dk/', 'daily'], Switzerland: ['MeteoSwiss', 'https://www.meteoswiss.admin.ch/', 'daily'] }[c.country]),
      ...(tln ? [] : [['Air quality (modelled)', 'Open-Meteo air quality (CAMS Europe)', 'https://open-meteo.com/en/docs/air-quality-api', 'hourly', 'model, ~10 km grid']]),
    ]],
    ['Flood', [
      ['Flood simulator', 'LivEye model: water mask from OpenStreetMap (OpenFreeMap), heights from ' + (c.region === 'Switzerland' ? 'swisstopo swissALTI3D' : c.country === 'United States' ? 'AWS Terrain Tiles (USGS 3DEP)' : 'AWS Terrain Tiles (global mosaic)'), 'https://openfreemap.org/', 'on demand', 'screening model, not a forecast; ~10 m grid around the centre'],
      ...(({ tampere: [['Lake levels now', 'SYKE hydrology, Näsijärvi and Pyhäjärvi (N2000)', 'https://www.syke.fi/en/open-information-and-data', 'daily']],
        tallinn: [['Sea level now', 'Estonian Environment Agency, Pirita (EH2000)', 'https://www.ilmateenistus.ee/', '10 min']],
        stockholm: [['Sea level now', 'SMHI ocean observations, Stockholm', 'https://www.smhi.se/data', '10 min']],
        copenhagen: [['Sea level now', 'DMI ocean observations, København', 'https://opendatadocs.dmi.govcloud.dk/', '10 min'],
          ['Sea level forecast', 'DMI storm surge model (DKSS)', 'https://opendatadocs.dmi.govcloud.dk/', 'hourly']],
        oslo: [['Sea level now', 'Kartverket water level, Oslo (NN2000)', 'https://kartverket.no/til-sjos/se-havniva', '10 min'],
          ['Sea level forecast', 'Kartverket (tide and weather)', 'https://kartverket.no/til-sjos/se-havniva', 'hourly']],
        boston: [['Sea level now and records', 'NOAA Tides & Currents, Boston (NAVD88)', 'https://tidesandcurrents.noaa.gov/', '10 min'],
          ['Tide forecast', 'NOAA tide predictions', 'https://tidesandcurrents.noaa.gov/', 'hourly', 'astronomical tide only, no storm surge']],
        newyork: [['Sea level now and records', 'NOAA Tides & Currents, the Battery (NAVD88)', 'https://tidesandcurrents.noaa.gov/', '10 min'],
          ['Tide forecast', 'NOAA tide predictions', 'https://tidesandcurrents.noaa.gov/', 'hourly', 'astronomical tide only, no storm surge']] }[c.id])
        ?? (c.region === 'Switzerland' ? [['Lake or river level now', 'FOEN hydrology via api.existenz.ch', 'https://api.existenz.ch/', '10 min']] : [])),
      ...({ Finland: [['Official flood maps', 'SYKE flood hazard maps (WMS)', 'https://www.syke.fi/en/open-information-and-data', 'fixed']],
        Switzerland: [['Official flood maps', 'BAFU Aquaprotect and surface runoff via geo.admin.ch', 'https://www.geo.admin.ch/', 'fixed']],
        Sweden: [['Official flood maps', 'MCF flood maps (Swedish Civil Contingencies Agency)', 'https://www.mcf.se/', 'fixed']],
        Norway: [['Official flood maps', 'Kartverket storm surge, NVE flood zones', 'https://www.geonorge.no/', 'fixed']],
        'United States': [['Official flood maps', 'NOAA sea level rise viewer (1, 3 and 6 ft)', 'https://coast.noaa.gov/slr/', 'fixed']] }[c.country] ?? []),
    ]],
    ['Map', [
      ...(c.region === 'Switzerland' ? [['Terrain', 'swisstopo swissALTI3D (quantized mesh)', 'https://www.swisstopo.admin.ch/', 'fixed']] : []),
      c.region === 'Switzerland' ? ['3D buildings', 'swisstopo swissBUILDINGS3D (3D Tiles)', 'https://www.swisstopo.admin.ch/', 'fixed', 'real roof shapes']
      : tln ? ['3D buildings', 'Estonian topographic database ETAK, Maa- ja Ruumiamet', 'https://geoportaal.maaruum.ee/', 'weekly', 'footprints extruded to measured height, flat roofs, flat ground']
        : ['3D buildings', 'OpenStreetMap (© OpenStreetMap contributors) via OpenFreeMap', 'https://openfreemap.org/', 'weekly', 'OSM height or floors, else a default; flat roofs, flat ground'],
      ['Aerial photos (Real mode)', c.region === 'Switzerland' ? 'swisstopo SWISSIMAGE (Esri outside Switzerland)' : 'Esri World Imagery', c.region === 'Switzerland' ? 'https://www.swisstopo.admin.ch/' : 'https://www.esri.com/', 'fixed'],
      ['Basemap', 'Esri World Dark Gray Canvas', 'https://www.esri.com/', 'fixed'],
    ]],
    ['Recorded', [[`History, time machine, Ask ${c.name}`, 'Recorded here from the feeds above', null, 'continuous', 'only while the server runs']]],
  ];
}
const HEL = !window.CITY || window.CITY.id === 'helsinki';
const escH = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function sourcesHtml() {
  return `<p class="help-lead">Everything on the map is open data, fetched live or on a schedule. Most sources are free to reuse with attribution (CC BY 4.0 or similar).</p>
    ${(HEL ? SOURCES : citySources(window.CITY)).map(([g, rows]) => `<h3>${escH(g)}</h3><ul class="src">${rows.map(([what, who, url, every, note]) => `<li>
      <b>${escH(what)}</b> <span class="src-every">${escH(every)}</span><br>
      ${url ? `<a href="${escH(url)}" target="_blank" rel="noopener noreferrer">${escH(who)}</a>` : escH(who)}${note ? ` <span class="src-note">· ${escH(note)}</span>` : ''}
    </li>`).join('')}</ul>`).join('')}`;
}
let tab = 'nav';

const el = document.createElement('div');
el.id = 'help';
el.hidden = true;
el.setAttribute('role', 'dialog');
el.setAttribute('aria-modal', 'true');
el.setAttribute('aria-labelledby', 'help-title');
document.body.appendChild(el);

function render() {
  const t = touch();
  const rows = (t ? TOUCH : MOUSE).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  const nav = `<dl>${rows}</dl>
    <ul>
      <li><b>Overview</b> flies back to the starting view${t ? ' (in More)' : ''}.</li>
      <li>${t ? '<b>Layers</b>' : 'The <b>Sensors</b> list on the left'} turns layers on and off: ${HEL ? 'buses, roadworks, air quality…' : 'trams, buses, ships, aircraft…'}</li>
      <li>${HEL ? '<b>Real</b> / ' : ''}<b>Day</b> / NVG / FLIR / CRT change the look${t ? ' (in More)' : ' (top right)'}.</li>
      ${HEL ? '<li><b>Time machine</b> replays any recorded moment; <b>Ask Helsinki</b> answers questions from the data.</li>' : ''}
    </ul>`;
  el.innerHTML = `<div class="help-card${tab === 'src' ? ' wide' : ''}">
    <h2 id="help-title">${tab === 'nav' ? 'Getting around' : 'Data sources'}</h2>
    <div class="help-tabs" role="tablist">
      <button role="tab" data-tab="nav" aria-selected="${tab === 'nav'}">Getting around</button>
      <button role="tab" data-tab="src" aria-selected="${tab === 'src'}">Data sources</button>
    </div>
    <div class="help-body">${tab === 'nav' ? nav : sourcesHtml()}</div>
    <button class="btn" id="help-close">Got it</button>
  </div>`;
  $('help-close').onclick = close;
  for (const b of el.querySelectorAll('[data-tab]')) b.onclick = () => { tab = b.dataset.tab; render(); };
}
function open(which) { tab = which === 'src' ? 'src' : 'nav'; render(); el.hidden = false; $('help-close').focus(); }
function close() {
  el.hidden = true;
  try { localStorage.setItem('help.seen', '1'); } catch { /* private mode */ }
}
el.addEventListener('click', (e) => { if (e.target === el) close(); }); // click outside the card
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });
window.showHelp = open;

// ? button next to Overview
const btn = document.createElement('button');
btn.id = 'hud-help';
btn.className = 'btn icon';
btn.title = 'Help and data sources';
btn.setAttribute('aria-label', 'Help: getting around and data sources');
btn.textContent = '?';
btn.onclick = () => open();
$('hud-home')?.after(btn);
$('sources-more')?.addEventListener('click', (e) => { e.preventDefault(); open('src'); });

let seen = false;
try { seen = localStorage.getItem('help.seen') === '1'; } catch { /* private mode */ }
if (!seen) setTimeout(() => open(), 1500); // after the map has started drawing
