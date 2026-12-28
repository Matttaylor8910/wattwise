/**
 * Pure mapping from Tesla's `vehicle_data` / `vehicle_data_cached` JSON to a
 * Sample in contract units.
 *
 * Units on the wire (Fleet API, regardless of the car's display settings):
 * temperatures in Celsius, TPMS in bar, odometer and ranges in miles, speed in
 * mph, charge_rate in mph, charger_power and drive power in kW, energy in kWh.
 * So nothing is converted here; the conversions in util/units are used when a
 * value is shown to a person in their own units.
 */
import type { Connectivity, LiveData, Sample, VehicleModel } from '../types';
import { bool, num, round, str } from '../util/units';
import { validLatLng } from '../util/geo';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v !== null && typeof v === 'object' ? (v as Obj) : {});

const DC_TYPES = new Set(['tesla', 'ccs', 'chademo', 'combo', 'gb_dc', 'gbdc', 'supercharger']);

/** True when the charger type names a DC fast charger. AC wall and mobile connectors report *SingleWireCAN. */
export function isDcChargerType(type: string | undefined): boolean {
  return type !== undefined && DC_TYPES.has(type.toLowerCase());
}

function anyOpen(block: Obj, keys: string[]): boolean | undefined {
  let seen = false;
  for (const k of keys) {
    const v = block[k];
    if (typeof v === 'number') {
      seen = true;
      if (v !== 0) return true;
    } else if (typeof v === 'boolean') {
      seen = true;
      if (v) return true;
    }
  }
  return seen ? false : undefined;
}

function latestTimestamp(blocks: Obj[]): number | undefined {
  let max: number | undefined;
  for (const b of blocks) {
    const t = num(b.timestamp);
    if (t !== undefined && (max === undefined || t > max)) max = t;
  }
  return max;
}

/**
 * @param body   the `response` object of vehicle_data or vehicle_data_cached
 * @param now    when the request was made (epoch ms)
 * @param partial true for a cached snapshot
 */
export function normalizeVehicleData(body: unknown, now: number, partial = false): Sample {
  const r = obj(body);
  const cs = obj(r.charge_state);
  const cl = obj(r.climate_state);
  const ds = obj(r.drive_state);
  const vs = obj(r.vehicle_state);
  const vc = obj(r.vehicle_config);
  const loc = obj(r.location_data);

  const s: Sample = { t: now };
  if (partial) s.partial = true;
  s.dataT = latestTimestamp([cs, cl, ds, vs]);

  s.batteryLevel = num(cs.battery_level);
  s.usableBatteryLevel = num(cs.usable_battery_level);
  s.ratedRangeMi = num(cs.battery_range);
  s.estRangeMi = num(cs.est_battery_range);
  s.chargeLimitSoc = num(cs.charge_limit_soc);
  s.chargingState = str(cs.charging_state);
  s.chargerPowerKw = num(cs.charger_power);
  s.chargeRateMph = num(cs.charge_rate);
  s.energyAddedKwh = num(cs.charge_energy_added);
  s.minutesToFull = num(cs.minutes_to_full_charge);
  s.fastChargerPresent = bool(cs.fast_charger_present);
  s.fastChargerType = str(cs.fast_charger_type);

  s.insideTempC = num(cl.inside_temp);
  s.outsideTempC = num(cl.outside_temp);
  s.isClimateOn = bool(cl.is_climate_on);

  s.locked = bool(vs.locked);
  s.sentryMode = bool(vs.sentry_mode);
  s.userPresent = bool(vs.is_user_present);
  s.doorsOpen = anyOpen(vs, ['df', 'dr', 'pf', 'pr']);
  s.windowsOpen = anyOpen(vs, ['fd_window', 'fp_window', 'rd_window', 'rp_window']);
  s.trunkOpen = anyOpen(vs, ['ft', 'rt']);
  s.odometerMi = num(vs.odometer);
  const version = str(vs.car_version);
  if (version) s.softwareVersion = version.split(' ')[0];
  const su = obj(vs.software_update);
  const suStatus = str(su.status);
  if (suStatus) {
    const v = str(su.version);
    s.softwareUpdate = v ? { status: suStatus, version: v } : { status: suStatus };
  }
  const tp = {
    fl: num(vs.tpms_pressure_fl),
    fr: num(vs.tpms_pressure_fr),
    rl: num(vs.tpms_pressure_rl),
    rr: num(vs.tpms_pressure_rr),
  };
  if (tp.fl !== undefined || tp.fr !== undefined || tp.rl !== undefined || tp.rr !== undefined) {
    s.tpmsBar = {};
    for (const k of ['fl', 'fr', 'rl', 'rr'] as const) {
      const v = tp[k];
      if (v !== undefined && v > 0) s.tpmsBar[k] = round(v, 3);
    }
  }
  s.name = str(vs.vehicle_name) ?? str(r.display_name);

  if (!partial) {
    // With `location_data` requested, coordinates arrive in drive_state; some
    // firmware also echoes them in a location_data block.
    const lat = num(ds.latitude) ?? num(loc.latitude);
    const lng = num(ds.longitude) ?? num(loc.longitude);
    if (validLatLng(lat, lng)) {
      s.lat = lat;
      s.lng = lng;
    }
    s.heading = num(ds.heading) ?? num(loc.heading);
    const shift = ds.shift_state;
    s.shiftState = typeof shift === 'string' && shift !== '' ? shift : null;
    s.speedMph = num(ds.speed) ?? 0;
    s.powerKw = num(ds.power);
    s.carType = str(vc.car_type);
    s.trim = str(vc.trim_badging);
    s.color = str(vc.exterior_color);
  }

  // Drop undefined keys so the object can be stored and compared as is.
  for (const k of Object.keys(s) as (keyof Sample)[]) if (s[k] === undefined) delete s[k];
  return s;
}

export function normalizeConnectivity(state: unknown): Connectivity {
  return state === 'online' || state === 'asleep' || state === 'offline' ? state : 'unknown';
}

/** In gear or rolling. */
export function isMoving(s: Sample): boolean {
  if (s.partial) return false;
  const shift = s.shiftState;
  return shift === 'D' || shift === 'R' || shift === 'N' || (s.speedMph ?? 0) > 0;
}

export function isPluggedIn(s: Sample): boolean | undefined {
  if (s.chargingState === undefined) return undefined;
  return s.chargingState !== 'Disconnected';
}

/** Someone is in or at the car. */
export function isAttended(s: Sample): boolean {
  return s.userPresent === true || s.doorsOpen === true;
}

const CAR_TYPES: Record<string, VehicleModel> = {
  models: 'models',
  models2: 'models',
  lychee: 'models',
  model3: 'model3',
  modelx: 'modelx',
  tamarind: 'modelx',
  modely: 'modely',
  cybertruck: 'cybertruck',
};

const VIN_MODEL: Record<string, VehicleModel> = {
  S: 'models',
  '3': 'model3',
  X: 'modelx',
  Y: 'modely',
  C: 'cybertruck',
};

/** Model from vehicle_config.car_type when known, else from the VIN's 4th character. */
export function modelFrom(carType: string | undefined, vin: string): VehicleModel {
  const byType = carType ? CAR_TYPES[carType.toLowerCase()] : undefined;
  if (byType) return byType;
  return VIN_MODEL[vin.charAt(3).toUpperCase()] ?? 'unknown';
}

const VIN_YEARS = 'ABCDEFGHJKLMNPRSTVWXY123456789';

/** Model year from the VIN's 10th character (2010 = A ... 2039 = 9). */
export function yearFromVin(vin: string): number | undefined {
  const i = VIN_YEARS.indexOf(vin.charAt(9).toUpperCase());
  return i === -1 ? undefined : 2010 + i;
}

/** vehicles/{vin}.live from the newest knowledge. Undefined until a battery level is known. */
export function toLive(s: Sample): LiveData | undefined {
  if (s.batteryLevel === undefined || s.ratedRangeMi === undefined) return undefined;
  const live: LiveData = {
    batteryLevel: s.batteryLevel,
    usableBatteryLevel: s.usableBatteryLevel,
    ratedRangeMi: round(s.ratedRangeMi, 2),
    estRangeMi: s.estRangeMi === undefined ? undefined : round(s.estRangeMi, 2),
    chargeLimitSoc: s.chargeLimitSoc,
    chargingState: s.chargingState,
    pluggedIn: isPluggedIn(s),
    chargerPowerKw: s.chargerPowerKw,
    chargeRateMph: s.chargeRateMph,
    energyAddedKwh: s.energyAddedKwh,
    minutesToFull: s.minutesToFull,
    fastChargerType: s.fastChargerType,
    insideTempC: s.insideTempC,
    outsideTempC: s.outsideTempC,
    isClimateOn: s.isClimateOn,
    locked: s.locked,
    sentryMode: s.sentryMode,
    doorsOpen: s.doorsOpen,
    windowsOpen: s.windowsOpen,
    trunkOpen: s.trunkOpen,
    odometerMi: s.odometerMi === undefined ? undefined : round(s.odometerMi, 2),
    softwareVersion: s.softwareVersion,
    softwareUpdate: s.softwareUpdate,
    tpmsBar: s.tpmsBar,
    lat: s.lat,
    lng: s.lng,
    heading: s.heading,
    speedMph: s.speedMph,
    shiftState: s.shiftState,
  };
  for (const k of Object.keys(live) as (keyof LiveData)[]) if (live[k] === undefined) delete live[k];
  return live;
}
