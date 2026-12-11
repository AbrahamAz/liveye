# LivEye: live 3D cities

Live 3D views of cities in CesiumJS: public transport, trains, ships, aircraft and weather, moving in real time over the city's 3D model, behind a globe where you pick the city: Helsinki (the full version), Tampere, Tallinn, Copenhagen, Stockholm, Oslo, Zurich, Geneva, Basel, Bern and Lausanne, and Boston and New York. Almost all data is open and needs no keys; the few optional keys are listed in `.env.example`.

```bash
npm install
cp .env.example .env   # optional keys; load them with: node --env-file=.env server/gateway.js
npm run dev        # http://localhost:3000: globe, then /helsinki/, /tallinn/, /copenhagen/, /stockholm/, /oslo/
```

## LivEye: one site, many cities (`server/gateway.js`, `public/landing.*`)

The site is **LivEye**. `npm start` runs the gateway, which starts one server process per city (`server/index.js` with `CITY=<id>`, internal ports from `CITY_BASE_PORT`+1, restarted if they exit) and puts them under one address:

- `/`: the globe landing. A slowly swaying globe sits right of centre (below the text on phones) with a pin per city; the title, a short intro and the city list (with live vehicle / ship / aircraft counts from `/api/liveye`) sit on the left. Picking a city flies the camera from space down to that city's opening view; the page then swaps in the city's panels and modules around the same viewer, so the flight runs straight into the live city without a reload. The address becomes `/<city>/`.
- `/<city>/…`: proxied to that city's process (HTTP and the `/live` WebSocket). Direct links such as `/helsinki/` or `/oslo/` open the city straight away. **◂ Cities** in the top bar (All cities in the phone's More sheet) goes back to the globe.
- `/api/…`, `/live` without a city: still Helsinki, so old links and `npm run lake:pull` keep working.
- Login (Basic auth + session cookie) is checked at the gateway; SIGTERM is passed to every city, so Helsinki's recorder still flushes on redeploy.
- Every browser path is relative (`api/…`, `live`, `models/…`), which is what lets the same pages run under `/<city>/`.

`CITIES=helsinki,tallinn` (default: every city in `server/cities.js`) picks which cities run. Adding a city covered by Transitous is mostly config: an entry in `server/cities.js` (centre, bbox, `transitBox`, `buildingBox`, airport, opening view, `modes`, `transit: 'transitous'`, `ais`, blurb, footer) and a label side in `public/landing.js`. City processes share one IP, so adsb.fi polls are staggered by city and CelesTrak TLEs are shared through `data/cache/celestrak.json`.

## Cities (`server/cities.js`)

Each city process can also run on its own (`CITY=oslo PORT=3012 node server/index.js`, or `npm run dev:city`). The server injects the city into `index.html` as `window.CITY` (name, code, time zone, centre, airport, opening view, modes); outside Helsinki it strips the modules that only have Helsinki/HSL data (radio, alerts, places, permits…) and keeps the shared ones.

**Every city** has History, Time machine, Ask `<City>` and Real mode:

- Recording: each city writes its own lake (`LAKE_DIR` for Helsinki, `<LAKE_DIR>-<city>` for the others, e.g. `/data/lake-oslo`). Outside Helsinki transit goes to `vehicle_pos` (mode, route, veh, dest, lat/lon, h3, hdg, spd m/s, dl when known; GPS cities ≤1 row per vehicle per 5 s, Transitous cities ≤1 per 15 s; thinned to 30 s after 30 days), plus the shared `ship_pos`, `aircraft_pos`, `weather`, `lightning`, and Tallinn's `air_quality`.
- History explorer: bus/tram speed and "slowdown vs typical" from `vehicle_pos` (Tallinn also air quality). Delay metrics only where the feed reports delays.
- Time machine replays `vehicle_pos`, ships and aircraft.
- Ask `<City>`: the same analyst (`server/analyst.js`) with a city prompt and data notes; daily briefing at 07:00 local into `briefings-<city>/`.
- Real mode: the real sun, sky, cloud cover and Esri aerial photos for the city's time and weather (Helsinki adds its textured buildings, trees, bridges and sea).
- Clocks and times show the city's own time zone.

**Tallinn** (`server/tallinn.js`, `public/tallinn.js`, `public/buildings.js`):

| Layer | Source | Notes |
|---|---|---|
| Trams, buses | TLT live positions, `transport.tallinn.ee/gps.txt` (CSV, every 3 s, ~420 vehicles) | GPS; speed estimated from the last move; not snapped to routes, no delay |
| Stops + live departures | TLT GTFS (`transport.tallinn.ee/data/gtfs.zip`, stops daily) and `siri-stop-departures.php` on click | expected vs scheduled per departure |
| Road cameras | Transpordiamet Tark Tee ArcGIS (`tarktee.ee/tarktee/rest/services/tram/road_cameras`) | 5 min; picture + road/air temperature and road state |
| Works & closures | Tark Tee `restrictions_tallinn` (city digs and closures from opinfo.tallinn.ee) + `restrictions_traffic` (national roadworks) | active ones only, 10 min |
| Air quality | Keskkonnaagentuur `ohuseire.ee/api/monitoring` | hourly NO2/O3/PM10/PM2.5 per station, 30 min; recorded as `air_quality` |
| 3D buildings | ETAK, Maa- ja Ruumiamet WFS (`e_401_hoone_ka`) | ~83,000 footprints at measured `korgus_m`, cached in `data/cache/tallinn-buildings.json`, weekly |

**Tampere** (`server/transitous.js`, `server/extras.js`):

| Layer | Source | Notes |
|---|---|---|
| Buses, trams (Nysse) | ITS Factory Journeys API `vehicle-activity` (keyless, every 5 s, `exclude-fields=monitoredVehicleJourney.onwardCalls`, ~15 kB gzipped) | GPS; each vehicle matched to the nearest Transitous trip of the same line within 2 km for its stops and route, and snapped to the track when within 40 m |
| Trains, stops, departures, trips | Transitous, as below; national trains from Digitraffic | |
| Road cameras, road works & incidents | Fintraffic Digitraffic weather cameras and traffic messages within the bbox | messages in Finnish |
| 3D buildings | OpenStreetMap via OpenFreeMap | ~25,000 |

**Boston, New York** (`server/transitous.js`, `server/flood.js`):

| Layer | Source | Notes |
|---|---|---|
| Boston: subway, Green Line, buses, commuter rail, ferries | MBTA V3 API `/vehicles` (keyless: 20 requests a minute per IP, polled every 10 s; routes daily) | GPS; each vehicle joined to its Transitous trip by GTFS trip id (`…_us-ma-MBTA_<trip_id>`) for stops, delay and route line; Amtrak and coaches stay predicted |
| New York: subway, buses, PATH, commuter rail, ferries | Transitous (MTA, PATH, NJ Transit, NYC Ferry GTFS + realtime) | predicted from live times; MTA bus GPS needs a free key (not set up) |
| Water level, tide forecast, records | NOAA CO-OPS (Boston 8443970, the Battery 8518750), metres NAVD88 | forecast is the astronomical tide only |
| Official flood maps | NOAA sea level rise viewer tiles (+1, +3, +6 ft over MHHW) | FEMA's NFHL refuses connections from outside the US |

No keyless AIS in the US, so no ships; lightning (FMI) is empty there. Times are local (America/New_York), units metric.

**Copenhagen, Stockholm, Oslo** (`server/transitous.js`, `server/osm.js`):

| Layer | Source | Notes |
|---|---|---|
| Metro, tram, trains, bus, ferry | [Transitous](https://transitous.org) `/api/v1/map/trips` (community MOTIS over Entur, Rejseplanen + Danish SIRI, Trafiklab GTFS) | A 6-minute window of stop-to-stop hops every 30 s; each trip placed every 2 s by time along its hop's polyline (dwelling at stops). Predicted from live times (Oslo ~94 %, Copenhagen ~83 % realtime); Stockholm is timetable only (SL realtime needs a Trafiklab key). No vehicle ids: one "vehicle" per trip |
| 3D buildings | OpenStreetMap via OpenFreeMap vector tiles (`tiles.openfreemap.org/planet`, layer `building`, `render_height`/`render_min_height`) | z14 tiles over `buildingBox`, clipped to their tile, served in z13 chunks; cached in `data/cache/<city>-buildings.json`, weekly. Oslo ~86k, Copenhagen ~125k, Stockholm ~36k |
| Ships | Oslo: Kystverket realtime AIS (keyless, all Norway, filtered to the bbox); Stockholm: Digitraffic (partial archipelago coverage); Copenhagen: none keyless | |
| Aircraft, satellites, weather, wildlife | shared feeds | lightning/radar are FMI (Finland and Baltic) |

Better data that needs a free key or account (none set up): Trafiklab (SL realtime positions, Swedish trains/cameras via Trafikverket), aisstream.io (Copenhagen ships), Dataforsyningen (Danish buildings/terrain), Vegvesen DATEX (Norwegian cameras/roadworks). Copenhagen Municipality's keyless WFS (`wfs-kbhkort.kk.dk`, `k101:bygning`, gutter heights; also dig permits and street-use events) would improve Copenhagen. Not yet anywhere outside Helsinki: terrain (flat ground; AWS Terrarium tiles would need a custom Cesium terrain provider and buildings placed on it).

### Switzerland: Zurich, Geneva, Basel, Bern, Lausanne

| | Source |
|---|---|
| Transit | Transitous over opentransportdata.swiss: every SBB train (IC/IR/RE/S-Bahn, plus ICE/TGV/EC through), trams, buses, funiculars, the m2 metro and lake boats; ~95 % have realtime. Polled every 45 s, staggered per city (Transitous answers simultaneous starts with 429). |
| Terrain | swisstopo quantized-mesh (`3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1`); ground lookups clamped per city (`ground` in cities.js: absolute heights, lake level for boats) |
| Buildings | swisstopo swissBUILDINGS3D as 3D Tiles, loaded straight by the browser (no server cache); no height attribute, so a custom shader shades it in the slate palette |
| Real mode | SWISSIMAGE aerial photos (swisstopo WMTS), Esri outside the Swiss rectangle |
| Ships | none (no open lake AIS) |

### Shared open data outside Helsinki (`server/extras.js`, `public/extras.js`)

Sweden (Stockholm), with `TRAFIKVERKET_API_KEY`: **Road cameras** (Trafikverket `Camera`, active ones in the city box, latest still in the card, every 10 min) and **Road works & incidents** (`Road.TrafficInfo` `Situation` 1.6, current deviations as pins plus their road segment, every 5 min). Without the key both rows show 0.

| Layer | Source (keyless) | Cities |
|---|---|---|
| Sights, food, hotels, hospitals, clinics & pharmacies | OpenStreetMap via Overpass (three mirrors), weekly, cached in `CACHE_DIR/<city>-places.json`; same format as Helsinki's Service Map places | all twelve |
| Bikes & scooters | Transitous `/v1/map/rentals` (operators' GBFS: sharedmobility.ch, Oslo Bysykkel, Voi, Lime, Bolt, car-sharing…), 10 min; Copenhagen: Donkey Republic GBFS directly | not Stockholm (no open feed) |
| Disruptions | Oslo: Entur SIRI-SX (Ruter); Stockholm: SL deviations; pins at the affected stops | Oslo, Stockholm |
| Air quality (modelled) | Open-Meteo / CAMS, 4 × 4 grid, hourly | all but Tallinn (measured stations) |
| Rain radar | RainViewer composite (zoom ≤ 7); FMI in Tallinn | all twelve |

### Flood simulator (`server/flood.js`, `public/flood.js`)

A *Flood* group in every city: the simulator and, where the country publishes them openly, the official hazard maps.

- **Grid**: ~10 m cells over about 12 × 12 km around the centre. Heights from the city terrain where there is a good one (City of Helsinki N2000 quantized mesh, swissALTI3D), else AWS Terrain Tiles, which are coarse and include buildings and trees, so heights are taken relative to each water. Water from OpenFreeMap vector tiles (`water` areas, `waterway` river and canal lines). Cached in `CACHE_DIR/<city>-dem.*` and `<city>-water.*`; built 45 s after start.
- **Sea & lakes**: raise the sea or a named lake by 0–5 m (the API takes up to 8). Water spreads only from that water body and its rivers, over ground it can reach and that lies below the new level. Ponds and streams don't rise.
- **Cloudburst**: 10–300 mm falling at once. Depressions are found with priority-flood ("Bluespot" screening): the rain on each catchment fills its depression, and the excess spills down the chain to the next one. Pits under 1,000 m² are skipped, since they are mostly mesh artefacts. Ground beside water that lies at or below the water's surface counts as water: harbour basins outside the OSM outline, and river beds beside their one-cell OSM line.
- **Impacts**: stations and stops, the lines that serve them, places and districts under water (from the knowledge graph), flooded km² and the deepest point.
- **Live levels**, polled every 10 min (daily for SYKE), all keyless: FMI mareograph (Helsinki), SYKE (Näsijärvi, Pyhäjärvi), Estonian Environment Agency (Pirita), SMHI, DMI, Kartverket, FOEN via api.existenz.ch (Swiss lakes and rivers).
- **Official maps**: SYKE (Finland), BAFU via geo.admin.ch (Switzerland), MCF (Sweden), Kartverket and NVE (Norway). Denmark has none keyless.
- **Forecast** (hourly, next ~2 days, a line in the panel and a *Peak* button): FMI (Helsinki), DMI storm surge model (Copenhagen), Kartverket (Oslo), NOAA tide predictions (Boston, New York; tide only).
- **Past events** as presets, levels from the gauges' own archives: Helsinki 9 Jan 2005 (+1.69 m N2000, the record), Boston blizzard 4 Jan 2018 (+2.94 m NAVD88), Sandy at the Battery 29 Oct 2012 (+3.44 m NAVD88), average high tide in both; cloudbursts Copenhagen 2 Jul 2011 (135 mm) and Ida in New York 1 Sep 2021 (168 mm in 6 h).
- **US terrain**: AWS Terrarium is USGS 3DEP there, in NAVD88 (`absolute: true`): the normal level is 0, the sea owns only connected water near that level, and rivers don't rise on their own (`riversRise: false`, a storm surge reaches up them through the connected flooding).
- **Depth** counts only water above the source's normal surface, so nothing floods at +0 m.
- **API**: `/api/flood` (grid, gauges, forecasts, events), `/api/flood/impact?rise=1` or `?rain=60`, `/api/flood/map.png?…`.
- **Ask**: the analyst has a `flood_scenario` tool that returns the same impact list plus the live water level.

This is a screening model, not a forecast. It ignores flood defences, drainage, waves and timing. The official maps are the reference.

### Usage: visitors and people online (`server/usage.js`, `/usage`)

Counted in the gateway, which every page, globe poll and city WebSocket passes through. A visitor is a browser (anonymous `lv` cookie, 400 days, stored only as a salted hash; no IPs). Online = a city page with its live WebSocket open, or the globe polled in the last 45 s; several tabs count once. Per day (`USAGE_TZ`, default Europe/Helsinki) and place (city or globe): unique visitors, page views, peak online; plus all-time uniques. Saved to `<data dir>/usage.json` (on Railway `/data/usage.json`) every 5 min and on shutdown; 400 days kept.

Shown on the landing ("N people online now", a count on each city label), in each city's top bar ("Online: N here · N total") and on `/usage` (tiles, 30-day chart, per-city table). API: `/api/usage?days=30`, `/api/usage/online`.

### Knowledge graph for Ask <City> (`server/graph.js`)

One graph per city, rebuilt every 15 min (plus at 3, 6 and 10 min after start), saved to `CACHE_DIR/<city>-graph.json`:

- Nodes: `station:`, `line:`, `district:`, `place:`, `disruption:`.
- Edges: SERVES (line→station), NEXT (station→station, props.lines), WALK (stations ≤ 250 m apart), IN (station/place→district), NEAR (place→nearest station ≤ 600 m), AFFECTS (disruption→line/station).
- Sources: Helsinki's network from the HSL GTFS timetable; Transitous cities learn it from the stop-to-stop hops of every poll (`hooks.hops`, remembered in `CACHE_DIR/<city>-hops.json`, forgotten after 3 weeks unseen), so it fills in over the first day; Tallinn has stations, places and districts but no line topology yet. Districts are OpenStreetMap admin boundaries (finest level with 4–150 parts covering the centre), cached 30 days.
- Ask tools: `graph_search` (names → ids), `graph_neighbors` (relations of a node), `graph_path` (fewest changes, then stops; walks between nearby stops), plus `kg_node` / `kg_edge` tables in SQL for counts and rankings. `/api/graph` returns stats (`?q=` searches, `?from=&to=` routes).

### Lines, stops and trips outside Helsinki

Transitous cities get what Helsinki gets from the HSL timetable, from the Transitous API instead (`server/transitous.js`): a stops layer (`/v1/map/stops`, 4 × 4 grid over the transit box, cached daily in `CACHE_DIR/<city>-stops.json`, stations seen from two national feeds merged), departure boards with live delay and track (`/v1/stoptimes`, 30 s cache), and a clicked vehicle's whole trip with stops, times and its route line (`/v5/trip`, 60 s cache). Vehicles snap to a per-trip track joined from the hops in each poll (`sn`), so buses, trams, metros and trains drive as 3D models along their lines; the browser fetches a track only for vehicles within model range. Tallinn keeps its own stop boards (TLT). Trains are four 25 m cars (`tools/make-models.mjs`: `train-*`, SBB red `sbb-*` in Switzerland), in Helsinki too.

On the landing globe the five share one "Switzerland · 5 cities" label from afar; clicking it flies to a top-down view of the country with each city's label.

Memory: Helsinki ~480 MB, each other city ~110–150 MB, the gateway ~60 MB: ~2.2 GB for Helsinki and twelve others.

## Architecture

```
server/            Node: aggregates every feed, pushes one snapshot/sec over WebSocket
  config.js        endpoints, bbox, poll intervals
  sources.js       HSL MQTT subscriber + pollers -> shared state
  index.js         express static + /live (ws) + /api/snapshot + /api/status
public/            CesiumJS frontend (CDN, no build step)
  app.js           mesh, terrain, layers, tweening, picking, weather panel
```

Feeds go through the server so that rate limits are respected, the `Digitraffic-User` header is sent, and any future API keys stay off the client.

## Live sources

| Layer | Source | Update |
|---|---|---|
| Metro / tram / bus / commuter train | HSL HFP MQTT `wss://mqtt.hsl.fi` `/hfp/v2/journey/ongoing/vp/#` | push, ~1 s |
| National trains | `rata.digitraffic.fi/api/v1/train-locations/latest` | 10 s |
| Ships (AIS) | `meri.digitraffic.fi/api/ais/v1/locations` + `/vessels` for names | 15 s |
| Aircraft | `opendata.adsb.fi` (60 nm around EFHK); falls back to `api.adsb.lol` when adsb.fi fails (adsb.lol now rate-limits with 429) | 10 s |
| Weather | Open-Meteo current conditions (also drives sky, clouds, rain/snow and sea state) | 10 min |
| Road cameras | `tie.digitraffic.fi/api/weathercam/v1` (stations in the bbox; JPEGs load straight from `weathercam.digitraffic.fi`) | photo every ~10 min; times checked every 60 s, browser every 30 s |
| Live video | YouTube live streams: Port of Helsinki (West Harbour south + north, South Harbour) and EK (view from Eteläranta). Current video ids looked up from the owner's channel / CamStreamer embed | ids every 15 min |
| Events today | City of Helsinki LinkedEvents `api.hel.fi/linkedevents/v1/event/` (timed events ≤ 12 h with a location) | 30 min |

**Cameras** are still photos, not video: Fintraffic re-shoots each view about every 10 minutes and there is no public live-video feed. Clicking a camera pin opens a viewer that swaps in each new photo as soon as it's published; the dot turns green while the photo is fresh. **Live video** pins (red) open real video in the same viewer, embedded from `youtube-nocookie.com`, muted until you unmute. The owners don't publish exact camera positions, so pins are approximate. A stream restart gives it a new YouTube id; `server/pois.js` re-resolves ids every 15 min by title, and a dim pin means the stream is offline. To add a stream, append it to `LIVE_CAMS` (only ones whose owner allows embedding). **Event pins** are one per venue: bright if something is on now or starts within 2 h, dim if later today, gone once everything there has ended.

## 3D / base data

- **Buildings**: Helsinki LOD2, untextured, 3D Tiles 1.1, real roof shapes. About 14 MB of geometry for the centre. Buildings are coloured by measured `height`, and clicking one shows its address, use, height, storeys and construction year.
  `https://kartta.hel.fi/3d/datasource-data/16fc3fd5-df6d-4f48-bfd5-9aeee430a02f/tileset.json`
- **Terrain**: Helsinki 2021 quantized-mesh, `…/4383570b-33a3-4a9f-ae16-93373aff5ffa/`
- **Basemap**: Esri World Dark Gray Canvas raster tiles. They are small, about 7 KB each, and need no key. Esri's terms require an ArcGIS account for commercial or production use, so swap the basemap before launch.
- Other city tilesets are listed in `https://kartta.hel.fi/3d/configs/c4f95e20-bb50-44ec-b175-c6724b354d68.json`: the 2024 photo mesh (`/3d/mesh/Helsinki_2024/tileset.json`), textured LOD2, trees, LOD3 bridges and solar potential. The older `e9cfc1bb-…` tileset has malformed glTF and won't load in stock Cesium.

Heights are close to N2000 (sea level ≈ 0), not WGS84 ellipsoid heights.

## Markers stay where they are

Every ground marker (incidents, missing departures, cameras, events, news, photos, heritage, wildlife, works, air stations, trip stops) uses `window.GROUND_PIN` from `app.js`: pinned a few metres above the **terrain** (`RELATIVE_TO_TERRAIN`, never building roofs) and depth-tested, so it is hidden behind buildings and hills. Markers used to float at fixed heights (40–200 m) and draw through everything, which made them slide off their spot when the camera tilted. Vehicle dots are depth-tested too and stay hidden until the terrain under them has loaded. Only aircraft labels still draw on top.

## Real vision mode and the 3D city (`public/realism.js`)

**Real** (first button of the vision modes; new browsers open in **Day**) swaps the tactical look for what the city looks like right now:

- **Ground**: City of Helsinki 5 cm orthophoto 2025 (WMS `avoindata:Ortoilmakuva_2025_5cm`) inside the city, Esri World Imagery around it (same licence caveat as the basemap).
- **Buildings**: the textured LOD2 tileset (`…/e5e7158a-…/tileset.json`, façade textures from oblique photos; some walls have none and stay white). Building clicks work the same. After dark a custom shader lights a random ~half of the windows on every wall (2.8 m × 3.2 m storey grid); with snow on the ground, roofs turn white.
- **Light and sky**: the real sun for the current time (or the time-machine time), so December days are short and low; overcast greys the sky and the sun, stars show through gaps at night, and the aerial photo dims with the daylight. After dusk a dim cool light keeps the city legible.

These layers work in every mode (sensor list, **3D city** and **Weather** groups):

| Layer | Source | Notes |
|---|---|---|
| Trees (street & park) | City tree register, `…/7afdc4b9-…` (instanced 3D trees with real height and crown size, species attributes) | Nov–Mar the crowns thin out and turn grey-brown; snow on top when there is snow |
| Trees (forest, LiDAR) | Plot & forest trees from the city's laser scanning, `…/561e9651-…` | Heavier (thousands per tile): off by default on phones. One generic model for every species, so in winter it only partly thins |
| Bridges (3D) | LOD3 bridges, `…/b1300b5d-…` | |
| Sea surface | HSY regional sea polygon (`avoindata:Seutukartta_maankaytto_merialue`, via `/api/sea`, cached 24 h) | Draped on the terrain (the terrain fills harbour basins at 1–2 m, so no single water height works): moving waves scaled by the live wind, sky reflection, sun glint, whitecaps above ~7 m/s |
| Clouds | Open-Meteo cloud cover + wind | Drift with the wind. Drawn at 1.9–3 km, higher than real winter stratus (often 300–800 m), so they don't hide the city from normal viewing heights |
| Rain, snow & haze | Open-Meteo weather code, precipitation, temperature, visibility, snow depth | Wind-slanted rain, sleet or snow on screen, haze from the reported visibility, grey sky under cloud, lightning flashes in thunderstorms |

**Snow cover** (Weather group, every city; `server/snow.js`, `public/snow.js`, `/api/snow`): snow depth on the ground now as a draped colour map, measuring stations labelled in cm, and a legend with the fresh snow of the last 24 h and the next 6 h. The grid is Open-Meteo at 7 × 7 points over a ≤50 km box (fetched only when someone turns the layer on, cached 30 min: Open-Meteo counts each point as a call). Models get the pattern but often not the amount (Helsinki 2026-12-11: 4–7 cm modelled, 19–34 cm measured), so each point gets the model depth plus the stations' error, inverse-distance weighted (and by altitude in Switzerland), fading back to the model ~25 km from any station. Stations, all keyless: FMI `snow_aws` (Finland, 10 min), SMHI parameter 8 (Sweden, daily 06 UTC), DMI `snow_depth_man` (Denmark, daily), MeteoSwiss manual network (daily 07; LV95 converted with swisstopo's approximate formulas). Oslo (Frost needs a key), Tallinn: model only. Boston and New York draw NOAA's NOHRSC snow-depth analysis instead of the model picture. The weather panel's **Snow** and the 3D snow cover use the nearest station within 20 km of the centre where there is one (the model value is kept as `snow_depth_model`).

**Sunlight** (Weather group, on by default, every vision mode; `public/realism.js`): the real sun for the current or replayed time lights the city while it's above the horizon, weaker under cloud, with real shadows on desktops (shadow map to 6 km, paler under overcast; off on phones). After sunset the fixed studio light returns so the city stays legible. In Real mode it adds the shadows to Real mode's own sun.

The weather feed now also asks Open-Meteo for `rain, showers, snowfall, visibility, snow_depth, cloud_cover_low, wind_gusts_10m` (shown in the panel as Visibility and Snow). Recordings don't store those, so while replaying, snow cover is inferred from temperature and weather code.

**Ships** within 7 km are real-size 3D models picked by AIS ship type (ro-pax/cruise, small passenger ferry, container/cargo, tanker, tug/pilot/workboat, motor boat, sailing yacht; HSL ferries use the small ferry), scaled to the AIS length (`referencePointA+B`) and shifted from the GPS antenna to the hull centre. They roll gently with the wind and leave a Kelvin-angle wake that grows with speed. The ship card shows type, size and destination. Models: `node tools/make-models.mjs`.

**Pitfalls found on the way** (Cesium 1.120): a globe material with its own texture fails to link once aerial imagery fills the 16 texture units; the globe also silently drops a material whose source mentions its terrain-steepness input; a draped `GroundPrimitive` gives its material no eye position (only texture coordinates over each polygon's rectangle, hence one primitive per sea polygon); reversed-edge `smoothstep(hi, lo, x)` returns 0 on Apple GPUs.

## Route snapping

`server/gtfs.js` downloads HSL's static GTFS (`infopalvelut.storage.hsldev.com/gtfs/hsl.zip`, ~90 MB) into `data/`. It refreshes the file when it is more than 24 h old; restart the server daily to pick up the new data.

It keeps only the route polylines and which ones belong to each route and direction: ~1,200 shapes, which load in ~7 s.

- Each HFP fix is projected onto its route's polyline. The route comes from HFP `route` (= GTFS `route_id`) and HFP `dir` 1|2 (= `direction_id` 0|1).
- If the route has several shape variants, the closest one is used, and the vehicle stays on that variant while it is within 25 m.
- If the vehicle is more than 35 m from any variant (detour, depot run), it falls back to raw GPS.
- Snapshots carry `sn: [shapeIndex, metresAlong]`. The client fetches `/api/shape/:idx` once per shape (delta-encoded 1e-6°) and moves the vehicle **along the route between updates**, never backwards.
- Lane offset to the right of the centreline: bus 1.75 m, tram 1.5 m, metro and train 2.0 m.
- Past the end of a route, the path is extended in a straight line, so vehicles waiting at a terminus still have room.

Typical match rate: ~98 % of buses, ~93 % of trams, 100 % of metros.

## Vehicle models

`node tools/make-models.mjs` regenerates `public/models/*.glb`. The models are low-poly and true to size, with two draw calls each.

| Model | Size | Used for |
|---|---|---|
| `bus.glb` | 12.0 × 2.55 × 3.2 m | buses (HFP has no length, so articulated buses also show as 12 m) |
| `tram-cab.glb` + `tram-mid.glb` | 3 × 9 m sections | trams, Artic-style |
| `metro-cab.glb` + `metro-mid.glb` | 4 × 22 m cars | metro |
| `airliner.glb` | A320-sized, scaled by ADS-B category | aircraft |

Each tram or metro section sits on the chord between its own two bogie points along the track, so long vehicles bend through curves. The rear cab is the cab model turned 180°.

Models are created only for vehicles within ~5 km of the camera, are drawn within 2.5 km, and are released when the vehicle is farther away. Beyond that, vehicles are dots.

Models face +X. Cesium is told this with `forwardAxis: Axis.X`, because its glTF default is +Z. The Cesium heading is the compass bearing minus 90°.

## Recorder (pattern finding)

The server records every feed to an append-only Parquet lake while it runs. Set `RECORD=0` to disable this.

```
data/lake/<dataset>/date=YYYY-MM-DD/hour=HH/<uuid>.parquet     UTC, zstd, flushed every 5 min
```

Every spatial row carries **`h3`** (H3 resolution 9, ~0.1 km²) and **`ts`**, so any two datasets join on cell × time bucket.

| Dataset | Source | Rows |
|---|---|---|
| `hfp_vp` | HSL positions, ≤1 per vehicle per 5 s, with GTFS `shape_id` + `s_m` | ~12 M/day |
| `hfp_event` | HSL `arr/ars/dep/pde` (stops), `doo/doc` (doors), `tlr/tla` (traffic-light priority), `pas/wait/due/vja/vjout` | ~6 M/day |
| `train_pos` | Digitraffic train GPS | |
| `ship_pos` | AIS, new fixes only | |
| `aircraft_pos` | adsb.fi (adsb.lol fallback) | |
| `weather` | Open-Meteo, city centre | |
| `tms` | Digitraffic road counters, 83 stations: 5-min counts (vehicles/h) and speeds per direction | |
| `road_weather` | Digitraffic road weather stations: every sensor (air/road temp, friction, precipitation, …) | |
| `traffic_msg` | Traffic announcements + roadworks with geometry; each version once | |
| `air_quality` | FMI hourly PM2.5 / PM10 / NO₂ / O₃ | |
| `port_call` | Port of Helsinki calls: ETA/ATA/ETD/ATD, berth, passengers | |
| `city_event` | LinkedEvents timed events: venue, start/end, status, free, capacity; `ts` = event start; each edit once (view keeps the latest) | |
| `city_work` | City of Helsinki permits (digs, sites, traffic arrangements): one snapshot row per permit per Helsinki day (`day`): `work_id`, `permit`, `kind`, `cat`, `title`, `address`, `district`, `contractor`, `start_date`/`end_date`/`usable_date`, `upcoming`, centroid `lat`/`lon`/`h3`, `geometry` (GeoJSON); the view keeps the latest row per permit per day | ~1k/day |

Expect roughly 0.3–0.5 GB/day; check `du -sh data/lake` after a day. Recording only happens while the server runs, so a sleeping laptop leaves gaps. For weeks of history, run it on an always-on machine. `/api/lake` shows per-dataset write counters. On SIGINT/SIGTERM the server flushes before it exits.

### Querying

```bash
node analysis/sql.mjs "SELECT count(*) FROM hfp_vp"
node analysis/sql.mjs analysis/examples.sql          # starter queries for the hypotheses
node analysis/sql.mjs --csv out.csv "SELECT …"       # export
```

`analysis/views.sql` defines one view per dataset, with snapshot feeds de-duplicated, because the recorder's dedupe memory resets on restart. It also defines these derived views:
- `weather_hourly`
- `stop_visit`: dwell time per vehicle per stop
- `tlp`: traffic-light priority requests joined to their answers

The same file works from the DuckDB CLI (`.read analysis/views.sql`) or from Python/Databricks by pointing at the Parquet paths.

Values are UTC. The Node DuckDB client still *prints* TIMESTAMPTZ with the machine's local offset (e.g. `+02`), but the instant is the same.

**Data notes learned so far**
- Traffic-light priority answers (`tla`) come mostly from Helsinki junctions (id < 1000, ~76 % answered). Espoo (1000–2999, ~13 %) and Vantaa (3000+, ~2 %) rarely answer.
- Only `ACK` has been observed, so measure priority by its *effect* on speed, not by the grant rate.
- Slowest H3 cells are terminals and layovers (0 km/h). Filter with `drst`/stops before reading speed as congestion.

## Deployment (Railway)

Project **helsinki-live-3d** has one service, **`recorder`**, with a volume mounted at `/data` (`/data/lake`, `/data/gtfs`). It runs `npm start`: the live app, the recorder and the analysis API.

- **Private:** HTTP Basic auth covers every route and the WebSocket. Credentials are in `APP_USER`/`APP_PASSWORD` on Railway and in your local `.env`, which is gitignored and also holds `LAKE_URL`.
- **Deploy:** `railway up --detach` from this folder. A redeploy stops the old container, flushes, then starts the new one, so recording has a gap of roughly a minute.
- **Local copy:** `npm run lake:pull` mirrors the Railway lake into `data/lake-railway`. Pulls are incremental, and files that compaction merged on the server are removed locally.
- **Local dev:** `npm run dev` does not record, so it can't produce duplicates against Railway. `npm run dev:record` records locally if you need it.
- **Shutdown:** `railway.json` starts `node` directly, not via `npm start`, because npm didn't forward SIGTERM and buffered rows were lost. It also gives the container 30 s to drain. A redeploy now costs about 40 s of recording during the container swap. `railway.json` (Config as Code) is deprecated in favour of `.railway/railway.ts`; it keeps working until 2027-01-01, and `railway config migrate` converts it.
- **Crash exposure:** the flush interval is 2 min (`LAKE_FLUSH_MS=120000`), so a crash loses at most ~2 min. `/api/lake` shows per-dataset counters and any statement in flight.
- **Capacity:** the volume default is 5 GB on Hobby (resizable live), and storage costs $0.15/GB-month. Enable scheduled backups in the service's Backups tab.

## Interface

A HUD-style "live picture": status strip on top (reticle position, range, altitude, heading, UTC/local time, feed health), the sensor stack on the left, and a target dossier card bottom-right for whatever you click.

- **Opening view and layers**: the page opens low over the South Harbour looking across the peninsula (**Overview** in the top bar flies back to it). Only metro, trams, commuter trains, HSL ferries, ships, aircraft, lightning, live video, local news, bridges, clouds and rain/snow start on (trees, the sea surface, works & underground and air quality start off; stops & stations and slip warnings start on), in **Day** vision mode. Only the Alerts, Transit, Cameras and City groups start unfolded; the sensor list is grouped (Transit, Air & space, Sea, Cameras, City, Weather, History & heritage) with per-group on/off and fold. Each browser remembers its own choices (`localStorage` `layers.v2`; bumped from v1 on 2026-12-09 so every browser got the new defaults once; `public/layers-ui.js`).
- **Help** (`?` next to Overview; *How to move around* in More on phones, `public/help.js`): a short card with the mouse or touch controls and the main buttons. It opens by itself once, on a browser's first visit (`localStorage` `help.seen`).
- **Vision modes** (top right): Real (see below), Day, NVG (image-intensifier green with tube noise), FLIR (white-hot, coloured tracks read as hot), CRT. They are Cesium post-process shaders in `public/hud.js`; the choice is remembered per browser.
- **Rain radar**: FMI's Finland composite (`openwms.fmi.fi`, layer `Radar:suomi_dbz_eureffin`, 5-minute frames), toggled from the sensor list.
- **Click a bus / tram / metro / train / ferry**: its trip from the static GTFS timetable — route line and stops on the map, and the stop list with scheduled times, live estimate (schedule + current delay), passed stops dimmed and the next stop highlighted. `server/timetable.js` streams the 1.1 GB `stop_times.txt` once per day and keeps only yesterday's and today's trips (~1.2 M rows, ~25 s). Matching HFP → GTFS uses route, direction, start time and operating day.
- **Departure boards**: `/api/departures?stop=` (scheduled + live delay). The stops map layer is switched off for now (`loadStops()` in `public/transit.js`).
- **Click an aircraft**: airline and usual route from adsbdb.com (cached 12 h), distance flown / to go, ETA from current ground speed, and a **cockpit view** that rides just ahead of the nose (Esc to leave). Scheduled times need a Finavia API key (`FINAVIA_KEY`, not wired yet).
- **Radio**: 14 official HTTPS streams (Yle, Radio Helsinki, Radio City, Radio Voima, Nelonen Media via hls.js). Bauer stations are left out: their streams only answer registered players.

### Intel overlays (`server/intel.js`, `public/intel.js`)

| Layer | Source | Refresh | Notes |
|---|---|---|---|
| Satellites | CelesTrak TLEs, groups `stations` + `visual` (~165 objects) | 6 h | Propagated in the browser with satellite.js (SGP4) every second; amber = more than 10° above Helsinki's horizon; click for altitude, speed, look angle and the next 1.6 orbits; "View from orbit" |
| Military aircraft | adsb.fi `/api/v2/mil` | 2 min | Local aircraft on that list get a red `MIL` label; military aircraft over the Gulf of Finland / northern Baltic (58.5–62°N, 20.5–30.5°E) are added even outside the 60 nm feed |
| Aircraft photo | Planespotters.net (browser-direct by ICAO hex) | per click | Photographer credit + link shown as their terms require |
| Shipwrecks, fortifications | Finnish Heritage Agency register (`geoserver.museovirasto.fi`, `muinaisjaannos_piste`) | daily | ~110 wrecks and ~530 defence sites (trenches, gun positions…) in the bbox; register terms translated to English; off by default |
| Lightning | FMI `fmi::observations::lightning::simple`, last 60 min, 21–30°E × 58.8–61.8°N | 5 min (client 2 min) | White = last minutes, fading to orange; mostly empty outside summer |
| Wildlife | iNaturalist verifiable, open-geoprivacy observations, last 48 h | 15 min | Off by default; photo + licence on the card |

### City works, underground and air quality (`server/city.js`, `public/city.js`)

| Layer | Source | Refresh | Notes |
|---|---|---|---|
| Construction sites | City of Helsinki public-area permits (Allu) via `kartta.hel.fi` WFS: `Aluevuokraus_alue` (site areas, scaffolding, cranes, site huts) + `Tilapainen_liikennejarjestely_alue` (temporary traffic arrangements) | 3 h (city updates daily) | Permits running today or starting within 7 days. Draped polygons; dots beyond ~1.2 km; upcoming permits drawn fainter |
| Street & utility digs | Same register, `Kaivuilmoitus_alue` (excavation notices) | 3 h | Coloured by what's dug, read from the Finnish purpose text: water & sewer, district heating, electricity, telecom/fibre, gas, tramway, street/park, building. Keyword match, so some land in "other" or the wrong bucket |
| Underground plans | `Kaavahakemisto_alue_maanalainenkaava_voimassa` / `_vireilla` (areas) + WMS `Ajantasa_asemakaava_maanalainen` (the plan map, proxied and recoloured light by `/api/ugplan`, tile level ≥ 14 only) | daily / per tile, cached 24 h | Areas with an underground detailed plan (tunnels, caverns, shelters). Zoomed in, the plan map shows each space's code and allowed levels in m above sea level, e.g. `maph (-27.0 - +10.0)`; the open data has no depth attribute, only these printed labels. There is no stable per-plan document URL, so the card points to kartta.hel.fi with the plan number. Pipe and cable networks are not open data; the digs layer is the closest live view of utility work |
| Air quality (20 m model) | FMI-ENFUSER `fmi::forecast::enfuser::airquality::helsinki-metropolitan::grid`, AQIndex, current hour as GeoTIFF → coloured PNG on the server (`/api/airq/grid.png`, ~2 MB) | 30 min | 2631 × 2018 cells over the metro area. Good air is almost clear; colour and opacity rise toward "very poor". Legend at the bottom while on |
| Air quality stations | FMI `urban::observations::airquality::hourly::timevaluepair` (HSY network) | 20 min | Latest hourly AQI, PM2.5, PM10, NO₂, O₃ per station |

All five are off by default (groups **Air quality** and **Works & underground**). The permit purpose is shown in Finnish as written. New deps: `geotiff`, `pngjs`.

### Places: sights, food, hotels, health (`server/places.js`, `public/places.js`)

City of Helsinki Service Map (`api.hel.fi/servicemap/v2/unit`, open, no key), Helsinki only, refreshed daily. Units at the same address merge into one pin (a hospital's departments, a museum's cafe); the card shows the most important unit, its description, photo, phone, website and Service Map link, then everything else at that address. All off by default.

| Layer (group) | Service Map nodes | Places now |
|---|---|---|
| Sights & museums (City) | 745 museums, 749 sights (broad: landmarks, parks, plaques, public art) | ~285 |
| Food & nightlife (City) | 2174 bars and nightlife, 751 restaurants; shown below 5 km only | ~930 |
| Hotels (City) | 736 hotels and accommodation | ~113 |
| Hospitals & emergency (Health) | 1000 emergency services (red, labelled), 1009 hospitals | ~66 |
| Health stations & pharmacies (Health) | 991 health stations + 2190 health and well-being centres, 990 pharmacies, 995 dental | ~106 |

MyHelsinki's open API (the old tourism API) is gone; this replaced it.

### More city data (`server/urban.js`, `public/urban.js`)

All off by default except the slip-warning status. Each layer fetches nothing until it is turned on; `/api/urban/<key>` serves the cached data.

| Layer (group) | Source | Refresh | Notes |
|---|---|---|---|
| Road maintenance (3 h) (Streets & parking) | Fintraffic maintenance tracking (`tie.digitraffic.fi/api/maintenance/v1/tracking/routes`) | 5 min | Ploughing, gritting, brushing, patching, inspection; lines fade over 3 h. **State roads only** (ring roads, motorways, main exits): the city's own Stara ploughs need a key the city doesn't hand out |
| City bikes (Transit) | HSL station list (HSL open data, 457 stations) | daily | Stations only unless `DIGITRANSIT_KEY` is set, then live bikes / free docks every minute (Digitransit GraphQL, untested until a key exists). Season April–October; greyed otherwise |
| Parking occupancy (Streets & parking) | Parkkiopas (`pubapi.parkkiopas.fi`) | areas daily, occupancy 15 min | 1,830 areas, coloured by parked / capacity. The occupancy endpoint has been timing out (504); the layer then says "occupancy n/a" and draws the areas grey |
| Slip warnings (pedestrians) (Weather, on) | liukasbotti.fi (city/FMI pedestrian slip warning for Helsinki) | 30 min | No geometry: a banner while a warning is under 24 h old |
| City feedback (7 days) (City) | City of Helsinki Open311 (`palautteet.hel.fi`) | 10 min | Published resident reports with photo, status and the city's reply. The API caps a call at 25, so time windows are split |
| Traffic noise (day) (Noise, people & flood risk) | City noise survey 2022, L<sub>Aeq</sub> 7–22, all traffic (kartta.hel.fi WMS) | — | Imagery with the official 40–85 dB legend |
| Population (250 m grid) (same) | HSY population grid, newest year (2025) | weekly | Coloured cells; click for density, floor area per resident and age groups (hidden by HSY for small cells). One sea cell with a ~33k catch-all count is dropped |
| Sea flood 2100 (same) | FMI site-specific flood levels for 2100 (City of Helsinki WFS, 453 shore points, 2.92–3.12 m N2000) | weekly | Translucent water at the median level over the coastal area: land below it looks flooded. Terrain is coarse, so edges are approximate. No return period is claimed |
| Tourist coach stops (City) | City of Helsinki tourist traffic stops + coach parking (WFS) | daily | 39 places; time limit, season, notes |

**Stops & stations** (Transit, on): metro, train and ferry stops always show; bus and tram stops appear only within ~1.5 km of the view centre below 4 km altitude, rebuilt as the camera moves (all 8,000 at once froze the page). Click any stop for its live departure board.

### Flights at Helsinki-Vantaa (Finavia)

`server/finavia.js` polls Finavia's flight API every 2 min (`/flights/public/v0/flights/{arr,dep}/HEL`, `app_key` header = `FINAVIA_KEY`, XML). Flights are matched to live aircraft by ATC callsign (e.g. `FIN5TB`), falling back to flight number. The aircraft card shows scheduled / estimated / actual times, off-block / on-block, gate and stand, baggage belt, status and codeshares. `/api/airport?dir=arr|dep` returns the whole board. Every change of a flight's times, gate or status is recorded as `flight_hel` (view keeps the latest version) — punctuality vs weather / traffic is now queryable.

### Local news and street photos (`server/news.js`, `public/street.js`)

- **Local news (48 h)**: Yle's Helsinki/Uusimaa feed (`yle.fi/rss/t/18-147345/fi`) plus the latest-news feed (only stories tagged to the region). Placement, most specific first: street/landmark tags (…katu, …tie, …tori, …talo…) geocoded with OpenStreetMap Nominatim (bounded to the area, ≤ 1 request/s, cached); Helsinki's 148 sub-districts and 60 districts (City of Helsinki WFS) or metro/rail station names, also matched inside the Finnish headline with inflection-aware stems (Tapulikaupungissa → Tapulikaupunki); otherwise the municipality, drawn dimmed as approximate. Long streets resolve to one point on the street.
- **Street photos**: Panoramax open street-level imagery, loaded browser-direct for the current view (≤ 500 photos, below 4 km altitude). Dots show the view direction; click for the photo, date, heading, author and licence (mostly CC BY-SA).
- **Street-level CCTV**: Helsinki publishes no public street CCTV. The street-level live views available are the Fintraffic road cameras, the Port of Helsinki / EK video streams, and these photos.

## Incident detector (`server/incidents.js`, `public/alerts.js`)

Watches every bus and tram on an H3 resolution-8 grid (~0.7 km² hexagons) and, once a minute, compares each hexagon's last 10 minutes with normal:
- **Normal** = the same hexagon, hour and weekday/weekend over the last 14 days of the lake (`hfp_vp`, recomputed every 6 h) once it covers ≥ 3 days; until then the hexagon's previous ~90 minutes.
- **Fires** when moving speed drops below 55 % of normal (≥ 3 vehicles, ≥ 8 moving reports), or — only while speed is also below 80 % — when vehicles stand still far more than normal or ≥ 4 vehicles each lose > 2.5 min of schedule inside the hexagon. It must hold for 3 consecutive minutes; it clears after 5 quiet minutes. Neighbouring hexagons merge into one incident.
- **Evidence** gathered for each incident: Fintraffic traffic notices / roadworks within 600 m, geolocated Yle news within 1.5 km (12 h), events at venues within 900 m (from 90 min before start to 60 min after end), current weather, lightning within 10 km (30 min), the nearest road-weather station (friction, surface temperature, road condition), the nearest road cameras / live video, and **city works nearby**: running permits (digs, area rentals, temporary traffic arrangements) whose polygon lies within 600 m of the incident centre or its cells (up to 8, nearest first). A **likely cause** is guessed from that evidence and always labelled as a guess. A dig or traffic arrangement within 150 m that started in the last 14 days is a strong cause ("New street dig on the route"); older ones (under a year) only explain a slowdown nothing else does.
- Shown as pulsing markers + shaded hexagons (Alerts group), a counter in the status strip, a list of active and earlier incidents, and an incident card with the measurements, evidence and camera thumbnails.
- Recorded as `incident` (opened, every 5 min while active, cleared — evidence as JSON). News (`news`) and lightning (`lightning`) are now recorded too, so incidents can be matched to them afterwards.
- `node tools/replay-incidents.mjs [date]` replays a recorded day through the detector (tuning aid). On 2026-12-05 12:36–21:08 it flags 6 short incidents (45–54 % of normal speed). `/api/incidents/demo?lat=&lon=` builds a sample incident with live evidence outside production.

## Time machine (`server/replay.js`, `public/replay.js`)

**Time machine** in the top bar replays any recorded moment through the live renderer: every HSL vehicle (route-snapped, 3D models), trains, ships and aircraft where they really were, with the weather of that time. Controls: play/pause (space), ±10 min, 1×/5×/15×/60×, a date-time jump (Helsinki time) and a slider over the whole recorded history; the frame turns amber and the status-strip clocks show the replay time. `/api/replay?from=<ISO>&minutes=≤10` returns compact per-vehicle tracks (≈1.4 MB gzipped per 10 min); the browser prefetches the next window. Incident cards have **Replay it from 5 minutes before**.

## Missing departures (`server/ghosts.js`, `public/ghosts.js`)

Every minute, each trip that by today's timetable started ≥ 15 min ago and hasn't ended is checked against the live vehicles. A trip no vehicle has served today is **missing**; it's drawn where it should be by the timetable. HSL's GTFS-Realtime feeds (`realtime.hsl.fi/realtime/trip-updates/v2/hsl`, `/service-alerts/v2/hsl`) separate announced cancellations (CANCELED trips, active "no / reduced service" notices) from unannounced ones. Lines with no live vehicle all day are skipped (no real-time data ≠ cancelled). HFP start times are sometimes a minute off, so a live vehicle on the same line and direction starting within ±3 min counts as serving the trip. After a restart, "served today" is rebuilt from the lake. Trips still missing at their scheduled midpoint are recorded as `missing_trip`. The alerts list shows **service delivered now** (running / scheduled).

## Ask Helsinki (`server/analyst.js`, `public/ask.js`)

A Claude analyst (Claude Agent SDK, model `claude-opus-5-5`) with exactly two tools and no built-in file/shell/web tools: `sql` (one read-only DuckDB query over the lake views; file-reading functions, writes and settings are rejected; 45 s limit, 200 rows) and `live` (the city right now: vehicles and delays per mode, incidents with evidence, missing departures, HSL notices, late flights, events, news, weather). While it works, the panel shows Claude's summarised thinking (no SQL or tool details are sent to the browser); after the answer the thinking folds into a "Thinking" section. A **morning briefing** is written every day at 07:00 Helsinki time (or on demand) and stored in `/data/briefings`.

- **Login on phones**: a successful Basic login also sets a signed session cookie (`hl_session`, HttpOnly, SameSite=Strict, 30 days, key derived from `APP_PASSWORD`), because iPhone Safari doesn't send Basic credentials on the WebSocket; without it the live feed (and with it the weather and sensor list) never arrives on iPhones.
- **Auth**: set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, valid one year) in the Railway variables. That uses your personal Claude subscription: fine for this private, single-user dashboard, but Anthropic doesn't allow offering subscription login in products for other people, so if the dashboard is ever shared, set `ANTHROPIC_API_KEY` instead (it takes precedence automatically). `ANALYST_MODEL` overrides the model.
- A question typically takes 30–90 s and 1–4 queries. Analyses stop if the browser disconnects or the server shuts down.

## Storage and retention

Measured: the lake grows ~400 MB/day before compaction, almost all `hfp_vp` (positions) and `hfp_event`.
- **Compaction** sorts each hour by vehicle and uses zstd level 9: about half the size (15.6 → 8.2 MB for a busy hour).
- **Retention** (`RETAIN` in `server/recorder/lake.js`, runs every 6 h): after 30 days `hfp_vp` is thinned to one fix per vehicle per 30 s, aircraft/ship/train positions to one per minute; after 90 days `hfp_event` keeps only arrivals/departures and traffic-light records. Everything else (weather, flights, incidents, news, events, …) is kept in full — it's tiny.
- Expected: ~6 GB for the first month, then roughly +1.5 GB/month → ~20 GB after a year (≈ $3/month of Railway volume at $0.15/GB).
- `npm run lake:pull` mirrors only the last 14 days (`-- --days 30`, `-- --days all`), so the laptop copy stays bounded.

## Phones (`public/mobile.js`, `body.m` rules at the end of `public/style.css`)

Below 760 px the page becomes a phone app: full-screen map, a slim top bar (name, live dot), and a bottom tab bar — **Map · Layers · Alerts · Ask · More** (More: time machine, overview, history explorer, radio, vision modes). Every panel (layers, details card, Ask, cameras/video, history explorer) is a bottom sheet; only one is in front at a time. Drag the handle up for a taller sheet, down to shrink or close, or tap it to toggle. Tapping anything on the map brings its card up. The Alerts tab shows a red count when incidents are active. Phones get a wider portrait opening view, lighter terrain detail and a smaller 3D-model budget (50 vehicles instead of 160); building detail stays the same, since coarser settings never load the city at overview distance. Inputs use 16 px text so iOS doesn't zoom, and the layout respects the notch and home-bar safe areas. Desktop is unchanged.

## History explorer

Use **Explore history** in the panel. It hides the live layers and draws **H3 columns** for one local day:
- **Colour** is the metric.
  - Speed and dwell use a sequential blue ramp.
  - Delay and slowdown use diverging blue ↔ grey ↔ red, with red always meaning worse.
- **Height** is activity: fixes, visits, requests or vehicles/h, on a fixed scale for the day; the air-quality metrics use a constant height.

You can scrub or play the day in 15-, 30- or 60-minute buckets.

Below the slider:
- **City-wide line chart:** the same metric for the whole city through the day.
- **Precipitation chart:** rainfall per hour, as its own chart rather than a second axis.
- **Ferry arrival markers:** each one shows the passenger count.

Click a column for its values.

| Metric | Value (colour) | Height |
|---|---|---|
| Bus / tram speed | mean km/h while moving (> 0.5 m/s) | position fixes |
| Bus / tram delay | median minutes late (HFP `dl`, sign flipped) | position fixes |
| Stop dwell time | median s between arrive and depart at a stop | stop visits |
| Traffic-light priority | median km/h at the moment of the request | requests |
| Bus slowdown vs typical | (typical − today) / σ for the same cell and hour over the last 28 days; needs ≥ 3 other days | position fixes |
| Road traffic volume | mean vehicles/h per counter station, both directions summed (Digitraffic TMS 5-min counts) | vehicles/h |
| Road traffic speed | mean km/h per counter station, both directions (sliding 5-min mean speed) | vehicles/h where the station counts vehicles, else minimum |
| Air quality: NO₂ | hourly mean µg/m³ per FMI station; city-wide line = mean across stations; 1 h buckets only | hourly readings (constant) |
| Air quality: PM2.5 | hourly mean µg/m³ per FMI station; city-wide line = mean across stations; 1 h buckets only | hourly readings (constant) |

The API is `server/analysis.js` (`/api/analysis/{meta,dates,day,context}`). It reads the lake with DuckDB, folder-pruned by date, and caches results: 5 min for today, 24 h for past days. Locally it reads `data/lake-railway` when present; `ANALYSIS_LAKE=…` overrides that.

## Next ideas

- Route shapes, stops and city bikes from Digitransit GraphQL (free key: portal-api.digitransit.fi)
- FMI radar overlay and observations (`opendata.fmi.fi/wfs`)
- Snow and rain particles driven by `weather_code`
- Use GTFS `stop_times` to match the exact trip (by HFP `start`) instead of nearest shape variant
- Delta updates instead of full snapshots once the vehicle count grows
- Events in the History explorer (pins at their start time; slowdown around venues before/after)
- Store an hourly camera photo per view for the history view (~1.5 GB/day at full size; needs thumbnails)
- Backfill: Digitraffic train history by date, FMI observation history
- Compare two days side by side; weekday-vs-weekend baselines once there are weeks of data
- More explorer metrics: bunching (headway CV)
- Live city-bike counts: get a free Digitransit key and set `DIGITRANSIT_KEY`
- Replace the Esri dev basemap with a licensed or self-hosted one before deploying

## Contributing and licence

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Security problems: GitHub's private vulnerability reporting, not a public issue.

Copyright © 2026 Azarox Oy, Helsinki.

LivEye is licensed under the [GNU Affero General Public License v3.0](LICENSE): you may use, change and share it, and if you run a modified version as a network service you must offer its source to its users. The data each source provides keeps its own licence and attribution (see the in-app help).
