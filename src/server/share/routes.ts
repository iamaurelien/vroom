import { Hono } from 'hono';
import {
  type LiveShareData,
  normalizeCreateShareInput,
  type SharedLatLon,
  type SharePrecision,
} from '../../shared/share-api.ts';
import { type LiveStatus, parseLatest } from '../../shared/signals.ts';
import type { LatestResponse, StatsResponse } from '../../shared/upstream-types.ts';
import { readJsonBody } from '../http/body.ts';
import type { AppEnv } from '../http/env.ts';
import { type UpstreamClient, UpstreamError } from '../proxy/upstream.ts';
import type { ShareStore } from './store.ts';

/**
 * Live trip sharing routes. See docs/share-live-tracking.md.
 *
 * Owner side (session + CSRF, mounted by app.ts under /api/shares):
 *   POST   /api/shares        create a link (token returned once)
 *   GET    /api/shares        list active links (never includes tokens)
 *   DELETE /api/shares/:id    revoke a link
 *
 * Public side (no session, rate-limited by app.ts under /share/*):
 *   GET    /share/:id         tracking page (token in the URL fragment)
 *   GET    /share/:id/data    minimal live DTO, Bearer token required
 */

export interface ShareDeps {
  shares: ShareStore;
  upstream: UpstreamClient;
  /** Absolute origin used to build the URL handed to the owner. */
  origin: string;
  now?: () => number;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{8,32}$/;

/** CSP for the standalone tracking page only. The app CSP forbids inline
 * scripts; this page is a self-contained document, so it relaxes exactly what
 * it needs (its own inline script/style and the Leaflet CDN + OSM tiles). */
export const SHARE_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function roundCoord(lat: number, lon: number, precision: SharePrecision): { lat: number; lon: number } {
  const digits = precision === 'exact' ? null : precision === 'approx' ? 2 : 1;
  if (digits === null) return { lat, lon };
  const factor = 10 ** digits;
  return { lat: Math.round(lat * factor) / factor, lon: Math.round(lon * factor) / factor };
}

function toShared(
  status: LiveStatus,
  precision: SharePrecision,
): Omit<LiveShareData, 'label' | 'precision' | 'expiresAt'> {
  const loc = status.location
    ? {
        ...roundCoord(status.location.value.lat, status.location.value.lon, precision),
        updatedAt: status.location.updatedAt,
      }
    : null;
  const destLoc: SharedLatLon | null = status.destination?.location
    ? {
        ...roundCoord(status.destination.location.lat, status.destination.location.lon, precision),
        updatedAt: null,
      }
    : null;
  return {
    location: loc,
    destination: status.destination ? { name: status.destination.name, location: destLoc } : null,
    batteryPercent: status.batteryPercent?.value ?? null,
    rangeKm: status.rangeKm?.value ?? null,
    speedKmh: status.speedKmh?.value ?? null,
    isCharging: status.isCharging,
    chargePowerKw: status.chargePowerKw?.value ?? null,
    minutesToArrival: status.minutesToArrival?.value ?? null,
    distanceToArrivalKm: status.distanceToArrivalKm?.value ?? null,
    expectedArrivalPercent: status.expectedArrivalPercent?.value ?? null,
    locked: status.locked?.value ?? null,
    gear: status.gear?.value ?? null,
    lastUpdate: status.lastUpdate,
  };
}

async function fetchJson<T>(upstream: UpstreamClient, endpoint: 'latest' | 'stats'): Promise<T | null> {
  try {
    const res = await upstream.get(endpoint, {});
    if (res.status < 200 || res.status >= 300) return null;
    return JSON.parse(res.body) as T;
  } catch (err) {
    if (err instanceof UpstreamError) return null;
    throw err;
  }
}

function bearerToken(header: string | undefined): string {
  if (!header?.startsWith('Bearer ')) return '';
  return header.slice('Bearer '.length).trim();
}

/** Owner management routes, mounted at /api/shares behind requireSession. */
export function ownerShareRoutes(deps: ShareDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const now = deps.now ?? Date.now;

  app.post('/shares', async (c) => {
    const read = await readJsonBody(c);
    if (!read.ok) return read.response;
    const input = normalizeCreateShareInput(read.body);
    if (!input) return c.json({ error: 'bad_request' }, 400);

    const createdAt = now();
    let boundToTrip = false;
    if (input.untilTripEnd) {
      const stats = await fetchJson<StatsResponse>(deps.upstream, 'stats');
      if (stats === null) return c.json({ error: 'upstream_unavailable' }, 502);
      if (!stats.open_trips || stats.open_trips < 1) {
        return c.json({ error: 'no_trip_in_progress' }, 400);
      }
      boundToTrip = true;
    }

    const expiresAt = createdAt + input.expiresInMinutes * 60_000;
    const { record, token } = deps.shares.create({
      label: input.label,
      precision: input.precision,
      createdAt,
      expiresAt,
      boundToTrip,
    });
    return c.json(
      {
        id: record.id,
        label: record.label,
        precision: record.precision,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        untilTripEnd: record.untilTripEnd,
        lastAccessedAt: record.lastAccessedAt,
        url: `${deps.origin}/share/${record.id}#t=${token}`,
      },
      201,
    );
  });

  app.get('/shares', (c) => c.json({ shares: deps.shares.listActive(now()) }));

  app.delete('/shares/:id', (c) => {
    // State-changing: app.ts mounts the same JSON + exact-Origin CSRF guard as
    // every other mutating /api endpoint.
    const id = c.req.param('id');
    if (!ID_PATTERN.test(id)) return c.json({ error: 'not_found' }, 404);
    if (!deps.shares.revoke(id)) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true });
  });

  return app;
}

/** Public tracking page + data, mounted at /share. No session: the token is the credential. */
export function publicShareRoutes(deps: ShareDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const now = deps.now ?? Date.now;

  app.get('/:id', (c) => {
    const id = c.req.param('id');
    if (!ID_PATTERN.test(id)) return c.json({ error: 'not_found' }, 404);
    c.header('Content-Security-Policy', SHARE_PAGE_CSP);
    c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.html(SHARE_PAGE);
  });

  app.get('/:id/data', async (c) => {
    const id = c.req.param('id');
    const record = ID_PATTERN.test(id)
      ? deps.shares.resolve(id, bearerToken(c.req.header('authorization')), now())
      : null;
    if (!record) return c.json({ error: 'unauthorized' }, 401);

    const latest = await fetchJson<LatestResponse>(deps.upstream, 'latest');
    if (latest === null) return c.json({ error: 'upstream_unavailable' }, 502);

    if (record.boundToTrip) {
      const stats = await fetchJson<StatsResponse>(deps.upstream, 'stats');
      if (stats !== null && (!stats.open_trips || stats.open_trips < 1)) {
        deps.shares.revoke(id);
        return c.json({ error: 'trip_ended' }, 410);
      }
    }

    deps.shares.touch(id, now());
    const status = parseLatest(latest.vin ?? '', latest.latest ?? []);
    const data: LiveShareData = {
      label: record.label,
      precision: record.precision,
      expiresAt: record.expiresAt,
      ...toShared(status, record.precision),
    };
    return c.json(data);
  });

  return app;
}

const SHARE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Live trip tracking</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; padding: 16px; max-width: 720px; margin-inline: auto; }
  h1 { font-size: 1.25rem; margin: 4px 0 2px; }
  .sub { opacity: .75; font-size: .9rem; margin-bottom: 12px; }
  #map { width: 100%; height: 55vh; min-height: 300px; border-radius: 12px; background: #8883; z-index: 0; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; margin-top: 12px; }
  .card { border: 1px solid #8886; border-radius: 12px; padding: 10px 12px; }
  .card .k { font-size: .78rem; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
  .card .v { font-size: 1.15rem; font-weight: 600; margin-top: 2px; }
  #status { margin-top: 12px; font-size: .92rem; }
  .err { color: #dc2626; font-weight: 600; }
  button.center { margin-top: 8px; padding: 9px 14px; border-radius: 10px; border: 1px solid #8888; background: transparent; color: inherit; font-weight: 600; font-size: .95rem; cursor: pointer; }
  .car-dot { width: 34px; height: 34px; border-radius: 50%; background: #dc2626; border: 3px solid #fff; box-shadow: 0 1px 6px rgba(0,0,0,.45); }
</style>
</head>
<body>
<h1>Live trip tracking</h1>
<div class="sub">Shared by the driver from their Vroom dashboard. Updates automatically every 15 seconds.</div>
<div id="map"></div>
<button class="center" id="centerBtn" type="button">Center on the car</button>
<div class="cards">
  <div class="card"><div class="k">Battery</div><div class="v" id="battery">…</div></div>
  <div class="card"><div class="k">Speed</div><div class="v" id="speed">…</div></div>
  <div class="card"><div class="k">Range left</div><div class="v" id="range">…</div></div>
  <div class="card"><div class="k">Destination</div><div class="v" id="dest">…</div></div>
  <div class="card"><div class="k">Arrival</div><div class="v" id="eta">…</div></div>
  <div class="card"><div class="k">Charging</div><div class="v" id="charge">…</div></div>
</div>
<div id="status">Loading…</div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
  var token = '';
  var m = location.hash.match(/t=([^&]+)/);
  if (m) { token = decodeURIComponent(m[1]); }
  var statusEl = document.getElementById('status');
  var map = null, carMarker = null, destMarker = null, line = null, lastPos = null, stopped = false;
  if (typeof L !== 'undefined') {
    map = L.map('map');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(map);
    map.setView([48.85, 2.35], 6);
  }
  document.getElementById('centerBtn').addEventListener('click', function () {
    if (map && lastPos) map.setView(lastPos, Math.max(map.getZoom(), 10));
  });
  function set(id, v) { document.getElementById(id).textContent = (v === null || v === undefined || v === '') ? '—' : v; }
  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function draw(d) {
    if (!map || !d.location) return;
    lastPos = [d.location.lat, d.location.lon];
    if (carMarker) { carMarker.setLatLng(lastPos); }
    else {
      carMarker = L.marker(lastPos, { icon: L.divIcon({ className: '', html: '<div class="car-dot"></div>', iconSize: [34, 34], iconAnchor: [17, 17] }), zIndexOffset: 1000 })
        .bindPopup('The car, live').addTo(map);
      map.fitBounds(L.latLngBounds([lastPos, d.destination && d.destination.location ? [d.destination.location.lat, d.destination.location.lon] : lastPos]).pad(0.25));
    }
    if (d.destination && d.destination.location) {
      var dp = [d.destination.location.lat, d.destination.location.lon];
      if (destMarker) { destMarker.setLatLng(dp); } else { destMarker = L.marker(dp).bindPopup(d.destination.name || 'Destination').addTo(map); }
      if (line) { line.setLatLngs([lastPos, dp]); } else { line = L.polyline([lastPos, dp], { color: '#2563eb', weight: 4 }).addTo(map); }
    }
  }
  function fail(msg) {
    stopped = true;
    statusEl.innerHTML = '<span class="err">' + msg + '</span>';
  }
  function refresh() {
    if (stopped) return;
    if (!token) { fail('This link is incomplete: the tracking key after #t= is missing. Copy the full link you received.'); return; }
    fetch(location.pathname + '/data', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) throw new Error('invalid');
        if (r.status === 410) throw new Error('ended');
        if (!r.ok) throw new Error('http');
        return r.json();
      })
      .then(function (d) {
        set('battery', d.batteryPercent === null ? null : Math.round(d.batteryPercent) + ' %');
        set('speed', d.speedKmh === null || d.speedKmh === undefined ? null : Math.round(d.speedKmh) + ' km/h');
        set('range', d.rangeKm === null ? null : Math.round(d.rangeKm) + ' km');
        set('dest', d.destination ? d.destination.name : null);
        var eta = null;
        if (d.minutesToArrival !== null && d.minutesToArrival !== undefined) {
          eta = 'in ' + Math.round(d.minutesToArrival) + ' min';
          if (d.distanceToArrivalKm) eta += ' (' + Math.round(d.distanceToArrivalKm) + ' km)';
        }
        set('eta', eta);
        set('charge', d.isCharging ? ('Charging' + (d.chargePowerKw ? ' · ' + Math.round(d.chargePowerKw) + ' kW' : '')) : 'No');
        draw(d);
        if (d.location) {
          statusEl.textContent = 'Last position at ' + fmtTime(d.location.updatedAt || d.lastUpdate) + '. Link expires ' + new Date(d.expiresAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + '.';
        } else {
          statusEl.textContent = 'Position not available yet.';
        }
      })
      .catch(function (e) {
        if (e.message === 'invalid') fail('This link is no longer valid (expired, revoked, or copied incorrectly). Ask the driver for a fresh link.');
        else if (e.message === 'ended') fail('This trip has ended. The tracking link is now closed.');
        else statusEl.innerHTML = '<span class="err">Tracking temporarily unreachable. Retrying in 15 seconds.</span>';
      });
  }
  refresh();
  setInterval(refresh, 15000);
</script>
</body>
</html>`;
