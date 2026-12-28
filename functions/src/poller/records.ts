/** Pure builders: accumulator drafts to contract documents, and the aggregate arithmetic. */
import { LIMITS } from '../config';
import {
  CHARGE_STRIDE,
  DRIVE_STRIDE,
  type BuiltCharge,
  type BuiltDrive,
  type ChargeDoc,
  type ChargeDraft,
  type DriveDoc,
  type DriveDraft,
  type Num,
  type Place,
} from '../types';
import { matchPlace, pathLengthM, type LatLng } from '../util/geo';
import { downsampleIndices, encodePolyline, simplify } from '../util/polyline';
import { buckets } from '../util/time';
import { round } from '../util/units';

export interface BuildContext {
  timezone: string;
  places: readonly Place[];
  homeRatePerKwh?: number;
}

const M_PER_MI = 1609.344;

function rows(pts: readonly Num[], stride: number): Num[][] {
  const out: Num[][] = [];
  for (let i = 0; i + stride <= pts.length; i += stride) out.push(pts.slice(i, i + stride));
  return out;
}

function clean<T extends object>(doc: T): T {
  for (const k of Object.keys(doc) as (keyof T)[]) if (doc[k] === undefined) delete doc[k];
  return doc;
}

/** Replace gaps with the previous value (or the next one at the very start). */
function fillForward(values: Num[], fallback: number): number[] {
  const first = values.find((v): v is number => v !== null) ?? fallback;
  let last = first;
  return values.map((v) => {
    if (v !== null) last = v;
    return last;
  });
}

export function buildDrive(d: DriveDraft, ctx: BuildContext): BuiltDrive {
  const pts = rows(d.pts, DRIVE_STRIDE);
  const path: LatLng[] = [];
  for (const p of pts) {
    const lat = p[1];
    const lng = p[2];
    if (typeof lat === 'number' && typeof lng === 'number') path.push({ lat, lng });
  }

  const durationS = Math.max(0, Math.round((d.endT - d.startT) / 1000));
  const byOdometer = d.startOdo !== undefined && d.endOdo !== undefined ? d.endOdo - d.startOdo : undefined;
  const distanceMi = round(Math.max(0, byOdometer ?? pathLengthM(path) / M_PER_MI), 2);

  const ratedMiUsed =
    d.startRange !== undefined && d.endRange !== undefined ? Math.max(0, d.startRange - d.endRange) : 0;
  const efficiencyPct = ratedMiUsed >= 0.5 && distanceMi > 0 ? round((distanceMi / ratedMiUsed) * 100, 1) : undefined;

  // When the start or end was not observed the clock time is unreliable, so
  // average speed comes from the speeds actually sampled (or is left out).
  let avgSpeedMph: number | undefined;
  if (!d.partial) {
    avgSpeedMph = durationS > 0 ? round(distanceMi / (durationS / 3600), 1) : undefined;
  } else if (pts.length >= 3) {
    let weighted = 0;
    let time = 0;
    for (let i = 1; i < pts.length; i++) {
      const dt = (pts[i]![0] ?? 0) - (pts[i - 1]![0] ?? 0);
      if (dt <= 0 || dt > 300) continue;
      weighted += (((pts[i]![3] ?? 0) + (pts[i - 1]![3] ?? 0)) / 2) * dt;
      time += dt;
    }
    avgSpeedMph = time > 0 ? round(weighted / time, 1) : undefined;
  }

  const moved = pts.filter((p) => (p[3] ?? 0) > 0).length;
  const drawable = path.length >= 2 && moved >= 1;
  const polyline = drawable ? encodePolyline(simplify(path, LIMITS.polylineToleranceM)) : undefined;
  const bundlePolyline = drawable ? encodePolyline(simplify(path, LIMITS.bundleToleranceM)) : undefined;

  let series: DriveDoc['series'];
  if (pts.length >= 2) {
    const idx = downsampleIndices(pts.length, LIMITS.seriesPoints);
    const pick = idx.map((i) => pts[i]!);
    const battery = fillForward(pick.map((p) => p[4] ?? null), d.startBattery ?? 0);
    series = {
      t: pick.map((p) => p[0] ?? 0),
      speed: pick.map((p) => round(p[3] ?? 0, 1)),
      battery,
    };
    if (pick.some((p) => p[5] !== null && p[5] !== undefined)) {
      series.power = fillForward(pick.map((p) => p[5] ?? null), 0);
    }
  }

  const b = buckets(d.startT, ctx.timezone);
  const r6 = (v: number | undefined): number | undefined => (v === undefined ? undefined : round(v, 6));
  const r2 = (v: number | undefined): number | undefined => (v === undefined ? undefined : round(v, 2));
  const doc: DriveDoc = clean({
    startAt: d.startT,
    endAt: d.endT,
    durationS,
    distanceMi,
    day: b.day,
    month: b.month,
    year: b.year,
    startBattery: d.startBattery ?? d.endBattery ?? 0,
    endBattery: d.endBattery ?? d.startBattery ?? 0,
    startRangeMi: r2(d.startRange),
    endRangeMi: r2(d.endRange),
    efficiencyPct,
    avgSpeedMph,
    maxSpeedMph: d.maxSpeed > 0 ? round(d.maxSpeed, 1) : undefined,
    outsideTempC: d.outsideTempC === undefined ? undefined : round(d.outsideTempC, 1),
    insideTempC: d.insideTempC === undefined ? undefined : round(d.insideTempC, 1),
    startOdometerMi: r2(d.startOdo),
    endOdometerMi: r2(d.endOdo),
    startLat: r6(d.startLat),
    startLng: r6(d.startLng),
    endLat: r6(d.endLat),
    endLng: r6(d.endLng),
    startPlace: matchPlace(d.startLat, d.startLng, ctx.places)?.name,
    endPlace: matchPlace(d.endLat, d.endLng, ctx.places)?.name,
    polyline,
    series,
    source: 'live' as const,
    partial: d.partial ? true : undefined,
  });
  return { id: String(Math.floor(d.startT / 1000)), doc, bundlePolyline, ratedMiUsed: round(ratedMiUsed, 2) };
}

export function buildCharge(c: ChargeDraft, ctx: BuildContext): BuiltCharge {
  const pts = rows(c.pts, CHARGE_STRIDE);
  const durationS = Math.max(0, Math.round((c.endT - c.startT) / 1000));
  const energyAddedKwh = round(Math.max(0, c.energyAdded), 2);
  const place = matchPlace(c.lat, c.lng, ctx.places);
  // A place's own rate wins; the household rate applies only at a place marked home.
  const rate = place?.ratePerKwh ?? (place?.isHome ? ctx.homeRatePerKwh : undefined);
  const hasRate = typeof rate === 'number' && Number.isFinite(rate) && rate >= 0;

  let series: ChargeDoc['series'];
  if (pts.length >= 2) {
    const pick = downsampleIndices(pts.length, LIMITS.seriesPoints).map((i) => pts[i]!);
    series = {
      t: pick.map((p) => p[0] ?? 0),
      power: pick.map((p) => round(p[1] ?? 0, 1)),
      battery: fillForward(pick.map((p) => p[2] ?? null), c.startBattery ?? 0),
    };
  }

  const startBattery = c.startBattery ?? c.endBattery ?? 0;
  const endBattery = c.endBattery ?? c.startBattery ?? 0;
  const b = buckets(c.startT, ctx.timezone);
  const doc: ChargeDoc = clean({
    startAt: c.startT,
    endAt: c.endT,
    durationS,
    day: b.day,
    month: b.month,
    year: b.year,
    startBattery,
    endBattery,
    startRangeMi: c.startRange === undefined ? undefined : round(c.startRange, 2),
    endRangeMi: c.endRange === undefined ? undefined : round(c.endRange, 2),
    energyAddedKwh,
    chargeLimitSoc: c.chargeLimitSoc,
    type: c.dc ? ('dc' as const) : ('ac' as const),
    fastChargerType: c.fastChargerType,
    maxPowerKw: c.maxPower > 0 ? round(c.maxPower, 1) : undefined,
    cost: hasRate ? round(energyAddedKwh * rate, 2) : undefined,
    currency: hasRate ? 'USD' : undefined,
    costSource: hasRate ? ('rate' as const) : undefined,
    lat: c.lat === undefined ? undefined : round(c.lat, 6),
    lng: c.lng === undefined ? undefined : round(c.lng, 6),
    place: place?.name,
    odometerMi: c.odo === undefined ? undefined : round(c.odo, 2),
    series,
    source: 'live' as const,
  });
  const range100 =
    endBattery >= 80 && c.endRange !== undefined && c.endRange > 0 ? round((c.endRange / endBattery) * 100, 2) : undefined;
  return { id: String(Math.floor(c.startT / 1000)), doc, endReason: c.endReason, range100 };
}

// ---------------------------------------------------------------- aggregates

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

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Tolerates a missing or partly filled document (for example one the importer wrote). */
export function normalizeMonthly(raw: Partial<MonthlyDoc> | undefined, month: string): MonthlyDoc {
  const split = (v: unknown): { count: number; kwh: number; cost: number } => {
    const o = (v ?? {}) as Record<string, unknown>;
    return { count: n(o.count), kwh: n(o.kwh), cost: n(o.cost) };
  };
  const out: MonthlyDoc = {
    month,
    year: Number(month.slice(0, 4)),
    driveCount: n(raw?.driveCount),
    distanceMi: n(raw?.distanceMi),
    driveDurationS: n(raw?.driveDurationS),
    ratedMiUsed: n(raw?.ratedMiUsed),
    chargeCount: n(raw?.chargeCount),
    energyAddedKwh: n(raw?.energyAddedKwh),
    cost: n(raw?.cost),
    ac: split(raw?.ac),
    dc: split(raw?.dc),
    range100Samples: n(raw?.range100Samples),
  };
  if (typeof raw?.range100Mi === 'number') out.range100Mi = raw.range100Mi;
  return out;
}

export function addDriveToMonthly(m: MonthlyDoc, d: BuiltDrive): MonthlyDoc {
  return {
    ...m,
    driveCount: m.driveCount + 1,
    distanceMi: round(m.distanceMi + d.doc.distanceMi, 2),
    driveDurationS: m.driveDurationS + d.doc.durationS,
    ratedMiUsed: round(m.ratedMiUsed + d.ratedMiUsed, 2),
  };
}

export function addChargeToMonthly(m: MonthlyDoc, c: BuiltCharge): MonthlyDoc {
  const cost = c.doc.cost ?? 0;
  const key = c.doc.type;
  const bucket = m[key];
  const out: MonthlyDoc = {
    ...m,
    chargeCount: m.chargeCount + 1,
    energyAddedKwh: round(m.energyAddedKwh + c.doc.energyAddedKwh, 2),
    cost: round(m.cost + cost, 2),
    [key]: {
      count: bucket.count + 1,
      kwh: round(bucket.kwh + c.doc.energyAddedKwh, 2),
      cost: round(bucket.cost + cost, 2),
    },
  };
  if (c.range100 !== undefined) {
    const samples = m.range100Samples;
    const mean = m.range100Mi ?? c.range100;
    out.range100Mi = round((mean * samples + c.range100) / (samples + 1), 2);
    out.range100Samples = samples + 1;
  }
  return out;
}

export interface RouteEntry {
  id: string;
  p: string;
  mi: number;
}

export function routeBundleBytes(routes: readonly RouteEntry[]): number {
  let total = 64;
  for (const r of routes) total += r.id.length + r.p.length + 48;
  return total;
}

/** Document id of the nth part (1-based) of a month's bundle. */
export function bundleId(month: string, part: number): string {
  return part <= 1 ? month : `${month}_${part}`;
}

export function fitsInBundle(routes: readonly RouteEntry[], entry: RouteEntry): boolean {
  return routeBundleBytes(routes) + entry.id.length + entry.p.length + 48 <= LIMITS.routeBundleMaxBytes;
}
