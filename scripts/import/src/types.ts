// Document shapes written by the importer. Mirrors docs/ARCHITECTURE.md; `Date`
// values are stored by Firestore as `Timestamp`.

export interface DriveDoc {
  startAt: Date;
  endAt: Date;
  durationS: number;
  distanceMi: number;
  day: string;
  month: string;
  year: number;
  startBattery: number;
  endBattery: number;
  startRangeMi?: number;
  endRangeMi?: number;
  efficiencyPct?: number;
  avgSpeedMph?: number;
  maxSpeedMph?: number;
  outsideTempC?: number;
  insideTempC?: number;
  startOdometerMi?: number;
  endOdometerMi?: number;
  startLat?: number;
  startLng?: number;
  endLat?: number;
  endLng?: number;
  polyline?: string;
  series?: { t: number[]; speed: number[]; battery: number[]; power?: number[] };
  source: 'teslascope';
  sourceId: string;
}

export interface ChargeDoc {
  startAt: Date;
  endAt: Date;
  durationS: number;
  day: string;
  month: string;
  year: number;
  startBattery: number;
  endBattery: number;
  startRangeMi?: number;
  endRangeMi?: number;
  energyAddedKwh: number;
  chargeLimitSoc?: number;
  type: 'ac' | 'dc';
  fastChargerType?: string;
  maxPowerKw?: number;
  cost?: number;
  currency?: string;
  costSource?: 'teslascope';
  lat?: number;
  lng?: number;
  place?: string;
  series?: { t: number[]; power: number[]; battery: number[] };
  source: 'teslascope';
  sourceId: string;
}

export interface MonthlyDoc {
  month: string;
  year: number;
  driveCount: number;
  distanceMi: number;
  driveDurationS: number;
  ratedMiUsed: number;
  chargeCount: number;
  energyAddedKwh: number;
  cost: number;
  ac: { count: number; kwh: number; cost: number };
  dc: { count: number; kwh: number; cost: number };
  range100Mi?: number;
  range100Samples: number;
}

export interface RouteBundleDoc {
  month: string;
  year: number;
  routes: Array<{ id: string; p: string; mi: number }>;
}

export type VehicleModel = 'models' | 'model3' | 'modelx' | 'modely' | 'cybertruck' | 'unknown';

/** The fields the importer owns on `vehicles/{vin}`. Written with merge. */
export interface VehicleImportFields {
  vin: string;
  name: string;
  model: VehicleModel;
  year?: number;
  sold?: true;
  totals: {
    driveCount: number;
    distanceMi: number;
    chargeCount: number;
    energyAddedKwh: number;
    cost: number;
    firstAt?: Date;
    lastAt?: Date;
  };
  range100: { firstMi?: number; firstMonth?: string; latestMi?: number; latestMonth?: string };
}

export interface BuiltDrive {
  id: string;
  doc: DriveDoc;
  /** Cleaned track for the monthly route bundle (not stored on the drive). */
  track: Array<{ lat: number; lng: number }>;
}

export interface BuiltCharge {
  id: string;
  doc: ChargeDoc;
}
