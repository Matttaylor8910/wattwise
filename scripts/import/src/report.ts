import type { VehicleBuild } from './build.ts';
import { docSize } from './size.ts';
import { quantiles, round } from './util.ts';

// Console summary. Never prints coordinates, place names or a full VIN.

const fmt = (n: number, dp = 0) => n.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const pad = (s: string | number, w: number) => String(s).padStart(w);

export interface SizedDoc {
  path: string;
  collection: string;
  id: string;
  bytes: number;
}

export function sizeAll(v: VehicleBuild): SizedDoc[] {
  const out: SizedDoc[] = [];
  const add = (collection: string, id: string, data: unknown) => {
    const path = `vehicles/${v.vin}/${collection}/${id}`;
    out.push({ path, collection, id, bytes: docSize(path, data as Record<string, unknown>) });
  };
  for (const d of v.drives) add('drives', d.id, d.doc);
  for (const c of v.charges) add('charges', c.id, c.doc);
  for (const [id, m] of v.monthly) add('monthly', id, m);
  for (const [id, b] of v.bundles) add('routeBundles', id, b);
  return out;
}

export function printSummary(v: VehicleBuild, log: (s: string) => void = console.log): void {
  const f = v.fields;
  log('');
  log(`=== ${f.name} (folder "${v.folder}", VIN …${v.vin.slice(-4)}, ${f.model}${f.year ? ' ' + f.year : ''}${f.sold ? ', sold' : ''}) ===`);

  log('By export year: raw CSV -> imported (kept documents whose source row is in that export)');
  log('  year   drives raw->kept      miles raw->kept        charges raw->kept   kWh export-sum->imported     cost raw->kept');
  for (const r of v.raw) {
    const ds = v.drives.filter((d) => v.origin.get(`d:${d.id}`) === r.folderYear);
    const cs = v.charges.filter((c) => v.origin.get(`c:${c.id}`) === r.folderYear);
    const mi = ds.reduce((s, d) => s + d.doc.distanceMi, 0);
    const kwh = cs.reduce((s, c) => s + c.doc.energyAddedKwh, 0);
    const cost = cs.reduce((s, c) => s + (c.doc.cost ?? 0), 0);
    log(
      `  ${r.folderYear}  ${pad(fmt(r.drives), 6)} -> ${pad(fmt(ds.length), 6)}  ${pad(fmt(r.distanceMi, 1), 10)} -> ${pad(fmt(mi, 1), 10)}   ${pad(fmt(r.charges), 6)} -> ${pad(fmt(cs.length), 6)}   ${pad(fmt(r.energyKwh, 1), 10)} -> ${pad(fmt(kwh, 1), 10)}   ${pad(fmt(r.cost, 2), 9)} -> ${pad(fmt(cost, 2), 9)}`,
    );
  }

  log('By calendar year in the household timezone (what the monthly documents add up to)');
  const years = new Map<number, { drives: number; mi: number; durS: number; charges: number; kwh: number; cost: number; ac: number; dc: number; months: number }>();
  for (const m of v.monthly.values()) {
    let y = years.get(m.year);
    if (!y) years.set(m.year, (y = { drives: 0, mi: 0, durS: 0, charges: 0, kwh: 0, cost: 0, ac: 0, dc: 0, months: 0 }));
    y.drives += m.driveCount;
    y.mi += m.distanceMi;
    y.durS += m.driveDurationS;
    y.charges += m.chargeCount;
    y.kwh += m.energyAddedKwh;
    y.cost += m.cost;
    y.ac += m.ac.kwh;
    y.dc += m.dc.kwh;
    y.months++;
  }
  for (const [year, y] of [...years].sort((a, b) => a[0] - b[0])) {
    log(
      `  ${year}: ${fmt(y.drives)} drives, ${fmt(y.mi, 1)} mi, ${fmt(y.durS / 3600, 0)} h driving; ${fmt(y.charges)} charges, ${fmt(y.kwh, 1)} kWh (AC ${fmt(y.ac, 1)}, DC ${fmt(y.dc, 1)}), cost ${fmt(y.cost, 2)}; ${y.months} months`,
    );
  }
  const t = f.totals;
  log(`Totals: ${fmt(t.driveCount)} drives, ${fmt(t.distanceMi, 1)} mi, ${fmt(t.chargeCount)} charges, ${fmt(t.energyAddedKwh, 1)} kWh, cost ${fmt(t.cost, 2)}`);
  log(`  first ${t.firstAt?.toISOString() ?? '-'}  last ${t.lastAt?.toISOString() ?? '-'}`);
  log(`  range at 100%: ${f.range100.firstMi ?? '-'} mi (${f.range100.firstMonth ?? '-'}) -> ${f.range100.latestMi ?? '-'} mi (${f.range100.latestMonth ?? '-'})`);
  const months = [...v.monthly.keys()];
  log(`  months with data: ${months.length} (${months[0] ?? '-'} .. ${months[months.length - 1] ?? '-'})`);

  log('Field coverage');
  const dn = v.drives.length || 1;
  const cn = v.charges.length || 1;
  const pct = (n: number, of: number) => `${fmt(n)} (${round((n / of) * 100, 1)}%)`;
  const dc = (k: string) => v.drives.filter((d) => (d.doc as unknown as Record<string, unknown>)[k] !== undefined).length;
  const cc = (k: string) => v.charges.filter((c) => (c.doc as unknown as Record<string, unknown>)[k] !== undefined).length;
  log(`  drives:  polyline ${pct(dc('polyline'), dn)}, series ${pct(dc('series'), dn)}, series.power ${pct(v.drives.filter((d) => d.doc.series?.power).length, dn)}, efficiencyPct ${pct(dc('efficiencyPct'), dn)}, odometer ${pct(dc('startOdometerMi'), dn)}, temps ${pct(dc('outsideTempC'), dn)}, zero-distance ${pct(v.drives.filter((d) => d.doc.distanceMi === 0).length, dn)}`);
  log(`  charges: series ${pct(cc('series'), cn)}, maxPowerKw ${pct(cc('maxPowerKw'), cn)}, cost ${pct(cc('cost'), cn)}, fastChargerType ${pct(cc('fastChargerType'), cn)}, place ${pct(cc('place'), cn)}, location ${pct(cc('lat'), cn)}, ac ${pct(v.charges.filter((c) => c.doc.type === 'ac').length, cn)}, dc ${pct(v.charges.filter((c) => c.doc.type === 'dc').length, cn)}, under 1 kWh ${pct(v.charges.filter((c) => c.doc.energyAddedKwh < 1).length, cn)}`);

  // Export efficiency vs ours.
  const diffs: number[] = [];
  for (const d of v.drives) {
    const e = v.csvEfficiency.get(d.id);
    if (e !== null && e !== undefined && d.doc.efficiencyPct !== undefined) diffs.push(d.doc.efficiencyPct - e);
  }
  if (diffs.length) {
    const q = quantiles(diffs.map(Math.abs), [50, 95, 99]);
    log(`  efficiency: export has a value for ${fmt([...v.csvEfficiency.values()].filter((x) => x !== null).length)} kept drives; ours minus export on ${fmt(diffs.length)} comparable: |diff| median ${round(q[0]!, 2)}, p95 ${round(q[1]!, 2)}, p99 ${round(q[2]!, 2)} points`);
  }
  // Export energy vs ours.
  let changed = 0;
  let deltaSum = 0;
  for (const c of v.charges) {
    const e = v.csvEnergy.get(c.id) ?? 0;
    const diff = c.doc.energyAddedKwh - e;
    if (Math.abs(diff) > 0.05) {
      changed++;
      deltaSum += diff;
    }
  }
  log(`  energy: ${fmt(changed)} kept charges differ from the export figure by more than 0.05 kWh (net ${fmt(deltaSum, 1)} kWh)`);

  log('Data-quality rules applied (rows or documents affected)');
  for (const [k, n] of v.tally.entries()) log(`  ${pad(fmt(n), 8)}  ${k}`);

  log('Document sizes (bytes, Firestore accounting)');
  const sized = sizeAll(v);
  for (const col of ['drives', 'charges', 'monthly', 'routeBundles']) {
    const s = sized.filter((x) => x.collection === col);
    if (!s.length) continue;
    const q = quantiles(s.map((x) => x.bytes), [50, 95, 100]);
    const total = s.reduce((a, x) => a + x.bytes, 0);
    const top = [...s].sort((a, b) => b.bytes - a.bytes).slice(0, 3);
    log(`  ${col.padEnd(13)} n=${pad(fmt(s.length), 6)}  median ${pad(fmt(q[0]!), 7)}  p95 ${pad(fmt(q[1]!), 7)}  max ${pad(fmt(q[2]!), 7)}  total ${fmt(total / 1e6, 2)} MB   largest: ${top.map((x) => `${x.id} ${fmt(x.bytes)}`).join(', ')}`);
  }
  if (v.errors.length) {
    log(`VALIDATION ERRORS: ${v.errors.length}`);
    for (const e of v.errors.slice(0, 40)) log(`  ${e}`);
  } else log('Validation: every document passes the contract checks');
}
