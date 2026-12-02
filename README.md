# NYC subway live map

This local demo and collector covers subway routes 1, 2, 3, 4, 5, and 7. It reads the current combined numbered subway feed, saves route-specific predictions and observations, and shows trains on mapped route geometry over a street map.

## Run it

Requires Node.js 22.5 or newer. From this folder, run:

```sh
npm start
```

Then open <http://127.0.0.1:4173>. Keep the terminal process running; it collects in the background even if the browser page is closed. Collection pauses if the computer sleeps or the process stops, then resumes when it runs again. The map tiles come from OpenStreetMap and need an internet connection. This demo uses the street-map style without a Google Maps API key.

## What the MTA link contains

The endpoint `https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs` returns a binary Protocol Buffers GTFS-Realtime message. The current feed includes routes 1–7; the server keeps routes 1, 2, 3, 4, 5, and 7, treating express 7X trips as route 7. This is not a web page or CSV file, so a browser may display unreadable bytes or download it. See the [MTA subway GTFS-Realtime reference](https://www.mta.info/document/134521#page=1) for field meanings.

For a one-time raw download, use:

```sh
curl -L 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs' -o subway-realtime.pb
```

The `.pb` file needs a GTFS-Realtime protobuf schema and a decoder to inspect. The MTA currently says accounts and API keys are not required for its real-time feeds; the feeds are subject to the MTA developer terms. See [MTA Developer Resources](https://api.mta.info/) and [terms and conditions](https://www.mta.info/developers/terms-and-conditions).

## Demo limits

- The subway feed does not supply GPS latitude/longitude. MTA documents its `position` field as unused; this demo anchors a marker to the train's reported station or the first stop in its trip update. That is a station-based location estimate, not a precise position between stations.
- The collector samples the MTA feed every 30 seconds and pushes each saved update into the open map without a page reload.
- Station coordinates come from the MTA static subway GTFS feed. Route lines use the denser [MTA Subway Service Lines GeoJSON](https://data.ny.gov/d/s692-irgq), which maps subway service corridors geographically.
- To rebuild route data with a new GTFS download and GeoJSON file, run `node build-route-data.js <extracted-gtfs-folder> [output-file] <service-lines.geojson>`. If the GeoJSON argument is omitted, the builder falls back to the GTFS route shapes.
- The MTA subway diagram at [mta.info/map/36946](https://www.mta.info/map/36946) is a schematic: it prioritizes readable route relationships over precise street geography. This app uses a street map, so station spacing and track bends will look different even where the routes are correct.
- The route geometry represents regular service corridors. Live or scheduled short-turn trips may use less common branches that are not included in the regular service-line geometry; the train marker still appears at its reported station.

## Local history collector

The server polls the combined MTA feed every 30 seconds, saves each new feed version, and retains the latest seven days. The database is `data/mta-history.sqlite` and is ignored by Git. New snapshots keep a gzip-compressed representation of routes 1, 2, 3, 4, 5, and 7 rather than archiving the full MTA protobuf feed. If an ETA is unchanged across several feed versions, it stores one forecast interval with first-seen/last-seen times and an observation count instead of repeating the same value in every row. Earlier snapshots are preserved and expire under the same one-week retention rule.

For each route, trip, and stop, each saved predicted arrival can be compared with the inferred observed arrival. The signed prediction error is `observed arrival - predicted arrival`: positive means the train arrived later than that prediction; negative means earlier. The history summary endpoint groups prediction comparison, early/late, arrival, and dwell counts by route. Arrival and dwell events inferred from feed state changes carry an uncertainty flag because the data are sampled and do not expose exact GPS arrival times. This is not the same as comparison with the published timetable.

The collector creates history only from the time it starts. Existing route 1 history is retained; history for routes 2, 3, 4, 5, and 7 begins with the multi-route collector. For an at-a-glance local database summary, visit <http://127.0.0.1:4173/api/history-summary> while the server is running.

## Next analytics work

The collector stores prediction snapshots, estimates arrivals and dwell times from feed state transitions, and writes prediction-error rows when an arrival is observed. Any inferred arrival or dwell record is tagged uncertain with its reason. The map includes a compact seven-day summary; the JSON endpoint gives route-level totals.

If this collector later moves to AWS while preserving 30-second sampling, it needs a continuously running process; EventBridge Scheduler invokes with 60-second precision and cannot start a job every 30 seconds. A one-minute AWS schedule would mean changing the agreed sample interval.
