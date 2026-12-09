-- Views over the Parquet lake (data/lake). Load first in any DuckDB session:
--   node analysis/sql.mjs "<query>"            (loads this file automatically)
--   duckdb  →  .read analysis/views.sql        (if you have the CLI)
--
-- All timestamps are UTC. h3 = H3 resolution 9 (~0.1 km²) as a hex string;
-- with the DuckDB h3 extension, h3_cell_to_parent(h3_string_to_h3(h3), 7) rolls up.
-- Feeds that are polled as overlapping snapshots are de-duplicated here,
-- because the recorder's dedupe memory resets on restart.
SET TimeZone = 'UTC';

-- lake_dir is set by analysis/sql.mjs (LAKE env, default data/lake-railway); set it yourself in the CLI:
--   SET VARIABLE lake_dir = 'data/lake-railway';
CREATE OR REPLACE MACRO lake(name) AS TABLE
  SELECT * EXCLUDE (date, hour)
  FROM read_parquet(getvariable('lake_dir') || '/' || name || '/**/*.parquet', hive_partitioning = true, union_by_name = true);

-- Append-only streams (no duplicates by construction)
CREATE OR REPLACE VIEW hfp_vp       AS SELECT * FROM lake('hfp_vp');
CREATE OR REPLACE VIEW hfp_event    AS SELECT * FROM lake('hfp_event');
CREATE OR REPLACE VIEW vehicle_pos  AS SELECT * FROM lake('vehicle_pos');
CREATE OR REPLACE VIEW train_pos    AS SELECT * FROM lake('train_pos');
CREATE OR REPLACE VIEW aircraft_pos AS SELECT * FROM lake('aircraft_pos');

-- Snapshot feeds → one row per natural key
CREATE OR REPLACE VIEW ship_pos     AS SELECT DISTINCT ON (mmsi, ts) * FROM lake('ship_pos');
CREATE OR REPLACE VIEW weather      AS SELECT DISTINCT ON (obs_local) * FROM lake('weather');
CREATE OR REPLACE VIEW tms          AS SELECT DISTINCT ON (station_id, sensor, ts) * FROM lake('tms');
CREATE OR REPLACE VIEW road_weather AS SELECT DISTINCT ON (station_id, sensor, ts) * FROM lake('road_weather');
CREATE OR REPLACE VIEW traffic_msg  AS SELECT DISTINCT ON (situation_id, version) * FROM lake('traffic_msg');
CREATE OR REPLACE VIEW air_quality  AS SELECT DISTINCT ON (lat, lon, param, ts) * FROM lake('air_quality');
CREATE OR REPLACE VIEW port_call    AS SELECT DISTINCT ON (port_call_id, ts, berth) * FROM lake('port_call');
-- Append-only (each story / strike / incident update once by construction)
CREATE OR REPLACE VIEW incident     AS SELECT * FROM lake('incident');
CREATE OR REPLACE VIEW missing_trip AS SELECT DISTINCT ON (trip_id) * FROM lake('missing_trip');
CREATE OR REPLACE VIEW news         AS SELECT DISTINCT ON (link) * FROM lake('news');
CREATE OR REPLACE VIEW lightning    AS SELECT DISTINCT ON (ts, lat, lon) * FROM lake('lightning');
-- latest known version of each flight (Finavia HEL)
CREATE OR REPLACE VIEW flight_hel   AS SELECT * FROM lake('flight_hel') QUALIFY row_number() OVER (PARTITION BY dir, flight, sched ORDER BY ts DESC) = 1;
-- latest version of each event (an event can be edited / rescheduled / cancelled)
CREATE OR REPLACE VIEW city_event   AS SELECT * FROM lake('city_event') QUALIFY row_number() OVER (PARTITION BY event_id ORDER BY modified DESC) = 1;
-- City permits (digs / sites / traffic arrangements): latest snapshot of each permit per Helsinki day
CREATE OR REPLACE VIEW city_work    AS SELECT * FROM lake('city_work') QUALIFY row_number() OVER (PARTITION BY work_id, day ORDER BY ts DESC) = 1;

-- Hourly city weather (Open-Meteo reports local time; convert to UTC hour)
CREATE OR REPLACE VIEW weather_hourly AS
SELECT date_trunc('hour', (obs_local::TIMESTAMP AT TIME ZONE coalesce(getvariable('city_tz'), 'Europe/Helsinki'))) AS hour_utc,
       avg(temp_c) AS temp_c, sum(precip_mm) / 4 AS precip_mm, max(weather_code) AS weather_code,
       avg(wind_ms) AS wind_ms
FROM weather GROUP BY ALL;

-- Stop visits: one row per vehicle per stop per journey, with dwell time
CREATE OR REPLACE VIEW stop_visit AS
SELECT oday, route_id, desi, dir, start, oper, veh, mode, stop,
       min(ts) FILTER (event IN ('arr', 'ars')) AS arrived,
       max(ts) FILTER (event IN ('dep', 'pde')) AS departed,
       date_diff('second', arrived, departed) AS dwell_s,
       any_value(dl) AS delay_s, any_value(h3) AS h3, any_value(lat) AS lat, any_value(lon) AS lon
FROM hfp_event
WHERE event IN ('arr', 'ars', 'dep', 'pde') AND stop IS NOT NULL
GROUP BY ALL;

-- Traffic-light priority: each request with the junction's answer
CREATE OR REPLACE VIEW tlp AS
SELECT r.ts, r.oday, r.mode, r.route_id, r.desi, r.dir, r.oper, r.veh, r.sid AS junction,
       r.signal_group_id, r.tlp_request_type, r.tlp_priority_level, r.spd, r.dl, r.h3, r.lat, r.lon,
       a.tlp_decision, date_diff('millisecond', r.ts, a.ts) AS answer_ms
FROM hfp_event r
LEFT JOIN hfp_event a
  ON a.event = 'tla' AND a.oper = r.oper AND a.veh = r.veh AND a.tlp_request_id = r.tlp_request_id
 AND a.ts BETWEEN r.ts AND r.ts + INTERVAL 2 MINUTE
WHERE r.event = 'tlr';
