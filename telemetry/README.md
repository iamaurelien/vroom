# Fleet Telemetry stack

This directory is a sanitized companion to Vroom. It runs the official [tesla/fleet-telemetry](https://github.com/tesla/fleet-telemetry) server, Mosquitto, a Python ingestor that writes SQLite, and an optional Caddy vhost that also serves the Tesla Fleet API public key.

Vroom is not affiliated with Tesla, Inc. You must use **your own** Tesla developer application, **your own** key pair, and **your own** hostname. You pay your own Fleet API usage. See the [Tesla Fleet API](https://developer.tesla.com/docs/fleet-api) and [Fleet Telemetry](https://developer.tesla.com/docs/fleet-api/fleet-telemetry) docs.

Do not commit `.env`, `data/`, `certs/`, tokens, private keys, or a real VIN.

## What this is not

- It is not a copy of a production deployment. Hostnames, IPs, Tailscale addresses, certificates and databases are omitted on purpose.
- Command signing (virtual key / Vehicle Command Protocol) uses the official [tesla/vehicle-command](https://github.com/tesla/vehicle-command) `tesla-http-proxy`. That binary is not bundled here; install it separately and point `scripts/push_telemetry_config.py` at it.
- A guided onboarding wizard is planned later. Tesla account review, billing, and virtual-key pairing in the Tesla app still have to be done by you.

## Layout

| Path                      | Role                                                                     |
| ------------------------- | ------------------------------------------------------------------------ |
| `docker-compose.yml`      | Mosquitto, fleet-telemetry, Caddy, ingestor                              |
| `config.json.example`     | fleet-telemetry config (copy to `config.json`)                           |
| `caddy/Caddyfile.example` | Public-key handler first, then reverse-proxy to Vroom                    |
| `generate-certs.sh`       | Private CA + server certificate whose DNS SAN equals `DOMAIN`            |
| `ingestor/`               | MQTT → SQLite + read-only HTTP API on `127.0.0.1:8787`                   |
| `scripts/`                | Push / check / query helpers, all parameterized by environment variables |

Mosquitto is configured with `allow_anonymous true` and is **not published** on the host; it is only reachable on the internal Compose network. Do not publish port 1883.

## Quick start

```sh
cd telemetry
cp .env.example .env
# Set DOMAIN and EXPECTED_VIN in .env. Never commit the real file.

cp config.json.example config.json
cp caddy/Caddyfile.example caddy/Caddyfile
# Replace example.duckdns.org with your DOMAIN in the Caddyfile.

# Place your Fleet API public key at:
#   caddy/web/.well-known/appspecific/com.tesla.3p.public-key.pem

DOMAIN=example.duckdns.org ./generate-certs.sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

`generate-certs.sh` keeps `tls.key` at mode 600. The Fleet Telemetry server runs as uid 65532, so a short-lived `tls-permissions` container makes that uid the owner of `tls.key` before each start.

`config.json` sends vehicle data (`V` records) to MQTT only. Do not add `"logger"` to `V`: it prints every record, GPS positions included, to the container logs.

The Fleet Telemetry listener is published on host port **8443** (container 443). The hostname in the signed `fleet_telemetry_config` must match `DOMAIN`, and that name must be in the server certificate SAN.

## Pushing a telemetry config

`fleet_telemetry_config` must be signed with the Vehicle Command Protocol (about one year of validity, Tesla-capped). Typical flow:

1. Run `tesla-http-proxy` locally with your app private key (see [tesla/vehicle-command](https://github.com/tesla/vehicle-command)).
2. Export environment variables and run the helper:

```sh
export TESLA_VIN=5YJ3E1EA7KF000001          # your VIN; the value shown is a fixture
export TESLA_DOMAIN=example.duckdns.org
export TESLA_TELEMETRY_CA=./certs/ca.pem
export TESLA_TOKENS_FILE=./tokens.json     # {"access_token":"..."} , mode 600, not in git
export TESLA_HTTP_PROXY=https://localhost:4443
export TESLA_PROXY_CA=/path/to/proxy-cert.pem   # optional

python3 scripts/push_telemetry_config.py
python3 scripts/check_telemetry.py
python3 scripts/query_telemetry.py latest
```

Set a billing limit on the Tesla developer application. If the limit is hit, Tesla may remove telemetry configurations and they are not restored automatically.

Pushing a config changes what the car streams. Review the field list first; nothing in this repository pushes a config on its own.

## Streamed fields

`scripts/push_telemetry_config.py` subscribes the car to these Fleet Telemetry fields (protobuf `Field` names from `teslamotors/fleet-telemetry` `protos/vehicle_data.proto`). `minimum_delta` requires firmware `2024.44.32+` and keeps noisy numeric streams modest:

| Interval | Fields                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5 s      | `Gear`                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 10 s     | `Location` (`minimum_delta` 20 m), `VehicleSpeed` (mph), `ChargeState`, `DetailedChargeState`, `Locked`                                                                                                                                                                                                                                                                                                                            |
| 30 s     | `Soc`, `DCChargingPower`, `FastChargerPresent`, `ChargerVoltage` (`minimum_delta` 1 V), `ChargeAmps`, `PackVoltage` (`minimum_delta` 1 V), `PackCurrent` (`minimum_delta` 0.5 A), `DestinationName`, `DestinationLocation`, `MinutesToArrival`, `MilesToArrival`                                                                                                                                                                   |
| 60 s     | `Odometer` (miles), `BatteryLevel`, `ACChargingPower`, `ACChargingEnergyIn`, `DCChargingEnergyIn`, `SentryMode`, `DoorState`, `FdWindow`, `FpWindow`, `RdWindow`, `RpWindow`, `FastChargerType`, `ChargingCableType`, `HvacPower`, `HvacACEnabled`, `ClimateKeeperMode`, `ExpectedEnergyPercentAtTripArrival`, `RouteTrafficMinutesDelay`                                                                                          |
| 120 s    | `EstBatteryRange`, `RatedRange`, `EnergyRemaining`, `ModuleTempMin`, `ModuleTempMax`, `BatteryHeaterOn`, `ChargeLimitSoc`, `TimeToFullCharge`, `EstimatedHoursToChargeTermination`, `ChargerPhases`, `ChargePortDoorOpen`, `InsideTemp`, `OutsideTemp`, `CabinOverheatProtectionMode`, `DefrostMode`, `SoftwareUpdateDownloadPercentComplete` (`minimum_delta` 1), `SoftwareUpdateInstallationPercentComplete` (`minimum_delta` 1) |
| 600 s    | `TpmsPressureFl` / `Fr` / `Rl` / `Rr` (`minimum_delta` 0.05 bar), `TpmsSoftWarnings`, `TpmsHardWarnings`, `SoftwareUpdateAvailable`, `SoftwareUpdateInProgress`                                                                                                                                                                                                                                                                    |
| 3600 s   | `Version`, `VehicleName`, `NominalFullPackEnergyKwh`, `SoftwareUpdateVersion`, `SoftwareUpdateScheduledStartTime`, `SoftwareUpdateExpectedDurationMinutes`                                                                                                                                                                                                                                                                         |

Firmware notes (per `teslamotors/fleet-telemetry` `protos/vehicle_data.proto`):

- `DestinationName`, `DestinationLocation`, `MinutesToArrival` and `MilesToArrival` need firmware `2024.26+`; `DetailedChargeState` (field 179) needs `2024.38+`.
- Fields `180–183` and `185–228` (`ExpectedEnergyPercentAtTripArrival`, `RouteTrafficMinutesDelay`, `ChargePortDoorOpen`, `Tpms*Warnings`, `Climate*`, `Hvac*`, `DefrostMode`, `CabinOverheatProtectionMode`, `FastChargerType`, `ChargingCableType`, `EstimatedHoursToChargeTermination`, `SoftwareUpdateVersion`, `SoftwareUpdate*PercentComplete`, `SoftwareUpdateScheduledStartTime`, `SoftwareUpdateExpectedDurationMinutes`) first appeared in `2024.44.25` / `2024.45.25+`.
- Field `184` (`ChargerVoltage`), fields `229–238`, and `minimum_delta` first appeared in `2024.44.32` / `2024.45.32+`. On firmware older than `2024.44.32`, `DoorState` swaps `PassengerFront` and `DriverRear` (the dashboard accounts for this using `Version`).
- For reference from `vehicle_data.proto`: fields `239–257` are `2025.2.6+` (device client `1.0.0`) and fields `258–259` are `2025.44.25.5+` (device client `1.2.0`).
- Fields `260–269` (`NominalFullPackEnergyKwh` = 263, `SoftwareUpdateAvailable` = 266, `SoftwareUpdateInProgress` = 267) first appeared in `2026.32+` (device client `1.3.0`) per `vehicle_data.proto`; on older vehicles/firmware they simply never arrive and the UI shows an empty state.
- `VehicleSpeed` is reported in **miles per hour** and `Odometer`, `EstBatteryRange`, `RatedRange` and `MilesToArrival` are in **miles**; the ingestor and dashboard convert them to km / km/h consistently.

### Vehicle alerts (`alerts` record type)

Vehicle alerts are not `fields` entries: Tesla streams them as the separate `alerts` record type (`protos/vehicle_alert.proto`, `alert_types: ["customer", "service"]` in `push_telemetry_config.py`). `tesla/fleet-telemetry` dispatches them to MQTT on:

- `telemetry/{vin}/alerts/{name}/current` — JSON object `{"StartedAt": RFC3339, "EndedAt": RFC3339?, "Audiences": [...] | null}`
- `telemetry/{vin}/alerts/{name}/history` — JSON array of the same objects

The ingestor upserts rows into the `alerts` table keyed by `(vin, name, started_at)` so `current` and `history` converge; an alert is active while `ended_at IS NULL`.

### Navigation destination

The six navigation fields describe the active route. While no destination is set, Tesla reports each of them as **invalid** instead of a typed value: the protobuf `Value` is a oneof whose `invalid` member is set. Over MQTT that arrives as a JSON `null` (current `tesla/fleet-telemetry`) or as `{"invalid": true}` (decoded records). The ingestor:

- stores an invalid or empty datum as "no value" (empty `value_text`, NULL `value_num`) in `telemetry_events` and `vehicle_latest`, so `/latest` never keeps a stale destination or ETA;
- stores `DestinationLocation.value_text` as compact JSON `{"latitude":..,"longitude":..}`, like `Location`;
- while a trip is open, copies every **valid** `DestinationName` and `DestinationLocation` to the trip's `dest_name`, `dest_lat` and `dest_lon`. A later invalid value does not overwrite them, so the trip keeps the last destination that was actually set; a new valid destination replaces it.

Not streamed on purpose: `RouteLastUpdated` (documented by Tesla as broken and returning no data), `RouteLine` (a large base64 polyline, not needed to show a destination), `OriginLocation` (trips already store `start_lat`/`start_lon`), `TpmsLastSeenPressureTime*` (extra signal volume not needed since `vehicle_latest.updated_at` tracks freshness) and `MaxSpeedToReachDestinationMph` (field 265, firmware `2026.32+` per `vehicle_data.proto`).

### Schema migrations

All tables (`alerts`, `battery_days`, `parking_sessions`, `sentry_events`, `trip_route_points`, `tesla_api_usage`) use `CREATE TABLE IF NOT EXISTS` and all new columns on `trips` (`dest_*`, `start_energy_kwh`, `end_energy_kwh`, `energy_used_kwh`, `wh_per_km`, `avg_speed_kmh`, `outside_temp_*`, `avg_outside_temp_c`, `assisted_*`) and `charges` (`charger_class`, `fast_charger_type`, `cable_type`, `avg_power_kw`, `power_*`, `peak_voltage_v`, `pack_voltage_v`, `pack_current_a`, `charge_amps`, `phases`) are added via additive, idempotent `ALTER TABLE ... ADD COLUMN` guarded by `PRAGMA table_info`. Existing rows are preserved with NULL in new columns.

### Trip routes (`trip_route_points`) and startup backfill

While a trip is open, each valid `Location` sample (finite coordinates in range, not invalid/null, not `0,0`) is appended to `trip_route_points(trip_id, seq, ts, lat, lon)`. At trip close, the route is finalized to include the final position, drop consecutive duplicates, and evenly downsample to at most 2,000 points per trip while keeping the first and last point.

On ingestor startup, every trip with zero route points is backfilled inside a single transaction from `telemetry_events` `Location` rows within `[started_at - 2s, ended_at + 2s]` (using the current time for an open trip), scanning the existing `(vin, signal_name, ts)` index. Trips with no recorded `Location` samples in that window stay at zero points. The backfill is safely repeatable and does not modify `trips` or `telemetry_events`.

When upgrading an existing deployment, rebuild and restart the `ingestor` container first (`docker compose up -d --build ingestor`) so the new tables are created and existing trip routes are backfilled before restarting Vroom. `fleet-telemetry`, `mosquitto`, and `caddy` do not need to be touched.

### Tesla API usage counters (`tesla_api_usage`) and optional CLI

`GET /usage` returns the current UTC calendar month's local usage counters: streaming signals counted from `telemetry_events` (excluding server-generated `connectivity`, keeping `alert:*` rows) plus any local `command`, `data`, or `wake` call counts stored in `tesla_api_usage(month, kind, count)`. The HTTP API stays strictly read-only.

If your own scripts make Tesla Fleet API calls outside Vroom, you can optionally record them with the ingestor CLI subcommand (increments the current UTC month counter):

```sh
docker compose exec -T ingestor python3 /app/ingestor.py record-api-call wake 1
docker compose exec -T ingestor python3 /app/ingestor.py record-api-call command 2
docker compose exec -T ingestor python3 /app/ingestor.py record-api-call data 1
```

## Tests

The ingestor has unit tests that use a temporary SQLite file and never connect to MQTT:

```sh
python3 -m pip install -r telemetry/ingestor/requirements.txt
python3 -m unittest discover -s telemetry/ingestor -v
```

CI runs them with the standard-library `unittest` runner on Python 3.12, as in the ingestor image.

## Read-only API

The ingestor exposes, on `127.0.0.1:8787` by default:

- `GET /health`
- `GET /latest`
- `GET /trips`
- `GET /trips/<id>/route` (ordered `[lon, lat, unix_seconds]` points for one trip; no VIN)
- `GET /charges`
- `GET /parking`
- `GET /sentry`
- `GET /alerts`
- `GET /battery`
- `GET /events?signal=Soc`
- `GET /stats`
- `GET /usage` (current UTC month streaming + recorded API call counts; no VIN)

Point Vroom’s `UPSTREAM_URL` at this API (see [docs/DEPLOY.md](../docs/DEPLOY.md)).
