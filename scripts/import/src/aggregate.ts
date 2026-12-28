import { encodePolyline, simplify } from './geo.ts';
import { docSize } from './size.ts';
import type { BuiltCharge, BuiltDrive, MonthlyDoc, RouteBundleDoc, VehicleImportFields, VehicleModel } from './types.ts';
import { round } from './util.ts';

export const BUNDLE_SIMPLIFY_M = 40;
export const BUNDLE_MAX_BYTES = 900 * 1000;
/** Charges that end at or above this level feed the range-at-100% estimate. */
export const RANGE100_MIN_BATTERY = 80;

export function buildMonthly(drives: readonly BuiltDrive[], charges: readonly BuiltCharge[]): Map<string, MonthlyDoc> {
  interface Acc {
    doc: MonthlyDoc;
    r100: number[];
  }
  const acc = new Map<string, Acc>();
  const get = (month: string, year: number): Acc => {
    let a = acc.get(month);
    if (!a) {
      a = {
        doc: {
          month,
          year,
          driveCount: 0,
          distanceMi: 0,
          driveDurationS: 0,
          ratedMiUsed: 0,
          chargeCount: 0,
          energyAddedKwh: 0,
          cost: 0,
          ac: { count: 0, kwh: 0, cost: 0 },
          dc: { count: 0, kwh: 0, cost: 0 },
          range100Samples: 0,
        },
        r100: [],
      };
      acc.set(month, a);
    }
    return a;
  };
  for (const { doc: d } of drives) {
    const m = get(d.month, d.year).doc;
    m.driveCount++;
    m.distanceMi += d.distanceMi;
    m.driveDurationS += d.durationS;
    if (d.startRangeMi !== undefined && d.endRangeMi !== undefined) m.ratedMiUsed += d.startRangeMi - d.endRangeMi;
  }
  for (const { doc: c } of charges) {
    const a = get(c.month, c.year);
    const m = a.doc;
    m.chargeCount++;
    m.energyAddedKwh += c.energyAddedKwh;
    m.cost += c.cost ?? 0;
    const side = m[c.type];
    side.count++;
    side.kwh += c.energyAddedKwh;
    side.cost += c.cost ?? 0;
    if (c.endBattery >= RANGE100_MIN_BATTERY && c.endRangeMi !== undefined) a.r100.push((c.endRangeMi / c.endBattery) * 100);
  }
  const out = new Map<string, MonthlyDoc>();
  for (const month of [...acc.keys()].sort()) {
    const { doc: m, r100 } = acc.get(month)!;
    m.distanceMi = round(m.distanceMi, 2);
    m.ratedMiUsed = round(m.ratedMiUsed, 2);
    m.energyAddedKwh = round(m.energyAddedKwh, 2);
    m.cost = round(m.cost, 2);
    for (const side of [m.ac, m.dc]) {
      side.kwh = round(side.kwh, 2);
      side.cost = round(side.cost, 2);
    }
    m.range100Samples = r100.length;
    if (r100.length) m.range100Mi = round(r100.reduce((s, x) => s + x, 0) / r100.length, 1);
    out.set(month, m);
  }
  return out;
}

/**
 * One document per month with every route, split into `YYYY-MM_2`, `_3`, ... when a
 * document would pass the size limit. Drives without at least two points are skipped.
 */
export function buildRouteBundles(
  drives: readonly BuiltDrive[],
  pathFor: (id: string) => string,
  maxBytes = BUNDLE_MAX_BYTES,
): Map<string, RouteBundleDoc> {
  const byMonth = new Map<string, BuiltDrive[]>();
  for (const d of drives) {
    if (d.track.length < 2) continue;
    let list = byMonth.get(d.doc.month);
    if (!list) byMonth.set(d.doc.month, (list = []));
    list.push(d);
  }
  const out = new Map<string, RouteBundleDoc>();
  for (const month of [...byMonth.keys()].sort()) {
    const list = byMonth.get(month)!.slice().sort((a, b) => a.doc.startAt.getTime() - b.doc.startAt.getTime() || a.id.localeCompare(b.id));
    const year = list[0]!.doc.year;
    let part = 1;
    let cur: RouteBundleDoc = { month, year, routes: [] };
    const idOf = (p: number) => (p === 1 ? month : `${month}_${p}`);
    for (const d of list) {
      const route = { id: d.id, p: encodePolyline(simplify(d.track, BUNDLE_SIMPLIFY_M), 5), mi: d.doc.distanceMi };
      cur.routes.push(route);
      if (cur.routes.length > 1 && docSize(pathFor(idOf(part)), cur as unknown as Record<string, unknown>) > maxBytes) {
        cur.routes.pop();
        out.set(idOf(part), cur);
        part++;
        cur = { month, year, routes: [route] };
      }
    }
    out.set(idOf(part), cur);
  }
  return out;
}

/** Model from the VIN's manufacturer and line characters. Unknown patterns stay 'unknown'. */
export function modelFromVin(vin: string): VehicleModel {
  const v = vin.toUpperCase();
  const wmi = v.slice(0, 3);
  const line = v[3];
  if (!['5YJ', '7SA', '7G2', 'LRW', 'XP7', 'SFZ'].includes(wmi)) return 'unknown';
  switch (line) {
    case 'S':
      return 'models';
    case '3':
      return 'model3';
    case 'X':
      return 'modelx';
    case 'Y':
      return 'modely';
    case 'C':
      return wmi === '7G2' ? 'cybertruck' : 'unknown';
    default:
      return 'unknown';
  }
}

/** Model year from the VIN's tenth character (2010 to 2039 cycle). */
export function modelYearFromVin(vin: string): number | undefined {
  const codes = 'ABCDEFGHJKLMNPRSTVWXY123456789';
  const i = codes.indexOf((vin[9] ?? '').toUpperCase());
  return vin.length === 17 && i >= 0 ? 2010 + i : undefined;
}

/** The export upper-cases some names; show them the way an owner would write them. */
export function displayName(raw: string): string {
  const s = raw.trim();
  if (s === '' || s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

export function buildVehicleFields(
  info: { vin: string; name: string; sold: boolean },
  drives: readonly BuiltDrive[],
  charges: readonly BuiltCharge[],
  monthly: ReadonlyMap<string, MonthlyDoc>,
): VehicleImportFields {
  let distance = 0;
  let energy = 0;
  let cost = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const { doc } of drives) {
    distance += doc.distanceMi;
    first = Math.min(first, doc.startAt.getTime());
    last = Math.max(last, doc.endAt.getTime());
  }
  for (const { doc } of charges) {
    energy += doc.energyAddedKwh;
    cost += doc.cost ?? 0;
    first = Math.min(first, doc.startAt.getTime());
    last = Math.max(last, doc.endAt.getTime());
  }
  const range100: VehicleImportFields['range100'] = {};
  const withRange = [...monthly.values()].filter((m) => m.range100Mi !== undefined).sort((a, b) => a.month.localeCompare(b.month));
  if (withRange.length) {
    const f = withRange[0]!;
    const l = withRange[withRange.length - 1]!;
    range100.firstMi = f.range100Mi;
    range100.firstMonth = f.month;
    range100.latestMi = l.range100Mi;
    range100.latestMonth = l.month;
  }
  const totals: VehicleImportFields['totals'] = {
    driveCount: drives.length,
    distanceMi: round(distance, 2),
    chargeCount: charges.length,
    energyAddedKwh: round(energy, 2),
    cost: round(cost, 2),
  };
  if (Number.isFinite(first)) totals.firstAt = new Date(first);
  if (Number.isFinite(last)) totals.lastAt = new Date(last);
  const out: VehicleImportFields = { vin: info.vin, name: displayName(info.name), model: modelFromVin(info.vin), totals, range100 };
  const year = modelYearFromVin(info.vin);
  if (year !== undefined) out.year = year;
  if (info.sold) out.sold = true;
  return out;
}
