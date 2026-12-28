/** Shapes from docs/ARCHITECTURE.md plus the server-only poll state. */

export type Connectivity = 'online' | 'asleep' | 'offline' | 'unknown';
export type Activity = 'driving' | 'charging' | 'parked' | 'asleep' | 'unknown';
export type VehicleModel = 'models' | 'model3' | 'modelx' | 'modely' | 'cybertruck' | 'unknown';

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

export interface UserSettings {
  units: { distance: 'mi' | 'km'; temperature: 'F' | 'C' };
  defaultVin?: string;
  notifications: NotificationSettings;
  budgetUsd: number;
  /** What the car is compared with for savings and CO2 (docs/STATS.md). */
  comparison: { mpg: number; gasPricePerGal: number; gridKgPerKwh: number; chargeLossPct: number };
}

/** Must match the web app's DEFAULT_SETTINGS value for value. */
export const DEFAULT_SETTINGS: UserSettings = {
  units: { distance: 'mi', temperature: 'F' },
  notifications: {
    enabled: true,
    chargeComplete: true,
    chargeStarted: false,
    chargeInterrupted: true,
    lowBattery: { enabled: true, thresholdPct: 20 },
    pluginReminder: { enabled: true, thresholdPct: 30, hour: 21 },
    driveSummary: false,
    leftUnlocked: { enabled: true, minutes: 10 },
    leftOpen: { enabled: true, minutes: 10 },
    sentryOffAway: false,
    softwareUpdate: true,
    tirePressure: { enabled: true, lowBar: 2.6 },
    weeklySummary: true,
    monthlyCost: true,
    quietHours: { enabled: false, startHour: 22, endHour: 7 },
  },
  budgetUsd: 4,
  comparison: { mpg: 27.2, gasPricePerGal: 3.32, gridKgPerKwh: 0.348, chargeLossPct: 10 },
};

export type NotificationType =
  | 'chargeComplete'
  | 'chargeStarted'
  | 'chargeInterrupted'
  | 'lowBattery'
  | 'pluginReminder'
  | 'driveSummary'
  | 'leftUnlocked'
  | 'leftOpen'
  | 'sentryOffAway'
  | 'softwareUpdate'
  | 'tirePressure'
  | 'weeklySummary'
  | 'monthlyCost'
  /** Server-originated notices outside the settings list: the Tesla link stopped working. */
  | 'linkExpired'
  | 'test';

export interface PushPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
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

export interface AppConfig {
  timezone: string;
  homeRatePerKwh?: number;
  currency: 'USD';
}

export interface TpmsBar {
  fl?: number;
  fr?: number;
  rl?: number;
  rr?: number;
}

/**
 * One normalised observation of a car, in contract units (miles, Celsius,
 * kW, bar). Produced from `vehicle_data` today; a Fleet Telemetry ingester
 * would build the same object and feed the same state machine.
 * `partial` marks a free cached snapshot: no position, speed, gear or odometer.
 */
export interface Sample {
  t: number; // epoch ms
  partial?: boolean;
  batteryLevel?: number;
  usableBatteryLevel?: number;
  ratedRangeMi?: number;
  estRangeMi?: number;
  chargeLimitSoc?: number;
  chargingState?: string;
  chargerPowerKw?: number;
  chargeRateMph?: number;
  energyAddedKwh?: number;
  minutesToFull?: number;
  fastChargerPresent?: boolean;
  fastChargerType?: string;
  insideTempC?: number;
  outsideTempC?: number;
  isClimateOn?: boolean;
  locked?: boolean;
  sentryMode?: boolean;
  doorsOpen?: boolean;
  windowsOpen?: boolean;
  trunkOpen?: boolean;
  userPresent?: boolean;
  odometerMi?: number;
  softwareVersion?: string;
  softwareUpdate?: { status: string; version?: string };
  tpmsBar?: TpmsBar;
  lat?: number;
  lng?: number;
  heading?: number;
  speedMph?: number;
  shiftState?: string | null;
  powerKw?: number;
  /** Identity, when the source carries it. */
  name?: string;
  carType?: string;
  trim?: string;
  color?: string;
  /** Age of the data itself (cached snapshots can be old). */
  dataT?: number;
}

/** vehicles/{vin}.live without `updatedAt` (added at write time). */
export interface LiveData {
  batteryLevel: number;
  usableBatteryLevel?: number;
  ratedRangeMi: number;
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
  softwareUpdate?: { status: string; version?: string };
  tpmsBar?: TpmsBar;
  lat?: number;
  lng?: number;
  heading?: number;
  speedMph?: number;
  shiftState?: string | null;
}

/** Stride of DriveAcc.pts: tSec (from startT), lat, lng, speedMph, battery, powerKw, odometerMi. */
export const DRIVE_STRIDE = 7;
/** Stride of ChargeAcc.pts: tSec (from startT), powerKw, battery. */
export const CHARGE_STRIDE = 3;
export type Num = number | null;

export interface DriveAcc {
  startT: number;
  /** Start values came from the last parked sample because motion was noticed late. */
  backfilled: boolean;
  startLat?: number;
  startLng?: number;
  startOdo?: number;
  startBattery?: number;
  startRange?: number;
  pts: Num[];
  maxSpeed: number;
  /** First parked sample of the current stop, while the end is being debounced. */
  parkedSinceT?: number;
  lastT: number;
  last: {
    lat?: number;
    lng?: number;
    odo?: number;
    battery?: number;
    range?: number;
  };
  outsideSum: number;
  outsideN: number;
  insideSum: number;
  insideN: number;
  offlineSinceT?: number;
}

export interface ChargeAcc {
  startT: number;
  backfilled: boolean;
  startBattery?: number;
  startRange?: number;
  pts: Num[];
  maxPower: number;
  energyAdded: number;
  dc: boolean;
  fastChargerType?: string;
  chargeLimitSoc?: number;
  lat?: number;
  lng?: number;
  odo?: number;
  lastT: number;
  lastBattery?: number;
  lastRange?: number;
  /** Set while the session is paused (Stopped / NoPower) and may resume. */
  stoppedSinceT?: number;
  stoppedState?: string;
}

/** vehicles/{vin}/daily/{day} (docs/STATS.md). Minutes count from local midnight. */
export type DayState = 'online' | 'asleep' | 'offline' | 'driving' | 'charging';

export interface DaySample {
  /** Minute of the day. */
  m: number;
  soc: number;
  rangeMi?: number;
  usableSoc?: number;
  inC?: number;
  outC?: number;
  tpms?: [number, number, number, number];
  sentry?: boolean;
  climate?: boolean;
}

export interface DailyDoc {
  day: string;
  states: { s: DayState; from: number; to: number }[];
  asleepMin: number;
  onlineMin: number;
  offlineMin: number;
  drivingMin: number;
  chargingMin: number;
  samples: DaySample[];
  paidRequests: number;
  wakes: number;
}

/** The day being recorded, buffered in the poll state (see poller/history.ts). */
export interface HistAcc {
  day: string;
  /** Finished intervals of the day. */
  states: { s: DayState; from: number; to: number }[];
  /** The state in force since minute `curFrom`; its end is only known when it changes. */
  cur?: DayState;
  curFrom: number;
  samples: DaySample[];
  paid: number;
  wakes: number;
  /** Software version last recorded, and when a sample last reported it. */
  sw?: string;
  swSeenT?: number;
}

export interface NotifyMark {
  /** Episode key: the same key is never notified twice. */
  k: string;
  at: number;
}

export interface PollState {
  v: number;
  vin: string;
  rev: number;
  leaseUntil?: number;
  leaseBy?: string;

  conn: Connectivity;
  connSince: number;
  activity: Activity;
  activitySince: number;

  /** Latest full sample (paid), and the newest knowledge merged from samples and probes. */
  lastSample?: Sample;
  known?: Sample;
  /** Signature of the last free probe; a change triggers a paid sample. */
  probeSig?: string;
  probeDataT?: number;
  probeOkAt?: number;
  probeUnsupportedUntil?: number;
  /** Set when a drive began without the probe noticing: treat the probe as unavailable until then. */
  probeDistrustUntil?: number;

  lastPaidAt: number;
  nextPaidAt: number;
  /** Reason the next paid sample should be taken as soon as allowed. */
  trigger?: string;
  /** Earliest evidence of new activity (probe change, came online), used when backfilling. */
  hintT?: number;
  watchLeft: number;
  sleepLevel: number;
  attentiveSinceT?: number;
  rateLimitedUntil?: number;
  failures: number;
  /** Probe-triggered samples in the current clock hour. */
  trigHour?: number;
  trigCount?: number;

  drive?: DriveAcc;
  charge?: ChargeAcc;

  /** Vehicle-level timers for notifications. */
  parkedSinceT?: number;
  unlockedSinceT?: number;
  openSinceT?: number;
  /** marks[uid][type] */
  marks: Record<string, Record<string, NotifyMark>>;

  /** What was last written to vehicles/{vin}, to suppress no-op writes. */
  pubSig?: string;
  pubAt?: number;
  identSig?: string;

  /** Live history buffer for the current local day. */
  hist?: HistAcc;
}

export interface DriveDraft {
  startT: number;
  endT: number;
  backfilled: boolean;
  /** Start or end time is uncertain (motion was not observed directly). */
  partial: boolean;
  startLat?: number;
  startLng?: number;
  endLat?: number;
  endLng?: number;
  startOdo?: number;
  endOdo?: number;
  startBattery?: number;
  endBattery?: number;
  startRange?: number;
  endRange?: number;
  maxSpeed: number;
  outsideTempC?: number;
  insideTempC?: number;
  pts: Num[];
}

export interface ChargeDraft {
  startT: number;
  endT: number;
  startBattery?: number;
  endBattery?: number;
  startRange?: number;
  endRange?: number;
  energyAdded: number;
  chargeLimitSoc?: number;
  dc: boolean;
  fastChargerType?: string;
  maxPower: number;
  lat?: number;
  lng?: number;
  odo?: number;
  pts: Num[];
  /** How the session ended: Complete, Stopped, Disconnected, NoPower, drove, asleep. */
  endReason: string;
}

export type Effect =
  | { kind: 'drive'; draft: DriveDraft }
  | { kind: 'charge'; draft: ChargeDraft }
  | { kind: 'chargeStarted'; t: number; battery?: number; powerKw?: number; limit?: number; minutesToFull?: number; dc: boolean };

/** Contract documents (timestamps as epoch ms here; converted at the Firestore boundary). */
export interface DriveDoc {
  startAt: number;
  endAt: number;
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
  startPlace?: string;
  endPlace?: string;
  polyline?: string;
  series?: { t: number[]; speed: number[]; battery: number[]; power?: number[] };
  source: 'live';
  /** Contract addition: start or end time could not be observed directly. */
  partial?: boolean;
}

export interface ChargeDoc {
  startAt: number;
  endAt: number;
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
  costSource?: 'rate';
  lat?: number;
  lng?: number;
  place?: string;
  odometerMi?: number;
  series?: { t: number[]; power: number[]; battery: number[] };
  source: 'live';
}

export interface BuiltDrive {
  id: string;
  doc: DriveDoc;
  /** Harder-simplified polyline for routeBundles. */
  bundlePolyline?: string;
  ratedMiUsed: number;
}

export interface BuiltCharge {
  id: string;
  doc: ChargeDoc;
  endReason: string;
  /** endRangeMi / endBattery * 100 when the charge ended at 80% or more. */
  range100?: number;
}
