# Vroom: architecture

Status: v1 design, scaffold in place. Implementation follows [TASKS.md](./TASKS.md).

## 1. Context

Single-user, a single Tesla. A local ingestor (the companion stack in `telemetry/`, not modified by the dashboard process) exposes a read-only JSON API on `http://127.0.0.1:8787`. This project adds:

- a small Node server that authenticates the owner with a passkey and proxies a fixed set of read-only GETs to the ingestor;
- a mobile-first, installable PWA (interface in eight European Latin-script languages, dark theme) that renders live status, map, trips, charges and stats.

```
 iPhone (PWA) ──HTTPS──> Caddy (docker, bridge net) ──HTTP──> vroom :8790 ──HTTP GET──> ingestor 127.0.0.1:8787
                          example.duckdns.org                (this repo, host net)                (read-only, untouched)
                                                                   └── ./data/auth.sqlite (own auth store)
```

Non-goals: multiple users, commands to the car, offline telemetry caching.

### v0.9.1 changes

- **Automatic place suggestions removed**: removed client-side place clustering (`computePlaceSuggestions`), suggestion prompts in Trips and Settings, `POST /api/places/dismissed-suggestions`, and `dismissedSuggestions` from `/api/settings` and `/api/places`. Schema v8 keeps the `dismissed_place_suggestions` table untouched (no destructive migration). Manual place creation from Settings, from a trip, and from the car's last position is unchanged.

### v0.9.0 additions

- **Named places (`places`, `dismissed_place_suggestions`, `src/shared/places.ts`, `src/server/places/*`)**:
  - **Schema v8 (additive)**: `places(id, kind, name, icon, lat, lon, radius_m, created_at, updated_at)` in `DATA_DIR/auth.sqlite`, with a unique partial index `places_single_home` (`WHERE kind = 'home'`) and `dismissed_place_suggestions(cluster_key, dismissed_at)`. Migration v8 copies existing `homeLat`, `homeLon`, and `homeRadiusM` settings into the single `kind = 'home'` row when Home is configured (and creates nothing when unset). No ingestor or telemetry table changes.
  - **Home mirror**: `settings` keys `homeLat`, `homeLon`, and `homeRadiusM` stay in sync with the `kind = 'home'` row in both directions inside a single SQLite transaction. Editing or deleting Home via `/api/places/:id` rewrites the three settings keys; updating those keys via `POST /api/settings` upserts or deletes the Home row. This keeps charging classification (`home` stays reserved for Home), the evening unplugged reminder, legacy `home_*` filters, and rollback to v0.8.0 working without drift.
  - **Authenticated API**: `GET /api/places`, `POST /api/places`, `PATCH /api/places/:id`, `DELETE /api/places/:id`, and `POST /api/places/dismissed-suggestions`, all behind `requireSession`, `no-store`, rate limiting, and Origin + JSON CSRF checks for mutations. `kind` is never client-settable; deleting Home requires `{ confirm: true }`; coordinates are never logged or returned in error messages. `GET /api/settings` includes `places` and `dismissedSuggestions` so the web client needs no extra round trip at startup.
  - **Matching and suggestions**: `matchPlace()` resolves overlapping places deterministically (closest centre, then smaller radius, then Home, then lowest `id`) on read across trips, charges, parking, and Sentry. `computePlaceSuggestions()` clusters loaded endpoints purely client-side (`eps = 150 m`, at least 3 visits across at least 2 distinct trips/sessions outside existing places) and never auto-creates places; dismissals store opaque hashed cluster keys with no coordinates.
  - **Extension hook**: each place has a stable integer `id`. Future per-place charging tariffs and per-place alerts will reference `places.id` without changing the core table.

### v0.8.0 additions

- **Exact trip routes (`trip_route_points`, `GET /trips/<id>/route`, `GET /api/trips/:id/route`, `src/web/lib/trip-route.ts`)**:
  - **Data flow**: While a trip is open, valid `Location` samples (finite lat in `[-90, 90]`, lon in `[-180, 180]`, not invalid/null, not `(0, 0)`) are appended to `trip_route_points(trip_id, seq, ts, lat, lon)` (`PRIMARY KEY (trip_id, seq) WITHOUT ROWID`, `ON DELETE CASCADE` to `trips(id)`). At trip close, `finalize_trip_route()` guarantees the final position is included, drops consecutive duplicates, and evenly downsamples to at most 2,000 points per trip while preserving exact first and last points.
  - **Backfill**: On ingestor startup, `backfill_trip_routes()` rebuilds routes inside a single transaction for every trip that has zero route points from `telemetry_events` `Location` rows in `[started_at - 2s, ended_at + 2s]` (using `now` for open trips), scanning the existing `(vin, signal_name, ts)` index. Safely repeatable; trips with no recorded positions stay at zero points.
  - **Proxy, caching, and privacy**: `GET /api/trips/:id/route` accepts only positive safe integers with zero query parameters, sits behind `requireSession`, `no-store`, rate limiting, timeout, and the 5 MB response cap, and forwards to `/trips/<id>/route`. The ingestor scopes lookups to the expected VIN but never echoes the VIN or other trip fields. `TripMiniMap` fetches lazily only when a closed trip card is expanded, with a bounded in-memory cache (100 trips) and `AbortController` cleanup, falling back quietly to the dashed start-to-end line on failure, fewer than 2 points, or open trips. No external host and no CSP `connect-src` change.
- **Tesla Fleet API monthly usage estimate (`tesla_api_usage`, `GET /usage`, `GET /api/usage`, `src/shared/tesla-usage.ts`)**:
  - **Data flow**: `GET /usage` counts `telemetry_events` rows for the scoped VIN in the current UTC calendar month via an index range scan on `(vin, ts)` excluding server-generated `connectivity` (keeping `alert:*` rows included as a conservative upper bound), combined with local counters in `tesla_api_usage(month, kind, count)` (`kind IN ('command','data','wake')`). Returns `{month, streaming_signals, commands, data_requests, wakes, as_of}` with no VIN or coordinates.
  - **Optional CLI**: `ingestor.py record-api-call <command|data|wake> [count]` upserts the current UTC month counter; the HTTP API remains strictly read-only.
  - **Estimate method and limits**: `estimateUsage()` in `src/shared/tesla-usage.ts` applies official `developer.tesla.com` rates as of 1 Dec 2026 (150,000 streaming signals, 1,000 commands, 500 data requests, or 50 wakes per $1 USD against the $10/month free credit). It is a local estimate only: calls made outside this server are not counted, and Tesla's invoice is authoritative.
- **Speedometer pull-to-refresh (`src/web/lib/pull-to-refresh.ts`, `PullGauge.tsx`, `PullToRefresh.tsx`)**: Semicircular SVG gauge driven via `requestAnimationFrame` and CSS custom properties (`transform` and `opacity` only, no animated height, `transform: none` when idle so fixed overlays stay viewport-anchored), 600 ms minimum loading display, 250 ms smooth retract, chart-origin touch rejection (preserving v0.7.0 chart scrubbing), and reduced-motion static fallback.
- **Service worker (`shell-v5-*`)**: Cache namespace includes `MANIFEST.version`, so the 0.8.0 build invalidates the previous shell automatically.

### v0.7.1 additions

- **Friendly vehicle alert names (`src/shared/alerts.ts`)**: maps full Tesla ECU-prefixed names and suffixes across all 8 locales, strips ECU prefixes before lookup, only humanizes clean unknown names in English, and falls back to a localized generic alert so raw ECU codes never appear in the Alerts UI or push notifications.
- **Push localization & copy**: `low_battery` is localized through `PushI18n`; `refreshPushSubscriptionLocale()` silently refreshes an existing device subscription's locale after settings load and on language changes without re-prompting for permission; all `push.*` strings across 8 locales were tightened.
- **Auth DB schema v7**: additive nullable `title` and `body` columns on `notification_log` recording the rendered copy of the first successfully delivered payload per sent notification.

### v0.7.0 additions

- **Touch-interactive Stats charts (`src/web/lib/chart-scrub.ts`, `src/web/components/Charts.tsx`)**: all four hand-written SVG/HTML chart components (`LineChart`, `BarChart`, `ChargingShareBar`, `ParkingDrainCauseBar`) support touch/pointer scrubbing and keyboard inspection with zero third-party charting libraries. Interactive surfaces set `touch-action: pan-y` and lock horizontal scrubbing only after an 8 px axis-disambiguated movement threshold (or brief hold), preserving native vertical iOS Safari scrolling and pull-to-refresh.
- **Service worker (`shell-v5-*`)**: cache namespace includes `MANIFEST.version`, so the 0.7.0 build invalidates the previous shell automatically.

### v0.6.0 additions

- **UI language**: Settings stores `language` (`auto` or a supported locale). The PWA follows `navigator.languages` when auto, persists the choice, sets `document.documentElement.lang`, and formats numbers/dates with the matching European BCP 47 tag while keeping the server `TIME_ZONE`. Web Push payloads are localized at delivery (fixed language when not auto, otherwise the subscription locale).
- **Auth DB schema v6**: additive `push_subscriptions.locale` column.
- **Service worker (`shell-v5-*`)**: cache namespace still includes `MANIFEST.version`, so the 0.6.0 bump invalidates the previous shell.

### v0.5.1 additions

- **Trips header Filters control**: the Drives filter entry point is a header icon button beside Refresh (hidden on Parking/Sentry). Quick presets live at the top of the filter sheet; the list no longer reserves a standing chip row.

### v0.5.0 additions

- **Client-side Trips filters & offline country (`src/web/lib/trip-filters.ts`, `src/web/lib/country.ts`)**: Drives on `/trips` fetch up to `limit=1000` from `/api/trips` and filter/sort entirely in the browser with URL query-parameter persistence. Country lookup runs 100% offline via bundled boundaries from `@rapideditor/country-coder` (ISC license) on `start_lat/lon` and `end_lat/lon` only — no external geocoder, no network call with coordinates, and no CSP `connect-src` change.
- **Service worker (`shell-v5-*`)**: precache namespace bumped for the v0.5.0 web bundle; `/api/*`, `/auth/*`, and `/healthz` remain strictly pass-through.

### v0.4.0 additions

- **Zero-dependency Web Push (VAPID + `aes128gcm`)**: `src/server/push/webpush.ts` implements RFC 8292 (ES256 VAPID JWT) and RFC 8291 / RFC 8188 (`aes128gcm` ECDH P-256 + HKDF-SHA256 + AES-128-GCM) directly on Node 24's built-in `node:crypto` and `fetch` (zero additional runtime npm packages). Push endpoints are validated as `https://` on public hosts (SSRF guard).
- **Local notification rule engine**: `src/server/push/engine.ts` polls the local ingestor read API every `PUSH_POLL_INTERVAL_MS` (default 60 s) only while VAPID is configured and at least one subscription exists; it never calls Tesla and never wakes the car. Supports 8 alert types, quiet hours in `TIME_ZONE`, critical bypasses (Sentry Panic default on), stable persisted dedupe, per-type cooldowns, global hourly cap (12/h), and automatic 404/410 subscription cleanup. Rain checks call Open-Meteo server-side (`src/server/push/weather.ts`) **only** when parked with a window open, using coordinates rounded to 2 decimal places (~1 km) and cached for 15 minutes; no client CSP `connect-src` change is needed.
- **Auth DB schema v5**: additive tables `push_subscriptions`, `notification_state`, and `notification_log` in `DATA_DIR/auth.sqlite`; notification preferences live under the `notifications` key in `settings`.
- **Ingestor v0.4.0**: additive tables `parking_sessions` (`GET /parking`) and `sentry_events` (`GET /sentry`), plus additive `trips.assisted_*` columns (`MilesSinceReset` / `SelfDrivingMilesSinceReset`, fields 258–259, HW4 / firmware `2025.44.25.5+`). Both `/api/parking` and `/api/sentry` are proxied behind the existing session guard and query whitelist (`vin`, `limit`).
- **Push API routes**: `GET`/`POST`/`DELETE /api/push/subscription` and rate-limited `POST /api/push/test` (5 / 5 min), all behind `no-store`, `requireSession`, and `requireJsonMutationFromOrigin` CSRF checks on `POST`/`DELETE`.
- **Service worker (`shell-v4-*`)**: handles `push` and `notificationclick` with same-origin deep-link validation (falling back to `/` on any non-relative or cross-origin URL) while keeping `/api/*`, `/auth/*`, and `/healthz` strictly pass-through.

## 2. Decisions at a glance

| Topic          | Choice                                                           | Main reason                                                                                                         |
| -------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Language       | TypeScript, strict, erasable syntax only                         | Types across server, shared contracts and UI; runs natively on Node 24                                              |
| Server runtime | Node 24, native type stripping in dev, `tsc` emit for prod       | No `tsx`/`ts-node` dependency                                                                                       |
| HTTP framework | Hono + `@hono/node-server`                                       | Zero transitive deps, Web `Request`/`Response`, in-process tests via `app.request()`                                |
| WebAuthn       | `@simplewebauthn/server` / `@simplewebauthn/browser`             | De facto standard, maintained, typed                                                                                |
| Auth store     | `node:sqlite` (built in), WAL, file `DATA_DIR/auth.sqlite`       | No native addon build; atomic transactions; CLI and server can share the file                                       |
| Frontend       | Preact + Vite, no router/state library                           | ~5 KB runtime, JSX + hooks for 7 stateful views; Vite gives dev proxy and hashed assets                             |
| Charts         | Hand-written SVG components                                      | Three simple charts; no chart library, CSS theming, CSP-clean                                                       |
| Map            | MapLibre GL JS bundled from npm, OpenFreeMap `dark` vector style | No CDN script, no account or API key; `script-src 'self'` holds and the worker is served from `'self'` (no `blob:`) |
| Service worker | Hand-written, precache list injected by a 30-line Vite plugin    | No Workbox; explicit "never cache /api or /auth" rule                                                               |
| Tests          | Vitest                                                           | Same transform pipeline as Vite; one dev dependency                                                                 |
| Lint/format    | Biome + `tsc`                                                    | One binary instead of the ESLint + Prettier plugin tree                                                             |
| Deployment     | Docker compose (host network) or systemd, Caddy in front         | Caddy already terminates TLS for the domain                                                                         |

Runtime dependencies: `hono`, `@hono/node-server`, `@simplewebauthn/server`, plus browser-bundled `preact`, `@simplewebauthn/browser`, `maplibre-gl` (ships its own TypeScript types). Dev: `typescript`, `vite`, `vitest`, `@biomejs/biome`, `@types/node@24`.

### Why these and not the alternatives

- **Hono vs Fastify.** Both work. Fastify brings ~50 transitive packages and its own plugin model (cookies, rate limit, static, helmet each a plugin). Hono has none, and its middleware is plain functions we write in a few lines each (rate limit, CSRF, headers), which keeps the security-relevant code in this repo and readable.
- **`node:sqlite` vs `better-sqlite3` vs JSON file.** A JSON file races when the CLI (`approve-setup`, `reset-passkeys`) writes while the server runs. `better-sqlite3` needs a native build (slower Docker builds, toolchain in the image). `node:sqlite` ships with Node 24 and gives the same synchronous API; it is still marked "release candidate" in Node 24, but we use only `exec`/`prepare`/`get`/`all`/`run`. Everything goes through the `AuthStore` interface, so swapping to `better-sqlite3` would touch one file.
- **Preact vs vanilla TS.** Vanilla works for one screen; for 7 views with loading/error/empty states, polling, auth gating and a tab bar, hand-rolled DOM updates turn into an ad-hoc framework. Preact costs ~5 KB gzipped and needs no plugin (Vite's Oxc transform handles JSX with `importSource: 'preact'`).
- **Native TS execution.** Node 24 strips types without a flag. Constraints: no `enum`, `namespace` or parameter properties (`erasableSyntaxOnly` enforces this), relative imports carry the `.ts` extension, and `tsc` rewrites them to `.js` on emit (`rewriteRelativeImportExtensions`).

## 3. Folder layout

```
.
├── docs/                    ARCHITECTURE.md, TASKS.md, DEPLOY.md (to write)
├── scripts/dev.ts           dev orchestrator: API (watch) + Vite (+ mock upstream)
├── src/
│   ├── shared/              isomorphic, no DOM or Node imports
│   │   ├── upstream-types.ts    ingestor response types + endpoint whitelist
│   │   ├── auth-api.ts          /auth/* request/response contract + error codes
│   │   ├── signals.ts           signal names, LiveStatus view model, parseLatest()
│   │   └── units.ts             miles→km, mph→km/h, number parsing
│   ├── server/
│   │   ├── main.ts              entry: config → store → createApp → listen
│   │   ├── app.ts               createApp(deps): middleware order + route mounting
│   │   ├── config.ts            env parsing + validation (fails fast)
│   │   ├── cli.ts               approve-setup | list-setup-requests | list-passkeys | reset-passkeys --confirm
│   │   ├── logger.ts            JSON-lines logger (no secrets, ever)
│   │   ├── auth/                store, types, crypto, setup-pairing, sessions,
│   │   │                        challenges, webauthn, middleware, routes
│   │   ├── http/                env (Hono types), security-headers, csrf,
│   │   │                        rate-limit, client-ip, static
│   │   └── proxy/               upstream client + whitelisted /api routes
│   ├── mock/                    mock ingestor (npm run dev:mock) + fixtures
│   ├── web/                     Vite root (Preact app)
│   │   ├── index.html, main.tsx, app.tsx, router.ts, api.ts, auth.ts
│   │   ├── views/               Live, Map, Trips, Charges, Stats, Login, Setup
│   │   ├── components/          TabBar, (to add) Card, Stat, EmptyState, charts…
│   │   ├── lib/                 format (fr-FR, Europe/Madrid), use-polling, map (style URL), maplibre (worker, markers)
│   │   ├── styles/app.css
│   │   └── public/              manifest.webmanifest, icons/
│   └── sw/sw.ts                 service worker (own tsconfig: WebWorker lib)
├── test/                    vitest: server/, shared/, web/, helpers/
├── dist/                    build output (git-ignored): server/, shared/, web/
└── data/                    runtime auth DB (git-ignored)
```

Three TypeScript projects, so each file is checked with the right `lib`:
`tsconfig.json` (Node: server, shared, mock, scripts, tests), `src/web/tsconfig.json` (DOM), `src/sw/tsconfig.json` (WebWorker). `tsconfig.build.json` emits server + shared to `dist/`.

## 4. HTTP API

The server listens on `HOST:PORT` (default `127.0.0.1:8790`). `config.ts` refuses a wildcard `HOST`, and any `HOST` that is not loopback or private (RFC1918, link-local, 100.64/10) unless `ALLOW_PUBLIC_BIND=1` is set (logged as a warning at startup). `UPSTREAM_URL` must be an `http(s)` URL on a loopback or private host. Middleware order (see `src/server/app.ts`): security headers → client IP → no-store → per-prefix rate limit → CSRF (POST) → session (for `/api`) → routes.

### Public

| Method | Path                                                            | Response                                                                   |
| ------ | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| GET    | `/healthz`                                                      | `{ok:true}`. Liveness only; does not call the upstream or reveal anything. |
| GET    | `/`, `/map`, `/trips`, `/charges`, `/stats`, `/login`, `/setup` | `index.html` (SPA fallback)                                                |
| GET    | `/assets/*`, `/sw.js`, `/manifest.webmanifest`, `/icons/*`      | static files                                                               |

Static files contain no data; the shell renders the login screen when `/auth/status` says unauthenticated.

### Auth (`/auth/*`, rate limited, `Cache-Control: no-store`)

| Method | Path                     | Body         | Success                             | Notes                                           |
| ------ | ------------------------ | ------------ | ----------------------------------- | ----------------------------------------------- |
| GET    | `/auth/status`           |              | `AuthStatus`                        | `{authenticated, setupRequired, canAddPasskey}` |
| POST   | `/auth/setup/request`    | `{}`         | `{code, expiresAt}` + setup cookie  | reverse pairing; only when 0 passkeys           |
| POST   | `/auth/setup/status`     | `{}`         | `{state, expiresAt?}`               | `pending \| approved \| expired`; needs cookie  |
| POST   | `/auth/register/options` | `{}`         | creation options JSON + flow cookie | gate below                                      |
| POST   | `/auth/register/verify`  | `{response}` | `{ok:true}` + session cookie        | first registration logs in & wipes requests     |
| POST   | `/auth/login/options`    | `{}`         | request options JSON + flow cookie  | discoverable, no allowCredentials               |
| POST   | `/auth/login/verify`     | `{response}` | `{ok:true}` + session cookie        |                                                 |
| POST   | `/auth/logout`           | `{}`         | `{ok:true}`, cookie cleared         |                                                 |

Errors are `{error: AuthErrorCode}` (see `src/shared/auth-api.ts`).

### Data proxy (`/api/*`, session required, `Cache-Control: no-store`)

| Method | Path           | Allowed query            | Upstream   |
| ------ | -------------- | ------------------------ | ---------- |
| GET    | `/api/latest`  | `vin`                    | `/latest`  |
| GET    | `/api/trips`   | `vin`, `limit`           | `/trips`   |
| GET    | `/api/charges` | `vin`, `limit`           | `/charges` |
| GET    | `/api/events`  | `vin`, `limit`, `signal` | `/events`  |
| GET    | `/api/stats`   | `vin`                    | `/stats`   |
| GET    | `/api/health`  |                          | `/health`  |

Rules:

- Every `/api/*` and `/auth/*` response carries `Cache-Control: no-store`, whatever the status: an app-level wrapper in `app.ts` is mounted before the rate limiter, CSRF guard and session check, so 400/401/403/404/405/413/429 are covered too.
- No session → `401 {error:"unauthenticated"}`; the upstream is not contacted.
- Path is matched against the fixed list (`UPSTREAM_ENDPOINTS`); anything else → 404. The upstream URL is built from `UPSTREAM_URL` + endpoint name, never from the request path.
- Query: unknown keys → 400; `vin` must match `^[A-HJ-NPR-Z0-9]{17}$`; `limit` integer 1..1000; `signal` `^[A-Za-z0-9_:.-]{1,64}$`. Re-encoded with `URLSearchParams`.
- Only `GET`; no request headers or cookies forwarded; redirects not followed; timeout `UPSTREAM_TIMEOUT_MS`; body size capped (5 MB).
- Upstream body is passed through unchanged with its status; network error/timeout → `502 {error:"upstream_unavailable"}`.

## 5. Authentication

### 5.1 Identity

One owner row with a random 32-byte WebAuthn user handle (`owner.user_id`). It survives `reset-passkeys`, so re-registering on the same iPhone replaces the old passkey in iCloud Keychain instead of adding a duplicate.

WebAuthn parameters: `rpID = RP_ID`, `expectedOrigin = ORIGIN` (both from env, never from `Host`/`X-Forwarded-*`), `residentKey: "required"`, `userVerification: "required"` (Face ID), `attestationType: "none"`, algorithms ES256 (-7) and RS256 (-257), challenge timeout 60 s.

### 5.2 Reverse pairing (first passkey only)

_(Changelog: replaced the earlier bearer-URL setup-token flow so no secret ever leaves the server.)_

1. When no passkey exists (`setupRequired: true`), `/setup` calls `POST /auth/setup/request` (`{}`). The server generates an 8-character human code from an unambiguous 31-char alphabet (`23456789ABCDEFGHJKMNPQRSTUVWXYZ`, no `0/O/1/I/L`, displayed as `XXXX-XXXX`, generated via `crypto.randomInt`) and a 256-bit random pending-request secret. Only SHA-256 hex digests of both are stored in `setup_requests`, with a 10-minute expiry. The pending secret is placed in an `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900` cookie (`__Host-tsetup`, or `tsetup` on plain-http localhost dev; 900 s = request TTL + approval window, so a late approval is still reachable).
2. Re-requesting from the same browser (carrying its existing setup cookie) atomically replaces that browser's previous request (its row is deleted before counting). At most **2 active requests per client IP** may exist (grouped by `sha256(clientIp)`, never the raw IP), and **5 globally** as a backstop; beyond either the server answers `429 {error: "capacity_reached"}` (distinct from the per-IP rate limiter's `rate_limited`). Expired rows are purged automatically. The row also stores a sanitized, 60-char User-Agent hint so the operator can match the requester (`list-setup-requests`).
3. The page displays the code prominently ("Share this code with the operator") and polls `POST /auth/setup/status` every ~2 s with the setup cookie. Missing, unknown, or expired cookies return `{state: "expired"}`.
4. The owner reads the code to the operator, who runs `echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -` (`approve-setup <CODE>` still works but exposes the code in `ps`; `npm run approve-setup -- -` in dev) on the server. The CLI reads the code from stdin, rejects any non-ASCII input, strips spaces/dashes and uppercases a-z, performs a constant-time hash comparison over active pending rows, marks the match approved with a 5-minute window, and prints a confirmation without any secrets plus the reminder never to approve a code not seen on the owner's own screen. `list-setup-requests` lists active requests (id prefix, state, created, expires, sanitized User-Agent hint — never hashes or IPs).
5. Once `POST /auth/setup/status` returns `approved`, the owner taps to create their passkey. `POST /auth/register/options` and `POST /auth/register/verify` require an approved, unexpired setup request matching the `__Host-tsetup` cookie. `AuthStore.registerFirstPasskey()` runs one `BEGIN IMMEDIATE` transaction: re-check zero passkeys, re-check the approved request, insert the passkey, and delete all rows from `setup_requests`. Two racing registrations cannot both succeed. On success, the setup cookie is cleared (`Max-Age=0`) and the owner is logged in immediately.

After the first passkey, `/auth/setup/*` and `/auth/register/*` return `403 registration_closed` except for a logged-in owner adding a backup passkey (`ALLOW_ADDITIONAL_PASSKEYS=true`, default). `reset-passkeys --confirm` deletes all passkeys, sessions (FK cascade), and pending setup requests, reopening reverse pairing. Shell access to the server is the root of trust for recovery.

#### One-time setup link

`cli setup-link` (run by the installer) prints `ORIGIN/setup#link=<256-bit token>`. The browser posts the token to `POST /auth/setup/link`, which creates an already approved pairing request for that browser. Only the token's hash is stored (`setup-link.json`, mode 600), it lasts one hour, it is refused once a passkey exists, and the fragment never reaches a server log. Holding the link is equivalent to running `approve-setup`.

### 5.3 Login

`POST /auth/login/options` → options with empty `allowCredentials` (usernameless), challenge stored under a random flow id in an HttpOnly cookie (`__Host-tflow`, Max-Age 120). The server-side challenge TTL is 120 s: above the 60 s ceremony timeout advertised to the browser, so a flow id is useless soon after the ceremony would have ended. The browser calls `startAuthentication`; `POST /auth/login/verify` takes the challenge, looks up the passkey by `response.id` (unknown → 400 `unknown_credential`), verifies with `requireUserVerification: true`, stores the new sign counter and `last_used_at`, and creates a session. Counter rule (handled by simplewebauthn): if both stored and received counters are non-zero and received ≤ stored, reject (cloned authenticator). Apple passkeys always report 0, which is accepted.

### 5.4 Sessions

- Id: 32 random bytes, base64url, only in the cookie. The DB stores `sha256(id)`.
- Cookie: `__Host-tsid=<id>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`. With a plain-http localhost origin the cookie is `tsid` without `Secure` (browsers reject `__Host-` without `Secure`). `config.ts` refuses `COOKIE_SECURE=false` for non-localhost origins.
- Lifetime: `SESSION_TTL_DAYS` (365). Sliding renewal: on any authenticated request, if `now - renewed_at > SESSION_RENEW_AFTER_HOURS` (24), set `expires_at = now + ttl`, `renewed_at = now`, and re-send the cookie. This writes the DB at most once a day per session.
- Expired rows are deleted when encountered and by `purgeExpired()` at startup and hourly.
- Logout deletes the row and sends `Max-Age=0`.

### 5.5 CSRF

All state-changing endpoints are `POST /auth/*`. `requireJsonPostFromOrigin` enforces: `Content-Type: application/json` (HTML forms can't send it without CORS preflight), `Origin` present and exactly equal to `ORIGIN`, and `Sec-Fetch-Site` = `same-origin` when present (`none` and `cross-site` are rejected). `SameSite=Lax` is a second layer. `/api/*` is GET-only and returns JSON without CORS headers, so other origins cannot read it.

Request bodies on `/auth/*` are capped at 64 KB (`src/server/http/body.ts`): a declared `Content-Length` over the cap is answered `413 payload_too_large` before the body is read, and the JSON reader enforces the same cap on the bytes it actually reads, so chunked encoding or a missing `Content-Length` cannot bypass it. The largest legitimate body is a WebAuthn attestation response (a few KB).

### 5.6 Rate limiting

In-memory fixed window keyed by client IP: `/auth/setup/request` 10 / 5 min, `/auth/setup/status` 60 / min (generous enough for 2 s polling, bounded against abuse), all other `/auth/*` 20 requests / 5 min, `/api/*` 300 / min. Over the limit → `429` + `Retry-After`. Expired buckets are swept once per window whatever their number, so the map stays bounded to about one window of distinct IPs. Client IP: the socket peer, or the right-most untrusted `X-Forwarded-For` entry when the peer is in `TRUSTED_PROXIES`. Forwarded headers are used for nothing else.

### 5.7 Security headers

Set on every response (`src/server/http/security-headers.ts`):

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data: https://tiles.openfreemap.org;
  font-src 'self'; connect-src 'self' https://tiles.openfreemap.org; manifest-src 'self'; worker-src 'self';
  base-uri 'none'; form-action 'self'; frame-ancestors 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()
Strict-Transport-Security: max-age=31536000   (only when cookies are Secure)
```

The single map host (`TILE_HOSTS`, derived from `DARK_STYLE_URL` in `web/lib/map.ts`, enforced by `test/web/map.test.ts`) is needed in `connect-src` for the style JSON, TileJSON, vector tiles and glyph PBFs, and in `img-src` for sprites and raster tiles.

No inline scripts or styles are emitted (`assetsInlineLimit: 0`). Preact and MapLibre set styles through CSSOM (`el.style`), which CSP does not restrict, so `'unsafe-inline'` is not needed. Never use `dangerouslySetInnerHTML`, and render MapLibre popups from text, not HTML. MapLibre's worker is pointed at the published `maplibre-gl-worker.mjs` via `setWorkerUrl()` (`web/lib/maplibre.ts`), emitted by Vite as a same-origin asset, so `worker-src 'self'` is enough and no `blob:` or `data:` worker is ever created.

### 5.8 Logging

JSON lines. Request log fields: method, path **without query string**, status, duration, client IP. Never log cookies, `Authorization`, pairing codes, setup secrets, session ids, WebAuthn payloads, or coordinates. Neither the server nor the CLI ever prints secrets.

## 6. Threat model

Assets: the car's location history and live position (privacy), the ability to read them (session), the passkey registration slot.

| Threat                                                        | Mitigation                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Internet attacker opens `/setup` before the owner             | Attacker gets their own pairing code, which is never approved unless the operator approves that exact code (the operator verifies the code shown on the owner's screen); closed once registered                                                                                                                                                    |
| Another browser tries to claim an approved pairing            | Each request is bound to a 256-bit `HttpOnly; Secure; SameSite=Strict` pending-secret cookie (`__Host-tsetup`); without that cookie a browser cannot read `approved` or register                                                                                                                                                                   |
| Pairing code intercepted or overheard                         | The ~40-bit code is not a bearer secret: approval is server-side only (CLI), and registration still requires the matching browser's `__Host-tsetup` cookie; 5 min window after approval                                                                                                                                                            |
| Flooding `/auth/setup/*` to exhaust storage or DoS setup      | Per-IP rate limits (`/auth/setup/request` 10 / 5 min, `/auth/setup/status` 60 / min) + per-browser replacement + **cap of 2 active requests per client IP** (`sha256(ip)` grouping key) + global cap of 5 as a backstop (429 `capacity_reached` beyond either) + automatic purge of expired rows. One IP cannot lock the owner out of first setup. |
| Session id brute force                                        | 256-bit randomness; auth rate limit                                                                                                                                                                                                                                                                                                                |
| Memory exhaustion through huge unauthenticated `/auth` bodies | 64 KB cap: `Content-Length` pre-check (413) and byte-counted streaming read                                                                                                                                                                                                                                                                        |
| Session theft via XSS                                         | HttpOnly cookie; strict CSP with `script-src 'self'`; no third-party scripts (map data is fetched, never executed); Preact escapes text                                                                                                                                                                                                            |
| Session theft on the network                                  | `Secure`, HSTS, `__Host-` prefix (no Domain, Path=/)                                                                                                                                                                                                                                                                                               |
| CSRF / login CSRF                                             | Origin check + JSON-only POST + SameSite=Lax                                                                                                                                                                                                                                                                                                       |
| Clickjacking                                                  | `frame-ancestors 'none'`, `X-Frame-Options: DENY`                                                                                                                                                                                                                                                                                                  |
| Open proxy / SSRF via `/api`                                  | Fixed endpoint list, validated query, GET only, base URL from config, no redirects                                                                                                                                                                                                                                                                 |
| Rate-limit evasion with spoofed `X-Forwarded-For`             | Header trusted only from `TRUSTED_PROXIES`                                                                                                                                                                                                                                                                                                         |
| Sensitive data cached on the phone                            | SW never intercepts `/api` or `/auth`; responses `no-store`                                                                                                                                                                                                                                                                                        |
| Auth DB copied                                                | Contains only hashes of secrets and public keys; `data/` mode 0700, git-ignored                                                                                                                                                                                                                                                                    |
| Cloned authenticator                                          | Sign counter check when the authenticator implements counters                                                                                                                                                                                                                                                                                      |
| Lost iPhone                                                   | Passkeys sync via iCloud Keychain; optional backup passkey; server-side `reset-passkeys`                                                                                                                                                                                                                                                           |
| Real location in the repo                                     | Fixtures use a generic Valencia city-centre coordinate and a fake VIN; repo is private                                                                                                                                                                                                                                                             |
| Accidental public bind                                        | `config.ts` rejects wildcards and any `HOST` that is not loopback/private unless `ALLOW_PUBLIC_BIND=1`; docs bind to loopback or the docker bridge IP only                                                                                                                                                                                         |

Out of scope: a compromised server host or root user (they own the ingestor DB anyway), a compromised upstream ingestor (trusted local process), DDoS.

### Tesla connection (all-in-one install)

Enabled by `TESLA_SIGNING_PROXY`; `/api/tesla/*` requires a session, plus the JSON/Origin guard for changes.

- `data/vroom/tesla.json` (mode 600) holds the Tesla client secret and the owner's tokens in clear: the server needs them unattended, so encrypting them with a key on the same disk would protect nothing. No response ever contains them.
- Requested scopes are read-only (`vehicle_device_data vehicle_location`), so stolen tokens cannot send commands.
- The private key trusted by the car is readable only by the `signer` container (Tesla's `tesla-http-proxy`), which is not published. The dashboard asks it to sign over TLS with a private CA.
- The OAuth `state` is single use, lives 15 minutes in memory, and is redeemed by a same-origin POST from a signed-in session, not by the redirect itself.

## 7. Auth store data model

`DATA_DIR/auth.sqlite`, schema versioned with `PRAGMA user_version` (`MIGRATIONS` in `src/server/auth/store.ts`). Times are epoch milliseconds UTC.

| Table            | Columns                                                                                                                                                                                                    | Notes                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `owner`          | `id=1`, `user_id` (base64url 32 B), `user_name`, `created_at`                                                                                                                                              | single row                                                  |
| `passkeys`       | `id` (credential id, PK), `public_key` BLOB, `counter`, `transports` JSON, `device_type`, `backed_up`, `label`, `created_at`, `last_used_at`                                                               |                                                             |
| `setup_requests` | `id` (16 hex, PK), `code_hash` (sha256 hex, UNIQUE), `secret_hash` (sha256 hex, UNIQUE), `ip_hash` (sha256 of client IP, v3), `user_agent` (sanitized hint, v3), `created_at`, `expires_at`, `approved_at` | max 2 active rows per IP, 5 globally; wiped on registration |
| `sessions`       | `id_hash` (sha256 hex, PK), `credential_id` → `passkeys.id ON DELETE CASCADE`, `created_at`, `renewed_at`, `expires_at`, `user_agent`                                                                      | index on `expires_at`                                       |

WebAuthn challenges are not persisted: they live in `MemoryChallengeStore` (2 min TTL, single use). A restart only makes an in-progress ceremony fail.

SHA-256 without salt is correct here: the inputs are 256-bit random values, so there is nothing to dictionary-attack.

## 8. Frontend

### 8.1 Structure

- `main.tsx` renders `<App/>` and registers `/sw.js` in production builds.
- `app.tsx` boots with `GET /auth/status`: `setupRequired` → Setup view; unauthenticated → Login view; otherwise the tab shell. Any `401` from `api.ts` (`onUnauthenticated`) drops back to Login.
- `router.ts`: history API, French paths (`/`, `/map`, `/trips`, `/charges`, `/stats`, `/login`, `/setup`). The list is mirrored in `server/http/static.ts`.
- `api.ts`: typed `apiGet(endpoint, query)` over `UpstreamResponseMap`.
- `auth.ts`: passkey ceremonies with `@simplewebauthn/browser`.
- `lib/use-polling.ts`: fetch + interval while `document.visibilityState === "visible"`, refetch on return to foreground, abort on unmount.
- `lib/map.ts`: basemap constants (`DARK_STYLE_URL`, `DEFAULT_CENTER`, `DEFAULT_ZOOM`). **MapLibre uses `[lng, lat]`**, the opposite of Leaflet: the car is plotted at `[lon, lat]` everywhere, including the trip mini-maps. `lib/maplibre.ts` wires the same-origin worker (`setWorkerUrl`) and builds marker elements styled from `app.css`.
- No global store: each view owns its data via hooks; a small context can hold `AuthStatus`.

### 8.2 Views

| View          | Data                                                | Content                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status (Live) | `/api/latest` every 30 s                            | Battery % (big) + charge limit, range km, charge state + power kW (AC/DC) + time to full, locked, sentry, inside/outside °C, gear + speed km/h, firmware, odometer km, alerts, "Updated 2 min ago"; a Navigation card (destination, ETA, distance, battery on arrival) only while a destination is set                                                   |
| Map           | `/api/latest` (Location)                            | MapLibre GL, OpenFreeMap `dark` vector style, CSS-styled marker on the car (red dot + halo, no image marker), "Recenter" button, last update time                                                                                                                                                                                                        |
| Trips         | `/api/trips?limit=1000`                             | List: date, start→end time, duration, distance km, SOC used (`start_soc - end_soc` %), max speed, destination name (when the trip had one), cross-border badge (`ES → FR`); open trip badged "In progress"; optional mini map per trip on tap; client-side filter chips, bottom filter sheet, sorting, offline country lookup, and URL query persistence |
| Charges       | `/api/charges?limit=200`                            | List: date, duration, kWh added, max kW, AC/DC badge, SOC from→to                                                                                                                                                                                                                                                                                        |
| Stats         | `/api/events?signal=Soc&limit=1000`, trips, charges | SOC over time (line), km per day / per week (bars), kWh per week (bars)                                                                                                                                                                                                                                                                                  |
| Login         |                                                     | "Sign in with a passkey"                                                                                                                                                                                                                                                                                                                                 |
| Setup         | `/auth/setup/request` + `/auth/setup/status` poll   | Reverse-pairing code (`XXXX-XXXX`), then "Create my passkey"                                                                                                                                                                                                                                                                                             |

Every view handles loading (skeleton), error (message + "Retry"), and empty states (e.g. "No trips yet").

`parseLatest()` (`src/shared/signals.ts`) turns `/latest` rows into a typed `LiveStatus` where each field is `{value, updatedAt} | null`. It ignores unknown signals and turns malformed values into `null`, so the UI shows "—". Interpretation:

- Battery: `Soc` first, else `BatteryLevel`.
- Charging: `DetailedChargeState` ends with `Charging` (or `ChargeState` says so); power = max(`ACChargingPower`, `DCChargingPower`); kind = DC if `FastChargerPresent == "True"` or DC power > 0.
- Strip enum prefixes: `ShiftStateP` → `P`, `SentryModeStateArmed` → `Armed`, `DetailedChargeStateCharging` → `Charging`, then map to French labels in the UI.
- `Location.value_text` is JSON `{latitude, longitude}`; `alert:*` value_text is a JSON list; `connectivity` is JSON. Parse defensively.
- Navigation: `DestinationName` (text) and `DestinationLocation` (same JSON as `Location`) form `destination`, present as soon as either is valid; `MinutesToArrival`, `MilesToArrival` (miles → km), `ExpectedEnergyPercentAtTripArrival` and `RouteTrafficMinutesDelay` are independent. While no destination is set Tesla reports these fields invalid and the ingestor clears them (empty text, null number), which `parseLatest()` treats as absent, so the Live view hides the Navigation card. Trips carry `dest_name` / `dest_lat` / `dest_lon`: the last valid destination the ingestor saw while the trip was open.

### 8.3 Design

Dark palette (CSS custom properties in `styles/app.css`), system font, cards on `--surface`, ink accent, brand red (`#f0431f`) for routes, used sparingly, bottom tab bar with `env(safe-area-inset-*)` padding, `100dvh` layouts, large tap targets, no hover-only affordances.

## 9. PWA and service worker

- `manifest.webmanifest`: name/short_name from the product brand ("Vroom"), `display: standalone`, `start_url: /`, `theme_color`/`background_color` `#0b0d10`, icons 192/512 (`any`) and 192/512 (`maskable`).
- `index.html`: `apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style: black-translucent`, `apple-mobile-web-app-title`, `apple-touch-icon` 180×180, `viewport-fit=cover`, `theme-color`.
- `sw.js` (built from `src/sw/sw.ts`):
  - install: precache the build file list (all of `dist/web` except `sw.js` and maps; `index.html` cached as `/`), `skipWaiting()`.
  - activate: delete other `shell-*` caches, `clients.claim()`.
  - fetch: ignore non-GET and cross-origin (tiles); **return early for `/api/*`, `/auth/*`, `/healthz`** (browser goes to network, nothing cached); navigations network-first with cached `/` as offline fallback; precached assets cache-first.
  - Cache name = hash of file names and contents, injected by the `precache-manifest` plugin in `vite.config.ts`.
- `sw.js`, `index.html` and the manifest are served with `Cache-Control: no-cache`; `/assets/*` are hashed and `immutable`.
- Offline: the shell opens and shows "Offline"; no data is shown offline by design.

## 10. Units and formatting

| Signal / field              | Raw unit              | Shown as                                   |
| --------------------------- | --------------------- | ------------------------------------------ |
| `Odometer`                  | miles                 | km, × 1.609344, 0 decimals                 |
| `EstBatteryRange`           | miles                 | km, × 1.609344, 0 decimals                 |
| `MilesToArrival`            | miles                 | km, × 1.609344, 0 decimals                 |
| `MinutesToArrival`          | minutes               | "1 h 12 min"                               |
| `RouteTrafficMinutesDelay`  | minutes               | "+8 min in traffic" (hidden when 0)        |
| `VehicleSpeed`              | mph (assumed)         | km/h, × 1.609344, 0 decimals, label "km/h" |
| `TimeToFullCharge`          | hours, may be empty   | "1 h 15 min"                               |
| `InsideTemp`, `OutsideTemp` | °C                    | "17,5 °C"                                  |
| `*ChargingPower`            | kW                    | "7,2 kW"                                   |
| trips/charges fields        | already km, km/h, kWh | as is                                      |

`VehicleSpeed` is assumed mph like the other Fleet Telemetry distance signals. TASKS.md includes a check against `max_speed_kmh` from `/trips` once real trips exist.

Formatting (`src/web/lib/format.ts`): `LOCALE` (default `en-US`) and `TIME_ZONE` (default `UTC`) for every date, `Intl.RelativeTimeFormat` for relative times, "—" for missing values. Week buckets for stats are ISO weeks (Monday start) in the configured time zone.

## 11. Testing

- **Unit (Vitest)**: units, `parseLatest` against the mock fixture plus malformed rows, formatters with a fixed `now`, config validation, query validation, client-IP resolution, CSP string, and the map contract (`test/web/map.test.ts`: style URL is OpenFreeMap dark, CSP hosts derive from it, `[lng, lat]` default centre) plus the Carte layout contract in `app.css` (`test/web/map-layout.test.ts`).
- **Auth logic**: `SqliteAuthStore` on `:memory:` (migrations, cascade, `registerFirstPasskey` atomicity), reverse pairing (code alphabet/format, hash-only storage, 10-min expiry, per-browser replacement, per-IP cap 2 and global cap 5 → 429 `capacity_reached`, cookie-bound status/registration, CLI approval normalization and 5-min window, atomic wipe on registration), sessions (hash-only storage, expiry, sliding renewal at the 24 h boundary with a fake clock), cookie flags in `Set-Cookie`.
- **HTTP, in process**: `buildTestApp()` (`test/helpers/app.ts`) wires the real app with an in-memory store, a fake clock and a fake upstream, and calls `app.request()`. Covers 401 on every `/api` endpoint without a session, registration lock, CSRF (missing or foreign Origin, wrong Content-Type), rate limit, proxy whitelist (unknown path, bad query, upstream down → 502), security headers, SPA fallback.
- **WebAuthn ceremonies**: routes are tested with a fake `WebAuthnService` returning canned verification results. Cryptographic verification is simplewebauthn's job; we test our gate and state transitions around it.
- **Upstream client**: integration test against `createMockUpstream()` listening on port 0.
- **Built service worker**: `npm test` runs `vite build` and then `scripts/check-sw.ts`, which executes `dist/web/sw.js` in a sandbox with a fake `ServiceWorkerGlobalScope` and asserts that `/api/*`, `/auth/*` and `/healthz` fetches are never answered through `respondWith`, that precached assets and navigations still are, and that the injected precache list contains no API path.
- **Telemetry ingestor** (`telemetry/ingestor/test_ingestor.py`, standard-library `unittest`, a temporary SQLite file, no MQTT connection): schema migration of a pre-existing database, invalid values stored as "no value" and never copied to a trip, last valid destination kept, `/trips` and `/latest` JSON.
- **Manual (iPhone)**: install to home screen, setup via link, Face ID login, cookie persists across app restarts, logout, offline shell. Listed in TASKS.md.

Commands: `npm test` (Vitest + the built service-worker check), `npm run typecheck`, `npm run lint` (Biome + typecheck), `python3 -m unittest discover -s telemetry/ingestor` (ingestor).

## 12. Development

- `npm run dev:mock`: mock ingestor on `127.0.0.1:8797`, API on `127.0.0.1:8790` (watch), Vite on `127.0.0.1:5173` proxying `/api`, `/auth`, `/healthz` to the API. Open `http://localhost:5173` (WebAuthn needs `localhost`, not `127.0.0.1`).
- `npm run dev`: same, upstream = `UPSTREAM_URL` (defaults to the real read-only ingestor).
- `npm run approve-setup -- -` (or `echo <CODE> | npm run approve-setup -- -`): approves the reverse-pairing code shown on `/setup` in dev (`npm run approve-setup -- <CODE>` also works).
- `MOCK_EMPTY=1 npm run dev:mock` to work on empty states.

## 13. Deployment (documented only, not executed)

### 13.1 Network constraint

Caddy runs in a docker compose project on a **bridge** network. The ingestor listens on the **host's** `127.0.0.1:8787`, which a bridge container cannot reach. Therefore the dashboard runs **on the host network stack** (systemd service, or a container with `network_mode: host`), and Caddy reaches it through the docker bridge gateway:

- Caddy service gets `extra_hosts: ["host.docker.internal:host-gateway"]`. `host-gateway` resolves to the `docker0` address, `172.17.0.1` by default (`ip -4 addr show docker0` to confirm).
- The dashboard binds `HOST=172.17.0.1` (not `0.0.0.0`, not a public IP; `config.ts` refuses public addresses). Requests from the Caddy container (e.g. `172.18.0.x` on its compose network) are routed to that host address.
- `TRUSTED_PROXIES=<exact subnet of Caddy's compose network>`, read from `docker network inspect <caddy_network>` (e.g. `172.18.0.0/16`). Never `172.16.0.0/12`: it covers every docker bridge on the host, so any container could spoof `X-Forwarded-For` and dodge the rate limits.
- Firewall: if the host has a default-deny INPUT policy (ufw), allow `8790/tcp` from that same Caddy subnet only, e.g. `ufw allow from 172.18.0.0/16 to 172.17.0.1 port 8790 proto tcp`. Conversely, make sure nothing outside the docker ranges can reach `172.17.0.1:8790`.

Alternative: bind to the Caddy compose network's own gateway IP (e.g. `172.18.0.1`) and point `reverse_proxy` at that IP; no `extra_hosts` needed, but the IP depends on that network's subnet. A shared docker network would only work if the ingestor were also reachable from containers, which it is not.

### 13.2 Docker compose (own stack)

```yaml
# docker-compose.yml (this repo)
services:
  vroom:
    build: .
    restart: unless-stopped
    network_mode: host # reach 127.0.0.1:8787; binds only HOST from .env
    env_file: .env # HOST=172.17.0.1, ORIGIN=https://example.duckdns.org, RP_ID=..., TRUSTED_PROXIES=...
    volumes:
      - ./data:/app/data
    read_only: true
    tmpfs: [/tmp]
    security_opt: [no-new-privileges:true]
    cap_drop: [ALL]
    user: "1000:1000"
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://'+process.env.HOST+':'+(process.env.PORT||8790)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 30s
```

Dockerfile: multi-stage on `node:24-slim`; build stage `npm ci && npm run build`; runtime stage `npm ci --omit=dev`, copy `dist/`, run `node dist/server/main.js` as a non-root user, `WORKDIR /app`, `DATA_DIR=/app/data`.

Approve first passkey in prod: `echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -` (never approve a code you did not see on the owner's own screen).

### 13.3 systemd alternative

```ini
# /etc/systemd/system/vroom.service (example)
[Unit]
Description=Vroom dashboard PWA
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=vroom
WorkingDirectory=/srv/vroom
EnvironmentFile=/srv/vroom/.env
ExecStart=/usr/bin/node dist/server/main.js
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/srv/vroom/data
PrivateTmp=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
```

`After=docker.service` because `docker0` (and its IP) must exist before binding.

### 13.4 Caddy snippet

In the existing `example.duckdns.org` site block, keep the Tesla public-key handler **first** and replace only the catch-all:

```caddyfile
example.duckdns.org {
	# Existing, unchanged. Must stay first.
	handle /.well-known/appspecific/com.tesla.3p.public-key.pem {
		# ... existing directives ...
	}

	# Was: handle { respond "Not found" 404 }
	handle {
		reverse_proxy host.docker.internal:8790
	}
}
```

And in Caddy's compose service:

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

Caddy sends `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` by default. Fleet Telemetry on `:8443` is a separate listener and unaffected. Production `.env`: `ORIGIN=https://example.duckdns.org`, `RP_ID=example.duckdns.org`, `HOST=172.17.0.1`, `TRUSTED_PROXIES=172.18.0.0/16` (replace with the exact Caddy compose subnet; see DEPLOY.md).

## 14. Assumptions and open points

- `VehicleSpeed` is mph (to verify with real trips).
- `EstBatteryRange` may be absent: the Live view shows "—" and no estimate is computed from SOC.
- The upstream returns `{vin, ...}` for the expected VIN by default; the UI does not pass `vin` unless needed.
- Week/day aggregation is client-side from at most 1000 trips/charges, which covers years of single-car use.
- Map style, vector tiles, glyphs and sprites come from OpenFreeMap's public instance (`tiles.openfreemap.org`, allowed in `img-src` and `connect-src`): no account, no API key, no tile caching.
- Icons are a placeholder SVG mark until real PNGs are generated (TASKS.md).
