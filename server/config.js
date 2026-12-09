// Central config. Everything here is open data, no keys required.
export const PORT = Number(process.env.PORT ?? 3000);

import { CITY } from './cities.js';

// City region bbox used to filter national feeds (trains, ships); see server/cities.js.
export const BBOX = CITY.bbox;
export const CENTER = CITY.center;
export const AIRPORT = CITY.airport;

// Digitraffic asks clients to identify themselves.
export const DIGITRAFFIC_USER = process.env.DIGITRAFFIC_USER ?? 'helsinki-live-3d';

export const SOURCES = {
  hfp: 'wss://mqtt.hsl.fi:443/',
  // all in-service events: vp positions + stop/door/traffic-light events
  hfpTopic: '/hfp/v2/journey/ongoing/+/#',
  trains: 'https://rata.digitraffic.fi/api/v1/train-locations/latest',
  ships: `https://meri.digitraffic.fi/api/ais/v1/locations?latitude=${CENTER.lat}&longitude=${CENTER.lon}&radius=25`,
  shipMeta: 'https://meri.digitraffic.fi/api/ais/v1/vessels',
  // adsb.fi (Finnish community network, open data, ~1 req/s limit) first; adsb.lol as fallback
  planes: `https://opendata.adsb.fi/api/v2/lat/${AIRPORT.lat}/lon/${AIRPORT.lon}/dist/60`,
  military: 'https://opendata.adsb.fi/api/v2/mil',
  planesFallback: `https://api.adsb.lol/v2/point/${AIRPORT.lat}/${AIRPORT.lon}/60`,
  weather:
    `https://api.open-meteo.com/v1/forecast?latitude=${CENTER.lat}&longitude=${CENTER.lon}` +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,' +
    'cloud_cover,wind_speed_10m,wind_direction_10m,is_day,' +
    // extra fields drive the 3D scene: rain/snow effects, haze, snow cover, clouds
    'rain,showers,snowfall,visibility,snow_depth,cloud_cover_low,wind_gusts_10m' +
    `&wind_speed_unit=ms&timezone=${encodeURIComponent(CITY.tz)}`,
};

// Poll intervals (ms)
export const POLL = {
  trains: 10_000,
  ships: 15_000,
  shipMeta: 60 * 60_000,
  planes: 10_000, // adsb.lol rate-limits aggressive pollers
  weather: 10 * 60_000,
};

export const BROADCAST_MS = 1000;

// Recorder (Parquet lake). RECORD=0 disables it.
// Every city records into its own lake: Helsinki at LAKE_DIR (data/lake, /data/lake on Railway), the
// others beside it as <LAKE_DIR>-<city> (e.g. /data/lake-tallinn).
export const RECORD = process.env.RECORD !== '0';
const BASE_LAKE = process.env.LAKE_DIR ?? 'data/lake';
export const LAKE_DIR = CITY.id === 'helsinki' ? BASE_LAKE : `${BASE_LAKE}-${CITY.id}`;
// Downloaded caches (buildings, satellite TLEs) beside the lake, so on Railway they live on the /data volume
// and survive redeploys: /data/cache (locally data/cache).
export const CACHE_DIR = process.env.CACHE_DIR ?? `${BASE_LAKE.replace(/\/[^/]*\/?$/, '') || '.'}/cache`;
export const LAKE_FLUSH_MS = Number(process.env.LAKE_FLUSH_MS ?? 5 * 60_000);
export const VP_SAMPLE_MS = 5000; // keep ≤1 position per vehicle per 5 s
export const HFP_STALE_MS = 60_000;
