import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv, toRecords, type Rec } from './csv.ts';

export interface ExportYear {
  folder: string; // vehicle folder name
  year: string; // year folder name
  vehicle: Rec;
  drives: Rec[];
  driveProgress: Map<string, Rec[]>;
  charges: Rec[];
  chargeProgress: Map<string, Rec[]>;
}

function readRecords(path: string): Rec[] {
  let textContent: string;
  try {
    textContent = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return toRecords(parseCsv(textContent));
}

function groupBy(recs: Rec[], key: string): Map<string, Rec[]> {
  const m = new Map<string, Rec[]>();
  for (const r of recs) {
    const k = (r[key] ?? '').trim();
    let list = m.get(k);
    if (!list) m.set(k, (list = []));
    list.push(r);
  }
  return m;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Reads `<root>/<vehicle>/<year>/*.csv`. Folders without a vehicle.csv are ignored. */
export function loadExports(root: string): ExportYear[] {
  const out: ExportYear[] = [];
  for (const folder of readdirSync(root).sort()) {
    const vdir = join(root, folder);
    if (folder.startsWith('.') || !isDir(vdir)) continue;
    for (const year of readdirSync(vdir).sort()) {
      const ydir = join(vdir, year);
      if (year.startsWith('.') || !isDir(ydir)) continue;
      const vehicle = readRecords(join(ydir, 'vehicle.csv'))[0];
      if (!vehicle) continue;
      out.push({
        folder,
        year,
        vehicle,
        drives: readRecords(join(ydir, 'drives.csv')),
        driveProgress: groupBy(readRecords(join(ydir, 'drive-progress.csv')), 'Drive ID'),
        charges: readRecords(join(ydir, 'charges.csv')),
        chargeProgress: groupBy(readRecords(join(ydir, 'charge-progress.csv')), 'Charge ID'),
      });
    }
  }
  return out;
}
