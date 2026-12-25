# Vroom

Self-hosted PWA dashboard for Tesla vehicles only.

Product site: [usevroom.app](https://usevroom.app). Source: [github.com/iamaurelien/vroom](https://github.com/iamaurelien/vroom).

Vroom is a private, single-user dashboard for **Tesla vehicles only** (Model 3, Model Y, Model S, Model X, and Cybertruck). It shows live vehicle insights, a map, enriched trips, charging sessions with costs, monthly stats, and battery health, using the official [Tesla Fleet API](https://developer.tesla.com/docs/fleet-api) and [Fleet Telemetry](https://developer.tesla.com/docs/fleet-api/fleet-telemetry). It does not work with other car brands. A small Node.js server (Hono + `node:sqlite`) authenticates the owner with a passkey (WebAuthn / Face ID), stores owner settings locally, and proxies a fixed set of read-only queries to a local telemetry API.

**Vroom is an independent project, not affiliated with or endorsed by Tesla, Inc. Tesla is a trademark of Tesla, Inc.** Each person who deploys it must create and register **their own** Tesla developer application, host their own public key, pair their own virtual key, and **pay their own Fleet API usage**. Tesla’s $10/month personal-use discount may cover light streaming; see Tesla’s current billing docs and set a billing limit.

## Features

- **Car home screen & detail sheets** — vehicle nickname, live status pill, battery hero with live AC/DC charging telemetry, active navigation route, and tappable cards that open iOS-style bottom detail sheets for **Security** (lock, doors, trunks, windows, Sentry Mode, and shortcut to the Sentry log), **Climate** (temperatures, HVAC, Keep/Dog/Camp mode, defrost, cabin overheat protection), **Tires** (top-down car diagram with 4 corner pressures and low-pressure warnings), **Battery & health**, and **Software & alerts** (firmware updates plus active and recent vehicle alerts).
- **Smart Web Push notifications (iOS 16.4+ PWA)** — zero-dependency VAPID (`aes128gcm`) push alerts evaluated locally every ~60 s (never calls Tesla, never wakes the car): car left unlocked, not plugged in at home in the evening, charging finished or interrupted, low tire pressure, windows open with Open-Meteo rain forecast (~1 km rounded coordinates), low battery, Sentry Aware/Panic, and new customer-audience vehicle alerts — with per-type toggles, quiet hours, critical bypasses, dedupe, rate limits, and notification tap deep linking.
- **Dark vector map with Sentry pins** — the vehicle’s live position, heading, and speed on a MapLibre GL map with OpenFreeMap tiles (no API key or account needed), plus toggleable Sentry Aware/Panic event markers.
- **Activity history: Drives, Parking drain & Sentry log** — segmented view under **Trips** (`/trips`, `/parking`, `/sentry`):
  - **Drives**: distance, duration, battery & energy used (`kWh`), efficiency (`Wh/km`), average & max speed, outside temperature, named places (`A → B`) with trip start/arrival save shortcuts and frequent-place suggestions, expandable mini-map showing the exact driven route (stored and served privately from your own server), **assisted-driving km & share** (when streamed by HW4 / firmware `2025.44.25.5+`; hidden automatically if absent), plus client-side **filters & sorting** (period presets & custom range, duration, distance, weekday/weekend, day/night, efficiency, assisted driving, saved places, **offline country** from bundled boundaries with zero external geocoder calls, outside temperature, and highway) persisted in the URL.
  - **Parking drain**: idle/phantom drain between drives and charges with named places, place filtering, kWh & km lost, `%/day` rate, duration, low-confidence flag when asleep, derived cause (**Sentry**, **Climate**, **Overheat protect**, **Standby**), and linked Sentry event counts.
  - **Sentry event log**: timestamped Aware and Panic triggers with named places, All/Panic/Aware and place filters, inline mini-maps, and one-tap Map jump (no video).
- **Charging & cost tracking**: classifies sessions as **Home**, **Supercharger**, **DC fast**, or **AC**, displays matched place names with place filtering, shows electrical telemetry (average/peak power, voltage, amps, phases), calculates session costs from your electricity rates, and supports per-session manual cost overrides.
- **Monthly stats, parking drain & battery health** — 6-month summaries (distance, efficiency, assisted-driving km when present, charging spend, Home vs Supercharger vs DC/AC share), monthly parking drain & cause breakdown, daily battery health trend (`range at 100%` and pack energy), touch-interactive SoC, daily/weekly distance, weekly energy, and share charts with exact values and dates on drag, plus a compact local Tesla API monthly credit usage bar at the bottom of Stats.
- **iOS-first PWA feel** — 5-tab translucent bottom bar (**Car**, **Map**, **Trips**, **Charging**, **Stats**), dark-first visual system with automatic light mode, speedometer pull-to-refresh, subtle view transitions, and sparing native haptic feedback (native iOS switch ticks on iOS 18+ / `navigator.vibrate` on Android, with a Settings toggle).
- **Eight interface languages** — the app follows the language of your phone or browser by default (English, Français, Español, Deutsch, Italiano, Português, Nederlands, and Polski). You can pick another language in Settings; numbers, dates, and push notifications follow the same choice.
- **Passkey sign-in & Settings**: WebAuthn / Face ID, no password, long-lived session, and a dedicated **Settings** screen (reached from the Car header gear button) for currency, electricity rates, **Places** (Home and custom named places with map picker and radius), tire pressure threshold, **Notifications**, language, haptics, and backup passkeys.
- **Self-hosted and single-user** — one small Node.js server you run yourself, plus the companion Fleet Telemetry stack in [`telemetry/`](telemetry/).

## Screenshots

<p align="center">
  <img src="docs/screenshots/car.png" alt="Car: live status pill, battery hero, security, climate, tires, battery, and software cards" width="160">
  <img src="docs/screenshots/car-tires.png" alt="Car Tires sheet: top-down tire pressure diagram and per-corner bar readings" width="160">
  <img src="docs/screenshots/map.png" alt="Map: live vehicle position and Sentry event markers on a dark vector map" width="160">
  <img src="docs/screenshots/trips.png" alt="Trips: recent drives with a header Filters button, distance, energy, Wh/km efficiency, assisted-driving share, and destination" width="160">
</p>

<p align="center">
  <img src="docs/screenshots/parking.png" alt="Parking drain: idle drain cards with kWh/km lost, %/day rate, cause chips, and Sentry counts" width="160">
  <img src="docs/screenshots/sentry.png" alt="Sentry event log: Aware and Panic triggers with filters and location preview" width="160">
  <img src="docs/screenshots/charging.png" alt="Charging: charger-type filter, electrical telemetry, and session cost tracking" width="160">
  <img src="docs/screenshots/stats.png" alt="Stats: monthly summary, parking drain breakdown, battery health trend, and activity charts" width="160">
</p>

<p align="center">
  <img src="docs/screenshots/notifications.png" alt="Settings Notifications: Web Push enrollment, per-type switches, thresholds, and quiet hours" width="160">
  <img src="docs/screenshots/settings.png" alt="Settings: charging prices, home location, tire threshold, haptics toggle, and passkeys" width="160">
  <img src="docs/screenshots/login.png" alt="Sign in: passkey sign-in screen" width="160">
</p>

<p align="center"><sub>Screenshots show the built-in mock/demo data, not a real Tesla.</sub></p>

## License

Vroom is released under the [PolyForm Noncommercial License 1.0.0](LICENSE) (see also the `Required Notice` at the top of that file). This is **source-available**, not [OSI](https://opensource.org/osd) open source: you may use, modify and share it for personal and other noncommercial purposes. **Commercial use** (including resale and paid hosting) requires a separate license from the copyright holder.

### Place name attribution

City and village labels come from [GeoNames](https://www.geonames.org/) (`cities500`), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Lookups run fully offline on your Vroom server against a bundled SQLite gazetteer, so coordinates never leave the server.

## Install

On a Linux machine that stays on (small VPS, NAS, Raspberry Pi 64-bit):

```sh
curl -fsSL https://usevroom.app/install.sh | sh
```

It installs everything in `~/vroom` and prints a link. Open it and follow the three steps to connect your car. Run the same command again to update.

Tesla itself requires:

- a Tesla account with two-factor authentication, and [an app of your own](https://developer.tesla.com/) with a payment method (Tesla credits $10 a month)
- a web address for the machine, for example a free [DuckDNS](https://www.duckdns.org) name
- ports 80, 443 and 8443 open to the internet, because the car connects directly to your machine

Details, backup and manual setup: [docs/INSTALL.md](docs/INSTALL.md).

## Development requirements

- **Node 24** (native TypeScript execution in dev, built-in `node:sqlite`)
- A hostname with HTTPS if you want to use passkeys on a phone (WebAuthn)

## Quick start (development, no car required)

```sh
npm install
cp .env.example .env          # optional: the defaults work locally
npm run dev:mock              # mock ingestor (:8797) + API (:8790) + Vite (:5173)
```

Open **http://localhost:5173** (use `localhost`, not `127.0.0.1`, because WebAuthn requires it).

If you prefer Docker and are on Linux, `docker compose -f docker-compose.dev.yml up` starts the same mock stack on the host network.

### Create the first passkey in dev

1. Open **http://localhost:5173**. A short code (`XXXX-XXXX`, valid 10 minutes) appears on `/setup`.
2. Approve it from a terminal:

```sh
echo <CODE> | npm run approve-setup -- -
```

(`npm run approve-setup -- <CODE>` also works, but the code is then visible in `ps`. Never approve a code you did not see on the owner’s screen.)

3. Return to the browser and confirm the passkey (valid 5 minutes after approval). To test empty trip/charge states, run `MOCK_EMPTY=1 npm run dev:mock`.

## Following a real Tesla: manual setup

The [installer](#install) does all of this for you. This is for people who already run their own reverse proxy or want each part under their control.

The dashboard talks to a **read-only** HTTP API (`UPSTREAM_URL`, default `http://127.0.0.1:8787`) with the routes `/latest`, `/trips`, `/trips/<id>/route`, `/charges`, `/parking`, `/sentry`, `/alerts`, `/battery`, `/events`, `/stats`, `/usage` and `/health`. This repository also includes a sanitized **telemetry** stack under [`telemetry/`](telemetry/) (official `tesla/fleet-telemetry`, Mosquitto, a Python ingestor, Caddy templates, and helper scripts).

End-to-end you will need, at minimum:

1. A Tesla account and an approved [developer application](https://developer.tesla.com/)
2. A payment method and a billing limit on that application
3. Your own domain (for example a DuckDNS hostname) with HTTPS
4. An EC P-256 key pair, with the public key served at `/.well-known/appspecific/com.tesla.3p.public-key.pem`
5. The domain listed in the application’s Allowed Origins, then partner registration
6. User OAuth and virtual-key pairing (`https://tesla.com/_ak/<domain>`)
7. The telemetry stack, plus a signed `fleet_telemetry_config` (valid about one year)
8. This dashboard behind the same HTTPS hostname, without breaking the public-key route

See [docs/DEPLOY.md](docs/DEPLOY.md) and [telemetry/README.md](telemetry/README.md).

## Scripts

| Script                       | Role                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                | API server (watch, `127.0.0.1:8790`) + Vite (`127.0.0.1:5173`), upstream = `UPSTREAM_URL`                                               |
| `npm run dev:mock`           | Same, with a mock ingestor on `127.0.0.1:8797` (`MOCK_EMPTY=1` for empty states, `MOCK_SCENARIO=driving` for active drive + navigation) |
| `npm run build`              | Compile the server (`dist/server`) and the PWA (`dist/web` + `sw.js`)                                                                   |
| `npm start`                  | Run the compiled server (`dist/server/main.js`)                                                                                         |
| `npm test`                   | Vitest suite + a check of the built service worker                                                                                      |
| `npm run typecheck`          | Typecheck Node, web and service worker                                                                                                  |
| `npm run lint`               | Biome + `typecheck`                                                                                                                     |
| `npm run approve-setup -- -` | Approve a reverse-pairing code (from stdin) for the first passkey                                                                       |
| `npm run cli -- <cmd>`       | `list-setup-requests`, `list-passkeys`, `reset-passkeys --confirm`, `vapid-generate <FILE>`                                             |

In production: `echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -` (see `docs/DEPLOY.md`).

## Configuration

Copy [`.env.example`](.env.example). Important variables:

- `ORIGIN` / `RP_ID` / `RP_NAME` — WebAuthn origin and relying party. `RP_NAME` defaults to `Vroom`.
- `APP_NAME` / `APP_SHORT_NAME` — product name shown in the PWA (defaults to `Vroom`).
- `OWNER_DISPLAY_NAME` — name stored with the single owner account (default `Owner`).
- `LOCALE` / `TIME_ZONE` — UI formatting (defaults `en-US` and `UTC`, which use 12-hour AM/PM times and month-day dates). Set `LOCALE=en-GB` and e.g. `TIME_ZONE=Europe/Madrid` for 24-hour times and day-month dates (`28 Nov 2026`).
- `UPSTREAM_URL` — read-only telemetry API, must be a loopback or private host.
- `HOST` — bind address; public and wildcard binds are refused unless `ALLOW_PUBLIC_BIND=1`.
- `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` — optional Web Push keys (leave unset to disable push notifications; generate directly to `.env` with `npm run cli -- vapid-generate .env --subject mailto:you@example.com`).
- `PUSH_POLL_INTERVAL_MS` — local ingestor poll interval for notification rules (default `60000`).
- `WEATHER_API_URL` — Open-Meteo endpoint called server-side only when parked with a window open (coordinates rounded to 2 decimals / ~1 km; default `https://api.open-meteo.com/v1/forecast`).
- `GEONAMES_PATH`: path to the bundled GeoNames `cities500` SQLite gazetteer for offline city/village labels (default `/app/gazetteer/cities500.sqlite`).

Architecture and threat model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Security

- The server refuses to bind `0.0.0.0`, `::`, or a public address (unless `ALLOW_PUBLIC_BIND=1`). It also refuses an `UPSTREAM_URL` that is not `http(s)` on a loopback or private host.
- Every `/api/*` endpoint requires a valid session (401 otherwise) and returns `Cache-Control: no-store`.
- The service worker caches only the static shell and never intercepts `/api/*`, `/auth/*` or `/healthz`.
- `.env` and `data/` are git-ignored. Never commit secrets, tokens, keys, certificates, or vehicle identifiers.

## Documentation

- [docs/INSTALL.md](docs/INSTALL.md) — one-command install: requirements, update, backup, troubleshooting
- [docs/DESIGN.md](docs/DESIGN.md) — UI/UX design system, IA, motion and haptics
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — architecture and threat model
- [docs/DEPLOY.md](docs/DEPLOY.md) — production deploy (Docker, systemd, Caddy)
- [telemetry/README.md](telemetry/README.md) — Fleet Telemetry stack
- [CHANGELOG.md](CHANGELOG.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md)
