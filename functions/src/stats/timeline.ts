/**
 * First pass over a vehicle's history: the rated efficiency factor, per-drive
 * derived values, and the gaps between consecutive events (drives and charges
 * interleaved by time) that parked loss and gross consumption are built from.
 */
import type { Place, VehicleModel } from '../types';
import { haversineM, matchPlace, validLatLng } from '../util/geo';
import { decodePolyline } from '../util/polyline';
import { localParts } from '../util/time';
import { regionAt } from './regions';
import type { StatCharge, StatDrive } from './types';

export const M_PER_MI = 1609.344;

/** Sessions under this are top-ups (a plugged-in car nudging itself back to its limit). */
export const TOP_UP_KWH = 1;

export const RULES = {
  /** A parked gap counts toward phantom drain from this many hours... */
  gapMinHours: 6,
  /** ...up to this many: anything longer is treated as missing data, not a parked car. */
  gapMaxHours: 30 * 24,
  /** Odometer movement across a gap that means the car was driven without a logged drive. */
  gapMaxOdometerMi: 0.6,
  /** The same, judged by position when both ends are known. */
  gapMaxMoveM: 300,
  /** Drives with less rated range used than this are left out of consumption figures. */
  minRatedMiUsed: 0.1,
  /** No drive averages more than this: the duration was logged wrong. */
  maxAvgMph: 110,
} as const;

/**
 * Wh per rated mile when the charges cannot tell us. Approximate, by model
 * family (the real value differs by year and pack); `kSource: 'default'` marks it.
 */
export const DEFAULT_K: Record<VehicleModel, number> = {
  models: 243,
  model3: 235,
  modelx: 290,
  modely: 250,
  cybertruck: 373,
  unknown: 250,
};

export interface KResult {
  k: number;
  kSource: 'charges' | 'default';
  /** Charges that qualified, and how many of them agree with `k`. */
  samples: number;
  agreeing: number;
}

/**
 * The most common energy-per-rated-mile over qualifying charges, at a
 * resolution of 0.001 kWh per mile (1 Wh/mi). The mode ignores sessions
 * skewed by preconditioning or a cold pack, which a mean would not.
 */
export function deriveK(charges: readonly StatCharge[], model: VehicleModel = 'unknown'): KResult {
  const counts = new Map<number, number>();
  let samples = 0;
  for (const c of charges) {
    if (c.durationS <= 600 || c.endBattery === undefined || c.endBattery > 95) continue;
    if (c.startRangeMi === undefined || c.endRangeMi === undefined) continue;
    const added = c.endRangeMi - c.startRangeMi;
    // A fraction of a mile of range over a fraction of a kWh is all rounding error.
    if (added < 3 || !(c.energyAddedKwh >= TOP_UP_KWH)) continue;
    const wh = Math.round((c.energyAddedKwh * 1000) / added);
    if (wh < 100 || wh > 800) continue;
    counts.set(wh, (counts.get(wh) ?? 0) + 1);
    samples++;
  }
  let best: number | undefined;
  let bestN = 0;
  for (const [wh, n] of [...counts].sort((a, b) => a[0] - b[0])) {
    if (n > bestN) {
      best = wh;
      bestN = n;
    }
  }
  if (best === undefined || samples < 5 || bestN < 3) {
    return { k: DEFAULT_K[model] ?? DEFAULT_K.unknown, kSource: 'default', samples, agreeing: bestN };
  }
  return { k: best, kSource: 'charges', samples, agreeing: bestN };
}

// ------------------------------------------------------------------- drives

export interface PDrive {
  d: StatDrive;
  /**
   * Rated miles used, never negative; 0 when a range reading is missing.
   * Range added by a charge logged inside the drive is added back.
   */
  used: number;
  /** Counts toward consumption and efficiency figures. */
  counted: boolean;
  /** The car charged during this "drive" (the logger kept it open through a stop). */
  chargedInside: boolean;
  avgSpeed?: number;
  /** Local start hour 0..23 and weekday 0 = Monday. */
  hour: number;
  weekday: number;
  hasStart: boolean;
  hasEnd: boolean;
  /** Region codes touched, in order. */
  regions: string[];
  endRegion?: string;
  /** Decoded route as lat, lng pairs (start and end points when there is no polyline). */
  path: Float64Array;
}

/** Charging that happened between a drive's start and end. */
export interface InsideCharge {
  /** Rated miles added by charges that lie wholly inside the drive. */
  addedMi: number;
  /** A charge overlaps the drive without lying inside it, or lacks range readings: the drive's usage is unknowable. */
  unknown: boolean;
}

/** Battery percent regained mid-drive that means a charge nobody logged (regeneration never shows this much). */
const UNLOGGED_CHARGE_PCT = 3;

function batteryRise(levels: readonly number[] | undefined): number {
  if (!levels) return 0;
  let min = Infinity;
  let rise = 0;
  for (const b of levels) {
    if (b < min) min = b;
    else if (b - min > rise) rise = b - min;
  }
  return rise;
}

/**
 * For each drive (sorted by start), the charges that overlap it. Some loggers
 * keep one drive open through a fast-charging stop, which would otherwise
 * make a road trip look far more efficient than it was.
 */
/** Whether charge `i`, which has no range readings, overlaps in time a neighbouring charge that has them. */
function shadowed(charges: readonly StatCharge[], i: number): boolean {
  const c = charges[i]!;
  for (let j = Math.max(0, i - 4); j < Math.min(charges.length, i + 5); j++) {
    const o = charges[j]!;
    if (j !== i && o.startRangeMi !== undefined && o.endRangeMi !== undefined && o.startAt < c.endAt && o.endAt > c.startAt) return true;
  }
  return false;
}

export function chargesInside(drives: readonly StatDrive[], charges: readonly StatCharge[]): Map<StatDrive, InsideCharge> {
  const out = new Map<StatDrive, InsideCharge>();
  const slack = 60_000;
  let from = 0;
  for (const d of drives) {
    while (from < charges.length && charges[from]!.endAt <= d.startAt) from++;
    for (let i = from; i < charges.length && charges[i]!.startAt < d.endAt; i++) {
      const c = charges[i]!;
      if (c.endAt <= d.startAt) continue;
      // A session known only from its bill, alongside the same stop as the logger saw it, adds nothing.
      if (c.startRangeMi === undefined && c.endRangeMi === undefined && shadowed(charges, i)) continue;
      const cur = out.get(d) ?? { addedMi: 0, unknown: false };
      const within = c.startAt >= d.startAt - slack && c.endAt <= d.endAt + slack;
      if (within && c.startRangeMi !== undefined && c.endRangeMi !== undefined) cur.addedMi += Math.max(0, c.endRangeMi - c.startRangeMi);
      else cur.unknown = true;
      out.set(d, cur);
    }
  }
  return out;
}

export function prepareDrive(d: StatDrive, tz: string, inside?: InsideCharge): PDrive {
  const hasRange = d.startRangeMi !== undefined && d.endRangeMi !== undefined;
  const used = hasRange ? Math.max(0, d.startRangeMi! - d.endRangeMi! + (inside?.addedMi ?? 0)) : 0;
  const unlogged = !inside && batteryRise(d.series?.battery) >= UNLOGGED_CHARGE_PCT;
  const lp = localParts(d.startAt, tz);
  const hasStart = validLatLng(d.startLat, d.startLng);
  const hasEnd = validLatLng(d.endLat, d.endLng);

  const pts: number[] = [];
  if (hasStart) pts.push(d.startLat!, d.startLng!);
  if (d.polyline) {
    try {
      for (const p of decodePolyline(d.polyline)) if (validLatLng(p.lat, p.lng)) pts.push(p.lat, p.lng);
    } catch {
      // A malformed polyline only costs this drive its route-based figures.
    }
  }
  if (hasEnd) pts.push(d.endLat!, d.endLng!);

  const regions: string[] = [];
  for (let i = 0; i < pts.length; i += 2) {
    const r = regionAt(pts[i], pts[i + 1]);
    if (r && !regions.includes(r.code)) regions.push(r.code);
  }
  let speed = d.avgSpeedMph ?? (d.durationS > 0 ? d.distanceMi / (d.durationS / 3600) : undefined);
  // An average above the top speed means the duration is wrong, so the average is too.
  if (speed !== undefined && (!Number.isFinite(speed) || speed > RULES.maxAvgMph || (d.maxSpeedMph !== undefined && speed > d.maxSpeedMph + 5))) {
    speed = undefined;
  }
  return {
    d,
    used,
    counted: used >= RULES.minRatedMiUsed && !inside?.unknown && !unlogged,
    chargedInside: inside !== undefined || unlogged,
    avgSpeed: speed,
    hour: lp.hour,
    weekday: (lp.weekday + 6) % 7,
    hasStart,
    hasEnd,
    regions,
    endRegion: hasEnd ? regionAt(d.endLat, d.endLng)?.code : undefined,
    path: Float64Array.from(pts),
  };
}

// --------------------------------------------------------------------- gaps

interface Ev {
  startAt: number;
  endAt: number;
  startRange?: number;
  endRange?: number;
  startPct?: number;
  endPct?: number;
  startOdo?: number;
  endOdo?: number;
  startLat?: number;
  startLng?: number;
  endLat?: number;
  endLng?: number;
  drive?: StatDrive;
  charge?: StatCharge;
}

export interface Gap {
  startAt: number;
  endAt: number;
  hours: number;
  startRange?: number;
  endRange?: number;
  startPct?: number;
  endPct?: number;
  /** Rated miles lost; negative when range rose (an unlogged charge, or a warming pack). */
  drop?: number;
  /** The car was driven during this gap without a drive being logged. */
  moved: boolean;
  /** Meets every rule for parked loss. */
  parked: boolean;
  /** Contribution to gross consumption. */
  grossRatedMi: number;
  grossMi: number;
  lat?: number;
  lng?: number;
  place?: string;
}

function toEvents(drives: readonly StatDrive[], charges: readonly StatCharge[]): Ev[] {
  const evs: Ev[] = [];
  for (const d of drives) {
    const s = validLatLng(d.startLat, d.startLng);
    const e = validLatLng(d.endLat, d.endLng);
    evs.push({
      startAt: d.startAt,
      endAt: d.endAt,
      startRange: d.startRangeMi,
      endRange: d.endRangeMi,
      startPct: d.startBattery,
      endPct: d.endBattery,
      startOdo: d.startOdometerMi,
      endOdo: d.endOdometerMi,
      startLat: s ? d.startLat : undefined,
      startLng: s ? d.startLng : undefined,
      endLat: e ? d.endLat : undefined,
      endLng: e ? d.endLng : undefined,
      drive: d,
    });
  }
  for (const c of charges) {
    const ok = validLatLng(c.lat, c.lng);
    evs.push({
      startAt: c.startAt,
      endAt: c.endAt,
      startRange: c.startRangeMi,
      endRange: c.endRangeMi,
      startPct: c.startBattery,
      endPct: c.endBattery,
      startOdo: c.odometerMi,
      endOdo: c.odometerMi,
      startLat: ok ? c.lat : undefined,
      startLng: ok ? c.lng : undefined,
      endLat: ok ? c.lat : undefined,
      endLng: ok ? c.lng : undefined,
      charge: c,
    });
  }
  return evs.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
}

/**
 * Every gap between one event's end and the next one's start.
 *
 * Imported charges carry no odometer, so movement is judged over the run of
 * gaps between two odometer readings: when the odometer advanced, the gaps
 * where the position changed take the blame, or all of them when position
 * cannot tell (a round trip that was never logged looks parked by position).
 */
export function buildGaps(drives: readonly StatDrive[], charges: readonly StatCharge[], places: readonly Place[]): Gap[] {
  const evs = toEvents(drives, charges);
  const gaps: Gap[] = [];
  // Gaps since the last odometer reading, with how far the car moved by position (undefined = unknown).
  let run: { g: Gap; movedM?: number }[] = [];
  let lastOdo: number | undefined;
  let lastOdoKnown = false;

  const settle = (odoDelta: number | undefined): void => {
    if (run.length === 0) return;
    const byPosition = run.filter((r) => r.movedM !== undefined && r.movedM > RULES.gapMaxMoveM);
    let blamed: typeof run;
    let verified: (r: (typeof run)[number]) => boolean;
    if (odoDelta === undefined) {
      // No odometer on one side: position is the only witness.
      blamed = byPosition;
      verified = (r) => r.movedM !== undefined;
    } else if (odoDelta >= RULES.gapMaxOdometerMi) {
      blamed = byPosition.length > 0 ? byPosition : run;
      verified = () => true;
    } else {
      blamed = [];
      verified = () => true;
    }
    for (const r of run) {
      const g = r.g;
      if (blamed.includes(r)) {
        g.moved = true;
        continue;
      }
      if (g.drop !== undefined && g.drop > 0) g.grossRatedMi = g.drop;
      g.parked =
        verified(r) &&
        g.hours >= RULES.gapMinHours &&
        g.hours <= RULES.gapMaxHours &&
        g.drop !== undefined &&
        g.drop >= 0;
    }
    // Unlogged driving still used energy over real miles: count both, or neither when the
    // range rose in between (an unlogged charge hides how much was used).
    if (blamed.length > 0 && odoDelta !== undefined && odoDelta > 0 && blamed.every((r) => r.g.drop !== undefined && r.g.drop >= 0)) {
      for (const r of blamed) r.g.grossRatedMi = r.g.drop!;
      blamed[0]!.g.grossMi = odoDelta;
    }
    run = [];
  };

  // The event that ends last so far. A charge logged inside a drive never becomes
  // `prev`, or the rest of that drive would be counted as a parked loss.
  let prev: Ev | undefined;
  for (const ev of evs) {
    if (prev && ev.startAt > prev.endAt) {
      const hours = (ev.startAt - prev.endAt) / 3_600_000;
      const lat = prev.endLat ?? ev.startLat;
      const lng = prev.endLng ?? ev.startLng;
      const g: Gap = {
        startAt: prev.endAt,
        endAt: ev.startAt,
        hours,
        startRange: prev.endRange,
        endRange: ev.startRange,
        startPct: prev.endPct,
        endPct: ev.startPct,
        drop: prev.endRange !== undefined && ev.startRange !== undefined ? prev.endRange - ev.startRange : undefined,
        moved: false,
        parked: false,
        grossRatedMi: 0,
        grossMi: 0,
        lat,
        lng,
        place: matchPlace(lat, lng, places)?.name ?? prev.charge?.place ?? ev.charge?.place,
      };
      const movedM =
        prev.endLat !== undefined && prev.endLng !== undefined && ev.startLat !== undefined && ev.startLng !== undefined
          ? haversineM({ lat: prev.endLat, lng: prev.endLng }, { lat: ev.startLat, lng: ev.startLng })
          : undefined;
      gaps.push(g);
      run.push({ g, movedM });
    }
    if (ev.startOdo !== undefined) {
      settle(lastOdoKnown && lastOdo !== undefined ? ev.startOdo - lastOdo : undefined);
    } else if (ev.drive) {
      // A drive without an odometer breaks the chain on both sides.
      settle(undefined);
    }
    if (ev.endOdo !== undefined) {
      lastOdo = lastOdoKnown && lastOdo !== undefined ? Math.max(lastOdo, ev.endOdo) : ev.endOdo;
      lastOdoKnown = true;
    } else if (ev.drive) {
      lastOdoKnown = false;
    }
    if (!prev || ev.endAt > prev.endAt) prev = ev;
  }
  settle(undefined);
  return gaps;
}

/** Odometer lookup by time, from drive ends (and charges that carry one). */
export function odometerIndex(drives: readonly StatDrive[], charges: readonly StatCharge[]): (t: number) => number | undefined {
  const pts: { t: number; odo: number }[] = [];
  for (const d of drives) {
    if (d.startOdometerMi !== undefined) pts.push({ t: d.startAt, odo: d.startOdometerMi });
    if (d.endOdometerMi !== undefined) pts.push({ t: d.endAt, odo: d.endOdometerMi });
  }
  for (const c of charges) if (c.odometerMi !== undefined) pts.push({ t: c.startAt, odo: c.odometerMi });
  pts.sort((a, b) => a.t - b.t);
  return (t) => {
    if (pts.length === 0) return undefined;
    let lo = 0;
    let hi = pts.length - 1;
    if (t <= pts[0]!.t) return pts[0]!.odo;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pts[mid]!.t <= t) lo = mid;
      else hi = mid - 1;
    }
    return pts[lo]!.odo;
  };
}
