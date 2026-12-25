# Vroom v0.9.1 - UI & UX Design

Short, opinionated design spec for Vroom's iOS-first PWA experience (Tesla vehicles only). Designed primarily for an installed iPhone Home Screen PWA (portrait, one-handed thumb reach, `en-GB` / EU metric defaults), with clean scaling to desktop viewports.

---

## 1. Information Architecture

### Bottom Tab Bar (5 tabs)

| Tab          | Route       | Legacy / Sub-routes          | Role                                                                                                                        |
| ------------ | ----------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Car**      | `/`         | `/?sheet=security\|tires\|…` | Home screen: live vehicle summary and grouped insight cards                                                                 |
| **Map**      | `/map`      | `/map?sentry=<id>`           | Full-bleed vector map with live car marker, toggleable Sentry event pins, recenter                                          |
| **Trips**    | `/trips`    | `/parking`, `/sentry`        | Activity history segmented into **Drives** (with filters, offline country & assisted km), **Parking** drain, **Sentry** log |
| **Charging** | `/charging` | `/charges` (alias)           | Charging history, charger-type badges, power/electrical details & costs                                                     |
| **Stats**    | `/stats`    | —                            | Monthly KPIs (incl. assisted km when present), parking drain breakdown, battery health, Tesla API usage bar                 |

- **Why Parking & Sentry live under the Trips tab**: Keeping the bottom bar at 5 tabs preserves iOS HIG thumb targets and visual balance. Drives, parked intervals between drives/charges, and Sentry triggers while parked are all chronological vehicle activity. A top iOS `SegmentedControl` (**Drives** | **Parking** | **Sentry**) mirrors Charging's filter bar, while dedicated SPA routes (`/parking`, `/sentry`, `/sentry?event=<id>`, `/sentry?parking=<id>`) make push notification deep links direct and bookmarkable while keeping the Trips tab highlighted.
- **Trips — Drives filters (`/trips`)**: On the Drives segment only, a **Filters** icon button sits in the page header next to Refresh (44px `icon-btn` target, haptic, active-count badge) and opens the bottom `Sheet`. The button is hidden on Parking and Sentry. There is no standing chip row: when filters or a non-default sort are active, the header subtitle switches from `86 trips` to `12 of 86 trips · Clear`. The sheet opens with quick presets (**7 days**, **30 days**, and **Home** when Home is configured in Settings), then groups Sort, Period (including custom inclusive from/to dates in `TIME_ZONE`), Duration, Distance, Day (weekday/weekend), Time of day (day `07:00–19:00` / night), Efficiency, Assisted driving (hidden when absent), Home, Country (computed 100% offline from bundled boundaries, displayed via `Intl.DisplayNames`), Outside temperature, and Highway, with sticky **Reset** and **Apply** buttons. All filter and sort state is persisted in `/trips` URL query parameters (`range`, `from`, `to`, `duration`, `distance`, `when`, `light`, `efficiency`, `assisted`, `place`, `country`, `temp`, `highway`, `sort`) so reloads and iOS back navigation preserve the view.
- **Settings (`/settings`)** is reached from a gear button in the **Car** header (iOS pattern), not a 6th tab. Includes a **Language** picker (Automatic follows the device, plus English, Français, Español, Deutsch, Italiano, Português, Nederlands, and Polski), charging prices, the **Places** manager (`/settings#places`, with Home listed first, user places, an interactive MapLibre pin + radius circle picker, "Use car position", and collapsed advanced coordinates), tire threshold, the **Notifications** group (`/settings#notifications`), Haptics toggle, and account controls (backup passkey, sign out).
- **Stats - Tesla API usage card (`/stats`)**: A calm, compact card sits at the very bottom of Stats (below the weekly energy chart, above the build version footer). It shows a slim horizontal progress bar (`role="progressbar"`, teal under 80%, amber 80-99%, red at 100% and above, width clamped to 100%) with one localized estimate line (e.g. `"Estimate: about 6% of the monthly free credit"`, or `"less than 1%"` for tiny positive usage) and a muted UTC/invoice disclaimer. Tapping the card expands a breakdown of Streaming signals, Commands, Data requests, and Wakes with locale-formatted counts and USD amounts, total against the $10.00 monthly credit, and a short note explaining that calls made outside Vroom are not counted. Errors stay quiet (muted `"Unavailable"` line, never a toast).
- **Backward compatibility**: `/charges` remains registered in both the server SPA fallback and client router, automatically aliasing/redirecting to `/charging` without losing bookmarks or Home Screen deep links. `/login` and `/setup` remain unchanged.

### Car Screen (Home)

1. **Header**: Vehicle nickname (`VehicleName`, falling back to `Vroom`), live **status pill** (`Parked` / `Driving` / `Charging`), last-updated relative timestamp (+ `Stale` badge if >15 min old), **Refresh** icon button, and **Settings** gear button.
2. **Battery Hero Card**: Large tabular SoC %, estimated & rated range (km), charge limit progress bar, and live charging telemetry strip when charging (AC/DC badge, power kW, time left, voltage/amps/phases or pack voltage/current).
3. **Navigation Card** _(shown only when a route is active)_: Destination name/coords, ETA, remaining km, expected SoC on arrival, traffic delay.
4. **Grouped Insight Cards** _(each tappable to open an iOS-style bottom detail sheet)_:
   - **Security**: At-a-glance verdict — green `"Car is secure"` _only_ when lock state, all 6 doors/trunks, and all 4 windows are known and closed; amber/red issue summary when unlocked or anything is open; neutral `"Status incomplete"` when any required signal is missing (never claims secure without data). **Sentry Mode** is shown separately as its own pill/row. Detail sheet shows every door, trunk/frunk, all 4 windows, charge port door, and Sentry state.
   - **Climate**: Inside & outside °C, HVAC state (`Off` / `On` / `Preconditioning` / `Overheat protect`), active badges (`A/C`, `Dog Mode`, `Camp Mode`, `Keep Climate`, `Defrost`). Detail sheet lists all climate settings including Cabin Overheat Protection.
   - **Tires**: Compact top-down car silhouette SVG with all 4 corner pressures (bar) positioned at FL/FR/RL/RR, keeping last-known readings when a later TPMS sample is empty. Pressures below the user-configured threshold (default `2.6 bar`) or flagged by `TpmsSoftWarnings` / `TpmsHardWarnings` highlight in amber (soft/low) or red (hard). The badge only says `"All OK"` when all four corners are present, fresh (≤ 15 min), and above threshold with no warnings; otherwise it shows warnings, `"Partial X/4"`, or `"Last seen … ago"` (with relative last-seen time on the card and sheet). Detail sheet explains active warnings and links directly to Settings to adjust the threshold.
   - **Battery**: Pack energy remaining / nominal full pack (kWh), rated vs estimated range, module min/max temperature (°C), battery heater status. Detail sheet embeds the **Battery Health** daily trend chart (`range_at_100_km` & nominal full pack kWh over time).
   - **Software & Alerts**: Current firmware version, pending/downloading/installing update banner (version, progress %, scheduled start, duration), plus active vehicle alerts (Customer audience first, then Service) and recent history in the detail sheet.

---

## 2. Visual System

### Typography

- **Body & UI**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif` (zero external fonts, strict CSP).
- **Monospace**: `ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace` (firmware strings, pairing codes, raw alert keys).
- **Scale**:
  - Large Title: `1.875rem` (30px), `700`, `-0.028em` (Car name / screen titles)
  - Hero Metric: `3.25rem` (52px), `700`, `-0.035em` (Battery %)
  - Title 2: `1.25rem` (20px), `700`, `-0.02em` (Sheet & section headers)
  - Headline: `1rem` (16px), `600`, `-0.01em` (Card primary titles)
  - Body: `0.9375rem` (15px), `400`
  - Subhead / Footnote: `0.8125rem` (13px), `500`
  - Caption / Tab label: `0.6875rem` (11px), `500`
- **Tabular numerals**: `font-variant-numeric: tabular-nums` applied to all numeric values (SoC, km, kW, bar, °C, currency, Wh/km, durations) so live updates never shift layout.

### Spacing, Radii & Hit Targets

- **Spacing scale (4/8-pt)**: `--space-1: 4px`, `--space-2: 8px`, `--space-3: 12px`, `--space-4: 16px`, `--space-5: 20px`, `--space-6: 24px`.
- **Corner radii**: `--radius-sm: 10px` (inputs, chips), `--radius: 16px` (grouped-inset cards), `--radius-lg: 22px` (bottom sheets), `999px` (pills, segmented controls).
- **Hit targets**: Minimum `44px × 44px` on all interactive buttons, tabs, toggles, and card tap rows (iOS HIG).

### Semantic Color Tokens (Dark-First + Automatic Light Mode)

Dark mode is the default (`:root`, true-black-inspired canvas `#000000` with `#13151a` elevated grouped-inset cards and subtle `rgba(255, 255, 255, 0.08)` hairlines). Light mode activates automatically via `@media (prefers-color-scheme: light)` (`#f2f2f7` grouped canvas, `#ffffff` cards, `rgba(0, 0, 0, 0.08)` hairlines).

| Token         | Dark                     | Light                 | Meaning                                           |
| ------------- | ------------------------ | --------------------- | ------------------------------------------------- |
| `--bg`        | `#000000`                | `#f2f2f7`             | App canvas                                        |
| `--surface`   | `#14161b`                | `#ffffff`             | Primary grouped-inset card                        |
| `--surface-2` | `#1e222a`                | `#eceef2`             | Elevated control / recessed fill                  |
| `--border`    | `rgba(255,255,255,0.09)` | `rgba(15,23,42,0.09)` | Hairline card & row separator                     |
| `--text`      | `#f5f6f8`                | `#111318`             | Primary label                                     |
| `--muted`     | `#8e95a3`                | `#636a78`             | Secondary label                                   |
| `--accent`    | `#fff6ee`                | `#14211f`             | Ink: active tab, links, primary actions, charts   |
| `--trail`     | `#f0431f`                | `#f0431f`             | Brand red: app mark and driven routes only        |
| `--ok`        | `#30d158`                | `#1f8f43`             | Secure, healthy, active charging, positive status |
| `--warn`      | `#ff9f0a`                | `#c96b00`             | Soft warning, low tire pressure, stale data       |
| `--danger`    | `#ff453a`                | `#d70015`             | Hard alert, unlocked/open issue, destructive CTA  |
| `--info`      | `#0a84ff`                | `#0071e3`             | Informational badge, AC charging, navigation      |

### iOS Safe Areas & Chrome

- Viewport uses `viewport-fit=cover` and `100dvh` shell height (preserving the Map layout contract tested in `test/web/map-layout.test.ts`).
- Bottom tab bar is translucent (`backdrop-filter: blur(20px) saturate(180%)`) with `env(safe-area-inset-bottom)` padding and hairline top divider.
- Scrollable views pad top/sides/bottom with `env(safe-area-inset-*)`.

---

## 3. Motion

- **View transitions**: Tab and Settings navigation calls `document.startViewTransition()` when supported (subtle `180ms` cross-fade), falling back to a `180ms` CSS opacity/4px vertical entrance animation (`cubic-bezier(0.22, 1, 0.36, 1)`).
- **Detail sheets**: Slide up from the bottom over a translucent scrim (`220ms`), dismissible by backdrop tap, close button, or `Escape`.
- **Pull-to-refresh**: Available on scrollable views (Car, Trips, Charging, Stats) when scrolled to top (`scrollY <= 0`). Uses damped pull distance (`0.45x`, trigger at `56 px`, max `76 px`) to raise a semicircular speedometer needle from left (`-90 deg`) to right (`+90 deg`, with a slight overshoot and soft teal glow in the ready state). Release holds the sweeping loading gauge for at least `600 ms` before retracting smoothly over `250 ms`. Animations use `transform` and `opacity` only (updated via `requestAnimationFrame` + CSS custom properties), and pulls starting inside interactive chart containers are ignored so horizontal chart scrubbing and vertical scrolling remain unaffected. Under `prefers-reduced-motion: reduce`, the needle sweep, overshoot, and retract transitions are disabled in favor of a static filled gauge and instant reset.
- **Loading**: Shimmer skeleton blocks matching card proportions instead of centered spinners (except initial unmounted auth boot).
- **Numbers**: Tabular numerals with no animated number-rolling (avoids jitter on 30 s telemetry polls).
- **Reduced motion**: `@media (prefers-reduced-motion: reduce)` disables view transitions, shimmer animations, sheet slide transitions, pull-to-refresh needle sweep and retract transitions, and spinner rotations.

---

## 4. Haptics Strategy (iOS PWA Reality)

### Platform Mechanics

- **iOS Safari does not implement `navigator.vibrate`**.
- The only native haptic mechanism available to an iOS PWA is the system tick emitted by a native `<input type="checkbox" switch>`.
- **iOS version & system requirement**: The HTML `switch` control itself shipped in Safari 17.4 (without haptics); **native switch haptic ticks require iOS 18+ (Safari 18+)** and **System Haptics** enabled in **iOS Settings → Sounds & Haptics**.
- **iOS 26.5+ restriction**: WebKit only triggers the switch haptic on a **direct, trusted user tap** landing on the switch or its associated `<label>` whose default activation toggles the switch. Programmatic `.click()`, timers, and callbacks after `await` do not produce a tick. Only one tick per tap is possible (no custom patterns).
- **Android / Chromium**: Uses `navigator.vibrate(10)` (or short pattern) when supported; no-op elsewhere.

### Implementation (`src/web/lib/haptics.ts` + `src/web/components/Haptic.tsx`)

- **Preact `switch` attribute handling (`NATIVE_SWITCH_PROPS`)**: Preact assigns props via `dom[name] = value` whenever `name in dom` is true. On real Safari, `HTMLInputElement.prototype.switch` is a reflected boolean IDL property, so passing `switch=""` sets `input.switch = ""` (`false`) and strips the attribute. Every native switch (`HapticButton` and the Settings Haptics toggle) spreads `NATIVE_SWITCH_PROPS` (`switch: true` + a `ref` calling `el.setAttribute('switch', '')`) so the attribute is always set on both Safari and non-Safari browsers.
- `<HapticButton>` wraps a `<button>` with an uncontrolled, unnamed, visually hidden `<input type="checkbox" switch aria-hidden="true" tabIndex={-1}>` (`opacity: 0`, `1px × 1px`, never `display: none` / `visibility: hidden` / `pointer-events: none`) and a transparent full-cover `<label>` overlay (`z-index: 2`) when haptics are enabled on iOS/WebKit.
- Tapping the transparent `<label>` lets WebKit's default label→switch activation toggle the `<input>` and emit the native haptic tick first; the button's action runs once from the `<input>`'s synchronous `change` event so navigation, View Transitions, sheet dismissal, or a `disabled` transition cannot unmount the switch before the toggle completes while still preserving user activation for WebAuthn and `form.requestSubmit()`.
- Tab bar items are `<button type="button">` elements (not `<a>` links) wrapped in `<HapticButton>`, so tab switches produce a native tick on iOS while keeping keyboard accessibility (`aria-current="page"`).
- **Settings toggle**: Controlled by the persisted `haptics` setting (default `true`). `prefers-reduced-motion` does **not** disable haptics (separate sensory modality), since the user has an explicit Haptics toggle in Settings.

### Usage Guidelines & Documented Limitations

- **Used sparingly**: tab bar switches, Settings segmented controls & switches, primary buttons (Save Settings, Refresh, Apply cost override), and opening/closing Car detail sheets.
- **Not used**: passive scrolling, minor inline text links, or every list row expand.
- **Limitation on iOS 26.5+**: Pull-to-refresh threshold crossing, pull-to-refresh release (`touchmove`/`touchend`), and asynchronous error responses are not direct trusted taps on a native switch, so they **cannot** play a haptic tick on iPhone PWAs; they trigger `navigator.vibrate` on Android Chrome only and stay silent on iOS.

---

## 5. Empty States

Every card and screen has a clear, actionable empty state when telemetry or history is absent:

| Surface                  | Empty-state message                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Security card**        | `"Status incomplete"` — lists missing signals (e.g. `"Waiting for doors, windows"`)                                                                    |
| **Tires card**           | `"No valid tire pressures stored yet — readings appear after a valid TPMS update, and the last known value is kept if a later update is empty."`       |
| **Climate card**         | `"No climate data yet — readings appear once the car wakes."`                                                                                          |
| **Battery card**         | `"No battery telemetry yet — waiting for the next vehicle report."`                                                                                    |
| **Battery health chart** | `"Not enough history yet — daily snapshots appear after a few days above 50% SoC."`                                                                    |
| **Software & alerts**    | `"Up to date"` (no update) / `"No vehicle alerts recorded."`                                                                                           |
| **Charging view**        | `"No charge sessions yet — AC and DC sessions will appear here."`                                                                                      |
| **Charging costs**       | `"Set price"` prompt linking to Settings when a charger class has no configured rate                                                                   |
| **Trips view**           | `"No trips yet — trips appear here after your next drive."` / `"No matching trips — try another filter or clear your filters."` (with Reset button)    |
| **Parking drain**        | `"No parking sessions yet — idle drain sessions appear here between drives and charges."`                                                              |
| **Sentry event log**     | `"No Sentry events yet — Sentry Aware and Panic events will appear here with time and location."`                                                      |
| **Assisted driving**     | Hidden entirely (no empty zeros) when the vehicle has never streamed `SelfDrivingMilesSinceReset`                                                      |
| **Notifications**        | Explicit status badge: `"Not configured"` (VAPID unset), `"Install to Home Screen"` (iOS Safari without `PushManager`), `"Blocked"`, or `"Subscribed"` |
| **Monthly stats**        | `"No monthly activity yet — drive or charge to build monthly summaries."`                                                                              |
| **Settings (Home)**      | `"Home location not set — AC sessions are grouped as other AC until you set it."`                                                                      |
