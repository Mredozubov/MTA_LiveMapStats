const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { gzipSync, gunzipSync } = require('node:zlib');

const PORT = Number(process.env.PORT || 4173);
const ROOT = __dirname;
const FEED_URL = 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs';
const FEEDS = [
  { key: 'subway', url: FEED_URL, routes: new Set(['1','2','3','4','5','7']) },
];
const TRACKED_ROUTES = new Set(['1','2','3','4','5','7']);
const POLL_INTERVAL_MS = 30_000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'mta-history.sqlite');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA auto_vacuum = INCREMENTAL;
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS feed_snapshots (
    id INTEGER PRIMARY KEY,
    captured_at INTEGER NOT NULL,
    feed_timestamp INTEGER NOT NULL UNIQUE,
    raw_feed BLOB NOT NULL,
    raw_encoding TEXT NOT NULL DEFAULT 'gzip-route1-json',
    trains_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS forecast_versions (
    id INTEGER PRIMARY KEY,
    trip_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    direction INTEGER,
    assigned INTEGER,
    current_stop_id TEXT,
    current_status INTEGER,
    stop_id TEXT NOT NULL,
    predicted_arrival INTEGER,
    predicted_departure INTEGER,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    observations INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS forecast_lookup ON forecast_versions(trip_id, stop_id, first_seen_at);
  CREATE INDEX IF NOT EXISTS forecast_latest ON forecast_versions(trip_id, stop_id, last_seen_at);
  CREATE TABLE IF NOT EXISTS observed_arrivals (
    id INTEGER PRIMARY KEY,
    trip_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    stop_id TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    observed_from INTEGER,
    uncertain INTEGER NOT NULL DEFAULT 1,
    uncertainty_reason TEXT NOT NULL,
    UNIQUE (trip_id, stop_id, observed_at)
  );
  CREATE INDEX IF NOT EXISTS arrival_lookup ON observed_arrivals(trip_id, stop_id, observed_at);
  CREATE TABLE IF NOT EXISTS prediction_comparisons (
    forecast_version_id INTEGER NOT NULL REFERENCES forecast_versions(id) ON DELETE CASCADE,
    arrival_id INTEGER NOT NULL REFERENCES observed_arrivals(id) ON DELETE CASCADE,
    trip_id TEXT NOT NULL,
    stop_id TEXT NOT NULL,
    predicted_arrival INTEGER NOT NULL,
    observed_arrival INTEGER NOT NULL,
    error_seconds INTEGER NOT NULL,
    uncertain INTEGER NOT NULL,
    uncertainty_reason TEXT NOT NULL,
    PRIMARY KEY (forecast_version_id, arrival_id)
  );
  CREATE TABLE IF NOT EXISTS station_dwells (
    id INTEGER PRIMARY KEY,
    trip_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    stop_id TEXT NOT NULL,
    arrival_at INTEGER NOT NULL,
    departure_at INTEGER NOT NULL,
    dwell_seconds INTEGER NOT NULL,
    uncertain INTEGER NOT NULL DEFAULT 1,
    uncertainty_reason TEXT NOT NULL,
    UNIQUE (trip_id, stop_id, arrival_at, departure_at)
  );
  CREATE TABLE IF NOT EXISTS train_stop_state (
    trip_id TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    stop_id TEXT,
    current_status INTEGER,
    last_seen_at INTEGER NOT NULL,
    stopped_since INTEGER
  );
`);

const insertSnapshot = db.prepare('INSERT OR IGNORE INTO feed_snapshots(captured_at,feed_timestamp,raw_feed,raw_encoding,trains_json) VALUES(?,?,?,\'gzip-tracked-routes-json\',?)');
const latestForecast = db.prepare(`SELECT * FROM forecast_versions WHERE trip_id=? AND stop_id=? ORDER BY last_seen_at DESC LIMIT 1`);
const extendForecast = db.prepare('UPDATE forecast_versions SET last_seen_at=?,observations=observations+1 WHERE id=?');
const insertForecast = db.prepare(`INSERT INTO forecast_versions
  (trip_id,route_id,direction,assigned,current_stop_id,current_status,stop_id,predicted_arrival,predicted_departure,first_seen_at,last_seen_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
const readPreviousState = db.prepare('SELECT * FROM train_stop_state WHERE trip_id=?');
const saveState = db.prepare(`INSERT INTO train_stop_state(trip_id,route_id,stop_id,current_status,last_seen_at,stopped_since)
  VALUES(?,?,?,?,?,?) ON CONFLICT(trip_id) DO UPDATE SET route_id=excluded.route_id,stop_id=excluded.stop_id,current_status=excluded.current_status,last_seen_at=excluded.last_seen_at,stopped_since=excluded.stopped_since`);
const insertArrival = db.prepare(`INSERT OR IGNORE INTO observed_arrivals
  (trip_id,route_id,stop_id,observed_at,observed_from,uncertain,uncertainty_reason) VALUES(?,?,?,?,?,1,?)`);
const readArrival = db.prepare('SELECT id FROM observed_arrivals WHERE trip_id=? AND stop_id=? AND observed_at=?');
const predictionsForStop = db.prepare(`SELECT id,predicted_arrival FROM forecast_versions
  WHERE trip_id=? AND stop_id=? AND predicted_arrival IS NOT NULL AND first_seen_at<=?`);
const insertResult = db.prepare(`INSERT OR IGNORE INTO prediction_comparisons
  (forecast_version_id,arrival_id,trip_id,stop_id,predicted_arrival,observed_arrival,error_seconds,uncertain,uncertainty_reason)
  VALUES(?,?,?,?,?,?,?,?,?)`);

function readVarint(bytes, state) {
  let value = 0n;
  let shift = 0n;
  while (state.i < bytes.length) {
    const byte = bytes[state.i++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return Number(value);
    shift += 7n;
    if (shift > 70n) throw new Error('Invalid protobuf varint');
  }
  throw new Error('Unexpected end of protobuf varint');
}

function skipGroup(bytes, state, groupNumber) {
  while (state.i < bytes.length) {
    const tag = readVarint(bytes,state);
    const number = tag >>> 3;
    const wire = tag & 7;
    if (wire === 4) {
      if (number !== groupNumber) throw new Error('Mismatched protobuf group end');
      return;
    }
    if (wire === 0) readVarint(bytes,state);
    else if (wire === 1) state.i += 8;
    else if (wire === 2) state.i += readVarint(bytes,state);
    else if (wire === 3) skipGroup(bytes,state,number);
    else if (wire === 5) state.i += 4;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
    if (state.i > bytes.length) throw new Error('Invalid protobuf group length');
  }
  throw new Error('Unterminated protobuf group');
}

function fields(bytes) {
  const out = new Map();
  const state = { i: 0 };
  while (state.i < bytes.length) {
    const tag = readVarint(bytes, state);
    const number = tag >>> 3;
    const wire = tag & 7;
    let value;
    if (wire === 0) value = readVarint(bytes, state);
    else if (wire === 1) { value = bytes.slice(state.i, state.i + 8); state.i += 8; }
    else if (wire === 2) { const length = readVarint(bytes, state); value = bytes.slice(state.i, state.i + length); state.i += length; }
    else if (wire === 5) { value = bytes.slice(state.i, state.i + 4); state.i += 4; }
    else if (wire === 3) { skipGroup(bytes,state,number); continue; }
    else if (wire === 4) continue;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
    if (state.i > bytes.length) throw new Error('Invalid protobuf field length');
    if (!out.has(number)) out.set(number, []);
    out.get(number).push(value);
  }
  return out;
}

function str(value) { return value ? Buffer.from(value).toString('utf8') : ''; }
function first(map, field) { return map.get(field)?.[0]; }

function parseTrip(bytes) {
  const f = fields(bytes);
  const nyctBytes = first(f, 1001);
  const nyct = nyctBytes ? fields(nyctBytes) : new Map();
  return {
    id: str(first(f, 1)),
    route: str(first(f, 5)),
    direction: first(nyct, 3) ?? first(f, 6) ?? null,
    assigned: first(nyct, 2) ?? null,
  };
}

function parseStopTime(bytes) {
  const f = fields(bytes);
  const arrival = first(f, 2) ? fields(first(f, 2)) : new Map();
  const departure = first(f, 3) ? fields(first(f, 3)) : new Map();
  return {
    stopId: str(first(f, 4)),
    arrival: first(arrival, 2) ?? null,
    departure: first(departure, 2) ?? null,
  };
}

function parseFeed(bytes, acceptedRoutes = TRACKED_ROUTES) {
  const top = fields(bytes);
  const header = first(top, 1) ? fields(first(top, 1)) : new Map();
  const feedTimestamp = first(header, 3) ?? null;
  const trains = new Map();

  for (const entityBytes of top.get(2) || []) {
    const entity = fields(entityBytes);
    const vehicleBytes = first(entity, 4);
    const updateBytes = first(entity, 3);
    const vehicle = vehicleBytes ? fields(vehicleBytes) : null;
    const update = updateBytes ? fields(updateBytes) : null;
    const tripBytes = vehicle ? first(vehicle, 1) : update ? first(update, 1) : null;
    if (!tripBytes) continue;
    const trip = parseTrip(tripBytes);
    const route = trip.route === '7X' ? '7' : trip.route;
    if (!acceptedRoutes.has(route) || !trip.id) continue;

    const stopUpdates = update ? (update.get(2) || []).map(parseStopTime) : [];
    const vehicleStopId = vehicle ? str(first(vehicle, 7)) : '';
    const stopId = vehicleStopId || stopUpdates.find((item) => item.stopId)?.stopId || '';
    // NYCT's subway feed uses its documented legacy VehiclePosition layout:
    // current_status=4, timestamp=5, congestion_level=6, stop_id=7.
    const status = vehicle ? (first(vehicle, 4) ?? null) : null;
    const timestamp = vehicle ? (first(vehicle, 5) ?? null) : (update ? (first(update, 4) ?? null) : null);
    const existing = trains.get(trip.id) || {};
    trains.set(trip.id, {
      tripId: trip.id,
      route,
      direction: trip.direction,
      assigned: trip.assigned ?? existing.assigned ?? null,
      hasVehicle: Boolean(vehicle) || Boolean(existing.hasVehicle),
      stopId: vehicleStopId || existing.stopId || stopId,
      source: vehicleStopId ? 'vehicle stop' : stopId ? 'next stop prediction' : 'location unavailable',
      status: status ?? existing.status,
      feedTimestamp,
      trainTimestamp: timestamp ?? existing.trainTimestamp,
      stopUpdates: stopUpdates.length ? stopUpdates : existing.stopUpdates || [],
      nextStopId: stopUpdates[0]?.stopId || existing.nextStopId || '',
      terminalStopId: stopUpdates.at(-1)?.stopId || existing.terminalStopId || '',
      nextArrival: stopUpdates[0]?.arrival || null,
      nextDeparture: stopUpdates[0]?.departure || null,
    });
  }

  return { feedTimestamp, trains: [...trains.values()].filter((train) => train.assigned !== 0 && (train.assigned === 1 || train.hasVehicle)) };
}

function pruneOldHistory(nowSeconds) {
  const cutoff = nowSeconds - Math.floor(RETENTION_MS / 1000);
  db.prepare('DELETE FROM feed_snapshots WHERE captured_at < ?').run(cutoff);
  db.prepare('DELETE FROM forecast_versions WHERE last_seen_at < ?').run(cutoff);
  db.prepare('DELETE FROM observed_arrivals WHERE observed_at < ?').run(cutoff);
  db.prepare('DELETE FROM station_dwells WHERE departure_at < ?').run(cutoff);
  db.prepare('DELETE FROM train_stop_state WHERE last_seen_at < ?').run(cutoff);
  db.exec('PRAGMA incremental_vacuum(64); PRAGMA wal_checkpoint(PASSIVE);');
}

function recordArrival(train, stopId, observedAt, observedFrom, reason) {
  insertArrival.run(train.tripId, train.route, stopId, observedAt, observedFrom, reason);
  const event = readArrival.get(train.tripId, stopId, observedAt);
  if (!event) return;
  scoreArrival(event.id, train.tripId, stopId, observedAt, reason);
}

function scoreArrival(arrivalId, tripId, stopId, observedAt, reason) {
  for (const prediction of predictionsForStop.all(tripId, stopId, observedAt)) {
    const errorSeconds = observedAt - prediction.predicted_arrival;
    const detail = `${reason}; actual arrival is estimated from 30-second feed sampling`;
    insertResult.run(prediction.id, arrivalId, tripId, stopId, prediction.predicted_arrival, observedAt, errorSeconds, 1, detail);
  }
}

function saveForecastVersions(parsed, capturedAt) {
  for (const train of parsed.trains) {
    for (const stop of train.stopUpdates || []) {
      if (!stop.stopId || (stop.arrival == null && stop.departure == null)) continue;
      const previousForecast = latestForecast.get(train.tripId, stop.stopId);
      const isSameForecast = previousForecast
        && previousForecast.predicted_arrival === stop.arrival
        && previousForecast.predicted_departure === stop.departure
        && capturedAt - previousForecast.last_seen_at <= POLL_INTERVAL_MS / 1000 * 2;
      if (isSameForecast) {
        extendForecast.run(capturedAt, previousForecast.id);
      } else {
        insertForecast.run(train.tripId, train.route, train.direction, train.assigned,
          train.stopId || null, train.status ?? null, stop.stopId, stop.arrival, stop.departure, capturedAt, capturedAt);
      }
    }
  }
}

function saveTrainObservations(parsed, capturedAt) {
  saveForecastVersions(parsed, capturedAt);
  for (const train of parsed.trains) {
    if (!train.stopId || train.status == null) continue;
    const previous = readPreviousState.get(train.tripId);
    const nowStoppedHere = train.status === 1;
    const wasStoppedHere = previous?.current_status === 1 && previous.stop_id === train.stopId;
    const arrivalEstimate = previous?.last_seen_at != null
      ? Math.floor((previous.last_seen_at + capturedAt) / 2)
      : capturedAt;
    let stoppedSince = nowStoppedHere ? (wasStoppedHere ? previous.stopped_since : arrivalEstimate) : null;

    if (nowStoppedHere && !wasStoppedHere) {
      const reason = previous
        ? 'arrival inferred from the transition to STOPPED_AT; midpoint of the two 30-second samples used'
        : 'first observed stopped state after collector startup; exact arrival time unavailable';
      recordArrival(train, train.stopId, arrivalEstimate, previous?.last_seen_at ?? null, reason);
    }

    if (previous?.current_status === 1 && previous.stop_id && !wasStoppedHere && previous.stopped_since != null) {
      const departureEstimate = Math.floor((previous.last_seen_at + capturedAt) / 2);
      const reason = 'departure inferred from the transition out of STOPPED_AT; midpoint of the two 30-second samples used';
      const dwellSeconds = Math.max(0, departureEstimate - previous.stopped_since);
      db.prepare(`INSERT OR IGNORE INTO station_dwells
        (trip_id,route_id,stop_id,arrival_at,departure_at,dwell_seconds,uncertain,uncertainty_reason)
        VALUES(?,?,?,?,?,?,1,?)`).run(train.tripId, train.route, previous.stop_id,
          previous.stopped_since, departureEstimate, dwellSeconds, reason);
    }

    saveState.run(train.tripId, train.route, train.stopId, train.status, capturedAt, stoppedSince);
  }
}

function displaySnapshot(parsed) {
  return {
    feedTimestamp: parsed.feedTimestamp,
    feedTimestamps: parsed.feedTimestamps,
    trains: parsed.trains.map(({ stopUpdates, hasVehicle, assigned, ...train }) => train),
  };
}

function saveSnapshot(parsed, capturedAt, dedupeKey = BigInt(parsed.feedTimestamp)) {
  if (!parsed.feedTimestamp) throw new Error('MTA feed has no timestamp; snapshot was not stored');
  db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot = insertSnapshot.run(capturedAt, dedupeKey,
      gzipSync(Buffer.from(JSON.stringify(parsed))), JSON.stringify(displaySnapshot(parsed)));
    if (Number(snapshot.changes) === 0) {
      db.exec('COMMIT');
      return false;
    }
    saveTrainObservations(parsed, capturedAt);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const trainEventClients = new Set();
function latestTrainPayload() {
  const latest = db.prepare('SELECT captured_at,trains_json FROM feed_snapshots ORDER BY captured_at DESC LIMIT 1').get();
  if (!latest) return null;
  return { ...JSON.parse(latest.trains_json), fetchedAt: new Date(latest.captured_at * 1000).toISOString() };
}
function publishTrainUpdate() {
  const payload = latestTrainPayload();
  if (!payload) return;
  const event = `event: trains\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of trainEventClients) {
    try { client.write(event); }
    catch { trainEventClients.delete(client); }
  }
}

async function collectFeed() {
  const startedAt = Date.now();
  try {
    const feeds = await Promise.all(FEEDS.map(async (feed) => {
      const response = await fetch(feed.url, { headers: { 'user-agent': 'MTA-Subway-Tracker/0.2' } });
      if (!response.ok) throw new Error(`${feed.key} feed returned HTTP ${response.status}`);
      const rawBytes = new Uint8Array(await response.arrayBuffer());
      try { return { key: feed.key, parsed: parseFeed(rawBytes, feed.routes) }; }
      catch (error) {
        const contentType = response.headers.get('content-type') || 'unknown content type';
        throw new Error(`${feed.key} feed could not be decoded (${contentType}, ${rawBytes.length} bytes): ${error.message}`);
      }
    }));
    const feedTimestamps = Object.fromEntries(feeds.map(({key,parsed}) => [key, parsed.feedTimestamp]));
    const parsed = {
      feedTimestamp: Math.max(...feeds.map(({parsed}) => parsed.feedTimestamp || 0)),
      feedTimestamps,
      trains: feeds.flatMap(({parsed}) => parsed.trains),
    };
    const capturedAt = Math.floor(Date.now() / 1000);
    // Keep new multi-route snapshots distinct from older route 1-only keys
    // without rewriting any retained history.
    const dedupeKey = Number(parsed.feedTimestamp) * 10 + 1;
    const saved = saveSnapshot(parsed, capturedAt, dedupeKey);
    if (saved) {
      console.log(`Saved subway feed ${parsed.feedTimestamp}: ${parsed.trains.length} tracked train records`);
      publishTrainUpdate();
    }
  } catch (error) {
    console.error(`Collector error: ${error.message}`);
  }
  try { pruneOldHistory(Math.floor(Date.now() / 1000)); }
  catch (error) { console.error(`Retention cleanup error: ${error.message}`); }
  return Math.max(0, POLL_INTERVAL_MS - (Date.now() - startedAt));
}

function startCollector() {
  const dbVersion = db.prepare('PRAGMA user_version').get().user_version;
  if (dbVersion < 3) {
    console.log('Building compressed forecast history from retained feed snapshots without modifying them.');
    db.exec('BEGIN IMMEDIATE');
    try {
      const snapshots = db.prepare('SELECT id,captured_at,raw_feed,raw_encoding FROM feed_snapshots ORDER BY captured_at').all();
      for (const snapshot of snapshots) {
        const stored = gunzipSync(snapshot.raw_feed);
        const parsed = snapshot.raw_encoding.endsWith('-json')
          ? JSON.parse(stored.toString('utf8'))
          : parseFeed(new Uint8Array(stored));
        saveForecastVersions(parsed, snapshot.captured_at);
      }
      const arrivals = db.prepare('SELECT id,trip_id,stop_id,observed_at,uncertainty_reason FROM observed_arrivals ORDER BY observed_at').all();
      for (const arrival of arrivals) scoreArrival(arrival.id, arrival.trip_id, arrival.stop_id, arrival.observed_at, arrival.uncertainty_reason);
      db.exec('PRAGMA user_version = 3; COMMIT');
      console.log(`Indexed ${snapshots.length} retained snapshots; existing raw feed data was preserved.`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  pruneOldHistory(Math.floor(Date.now() / 1000));
  let nextRunAt = Date.now();
  const scheduleNext = async () => {
    nextRunAt += POLL_INTERVAL_MS;
    const delay = await collectFeed();
    const alignedDelay = Math.max(0, nextRunAt - Date.now(), Math.min(delay, POLL_INTERVAL_MS));
    setTimeout(scheduleNext, alignedDelay);
  };
  scheduleNext();
}

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (pathname === '/api/train-events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    trainEventClients.add(res);
    const latest = latestTrainPayload();
    if (latest) res.write(`event: trains\ndata: ${JSON.stringify(latest)}\n\n`);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
    req.on('close', () => { clearInterval(heartbeat); trainEventClients.delete(res); });
    return;
  }
  if (pathname === '/api/trains') {
    const latest = latestTrainPayload();
    if (!latest) return send(res, 503, 'application/json; charset=utf-8', JSON.stringify({ error: 'Collector has not saved its first MTA feed snapshot yet.' }));
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify(latest));
    return;
  }

  if (pathname === '/api/history-summary') {
    const summary = db.prepare(`SELECT MIN(captured_at) AS oldest, MAX(captured_at) AS newest,
      COUNT(*) AS snapshots, SUM(length(raw_feed)) AS compressed_snapshot_bytes FROM feed_snapshots`).get();
    const predictions = db.prepare('SELECT COUNT(*) AS count FROM forecast_versions').get();
    const results = db.prepare('SELECT COUNT(*) AS count FROM prediction_comparisons').get();
    const routes = db.prepare(`SELECT route_id,
      (SELECT COUNT(*) FROM forecast_versions f WHERE f.route_id = r.route_id) AS predictionVersions,
      (SELECT COUNT(*) FROM observed_arrivals a WHERE a.route_id = r.route_id) AS arrivals,
      (SELECT COUNT(*) FROM prediction_comparisons c JOIN forecast_versions f ON f.id=c.forecast_version_id WHERE f.route_id = r.route_id) AS scoredPredictions,
      (SELECT COALESCE(AVG(c.error_seconds),0) FROM prediction_comparisons c JOIN forecast_versions f ON f.id=c.forecast_version_id WHERE f.route_id = r.route_id) AS averagePredictionErrorSeconds,
      (SELECT COUNT(*) FROM prediction_comparisons c JOIN forecast_versions f ON f.id=c.forecast_version_id WHERE f.route_id = r.route_id AND c.error_seconds>0) AS predictedLate,
      (SELECT COUNT(*) FROM prediction_comparisons c JOIN forecast_versions f ON f.id=c.forecast_version_id WHERE f.route_id = r.route_id AND c.error_seconds<0) AS predictedEarly,
      (SELECT COUNT(*) FROM station_dwells d WHERE d.route_id = r.route_id) AS dwellEvents,
      (SELECT COALESCE(AVG(d.dwell_seconds),0) FROM station_dwells d WHERE d.route_id = r.route_id) AS averageDwellSeconds
      FROM (SELECT route_id FROM forecast_versions UNION SELECT route_id FROM observed_arrivals UNION SELECT route_id FROM station_dwells) r
      ORDER BY CAST(route_id AS INTEGER)`).all();
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
      ...summary, predictions: predictions.count, scoredPredictions: results.count, routes,
      retentionDays: 7, pollSeconds: POLL_INTERVAL_MS / 1000,
    }));
    return;
  }

  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(ROOT, relative);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) return send(res, 403, 'text/plain', 'Forbidden');
  fs.readFile(file, (error, content) => {
    if (error) return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    send(res, 200, MIME[path.extname(file)] || 'application/octet-stream', content);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Demo ready at http://127.0.0.1:${PORT}`);
  console.log('Local collector: routes 1, 2, 3, 4, 5, and 7; 30-second polling; one-week history retention.');
  startCollector();
});

for (const signal of ['SIGINT','SIGTERM']) {
  process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
}
