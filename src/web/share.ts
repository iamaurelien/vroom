/**
 * Public live-tracking page (/share/:id#t=<token>). Bundled and served from 'self' like the app,
 * so it runs under the same strict CSP: no CDN script ever executes on the dashboard's origin.
 * It is not part of the PWA: no service worker, no session, no app code.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles/share.css';
import type { LiveShareData } from '../shared/share-api.ts';
import { DARK_STYLE_URL } from './lib/map.ts';
import maplibregl, { markerElement } from './lib/maplibre.ts';

const POLL_MS = 15_000;

const token = new URLSearchParams(location.hash.slice(1)).get('t') ?? '';
const statusEl = document.getElementById('status') as HTMLElement;

let map: maplibregl.Map | null = null;
let carMarker: maplibregl.Marker | null = null;
let destMarker: maplibregl.Marker | null = null;
let lastPosition: [number, number] | null = null;
let timer: ReturnType<typeof setInterval> | undefined;

function setText(id: string, value: string | null | undefined): void {
  const el = document.getElementById(id);
  if (el) el.textContent = value || '—';
}

function showStatus(message: string, error = false): void {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', error);
}

function stop(message: string): void {
  clearInterval(timer);
  showStatus(message, true);
}

function draw(data: LiveShareData): void {
  if (!data.location) return;
  const car: [number, number] = [data.location.lon, data.location.lat];
  const dest = data.destination?.location;
  lastPosition = car;
  if (!map) {
    try {
      map = new maplibregl.Map({
        container: 'map',
        style: DARK_STYLE_URL,
        center: car,
        zoom: 12,
        attributionControl: false,
      });
    } catch {
      return; // No WebGL: the figures below the map still update.
    }
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    if (dest) {
      const bounds = new maplibregl.LngLatBounds(car, car).extend([dest.lon, dest.lat]);
      map.fitBounds(bounds, { padding: 48, maxZoom: 14, animate: false });
    }
  }
  carMarker ??= new maplibregl.Marker({ element: markerElement('share-car') }).setLngLat(car).addTo(map);
  carMarker.setLngLat(car);
  if (dest) {
    destMarker ??= new maplibregl.Marker({ element: markerElement('share-destination') })
      .setLngLat([dest.lon, dest.lat])
      .addTo(map);
    destMarker.setLngLat([dest.lon, dest.lat]);
  } else {
    destMarker?.remove();
    destMarker = null;
  }
}

function render(data: LiveShareData): void {
  const { batteryPercent, speedKmh, rangeKm, minutesToArrival, distanceToArrivalKm, chargePowerKw } = data;
  setText('battery', batteryPercent === null ? null : `${Math.round(batteryPercent)} %`);
  setText('speed', speedKmh === null ? null : `${Math.round(speedKmh)} km/h`);
  setText('range', rangeKm === null ? null : `${Math.round(rangeKm)} km`);
  setText('dest', data.destination?.name);
  const distance = distanceToArrivalKm ? ` (${Math.round(distanceToArrivalKm)} km)` : '';
  setText('eta', minutesToArrival === null ? null : `in ${Math.round(minutesToArrival)} min${distance}`);
  setText('charge', data.isCharging ? (chargePowerKw ? `${Math.round(chargePowerKw)} kW` : 'Yes') : 'No');

  if (!data.location) {
    showStatus('Position not available yet.');
    return;
  }
  const seen = new Date(data.location.updatedAt ?? data.lastUpdate ?? Date.now());
  const time = seen.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  showStatus(`Last position at ${time}`);
  draw(data);
}

async function refresh(): Promise<void> {
  try {
    const res = await fetch(`${location.pathname}/data`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (res.status === 401) return stop('This link is no longer valid. Ask the driver for a new one.');
    if (res.status === 410) return stop('This trip has ended.');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render((await res.json()) as LiveShareData);
  } catch {
    showStatus('Tracking is unavailable for now. Retrying…', true);
  }
}

document.getElementById('center')?.addEventListener('click', () => {
  if (map && lastPosition) map.easeTo({ center: lastPosition, zoom: Math.max(map.getZoom(), 12) });
});

if (token) {
  timer = setInterval(() => void refresh(), POLL_MS);
  void refresh();
} else {
  stop('This link is incomplete. Copy the full link you received.');
}
