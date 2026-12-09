// Points of interest that change slowly: Fintraffic road weather cameras and
// City of Helsinki LinkedEvents. Served to the browser over REST, not the 1 s
// WebSocket broadcast.
import { getJSON, hooks, inBbox, mark, poll } from './sources.js';

const DT = 'https://tie.digitraffic.fi/api/weathercam/v1';
const helsinkiDate = (t = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Helsinki' }).format(t); // YYYY-MM-DD

/* ---------- Road weather cameras ---------- */
// Still images (1280×720 JPEG), each preset re-shot every ~10 min. The browser
// loads them straight from weathercam.digitraffic.fi (public, no key).
export const cameras = { stations: [], loadedAt: 0 };

async function loadCameraStations() {
  const list = await getJSON(`${DT}/stations`);
  const inArea = list.features.filter((f) => {
    const [lon, lat] = f.geometry.coordinates;
    return inBbox(lat, lon) && f.properties.collectionStatus === 'GATHERING';
  });
  const out = [];
  for (const f of inArea) { // ~85 detail calls once a day; sequential to be polite
    try {
      const p = (await getJSON(`${DT}/stations/${f.id}`)).properties;
      const [lon, lat] = f.geometry.coordinates;
      out.push({
        id: f.id, lat, lon,
        name: p.names?.en ?? p.names?.fi ?? p.name,
        interval: p.collectionInterval,
        presets: p.presets.filter((x) => x.inCollection).map((x) => ({
          id: x.id, name: x.presentationName ?? x.id, url: x.imageUrl, t: null,
        })),
      });
    } catch (e) { console.warn('[cameras]', f.id, e.message); }
  }
  const prev = new Map(cameras.stations.flatMap((s) => s.presets.map((p) => [p.id, p.t])));
  for (const s of out) for (const p of s.presets) p.t = prev.get(p.id) ?? null;
  cameras.stations = out.filter((s) => s.presets.length);
  cameras.loadedAt = Date.now();
}

async function refreshCameraTimes() {
  if (Date.now() - cameras.loadedAt > 24 * 3600e3) await loadCameraStations();
  const d = await getJSON(`${DT}/stations/data`);
  const t = new Map(d.stations.flatMap((s) => s.presets.map((p) => [p.id, p.measuredTime])));
  for (const s of cameras.stations) for (const p of s.presets) p.t = t.get(p.id) ?? p.t;
  mark('cameras', true, cameras.stations.length);
}

/* ---------- City events (LinkedEvents) ---------- */
// Today's timed events (≤ 12 h long, with a location). Multi-week exhibitions
// and courses are dropped: they don't move crowds at a particular hour.
export const events = { date: null, list: [] };
const LE = 'https://api.hel.fi/linkedevents/v1/event/';
const pick = (o) => (o ? o.en ?? o.fi ?? o.sv ?? Object.values(o)[0] : null);

async function refreshEvents() {
  const today = helsinkiDate();
  let url = `${LE}?start=today&end=today&include=location&page_size=100`;
  const raw = [];
  for (let page = 0; url && page < 40; page++) {
    const j = await getJSON(url);
    raw.push(...j.data);
    url = j.meta.next;
  }
  const list = [];
  for (const e of raw) {
    const pos = e.location?.position?.coordinates;
    if (e.deleted || !e.start_time || !pos) continue;
    const [lon, lat] = pos;
    if (!inBbox(lat, lon)) continue;
    const start = Date.parse(e.start_time), end = e.end_time ? Date.parse(e.end_time) : null;
    if (helsinkiDate(start) !== today) continue;
    if (end != null && end - start > 12 * 3600e3) continue;
    const offer = e.offers?.[0];
    list.push({
      id: e.id, name: pick(e.name), lat, lon,
      place: pick(e.location.name), place_id: e.location.id,
      address: pick(e.location.street_address),
      start: e.start_time, end: e.end_time ?? null,
      status: e.event_status, free: offer?.is_free ?? null,
      url: pick(e.info_url) ?? pick(offer?.info_url) ?? null,
      capacity: e.maximum_attendee_capacity ?? null,
      publisher: e.publisher, keywords: (e.keywords ?? []).map((k) => k['@id']?.split('/').at(-2)).filter(Boolean),
      modified: e.last_modified_time,
    });
  }
  events.date = today;
  events.list = list.sort((a, b) => a.start.localeCompare(b.start));
  hooks.events?.(events.list);
  mark('events', true, list.length);
}

/* ---------- Live video (YouTube streams, embedded) ---------- */
// Third-party streams whose owners publish them for embedding. A stream's
// video id changes when it restarts, so the current id is looked up from the
// owner's YouTube channel ("streams" tab) by title. Positions are approximate:
// the owners don't publish exact camera locations.
const LIVE_CAMS = [
  { id: 'west-south', name: 'West Harbour, south', owner: 'Port of Helsinki', channel: 'UCuaFFNhZkcEg2JjEPvzjzzw', match: /west harbour - south/i, lat: 60.1476, lon: 24.9172, fallback: '6hPWq2IG08M' },
  { id: 'west-north', name: 'West Harbour, north', owner: 'Port of Helsinki', channel: 'UCuaFFNhZkcEg2JjEPvzjzzw', match: /west harbour - north/i, lat: 60.1512, lon: 24.9193, fallback: 'JnJhFYhIjFs' },
  { id: 'south-harbour', name: 'South Harbour', owner: 'Port of Helsinki', channel: 'UCuaFFNhZkcEg2JjEPvzjzzw', match: /south harbour/i, lat: 60.1665, lon: 24.9548, fallback: 'CvOB-Is_yYU' },
  { id: 'ek-view', name: 'View over Helsinki (Eteläranta)', owner: 'EK', channel: null, match: null, lat: 60.1652, lon: 24.9510, fallback: 'I-fAu5oh7qM', camstreamer: 'https://camstreamer.com/embed/4399d464c2f9d04/S-38604' },
];
export const liveCams = { list: LIVE_CAMS.map(({ match, channel, camstreamer, fallback, ...c }) => ({ ...c, video: fallback, live: null })) };

const YT_HEADERS = { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en' };
async function ytText(url) {
  const r = await fetch(url, { headers: YT_HEADERS, signal: AbortSignal.timeout(15_000), redirect: 'follow' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return { url: r.url, text: await r.text() };
}
async function ytVideoInfo(id) {
  const { text } = await ytText(`https://www.youtube.com/watch?v=${id}`);
  // From datacenter IPs YouTube may serve a consent / bot-check page without
  // player data: then live status is unknown (null), not "offline".
  const known = /"isLiveNow":(true|false)/.exec(text);
  return {
    id,
    title: /<title>([^<]*)/.exec(text)?.[1] ?? '',
    live: known ? known[1] === 'true' : null,
    embeddable: !/"playableInEmbed":false/.test(text),
  };
}
async function refreshLiveCams() {
  const infoByChannel = new Map();
  for (const cfg of LIVE_CAMS) {
    const out = liveCams.list.find((c) => c.id === cfg.id);
    try {
      let candidates = [];
      if (cfg.channel) {
        if (!infoByChannel.has(cfg.channel)) {
          const { text } = await ytText(`https://www.youtube.com/channel/${cfg.channel}/streams`);
          const ids = [...new Set([...text.matchAll(/"videoId":"([\w-]{11})"/g)].map((m) => m[1]))].slice(0, 12);
          const infos = [];
          for (const id of ids) infos.push(await ytVideoInfo(id));
          infoByChannel.set(cfg.channel, infos);
        }
        candidates = infoByChannel.get(cfg.channel).filter((v) => cfg.match.test(v.title));
      } else if (cfg.camstreamer) { // CamStreamer redirects its embed to the stream's current YouTube id
        const r = await fetch(cfg.camstreamer, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
        const id = /embed\/([\w-]{11})/.exec(r.headers.get('location') ?? '')?.[1];
        if (id) candidates = [await ytVideoInfo(id)];
      }
      // keep the last known id unless a better one is confirmed
      const best = candidates.find((v) => v.live && v.embeddable)
        ?? candidates.find((v) => v.embeddable && v.live === null && v.id === out.video)
        ?? candidates.find((v) => v.embeddable && v.live === false);
      if (best) { out.video = best.id; out.live = best.live; } else out.live = null;
    } catch (e) { console.warn('[livecams]', cfg.id, e.message); }
  }
  mark('liveCams', true, liveCams.list.filter((c) => c.live).length);
}

export function startPois() {
  poll('liveCams', 15 * 60_000, refreshLiveCams);
  poll('cameras', 60_000, refreshCameraTimes);
  poll('events', 30 * 60_000, refreshEvents);
}
