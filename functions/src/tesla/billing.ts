/**
 * Tesla's own charging bills (Supercharger sessions) as the cost of the
 * matching fast charges. Once a day the recent pages of the Fleet API charging
 * history are read with the stored user token and matched to recorded DC
 * charges; a match gets `costSource: 'tesla'`, and the month's and the
 * vehicle's cost totals move by the difference.
 *
 * A cost someone entered by hand (`costSource: 'manual'`) is never touched.
 * The poller cannot undo any of this: it only ever creates a charge document,
 * it never rewrites one.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { round, vinTail } from '../util/units';

/** Same windows as the one-time backfill in scripts/import/src/costs.ts. */
export const BILLING = {
  /** A billed session and a recorded charge are the same when they start this close together. */
  matchWindowS: 25 * 60,
  /** Otherwise their time spans must overlap, give or take this (a charge noticed late starts late). */
  overlapSlackS: 10 * 60,
  /** How far back the daily sync looks. Bills can settle days after the session. */
  lookbackDays: 45,
  pageSize: 50,
  maxPages: 5,
} as const;

export interface BilledSession {
  id: string;
  vin: string;
  startS: number;
  stopS: number;
  /** Sum of every fee's `totalDue` (charging plus idle or parking fees). */
  total: number;
  currency: string;
  site?: string;
  /** Energy Tesla billed for, when the charging fee is per kWh. */
  kwh?: number;
}

export interface BillingApi {
  /** One page of GET /api/1/dx/charging/history, newest first. Page numbers start at 1. */
  chargingHistory(pageNo: number, pageSize: number): Promise<{ sessions: BilledSession[]; rows: number; total?: number }>;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** Tolerant parse of a charging-history response body. Rows without a VIN or a start time are dropped. */
export function parseChargingHistory(body: unknown): { sessions: BilledSession[]; rows: number; total?: number } {
  const b = obj(body);
  const rows = Array.isArray(b?.data) ? (b.data as unknown[]) : [];
  const sessions: BilledSession[] = [];
  for (const raw of rows) {
    const r = obj(raw);
    if (!r || typeof r.vin !== 'string') continue;
    const start = Date.parse(String(r.chargeStartDateTime));
    if (!Number.isFinite(start)) continue;
    const stop = Date.parse(String(r.chargeStopDateTime));
    const fees = (Array.isArray(r.fees) ? r.fees : []).map(obj).filter((f): f is Record<string, unknown> => f !== undefined);
    const energy = fees.find((f) => f.feeType === 'CHARGING' && String(f.uom).toLowerCase() === 'kwh');
    const kwh = energy ? Number(energy.usageBase) : NaN;
    const currency = fees.map((f) => f.currencyCode).find((c): c is string => typeof c === 'string' && c !== '');
    const session: BilledSession = {
      id: String(r.sessionId ?? ''),
      vin: r.vin,
      startS: start / 1000,
      stopS: (Number.isFinite(stop) && stop >= start ? stop : start) / 1000,
      total: round(fees.reduce((sum, f) => sum + (Number(f.totalDue) || 0), 0), 2),
      currency: currency ?? 'USD',
    };
    if (typeof r.siteLocationName === 'string' && r.siteLocationName) session.site = r.siteLocationName;
    if (Number.isFinite(kwh) && kwh > 0) session.kwh = kwh;
    sessions.push(session);
  }
  const total = Number(b?.totalResults);
  return { sessions, rows: rows.length, total: Number.isFinite(total) ? total : undefined };
}

/** The parts of a charge document the matcher and the planner read. */
export interface BillableCharge {
  id: string;
  startS: number;
  endS: number;
  type: 'ac' | 'dc';
  month: string;
  cost?: number;
  costSource?: string;
  teslaSessionId?: string;
  place?: string;
}

/**
 * Each billed session takes the nearest unclaimed fast charge that started
 * within the window; the ones left over take a fast charge whose time span
 * overlaps theirs. Returns charge id -> session.
 */
export function matchSessions(sessions: readonly BilledSession[], charges: readonly BillableCharge[]): Map<string, BilledSession> {
  const dc = charges.filter((c) => c.type === 'dc');
  const matched = new Map<string, BilledSession>();
  const left: BilledSession[] = [];
  for (const s of [...sessions].sort((a, b) => a.startS - b.startS)) {
    let best: BillableCharge | undefined;
    let bestGap: number = BILLING.matchWindowS;
    for (const c of dc) {
      const gap = Math.abs(c.startS - s.startS);
      if (gap <= bestGap && !matched.has(c.id)) {
        best = c;
        bestGap = gap;
      }
    }
    if (best) matched.set(best.id, s);
    else left.push(s);
  }
  for (const s of left) {
    const c = dc
      .filter((x) => !matched.has(x.id) && x.startS <= s.stopS + BILLING.overlapSlackS && x.endS >= s.startS - BILLING.overlapSlackS)
      .sort((x, y) => Math.abs(x.startS - s.startS) - Math.abs(y.startS - s.startS))[0];
    if (c) matched.set(c.id, s);
  }
  return matched;
}

export interface CostUpdate {
  id: string;
  month: string;
  type: 'ac' | 'dc';
  /** Fields to set on the charge document. */
  data: { cost: number; currency: string; costSource: 'tesla'; teslaSessionId: string; billedKwh?: number; place?: string };
  /** New cost minus the cost the aggregates already include. */
  delta: number;
}

/** What to write for one matched charge, or undefined when it is already right or is not ours to change. */
export function planCostUpdate(c: BillableCharge, s: BilledSession): CostUpdate | undefined {
  if (c.costSource === 'manual') return undefined;
  const old = typeof c.cost === 'number' && Number.isFinite(c.cost) ? c.cost : 0;
  if (c.costSource === 'tesla' && c.teslaSessionId === s.id && old === s.total) return undefined;
  const data: CostUpdate['data'] = { cost: s.total, currency: s.currency, costSource: 'tesla', teslaSessionId: s.id };
  if (s.kwh !== undefined) data.billedKwh = s.kwh;
  if (s.site && !c.place) data.place = s.site;
  return { id: c.id, month: c.month, type: c.type, data, delta: round(s.total - old, 2) };
}

function toBillable(id: string, d: FirebaseFirestore.DocumentData): BillableCharge | undefined {
  if (!(d.startAt instanceof Timestamp)) return undefined;
  const startS = d.startAt.toMillis() / 1000;
  return {
    id,
    startS,
    endS: d.endAt instanceof Timestamp ? d.endAt.toMillis() / 1000 : startS,
    type: d.type === 'dc' ? 'dc' : 'ac',
    month: typeof d.month === 'string' ? d.month : '',
    cost: typeof d.cost === 'number' ? d.cost : undefined,
    costSource: typeof d.costSource === 'string' ? d.costSource : undefined,
    teslaSessionId: typeof d.teslaSessionId === 'string' ? d.teslaSessionId : undefined,
    place: typeof d.place === 'string' && d.place ? d.place : undefined,
  };
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Apply one vehicle's updates in a single transaction: the charges are read
 * again inside it, so a cost set by hand in the meantime still wins and a
 * retry cannot count a difference twice.
 */
async function applyUpdates(fs: Firestore, vin: string, matches: ReadonlyMap<string, BilledSession>): Promise<number> {
  const vRef = fs.doc(`vehicles/${vin}`);
  return fs.runTransaction(async (tx) => {
    const updates: CostUpdate[] = [];
    for (const [id, session] of matches) {
      const snap = await tx.get(vRef.collection('charges').doc(id));
      const c = snap.exists ? toBillable(id, snap.data()!) : undefined;
      const u = c ? planCostUpdate(c, session) : undefined;
      if (u) updates.push(u);
    }
    if (updates.length === 0) return 0;
    const months = new Map<string, FirebaseFirestore.DocumentData | undefined>();
    for (const month of new Set(updates.map((u) => u.month).filter((m) => m !== ''))) {
      months.set(month, (await tx.get(vRef.collection('monthly').doc(month))).data());
    }
    const vehicle = (await tx.get(vRef)).data();

    let total = 0;
    for (const u of updates) {
      tx.update(vRef.collection('charges').doc(u.id), u.data);
      total += u.delta;
    }
    for (const [month, cur] of months) {
      if (!cur) continue; // no aggregate to adjust
      const mine = updates.filter((u) => u.month === month);
      const delta = (type: 'ac' | 'dc'): number => mine.filter((u) => u.type === type).reduce((sum, u) => sum + u.delta, 0);
      tx.update(vRef.collection('monthly').doc(month), {
        cost: round(n(cur.cost) + delta('ac') + delta('dc'), 2),
        'ac.cost': round(n(cur.ac?.cost) + delta('ac'), 2),
        'dc.cost': round(n(cur.dc?.cost) + delta('dc'), 2),
      });
    }
    if (vehicle) tx.update(vRef, { 'totals.cost': round(n(vehicle.totals?.cost) + total, 2) });
    return updates.length;
  });
}

export interface BillingSyncResult {
  sessions: number;
  /** VINs whose charges changed, so their insights need recomputing. */
  changed: string[];
  updated: number;
}

/** The daily sync. Throws only when Tesla cannot be read at all; one vehicle's failure does not stop the others. */
export async function syncTeslaBilling(
  fs: Firestore,
  api: BillingApi,
  now: number,
  log: (message: string, data: Record<string, unknown>) => void = () => undefined,
): Promise<BillingSyncResult> {
  const cutoffS = now / 1000 - BILLING.lookbackDays * 86_400;
  const sessions: BilledSession[] = [];
  for (let page = 1; page <= BILLING.maxPages; page++) {
    const res = await api.chargingHistory(page, BILLING.pageSize);
    sessions.push(...res.sessions.filter((s) => s.startS >= cutoffS));
    // Newest first: a page with nothing recent on it means the rest is older still.
    if (res.rows < BILLING.pageSize || !res.sessions.some((s) => s.startS >= cutoffS)) break;
  }
  const result: BillingSyncResult = { sessions: sessions.length, changed: [], updated: 0 };
  if (sessions.length === 0) return result;

  const vehicles = await fs.collection('vehicles').where('linked', '==', true).get();
  for (const v of vehicles.docs) {
    if (v.data().sold === true) continue;
    const mine = sessions.filter((s) => s.vin === v.id);
    if (mine.length === 0) continue;
    try {
      const since = Timestamp.fromMillis((cutoffS - 86_400) * 1000);
      const snap = await v.ref
        .collection('charges')
        .where('startAt', '>=', since)
        .select('startAt', 'endAt', 'type', 'month', 'cost', 'costSource', 'teslaSessionId', 'place')
        .get();
      const charges = snap.docs.map((d) => toBillable(d.id, d.data())).filter((c): c is BillableCharge => c !== undefined);
      const matches = matchSessions(mine, charges);
      const byId = new Map(charges.map((c) => [c.id, c]));
      // Skip the transaction on the usual day, when every match is already recorded.
      const pending = new Map([...matches].filter(([id, s]) => planCostUpdate(byId.get(id)!, s) !== undefined));
      const updated = pending.size > 0 ? await applyUpdates(fs, v.id, pending) : 0;
      if (updated > 0) {
        result.changed.push(v.id);
        result.updated += updated;
      }
      log('tesla billing', { vin: vinTail(v.id), sessions: mine.length, matched: matches.size, updated });
    } catch (err) {
      log('tesla billing failed', { vin: vinTail(v.id), error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
