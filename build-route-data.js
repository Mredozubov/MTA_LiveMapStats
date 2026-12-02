#!/usr/bin/env node
// Build compact map data for routes 1, 2, 3, 4, 5, and 7 from an extracted
// MTA subway static GTFS feed, optionally using MTA Subway Service Lines
// GeoJSON for higher-detail geographic route geometry.
const fs = require('node:fs');
const path = require('node:path');

const input = path.resolve(process.argv[2] || '');
const output = path.resolve(process.argv[3] || path.join(__dirname, 'route-data.js'));
const serviceLinesFile = process.argv[4] ? path.resolve(process.argv[4]) : '';
if (!input || !fs.existsSync(path.join(input, 'trips.txt'))) {
  console.error('Usage: node build-route-data.js <extracted-gtfs-folder> [output-file] [service-lines.geojson]');
  process.exit(2);
}

const wanted = new Set(['1','2','3','4','5','7']);
const config = {
  '1': { name:'1 train', color:'EE352E', textColor:'FFFFFF', northTerminal:'Van Cortlandt Park–242 St', southTerminal:'South Ferry' },
  '2': { name:'2 train', color:'EE352E', textColor:'FFFFFF', northTerminal:'Wakefield–241 St', southTerminal:'Flatbush Av–Brooklyn College' },
  '3': { name:'3 train', color:'EE352E', textColor:'FFFFFF', northTerminal:'Harlem–148 St', southTerminal:'New Lots Av' },
  '4': { name:'4 train', color:'00933C', textColor:'FFFFFF', northTerminal:'Woodlawn', southTerminal:'Crown Heights–Utica Av' },
  '5': { name:'5 train', color:'00933C', textColor:'FFFFFF', northTerminal:'Eastchester–Dyre Av', southTerminal:'Flatbush Av–Brooklyn College' },
  '7': { name:'7 train', color:'B933AD', textColor:'FFFFFF', northTerminal:'Flushing–Main St', southTerminal:'34 St-Hudson Yards' },
};

function* csvRows(filename) {
  const source = fs.readFileSync(path.join(input, filename), 'utf8');
  let row = [], value = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { value += '"'; i++; }
      else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(value); value = ''; }
    else if (ch === '\n') { row.push(value.replace(/\r$/, '')); yield row; row = []; value = ''; }
    else value += ch;
  }
  if (value.length || row.length) { row.push(value.replace(/\r$/, '')); yield row; }
}

function* records(filename) {
  let headers;
  for (const row of csvRows(filename)) {
    if (!headers) { headers = row; continue; }
    yield Object.fromEntries(headers.map((key, index) => [key, row[index] ?? '']));
  }
}

const routeShapes = Object.fromEntries([...wanted].map((route) => [route, new Set()]));
const tripRoutes = new Map();
for (const trip of records('trips.txt')) {
  const route = trip.route_id;
  if (!wanted.has(route)) continue;
  tripRoutes.set(trip.trip_id, route);
  if (trip.shape_id) routeShapes[route].add(trip.shape_id);
}

const usedStops = Object.fromEntries([...wanted].map((route) => [route, new Set()]));
for (const stopTime of records('stop_times.txt')) {
  const route = tripRoutes.get(stopTime.trip_id);
  if (route && stopTime.stop_id) {
    usedStops[route].add(stopTime.stop_id);
  }
}

const stationRows = new Map();
for (const stop of records('stops.txt')) {
  if (!stop.stop_id || !Number.isFinite(Number(stop.stop_lat)) || !Number.isFinite(Number(stop.stop_lon))) continue;
  stationRows.set(stop.stop_id, {
    id: stop.stop_id,
    name: stop.stop_name,
    lat: Number(stop.stop_lat),
    lng: Number(stop.stop_lon),
  });
}

const shapes = Object.fromEntries([...wanted].map((route) => [route, []]));
const shapeIndex = new Map();
for (const route of wanted) for (const shapeId of routeShapes[route]) {
  shapeIndex.set(shapeId, route);
  shapes[route].push([shapeId, []]);
}
const shapeTargets = new Map();
for (const route of wanted) for (const [shapeId, points] of shapes[route]) shapeTargets.set(shapeId, points);
for (const point of records('shapes.txt')) {
  const target = shapeTargets.get(point.shape_id);
  if (target) target.push([Number(point.shape_pt_lat), Number(point.shape_pt_lon), Number(point.shape_pt_sequence)]);
}
for (const route of wanted) {
  shapes[route] = shapes[route].filter(([, points]) => points.length > 1)
    .map(([shapeId, points]) => ({
      id: shapeId,
      direction: /\.\.N/.test(shapeId) ? 'N' : /\.\.S/.test(shapeId) ? 'S' : '',
      points: points.sort((a,b) => a[2] - b[2]).map(([lat,lng]) => [lat,lng]),
    }));
}

let shapeSource = 'MTA static subway GTFS shapes';
if (serviceLinesFile) {
  const collection = JSON.parse(fs.readFileSync(serviceLinesFile, 'utf8'));
  const serviceShapes = Object.fromEntries([...wanted].map((route) => [route, []]));
  for (const feature of collection.features || []) {
    const route = String(feature.properties?.service || '');
    if (!wanted.has(route)) continue;
    const geometry = feature.geometry;
    const lines = geometry?.type === 'MultiLineString' ? geometry.coordinates
      : geometry?.type === 'LineString' ? [geometry.coordinates] : [];
    lines.forEach((line, index) => {
      const points = line.map(([lng, lat]) => [Number(lat), Number(lng)])
        .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
      if (points.length > 1) serviceShapes[route].push({
        id: `${feature.properties?.service_name || route}-${index + 1}`,
        direction: '',
        points,
      });
    });
  }
  for (const route of wanted) {
    if (!serviceShapes[route].length) throw new Error(`Service Lines GeoJSON has no geometry for route ${route}`);
    shapes[route] = serviceShapes[route];
  }
  shapeSource = 'New York State MTA Subway Service Lines GeoJSON';
}

const stations = Object.fromEntries([...wanted].map((route) => [route,
  [...usedStops[route]].map((id) => stationRows.get(id)).filter(Boolean).sort((a,b) => a.id.localeCompare(b.id, undefined, { numeric:true }))
]));
const infoRows = [...records('feed_info.txt')];
const feedInfo = infoRows[0] || {};
const data = {
  source: 'MTA static subway GTFS',
  shapeSource,
  feedVersion: feedInfo.feed_version || 'unknown',
  feedStartDate: feedInfo.feed_start_date || '',
  feedEndDate: feedInfo.feed_end_date || '',
  routes: Object.fromEntries([...wanted].map((route) => [route, config[route]])),
  stations,
  shapes,
};
fs.writeFileSync(output, `window.routeData = ${JSON.stringify(data)};\n`);
const counts = [...wanted].map((route) => `${route}: ${stations[route].length} stops, ${shapes[route].length} route geometries`).join('\n');
console.log(`Wrote ${output} from GTFS ${data.feedVersion}\n${counts}`);
