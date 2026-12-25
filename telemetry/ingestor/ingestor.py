#!/usr/bin/env python3
"""Fleet Telemetry MQTT → SQLite ingestor and private read-only HTTP API."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import sqlite3
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import paho.mqtt.client as mqtt

LOG = logging.getLogger("ingestor")

MQTT_HOST = os.environ.get("MQTT_HOST", "mosquitto")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
MQTT_TOPIC_BASE = os.environ.get("MQTT_TOPIC_BASE", "telemetry").rstrip("/")
SQLITE_PATH = os.environ.get("SQLITE_PATH", "/data/vehicle.db")
API_HOST = os.environ.get("API_HOST", "0.0.0.0")
API_PORT = int(os.environ.get("API_PORT", "8787"))
EXPECTED_VIN = os.environ.get("EXPECTED_VIN", "5YJ3E1EA7KF000001")
MQTT_CLIENT_ID = os.environ.get("MQTT_CLIENT_ID", "tesla-ingestor")
# Shared broker (hosted version): when set, only this car is ever received. Empty means no car yet.
MQTT_ONLY_VIN = os.environ.get("MQTT_ONLY_VIN")
# Raw samples older than this are deleted. Trips, routes, charges and stats are kept. 0 keeps everything.
EVENT_RETENTION_DAYS = int(os.environ.get("EVENT_RETENTION_DAYS", "0"))

# End a trip after this many seconds of speed <= STOP_SPEED_MPH (and/or Park).
TRIP_IDLE_SECONDS = 180
STOP_SPEED_MPH = 0.8
MILES_TO_KM = 1.609344

CHARGING_STATES = {
    "charging",
    "starting",
    "chargestatecharging",
    "chargestatestarting",
    "detailedchargestatecharging",
    "detailedchargestatestarting",
}
ENDED_CHARGE_STATES = {
    "complete",
    "stopped",
    "disconnected",
    "nopower",
    "chargestatecomplete",
    "chargestatestopped",
    "chargestatedisconnected",
    "chargestatenopower",
    "detailedchargestatecomplete",
    "detailedchargestatestopped",
    "detailedchargestatedisconnected",
    "detailedchargestatenopower",
}
DRIVE_GEARS = {"d", "r", "n", "drive", "reverse", "neutral", "shiftdrive", "shiftreverse", "shiftneutral",
               "shiftstated", "shiftstater", "shiftstaten"}
PARK_GEARS = {"p", "park", "shiftpark", "shiftrangepark", "shiftstatep"}

# Location-like signals are stored in value_text as compact JSON {"latitude":..,"longitude":..}.
LOCATION_SIGNALS = {"Location", "DestinationLocation"}
# Navigation destination signals. Tesla reports them invalid while no destination is set.
NAV_SIGNALS = {
    "DestinationName",
    "DestinationLocation",
    "MinutesToArrival",
    "MilesToArrival",
    "ExpectedEnergyPercentAtTripArrival",
    "RouteTrafficMinutesDelay",
}
# TPMS pressure signals briefly report invalid/empty at drive start and park. Keep the last valid
# numeric reading in vehicle_latest while still logging every raw sample in telemetry_events.
TPMS_PRESSURE_SIGNALS = {
    "TpmsPressureFl",
    "TpmsPressureFr",
    "TpmsPressureRl",
    "TpmsPressureRr",
}

# Columns added after the first schema. Each is nullable, so rows that predate it stay valid.
# Hidden accumulators (trips.outside_temp_*, charges.power_*) feed the values derived at close and
# are not exposed by the API.
COLUMN_MIGRATIONS = (
    ("trips", "dest_name", "TEXT"),
    ("trips", "dest_lat", "REAL"),
    ("trips", "dest_lon", "REAL"),
    ("trips", "start_energy_kwh", "REAL"),
    ("trips", "end_energy_kwh", "REAL"),
    ("trips", "energy_used_kwh", "REAL"),
    ("trips", "wh_per_km", "REAL"),
    ("trips", "avg_speed_kmh", "REAL"),
    ("trips", "outside_temp_sum", "REAL"),
    ("trips", "outside_temp_count", "INTEGER"),
    ("trips", "avg_outside_temp_c", "REAL"),
    # charger_class is derived from telemetry only: supercharger | dc | ac. Splitting AC into
    # home / other depends on the owner's home location, a dashboard setting, so the dashboard
    # does it on read.
    ("charges", "charger_class", "TEXT"),
    ("charges", "fast_charger_type", "TEXT"),
    ("charges", "cable_type", "TEXT"),
    ("charges", "avg_power_kw", "REAL"),
    ("charges", "power_sum", "REAL"),
    ("charges", "power_count", "INTEGER"),
    ("charges", "peak_voltage_v", "REAL"),
    ("charges", "pack_voltage_v", "REAL"),
    ("charges", "pack_current_a", "REAL"),
    ("charges", "charge_amps", "REAL"),
    ("charges", "phases", "INTEGER"),
    # Assisted-driving km per trip (v0.4.0+, HW4 / firmware 2025.44.25.5+).
    # Raw MilesSinceReset / SelfDrivingMilesSinceReset boundaries stay internal; derived km/% are
    # exposed via /trips.
    ("trips", "start_miles_since_reset", "REAL"),
    ("trips", "end_miles_since_reset", "REAL"),
    ("trips", "start_self_driving_miles", "REAL"),
    ("trips", "end_self_driving_miles", "REAL"),
    ("trips", "assisted_km", "REAL"),
    ("trips", "assisted_pct", "REAL"),
    ("trips", "assisted_reset_detected", "INTEGER"),
)

# Parking session constants (v0.4.0+).
SENTRY_ACTIVE_STATES = {"armed", "aware", "panic", "quiet"}
SENTRY_ALERT_KINDS = ("aware", "panic")
HVAC_ACTIVE_STATES = {"on", "precondition", "overheatprotect"}
PARKING_TRACKED_SIGNALS = {
    "SentryMode",
    "HvacPower",
    "CabinOverheatProtectionMode",
    "Soc",
    "BatteryLevel",
    "EnergyRemaining",
    "RatedRange",
    "EstBatteryRange",
    "Location",
}
# Ignore trivial micro-stops (< 5 min) unless a Sentry event occurred during them.
MIN_PARKING_DURATION_SECONDS = 300
# Require at least 30 min before extrapolating %/day drain rate.
MIN_DRAIN_RATE_DURATION_SECONDS = 1800
DEST_PLACE_MATCH_METRES = 250.0

# Battery health snapshot: one row per UTC day, kept from the highest-SOC sample of the day
# (>= BATTERY_SNAPSHOT_MIN_SOC) so the "range at 100 %" estimate is not skewed by low-pack samples.
BATTERY_SNAPSHOT_MIN_SOC = 50.0
BATTERY_SNAPSHOT_SIGNALS = {"Soc", "BatteryLevel", "RatedRange", "EstBatteryRange", "EnergyRemaining",
                            "NominalFullPackEnergyKwh"}
# Per-session charge details tracked while a charge is open (see update_charge_metrics).
CHARGE_METRIC_SIGNALS = {
    "ACChargingPower", "DCChargingPower", "ACChargingEnergyIn", "DCChargingEnergyIn", "FastChargerPresent",
    "FastChargerType", "ChargingCableType", "ChargerVoltage", "PackVoltage", "PackCurrent", "ChargeAmps",
    "ChargerPhases",
}
# Minimum distance for a trustworthy Wh/km (very short trips are dominated by standby consumption).
MIN_WH_PER_KM_DISTANCE_KM = 0.5
# Accept a delayed MilesSinceReset / SelfDrivingMilesSinceReset sample shortly after trip close
# (before the next trip starts) so short trips still finalize assisted_km accurately.
ASSISTED_LATE_WINDOW_SECONDS = 300
ASSISTED_SIGNALS = {"MilesSinceReset", "SelfDrivingMilesSinceReset"}

# Trip route storage (v0.8.0+): max points kept per trip after even downsampling, and window
# tolerance on each side when backfilling from telemetry_events.
TRIP_ROUTE_MAX_POINTS = 2000
TRIP_ROUTE_BACKFILL_TOLERANCE_SECONDS = 2
TRIP_ROUTE_PATH_RE = re.compile(r"^/trips/([^/]+)/route$")
MAX_SAFE_TRIP_ID = (1 << 53) - 1

# Official Tesla Fleet API pricing (developer.tesla.com, 1 Dec 2026).
# Mirrored in src/shared/tesla-usage.ts.
TESLA_USAGE_PRICING = {
    "streaming_signals_per_usd": 150_000,
    "commands_per_usd": 1_000,
    "data_requests_per_usd": 500,
    "wakes_per_usd": 50,
    "monthly_credit_usd": 10.0,
}
TESLA_USAGE_KINDS = ("command", "data", "wake")

TRIP_API_COLUMNS = (
    "id", "vin", "started_at", "ended_at", "start_lat", "start_lon", "end_lat", "end_lon",
    "start_odometer_km", "end_odometer_km", "distance_km", "start_soc", "end_soc",
    "max_speed_kmh", "avg_speed_kmh", "energy_used_kwh", "wh_per_km", "avg_outside_temp_c",
    "dest_name", "dest_lat", "dest_lon", "assisted_km", "assisted_pct", "assisted_reset_detected",
    "status",
)
CHARGE_API_COLUMNS = (
    "id", "vin", "started_at", "ended_at", "start_soc", "end_soc", "energy_added_kwh",
    "max_power_kw", "avg_power_kw", "charger_type", "charger_class", "fast_charger_type",
    "cable_type", "peak_voltage_v", "pack_voltage_v", "pack_current_a", "charge_amps", "phases",
    "lat", "lon", "status",
)
PARKING_API_COLUMNS = (
    "id", "vin", "started_at", "ended_at", "lat", "lon", "place_name",
    "start_soc", "end_soc", "start_energy_kwh", "end_energy_kwh", "energy_lost_kwh",
    "start_rated_range_km", "end_rated_range_km", "range_lost_km", "duration_s",
    "drain_pct_per_day", "sentry_minutes", "hvac_minutes", "overheat_protect_active",
    "low_confidence", "likely_cause", "status",
)
SENTRY_API_COLUMNS = (
    "id", "vin", "ts", "kind", "prev_state", "state", "lat", "lon", "parking_session_id",
)

_db_lock = threading.Lock()
_db: sqlite3.Connection | None = None


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def iso(ts: datetime | None = None) -> str:
    t = ts or utcnow()
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def parse_ts(value: Any, fallback: datetime | None = None) -> datetime:
    if value is None:
        return fallback or utcnow()
    if isinstance(value, (int, float)):
        # ns, us, or seconds
        n = float(value)
        if n > 1e14:
            n /= 1e9
        elif n > 1e11:
            n /= 1e3
        return datetime.fromtimestamp(n, tz=timezone.utc)
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return fallback or utcnow()
        try:
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            return datetime.fromisoformat(s)
        except ValueError:
            pass
        try:
            return parse_ts(float(s), fallback)
        except ValueError:
            return fallback or utcnow()
    if isinstance(value, dict):
        for k in ("seconds", "Seconds"):
            if k in value:
                nanos = value.get("nanos") or value.get("Nanos") or 0
                return datetime.fromtimestamp(int(value[k]) + int(nanos) / 1e9, tz=timezone.utc)
    return fallback or utcnow()


def to_float(value: Any) -> float | None:
    if value is None or value is False:
        return None
    if isinstance(value, bool):
        return float(int(value))
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value.strip())
        except ValueError:
            return None
    if isinstance(value, dict):
        for k in (
            "stringValue",
            "string_value",
            "doubleValue",
            "double_value",
            "floatValue",
            "float_value",
            "intValue",
            "int_value",
            "longValue",
            "long_value",
            "uintValue",
            "value",
        ):
            if k in value:
                return to_float(value[k])
    return None


def to_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, dict):
        for k in ("stringValue", "string_value"):
            if isinstance(value.get(k), str):
                return value[k]
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return str(value)


def is_invalid(value: Any) -> bool:
    """True when a decoded Tesla Value carries the `invalid` oneof member instead of a typed value.

    Decoded payloads arrive as {"invalid": true}, or still wrapped as {"value": {"invalid": true}}.
    The oneof being set to `invalid` at all means "no value", whatever the bool says.
    """
    if not isinstance(value, dict):
        return False
    if "invalid" in value or "Invalid" in value:
        return True
    return any(isinstance(value.get(k), dict) and is_invalid(value[k]) for k in ("value", "Value"))


def miles_to_km(miles: float | None) -> float | None:
    if miles is None:
        return None
    return miles * MILES_TO_KM


def normalize_state(value: Any) -> str:
    text = to_text(value).strip()
    return re.sub(r"[^a-z0-9]", "", text.lower())


def extract_location(value: Any) -> tuple[float | None, float | None]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return None, None
    if not isinstance(value, dict):
        return None, None
    # Common Tesla decoded shapes
    candidates = [value]
    for k in ("locationValue", "location_value", "value", "Location"):
        if isinstance(value.get(k), dict):
            candidates.append(value[k])
    for obj in candidates:
        lat = obj.get("latitude", obj.get("Latitude", obj.get("lat")))
        lon = obj.get("longitude", obj.get("Longitude", obj.get("lon", obj.get("lng"))))
        lat_f, lon_f = to_float(lat), to_float(lon)
        if lat_f is not None and lon_f is not None:
            return lat_f, lon_f
    return None, None


def unwrap_payload(payload: Any) -> Any:
    """MQTT metric payloads may be JSON, or JSON-encoded twice."""
    if isinstance(payload, (bytes, bytearray)):
        try:
            payload = payload.decode("utf-8")
        except UnicodeDecodeError:
            return payload
    if isinstance(payload, str):
        s = payload.strip()
        if not s:
            return ""
        try:
            payload = json.loads(s)
        except json.JSONDecodeError:
            return s
    # One more unwrap if the field itself is a JSON string
    if isinstance(payload, str):
        s = payload.strip()
        if s.startswith("{") or s.startswith("[") or s[:1].isdigit() or s[:1] == "-":
            try:
                return json.loads(s)
            except json.JSONDecodeError:
                return s
    if isinstance(payload, dict):
        # tesla decoded datum wrappers
        for k in ("value", "Value", "datum", "data"):
            if k in payload and len(payload) <= 4:
                # Don't unwrap Location-like objects
                if any(x in payload for x in ("latitude", "longitude", "Latitude", "Longitude")):
                    break
                return unwrap_payload(payload[k])
    return payload


@contextmanager
def db_transaction(conn: sqlite3.Connection):
    """Explicit transaction helper for connections opened with isolation_level=None."""
    if conn.in_transaction:
        yield
        return
    conn.execute("BEGIN")
    try:
        yield
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise


def connect_db(run_backfill: bool = True) -> sqlite3.Connection:
    Path(SQLITE_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(SQLITE_PATH, check_same_thread=False, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS telemetry_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            vin TEXT NOT NULL,
            signal_name TEXT NOT NULL,
            value_text TEXT,
            value_num REAL,
            raw_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_events_vin_ts ON telemetry_events (vin, ts);
        CREATE INDEX IF NOT EXISTS idx_events_vin_signal_ts ON telemetry_events (vin, signal_name, ts);

        CREATE TABLE IF NOT EXISTS trips (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vin TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            start_lat REAL,
            start_lon REAL,
            end_lat REAL,
            end_lon REAL,
            start_odometer_km REAL,
            end_odometer_km REAL,
            distance_km REAL,
            start_soc REAL,
            end_soc REAL,
            max_speed_kmh REAL,
            dest_name TEXT,
            dest_lat REAL,
            dest_lon REAL,
            status TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trips_vin_started ON trips (vin, started_at);

        CREATE TABLE IF NOT EXISTS trip_route_points (
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            ts TEXT NOT NULL,
            lat REAL NOT NULL,
            lon REAL NOT NULL,
            PRIMARY KEY (trip_id, seq)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS tesla_api_usage (
            month TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('command','data','wake')),
            count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (month, kind)
        );

        CREATE TABLE IF NOT EXISTS charges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vin TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            start_soc REAL,
            end_soc REAL,
            energy_added_kwh REAL,
            max_power_kw REAL,
            charger_type TEXT,
            lat REAL,
            lon REAL,
            status TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_charges_vin_started ON charges (vin, started_at);

        CREATE TABLE IF NOT EXISTS vehicle_latest (
            vin TEXT NOT NULL,
            signal_name TEXT NOT NULL,
            value_text TEXT,
            value_num REAL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (vin, signal_name)
        );

        CREATE TABLE IF NOT EXISTS alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vin TEXT NOT NULL,
            name TEXT NOT NULL,
            audiences TEXT,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            first_seen_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (vin, name, started_at)
        );
        CREATE INDEX IF NOT EXISTS idx_alerts_vin_started ON alerts (vin, started_at);

        CREATE TABLE IF NOT EXISTS battery_days (
            vin TEXT NOT NULL,
            day TEXT NOT NULL,
            ts TEXT NOT NULL,
            soc REAL,
            range_km REAL,
            rated_range_km REAL,
            range_at_100_km REAL,
            energy_remaining_kwh REAL,
            nominal_full_pack_kwh REAL,
            module_temp_min_c REAL,
            module_temp_max_c REAL,
            battery_heater_on INTEGER,
            PRIMARY KEY (vin, day)
        );

        CREATE TABLE IF NOT EXISTS parking_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vin TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            lat REAL,
            lon REAL,
            place_name TEXT,
            start_soc REAL,
            end_soc REAL,
            start_energy_kwh REAL,
            end_energy_kwh REAL,
            energy_lost_kwh REAL,
            start_rated_range_km REAL,
            end_rated_range_km REAL,
            range_lost_km REAL,
            duration_s INTEGER,
            drain_pct_per_day REAL,
            sentry_minutes REAL NOT NULL DEFAULT 0,
            hvac_minutes REAL NOT NULL DEFAULT 0,
            overheat_protect_active INTEGER NOT NULL DEFAULT 0,
            sample_count INTEGER NOT NULL DEFAULT 0,
            low_confidence INTEGER NOT NULL DEFAULT 0,
            likely_cause TEXT,
            status TEXT NOT NULL,
            _last_sample_at TEXT,
            _last_sentry_on INTEGER NOT NULL DEFAULT 0,
            _last_hvac_on INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_parking_vin_started ON parking_sessions (vin, started_at);

        CREATE TABLE IF NOT EXISTS sentry_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vin TEXT NOT NULL,
            ts TEXT NOT NULL,
            kind TEXT NOT NULL,
            prev_state TEXT,
            state TEXT NOT NULL,
            lat REAL,
            lon REAL,
            parking_session_id INTEGER REFERENCES parking_sessions(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sentry_vin_ts ON sentry_events (vin, ts);
        CREATE INDEX IF NOT EXISTS idx_sentry_parking ON sentry_events (parking_session_id);
        """
    )
    migrate_schema(conn)
    if run_backfill:
        backfill_trip_routes(conn)
    return conn


def migrate_schema(conn: sqlite3.Connection) -> None:
    """Add columns that a database created by an older ingestor lacks. Additive and idempotent:
    existing rows are kept and the new columns stay NULL on them."""
    for table, column, decl in COLUMN_MIGRATIONS:
        existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")


def db() -> sqlite3.Connection:
    global _db
    if _db is None:
        raise RuntimeError("database not initialized")
    return _db


def latest_num(vin: str, *names: str) -> float | None:
    q = ",".join("?" * len(names))
    row = db().execute(
        f"SELECT value_num FROM vehicle_latest WHERE vin=? AND signal_name IN ({q}) "
        "AND value_num IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
        (vin, *names),
    ).fetchone()
    return float(row["value_num"]) if row else None


def latest_num_with_ts(vin: str, name: str) -> tuple[float | None, datetime | None]:
    row = db().execute(
        "SELECT value_num, updated_at FROM vehicle_latest WHERE vin=? AND signal_name=? "
        "AND value_num IS NOT NULL LIMIT 1",
        (vin, name),
    ).fetchone()
    if not row:
        return None, None
    return float(row["value_num"]), parse_ts(row["updated_at"])


def latest_text(vin: str, *names: str) -> str | None:
    q = ",".join("?" * len(names))
    row = db().execute(
        f"SELECT value_text FROM vehicle_latest WHERE vin=? AND signal_name IN ({q}) "
        "AND value_text IS NOT NULL AND value_text != '' ORDER BY updated_at DESC LIMIT 1",
        (vin, *names),
    ).fetchone()
    return str(row["value_text"]) if row else None


def latest_location(vin: str) -> tuple[float | None, float | None]:
    lat, lon, _ = latest_location_with_ts(vin)
    return lat, lon


def latest_location_with_ts(vin: str) -> tuple[float | None, float | None, datetime | None]:
    row = db().execute(
        "SELECT value_text, updated_at FROM vehicle_latest WHERE vin=? AND signal_name='Location'",
        (vin,),
    ).fetchone()
    if not row:
        return None, None, None
    lat, lon = extract_location(row["value_text"])
    return lat, lon, parse_ts(row["updated_at"])


def is_valid_coord(lat: Any, lon: Any) -> bool:
    """True when (lat, lon) is a finite Earth coordinate and not Null Island (0, 0)."""
    if lat is None or lon is None:
        return False
    if isinstance(lat, bool) or isinstance(lon, bool):
        return False
    try:
        lat_f = float(lat)
        lon_f = float(lon)
    except (TypeError, ValueError):
        return False
    if not (math.isfinite(lat_f) and math.isfinite(lon_f)):
        return False
    if lat_f < -90.0 or lat_f > 90.0 or lon_f < -180.0 or lon_f > 180.0:
        return False
    if lat_f == 0.0 and lon_f == 0.0:
        return False
    return True


def downsample_route_points(
    points: list[tuple[str, float, float]],
    max_points: int = TRIP_ROUTE_MAX_POINTS,
) -> list[tuple[str, float, float]]:
    """Evenly downsample route points to at most max_points, always keeping first and last."""
    n = len(points)
    if max_points < 2 or n <= max_points:
        return list(points)
    last_idx = n - 1
    denom = max_points - 1
    out: list[tuple[str, float, float]] = []
    prev_idx = -1
    for i in range(max_points):
        if i == 0:
            idx = 0
        elif i == denom:
            idx = last_idx
        else:
            idx = int(i * last_idx / denom + 0.5)
            if idx <= prev_idx:
                idx = prev_idx + 1
            if idx >= last_idx:
                idx = last_idx - 1
        out.append(points[idx])
        prev_idx = idx
    out[0] = points[0]
    out[-1] = points[-1]
    return out


def normalize_route_points(
    points: list[tuple[str, float, float]],
    max_points: int = TRIP_ROUTE_MAX_POINTS,
) -> list[tuple[str, float, float]]:
    """Filter invalid coordinates, drop duplicate ts and consecutive duplicate coords, and cap."""
    cleaned: list[tuple[str, float, float]] = []
    seen_ts: set[str] = set()
    for ts_str, lat, lon in points:
        if not is_valid_coord(lat, lon):
            continue
        lat_f, lon_f = float(lat), float(lon)
        if ts_str in seen_ts:
            continue
        if cleaned and cleaned[-1][1] == lat_f and cleaned[-1][2] == lon_f:
            continue
        seen_ts.add(ts_str)
        cleaned.append((ts_str, lat_f, lon_f))
    return downsample_route_points(cleaned, max_points)


def append_trip_route_point(
    trip_id: int,
    ts: datetime | str,
    lat: float | None,
    lon: float | None,
    conn: sqlite3.Connection | None = None,
) -> bool:
    """Append one valid route point for an open trip. Idempotent on duplicate ts or consecutive coord."""
    if not is_valid_coord(lat, lon):
        return False
    c = conn or db()
    ts_str = ts if isinstance(ts, str) else iso(ts)
    lat_f, lon_f = float(lat), float(lon)
    # Reject duplicate ts (idempotent on re-ingestion / replay).
    dup_ts = c.execute(
        "SELECT 1 FROM trip_route_points WHERE trip_id=? AND ts=? LIMIT 1",
        (trip_id, ts_str),
    ).fetchone()
    if dup_ts is not None:
        return False
    last = c.execute(
        "SELECT seq, lat, lon FROM trip_route_points WHERE trip_id=? ORDER BY seq DESC LIMIT 1",
        (trip_id,),
    ).fetchone()
    if last is not None and last["lat"] == lat_f and last["lon"] == lon_f:
        return False
    next_seq = (int(last["seq"]) + 1) if last is not None else 0
    c.execute(
        "INSERT OR IGNORE INTO trip_route_points (trip_id, seq, ts, lat, lon) VALUES (?, ?, ?, ?, ?)",
        (trip_id, next_seq, ts_str, lat_f, lon_f),
    )
    return True


def finalize_trip_route(
    trip_id: int,
    end_ts: datetime | str | None = None,
    end_lat: float | None = None,
    end_lon: float | None = None,
    include_end_if_empty: bool = False,
    conn: sqlite3.Connection | None = None,
) -> int:
    """Finalize a trip's route at close: include end position, dedupe, and cap at TRIP_ROUTE_MAX_POINTS.

    Safe to call repeatedly (idempotent) and atomic via SQLite transaction.
    Returns the final number of stored route points.
    """
    c = conn or db()
    rows = c.execute(
        "SELECT seq, ts, lat, lon FROM trip_route_points WHERE trip_id=? ORDER BY seq ASC",
        (trip_id,),
    ).fetchall()
    raw: list[tuple[str, float, float]] = [(str(r["ts"]), float(r["lat"]), float(r["lon"])) for r in rows]
    if is_valid_coord(end_lat, end_lon) and (raw or include_end_if_empty):
        end_ts_str = (
            end_ts
            if isinstance(end_ts, str)
            else iso(end_ts) if end_ts is not None else iso()
        )
        raw.append((end_ts_str, float(end_lat), float(end_lon)))

    final = normalize_route_points(raw, TRIP_ROUTE_MAX_POINTS)
    existing = [(str(r["ts"]), float(r["lat"]), float(r["lon"])) for r in rows]
    existing_seqs = [int(r["seq"]) for r in rows]
    expected_seqs = list(range(len(final)))
    if final == existing and existing_seqs == expected_seqs:
        return len(final)

    with db_transaction(c):
        c.execute("DELETE FROM trip_route_points WHERE trip_id=?", (trip_id,))
        if final:
            c.executemany(
                "INSERT INTO trip_route_points (trip_id, seq, ts, lat, lon) VALUES (?, ?, ?, ?, ?)",
                [(trip_id, seq, ts_str, lat_f, lon_f) for seq, (ts_str, lat_f, lon_f) in enumerate(final)],
            )
    return len(final)


def backfill_trip_routes(conn: sqlite3.Connection, now: datetime | None = None) -> int:
    """Rebuild route points for every trip that has zero points, using telemetry_events Location rows.

    Uses the existing (vin, signal_name, ts) index and batches all writes in one transaction.
    Safe to run repeatedly: trips that already have points are skipped, and trips with no Location
    samples in their [started_at - 2s, ended_at + 2s] window stay at zero points.
    Returns the number of trips populated.
    """
    trips_missing = conn.execute(
        """
        SELECT t.id, t.vin, t.started_at, t.ended_at
        FROM trips t
        WHERE NOT EXISTS (
            SELECT 1 FROM trip_route_points p WHERE p.trip_id = t.id
        )
        ORDER BY t.id ASC
        """
    ).fetchall()
    if not trips_missing:
        return 0

    tol = timedelta(seconds=TRIP_ROUTE_BACKFILL_TOLERANCE_SECONDS)
    now_dt = now or utcnow()
    populated = 0

    with db_transaction(conn):
        for trip in trips_missing:
            started_dt = parse_ts(trip["started_at"])
            ended_dt = parse_ts(trip["ended_at"]) if trip["ended_at"] else now_dt
            start_bound = iso(started_dt - tol)
            end_bound = iso(ended_dt + tol)
            events = conn.execute(
                """
                SELECT ts, value_text
                FROM telemetry_events
                WHERE vin = ? AND signal_name = 'Location' AND ts >= ? AND ts <= ?
                ORDER BY ts ASC, id ASC
                """,
                (trip["vin"], start_bound, end_bound),
            ).fetchall()
            if not events:
                continue
            raw_points: list[tuple[str, float, float]] = []
            for ev in events:
                text = ev["value_text"]
                if not text:
                    continue
                lat, lon = extract_location(text)
                if is_valid_coord(lat, lon):
                    raw_points.append((str(ev["ts"]), float(lat), float(lon)))
            final = normalize_route_points(raw_points, TRIP_ROUTE_MAX_POINTS)
            if not final:
                continue
            conn.executemany(
                "INSERT INTO trip_route_points (trip_id, seq, ts, lat, lon) VALUES (?, ?, ?, ?, ?)",
                [(int(trip["id"]), seq, ts_str, lat_f, lon_f) for seq, (ts_str, lat_f, lon_f) in enumerate(final)],
            )
            populated += 1

    if populated:
        LOG.info("backfilled trip routes for %d trip(s)", populated)
    return populated


def utc_month_bounds(now: datetime | None = None) -> tuple[str, str, str]:
    """Return (month 'YYYY-MM', start_bound, next_bound) for the current calendar month in UTC.

    Bounds omit the trailing 'Z'/fractional seconds ('YYYY-MM-01T00:00:00') so ISO-8601 UTC strings
    both with and without microseconds compare accurately (in ASCII '.' < 'Z').
    """
    t = (now or utcnow()).astimezone(timezone.utc)
    month_key = f"{t.year:04d}-{t.month:02d}"
    start_bound = f"{t.year:04d}-{t.month:02d}-01T00:00:00"
    if t.month == 12:
        next_year, next_month = t.year + 1, 1
    else:
        next_year, next_month = t.year, t.month + 1
    next_bound = f"{next_year:04d}-{next_month:02d}-01T00:00:00"
    return month_key, start_bound, next_bound


def get_usage(conn: sqlite3.Connection, vin: str, now: datetime | None = None) -> dict[str, Any]:
    """Return local Tesla Fleet API usage counters for the current UTC calendar month.

    Scoped to `vin` for telemetry_events; never includes VIN or coordinates in the returned dict.
    Uses the existing (vin, ts) index range scan and excludes server-generated 'connectivity'.
    """
    now_dt = (now or utcnow()).astimezone(timezone.utc)
    month_key, start_bound, next_bound = utc_month_bounds(now_dt)
    streaming_row = conn.execute(
        """
        SELECT COUNT(*) AS n
        FROM telemetry_events
        WHERE vin = ? AND ts >= ? AND ts < ? AND signal_name != 'connectivity'
        """,
        (vin, start_bound, next_bound),
    ).fetchone()
    streaming = int(streaming_row["n"]) if streaming_row else 0

    rows = conn.execute(
        "SELECT kind, count FROM tesla_api_usage WHERE month = ?",
        (month_key,),
    ).fetchall()
    counts = {str(r["kind"]): int(r["count"]) for r in rows}
    return {
        "month": month_key,
        "streaming_signals": streaming,
        "commands": counts.get("command", 0),
        "data_requests": counts.get("data", 0),
        "wakes": counts.get("wake", 0),
        "as_of": iso(now_dt),
    }


def record_api_call(
    conn: sqlite3.Connection,
    kind: str,
    count: int = 1,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Increment one Tesla API call counter (command | data | wake) for the current UTC month."""
    if kind not in TESLA_USAGE_KINDS:
        raise ValueError(f"unknown kind: {kind!r} (expected one of {', '.join(TESLA_USAGE_KINDS)})")
    if isinstance(count, bool) or not isinstance(count, int) or count <= 0:
        raise ValueError("count must be a positive integer")
    month_key, _, _ = utc_month_bounds(now)
    with db_transaction(conn):
        conn.execute(
            """
            INSERT INTO tesla_api_usage (month, kind, count)
            VALUES (?, ?, ?)
            ON CONFLICT(month, kind) DO UPDATE SET count = count + excluded.count
            """,
            (month_key, kind, count),
        )
    row = conn.execute(
        "SELECT count FROM tesla_api_usage WHERE month = ? AND kind = ?",
        (month_key, kind),
    ).fetchone()
    return {"month": month_key, "kind": kind, "count": int(row["count"]) if row else count}


def open_trip(vin: str) -> sqlite3.Row | None:
    return db().execute(
        "SELECT * FROM trips WHERE vin=? AND status='open' ORDER BY id DESC LIMIT 1",
        (vin,),
    ).fetchone()


def open_charge(vin: str) -> sqlite3.Row | None:
    return db().execute(
        "SELECT * FROM charges WHERE vin=? AND status='open' ORDER BY id DESC LIMIT 1",
        (vin,),
    ).fetchone()


def open_parking(vin: str) -> sqlite3.Row | None:
    return db().execute(
        "SELECT * FROM parking_sessions WHERE vin=? AND status='open' ORDER BY id DESC LIMIT 1",
        (vin,),
    ).fetchone()


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def normalize_sentry_state(value: Any) -> str | None:
    raw = to_text(value).strip()
    if not raw:
        return None
    stripped = strip_enum_prefix(raw, "SentryModeState")
    key = stripped.lower()
    mapping = {
        "off": "Off",
        "idle": "Idle",
        "armed": "Armed",
        "aware": "Aware",
        "panic": "Panic",
        "quiet": "Quiet",
    }
    return mapping.get(key)


def normalize_hvac_power(value: Any) -> str | None:
    raw = to_text(value).strip()
    if not raw:
        return None
    stripped = strip_enum_prefix(raw, "HvacPowerState")
    key = stripped.lower()
    mapping = {
        "off": "Off",
        "on": "On",
        "precondition": "Precondition",
        "overheatprotect": "OverheatProtect",
    }
    return mapping.get(key)


def is_sentry_on(state: str | None) -> bool:
    return state is not None and state.lower() in SENTRY_ACTIVE_STATES


def is_hvac_on(state: str | None) -> bool:
    return state is not None and state.lower() in HVAC_ACTIVE_STATES


def derive_parking_cause(sentry_minutes: float, hvac_minutes: float, overheat_protect_active: bool) -> str:
    """Estimate the primary cause of idle drain during a parking session."""
    hvac_kwh = (hvac_minutes / 60.0) * 2.0
    sentry_kwh = (sentry_minutes / 60.0) * 0.25
    if overheat_protect_active and (hvac_minutes >= 5.0 or sentry_minutes < 15.0 or hvac_kwh >= sentry_kwh):
        return "overheat_protection"
    if hvac_minutes >= 10.0 and hvac_kwh >= sentry_kwh:
        return "climate"
    if sentry_minutes >= 15.0:
        return "sentry"
    return "standby"


def compute_parking_drain(
    start_soc: float | None,
    end_soc: float | None,
    start_energy: float | None,
    end_energy: float | None,
    start_range_km: float | None,
    end_range_km: float | None,
    nominal_pack: float | None,
    duration_s: int,
    sample_count: int,
) -> tuple[float | None, float | None, float | None, int]:
    """Return (energy_lost_kwh, range_lost_km, drain_pct_per_day, low_confidence)."""
    low_confidence = 0
    energy_lost: float | None = None
    if start_energy is not None and end_energy is not None:
        raw_delta = start_energy - end_energy
        if raw_delta < -0.5:
            # Significant BMS cold-soak / temperature rebound makes exact drain uncertain.
            low_confidence = 1
        energy_lost = max(0.0, round(raw_delta, 3))
    else:
        low_confidence = 1
        if start_soc is not None and end_soc is not None and nominal_pack:
            raw_soc_kwh = (start_soc - end_soc) / 100.0 * nominal_pack
            energy_lost = max(0.0, round(raw_soc_kwh, 3))

    if sample_count == 0:
        # Car stayed asleep between boundaries; interpolated across the full gap.
        low_confidence = 1

    range_lost: float | None = None
    if start_range_km is not None and end_range_km is not None:
        range_lost = max(0.0, round(start_range_km - end_range_km, 1))

    drain_pct_per_day: float | None = None
    if start_soc is not None and end_soc is not None and duration_s >= MIN_DRAIN_RATE_DURATION_SECONDS:
        days = duration_s / 86400.0
        drain_pct_per_day = max(0.0, round((start_soc - end_soc) / days, 2))

    return energy_lost, range_lost, drain_pct_per_day, low_confidence


def start_parking(vin: str, ts: datetime, place_name: str | None = None) -> None:
    if open_parking(vin) or open_trip(vin) or open_charge(vin):
        return
    lat, lon = latest_location(vin)
    soc = latest_num(vin, "Soc", "BatteryLevel")
    energy = latest_num(vin, "EnergyRemaining")
    rated_mi = latest_num(vin, "RatedRange")
    est_mi = latest_num(vin, "EstBatteryRange")
    range_km = miles_to_km(rated_mi if rated_mi is not None else est_mi)
    sentry_state = normalize_sentry_state(latest_text(vin, "SentryMode"))
    hvac_state = normalize_hvac_power(latest_text(vin, "HvacPower"))
    sentry_on = 1 if is_sentry_on(sentry_state) else 0
    hvac_on = 1 if is_hvac_on(hvac_state) else 0
    overheat = 1 if hvac_state == "OverheatProtect" else 0
    now_iso = iso(ts)
    db().execute(
        """
        INSERT INTO parking_sessions (
            vin, started_at, lat, lon, place_name, start_soc, start_energy_kwh,
            start_rated_range_km, sentry_minutes, hvac_minutes, overheat_protect_active,
            sample_count, low_confidence, likely_cause, status,
            _last_sample_at, _last_sentry_on, _last_hvac_on
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0, ?, 'open', ?, ?, ?)
        """,
        (
            vin, now_iso, lat, lon, place_name, soc, energy,
            None if range_km is None else round(range_km, 1),
            overheat, derive_parking_cause(0.0, 0.0, bool(overheat)),
            now_iso, sentry_on, hvac_on,
        ),
    )
    LOG.info("parking started vin=%s at=%s", vin, now_iso)


def update_parking_metrics(vin: str, ts: datetime, signal: str, text: str) -> None:
    session = open_parking(vin)
    if not session:
        return
    last_at = parse_ts(session["_last_sample_at"] or session["started_at"])
    dt_min = max(0.0, (ts - last_at).total_seconds() / 60.0)
    sentry_min = float(session["sentry_minutes"] or 0.0)
    hvac_min = float(session["hvac_minutes"] or 0.0)
    if session["_last_sentry_on"]:
        sentry_min += dt_min
    if session["_last_hvac_on"]:
        hvac_min += dt_min

    sentry_on = int(session["_last_sentry_on"] or 0)
    hvac_on = int(session["_last_hvac_on"] or 0)
    overheat = int(session["overheat_protect_active"] or 0)
    if signal == "SentryMode":
        s = normalize_sentry_state(text)
        if s is not None:
            sentry_on = 1 if is_sentry_on(s) else 0
    elif signal == "HvacPower":
        h = normalize_hvac_power(text)
        if h is not None:
            hvac_on = 1 if is_hvac_on(h) else 0
            if h == "OverheatProtect":
                overheat = 1

    lat, lon = session["lat"], session["lon"]
    if (lat is None or lon is None) and signal == "Location":
        new_lat, new_lon = extract_location(text)
        if new_lat is not None and new_lon is not None:
            lat, lon = new_lat, new_lon

    cause = derive_parking_cause(sentry_min, hvac_min, bool(overheat))
    db().execute(
        """
        UPDATE parking_sessions SET
            lat=?, lon=?, sentry_minutes=?, hvac_minutes=?, overheat_protect_active=?,
            sample_count=sample_count + 1, likely_cause=?,
            _last_sample_at=?, _last_sentry_on=?, _last_hvac_on=?
        WHERE id=?
        """,
        (
            lat, lon, round(sentry_min, 2), round(hvac_min, 2), overheat, cause,
            iso(ts), sentry_on, hvac_on, session["id"],
        ),
    )


def finish_parking(vin: str, ts: datetime) -> None:
    session = open_parking(vin)
    if not session:
        return
    started = parse_ts(session["started_at"])
    duration_s = max(0, int((ts - started).total_seconds()))
    sentry_count = db().execute(
        "SELECT COUNT(*) AS n FROM sentry_events WHERE parking_session_id=? AND kind IN ('aware', 'panic')",
        (session["id"],),
    ).fetchone()["n"]
    if duration_s < MIN_PARKING_DURATION_SECONDS and sentry_count == 0:
        db().execute("DELETE FROM parking_sessions WHERE id=?", (session["id"],))
        return

    last_at = parse_ts(session["_last_sample_at"] or session["started_at"])
    dt_min = max(0.0, (ts - last_at).total_seconds() / 60.0)
    sentry_min = float(session["sentry_minutes"] or 0.0) + (dt_min if session["_last_sentry_on"] else 0.0)
    hvac_min = float(session["hvac_minutes"] or 0.0) + (dt_min if session["_last_hvac_on"] else 0.0)
    overheat = bool(session["overheat_protect_active"])

    end_soc = latest_num(vin, "Soc", "BatteryLevel")
    end_energy = latest_num(vin, "EnergyRemaining")
    rated_mi = latest_num(vin, "RatedRange")
    est_mi = latest_num(vin, "EstBatteryRange")
    end_range_km = miles_to_km(rated_mi if rated_mi is not None else est_mi)
    if end_range_km is not None:
        end_range_km = round(end_range_km, 1)
    nominal_pack = latest_num(vin, "NominalFullPackEnergyKwh")

    energy_lost, range_lost, drain_pct_per_day, low_confidence = compute_parking_drain(
        session["start_soc"], end_soc,
        session["start_energy_kwh"], end_energy,
        session["start_rated_range_km"], end_range_km,
        nominal_pack, duration_s, int(session["sample_count"] or 0),
    )
    cause = derive_parking_cause(sentry_min, hvac_min, overheat)
    db().execute(
        """
        UPDATE parking_sessions SET
            ended_at=?, end_soc=?, end_energy_kwh=?, energy_lost_kwh=?,
            end_rated_range_km=?, range_lost_km=?, duration_s=?, drain_pct_per_day=?,
            sentry_minutes=?, hvac_minutes=?, low_confidence=?, likely_cause=?,
            status='closed', _last_sample_at=?
        WHERE id=?
        """,
        (
            iso(ts), end_soc, end_energy, energy_lost, end_range_km, range_lost, duration_s,
            drain_pct_per_day, round(sentry_min, 2), round(hvac_min, 2), low_confidence, cause,
            iso(ts), session["id"],
        ),
    )
    LOG.info(
        "parking ended vin=%s id=%s duration_s=%s energy_lost=%s cause=%s",
        vin, session["id"], duration_s, energy_lost, cause,
    )


def record_sentry_transition(vin: str, text: str, ts: datetime) -> None:
    new_state = normalize_sentry_state(text)
    if not new_state:
        return
    prev_state = latest_text(vin, "_sentry_prev_state")
    if prev_state == new_state:
        return
    lat, lon = latest_location(vin)
    session = open_parking(vin)
    parking_id = session["id"] if session else None
    db().execute(
        """
        INSERT INTO sentry_events (vin, ts, kind, prev_state, state, lat, lon, parking_session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (vin, iso(ts), new_state.lower(), prev_state, new_state, lat, lon, parking_id),
    )
    upsert_latest(vin, "_sentry_prev_state", new_state, None, ts)


def compute_assisted_driving(
    start_msr: float | None,
    end_msr: float | None,
    start_sd: float | None,
    end_sd: float | None,
    distance_km: float | None,
) -> tuple[float | None, float | None, int | None]:
    """Compute (assisted_km, assisted_pct, assisted_reset_detected) from MilesSinceReset &
    SelfDrivingMilesSinceReset (fields 258-259, firmware 2025.44.25.5+, HW4). Returns all None
    when the vehicle has never reported SelfDrivingMilesSinceReset."""
    if start_sd is None or end_sd is None:
        return None, None, None
    sd_reset = end_sd < start_sd
    msr_reset = start_msr is not None and end_msr is not None and end_msr < start_msr
    if sd_reset or msr_reset:
        # Counter was reset between trip boundaries. If both counters reset right at the start of
        # the trip (post-reset total miles cover >= 90% of trip distance), use the post-reset value;
        # otherwise mark assisted distance/pct unknown while keeping reset=1.
        if (
            msr_reset
            and sd_reset
            and end_msr is not None
            and end_msr > 0
            and end_sd >= 0
            and end_sd <= end_msr
        ):
            post_reset_total_km = miles_to_km(end_msr)
            if distance_km is None or (post_reset_total_km is not None and post_reset_total_km >= distance_km * 0.9):
                assisted_km = round(miles_to_km(end_sd) or 0.0, 2)
                assisted_pct = round(min(100.0, max(0.0, (end_sd / end_msr) * 100.0)), 1)
                return assisted_km, assisted_pct, 1
        return None, None, 1

    delta_sd_km = miles_to_km(end_sd - start_sd)
    if delta_sd_km is None:
        return None, None, None
    delta_msr_km = (
        miles_to_km(end_msr - start_msr)
        if start_msr is not None and end_msr is not None and end_msr >= start_msr
        else None
    )
    total_km = delta_msr_km if (delta_msr_km is not None and delta_msr_km > 0) else distance_km
    if total_km is not None and total_km > 0:
        clamped = min(max(0.0, delta_sd_km), total_km)
        pct = round(min(100.0, max(0.0, (clamped / total_km) * 100.0)), 1)
        return round(clamped, 2), pct, 0
    return round(max(0.0, delta_sd_km), 2), None, 0


def start_trip(vin: str, ts: datetime) -> None:
    if open_trip(vin):
        return
    finish_parking(vin, ts)
    lat, lon, loc_ts = latest_location_with_ts(vin)
    odo = miles_to_km(latest_num(vin, "Odometer"))
    soc = latest_num(vin, "Soc", "BatteryLevel")
    energy = latest_num(vin, "EnergyRemaining")
    msr = latest_num(vin, "MilesSinceReset")
    sd_miles = latest_num(vin, "SelfDrivingMilesSinceReset")
    cur = db().execute(
        """
        INSERT INTO trips (
            vin, started_at, start_lat, start_lon, start_odometer_km, start_soc,
            start_energy_kwh, start_miles_since_reset, start_self_driving_miles,
            max_speed_kmh, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.0, 'open')
        """,
        (vin, iso(ts), lat, lon, odo, soc, energy, msr, sd_miles),
    )
    trip_id = cur.lastrowid
    if (
        trip_id is not None
        and loc_ts is not None
        and abs((ts - loc_ts).total_seconds()) <= TRIP_ROUTE_BACKFILL_TOLERANCE_SECONDS
        and is_valid_coord(lat, lon)
    ):
        append_trip_route_point(int(trip_id), loc_ts, lat, lon)
    LOG.info("trip started vin=%s at=%s", vin, iso(ts))


def trip_energy_used(start_soc, end_soc, start_energy, end_energy, nominal_pack) -> float | None:
    """Energy a trip used, in kWh. Preferred: EnergyRemaining delta. Fallback: SOC delta times the
    nominal full pack energy (NominalFullPackEnergyKwh: firmware 2026.32+ per vehicle_data.proto
    field 263, may not be reported by older firmware). None when neither is known, so the API
    reports "no value" instead of a guess."""
    if start_energy is not None and end_energy is not None and end_energy <= start_energy:
        return round(start_energy - end_energy, 4)
    if start_soc is not None and end_soc is not None and nominal_pack and end_soc <= start_soc:
        return round((start_soc - end_soc) / 100.0 * nominal_pack, 4)
    return None


def finish_trip(vin: str, ts: datetime) -> None:
    trip = open_trip(vin)
    if not trip:
        return
    lat, lon, loc_ts = latest_location_with_ts(vin)
    odo = miles_to_km(latest_num(vin, "Odometer"))
    soc = latest_num(vin, "Soc", "BatteryLevel")
    energy = latest_num(vin, "EnergyRemaining")
    started = parse_ts(trip["started_at"])
    raw_end_msr, msr_ts = latest_num_with_ts(vin, "MilesSinceReset")
    raw_end_sd, sd_ts = latest_num_with_ts(vin, "SelfDrivingMilesSinceReset")
    # Only compute assisted-driving km at close when at least one sample arrived during the trip;
    # otherwise leave assisted_* NULL (not 0) so a short trip with no samples is not misreported,
    # and can still be finalized if a delayed sample arrives within ASSISTED_LATE_WINDOW_SECONDS.
    has_assisted_sample = (msr_ts is not None and msr_ts > started) or (sd_ts is not None and sd_ts > started)
    end_msr = raw_end_msr if has_assisted_sample else None
    end_sd = raw_end_sd if has_assisted_sample else None
    start_odo = trip["start_odometer_km"]
    distance = None
    if odo is not None and start_odo is not None and odo >= start_odo:
        distance = round(odo - start_odo, 3)

    energy_used = trip_energy_used(
        trip["start_soc"], soc, trip["start_energy_kwh"], energy, latest_num(vin, "NominalFullPackEnergyKwh")
    )
    wh_per_km = None
    if energy_used is not None and distance is not None and distance >= MIN_WH_PER_KM_DISTANCE_KM:
        wh_per_km = round(energy_used * 1000.0 / distance, 1)
    avg_speed = None
    hours = (ts - started).total_seconds() / 3600.0
    if distance is not None and distance > 0 and hours > 0:
        avg_speed = round(distance / hours, 2)
    temp_sum, temp_count = trip["outside_temp_sum"], trip["outside_temp_count"]
    avg_temp = round(temp_sum / temp_count, 1) if temp_sum is not None and temp_count else None

    assisted_km, assisted_pct, assisted_reset = compute_assisted_driving(
        trip["start_miles_since_reset"],
        end_msr,
        trip["start_self_driving_miles"],
        end_sd,
        distance,
    )

    db().execute(
        """
        UPDATE trips SET ended_at=?, end_lat=?, end_lon=?, end_odometer_km=?,
            distance_km=?, end_soc=?, end_energy_kwh=?, energy_used_kwh=?, wh_per_km=?,
            avg_speed_kmh=?, avg_outside_temp_c=?,
            end_miles_since_reset=?, end_self_driving_miles=?,
            assisted_km=?, assisted_pct=?, assisted_reset_detected=?,
            status='closed'
        WHERE id=?
        """,
        (
            iso(ts), lat, lon, odo, distance, soc, energy, energy_used, wh_per_km, avg_speed, avg_temp,
            end_msr, end_sd, assisted_km, assisted_pct, assisted_reset,
            trip["id"],
        ),
    )
    loc_in_trip_window = (
        loc_ts is not None
        and loc_ts >= started - timedelta(seconds=TRIP_ROUTE_BACKFILL_TOLERANCE_SECONDS)
    )
    finalize_trip_route(
        int(trip["id"]),
        end_ts=ts,
        end_lat=lat,
        end_lon=lon,
        include_end_if_empty=loc_in_trip_window,
    )
    LOG.info(
        "trip ended vin=%s id=%s distance_km=%s energy_kwh=%s", vin, trip["id"], distance, energy_used
    )
    # Reuse destination name for the parking session when the car stopped at its navigated destination.
    place_name = None
    if trip["dest_name"]:
        dlat, dlon = trip["dest_lat"], trip["dest_lon"]
        if lat is None or lon is None or dlat is None or dlon is None:
            place_name = trip["dest_name"]
        elif haversine_m(lat, lon, dlat, dlon) <= DEST_PLACE_MATCH_METRES:
            place_name = trip["dest_name"]
    start_parking(vin, ts, place_name=place_name)


def maybe_finalize_recent_trip_assisted(vin: str, ts: datetime) -> None:
    """If MilesSinceReset / SelfDrivingMilesSinceReset arrives shortly after a trip closed
    (within ASSISTED_LATE_WINDOW_SECONDS and before any newer trip starts), finalize assisted_km
    for that closed trip."""
    if open_trip(vin):
        return
    trip = db().execute(
        "SELECT * FROM trips WHERE vin=? ORDER BY id DESC LIMIT 1",
        (vin,),
    ).fetchone()
    if not trip or trip["status"] != "closed" or not trip["ended_at"]:
        return
    if trip["start_self_driving_miles"] is None:
        return
    ended_at = parse_ts(trip["ended_at"])
    delay_s = (ts - ended_at).total_seconds()
    if delay_s < 0 or delay_s > ASSISTED_LATE_WINDOW_SECONDS:
        return

    end_msr = latest_num(vin, "MilesSinceReset")
    end_sd = latest_num(vin, "SelfDrivingMilesSinceReset")
    assisted_km, assisted_pct, assisted_reset = compute_assisted_driving(
        trip["start_miles_since_reset"],
        end_msr,
        trip["start_self_driving_miles"],
        end_sd,
        trip["distance_km"],
    )
    db().execute(
        """
        UPDATE trips SET
            end_miles_since_reset=?, end_self_driving_miles=?,
            assisted_km=?, assisted_pct=?, assisted_reset_detected=?
        WHERE id=?
        """,
        (end_msr, end_sd, assisted_km, assisted_pct, assisted_reset, trip["id"]),
    )


def maybe_start_or_extend_trip(vin: str, ts: datetime, speed_mph: float | None, gear: str | None) -> None:
    gear_state = normalize_state(gear) if gear is not None else None
    parked = gear_state in PARK_GEARS
    # Park wins over a stale VehicleSpeed reading (speed is only refreshed every few seconds).
    moving = not parked and (
        (speed_mph is not None and speed_mph > STOP_SPEED_MPH) or gear_state in DRIVE_GEARS
    )
    stopped = speed_mph is not None and speed_mph <= STOP_SPEED_MPH
    if moving:
        start_trip(vin, ts)
        upsert_latest(vin, "_trip_last_motion", iso(ts), ts.timestamp(), ts)
        return
    trip = open_trip(vin)
    if not trip:
        if parked:
            start_parking(vin, ts)
        return
    if parked or stopped:
        last = db().execute(
            "SELECT value_num FROM vehicle_latest WHERE vin=? AND signal_name='_trip_last_motion'",
            (vin,),
        ).fetchone()
        last_ts = float(last["value_num"]) if last and last["value_num"] is not None else parse_ts(
            trip["started_at"]
        ).timestamp()
        if parked or (ts.timestamp() - last_ts) >= TRIP_IDLE_SECONDS:
            finish_trip(vin, ts)


def update_trip_metrics(vin: str, speed_mph: float | None) -> None:
    """VehicleSpeed is in mph (Fleet Telemetry docs); max_speed_kmh is the metric conversion."""
    trip = open_trip(vin)
    if not trip or speed_mph is None:
        return
    kmh = miles_to_km(speed_mph)
    if kmh is None:
        return
    current = trip["max_speed_kmh"] or 0.0
    if kmh > current:
        db().execute("UPDATE trips SET max_speed_kmh=? WHERE id=?", (round(kmh, 2), trip["id"]))


def update_trip_climate(vin: str, outside_temp_c: float | None) -> None:
    """Accumulate OutsideTemp samples while a trip is open; averaged into avg_outside_temp_c at close."""
    if outside_temp_c is None:
        return
    trip = open_trip(vin)
    if not trip:
        return
    db().execute(
        "UPDATE trips SET outside_temp_sum=COALESCE(outside_temp_sum, 0) + ?, "
        "outside_temp_count=COALESCE(outside_temp_count, 0) + 1 WHERE id=?",
        (outside_temp_c, trip["id"]),
    )


def update_trip_destination(vin: str, signal: str, text: str) -> None:
    """Keep the last valid destination seen while a trip is open on that trip (dest_* only).

    Invalid or empty values, i.e. navigation cleared, are stored as empty text and skipped here,
    so the trip keeps the last destination that was actually set.
    """
    trip = open_trip(vin)
    if not trip:
        return
    if signal == "DestinationName":
        if text:
            db().execute("UPDATE trips SET dest_name=? WHERE id=?", (text, trip["id"]))
    elif signal == "DestinationLocation":
        lat, lon = extract_location(text)
        if lat is not None and lon is not None:
            db().execute("UPDATE trips SET dest_lat=?, dest_lon=? WHERE id=?", (lat, lon, trip["id"]))


def start_charge(vin: str, ts: datetime) -> None:
    if open_charge(vin):
        return
    finish_parking(vin, ts)
    lat, lon = latest_location(vin)
    soc = latest_num(vin, "Soc", "BatteryLevel")
    db().execute(
        """
        INSERT INTO charges (
            vin, started_at, start_soc, energy_added_kwh, max_power_kw, charger_type,
            power_sum, power_count, lat, lon, status
        ) VALUES (?, ?, ?, 0, 0, NULL, 0, 0, ?, ?, 'open')
        """,
        (vin, iso(ts), soc, lat, lon),
    )
    LOG.info("charge started vin=%s at=%s", vin, iso(ts))


def strip_enum_prefix(value: str, *prefixes: str) -> str:
    """'FastChargerSupercharger' -> 'Supercharger', 'CableTypeIEC' -> 'IEC'."""
    for prefix in prefixes:
        if value.startswith(prefix):
            return value[len(prefix):]
    return value


def classify_charger(charger_type: str | None, fast_charger_type: str | None) -> str | None:
    """supercharger | dc | ac from telemetry only (home vs. other AC is the dashboard's call)."""
    if fast_charger_type and fast_charger_type.lower() == "supercharger":
        return "supercharger"
    if charger_type == "dc" or (fast_charger_type and fast_charger_type.lower() not in {"unknown", "sna"}):
        return "dc"
    if charger_type == "ac":
        return "ac"
    return None


def finish_charge(vin: str, ts: datetime) -> None:
    charge = open_charge(vin)
    if not charge:
        return
    soc = latest_num(vin, "Soc", "BatteryLevel")
    power_sum, power_count = charge["power_sum"], charge["power_count"]
    avg_power = round(power_sum / power_count, 3) if power_sum is not None and power_count else None
    charger_class = classify_charger(charge["charger_type"], charge["fast_charger_type"])
    db().execute(
        """
        UPDATE charges SET ended_at=?, end_soc=?, avg_power_kw=?, charger_class=?, status='closed'
        WHERE id=?
        """,
        (iso(ts), soc, avg_power, charger_class, charge["id"]),
    )
    LOG.info(
        "charge ended vin=%s id=%s energy=%s class=%s",
        vin,
        charge["id"],
        charge["energy_added_kwh"],
        charger_class,
    )
    start_parking(vin, ts)


def update_charge_metrics(vin: str, signal: str, number: float | None, text: str | None = None) -> None:
    charge = open_charge(vin)
    if not charge:
        return
    cid = charge["id"]
    if signal in {"ACChargingPower", "DCChargingPower"} and number is not None:
        charger_type = charge["charger_type"]
        if signal == "DCChargingPower" and number > 1:
            charger_type = "dc"
        elif signal == "ACChargingPower" and number > 0 and charger_type != "dc":
            charger_type = "ac"
        if number > 0:
            db().execute(
                "UPDATE charges SET max_power_kw=?, charger_type=?, "
                "power_sum=COALESCE(power_sum, 0) + ?, power_count=COALESCE(power_count, 0) + 1 WHERE id=?",
                (max(charge["max_power_kw"] or 0.0, round(number, 3)), charger_type, number, cid),
            )
        elif charger_type != charge["charger_type"]:
            db().execute("UPDATE charges SET charger_type=? WHERE id=?", (charger_type, cid))
    elif signal in {"ACChargingEnergyIn", "DCChargingEnergyIn"} and number is not None:
        if number > (charge["energy_added_kwh"] or 0.0):
            charger_type = "dc" if signal.startswith("DC") else (charge["charger_type"] or "ac")
            db().execute(
                "UPDATE charges SET energy_added_kwh=?, charger_type=? WHERE id=?",
                (round(number, 4), charger_type, cid),
            )
    elif signal == "FastChargerPresent" and (number or (text and text.strip().lower() == "true")):
        db().execute("UPDATE charges SET charger_type='dc' WHERE id=?", (cid,))
    elif signal == "FastChargerType" and text:
        db().execute("UPDATE charges SET fast_charger_type=? WHERE id=?", (text, cid))
    elif signal == "ChargingCableType" and text:
        db().execute("UPDATE charges SET cable_type=? WHERE id=?", (text, cid))
    elif signal == "ChargerVoltage" and number is not None:
        db().execute(
            "UPDATE charges SET peak_voltage_v=MAX(COALESCE(peak_voltage_v, 0), ?) WHERE id=?",
            (round(number, 1), cid),
        )
    elif signal == "PackVoltage" and number is not None:
        db().execute("UPDATE charges SET pack_voltage_v=? WHERE id=?", (round(number, 1), cid))
    elif signal == "PackCurrent" and number is not None:
        db().execute("UPDATE charges SET pack_current_a=? WHERE id=?", (round(number, 1), cid))
    elif signal == "ChargeAmps" and number is not None:
        db().execute("UPDATE charges SET charge_amps=? WHERE id=?", (round(number, 1), cid))
    elif signal == "ChargerPhases" and number is not None:
        db().execute("UPDATE charges SET phases=? WHERE id=?", (int(number), cid))


def upsert_latest(vin: str, signal: str, text: str, number: float | None, ts: datetime) -> None:
    db().execute(
        """
        INSERT INTO vehicle_latest (vin, signal_name, value_text, value_num, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(vin, signal_name) DO UPDATE SET
            value_text=excluded.value_text,
            value_num=excluded.value_num,
            updated_at=excluded.updated_at
        """,
        (vin, signal, text, number, iso(ts)),
    )


def store_event(vin: str, signal: str, value: Any, ts: datetime, raw: Any) -> None:
    # An invalid Value (or an empty one) is stored as "no value": empty text, NULL number. That
    # clears vehicle_latest, so the Live view never keeps showing a stale reading.
    invalid = is_invalid(value)
    number = None if invalid else to_float(value)
    if signal in LOCATION_SIGNALS:
        lat, lon = extract_location(value)
        if lat is not None:
            text = json.dumps({"latitude": lat, "longitude": lon}, separators=(",", ":"))
        else:
            text = "" if invalid else to_text(value)
    else:
        text = "" if invalid else to_text(value)
        if signal == "DestinationName":
            text = text.strip()
        elif signal in {"FastChargerType", "ChargingCableType"} and text:
            text = strip_enum_prefix(text, "FastCharger", "CableType")
    raw_json = json.dumps(raw, ensure_ascii=False, default=str) if raw is not None else None
    db().execute(
        """
        INSERT INTO telemetry_events (ts, vin, signal_name, value_text, value_num, raw_json)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (iso(ts), vin, signal, text, number, raw_json),
    )
    if signal in TPMS_PRESSURE_SIGNALS:
        if not invalid and not isinstance(value, bool) and number is not None and math.isfinite(number):
            upsert_latest(vin, signal, text, number, ts)
    else:
        upsert_latest(vin, signal, text, number, ts)

    if signal in NAV_SIGNALS:
        update_trip_destination(vin, signal, text)

    gear = text if signal == "Gear" else None
    speed = number if signal == "VehicleSpeed" else None
    if signal in {"Gear", "VehicleSpeed"}:
        maybe_start_or_extend_trip(vin, ts, speed if signal == "VehicleSpeed" else latest_num(vin, "VehicleSpeed"), gear)
        if signal == "VehicleSpeed":
            update_trip_metrics(vin, number)
    elif signal == "OutsideTemp":
        update_trip_climate(vin, number)
    elif signal == "Location" and not invalid:
        trip = open_trip(vin)
        if trip is not None:
            loc_lat, loc_lon = extract_location(text)
            append_trip_route_point(int(trip["id"]), ts, loc_lat, loc_lon)

    if signal in {"ChargeState", "DetailedChargeState"}:
        state = normalize_state(value)
        if state in CHARGING_STATES:
            start_charge(vin, ts)
        elif state in ENDED_CHARGE_STATES:
            finish_charge(vin, ts)

    if signal in CHARGE_METRIC_SIGNALS:
        if number is not None and signal.endswith("Power") and number > 1 and not open_charge(vin):
            start_charge(vin, ts)
        update_charge_metrics(vin, signal, number, text or None)

    if signal == "SentryMode" and not invalid:
        record_sentry_transition(vin, text, ts)

    if signal in PARKING_TRACKED_SIGNALS and not invalid:
        update_parking_metrics(vin, ts, signal, text)

    if signal in ASSISTED_SIGNALS and not invalid:
        maybe_finalize_recent_trip_assisted(vin, ts)

    if signal in BATTERY_SNAPSHOT_SIGNALS:
        maybe_snapshot_battery(vin, ts)


def maybe_snapshot_battery(vin: str, ts: datetime) -> None:
    """Keep one battery health sample per UTC day: the highest-SOC sample of the day, as long as
    SOC >= BATTERY_SNAPSHOT_MIN_SOC. range_at_100_km = rated range (else estimated range) / SOC."""
    soc = latest_num(vin, "Soc", "BatteryLevel")
    if soc is None or soc < BATTERY_SNAPSHOT_MIN_SOC or soc > 100:
        return
    rated_mi, est_mi = latest_num(vin, "RatedRange"), latest_num(vin, "EstBatteryRange")
    rated_km, est_km = miles_to_km(rated_mi), miles_to_km(est_mi)
    range_km = rated_km if rated_km is not None else est_km
    if range_km is None:
        return
    heater_text = latest_text(vin, "BatteryHeaterOn")
    heater = None if heater_text is None else heater_text.strip().lower() == "true"
    db().execute(
        """
        INSERT INTO battery_days (
            vin, day, ts, soc, range_km, rated_range_km, range_at_100_km, energy_remaining_kwh,
            nominal_full_pack_kwh, module_temp_min_c, module_temp_max_c, battery_heater_on
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(vin, day) DO UPDATE SET
            ts=excluded.ts, soc=excluded.soc, range_km=excluded.range_km,
            rated_range_km=excluded.rated_range_km, range_at_100_km=excluded.range_at_100_km,
            energy_remaining_kwh=excluded.energy_remaining_kwh,
            nominal_full_pack_kwh=excluded.nominal_full_pack_kwh,
            module_temp_min_c=excluded.module_temp_min_c, module_temp_max_c=excluded.module_temp_max_c,
            battery_heater_on=excluded.battery_heater_on
        WHERE excluded.soc >= battery_days.soc
        """,
        (
            vin, ts.astimezone(timezone.utc).strftime("%Y-%m-%d"), iso(ts), round(soc, 1),
            None if est_km is None else round(est_km, 1), None if rated_km is None else round(rated_km, 1),
            round(range_km / (soc / 100.0), 1), latest_num(vin, "EnergyRemaining"),
            latest_num(vin, "NominalFullPackEnergyKwh"), latest_num(vin, "ModuleTempMin"),
            latest_num(vin, "ModuleTempMax"),
            None if heater is None else int(heater),
        ),
    )


def handle_connectivity(vin: str, payload: Any, ts: datetime) -> None:
    store_event(vin, "connectivity", payload, ts, payload)


def handle_alert_or_error(vin: str, kind: str, name: str, payload: Any, ts: datetime) -> None:
    store_event(vin, f"{kind}:{name}", payload, ts, payload)

def store_alerts(vin: str, name: str, payload: Any, seen_at: datetime) -> int:
    """Ingest a `alerts/{name}/current` (object) or `alerts/{name}/history` (array) MQTT record.

    fleet-telemetry publishes each alert as {"StartedAt": RFC3339, "EndedAt": RFC3339 (only once
    ended), "Audiences": ["Customer", ...] | null}. A row is keyed by (vin, name, started_at) so the
    history record and later current records converge; an alert is active while ended_at IS NULL.
    Returns the number of rows written.
    """
    items = payload if isinstance(payload, list) else [payload]
    written = 0
    for item in items:
        if not isinstance(item, dict) or not item.get("StartedAt"):
            continue
        try:
            started = parse_ts(item["StartedAt"])
        except (ValueError, OverflowError, OSError):
            continue
        ended = None
        if item.get("EndedAt"):
            try:
                ended = parse_ts(item["EndedAt"])
            except (ValueError, OverflowError, OSError):
                ended = None
        audiences = item.get("Audiences")
        audiences_json = None
        if isinstance(audiences, list):
            audiences_json = json.dumps([str(a) for a in audiences], separators=(",", ":"))
        db().execute(
            """
            INSERT INTO alerts (vin, name, audiences, started_at, ended_at, first_seen_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(vin, name, started_at) DO UPDATE SET
                audiences=COALESCE(excluded.audiences, alerts.audiences),
                ended_at=COALESCE(excluded.ended_at, alerts.ended_at),
                updated_at=excluded.updated_at
            """,
            (
                vin, name, audiences_json, iso(started), None if ended is None else iso(ended),
                iso(seen_at), iso(seen_at),
            ),
        )
        written += 1
    return written



def on_message(_client: mqtt.Client, _userdata: Any, msg: mqtt.MQTTMessage) -> None:
    topic = msg.topic or ""
    parts = topic.split("/")
    # telemetry/{vin}/v/{field}
    # telemetry/{vin}/connectivity
    # telemetry/{vin}/alerts/{name}/current|history
    # telemetry/{vin}/errors/{name}
    if len(parts) < 3 or parts[0] != MQTT_TOPIC_BASE:
        LOG.debug("ignore topic %s", topic)
        return
    vin = parts[1]
    if MQTT_ONLY_VIN is not None and vin != MQTT_ONLY_VIN:
        return
    if EXPECTED_VIN and vin != EXPECTED_VIN and not vin.startswith("UNSET"):
        # Still store unexpected VINs, but log.
        LOG.warning("unexpected vin on topic %s", topic)
    try:
        payload = unwrap_payload(msg.payload)
    except Exception:
        LOG.exception("payload decode failed topic=%s", topic)
        return

    ts = utcnow()
    if isinstance(payload, dict):
        for key in ("CreatedAt", "created_at", "timestamp", "Timestamp", "StartedAt"):
            if key in payload:
                ts = parse_ts(payload[key], ts)
                break

    try:
        with _db_lock:
            if parts[2] == "v" and len(parts) >= 4:
                field = "/".join(parts[3:])
                store_event(vin, field, payload, ts, payload)
            elif parts[2] == "connectivity":
                handle_connectivity(vin, payload, ts)
            elif parts[2] == "alerts" and len(parts) >= 4:
                # {base}/{vin}/alerts/{name}/current (object) | /history (array of objects)
                store_alerts(vin, parts[3], payload, utcnow())
            elif parts[2] == "errors" and len(parts) >= 4:
                handle_alert_or_error(vin, "error", parts[3], payload, ts)
            else:
                store_event(vin, topic, payload, ts, payload)
    except Exception:
        LOG.exception("failed to ingest topic=%s", topic)


def on_connect(client: mqtt.Client, _userdata: Any, _flags: Any, reason_code: Any, _properties: Any = None) -> None:
    rc = reason_code
    if hasattr(reason_code, "value"):
        rc = reason_code.value
    if MQTT_ONLY_VIN is None:
        topic = f"{MQTT_TOPIC_BASE}/#"
    elif re.fullmatch(r"[A-HJ-NPR-Z0-9]{17}", MQTT_ONLY_VIN):
        topic = f"{MQTT_TOPIC_BASE}/{MQTT_ONLY_VIN}/#"
    else:
        LOG.info("mqtt connected rc=%s, no car yet", rc)
        return
    LOG.info("mqtt connected rc=%s, subscribing", rc)
    client.subscribe(topic, qos=1)


def purge_old_events(conn: sqlite3.Connection, days: int, now: datetime | None = None) -> int:
    """Delete raw samples older than `days`. The current month is always kept: /usage counts it."""
    cutoff = (now or utcnow()) - timedelta(days=max(days, 35))
    return conn.execute("DELETE FROM telemetry_events WHERE ts < ?", (iso(cutoff),)).rowcount


def start_retention() -> None:
    def _loop() -> None:
        while True:
            try:
                with _db_lock:
                    purge_old_events(db(), EVENT_RETENTION_DAYS)
            except Exception:
                LOG.exception("retention failed")
            time.sleep(86400)

    threading.Thread(target=_loop, name="retention", daemon=True).start()


def start_mqtt() -> mqtt.Client:
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=MQTT_CLIENT_ID, protocol=mqtt.MQTTv311)
    client.on_connect = on_connect
    client.on_message = on_message
    client.reconnect_delay_set(min_delay=1, max_delay=30)

    def _loop() -> None:
        while True:
            try:
                LOG.info("connecting mqtt %s:%s", MQTT_HOST, MQTT_PORT)
                client.connect(MQTT_HOST, MQTT_PORT, keepalive=30)
                client.loop_forever()
            except Exception:
                LOG.exception("mqtt loop crashed; retrying")
                time.sleep(2)

    threading.Thread(target=_loop, name="mqtt", daemon=True).start()
    return client


def row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {k: row[k] for k in row.keys()}


class ApiHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        # Without the query string, which can carry the VIN.
        LOG.info("api %s", re.sub(r"\?\S*", "", fmt % args))

    def _send(self, code: int, body: Any) -> None:
        data = json.dumps(body, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _params(self) -> dict[str, list[str]]:
        return parse_qs(urlparse(self.path).query)

    def _vin(self, params: dict[str, list[str]]) -> str:
        return (params.get("vin") or [EXPECTED_VIN])[0]

    def _limit(self, params: dict[str, list[str]], default: int = 50, max_n: int = 1000) -> int:
        try:
            n = int((params.get("limit") or [str(default)])[0])
        except ValueError:
            n = default
        return max(1, min(n, max_n))

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        params = self._params()
        vin = self._vin(params)
        limit = self._limit(params)
        try:
            with _db_lock:
                if path == "/health":
                    ev = db().execute("SELECT COUNT(*) AS n FROM telemetry_events").fetchone()["n"]
                    trips = db().execute("SELECT COUNT(*) AS n FROM trips").fetchone()["n"]
                    charges = db().execute("SELECT COUNT(*) AS n FROM charges").fetchone()["n"]
                    latest_ts = db().execute("SELECT MAX(ts) AS ts FROM telemetry_events").fetchone()["ts"]
                    return self._send(
                        200,
                        {
                            "ok": True,
                            "sqlite": SQLITE_PATH,
                            "events": ev,
                            "trips": trips,
                            "charges": charges,
                            "latest_event_ts": latest_ts,
                            "expected_vin": EXPECTED_VIN,
                        },
                    )
                if path == "/trips":
                    rows = db().execute(
                        f"SELECT {', '.join(TRIP_API_COLUMNS)} FROM trips WHERE vin=? ORDER BY started_at DESC LIMIT ?",
                        (vin, limit),
                    ).fetchall()
                    return self._send(200, {"vin": vin, "trips": [row_to_dict(r) for r in rows]})
                route_match = TRIP_ROUTE_PATH_RE.match(path)
                if route_match:
                    raw_id = route_match.group(1)
                    if not re.fullmatch(r"[1-9][0-9]*", raw_id):
                        return self._send(400, {"error": "bad_request"})
                    trip_id = int(raw_id)
                    if trip_id > MAX_SAFE_TRIP_ID:
                        return self._send(400, {"error": "bad_request"})
                    trip_row = db().execute(
                        "SELECT id FROM trips WHERE id=? AND vin=?",
                        (trip_id, vin),
                    ).fetchone()
                    if not trip_row:
                        return self._send(404, {"error": "not_found"})
                    pts = db().execute(
                        "SELECT ts, lat, lon FROM trip_route_points WHERE trip_id=? ORDER BY seq ASC",
                        (trip_id,),
                    ).fetchall()
                    points = [
                        [float(r["lon"]), float(r["lat"]), int(parse_ts(r["ts"]).timestamp())]
                        for r in pts
                    ]
                    return self._send(200, {"trip_id": trip_id, "points": points})
                if path == "/usage":
                    return self._send(200, get_usage(db(), vin))
                if path == "/charges":
                    rows = db().execute(
                        f"SELECT {', '.join(CHARGE_API_COLUMNS)} FROM charges WHERE vin=? ORDER BY started_at DESC LIMIT ?",
                        (vin, limit),
                    ).fetchall()
                    return self._send(200, {"vin": vin, "charges": [row_to_dict(r) for r in rows]})
                if path == "/alerts":
                    # Newest first; an alert is active while ended_at is NULL.
                    rows = db().execute(
                        "SELECT id, name, audiences, started_at, ended_at FROM alerts WHERE vin=? "
                        "ORDER BY started_at DESC, id DESC LIMIT ?",
                        (vin, limit),
                    ).fetchall()
                    alerts = []
                    for r in rows:
                        d = row_to_dict(r)
                        try:
                            d["audiences"] = json.loads(d["audiences"]) if d["audiences"] else None
                        except json.JSONDecodeError:
                            d["audiences"] = None
                        d["status"] = "ended" if d["ended_at"] else "active"
                        alerts.append(d)
                    return self._send(200, {"vin": vin, "alerts": alerts})
                if path == "/battery":
                    # One battery health sample per day (highest SOC of the day), newest first.
                    rows = db().execute(
                        "SELECT ts, soc, range_km, rated_range_km, range_at_100_km, energy_remaining_kwh, "
                        "nominal_full_pack_kwh, module_temp_min_c, module_temp_max_c, battery_heater_on "
                        "FROM battery_days WHERE vin=? ORDER BY day DESC LIMIT ?",
                        (vin, self._limit(params, default=365, max_n=3650)),
                    ).fetchall()
                    return self._send(200, {"vin": vin, "days": [row_to_dict(r) for r in rows]})
                if path == "/parking":
                    rows = db().execute(
                        f"SELECT {', '.join('p.' + c for c in PARKING_API_COLUMNS)}, "
                        "p.sample_count, p._last_sample_at, p._last_sentry_on, p._last_hvac_on, "
                        "(SELECT COUNT(*) FROM sentry_events se "
                        " WHERE se.parking_session_id = p.id AND se.kind IN ('aware', 'panic')) AS sentry_events_count "
                        "FROM parking_sessions p WHERE p.vin=? ORDER BY p.started_at DESC LIMIT ?",
                        (vin, limit),
                    ).fetchall()
                    now_dt = utcnow()
                    sessions = []
                    for r in rows:
                        d = {c: r[c] for c in PARKING_API_COLUMNS}
                        d["sentry_events_count"] = int(r["sentry_events_count"] or 0)
                        d["overheat_protect_active"] = bool(r["overheat_protect_active"])
                        d["low_confidence"] = bool(r["low_confidence"])
                        if r["status"] == "open":
                            started = parse_ts(r["started_at"])
                            dur_s = max(0, int((now_dt - started).total_seconds()))
                            last_at = parse_ts(r["_last_sample_at"] or r["started_at"])
                            extra_min = max(0.0, (now_dt - last_at).total_seconds() / 60.0)
                            s_min = float(r["sentry_minutes"] or 0.0) + (extra_min if r["_last_sentry_on"] else 0.0)
                            h_min = float(r["hvac_minutes"] or 0.0) + (extra_min if r["_last_hvac_on"] else 0.0)
                            cur_soc = latest_num(vin, "Soc", "BatteryLevel")
                            cur_energy = latest_num(vin, "EnergyRemaining")
                            rated_mi = latest_num(vin, "RatedRange")
                            est_mi = latest_num(vin, "EstBatteryRange")
                            cur_range = miles_to_km(rated_mi if rated_mi is not None else est_mi)
                            if cur_range is not None:
                                cur_range = round(cur_range, 1)
                            e_lost, r_lost, pct_day, low_conf = compute_parking_drain(
                                r["start_soc"], cur_soc, r["start_energy_kwh"], cur_energy,
                                r["start_rated_range_km"], cur_range,
                                latest_num(vin, "NominalFullPackEnergyKwh"), dur_s,
                                int(r["sample_count"] or 0),
                            )
                            d["end_soc"] = cur_soc
                            d["end_energy_kwh"] = cur_energy
                            d["energy_lost_kwh"] = e_lost
                            d["end_rated_range_km"] = cur_range
                            d["range_lost_km"] = r_lost
                            d["duration_s"] = dur_s
                            d["drain_pct_per_day"] = pct_day
                            d["sentry_minutes"] = round(s_min, 2)
                            d["hvac_minutes"] = round(h_min, 2)
                            d["low_confidence"] = bool(low_conf)
                            d["likely_cause"] = derive_parking_cause(s_min, h_min, d["overheat_protect_active"])
                        sessions.append(d)
                    return self._send(200, {"vin": vin, "sessions": sessions})
                if path == "/sentry":
                    rows = db().execute(
                        f"SELECT {', '.join(SENTRY_API_COLUMNS)} FROM sentry_events "
                        "WHERE vin=? AND kind IN ('aware', 'panic') ORDER BY ts DESC, id DESC LIMIT ?",
                        (vin, limit),
                    ).fetchall()
                    return self._send(200, {"vin": vin, "events": [row_to_dict(r) for r in rows]})
                if path == "/latest":
                    rows = db().execute(
                        "SELECT signal_name, value_text, value_num, updated_at FROM vehicle_latest "
                        "WHERE vin=? AND signal_name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY signal_name",
                        (vin,),
                    ).fetchall()
                    return self._send(200, {"vin": vin, "latest": [row_to_dict(r) for r in rows]})
                if path == "/events":
                    signal = (params.get("signal") or [None])[0]
                    if signal:
                        rows = db().execute(
                            "SELECT ts, vin, signal_name, value_text, value_num FROM telemetry_events "
                            "WHERE vin=? AND signal_name=? ORDER BY ts DESC LIMIT ?",
                            (vin, signal, limit),
                        ).fetchall()
                    else:
                        rows = db().execute(
                            "SELECT ts, vin, signal_name, value_text, value_num FROM telemetry_events "
                            "WHERE vin=? ORDER BY ts DESC LIMIT ?",
                            (vin, limit),
                        ).fetchall()
                    return self._send(200, {"vin": vin, "events": [row_to_dict(r) for r in rows]})
                if path == "/stats":
                    return self._send(
                        200,
                        {
                            "vin": vin,
                            "events": db().execute(
                                "SELECT COUNT(*) AS n FROM telemetry_events WHERE vin=?", (vin,)
                            ).fetchone()["n"],
                            "open_trips": db().execute(
                                "SELECT COUNT(*) AS n FROM trips WHERE vin=? AND status='open'", (vin,)
                            ).fetchone()["n"],
                            "open_charges": db().execute(
                                "SELECT COUNT(*) AS n FROM charges WHERE vin=? AND status='open'", (vin,)
                            ).fetchone()["n"],
                        },
                    )
        except Exception as exc:
            LOG.exception("api error")
            return self._send(500, {"ok": False, "error": str(exc)})
        return self._send(404, {"ok": False, "error": "not found"})


def run_cli(argv: list[str], conn: sqlite3.Connection | None = None, now: datetime | None = None) -> int:
    """Run one-off ingestor CLI subcommands (currently: record-api-call <command|data|wake> [count])."""
    if not argv or argv[0] != "record-api-call":
        sys.stderr.write("usage: ingestor.py record-api-call <command|data|wake> [count]\n")
        return 2
    args = argv[1:]
    if len(args) < 1 or len(args) > 2:
        sys.stderr.write("usage: ingestor.py record-api-call <command|data|wake> [count]\n")
        return 2
    kind = args[0]
    if kind not in TESLA_USAGE_KINDS:
        sys.stderr.write(f"error: unknown kind {kind!r} (expected command, data, or wake)\n")
        return 2
    count = 1
    if len(args) == 2:
        raw_count = args[1]
        if not re.fullmatch(r"[0-9]+", raw_count):
            sys.stderr.write("error: count must be a positive integer\n")
            return 2
        count = int(raw_count)
        if count <= 0:
            sys.stderr.write("error: count must be a positive integer\n")
            return 2

    owned_conn = conn is None
    c = conn if conn is not None else connect_db(run_backfill=False)
    try:
        result = record_api_call(c, kind, count, now=now)
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
        return 0
    finally:
        if owned_conn:
            c.close()


def main(argv: list[str] | None = None) -> None:
    cli_args = sys.argv[1:] if argv is None else argv
    if cli_args:
        raise SystemExit(run_cli(cli_args))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    global _db
    _db = connect_db()
    if EVENT_RETENTION_DAYS > 0:
        start_retention()
    start_mqtt()
    server = ThreadingHTTPServer((API_HOST, API_PORT), ApiHandler)
    LOG.info("API listening on %s:%s, sqlite=%s", API_HOST, API_PORT, SQLITE_PATH)
    server.serve_forever()


if __name__ == "__main__":
    main()
