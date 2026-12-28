/** Battery capacity over time, degradation with its band, and a labelled projection. */
import { round } from '../util/units';
import { dayFromNumber, dayNumber, linearFit, median, quantile } from './math';
import type { CapacityStats, Projection, StatCharge } from './types';

export const CAPACITY_RULES = {
  /** Only charges ending at or above this level give a trustworthy range-at-100%. */
  minEndBattery: 50,
  fortnightDays: 14,
  /** "New" is the best fortnight with at least this many readings (any fortnight if none has). */
  minReadingsForNew: 3,
  /** "Now" is the median of the readings in the latest fortnights holding at least this many. */
  recentReadings: 8,
  /** A new pack loses its first few percent quickly; the trend is fitted beyond this odometer. */
  earlyDropMi: 20_000,
  /** Needed for a fit: points, and the distance they span. */
  minFitPoints: 6,
  minFitSpanMi: 3000,
} as const;

interface Reading {
  dayN: number;
  rangeMi: number;
  odometerMi?: number;
}

export function buildCapacity(
  charges: readonly StatCharge[],
  k: number,
  odometerAt: (t: number) => number | undefined,
): CapacityStats | undefined {
  const readings: Reading[] = [];
  for (const c of charges) {
    if (c.endBattery === undefined || c.endBattery < CAPACITY_RULES.minEndBattery || c.endBattery > 100) continue;
    if (c.endRangeMi === undefined || c.endRangeMi <= 0) continue;
    readings.push({
      dayN: dayNumber(c.day),
      rangeMi: (c.endRangeMi / c.endBattery) * 100,
      odometerMi: c.odometerMi ?? odometerAt(c.endAt),
    });
  }
  if (readings.length === 0) return undefined;
  readings.sort((a, b) => a.dayN - b.dayN);

  const groups = new Map<number, Reading[]>();
  for (const r of readings) {
    const key = Math.floor(r.dayN / CAPACITY_RULES.fortnightDays);
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  const toKwh = (rangeMi: number): number => (rangeMi * k) / 1000;
  const series = [...groups].sort((a, b) => a[0] - b[0]).map(([key, g]) => {
    const rangeMi = median(g.map((r) => r.rangeMi));
    const odos = g.map((r) => r.odometerMi).filter((o): o is number => o !== undefined);
    const point: CapacityStats['series'][number] = {
      day: dayFromNumber(key * CAPACITY_RULES.fortnightDays),
      kwh: round(toKwh(rangeMi), 2),
      rangeMi: round(rangeMi, 1),
      n: g.length,
    };
    if (odos.length > 0) point.odometerMi = Math.round(median(odos));
    return point;
  });

  const solid = series.filter((p) => p.n >= CAPACITY_RULES.minReadingsForNew);
  const newRange = Math.max(...(solid.length > 0 ? solid : series).map((p) => p.rangeMi));

  // The latest fortnights, walking back until there are enough readings to take a spread from.
  const keys = [...groups.keys()].sort((a, b) => b - a);
  const recent: number[] = [];
  for (const key of keys) {
    for (const r of groups.get(key)!) recent.push(r.rangeMi);
    if (recent.length >= CAPACITY_RULES.recentReadings) break;
  }
  recent.sort((a, b) => a - b);
  const nowRange = Math.min(newRange, quantile(recent, 0.5));
  const lost = (rangeMi: number): number => Math.max(0, round((1 - rangeMi / newRange) * 100, 1));

  return {
    newKwh: round(toKwh(newRange), 1),
    nowKwh: round(toKwh(nowRange), 1),
    degradationPct: lost(nowRange),
    lowPct: lost(Math.min(newRange, quantile(recent, 0.75))),
    highPct: lost(quantile(recent, 0.25)),
    series,
  };
}

/**
 * A straight line through capacity against odometer, read off at the next
 * 25,000-mile marks. `pct` is capacity LOST (same sense as `degradationPct`);
 * the band is the 90% interval of the fitted line, not a promise.
 * Methods: `linear-after-20k` (the early drop is excluded) or `linear-all`
 * (the car is too young for that, so the early drop is in the fit and the
 * projection will be pessimistic).
 */
export function buildProjection(cap: CapacityStats | undefined, miPerYear: number | undefined): Projection | undefined {
  if (!cap) return undefined;
  const pts = cap.series.filter((p) => p.odometerMi !== undefined);
  const usable = (set: typeof pts): boolean =>
    set.length >= CAPACITY_RULES.minFitPoints &&
    set[set.length - 1]!.odometerMi! - set[0]!.odometerMi! >= CAPACITY_RULES.minFitSpanMi;
  const late = pts.filter((p) => p.odometerMi! >= CAPACITY_RULES.earlyDropMi);
  const chosen = usable(late) ? late : usable(pts) ? pts : undefined;
  if (!chosen) return undefined;

  const lostPct = (kwh: number): number => (1 - kwh / cap.newKwh) * 100;
  const fit = linearFit(chosen.map((p) => p.odometerMi!), chosen.map((p) => lostPct(p.kwh)));
  if (!fit || fit.slope <= 0) return undefined;

  const lastOdo = pts[pts.length - 1]!.odometerMi!;
  const clamp = (v: number): number => Math.min(100, Math.max(0, round(v, 1)));
  const at: Projection['at'] = [];
  for (let mark = (Math.floor(lastOdo / 25_000) + 1) * 25_000; at.length < 4; mark += 25_000) {
    const y = fit.intercept + fit.slope * mark;
    const band = 1.645 * fit.seAt(mark);
    at.push({ odometerMi: mark, pct: clamp(y), lowPct: clamp(y - band), highPct: clamp(y + band) });
  }
  return {
    method: chosen === late ? 'linear-after-20k' : 'linear-all',
    perYearPct: round(fit.slope * (miPerYear ?? 0), 2),
    at,
  };
}
