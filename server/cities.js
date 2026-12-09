// One codebase; each city runs as its own server process (CITY=helsinki | tallinn), and the LivEye gateway
// (server/gateway.js) puts them under one site at /<city>/ behind a globe landing page.
// Everything city-specific that the shared modules need lives here; the browser gets the public part
// as window.CITY (injected into index.html by server/index.js, and listed for the landing by the gateway).
// Swiss city defaults: boxes around the centre, swisstopo 3D, Transitous transit, no AIS
function swiss(c) {
  const { lat, lon } = c.center;
  return {
    tz: 'Europe/Zurich', country: 'Switzerland', region: 'Switzerland', transit: 'transitous', ais: 'none',
    bbox: { minLat: lat - 0.25, maxLat: lat + 0.25, minLon: lon - 0.35, maxLon: lon + 0.35 },
    transitBox: { minLat: lat - 0.06, maxLat: lat + 0.06, minLon: lon - 0.09, maxLon: lon + 0.09 },
    terrain: 'https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1/',
    tileset: 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json',
    aerial: { url: 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg', maximumLevel: 20,
      rect: [5.9, 45.8, 10.5, 47.85], credit: 'SWISSIMAGE © swisstopo' },
    trainsLabel: 'SBB & trains',
    footer: 'Transitous (opentransportdata.swiss: SBB and Swiss operators, GTFS + realtime), swisstopo (swissBUILDINGS3D, terrain, SWISSIMAGE), adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, Open-Meteo, iNaturalist',
    ...c,
  };
}

export const CITIES = {
  helsinki: {
    id: 'helsinki', name: 'Helsinki', code: 'HEL', tz: 'Europe/Helsinki',
    center: { lat: 60.1699, lon: 24.9384 },
    bbox: { minLat: 59.95, maxLat: 60.45, minLon: 24.4, maxLon: 25.5 },
    airport: { lat: 60.317, lon: 24.963, name: 'Helsinki-Vantaa' }, // EFHK
    // opening view: low over the South Harbour, looking north-northwest across the peninsula
    home: { lon: 24.958, lat: 60.128, alt: 1700, heading: -12, pitch: -22 },
    homePhone: { lon: 24.950, lat: 60.135, alt: 2300, heading: -8, pitch: -38 }, // portrait: further back so the peninsula fits
    country: 'Finland',
    blurb: 'Every HSL metro, tram, bus, train and ferry, ships and aircraft, live over the city\'s 3D model, with incidents, works, air quality, places and recorded history.',
  },
  tallinn: {
    id: 'tallinn', name: 'Tallinn', code: 'TLL', tz: 'Europe/Tallinn',
    center: { lat: 59.437, lon: 24.7536 },
    bbox: { minLat: 59.33, maxLat: 59.6, minLon: 24.4, maxLon: 25.15 },
    airport: { lat: 59.4133, lon: 24.8328, name: 'Tallinn Airport' }, // EETN
    // opening view: over the harbour, looking south-west at the Old Town and Toompea
    home: { lon: 24.785, lat: 59.452, alt: 1500, heading: -140, pitch: -24 },
    homePhone: { lon: 24.79, lat: 59.458, alt: 2400, heading: -140, pitch: -36 },
    country: 'Estonia',
    blurb: 'Trams and buses, ships in Tallinn Bay and aircraft, live over 83,000 buildings from the national topographic database, with road cameras, works, air quality and recorded history.',
    modes: ['bus', 'tram'],
    footer: 'TLT / transport.tallinn.ee, Maa- ja Ruumiamet (ETAK), Transpordiamet (Tark Tee), Keskkonnaagentuur (ohuseire.ee), Fintraffic Digitraffic, adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, FMI, Open-Meteo, iNaturalist',
  },
  // Tampere: timetable, stops and trips from Transitous (Digitransit Waltti GTFS), every bus and tram's real
  // GPS from ITS Factory's open Journeys API (server/transitous.js), Finnish trains from Digitraffic, FMI weather.
  tampere: {
    id: 'tampere', name: 'Tampere', code: 'TRE', tz: 'Europe/Helsinki',
    center: { lat: 61.4978, lon: 23.761 },
    bbox: { minLat: 61.35, maxLat: 61.65, minLon: 23.4, maxLon: 24.1 },
    transitBox: { minLat: 61.42, maxLat: 61.57, minLon: 23.55, maxLon: 24.0 },
    buildingBox: { minLat: 61.47, maxLat: 61.53, minLon: 23.68, maxLon: 23.86 },
    airport: { lat: 61.4141, lon: 23.6044, name: 'Tampere-Pirkkala' }, // EFTP
    // opening view: over Pyhäjärvi south-west of the centre, looking north-east across the rapids and the centre
    home: { lon: 23.735, lat: 61.483, alt: 1400, heading: 35, pitch: -24 },
    homePhone: { lon: 23.728, lat: 61.478, alt: 2300, heading: 35, pitch: -36 },
    country: 'Finland', transit: 'transitous', gps: 'itsfactory',
    modes: ['bus', 'tram', 'train'],
    blurb: 'Every Nysse bus and tram from live GPS, VR trains, and aircraft over Pirkkala, between the two lakes, over the city\'s OpenStreetMap buildings.',
    footer: 'ITS Factory (Nysse live GPS), Transitous (Digitransit / Waltti GTFS), Fintraffic Digitraffic (trains, road cameras, traffic messages), OpenStreetMap via OpenFreeMap, adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, FMI, Open-Meteo, iNaturalist',
  },
  // Transitous cities: transit from https://transitous.org (server/transitous.js), OSM buildings (server/osm.js)
  boston: {
    id: 'boston', name: 'Boston', code: 'BOS', tz: 'America/New_York',
    center: { lat: 42.3601, lon: -71.0589 },
    bbox: { minLat: 42.20, maxLat: 42.50, minLon: -71.30, maxLon: -70.85 },
    transitBox: { minLat: 42.30, maxLat: 42.41, minLon: -71.16, maxLon: -70.99 },
    buildingBox: { minLat: 42.33, maxLat: 42.38, minLon: -71.12, maxLon: -71.02 },
    airport: { lat: 42.3656, lon: -71.0096, name: 'Boston Logan' }, // KBOS
    // opening view: over the harbour east of the Financial District, looking west across downtown to the Back Bay
    home: { lon: -71.032, lat: 42.353, alt: 1500, heading: -75, pitch: -22 },
    homePhone: { lon: -71.026, lat: 42.351, alt: 2400, heading: -75, pitch: -34 },
    country: 'United States', transit: 'transitous', gps: 'mbta', ais: 'none',
    modes: ['metro', 'tram', 'bus', 'train', 'ferry'],
    blurb: 'Every MBTA subway train, Green Line streetcar, bus, commuter train and ferry from live GPS, and aircraft over Logan, over the city\'s OpenStreetMap buildings.',
    footer: 'MBTA V3 API (live GPS), Transitous (MBTA, Amtrak GTFS + realtime), NOAA Tides & Currents, OpenStreetMap via OpenFreeMap, adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, Open-Meteo, iNaturalist',
  },
  newyork: {
    id: 'newyork', name: 'New York', code: 'NYC', tz: 'America/New_York',
    center: { lat: 40.7128, lon: -74.0060 },
    bbox: { minLat: 40.55, maxLat: 40.92, minLon: -74.25, maxLon: -73.70 },
    transitBox: { minLat: 40.68, maxLat: 40.80, minLon: -74.03, maxLon: -73.93 },
    buildingBox: { minLat: 40.69, maxLat: 40.77, minLon: -74.025, maxLon: -73.96 },
    airport: { lat: 40.7769, lon: -73.874, name: 'LaGuardia' }, // KLGA
    // opening view: over the Upper Bay off the Battery, looking north up Manhattan
    home: { lon: -74.028, lat: 40.684, alt: 1300, heading: 25, pitch: -18 },
    homePhone: { lon: -74.032, lat: 40.678, alt: 2200, heading: 25, pitch: -30 },
    country: 'United States', transit: 'transitous', ais: 'none',
    modes: ['metro', 'bus', 'train', 'ferry'],
    blurb: 'Subway trains, buses, PATH, commuter rail and ferries placed from live MTA times, and aircraft over LaGuardia, over Manhattan\'s OpenStreetMap buildings.',
    footer: 'Transitous (MTA, PATH, NJ Transit, NYC Ferry GTFS + realtime), NOAA Tides & Currents, OpenStreetMap via OpenFreeMap, adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, Open-Meteo, iNaturalist',
  },
  copenhagen: {
    id: 'copenhagen', name: 'Copenhagen', code: 'CPH', tz: 'Europe/Copenhagen',
    center: { lat: 55.6761, lon: 12.5683 },
    bbox: { minLat: 55.55, maxLat: 55.80, minLon: 12.35, maxLon: 12.75 },
    transitBox: { minLat: 55.61, maxLat: 55.73, minLon: 12.45, maxLon: 12.66 },
    buildingBox: { minLat: 55.62, maxLat: 55.73, minLon: 12.46, maxLon: 12.66 },
    airport: { lat: 55.618, lon: 12.656, name: 'Copenhagen Airport' }, // EKCH
    // opening view: over the harbour by Holmen, looking west-northwest across the old town
    home: { lon: 12.615, lat: 55.662, alt: 1500, heading: -51, pitch: -24 },
    homePhone: { lon: 12.622, lat: 55.657, alt: 2400, heading: -51, pitch: -36 },
    country: 'Denmark', transit: 'transitous', ais: 'none',
    modes: ['bus', 'metro', 'train', 'ferry'],
    blurb: 'Metro, S-tog, buses and harbour buses placed from live Rejseplanen times, and aircraft over Kastrup, over the city\'s OpenStreetMap buildings.',
    footer: 'Transitous (Rejseplanen GTFS + realtime), OpenStreetMap via OpenFreeMap, adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, Open-Meteo, iNaturalist',
  },
  stockholm: {
    id: 'stockholm', name: 'Stockholm', code: 'STO', tz: 'Europe/Stockholm',
    center: { lat: 59.3293, lon: 18.0686 },
    bbox: { minLat: 59.20, maxLat: 59.45, minLon: 17.80, maxLon: 18.35 },
    transitBox: { minLat: 59.27, maxLat: 59.38, minLon: 17.93, maxLon: 18.16 },
    buildingBox: { minLat: 59.29, maxLat: 59.37, minLon: 17.97, maxLon: 18.15 },
    airport: { lat: 59.6519, lon: 17.9186, name: 'Stockholm Arlanda' }, // ESSA
    // opening view: over Saltsjön, looking west-northwest at Gamla stan and the city
    home: { lon: 18.115, lat: 59.318, alt: 1500, heading: -69, pitch: -24 },
    homePhone: { lon: 18.125, lat: 59.315, alt: 2400, heading: -69, pitch: -36 },
    country: 'Sweden', transit: 'transitous',
    modes: ['bus', 'tram', 'metro', 'train', 'ferry'],
    blurb: 'Tunnelbana, trams, pendeltåg, buses and ferries placed from the SL timetable, ships and aircraft, over the city\'s OpenStreetMap buildings.',
    footer: 'Transitous (SL / Trafiklab GTFS), OpenStreetMap via OpenFreeMap, Fintraffic Digitraffic (AIS), adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, FMI, Open-Meteo, iNaturalist',
  },
  oslo: {
    id: 'oslo', name: 'Oslo', code: 'OSL', tz: 'Europe/Oslo',
    center: { lat: 59.9139, lon: 10.7522 },
    bbox: { minLat: 59.80, maxLat: 60.05, minLon: 10.55, maxLon: 10.95 },
    transitBox: { minLat: 59.86, maxLat: 59.97, minLon: 10.62, maxLon: 10.88 },
    buildingBox: { minLat: 59.88, maxLat: 59.96, minLon: 10.65, maxLon: 10.85 },
    airport: { lat: 60.1976, lon: 11.1004, name: 'Oslo Gardermoen' }, // ENGM
    // opening view: over the inner Oslofjord, looking north at Bjørvika, the Opera and the centre
    home: { lon: 10.735, lat: 59.885, alt: 1400, heading: 16, pitch: -24 },
    homePhone: { lon: 10.732, lat: 59.876, alt: 2300, heading: 16, pitch: -36 },
    country: 'Norway', transit: 'transitous', ais: 'kystverket',
    modes: ['bus', 'tram', 'metro', 'train', 'ferry'],
    blurb: 'T-bane, trams, buses, trains and fjord ferries placed from live Entur times, ships and aircraft, over the city\'s OpenStreetMap buildings.',
    footer: 'Transitous (Entur GTFS + realtime), OpenStreetMap via OpenFreeMap, Kystverket (AIS), adsb.fi, adsb.lol, adsbdb, Planespotters.net, CelesTrak, Open-Meteo, iNaturalist',
  },

  // Switzerland: transit via Transitous over opentransportdata.swiss (SBB and every Swiss operator, ~95 %
  // realtime), swisstopo 3D: quantized-mesh terrain, swissBUILDINGS3D tiles, SWISSIMAGE aerial photos (all keyless).
  // Ground heights are absolute (the cities sit 250–900 m up); `ground` bounds the terrain lookups, `water` is
  // the lake / river level boats are drawn at.
  zurich: swiss({
    id: 'zurich', name: 'Zurich', code: 'ZRH',
    center: { lat: 47.3769, lon: 8.5417 },
    airport: { lat: 47.4582, lon: 8.5555, name: 'Zurich Airport' }, // LSZH
    // opening view: over the lower lake, looking north-northwest at the old town and the Limmat
    home: { lon: 8.553, lat: 47.352, alt: 1700, heading: -19, pitch: -24 },
    homePhone: { lon: 8.556, lat: 47.343, alt: 2500, heading: -19, pitch: -36 },
    ground: { min: 380, max: 900, fallback: 410, water: 406 },
    modes: ['bus', 'tram', 'train', 'ferry'],
    blurb: 'Every SBB train and S-Bahn, VBZ trams and buses and the lake boats, from live Swiss open data, over swisstopo\'s 3D buildings and terrain, with aircraft over Kloten.',
  }),
  geneva: swiss({
    id: 'geneva', name: 'Geneva', code: 'GVA',
    center: { lat: 46.2044, lon: 6.1432 },
    airport: { lat: 46.2381, lon: 6.109, name: 'Geneva Airport' }, // LSGG
    // opening view: over the lake north-east of the Jet d'Eau, looking south-west at the old town
    home: { lon: 6.175, lat: 46.222, alt: 1670, heading: -138, pitch: -24 },
    homePhone: { lon: 6.183, lat: 46.229, alt: 2500, heading: -138, pitch: -36 },
    ground: { min: 360, max: 600, fallback: 380, water: 372 },
    modes: ['bus', 'tram', 'train', 'ferry'],
    blurb: 'SBB and Léman Express trains, TPG trams and buses and the Mouettes on the lake, live from Swiss open data, over swisstopo\'s 3D city, with aircraft at Cointrin.',
  }),
  basel: swiss({
    id: 'basel', name: 'Basel', code: 'BSL',
    center: { lat: 47.5596, lon: 7.5886 },
    airport: { lat: 47.59, lon: 7.5291, name: 'EuroAirport Basel-Mulhouse' }, // LFSB
    // opening view: east of the old town over the Rhine bend, looking west-northwest at the Münster
    home: { lon: 7.615, lat: 47.548, alt: 1450, heading: -62, pitch: -24 },
    homePhone: { lon: 7.623, lat: 47.544, alt: 2300, heading: -62, pitch: -36 },
    ground: { min: 240, max: 520, fallback: 260, water: 245 },
    modes: ['bus', 'tram', 'train', 'ferry'],
    blurb: 'SBB, DB and SNCF trains meeting at the border, BVB and BLT trams and buses, live from Swiss open data, over swisstopo\'s 3D city on the Rhine.',
  }),
  bern: swiss({
    id: 'bern', name: 'Bern', code: 'BRN',
    center: { lat: 46.948, lon: 7.4474 },
    airport: { lat: 46.9141, lon: 7.4971, name: 'Bern Airport' }, // LSZB
    // opening view: south-east of the old town over the Aare, looking north-west along the peninsula
    home: { lon: 7.468, lat: 46.935, alt: 1650, heading: -44, pitch: -24 },
    homePhone: { lon: 7.476, lat: 46.929, alt: 2400, heading: -44, pitch: -36 },
    ground: { min: 480, max: 900, fallback: 540, water: 500 },
    modes: ['bus', 'tram', 'train'],
    blurb: 'SBB trains and the S-Bahn through Switzerland\'s busiest junction, Bernmobil trams and buses, live from Swiss open data, over the old town in swisstopo 3D.',
  }),
  lausanne: swiss({
    id: 'lausanne', name: 'Lausanne', code: 'LSN',
    center: { lat: 46.5197, lon: 6.6323 },
    airport: { lat: 46.2381, lon: 6.109, name: 'Geneva Airport' }, // nearest large airport (LSGG)
    // opening view: over Lake Geneva off Ouchy, looking north up the hillside city
    home: { lon: 6.625, lat: 46.495, alt: 1770, heading: 12, pitch: -24 },
    homePhone: { lon: 6.623, lat: 46.486, alt: 2600, heading: 12, pitch: -36 },
    ground: { min: 360, max: 950, fallback: 500, water: 372 },
    modes: ['bus', 'metro', 'train', 'ferry'],
    blurb: 'SBB trains, the m2 metro, tl buses and CGN paddle steamers on the lake, live from Swiss open data, over swisstopo\'s 3D city and its steep terrain.',
  }),
};

// What the browser gets (window.CITY, and the landing page's city list)
export const publicCity = (c) => ({ id: c.id, name: c.name, code: c.code, tz: c.tz, country: c.country, blurb: c.blurb,
  center: c.center, airport: c.airport, home: c.home, homePhone: c.homePhone, modes: c.modes, transit: c.transit ?? null,
  ais: c.ais ?? null, region: c.region ?? null, terrain: c.terrain ?? null, tileset: c.tileset ?? null, aerial: c.aerial ?? null, ground: c.ground ?? null, trainsLabel: c.trainsLabel ?? null });

const id = (process.env.CITY ?? 'helsinki').toLowerCase();
if (!CITIES[id]) throw new Error(`Unknown CITY "${id}" (known: ${Object.keys(CITIES).join(', ')})`);
export const CITY = CITIES[id];
export const IS_HELSINKI = CITY.id === 'helsinki';
