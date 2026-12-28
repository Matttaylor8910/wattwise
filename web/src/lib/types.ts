import type { Timestamp } from 'firebase/firestore';

export type Model = 'models' | 'model3' | 'modelx' | 'modely' | 'cybertruck' | 'unknown';

export interface Live {
  updatedAt?: Timestamp;
  batteryLevel?: number;
  usableBatteryLevel?: number;
  ratedRangeMi?: number;
  estRangeMi?: number;
  chargeLimitSoc?: number;
  chargingState?: string;
  pluggedIn?: boolean;
  chargerPowerKw?: number;
  chargeRateMph?: number;
  energyAddedKwh?: number;
  minutesToFull?: number;
  fastChargerType?: string;
  insideTempC?: number;
  outsideTempC?: number;
  isClimateOn?: boolean;
  locked?: boolean;
  sentryMode?: boolean;
  doorsOpen?: boolean;
  windowsOpen?: boolean;
  trunkOpen?: boolean;
  odometerMi?: number;
  softwareVersion?: string;
  softwareUpdate?: { status?: string; version?: string };
  tpmsBar?: { fl?: number; fr?: number; rl?: number; rr?: number };
  lat?: number;
  lng?: number;
  heading?: number;
  speedMph?: number;
  shiftState?: string | null;
}

export interface Totals {
  driveCount?: number;
  distanceMi?: number;
  chargeCount?: number;
  energyAddedKwh?: number;
  cost?: number;
  firstAt?: Timestamp;
  lastAt?: Timestamp;
}

export interface Vehicle {
  vin: string;
  name: string;
  model?: Model;
  trim?: string;
  color?: string;
  year?: number;
  state?: 'online' | 'asleep' | 'offline' | 'unknown';
  activity?: 'driving' | 'charging' | 'parked' | 'asleep' | 'unknown';
  activitySince?: Timestamp;
  linked?: boolean;
  sold?: boolean;
  /** Known only from Tesla's bills: Supercharger sessions and estimated routes, no drives, never tracked. */
  historyOnly?: boolean;
  /** Tesla's last answer about sending commands to this car. */
  commandAccess?: { keyPaired?: boolean; protocolRequired?: boolean; checkedAt?: Timestamp };
  live?: Live;
  totals?: Totals;
  range100?: { firstMi?: number; firstMonth?: string; latestMi?: number; latestMonth?: string };
}

export interface Drive {
  id: string;
  startAt: Timestamp;
  endAt?: Timestamp;
  durationS?: number;
  distanceMi?: number;
  day?: string;
  month?: string;
  year?: number;
  startBattery?: number;
  endBattery?: number;
  startRangeMi?: number;
  endRangeMi?: number;
  efficiencyPct?: number;
  avgSpeedMph?: number;
  maxSpeedMph?: number;
  outsideTempC?: number;
  insideTempC?: number;
  startPlace?: string;
  endPlace?: string;
  polyline?: string;
  series?: { t?: number[]; speed?: number[]; battery?: number[]; power?: number[] };
}

export interface Charge {
  id: string;
  startAt: Timestamp;
  endAt?: Timestamp;
  durationS?: number;
  day?: string;
  month?: string;
  year?: number;
  startBattery?: number;
  endBattery?: number;
  startRangeMi?: number;
  endRangeMi?: number;
  energyAddedKwh?: number;
  chargeLimitSoc?: number;
  type?: 'ac' | 'dc';
  fastChargerType?: string;
  maxPowerKw?: number;
  cost?: number;
  currency?: string;
  costSource?: 'teslascope' | 'rate' | 'manual' | 'tesla';
  /** Set with costSource 'tesla': Tesla's own session id and the energy the charger billed for. */
  teslaSessionId?: string;
  billedKwh?: number;
  place?: string;
  odometerMi?: number;
  series?: { t?: number[]; power?: number[]; battery?: number[] };
  /** 'tesla' = rebuilt from a Tesla bill: no battery levels, range, power or series. */
  source?: 'teslascope' | 'live' | 'tesla';
}

export interface Split {
  count?: number;
  kwh?: number;
  cost?: number;
}

export interface Monthly {
  /** Routes estimated between Supercharger stops, for months with gaps in the recording. */
  estRouteCount?: number;
  estRouteMi?: number;
  month: string;
  year: number;
  driveCount?: number;
  distanceMi?: number;
  driveDurationS?: number;
  ratedMiUsed?: number;
  chargeCount?: number;
  energyAddedKwh?: number;
  cost?: number;
  ac?: Split;
  dc?: Split;
  range100Mi?: number;
  range100Samples?: number;
}

export interface RouteBundle {
  month: string;
  year: number;
  routes?: { id: string; p: string; mi?: number; est?: boolean }[];
}

export interface Place {
  id: string;
  name: string;
  lat: number;
  lng: number;
  radiusM: number;
  ratePerKwh?: number;
  isHome?: boolean;
}

export interface Usage {
  month?: string;
  teslaDataRequests?: number;
  teslaWakes?: number;
  teslaCommands?: number;
  teslaListRequests?: number;
  estTeslaUsd?: number;
  days?: Record<string, { data?: number; wakes?: number; list?: number }>;
}

export interface AppConfig {
  timezone: string;
  homeRatePerKwh?: number;
  currency: string;
}

export interface NotificationSettings {
  enabled: boolean;
  chargeComplete: boolean;
  chargeStarted: boolean;
  chargeInterrupted: boolean;
  lowBattery: { enabled: boolean; thresholdPct: number };
  pluginReminder: { enabled: boolean; thresholdPct: number; hour: number };
  driveSummary: boolean;
  leftUnlocked: { enabled: boolean; minutes: number };
  leftOpen: { enabled: boolean; minutes: number };
  sentryOffAway: boolean;
  softwareUpdate: boolean;
  tirePressure: { enabled: boolean; lowBar: number };
  weeklySummary: boolean;
  monthlyCost: boolean;
  quietHours: { enabled: boolean; startHour: number; endHour: number };
}

export interface Settings {
  units: { distance: 'mi' | 'km'; temperature: 'F' | 'C' };
  defaultVin?: string;
  notifications: NotificationSettings;
  budgetUsd: number;
  /** The gas car that savings and CO2 are measured against (docs/STATS.md). */
  comparison: { mpg: number; gasPricePerGal: number; gridKgPerKwh: number; chargeLossPct: number };
}

export interface SentNotification {
  id: string;
  type?: string;
  title?: string;
  body?: string;
  url?: string;
  sentAt?: Timestamp;
}
