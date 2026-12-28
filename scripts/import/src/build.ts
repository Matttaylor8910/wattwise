import { buildMonthly, buildRouteBundles, buildVehicleFields } from './aggregate.ts';
import { buildCharge } from './charges.ts';
import { num, text, type Rec } from './csv.ts';
import { buildDrive } from './drives.ts';
import type { ExportYear } from './load.ts';
import type { BuiltCharge, BuiltDrive, MonthlyDoc, RouteBundleDoc, VehicleImportFields } from './types.ts';
import { Tally } from './util.ts';
import { validateBundle, validateCharge, validateDrive, validateMonthly, validateVehicle } from './validate.ts';

export interface RawYearStats {
  folderYear: string;
  drives: number;
  distanceMi: number;
  charges: number;
  energyKwh: number;
  cost: number;
  driveRows: number;
  chargeRows: number;
}

export interface VehicleBuild {
  folder: string;
  vin: string;
  fields: VehicleImportFields;
  drives: BuiltDrive[];
  charges: BuiltCharge[];
  monthly: Map<string, MonthlyDoc>;
  bundles: Map<string, RouteBundleDoc>;
  tally: Tally;
  raw: RawYearStats[];
  /** drive/charge doc id -> export year folder it came from */
  origin: Map<string, string>;
  /** Export energy figure per charge id, for the comparison in the summary. */
  csvEnergy: Map<string, number | null>;
  csvEfficiency: Map<string, number | null>;
  errors: string[];
}

function merge<T>(into: Map<string, T[]>, from: Map<string, T[]>): void {
  for (const [k, v] of from) {
    const cur = into.get(k);
    if (cur) cur.push(...v);
    else into.set(k, v.slice());
  }
}

export function buildVehicle(folder: string, years: ExportYear[], opts: { timeZone: string; sold: boolean }): VehicleBuild {
  const tally = new Tally();
  const errors: string[] = [];
  const vins = new Set(years.map((y) => (y.vehicle['VIN'] ?? '').trim()));
  if (vins.size !== 1) throw new Error(`folder ${folder}: the yearly exports do not agree on one VIN`);
  const vin = [...vins][0]!;
  const latest = years[years.length - 1]!.vehicle;
  const country = text(latest['Country']);

  // Progress rows are matched to their parent across all years of the vehicle.
  const driveProgress = new Map<string, Rec[]>();
  const chargeProgress = new Map<string, Rec[]>();
  for (const y of years) {
    merge(driveProgress, y.driveProgress);
    merge(chargeProgress, y.chargeProgress);
  }

  const raw: RawYearStats[] = [];
  const origin = new Map<string, string>();
  const csvEnergy = new Map<string, number | null>();
  const csvEfficiency = new Map<string, number | null>();
  const drives: BuiltDrive[] = [];
  const charges: BuiltCharge[] = [];
  const seenDrive = new Set<string>();
  const seenCharge = new Set<string>();
  const usedDriveProgress = new Set<string>();
  const usedChargeProgress = new Set<string>();

  for (const y of years) {
    const stats: RawYearStats = { folderYear: y.year, drives: y.drives.length, distanceMi: 0, charges: y.charges.length, energyKwh: 0, cost: 0, driveRows: 0, chargeRows: 0 };
    for (const list of y.driveProgress.values()) stats.driveRows += list.length;
    for (const list of y.chargeProgress.values()) stats.chargeRows += list.length;
    for (const d of y.drives) {
      stats.distanceMi += num(d['Distance']) ?? 0;
      const id = (d['ID'] ?? '').trim();
      if (seenDrive.has(id)) {
        tally.add('drive: duplicate id across exports (first kept)');
        continue;
      }
      seenDrive.add(id);
      usedDriveProgress.add(id);
      const prog = driveProgress.get(id) ?? [];
      if (prog.length === 0) tally.add('drive: no progress rows (kept without route or series)');
      const res = buildDrive(d, prog, opts.timeZone, tally);
      if (res.dropped) tally.add(`DROPPED ${res.dropped}`);
      if (res.built) {
        drives.push(res.built);
        origin.set(`d:${res.built.id}`, y.year);
        csvEfficiency.set(res.built.id, num(d['Efficiency']));
        for (const e of validateDrive(res.built.doc)) errors.push(`drive ${res.built.id}: ${e}`);
      }
    }
    for (const c of y.charges) {
      stats.energyKwh += num(c['Charge Energy Added']) ?? 0;
      stats.cost += num(c['Cost']) ?? 0;
      const id = (c['ID'] ?? '').trim();
      if (seenCharge.has(id)) {
        tally.add('charge: duplicate id across exports (first kept)');
        continue;
      }
      seenCharge.add(id);
      usedChargeProgress.add(id);
      const res = buildCharge(c, chargeProgress.get(id) ?? [], opts.timeZone, country, tally);
      if (res.dropped) {
        tally.add(`DROPPED ${res.dropped}`);
        const cost = num(c['Cost']) ?? 0;
        if (cost > 0) tally.add('DROPPED charges: export cost lost with them (cents)', Math.round(cost * 100));
      }
      if (res.built) {
        charges.push(res.built);
        origin.set(`c:${res.built.id}`, y.year);
        csvEnergy.set(res.built.id, num(c['Charge Energy Added']));
        for (const e of validateCharge(res.built.doc)) errors.push(`charge ${res.built.id}: ${e}`);
      }
    }
    raw.push(stats);
  }
  for (const [id, list] of driveProgress) if (!usedDriveProgress.has(id)) tally.add('drive rows: parent drive not in export (ignored)', list.length);
  for (const [id, list] of chargeProgress) if (!usedChargeProgress.has(id)) tally.add('charge rows: parent charge not in export (ignored)', list.length);

  drives.sort((a, b) => a.doc.startAt.getTime() - b.doc.startAt.getTime() || a.id.localeCompare(b.id));
  charges.sort((a, b) => a.doc.startAt.getTime() - b.doc.startAt.getTime() || a.id.localeCompare(b.id));

  const monthly = buildMonthly(drives, charges);
  for (const [id, m] of monthly) for (const e of validateMonthly(m)) errors.push(`monthly ${id}: ${e}`);
  const bundles = buildRouteBundles(drives, (id) => `vehicles/${vin}/routeBundles/${id}`);
  for (const [id, b] of bundles) for (const e of validateBundle(b)) errors.push(`routeBundle ${id}: ${e}`);
  tally.add('drive: without a polyline in total (not in the route bundle)', drives.filter((d) => d.track.length < 2).length);

  const fields = buildVehicleFields({ vin, name: latest['Name'] ?? folder, sold: opts.sold }, drives, charges, monthly);
  for (const e of validateVehicle(fields)) errors.push(`vehicle: ${e}`);

  return { folder, vin, fields, drives, charges, monthly, bundles, tally, raw, origin, csvEnergy, csvEfficiency, errors };
}
