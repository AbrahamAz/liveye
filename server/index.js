import express from 'express';
import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { authEnabled, authorized, basicAuth } from './auth.js';
import { BROADCAST_MS, LAKE_DIR, PORT, RECORD } from './config.js';
import { analysisRoutes } from './analysis.js';
import { replayRoutes } from './replay.js';
import { ghosts, startGhosts } from './ghosts.js';
import { analystEnabled, ask, latestBriefing, makeBriefing, startBriefings } from './analyst.js';
import { gtfs, loadGtfs, shapeForClient } from './gtfs.js';
import { cameras, events, liveCams, startPois } from './pois.js';
import { flightRoute } from './flights.js';
import { finavia, finaviaFor, startFinavia } from './finavia.js';
import { intel, startIntel } from './intel.js';
import { city, startCity, undergroundTile } from './city.js';
import { places, startPlaces } from './places.js';
import { extrasRoutes, startExtras } from './extras.js';
import { floodRoutes, startFlood } from './flood.js';
import { snowRoutes } from './snow.js';
import { path as graphPath, search as graphSearch, startGraph, stats as graphStats } from './graph.js';
import { startUrban, urban } from './urban.js';
import { news, startNews } from './news.js';
import { demoIncident, incidents, startIncidents } from './incidents.js';
import { departures, startTimetable, stopsForClient, tripForVehicle } from './timetable.js';
import { startRecorder } from './recorder/index.js';
import { snapshot, startHfp, startPollers, state } from './sources.js';
import { CITY, IS_HELSINKI, publicCity } from './cities.js';
import { startTallinn, tallinnRoutes } from './tallinn.js';
import { buildingRoutes, startOsmBuildings } from './osm.js';
import { startTransitous, transitousDepartures, transitousShape, transitousStops, transitousTrip } from './transitous.js';
const TRANSITOUS = CITY.transit === 'transitous';

const app = express();
app.use(basicAuth);
// index.html carries the city: window.CITY for the browser, and for cities other than Helsinki only the
// modules that have data there (the rest are Helsinki/HSL-specific).
const CITY_MODULES = ['app.js', 'layers-ui.js', 'places.js', 'extras.js', 'analysis.js', 'transit.js', 'intel.js', 'buildings.js', 'tallinn.js', 'replay.js', 'ask.js', 'mobile.js', 'realism.js', 'hud.js', 'help.js', 'flood.js', 'snow.js'];
const PUBLIC_CITY = publicCity(CITY);
const indexHtml = (() => {
  let h = readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  h = h.replace(/<title>[^<]*<\/title>/, `<title>LivEye · ${CITY.name}</title>`);
  h = h.replace('<link rel="stylesheet" href="style.css" />', `<link rel="stylesheet" href="style.css" />\n  <script>window.CITY = ${JSON.stringify(PUBLIC_CITY)};</script>`);
  if (IS_HELSINKI) return h;
  h = h.replace(/<script type="module" src="([\w-]+\.js)"><\/script>\n?/g, (m, f) => (CITY_MODULES.includes(f) ? m : ''))
    .replace('<script type="module" src="mobile.js">', `${CITY.tileset ? '' : '<script type="module" src="buildings.js"></script>\n'}${CITY.id === 'tallinn' ? '  <script type="module" src="tallinn.js"></script>\n' : ''}  <script type="module" src="extras.js"></script>\n  <script type="module" src="mobile.js">`)
    .replace('<b>HEL</b>', `<b>${CITY.code}</b>`)
    .replace('<dt>Helsinki</dt>', `<dt>${CITY.name}</dt>`).replace(/of Helsinki"/g, `of ${CITY.name}"`)
    .replace(/<section id="radio">[\s\S]*?<\/section>/, '')
    .replace(/<footer>[\s\S]*?<\/footer>/, `<footer>Sources: ${CITY.footer}. <a href="#" id="sources-more">All sources ›</a></footer>`)
    .replace('>Ask Helsinki</button>', `>Ask ${CITY.name}</button>`).replace('<h1>Ask <span>Helsinki</span></h1>', `<h1>Ask <span>${CITY.name}</span></h1>`)
    .replace(/<div id="ask-chips">[\s\S]*?<\/div>/, `<div id="ask-chips">
      <button>What's happening in ${CITY.name} right now?</button>
      <button>Where are trams and buses slowest today, and at what hours?</button>
      <button>How many vehicles are in service through the day, by mode?</button>
      <button>Did the weather affect bus speeds today?</button>
      <button>Which ships came and went today?</button>
      <button>What would flood if the water rose 1 m?</button>
    </div>`).replace('Ask about transit, traffic, flights, ferries, weather…', 'Ask about transit, ships, aircraft, weather…')
    .replace('aria-label="Jump to a time (Helsinki)"', `aria-label="Jump to a time (${CITY.name})"`)
    .replace(/<div><dt>Alerts<\/dt>[\s\S]*?<\/div>\n/, '');
  return h;
})();
app.get(['/', '/index.html'], (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(indexHtml));
// non-Helsinki cities: their own feeds (Tallinn) or Transitous transit; buildings from ETAK or OSM
let buildingStore = null;
if (CITY.id === 'tallinn') buildingStore = tallinnRoutes(app);
else if (!IS_HELSINKI && !CITY.tileset) buildingStore = startOsmBuildings(CITY); // 3D Tiles cities load theirs in the browser
if (buildingStore) buildingRoutes(app, buildingStore);
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
analysisRoutes(app);
replayRoutes(app);
app.get('/api/snapshot', (_req, res) => res.json(snapshot()));
app.get('/api/status', (_req, res) =>
  res.json(IS_HELSINKI ? { ...state.status, gtfs: { ok: gtfs.ready, shapes: gtfs.shapes.length, error: gtfs.error } } : state.status));
app.get('/api/cameras', (_req, res) => res.json({ stations: cameras.stations }));
app.get('/api/events', (_req, res) => res.json(events));
app.get('/api/livecams', (_req, res) => res.json(liveCams));
// stops, trips, departures and shapes: HSL's GTFS timetable in Helsinki, the Transitous API in Transitous cities
app.get('/api/stops', (_req, res) => { const s = TRANSITOUS ? transitousStops() : stopsForClient(); s ? res.json(s) : res.status(503).json({ error: 'timetable loading' }); });
app.get('/api/trip', async (req, res) => res.json(TRANSITOUS ? await transitousTrip(String(req.query.v ?? '')) : tripForVehicle(String(req.query.v ?? ''))));
app.get('/api/satellites', (_req, res) => res.json(intel.satellites));
app.get('/api/heritage', (_req, res) => res.json(intel.heritage));
app.get('/api/lightning', (_req, res) => res.json(intel.lightning));
app.get('/api/wildlife', (_req, res) => res.json(intel.wildlife));
app.get('/api/works', (_req, res) => res.json(city.works));
app.get('/api/underground', (_req, res) => res.json(city.underground));
app.get('/api/urban/:key', (req, res) => {
  const d = Object.hasOwn(urban, req.params.key) ? urban[req.params.key] : null;
  if (!d) return res.status(404).end();
  const { statsMap, ...out } = d; // internal
  res.json(out);
});
extrasRoutes(app);
floodRoutes(app); // /api/flood…
snowRoutes(app); // /api/snow
app.get('/api/graph', (req, res) => res.json(req.query.from ? graphPath(String(req.query.from), String(req.query.to ?? '')) : req.query.q ? graphSearch(String(req.query.q)) : graphStats()));
app.get('/api/places/:layer', (req, res) => res.json({ at: places.at, list: places.layers[req.params.layer] ?? [] }));
app.get('/api/ugplan', async (req, res) => {
  try { res.type('png').set('Cache-Control', 'private, max-age=86400').send(await undergroundTile(req.query)); }
  catch (e) { res.status(/^400 /.test(e.message) ? 400 : 502).end(); }
});
app.get('/api/airq/stations', (_req, res) => res.json(city.airStations));
app.get('/api/airq/grid', (_req, res) => res.json(city.airGrid?.meta ?? null));
app.get('/api/airq/grid.png', (_req, res) => (city.airGrid ? res.type('png').set('Cache-Control', 'private, max-age=1800').send(city.airGrid.png) : res.status(503).end()));
app.get('/api/news', (_req, res) => res.json(news.items));
app.get('/api/ghosts', (_req, res) => res.json(ghosts));
// Sea area (HSY regional map via the City of Helsinki WFS): the client paints it into a
// mask so the animated sea surface stops exactly at the shore. Fetched once a day.
const SEA_WFS = 'https://kartta.hel.fi/ws/geoserver/avoindata/wfs?service=WFS&version=2.0.0&request=GetFeature' +
  '&typeNames=avoindata:Seutukartta_maankaytto_merialue&outputFormat=application/json&srsName=EPSG:4326';
let sea = { at: 0, body: null };
app.get('/api/sea', async (_req, res) => {
  try {
    if (!sea.body || Date.now() - sea.at > 24 * 3600e3) {
      const r = await fetch(SEA_WFS, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`sea WFS ${r.status}`);
      const gj = await r.json();
      const round = (c) => (typeof c[0] === 'number' ? [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5] : c.map(round));
      // [polygon][ring][[lon, lat]…] — outer ring first, then holes (islands)
      const polys = gj.features.flatMap((f) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)).map(round);
      sea = { at: Date.now(), body: JSON.stringify({ polys }) };
    }
    res.type('json').set('Cache-Control', 'public, max-age=86400').send(sea.body);
  } catch (e) {
    res.status(502).json({ error: String(e.message ?? e) });
  }
});
// Ask Helsinki: streamed as server-sent events (tool steps, then the answer)
app.post('/api/ask', express.json({ limit: '16kb' }), async (req, res) => {
  const question = String(req.body?.question ?? '').trim().slice(0, 2000);
  if (!question) return res.status(400).json({ error: 'Ask a question' });
  if (!analystEnabled()) return res.status(503).json({ error: 'Ask Helsinki is not configured yet (CLAUDE_CODE_OAUTH_TOKEN missing).' });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  const gone = new AbortController(); // the browser closed the request: stop the analysis
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  try {
    const r = await ask(question, { session: req.body?.session || undefined, onEvent: (e) => send(e.type, e), signal: gone.signal });
    send('answer', r);
  } catch (e) { send('error', { error: e.message }); }
  finally { clearInterval(ping); res.end(); }
});
app.get('/api/briefing', (_req, res) => res.json({ enabled: analystEnabled(), briefing: latestBriefing() }));
app.post('/api/briefing', async (_req, res) => {
  if (!analystEnabled()) return res.status(503).json({ error: 'Ask Helsinki is not configured yet.' });
  try { res.json({ briefing: await makeBriefing() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
if (process.env.NODE_ENV !== 'production') app.get('/api/incidents/demo', (req, res) => res.json(demoIncident(Number(req.query.lat ?? 60.1789), Number(req.query.lon ?? 24.9507))));
app.get('/api/incidents', (_req, res) => res.json({ active: incidents.list, cleared: incidents.cleared ?? [], baselineAt: incidents.baselineAt, baselineCells: incidents.baselineCells }));
app.get('/api/flight', async (req, res) => {
  const cs = String(req.query.cs ?? '');
  res.json({ ...(await flightRoute(cs)), finavia: finaviaFor(cs) });
});
app.get('/api/airport', (req, res) => { // HEL board: ?dir=arr|dep
  const dir = req.query.dir === 'arr' ? 'arr' : 'dep';
  res.json({ enabled: finavia.enabled, at: finavia.at, flights: finavia.flights.filter((f) => f.dir === dir) });
});
app.get('/api/departures', async (req, res) => res.json(TRANSITOUS ? await transitousDepartures(String(req.query.stop ?? '')) : departures(String(req.query.stop ?? ''))));
app.get('/api/shape/:idx', (req, res) => {
  const s = (TRANSITOUS ? transitousShape : shapeForClient)(Number(req.params.idx));
  s ? res.json(s) : res.sendStatus(404);
});

const server = createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/live',
  verifyClient: ({ req }) => authorized(req), // browsers resend Basic credentials on same-origin WS
});

let lake = null;
if (RECORD) lake = await startRecorder();
app.get('/api/lake', (_req, res) => res.json(lake ? { ...lake.stats, _inflight: lake.current } : { disabled: true }));
if (lake) setInterval(() => {
  const c = lake.current;
  if (c && Date.now() - Date.parse(c.since) > 90_000) console.error('[lake] statement running >90 s:', JSON.stringify(c));
}, 30_000);

/* ---- Lake file access (for `npm run lake:pull`) ---- */
const LAKE_ROOT = resolve(LAKE_DIR);
function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== '_tmp') yield* walk(p); } else if (e.name.endsWith('.parquet')) yield p;
  }
}
app.get('/api/lake/files', (_req, res) => {
  const files = [];
  try {
    for (const p of walk(LAKE_ROOT)) {
      const st = statSync(p);
      files.push({ path: relative(LAKE_ROOT, p).split(sep).join('/'), size: st.size, mtime: st.mtimeMs });
    }
  } catch { /* lake not created yet */ }
  res.json({ files });
});
app.get('/api/lake/file', (req, res) => {
  const rel = String(req.query.path ?? '');
  const abs = resolve(LAKE_ROOT, rel);
  if (!rel.endsWith('.parquet') || !abs.startsWith(LAKE_ROOT + sep)) return res.sendStatus(400);
  try { statSync(abs); } catch { return res.sendStatus(404); }
  res.type('application/octet-stream');
  createReadStream(abs).pipe(res);
});

startPollers();
startIntel();
if (IS_HELSINKI) {
  loadGtfs(); // async; vehicles use raw GPS until route shapes are ready
  startHfp();
  startPois();
  startTimetable();
  startCity();
  startPlaces();
  startUrban();
  startFinavia();
  startNews();
  startIncidents();
  startGhosts();
  startBriefings();
} else {
  if (CITY.id === 'tallinn') startTallinn();
  if (CITY.transit === 'transitous') startTransitous(CITY);
  startExtras(CITY); // OSM places, shared mobility, disruptions, modelled air quality
  startBriefings();
}
startGraph(); // knowledge graph for Ask (server/graph.js)
startFlood(); // flood scenarios: sea / lake level and cloudburst (server/flood.js)

// One serialized snapshot per tick, shared by every client.
setInterval(() => {
  if (wss.clients.size === 0) return;
  const msg = JSON.stringify(snapshot());
  for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(msg);
}, BROADCAST_MS);

server.listen(PORT, () =>
  console.log(`${CITY.name} Live 3D → http://localhost:${PORT}${authEnabled ? ' (basic auth on)' : ''}`));
