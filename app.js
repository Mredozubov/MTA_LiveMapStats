const routeData = window.routeData;
const routeIds = Object.keys(routeData.routes).sort((a,b) => Number(a) - Number(b));
const enabledRoutes = new Set(routeIds);
const stations = routeIds.flatMap((route) => routeData.stations[route]);
const stationById = new Map(stations.map((station) => [station.id,station]));
const map = L.map('map', { zoomControl: false, preferCanvas: true }).setView([40.75, -73.96], 11);
L.control.zoom({ position: 'bottomleft' }).addTo(map);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
}).addTo(map);

const routeLayers = new Map();
const boundsPoints = [];
for (const routeId of routeIds) {
  const color = `#${routeData.routes[routeId].color}`;
  const layer = L.layerGroup();
  for (const shape of routeData.shapes[routeId]) {
    const line = L.polyline(shape.points, { color, weight:4, opacity:.94, lineCap:'round', lineJoin:'round' });
    line.addTo(layer);
    boundsPoints.push(...shape.points);
  }
  const uniqueStops = [...new Map(routeData.stations[routeId].map((station) => [`${station.lat},${station.lng}`,station])).values()];
  for (const station of uniqueStops) {
    L.circleMarker([station.lat,station.lng], {
      radius:4, color:'#101418', weight:1.5,
      fillColor:'#ffffff', fillOpacity:1,
    }).bindTooltip(station.name).addTo(layer);
  }
  layer.addTo(map);
  routeLayers.set(routeId,layer);
}
if (boundsPoints.length) map.fitBounds(L.latLngBounds(boundsPoints), { padding:[48,40] });

const markerLayer = L.layerGroup().addTo(map);
const markerByTrip = new Map();
const list = document.getElementById('train-list');
const filters = document.getElementById('route-filters');
const toast = document.getElementById('toast');
let toastTimer;
let latestTrains = [];

filters.innerHTML = routeIds.map((routeId) => {
  const route = routeData.routes[routeId];
  return `<button class="route-filter" data-route="${routeId}" aria-label="Toggle ${route.name}" aria-pressed="true" style="--route-color:#${route.color}">${routeId}</button>`;
}).join('');
filters.querySelectorAll('.route-filter').forEach((button) => button.addEventListener('click', () => {
  const routeId = button.dataset.route;
  if (enabledRoutes.has(routeId)) enabledRoutes.delete(routeId);
  else enabledRoutes.add(routeId);
  button.setAttribute('aria-pressed', String(enabledRoutes.has(routeId)));
  renderTrains();
  updateHistorySummary();
}));

function showError(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 4500);
}
function formatTime(value) {
  if (!value) return 'time unavailable';
  return new Date(Number(value) * 1000).toLocaleTimeString([], {hour:'numeric',minute:'2-digit',second:'2-digit'});
}
function directionOf(train) {
  const suffix = train.stopId?.slice(-1);
  if (suffix === 'N') return 'Northbound';
  if (suffix === 'S') return 'Southbound';
  return train.direction === 1 ? 'Northbound' : train.direction === 3 ? 'Southbound' : 'Direction unknown';
}
function trainDestination(train) {
  const route = routeData.routes[train.route];
  const terminal = stationById.get(train.terminalStopId);
  if (terminal) return terminal.name;
  const direction = directionOf(train);
  if (direction === 'Northbound') return route.northTerminal;
  if (direction === 'Southbound') return route.southTerminal;
  return '';
}
function normalizeStopId(stopId) { return String(stopId || '').replace(/[NS]$/, ''); }
function isAtDestination(train) {
  return train.terminalStopId && normalizeStopId(train.terminalStopId) === normalizeStopId(train.stopId);
}
function bearingToNextStop(train, station) {
  const next = stationById.get(train.nextStopId);
  if (!station) return 0;
  if (next && next.id !== station.id) return bearingBetween(station,next);
  const routeStations = routeData.stations[train.route] || [];
  const currentNumber = Number.parseInt(station.id,10);
  const step = directionOf(train) === 'Southbound' ? 1 : -1;
  const adjacent = routeStations.find((item) => Number.parseInt(item.id,10) === currentNumber + step && item.id.endsWith(station.id.slice(-1)));
  return adjacent ? bearingBetween(station,adjacent) : (step < 0 ? 0 : 180);
}
function bearingBetween(from,to) {
  const lat1 = from.lat * Math.PI / 180;
  const lat2 = to.lat * Math.PI / 180;
  const deltaLng = (to.lng - from.lng) * Math.PI / 180;
  const y = Math.sin(deltaLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLng);
  return (Math.atan2(y,x) * 180 / Math.PI + 360) % 360;
}
function trainHtml(train,station) {
  const route = routeData.routes[train.route];
  const direction = directionOf(train);
  const destination = trainDestination(train);
  const heading = isAtDestination(train) ? `At ${destination} terminal` : destination ? `To ${destination}` : direction;
  const timestamp = train.trainTimestamp || train.feedTimestamp;
  return `<div class="train-row" data-trip="${train.tripId}" data-route="${train.route}"><div class="route-circle" style="--route-color:#${route.color}">${train.route}</div><div class="train-main"><strong>${station?.name || 'Location unavailable'}</strong><small>${heading} · ${direction} · ${train.source} · updated ${formatTime(timestamp)}</small></div></div>`;
}
function popupHtml(train,station) {
  const direction = directionOf(train);
  const destination = trainDestination(train);
  const heading = isAtDestination(train) ? `At ${destination} terminal` : destination ? `Heading to ${destination}` : direction;
  const next = stationById.get(train.nextStopId);
  return `<div class="popup-title"><span class="route-circle" style="--route-color:#${routeData.routes[train.route].color}">${train.route}</span> train · ${direction}</div><div class="popup-meta">${station?.name || 'Station not identified'}<br>${heading}<br>${train.source}<br>Feed update ${formatTime(train.feedTimestamp)}${next && next.id !== station?.id ? `<br>Next reported stop: ${next.name}` : ''}</div>`;
}
function setStatus(fetchedAt,feedTimestamps,trainCount) {
  const state = document.getElementById('feed-state');
  const time = document.getElementById('feed-time');
  const dot = document.getElementById('live-dot');
  const ages = Object.values(feedTimestamps || {}).filter(Boolean).map((stamp) => Date.now() - Number(stamp) * 1000);
  const stale = ages.length < 1 || ages.some((age) => age > 90000);
  dot.className = `live-dot ${stale ? 'stale' : 'live'}`;
  state.textContent = stale ? 'MTA feed may be stale' : 'Live MTA feed';
  time.textContent = `Captured ${new Date(fetchedAt).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})} · keeping 7 days`;
  document.getElementById('train-count').textContent = trainCount;
}
function renderTrains() {
  const visible = latestTrains.filter((train) => enabledRoutes.has(String(train.route)));
  markerLayer.clearLayers();
  markerByTrip.clear();
  for (const train of visible) {
    const station = stationById.get(train.stopId);
    if (!station) continue;
    const route = routeData.routes[train.route];
    const angle = bearingToNextStop(train,station);
    const icon = L.divIcon({ className:'', html:`<div class="train-marker"><div class="train-icon" style="--route-color:#${route.color}"><span>${train.route}</span><i class="train-arrow" style="transform:translate(-50%,-50%) rotate(${angle}deg) translateY(-17px)"></i></div></div>`, iconSize:[52,52], iconAnchor:[26,26] });
    const marker = L.marker([station.lat,station.lng], { icon }).bindPopup(popupHtml(train,station));
    marker.addTo(markerLayer);
    markerByTrip.set(train.tripId,marker);
  }
  const rows = visible.slice().sort((a,b) => Number(a.route)-Number(b.route) || (a.direction ?? 9)-(b.direction ?? 9));
  list.innerHTML = rows.length ? rows.map((train) => trainHtml(train,stationById.get(train.stopId))).join('') : '<div class="empty-state">No trains for the selected routes were included in the latest MTA feeds.</div>';
  list.querySelectorAll('.train-row').forEach((row) => row.addEventListener('click', () => {
    const marker = markerByTrip.get(row.dataset.trip);
    if (marker) { map.setView(marker.getLatLng(),15); marker.openPopup(); }
  }));
  document.getElementById('train-count').textContent = rows.length;
}
function updateHistorySummary() {
  fetch('/api/history-summary',{cache:'no-store'}).then((response) => response.json()).then((data) => {
    const relevant = (data.routes || []).filter((route) => enabledRoutes.has(String(route.route_id)));
    const total = (key) => relevant.reduce((sum,route) => sum + Number(route[key] || 0),0);
    const comparisons = total('scoredPredictions');
    const arrivals = total('arrivals');
    const late = total('predictedLate');
    const early = total('predictedEarly');
    const dwells = total('dwellEvents');
    const average = comparisons ? relevant.reduce((sum,route) => sum + Number(route.averagePredictionErrorSeconds || 0) * Number(route.scoredPredictions || 0),0) / comparisons : null;
    const averageText = average === null ? '' : ` · avg error ${average > 0 ? '+' : ''}${Math.round(average)} sec`;
    document.getElementById('history-summary').textContent = `${comparisons.toLocaleString()} forecast comparisons (${late.toLocaleString()} later, ${early.toLocaleString()} earlier)${averageText} · ${arrivals.toLocaleString()} inferred arrivals · ${dwells.toLocaleString()} dwell estimates`;
  }).catch(() => { document.getElementById('history-summary').textContent = 'History summary unavailable. The collector stores estimates locally.'; });
}
function applyTrainUpdate(data) {
  latestTrains = data.trains || [];
  renderTrains();
  setStatus(data.fetchedAt,data.feedTimestamps,latestTrains.length);
}
async function refresh() {
  const button = document.getElementById('refresh');
  button.textContent = '…';
  try {
    const response = await fetch('/api/trains',{cache:'no-store'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Feed request failed (${response.status})`);
    applyTrainUpdate(data);
  } catch (error) {
    document.getElementById('feed-state').textContent = 'Unable to load MTA feeds';
    document.getElementById('live-dot').className = 'live-dot stale';
    showError(`${error.message}. Check your connection and refresh.`);
    if (!list.children.length) list.innerHTML = '<div class="empty-state">The feeds could not be reached. The map and routes remain available; refresh to try again.</div>';
  } finally { button.textContent = '↻'; }
}
document.getElementById('refresh').addEventListener('click',refresh);
refresh();
updateHistorySummary();
const trainEvents = new EventSource('/api/train-events');
trainEvents.addEventListener('trains', (event) => {
  try { applyTrainUpdate(JSON.parse(event.data)); }
  catch { showError('Received an unreadable train update. The live connection will retry automatically.'); }
});
trainEvents.addEventListener('error', () => {
  document.getElementById('feed-state').textContent = 'Reconnecting to live updates…';
});
setInterval(updateHistorySummary,60000);
