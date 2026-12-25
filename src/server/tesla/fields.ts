/**
 * Fields the car streams, and how often. Same list as build_fields() in
 * telemetry/scripts/push_telemetry_config.py, which documents each one;
 * test/server/tesla.test.ts fails when the two differ.
 */
type FieldSpec = { interval_seconds: number; minimum_delta?: number };

const BY_INTERVAL: Record<number, readonly string[]> = {
  5: ['Gear'],
  10: ['VehicleSpeed', 'ChargeState', 'DetailedChargeState', 'Locked', 'SentryMode'],
  30: [
    'Soc',
    'DCChargingPower',
    'FastChargerPresent',
    'DestinationName',
    'DestinationLocation',
    'MinutesToArrival',
    'MilesToArrival',
    'ChargeAmps',
  ],
  60: [
    'Odometer',
    'BatteryLevel',
    'ACChargingPower',
    'ACChargingEnergyIn',
    'DCChargingEnergyIn',
    'ExpectedEnergyPercentAtTripArrival',
    'RouteTrafficMinutesDelay',
    'DoorState',
    'FdWindow',
    'FpWindow',
    'RdWindow',
    'RpWindow',
    'FastChargerType',
    'ChargingCableType',
    'HvacPower',
    'HvacACEnabled',
    'ClimateKeeperMode',
  ],
  120: [
    'EstBatteryRange',
    'ChargeLimitSoc',
    'TimeToFullCharge',
    'InsideTemp',
    'OutsideTemp',
    'ChargePortDoorOpen',
    'ChargerPhases',
    'EstimatedHoursToChargeTermination',
    'RatedRange',
    'ModuleTempMin',
    'ModuleTempMax',
    'BatteryHeaterOn',
    'CabinOverheatProtectionMode',
    'DefrostMode',
  ],
  600: ['TpmsSoftWarnings', 'TpmsHardWarnings', 'SoftwareUpdateAvailable', 'SoftwareUpdateInProgress'],
  3600: [
    'Version',
    'NominalFullPackEnergyKwh',
    'SoftwareUpdateVersion',
    'SoftwareUpdateScheduledStartTime',
    'SoftwareUpdateExpectedDurationMinutes',
    'VehicleName',
  ],
};

const WITH_DELTA: Record<string, FieldSpec> = {
  Location: { interval_seconds: 10, minimum_delta: 20 },
  TpmsPressureFl: { interval_seconds: 600, minimum_delta: 0.05 },
  TpmsPressureFr: { interval_seconds: 600, minimum_delta: 0.05 },
  TpmsPressureRl: { interval_seconds: 600, minimum_delta: 0.05 },
  TpmsPressureRr: { interval_seconds: 600, minimum_delta: 0.05 },
  ChargerVoltage: { interval_seconds: 30, minimum_delta: 1 },
  PackVoltage: { interval_seconds: 30, minimum_delta: 1 },
  PackCurrent: { interval_seconds: 30, minimum_delta: 0.5 },
  EnergyRemaining: { interval_seconds: 120, minimum_delta: 0.1 },
  SoftwareUpdateDownloadPercentComplete: { interval_seconds: 120, minimum_delta: 1 },
  SoftwareUpdateInstallationPercentComplete: { interval_seconds: 120, minimum_delta: 1 },
  MilesSinceReset: { interval_seconds: 60, minimum_delta: 1 },
  SelfDrivingMilesSinceReset: { interval_seconds: 60, minimum_delta: 1 },
};

/** Everything that says where the car is or goes. */
const LOCATION_FIELDS = ['Location', 'DestinationLocation', 'DestinationName'];

export function telemetryFields(location = true): Record<string, FieldSpec> {
  const fields: Record<string, FieldSpec> = { ...WITH_DELTA };
  for (const [seconds, names] of Object.entries(BY_INTERVAL)) {
    for (const name of names) fields[name] = { interval_seconds: Number(seconds) };
  }
  if (!location) for (const name of LOCATION_FIELDS) delete fields[name];
  return fields;
}
