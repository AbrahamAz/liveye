// Callsign → usual route (airline, origin, destination) from adsbdb.com (free, no key).
// Cached per callsign; adsbdb asks for light use.
const cache = new Map(); // callsign → { at, data }
const TTL = 12 * 3600e3, MISS_TTL = 2 * 3600e3;
const ap = (a) => a && { iata: a.iata_code, icao: a.icao_code, name: a.name, city: a.municipality, country: a.country_name, lat: a.latitude, lon: a.longitude };

export async function flightRoute(cs) {
  cs = String(cs).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!cs) return { error: 'no callsign' };
  const hit = cache.get(cs);
  if (hit && Date.now() - hit.at < (hit.data.origin ? TTL : MISS_TTL)) return hit.data;
  let data;
  try {
    const r = await fetch(`https://api.adsbdb.com/v0/callsign/${cs}`, { headers: { 'User-Agent': 'helsinki-live-3d' }, signal: AbortSignal.timeout(8000) });
    const j = r.ok ? await r.json() : null;
    const fr = j?.response?.flightroute;
    data = fr ? { callsign: cs, airline: fr.airline?.name ?? null, origin: ap(fr.origin), destination: ap(fr.destination) } : { callsign: cs };
  } catch (e) {
    return { callsign: cs, error: e.message }; // don't cache network errors
  }
  cache.set(cs, { at: Date.now(), data });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return data;
}
