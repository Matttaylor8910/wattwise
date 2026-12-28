import type { DocumentData, Firestore } from '@google-cloud/firestore';
import { Timestamp } from '@google-cloud/firestore';
import type { VehicleBuild } from './build.ts';

type Log = (s: string) => void;

interface PlannedDoc {
  path: string;
  data: Record<string, unknown>;
}

export function plannedDocs(v: VehicleBuild): PlannedDoc[] {
  const base = `vehicles/${v.vin}`;
  const out: PlannedDoc[] = [];
  for (const d of v.drives) out.push({ path: `${base}/drives/${d.id}`, data: d.doc as unknown as Record<string, unknown> });
  for (const c of v.charges) out.push({ path: `${base}/charges/${c.id}`, data: c.doc as unknown as Record<string, unknown> });
  for (const [id, m] of v.monthly) out.push({ path: `${base}/monthly/${id}`, data: m as unknown as Record<string, unknown> });
  for (const [id, b] of v.bundles) out.push({ path: `${base}/routeBundles/${id}`, data: b as unknown as Record<string, unknown> });
  return out;
}

/**
 * `vehicles/{vin}` is shared with the live functions, so it is merged: the importer
 * sets only its own fields and gives `linked`, `state` and `activity` a value only
 * when they are absent.
 */
export async function writeVehicleDoc(db: Firestore, v: VehicleBuild): Promise<void> {
  const ref = db.doc(`vehicles/${v.vin}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.data() ?? {};
    const data: Record<string, unknown> = { ...v.fields };
    if (cur['linked'] === undefined) data['linked'] = false;
    if (cur['state'] === undefined) data['state'] = 'unknown';
    if (cur['activity'] === undefined) data['activity'] = 'unknown';
    tx.set(ref, data, { merge: true });
  });
}

export async function commitVehicle(db: Firestore, v: VehicleBuild, log: Log): Promise<{ written: number; failed: number }> {
  const docs = plannedDocs(v);
  const writer = db.bulkWriter();
  writer.onWriteError((err) => {
    if (err.failedAttempts < 6) return true;
    log(`  write failed for good: ${err.documentRef.parent.id}/${err.documentRef.id}: ${err.message}`);
    return false;
  });
  let done = 0;
  let failed = 0;
  const started = Date.now();
  for (const d of docs) {
    // Full overwrite: a re-run leaves exactly what this run built.
    writer
      .set(db.doc(d.path), d.data as DocumentData)
      .then(() => {
        done++;
        if (done % 1000 === 0) log(`  ${v.fields.name}: ${done}/${docs.length} written (${Math.round((Date.now() - started) / 1000)} s)`);
      })
      .catch(() => {
        failed++;
      });
  }
  await writer.close();
  if (failed === 0) await writeVehicleDoc(db, v);
  log(`  ${v.fields.name}: ${done}/${docs.length} documents written, ${failed} failed, vehicle document ${failed === 0 ? 'merged' : 'NOT written'}`);
  return { written: done, failed };
}

/** Importer-owned documents in Firestore that this run did not produce. */
export async function findStale(db: Firestore, v: VehicleBuild): Promise<string[]> {
  const base = `vehicles/${v.vin}`;
  const planned = new Set(plannedDocs(v).map((d) => d.path));
  const months = new Set(v.monthly.keys());
  const stale: string[] = [];
  for (const col of ['drives', 'charges']) {
    const snap = await db.collection(`${base}/${col}`).where('source', '==', 'teslascope').select().get();
    for (const d of snap.docs) if (d.id.startsWith('ts_') && !planned.has(d.ref.path)) stale.push(d.ref.path);
  }
  // Only extra parts of months this import covers; other bundles belong to the live side.
  const bundles = await db.collection(`${base}/routeBundles`).select().get();
  for (const d of bundles.docs) {
    const m = /^(\d{4}-\d{2})_\d+$/.exec(d.id);
    if (m && months.has(m[1]!) && !planned.has(d.ref.path)) stale.push(d.ref.path);
  }
  return stale;
}

export async function pruneStale(db: Firestore, paths: string[]): Promise<void> {
  const writer = db.bulkWriter();
  for (const p of paths) void writer.delete(db.doc(p));
  await writer.close();
}

function canon(v: unknown): unknown {
  if (v instanceof Timestamp) return { $ts: v.toMillis() };
  if (v instanceof Date) return { $ts: v.getTime() };
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) o[k] = canon(x);
    }
    return o;
  }
  return v;
}
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

export interface VerifyResult {
  counts: Record<string, { expected: number; found: number }>;
  compared: number;
  mismatched: string[];
  missing: string[];
  vehicleProblems: string[];
}

/** Reads everything back: server-side counts per collection, then every document compared field by field. */
export async function verifyVehicle(db: Firestore, v: VehicleBuild): Promise<VerifyResult> {
  const base = `vehicles/${v.vin}`;
  const expected: Record<string, number> = { drives: v.drives.length, charges: v.charges.length, monthly: v.monthly.size, routeBundles: v.bundles.size };
  const counts: VerifyResult['counts'] = {};
  for (const col of Object.keys(expected)) {
    // Drives and charges are counted by source so that live documents do not disturb the check.
    const colRef = db.collection(`${base}/${col}`);
    const agg = await (col === 'drives' || col === 'charges' ? colRef.where('source', '==', 'teslascope') : colRef).count().get();
    counts[col] = { expected: expected[col]!, found: agg.data().count };
  }
  const planned = new Map(plannedDocs(v).map((d) => [d.path, d.data]));
  const mismatched: string[] = [];
  const seen = new Set<string>();
  for (const col of Object.keys(expected)) {
    const snap = await db.collection(`${base}/${col}`).get();
    for (const d of snap.docs) {
      const want = planned.get(d.ref.path);
      if (!want) continue;
      seen.add(d.ref.path);
      if (!same(want, d.data())) mismatched.push(`${col}/${d.id}`);
    }
  }
  const missing = [...planned.keys()].filter((p) => !seen.has(p)).map((p) => p.split('/').slice(2).join('/'));

  const vehicleProblems: string[] = [];
  const snap = await db.doc(base).get();
  const cur = snap.data();
  if (!cur) vehicleProblems.push('vehicle document missing');
  else {
    for (const [k, want] of Object.entries(v.fields)) if (!same(want, cur[k])) vehicleProblems.push(`field ${k} differs`);
    for (const k of ['linked', 'state', 'activity']) if (cur[k] === undefined) vehicleProblems.push(`field ${k} absent`);
  }
  return { counts, compared: seen.size, mismatched, missing, vehicleProblems };
}
