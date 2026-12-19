# Share a trip in progress (live tracking links)

Anyone self-hosting Vroom can let the owner generate, from the **Status**
screen ("Share this trip"), a public link that family members can open on any
phone to follow the current trip: live position on a map, battery, speed,
range, destination and ETA. No account is created for viewers.

Sharing a *finished* trip is deliberately out of scope: this feature is about a
trip in progress, and links die automatically (see below).

## How it works

```
Owner (signed in)                Vroom server                     Viewer (public link)
  Create share  ───────────────►  POST /api/shares               opens /share/<id>#t=<token>
  sees active links, revokes  ◄─  GET / DELETE /api/shares       page polls /share/<id>/data
                                    token stored as SHA-256 hash   with `Authorization: Bearer <token>`
```

- A share is a random id (public, in the path) plus a random 32-byte token.
  Only the token's SHA-256 hash is stored, in `shares.sqlite` next to
  `auth.sqlite` (same pattern as sessions). The plaintext token exists only in
  the URL returned once at creation; it travels in the URL **fragment**, so it
  never reaches server logs for the page load.
- The public page only ever receives a minimal DTO built server-side from the
  latest telemetry: position (rounded to the chosen precision), destination,
  battery, range, speed, charging, arrival info, lock state and gear. No VIN,
  no odometer, no temperatures, no alerts.
- Coordinate precision is chosen at creation: exact, approximate (~1 km,
  2 decimals) or city only (~10 km, 1 decimal).

## Lifetime

- Fixed durations from 1 minute to 7 days (default 24 h).
- **Until this trip ends**: requires a trip in progress at creation time; the
  link is revoked (HTTP 410 "trip ended") as soon as the ingestor reports no
  open trip. A 7-day hard cap still applies.
- Revocation is immediate, from the Status screen. Expired and revoked links
  are indistinguishable to viewers (401).

## Security notes

- Creation/deletion require the owner session plus the same JSON + exact-Origin
  CSRF guard as the auth endpoints.
- `/share/*` has its own per-IP rate-limit bucket and `Cache-Control: no-store`;
  the page is `noindex`, and anyone holding the link can read the live position
  — treat the link like a password and prefer short lifetimes.
- The page is a standalone document with its own CSP (Leaflet + OpenStreetMap
  tiles from CDNs). Every other route keeps the strict app CSP unchanged.
- No new configuration is required; links only work when the server is
  reachable at the URL the owner shares (their tunnel/domain/reverse proxy).

## Future direction (not implemented)

For installations that cannot expose a port, an optional self-hostable relay
could let the server connect outbound and serve the same page, with the
position payload encrypted end to end so the relay never sees coordinates.
The token/endpoints above are designed so such a relay stays a dumb pipe.
