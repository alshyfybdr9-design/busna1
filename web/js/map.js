// Live bus map for parents (Leaflet, vendored in web/vendor/leaflet, no CDN).
// Shows only: the bus, this family's stop and the school, with a simple line between them
// (never other families' stops, R-22). OpenStreetMap tiles in production; when tiles fail or
// are blocked, the same markers and line stay on a plain background and a short note is shown.
import { t } from './copy.js';
import { h } from './util.js';
import { icon } from './ui.js';

const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'; // CSP img-src allows this host only
const TILE_TIMEOUT_MS = 4000;

let L = null;
async function leaflet() {
  if (!L) L = await import('../vendor/leaflet/leaflet.js');
  return L;
}

function marker(kind, label) {
  const name = kind === 'bus' ? 'i-bus' : kind === 'home' ? 'i-home' : 'i-school';
  const el = h('span', { class: kind === 'bus' ? 'map-marker' : `map-marker map-marker--${kind}`, role: 'img', 'aria-label': label }, icon(name));
  return L.divIcon({ html: el, className: '', iconSize: [40, 40], iconAnchor: [20, 20] });
}

/**
 * createBusMap(container, { onTilesFailed }) -> { update(data), fit(), destroy() }
 * data: { bus: {lat,lng}|null, stop: {lat,lng}|null, school: {lat,lng}|null, line: [[lat,lng]...] }
 */
export async function createBusMap(container, { bottomPadding = () => 0, onTilesFailed = () => {} } = {}) {
  await leaflet();
  container.setAttribute('dir', 'ltr'); // map internals are LTR; labels stay Arabic
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', t.a11y.map);

  const map = L.map(container, {
    zoomControl: false,
    attributionControl: false,
    keyboard: false,
    fadeAnimation: false,
    zoomSnap: 0.25,
  });
  map.setView([24.7136, 46.6753], 13); // Riyadh until data arrives

  const attribution = L.control.attribution({ prefix: false, position: 'topright' });
  let tilesOk = false;
  let failed = false;
  const tiles = L.tileLayer(TILE_URL, { maxZoom: 19, crossOrigin: false, attribution: t.added.track.mapAttribution });
  const fail = () => {
    if (failed || tilesOk) return;
    failed = true;
    map.removeLayer(tiles);
    container.dataset.tiles = 'failed';
    onTilesFailed();
  };
  tiles.on('tileload', () => {
    if (failed) return;
    tilesOk = true;
    container.dataset.tiles = 'ok';
    attribution.addTo(map);
  });
  tiles.on('tileerror', fail);
  tiles.addTo(map);
  const timer = setTimeout(fail, TILE_TIMEOUT_MS);

  const layers = { bus: null, stop: null, school: null, line: null };
  let last = null;

  function place(key, pos, kind, label) {
    if (!pos) {
      if (layers[key]) { map.removeLayer(layers[key]); layers[key] = null; }
      return;
    }
    if (!layers[key]) layers[key] = L.marker([pos.lat, pos.lng], { icon: marker(kind, label), keyboard: false, interactive: false, zIndexOffset: kind === 'bus' ? 1000 : 0 }).addTo(map);
    else layers[key].setLatLng([pos.lat, pos.lng]);
  }

  function fit(animate = false) {
    if (!last) return;
    const pts = [last.bus, last.stop, last.school].filter(Boolean).map((p) => [p.lat, p.lng]);
    if (!pts.length) return;
    const pad = bottomPadding();
    if (pts.length === 1) {
      map.setView(pts[0], 15, { animate });
      return;
    }
    map.fitBounds(L.latLngBounds(pts), {
      paddingTopLeft: [48, 88], paddingBottomRight: [48, pad + 32], maxZoom: 16, animate,
    });
  }

  return {
    update(data) {
      const first = !last;
      last = data;
      place('stop', data.stop, 'home', t.parent.track.homeMarker);
      place('school', data.school, 'school', t.added.track.schoolMarker);
      place('bus', data.bus, 'bus', t.a11y.busMarker);
      const line = (data.line || []).filter(Boolean).map((p) => [p.lat, p.lng]);
      if (layers.line) layers.line.setLatLngs(line);
      else if (line.length > 1) {
        const color = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim() || '#0A6CFF';
        layers.line = L.polyline(line, { color, weight: 5, opacity: 0.9, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(map);
        layers.line.bringToBack();
      }
      if (first) fit(false);
    },
    fit,
    invalidate() { map.invalidateSize(); },
    destroy() {
      clearTimeout(timer);
      map.remove();
    },
  };
}

// ------------------------------------------------------- owner route map (stage 8)
const SA = { minLat: 16.0, maxLat: 32.5, minLng: 34.4, maxLng: 55.7 }; // same box as app.in_saudi() on the server
export const inSaudi = (lat, lng) => lat >= SA.minLat && lat <= SA.maxLat && lng >= SA.minLng && lng <= SA.maxLng;

function numberedMarker(n, label, picking) {
  const el = h('span', { class: `map-marker map-marker--home map-marker--num num${picking ? ' is-picking' : ''}`, role: 'img', 'aria-label': label }, String(n));
  el.style.fontWeight = '700'; // until Design ships .map-marker--num
  el.style.fontSize = '15px';
  return L.divIcon({ html: el, className: '', iconSize: [40, 40], iconAnchor: [20, 20] });
}

/**
 * createRouteMap(container, { label, onPick, onTilesFailed }) -> { update({stops, school}), pick(on), fit(), invalidate(), destroy() }
 * stops: [{ name, lat, lng }] in order (numbered 1..n; stops without a location are skipped);
 * while pick(true), a tap on the map calls onPick({lat, lng}) (rounded to 6 decimals).
 */
export async function createRouteMap(container, { label = t.a11y.map, onPick = () => {}, onTilesFailed = () => {} } = {}) {
  await leaflet();
  container.setAttribute('dir', 'ltr');
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', label);
  const map = L.map(container, { zoomControl: true, attributionControl: false, keyboard: false, fadeAnimation: false, zoomSnap: 0.25 });
  map.setView([24.7136, 46.6753], 11);
  const attribution = L.control.attribution({ prefix: false, position: 'topright' });
  let tilesOk = false;
  let failed = false;
  const tiles = L.tileLayer(TILE_URL, { maxZoom: 19, crossOrigin: false, attribution: t.added.track.mapAttribution });
  const fail = () => {
    if (failed || tilesOk) return;
    failed = true;
    map.removeLayer(tiles);
    container.dataset.tiles = 'failed';
    onTilesFailed();
  };
  tiles.on('tileload', () => { if (failed) return; tilesOk = true; container.dataset.tiles = 'ok'; attribution.addTo(map); });
  tiles.on('tileerror', fail);
  tiles.addTo(map);
  const timer = setTimeout(fail, TILE_TIMEOUT_MS);

  const group = L.layerGroup().addTo(map);
  let picking = false;
  let last = { stops: [], school: null };
  map.on('click', (e) => {
    if (!picking) return;
    const lat = Math.round(e.latlng.lat * 1e6) / 1e6;
    const lng = Math.round(e.latlng.lng * 1e6) / 1e6;
    onPick({ lat, lng });
  });

  function fit() {
    const pts = [...last.stops.filter((s) => s.lat != null && s.lng != null), last.school].filter((p) => p && p.lat != null).map((p) => [p.lat, p.lng]);
    if (!pts.length) return;
    if (pts.length === 1) map.setView(pts[0], 15);
    else map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 16 });
  }

  return {
    update(data) {
      last = data;
      group.clearLayers();
      const line = [];
      data.stops.forEach((s, i) => {
        if (s.lat == null || s.lng == null) return;
        line.push([s.lat, s.lng]);
        L.marker([s.lat, s.lng], { icon: numberedMarker(i + 1, `${i + 1}. ${s.name}`), keyboard: false, interactive: false }).addTo(group);
      });
      if (data.school?.lat != null) {
        line.push([data.school.lat, data.school.lng]);
        L.marker([data.school.lat, data.school.lng], { icon: marker('school', t.added.track.schoolMarker), keyboard: false, interactive: false }).addTo(group);
      }
      if (line.length > 1) {
        const color = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim() || '#0A6CFF';
        L.polyline(line, { color, weight: 4, opacity: 0.85, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(group).bringToBack();
      }
    },
    pick(on) {
      picking = !!on;
      container.dataset.picking = picking ? 'true' : 'false';
      container.style.cursor = picking ? 'crosshair' : '';
    },
    fit,
    invalidate() { map.invalidateSize(); },
    destroy() { clearTimeout(timer); map.remove(); },
  };
}
