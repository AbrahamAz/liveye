// Finavia flight data for Helsinki-Vantaa (HEL): scheduled / estimated / actual times,
// gate, stand, belt and status for today's arrivals and departures.
// Auth: `app_key` header (FINAVIA_KEY in .env / Railway variables). Responses are XML.
import { hooks, mark, poll } from './sources.js';

const KEY = process.env.FINAVIA_KEY;
const BASE = 'https://apigw.finavia.fi/flights/public/v0/flights';
export const finavia = { enabled: !!KEY, byCallsign: new Map(), byFlight: new Map(), at: null, flights: [] };

const tag = (xml, name) => { const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml); return m ? m[1].trim() || null : null; };
function parse(xml, dir) {
  const out = [];
  for (const m of xml.matchAll(/<flight>([\s\S]*?)<\/flight>/g)) {
    const f = m[1];
    const codeshares = [];
    for (let i = 1; i <= 8; i++) { const c = tag(f, `cflight_${i}`); if (c) codeshares.push(c); }
    out.push({
      dir, // 'arr' | 'dep'
      flight: tag(f, 'fltnr'), callsign: tag(f, 'callsign'), sdate: tag(f, 'sdate'),
      sched: tag(f, 'sdt'), est: tag(f, 'est_d'), act: tag(f, 'act_d'), block: tag(f, 'ablk_d'),
      other: tag(f, 'route_1'), otherName: tag(f, 'route_n_1'), via: tag(f, 'route_2'),
      gate: tag(f, 'gate'), stand: tag(f, 'park'), belt: tag(f, 'bltarea'), checkin: tag(f, 'chkarea'),
      status: tag(f, 'prt'), statusCode: tag(f, 'prm'), acType: tag(f, 'actype'), acReg: tag(f, 'acreg'), codeshares,
    });
  }
  return out;
}

async function refresh() {
  const headers = { app_key: KEY, Accept: 'application/xml' };
  const [arr, dep] = await Promise.all(['arr', 'dep'].map(async (d) => {
    const r = await fetch(`${BASE}/${d}/HEL`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`${r.status} finavia ${d}`);
    return parse(await r.text(), d);
  }));
  const flights = [...arr, ...dep];
  // one record per callsign / flight number: the one scheduled closest to now
  const pick = (map, key, f) => {
    if (!key) return;
    const cur = map.get(key), d = (x) => Math.abs(Date.parse(x.sched) - Date.now());
    if (!cur || d(f) < d(cur)) map.set(key, f);
  };
  const byCallsign = new Map(), byFlight = new Map();
  for (const f of flights) { pick(byCallsign, f.callsign, f); pick(byFlight, f.flight, f); }
  Object.assign(finavia, { flights, byCallsign, byFlight, at: new Date().toISOString() });
  hooks.finavia?.(flights);
  mark('finavia', true, flights.length);
}

export function finaviaFor(callsign) {
  if (!callsign) return null;
  const cs = String(callsign).toUpperCase().replace(/\s+/g, '');
  return finavia.byCallsign.get(cs) ?? finavia.byFlight.get(cs) ?? null;
}

export function startFinavia() {
  if (!KEY) { console.log('[finavia] FINAVIA_KEY not set — flight schedules disabled'); return; }
  poll('finavia', 2 * 60_000, refresh);
}
