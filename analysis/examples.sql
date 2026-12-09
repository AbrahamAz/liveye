-- What's in the lake
SELECT 'hfp_vp' AS dataset, count(*) AS rows, min(ts) AS first, max(ts) AS last FROM hfp_vp
UNION ALL SELECT 'hfp_event', count(*), min(ts), max(ts) FROM hfp_event
UNION ALL SELECT 'tms', count(*), min(ts), max(ts) FROM tms
UNION ALL SELECT 'road_weather', count(*), min(ts), max(ts) FROM road_weather
UNION ALL SELECT 'air_quality', count(*), min(ts), max(ts) FROM air_quality
UNION ALL SELECT 'traffic_msg', count(*), min(ts), max(ts) FROM traffic_msg
UNION ALL SELECT 'port_call', count(*), min(ts), max(ts) FROM port_call
UNION ALL SELECT 'ship_pos', count(*), min(ts), max(ts) FROM ship_pos
UNION ALL SELECT 'aircraft_pos', count(*), min(ts), max(ts) FROM aircraft_pos;

-- H1 base cube: speed + delay per H3 cell per 15 min (the grid everything joins on)
SELECT h3, time_bucket(INTERVAL 15 MINUTE, ts) AS t15, mode,
       count(*) AS fixes, round(avg(spd) * 3.6, 1) AS avg_kmh, median(dl) AS median_delay_s
FROM hfp_vp WHERE mode = 'bus' AND spd IS NOT NULL
GROUP BY ALL HAVING count(*) >= 10
ORDER BY avg_kmh LIMIT 15;

-- H1 delay vs weather (needs days of data to mean anything)
SELECT w.hour_utc, round(w.temp_c, 1) AS temp_c, w.precip_mm, w.weather_code,
       median(v.dl) AS median_delay_s, round(avg(v.spd) * 3.6, 1) AS avg_bus_kmh
FROM hfp_vp v JOIN weather_hourly w ON date_trunc('hour', v.ts) = w.hour_utc
WHERE v.mode = 'bus' GROUP BY ALL ORDER BY w.hour_utc;

-- H2 dwell time: stops where vehicles wait longest
SELECT stop, mode, count(*) AS visits, median(dwell_s) AS median_dwell_s, max(dwell_s) AS max_dwell_s,
       any_value(lat) AS lat, any_value(lon) AS lon
FROM stop_visit WHERE dwell_s BETWEEN 0 AND 600
GROUP BY ALL HAVING count(*) >= 3 ORDER BY median_dwell_s DESC LIMIT 15;

-- H2 bunching: departures on the same route+direction from the same stop, gap to previous vehicle
WITH dep AS (
  SELECT route_id, desi, dir, stop, departed,
         date_diff('second', lag(departed) OVER (PARTITION BY route_id, dir, stop ORDER BY departed), departed) AS headway_s
  FROM stop_visit WHERE departed IS NOT NULL
)
SELECT desi, dir, count(*) AS departures, median(headway_s) AS median_headway_s,
       round(stddev(headway_s) / nullif(avg(headway_s), 0), 2) AS headway_cv,
       count(*) FILTER (headway_s < 60) AS bunched_under_1min
FROM dep WHERE headway_s IS NOT NULL
GROUP BY ALL HAVING count(*) >= 5 ORDER BY headway_cv DESC LIMIT 15;

-- H3 traffic-light priority: requests per junction, and whether the junction reports back.
-- Observed: only Helsinki junctions (id < 1000) answer reliably (Espoo ~13 %, Vantaa ~2 %),
-- and answers are only ever ACK, so "granted %" is meaningless. Measure the effect instead:
-- speed of the same vehicle in the 60 s after the request vs the city-wide median.
WITH after AS (
  SELECT t.junction, t.ts, t.tlp_decision IS NOT NULL AS answered,
         avg(v.spd) * 3.6 AS kmh_after
  FROM tlp t JOIN hfp_vp v
    ON v.oper = t.oper AND v.veh = t.veh AND v.ts BETWEEN t.ts AND t.ts + INTERVAL 60 SECOND
  GROUP BY ALL
)
SELECT junction, count(*) AS requests, round(100.0 * avg(answered::INT), 0) AS answered_pct,
       round(median(kmh_after), 1) AS median_kmh_next_60s
FROM after WHERE junction IS NOT NULL
GROUP BY ALL HAVING count(*) >= 5 ORDER BY median_kmh_next_60s LIMIT 15;

-- H4 ferries: recent/next arrivals in Helsinki with passenger counts
SELECT vessel, port_area, berth, coalesce(ata, eta) AS arrival, ata IS NOT NULL AS arrived, passengers
FROM port_call WHERE coalesce(ata, eta) BETWEEN now() - INTERVAL 12 HOUR AND now() + INTERVAL 12 HOUR
ORDER BY arrival;

-- Road traffic: busiest counters right now (vehicles/h, 5-min window)
SELECT station, sensor, max(ts) AS window_start, arg_max(value, ts) AS vehicles_per_h, any_value(h3) AS h3
FROM tms WHERE sensor LIKE 'OHITUKSET_%'
GROUP BY ALL ORDER BY vehicles_per_h DESC LIMIT 10;
