import type { Timestamp } from 'firebase/firestore';

/**
 * Shapes of the pre-aggregated insight documents (docs/STATS.md). The server may leave any field out
 * when there is not enough data, so everything here is optional and every reader must cope with a gap.
 */

export interface Bucket {
  n?: number;
  mi?: number;
  ratedMi?: number;
  whPerMi?: number;
  effPct?: number;
  avgSpeedMph?: number;
  avgTempC?: number;
}

export interface Rec {
  value?: number;
  id?: string;
  at?: Timestamp;
  day?: string;
  label?: string;
}

export interface SplitTotals {
  count?: number;
  kwh?: number;
  cost?: number;
  durationS?: number;
}

export interface StatsTotals {
  driveCount?: number;
  distanceMi?: number;
  driveDurationS?: number;
  ratedMiUsed?: number;
  daysDriven?: number;
  daysCovered?: number;
  chargeCount?: number;
  topUpCount?: number;
  energyAddedKwh?: number;
  chargeDurationS?: number;
  cost?: number;
  costKnownKwh?: number;
  ac?: SplitTotals;
  dc?: SplitTotals;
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

export interface MonthBucket {
  month?: string;
  /** Only the drives that count toward efficiency. Use `monthMi` and `monthDrives` for totals. */
  b?: Bucket;
  /** Every drive of the month. */
  mi?: number;
  drives?: number;
  kwh?: number;
  cost?: number;
  chargeCount?: number;
}

export interface WeekBucket {
  week?: string;
  mi?: number;
  drives?: number;
  kwh?: number;
  cost?: number;
}

export interface DcCurvePoint {
  soc?: number;
  medianKw?: number;
  p90Kw?: number;
  n?: number;
}

export interface TopPlace {
  name?: string;
  count?: number;
  kwh?: number;
  cost?: number;
  type?: 'ac' | 'dc' | 'mixed';
}

export interface DrainMonth {
  month?: string;
  gaps?: number;
  hours?: number;
  ratedMiLost?: number;
  avgW?: number;
}

export interface Region {
  code?: string;
  name?: string;
  country?: string;
  drives?: number;
  firstDay?: string;
  lastDay?: string;
}

export interface Destination {
  name?: string;
  visits?: number;
  lastDay?: string;
  region?: string;
}

export interface CalendarDay {
  mi?: number;
  n?: number;
  kwh?: number;
  cost?: number;
  s?: number;
}

export interface CapacityPoint {
  day?: string;
  kwh?: number;
  rangeMi?: number;
  odometerMi?: number;
  n?: number;
}

export interface StatsDoc {
  scope?: 'lifetime' | 'year';
  year?: number;
  computedAt?: Timestamp;
  firstAt?: Timestamp;
  lastAt?: Timestamp;
  k?: number;
  kSource?: 'charges' | 'default';
  totals?: StatsTotals;
  records?: Partial<Record<RecordKey, Rec>>;
  byTemp?: { tempC?: number; b?: Bucket }[];
  bySpeed?: { mph?: number; b?: Bucket }[];
  byMonth?: MonthBucket[];
  byWeek?: WeekBucket[];
  speedHist?: { mph?: number; seconds?: number }[];
  driveLengthHist?: { mi?: number; n?: number }[];
  patterns?: {
    /** [weekday 0..6][hour 0..23]. Firestore cannot nest arrays, so read these through `grid7x24`. */
    driveStarts?: unknown;
    chargeStarts?: unknown;
    driveMiByWeekday?: number[];
    offPeakChargeKwhPct?: number;
  };
  charging?: {
    startSocHist?: number[];
    endSocHist?: number[];
    daysEndedAbove90?: number;
    sessionsToFull?: number;
    dcCurve?: DcCurvePoint[];
    acPowerHist?: { kw?: number; n?: number }[];
    topPlaces?: TopPlace[];
    costPerKwh?: { ac?: number; dc?: number; all?: number };
    cycles?: number;
  };
  drain?: {
    gaps?: number;
    hours?: number;
    ratedMiLost?: number;
    kwhLost?: number;
    avgW?: number;
    miPerDay?: number;
    pctPerDay?: number;
    byMonth?: DrainMonth[];
  };
  visited?: { regions?: Region[]; countries?: string[]; farthestFromHomeMi?: number };
  destinations?: Destination[];
  calendar?: Record<string, CalendarDay>;
  capacity?: { newKwh?: number; nowKwh?: number; degradationPct?: number; lowPct?: number; highPct?: number; series?: CapacityPoint[] };
  projection?: { method?: string; perYearPct?: number; at?: { odometerMi?: number; pct?: number; lowPct?: number; highPct?: number }[] };
  mileage?: { perDay30?: number; perDay365?: number; projectedYearMi?: number; series?: { month?: string; odometerMi?: number }[] };
  milestones?: { key?: string; label?: string; day?: string }[];
}

export interface Trip {
  id?: string;
  startDay?: string;
  endDay?: string;
  days?: number;
  distanceMi?: number;
  driveCount?: number;
  driveDurationS?: number;
  chargeCount?: number;
  kwh?: number;
  cost?: number;
  chargeDurationS?: number;
  effPct?: number;
  farthestMi?: number;
  regions?: string[];
  title?: string;
  firstDriveId?: string;
  lastDriveId?: string;
  /** The whole trip as one simplified encoded polyline, for a small map. */
  path?: string;
}
export interface TripsDoc {
  computedAt?: Timestamp;
  trips?: Trip[];
}

export interface DrainGap {
  startAt?: Timestamp;
  endAt?: Timestamp;
  hours?: number;
  startPct?: number;
  endPct?: number;
  ratedMiLost?: number;
  avgW?: number;
  place?: string;
  asleepPct?: number;
  sentry?: boolean;
}
export interface DrainDoc {
  computedAt?: Timestamp;
  gaps?: DrainGap[];
}

export type CarState = 'online' | 'asleep' | 'offline' | 'driving' | 'charging';
export interface DailySample {
  m?: number;
  soc?: number;
  rangeMi?: number;
  usableSoc?: number;
  inC?: number;
  outC?: number;
  tpms?: number[];
  sentry?: boolean;
  climate?: boolean;
}
export interface DailyDoc {
  id: string;
  day?: string;
  states?: { s?: CarState; from?: number; to?: number }[];
  asleepMin?: number;
  onlineMin?: number;
  drivingMin?: number;
  chargingMin?: number;
  samples?: DailySample[];
  paidRequests?: number;
  wakes?: number;
}
export interface SoftwareDoc {
  id: string;
  version?: string;
  firstSeenAt?: Timestamp;
  lastSeenAt?: Timestamp;
}

/* ---------- Defensive readers ---------- */

export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const arr = <T>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : []);

/** Buckets with fewer samples than this are drawn grayed and labeled as thin. */
export const THIN_N = 5;
export const isThin = (n: number | undefined, min = THIN_N): boolean => (n ?? 0) < min;

/**
 * A weekday-by-hour grid however the server managed to store it: a flat list of 168, a map or list of
 * seven rows, or rows wrapped in an object. Returns 7 rows of 24 counts, or null when there is nothing usable.
 */
export function grid7x24(v: unknown): number[][] | null {
  const row = (r: unknown): number[] | null => {
    if (Array.isArray(r)) return Array.from({ length: 24 }, (_, h) => num(r[h]) ?? 0);
    if (r && typeof r === 'object') {
      const inner = Object.values(r as Record<string, unknown>).find(Array.isArray);
      if (inner) return row(inner);
      const o = r as Record<string, unknown>;
      if (Object.keys(o).some((k) => /^\d+$/.test(k))) return Array.from({ length: 24 }, (_, h) => num(o[String(h)]) ?? 0);
    }
    return null;
  };
  let rows: (number[] | null)[] | null = null;
  if (Array.isArray(v)) {
    if (v.length === 168 && v.every((x) => typeof x === 'number')) rows = Array.from({ length: 7 }, (_, d) => (v as number[]).slice(d * 24, d * 24 + 24));
    else if (v.length >= 7) rows = v.slice(0, 7).map(row);
  } else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    rows = Array.from({ length: 7 }, (_, d) => row(o[String(d)]));
  }
  if (!rows || rows.some((r) => !r)) return null;
  const out = rows as number[][];
  return out.some((r) => r.some((x) => x > 0)) ? out : null;
}

/** Miles driven in a month: every drive when the server gives it, else the efficiency bucket. */
export const monthMi = (m: MonthBucket | undefined): number | undefined => num(m?.mi) ?? num(m?.b?.mi);
export const monthDrives = (m: MonthBucket | undefined): number | undefined => num(m?.drives) ?? num(m?.b?.n);

/** A region's name from its code ("US-ID"), looked up in a stats document; falls back to the bare code. */
export function regionName(code: string, ...docs: (StatsDoc | null | undefined)[]): string {
  for (const d of docs) {
    const hit = arr(d?.visited?.regions).find((r) => r.code === code && r.name);
    if (hit?.name) return hit.name;
  }
  return /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(code) ? code.slice(3) : code;
}

/** The years that have data, newest first, read from the lifetime document's months. */
export function yearsOf(life: StatsDoc | null | undefined): number[] {
  const set = new Set<number>();
  for (const m of arr(life?.byMonth)) {
    const y = Number(m.month?.slice(0, 4));
    if (Number.isFinite(y) && y > 1990) set.add(y);
  }
  return [...set].sort((a, b) => b - a);
}
