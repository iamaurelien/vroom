# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.0] - 2026-12-25

### Added

- Share a trip in progress: from the Car screen, the owner can create a public live-tracking link (position, battery, speed, destination and ETA) with a chosen lifetime ("when this trip ends", 1 hour to 7 days) and location precision (exact, rounded ~1 km, city only), then revoke it anytime. Tokens are stored hashed, viewers need no account, and the public page only ever receives a minimal precision-rounded view with no VIN or odometer. See `docs/share-live-tracking.md`.
- Public product site at [usevroom.app](https://usevroom.app).
- One-command install and update: `curl -fsSL https://usevroom.app/install.sh | sh`. It asks for a web address and generates every key, certificate and config file. Existing installs keep working as they are.
- "Connect my Tesla" in the app: creates the Tesla partner registration, signs in with Tesla, checks the virtual key and starts the stream, without a terminal.
- The Tesla connection renews itself: refresh token used weekly, yearly streaming configuration renewed two months ahead, and put back if Tesla removed it. The app says so when it needs you.
- One-time setup link for the first passkey (`cli setup-link`).
- Docker images for amd64 and arm64, published with each release.

### Fixed

- Docker: Vroom no longer crashes when `./data` was created by root, and Fleet Telemetry no longer crashes because it cannot read `tls.key`.
- Live sharing: a link created "until this trip ends" is bound to that trip and can no longer come back to life on the next one.
- `docs/DEPLOY.md`: backups now cover `vehicle.db` (all trips and charges), and the systemd steps set file ownership and city names.

### Security

- Live sharing: with a rounded location, viewers see the destination's city instead of its exact name.
- Live sharing: the public page is bundled with Vroom instead of loading Leaflet from a CDN, and uses the same strict CSP as the app.
- `telemetry/config.json.example` no longer writes vehicle data to the container logs. **Existing installs**: remove `"logger"` from `records.V` in `telemetry/config.json`, then run `docker compose up -d --force-recreate fleet-telemetry` in `telemetry/`. This also deletes the old container's logs.
- Updated Hono.

## [0.9.2] - 2026-12-01

### Added

- Trip, charging, parking, and Sentry labels fall back to the nearest city or village within 15 km when no named place matches, worldwide and fully offline on the server using bundled GeoNames data (CC BY 4.0). Named places always take priority.

## [0.9.1] - 2026-12-01

### Removed

- Automatic suggestions to name frequent places have been removed for now. You can still create places manually from Settings, from a trip, or from the car's last position.

## [0.9.0] - 2026-12-01

### Added

- Named places beyond Home (such as Work, School, or Supermarket), with a fixed set of icons and custom radius.
- A Place manager in Settings with an interactive map picker, radius preview circle, and "Use car position".
- Trips show "A -> B" place names on cards, can be filtered by any saved place (from, to, or either end), and let you save an unnamed trip start or arrival as a place.
- Charging shows the matched place name next to the charger class badge and adds a filter by place.
- Parking and Sentry rows show matched place names and can be filtered by place.
- Dismissible suggestions prompt you to name places that appear often, without ever creating places automatically.

### Changed

- Home is now a place in Settings, can be renamed and resized, and still drives home charging classification and the evening unplugged reminder.

## [0.8.0] - 2026-12-01

### Added

- Trip maps now show the exact route you drove instead of a straight line from start to finish.
- Routes of existing trips are rebuilt automatically from the positions the car already sent. Routes stay on your own server and no map service sees them beyond the usual map tiles.
- A Tesla API usage bar at the bottom of Stats shows roughly how much of the monthly free credit you have used. It is an estimate; Tesla's invoice is the reference.

### Changed

- Pull to refresh now shows a small speedometer. The needle rises as you pull and sweeps while the page reloads.
- On Android the refresh also gives a short vibration. iPhone does not allow this in a web app.
- Very old trips with no recorded positions still show the straight line from start to finish.

## [0.7.1] - 2026-12-01

### Fixed

- Vehicle alerts now show plain-language names (such as phone key disconnected, open doors, camera blocked, or limited Autopilot) across all eight languages instead of raw Tesla diagnostic codes, falling back to a clear generic alert when a code is unknown.
- Low-battery notifications now follow your chosen language instead of always arriving in English.
- Push notifications on existing devices automatically pick up your app or device language when you open Vroom or change language in Settings.

### Changed

- Simplified and tightened push notification copy across all eight languages.

## [0.7.0] - 2026-11-30

### Added

- Touch-interactive charts on Stats: touch and drag along battery health, battery SoC, daily and weekly distance, weekly energy, charging share, and parking drain share charts to read the exact value and date or period in your chosen language and units.
- Vertical swipes continue scrolling the page naturally, while horizontal drags scrub across data points with a vertical cursor, highlighted point or segment, and a tooltip that dismisses when you lift your finger or tap outside.

## [0.6.0] - 2026-11-30

### Added

- Language setting, defaulting to the language of your phone or browser.
- Eight languages: English, Français, Español, Deutsch, Italiano, Português, Nederlands, and Polski. The whole app, notifications, and number or date formats follow your choice.

## [0.5.1] - 2026-11-30

### Changed

- On Trips, Filters is now an icon in the header next to Refresh, which frees a row of space in the drive list.
- Shortcuts for 7 days, 30 days, and Home are at the top of the Filters sheet.
- A short “12 of 86 trips · Clear” line appears only when a filter is active.

## [0.5.0] - 2026-11-30

### Added

- Filters and sorting on Trips: period, duration, distance, weekday or weekend, day or night, efficiency, assisted driving, Home, country, outside temperature, and highway.
- Country is calculated on your device from trip coordinates — nothing is sent to a mapping service. Cross-border trips show a badge such as ES → FR.
- Filters stay in the page address, so they come back after a reload.

### Changed

- Trips can now look through a longer history, and the header shows how many drives match your filters.

### Fixed

- Tire pressures no longer disappear when the car briefly sends an empty reading at the start or end of a drive. The last known pressure stays on screen, with a “Last seen” time if it is getting old.
- “All OK” only appears when all four tires have a recent, healthy reading.

## [0.4.2] - 2026-11-30

### Fixed

- The Navigation card no longer stays on screen after you park, or when leftover route data is still in the last report.
- It only appears during a real, current route, and never shows raw coordinates.

## [0.4.1] - 2026-11-29

### Fixed

- Updating the car’s telemetry configuration no longer fails for the assisted-driving distance fields added in 0.4.0. The dashboard itself is unchanged.

## [0.4.0] - 2026-11-29

### Added

- Push notifications on iPhone (installed Home Screen app, iOS 16.4+): car left unlocked, not plugged in at home, charging finished or interrupted, low tire pressure, windows open with rain expected, low battery, Sentry activity, and new vehicle alerts.
- Each alert type can be turned off, with quiet hours and a test button. Alerts are decided from data already on your server — the car is never woken.
- Parking drain: energy and range lost while parked, with a likely cause (Sentry, Climate, Overheat protect, or Standby).
- Sentry log: Aware and Panic events with time, location, and a jump to the map (no video).
- Assisted-driving distance on trips and monthly stats, when the car reports it.

### Changed

- The Trips tab now has three sections: Drives, Parking, and Sentry.

## [0.3.1] - 2026-11-29

### Fixed

- Haptic feedback now works on iPhone, in Safari and in the installed app, including the Haptics switch in Settings.

### Changed

- Refreshed the project screenshots and description to match the new interface.

## [0.3.0] - 2026-11-29

### Added

- New Car screen with live status, battery, charging details, and cards for Security, Climate, Tires, Battery, and Software & alerts.
- Charging costs: sessions are grouped as Home, Supercharger, DC fast, or other AC, with optional prices and manual cost edits.
- Richer trips: energy used, efficiency, speed, and outside temperature.
- Monthly stats and a battery health trend.
- Settings for currency, electricity prices, Home location, tire-pressure warning, and haptics.
- A more iPhone-native look, with dark and light mode, pull-to-refresh, and haptic feedback.

### Changed

- The tabs are now Car, Map, Trips, Charging, and Stats. Account options moved into Settings.

### Fixed

- Speeds are shown correctly in km/h.
- Door positions are correct on older vehicle software.
- Charging power averages are no longer pulled down by a quiet second cable.

## [0.2.0] - 2026-11-29

### Added

- Navigation: destination, arrival time, and battery on arrival while a route is active, and the last destination on each trip.

## [0.1.0] - 2026-11-29

First public release of Vroom, a self-hosted dashboard for Tesla vehicles only. It does not work with other car brands. Vroom is an independent project, not affiliated with or endorsed by Tesla, Inc.

### Added

- Live vehicle status: battery, range, charging, climate, lock, and Sentry.
- A dark map of the car’s position, with no account or API key needed.
- Trip history with distance, duration, energy used, and a mini-map.
- Charging history with energy added and power.
- Simple stats for battery, daily and weekly distance, and weekly energy added.
- Passkey sign-in (Face ID) for a single owner.
- An installable app you host yourself.

[Unreleased]: https://github.com/iamaurelien/vroom/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/iamaurelien/vroom/compare/v0.9.2...v0.10.0
[0.9.2]: https://github.com/iamaurelien/vroom/releases/tag/v0.9.2
[0.9.1]: https://github.com/iamaurelien/vroom/releases/tag/v0.9.1
[0.9.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.9.0
[0.8.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.8.0
[0.7.1]: https://github.com/iamaurelien/vroom/releases/tag/v0.7.1
[0.7.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.7.0
[0.6.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.6.0
[0.5.1]: https://github.com/iamaurelien/vroom/releases/tag/v0.5.1
[0.5.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.5.0
[0.4.2]: https://github.com/iamaurelien/vroom/releases/tag/v0.4.2
[0.4.1]: https://github.com/iamaurelien/vroom/releases/tag/v0.4.1
[0.4.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.4.0
[0.3.1]: https://github.com/iamaurelien/vroom/releases/tag/v0.3.1
[0.3.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.3.0
[0.2.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.2.0
[0.1.0]: https://github.com/iamaurelien/vroom/releases/tag/v0.1.0
