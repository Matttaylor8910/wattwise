/**
 * Shapes from docs/STATS.md. Timestamps are epoch milliseconds here and become
 * Firestore Timestamps at the boundary (see run.ts), like the poller's documents.
 */
import type { Place, VehicleModel } from '../types';

/** Bump when a formula changes, so the nightly job recomputes even without new drives. */
export const STATS_VERSION = 1;

// ------------------------------------------------------------------- inputs

/** The fields of vehicles/{vin}/drives/{id} the builder reads. */
export interface StatDrive {
  id: string;
  startAt: number;
  endAt: number;
  durationS: number;
  distanceMi: number;
  day: string;
  month: string;
  year: number;
  startBattery?: number;
  endBattery?: number;
  startRangeMi?: number;
  endRangeMi?: number;
  avgSpeedMph?: number;
  maxSpeedMph?: number;
  outsideTempC?: number;
  startOdometerMi?: number;
  endOdometerMi?: number;
  startLat?: number;
  startLng?: number;
  endLat?: number;
  endLng?: number;
  polyline?: string;
  series?: { t: number[]; speed: number[]; battery?: number[] };
}

/** The fields of vehicles/{vin}/charges/{id} the builder reads. */
export interface StatCharge {
  id: string;
  startAt: number;
  endAt: number;
  durationS: number;
  day: string;
  month: string;
  year: number;
  startBattery?: number;
  endBattery?: number;
  startRangeMi?: number;
  endRangeMi?: number;
  energyAddedKwh: number;
  type: 'ac' | 'dc';
  maxPowerKw?: number;
  cost?: number;
  lat?: number;
  lng?: number;
  place?: string;
  odometerMi?: number;
  series?: { t: number[]; power: number[]; battery: number[] };
}

/** The parts of vehicles/{vin}/daily/{day} used to annotate parked gaps. */
export interface StatDaily {
  day: string;
  states: { s: string; from: number; to: number }[];
  samples?: { m: number; sentry?: boolean }[];
}

export interface StatsInput {
  drives: readonly StatDrive[];
  charges: readonly StatCharge[];
  places: readonly Place[];
  timezone: string;
  model?: VehicleModel;
  /** Stamped on every document; pass it in so the output is deterministic. */
  now: number;
  /** Recent daily history, to say how much of a parked gap was spent asleep. */
  daily?: readonly StatDaily[];
  /** Gaps already annotated by an earlier run, so their daily documents need not be read again. */
  priorDrain?: readonly { startAt: number; asleepPct?: number; sentry?: boolean }[];
}

// ------------------------------------------------------------------ outputs

export interface Bucket {
  n: number;
  mi: number;
  ratedMi: number;
  whPerMi?: number;
  effPct?: number;
  avgSpeedMph?: number;
  avgTempC?: number;
}

export interface Rec {
  value: number;
  id?: string;
  at?: number;
  day?: string;
  label?: string;
}

export interface ChargeSplit {
  count: number;
  kwh: number;
  cost: number;
  durationS: number;
}

export interface Totals {
  driveCount: number;
  distanceMi: number;
  driveDurationS: number;
  ratedMiUsed: number;
  daysDriven: number;
  daysCovered: number;
  chargeCount: number;
  topUpCount: number;
  energyAddedKwh: number;
  chargeDurationS: number;
  cost: number;
  costKnownKwh: number;
  ac: ChargeSplit;
  dc: ChargeSplit;
  netWhPerMi?: number;
  grossWhPerMi?: number;
  effPct?: number;
  odometerMi?: number;
  odometerDeltaMi?: number;
  uniqueCells?: number;
}

export type RecordKey =
  | 'longestDriveMi'
  | 'longestDriveDurationS'
  | 'mostMilesInDay'
  | 'mostDrivesInDay'
  | 'topSpeedMph'
  | 'bestEfficiencyPct'
  | 'worstEfficiencyPct'
  | 'coldestDriveC'
  | 'hottestDriveC'
  | 'biggestChargeKwh'
  | 'peakChargeKw'
  | 'longestChargeS'
  | 'lowestBatteryPct'
  | 'busiestMonthMi'
  | 'busiestWeekMi'
  | 'longestStreakDays'
  | 'longestTripMi';

export interface DrainSummary {
  gaps: number;
  hours: number;
  ratedMiLost: number;
  kwhLost: number;
  avgW?: number;
  miPerDay?: number;
  pctPerDay?: number;
  byMonth: { month: string; gaps: number; hours: number; ratedMiLost: number; avgW?: number }[];
}

export interface VisitedRegion {
  code: string;
  name: string;
  country: string;
  drives: number;
  firstDay: string;
  lastDay: string;
}

export interface Destination {
  name?: string;
  visits: number;
  lastDay: string;
  region?: string;
}

export interface CapacityStats {
  newKwh: number;
  nowKwh: number;
  degradationPct: number;
  lowPct: number;
  highPct: number;
  series: { day: string; kwh: number; rangeMi: number; odometerMi?: number; n: number }[];
}

export interface Projection {
  method: string;
  perYearPct: number;
  at: { odometerMi: number; pct: number; lowPct: number; highPct: number }[];
}

export interface ScopeStats {
  scope: 'lifetime' | 'year';
  year?: number;
  /** STATS_VERSION of the builder that wrote the document. */
  v: number;
  computedAt: number;
  firstAt?: number;
  lastAt?: number;
  k: number;
  kSource: 'charges' | 'default';
  totals: Totals;
  records: Partial<Record<RecordKey, Rec>>;
  byTemp: { tempC: number; b: Bucket }[];
  bySpeed: { mph: number; b: Bucket }[];
  /** `b` holds the drives that count toward efficiency; `mi` and `drives` are every drive of the month. */
  byMonth: { month: string; b: Bucket; mi: number; drives: number; kwh: number; cost: number; chargeCount: number }[];
  byWeek?: { week: string; mi: number; drives: number; kwh: number; cost: number }[];
  speedHist: { mph: number; seconds: number }[];
  driveLengthHist: { mi: number; n: number }[];
  patterns: {
    /** 168 counts, index = weekday * 24 + hour, weekday 0 = Monday (Firestore cannot store nested arrays). */
    driveStarts: number[];
    chargeStarts: number[];
    driveMiByWeekday: number[];
    offPeakChargeKwhPct?: number;
  };
  charging: {
    startSocHist: number[];
    endSocHist: number[];
    /** Days on which a session (top-ups aside) ended at a known level: the denominator for `daysEndedAbove90`. */
    chargeDays: number;
    daysEndedAbove90: number;
    sessionsToFull: number;
    dcCurve: { soc: number; medianKw: number; p90Kw: number; n: number }[];
    acPowerHist: { kw: number; n: number }[];
    topPlaces: { name: string; count: number; kwh: number; cost?: number; type: 'ac' | 'dc' | 'mixed' }[];
    costPerKwh?: { ac?: number; dc?: number; all?: number };
    cycles?: number;
  };
  drain: DrainSummary;
  visited: { regions: VisitedRegion[]; countries: string[]; farthestFromHomeMi?: number };
  destinations: Destination[];
  calendar?: Record<string, { mi: number; n: number; kwh?: number; cost?: number; s?: number }>;
  capacity?: CapacityStats;
  projection?: Projection;
  mileage?: { perDay30: number; perDay365: number; projectedYearMi: number; series: { month: string; odometerMi: number }[] };
  milestones?: { key: string; label: string; day: string }[];
}

export interface Trip {
  id: string;
  startDay: string;
  endDay: string;
  days: number;
  distanceMi: number;
  driveCount: number;
  driveDurationS: number;
  chargeCount: number;
  kwh: number;
  cost?: number;
  chargeDurationS: number;
  effPct?: number;
  farthestMi: number;
  /** Region codes (ISO 3166-2) in the order they were first entered. */
  regions: string[];
  title: string;
  /** Start of the first drive and end of the last, epoch ms (Timestamps in Firestore). */
  startAt: number;
  endAt: number;
  firstDriveId: string;
  lastDriveId: string;
  /** First and last charge between those times, top-ups included; absent when there was none. */
  firstChargeId?: string;
  lastChargeId?: string;
  /** The whole trip as one encoded polyline (precision 5), simplified hard: enough for a small map, at most about 120 points. */
  path?: string;
}

export interface TripsDoc {
  computedAt: number;
  trips: Trip[];
}

export interface DrainGap {
  startAt: number;
  endAt: number;
  hours: number;
  startPct: number;
  endPct: number;
  ratedMiLost: number;
  avgW: number;
  place?: string;
  asleepPct?: number;
  sentry?: boolean;
}

export interface DrainDoc {
  computedAt: number;
  gaps: DrainGap[];
}

export interface StatsOutput {
  lifetime: ScopeStats;
  years: ScopeStats[];
  trips: TripsDoc;
  drain: DrainDoc;
}
