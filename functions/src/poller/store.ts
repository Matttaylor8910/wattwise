/**
 * Firestore side of the poller: the per-vehicle lease and the single
 * transaction that saves a tick (poll state, vehicle doc, finished drives and
 * charges, monthly aggregates, route bundles, totals).
 *
 * Everything is keyed on `rev`: a commit only applies if the poll state is
 * still the revision the tick started from, so an overlapping tick or a
 * manual refresh can never apply the same samples twice. Drive and charge
 * ids are their start time, and aggregates are only touched when the record
 * did not exist yet, which makes a replay harmless.
 */
import { FieldValue, Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { LIMITS, POLL_STATE_VERSION } from '../config';
import { toLive } from '../tesla/normalize';
import type { BuiltCharge, BuiltDrive, DailyDoc, PollState, VehicleModel } from '../types';
import type { SoftwareSeen } from './history';
import { newPollState } from './machine';
import {
  addChargeToMonthly,
  addDriveToMonthly,
  bundleId,
  fitsInBundle,
  normalizeMonthly,
  type MonthlyDoc,
  type RouteEntry,
} from './records';

export const pollRef = (fs: Firestore, vin: string): DocumentReference => fs.doc(`private/poll_${vin}`);
export const ROSTER_DOC = 'private/poller';

export async function loadPollState(fs: Firestore, vin: string, now: number): Promise<{ state: PollState; exists: boolean }> {
  const snap = await pollRef(fs, vin).get();
  const d = snap.data() as PollState | undefined;
  if (!snap.exists || !d || d.v !== POLL_STATE_VERSION) return { state: newPollState(vin, now), exists: false };
  d.marks ??= {};
  return { state: d, exists: true };
}

/** Take the lease before spending money. False when another process got there first. */
export async function acquireLease(fs: Firestore, base: PollState, me: string, now: number): Promise<boolean> {
  const ref = pollRef(fs, base.vin);
  return fs.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.data() as PollState | undefined;
    const lease = { leaseUntil: now + LIMITS.leaseS * 1000, leaseBy: me };
    if (!snap.exists || !cur || cur.v !== POLL_STATE_VERSION) {
      tx.set(ref, { ...base, ...lease });
      return true;
    }
    if (cur.rev !== base.rev) return false;
    if ((cur.leaseUntil ?? 0) > now && cur.leaseBy !== me) return false;
    tx.update(ref, lease);
    return true;
  });
}

export interface Identity {
  name?: string;
  model?: VehicleModel;
  trim?: string;
  color?: string;
}

export interface CommitArgs {
  me: string;
  baseRev: number;
  now: number;
  state: PollState;
  publish: boolean;
  identity?: Identity;
  drives: readonly BuiltDrive[];
  charges: readonly BuiltCharge[];
  /** Live history: day documents to overwrite, and a software version sighting. */
  daily?: readonly DailyDoc[];
  software?: SoftwareSeen;
}

export interface CommitResult {
  outcome: 'ok' | 'conflict' | 'sold';
  /** Records that were new (not replays); only these should be announced. */
  newDrives: BuiltDrive[];
  newCharges: BuiltCharge[];
}

const ts = (ms: number): Timestamp => Timestamp.fromMillis(ms);

/** Tesla versions look like 2025.44.25.1; anything that cannot be a document id is replaced. */
export const softwareDocId = (version: string): string => version.replace(/[/\s]+/g, '_').slice(0, 100) || 'unknown';

/** Day documents are complete snapshots: a plain overwrite, safe to repeat. */
export async function writeDaily(fs: Firestore, vin: string, docs: readonly DailyDoc[]): Promise<void> {
  for (const d of docs) await fs.doc(`vehicles/${vin}/daily/${d.day}`).set(d);
}

export async function commitTick(fs: Firestore, a: CommitArgs): Promise<CommitResult> {
  const vin = a.state.vin;
  const pRef = pollRef(fs, vin);
  const vRef = fs.doc(`vehicles/${vin}`);

  return fs.runTransaction(async (tx) => {
    // ------------------------------------------------------------- reads
    const pollSnap = await tx.get(pRef);
    const cur = pollSnap.data() as PollState | undefined;
    if (pollSnap.exists && cur && cur.v === POLL_STATE_VERSION) {
      if (cur.rev !== a.baseRev) return { outcome: 'conflict', newDrives: [], newCharges: [] };
      if ((cur.leaseUntil ?? 0) > a.now && cur.leaseBy !== a.me) return { outcome: 'conflict', newDrives: [], newCharges: [] };
    }

    const touchVehicle = a.publish || a.identity !== undefined || a.drives.length > 0 || a.charges.length > 0;
    const vSnap = touchVehicle ? await tx.get(vRef) : undefined;
    const vData = vSnap?.data();
    if (vData?.sold === true) return { outcome: 'sold', newDrives: [], newCharges: [] };

    const newDrives: BuiltDrive[] = [];
    for (const d of a.drives) {
      const snap = await tx.get(vRef.collection('drives').doc(d.id));
      if (!snap.exists) newDrives.push(d);
    }
    const newCharges: BuiltCharge[] = [];
    for (const c of a.charges) {
      const snap = await tx.get(vRef.collection('charges').doc(c.id));
      if (!snap.exists) newCharges.push(c);
    }

    const swRef = a.software ? vRef.collection('software').doc(softwareDocId(a.software.version)) : undefined;
    const swKnown = swRef && a.software?.changed ? (await tx.get(swRef)).exists : true;

    const monthly = new Map<string, MonthlyDoc>();
    for (const month of new Set([...newDrives.map((d) => d.doc.month), ...newCharges.map((c) => c.doc.month)])) {
      const snap = await tx.get(vRef.collection('monthly').doc(month));
      monthly.set(month, normalizeMonthly(snap.data() as Partial<MonthlyDoc> | undefined, month));
    }

    // Route bundles: find, per month, the last part with room.
    const bundles = new Map<string, { month: string; routes: RouteEntry[]; dirty: boolean }>();
    const openPart = new Map<string, number>();
    for (const d of newDrives) {
      if (!d.bundlePolyline) continue;
      const entry: RouteEntry = { id: d.id, p: d.bundlePolyline, mi: d.doc.distanceMi };
      const month = d.doc.month;
      for (let part = openPart.get(month) ?? 1; part <= 50; part++) {
        const id = bundleId(month, part);
        let b = bundles.get(id);
        if (!b) {
          const snap = await tx.get(vRef.collection('routeBundles').doc(id));
          const routes = snap.data()?.routes;
          b = { month, routes: Array.isArray(routes) ? (routes as RouteEntry[]) : [], dirty: false };
          bundles.set(id, b);
        }
        if (b.routes.some((r) => r.id === entry.id)) break;
        if (b.routes.length === 0 || fitsInBundle(b.routes, entry)) {
          b.routes.push(entry);
          b.dirty = true;
          openPart.set(month, part);
          break;
        }
      }
    }

    // ------------------------------------------------------------ writes
    const { leaseUntil: _l, leaseBy: _b, ...rest } = a.state;
    tx.set(pRef, { ...rest, rev: a.baseRev + 1 });

    for (const d of newDrives) {
      tx.set(vRef.collection('drives').doc(d.id), { ...d.doc, startAt: ts(d.doc.startAt), endAt: ts(d.doc.endAt) });
      monthly.set(d.doc.month, addDriveToMonthly(monthly.get(d.doc.month)!, d));
    }
    let latestRange100: { mi: number; month: string } | undefined;
    for (const c of newCharges) {
      tx.set(vRef.collection('charges').doc(c.id), { ...c.doc, startAt: ts(c.doc.startAt), endAt: ts(c.doc.endAt) });
      const m = addChargeToMonthly(monthly.get(c.doc.month)!, c);
      monthly.set(c.doc.month, m);
      if (c.range100 !== undefined && m.range100Mi !== undefined) latestRange100 = { mi: m.range100Mi, month: c.doc.month };
    }
    for (const [month, m] of monthly) tx.set(vRef.collection('monthly').doc(month), m, { merge: true });
    for (const d of a.daily ?? []) tx.set(vRef.collection('daily').doc(d.day), d);
    if (swRef && a.software) {
      const sw = a.software;
      tx.set(
        swRef,
        { version: sw.version, lastSeenAt: ts(sw.seenAt), ...(swKnown ? {} : { firstSeenAt: ts(sw.seenAt) }) },
        { merge: true },
      );
      if (sw.changed && sw.previous) {
        tx.set(vRef.collection('software').doc(softwareDocId(sw.previous)), { version: sw.previous, lastSeenAt: ts(sw.seenAt) }, { merge: true });
      }
    }
    for (const [id, b] of bundles) {
      if (!b.dirty) continue;
      tx.set(vRef.collection('routeBundles').doc(id), { month: b.month, year: Number(b.month.slice(0, 4)), routes: b.routes });
    }

    if (touchVehicle) {
      const upd: Record<string, unknown> = {};
      if (a.publish) {
        upd.state = a.state.conn;
        upd.activity = a.state.activity;
        upd.activitySince = ts(a.state.activitySince);
        const live = a.state.known ? toLive(a.state.known) : undefined;
        if (live) upd.live = { ...live, updatedAt: ts(a.now) };
      }
      if (a.identity) {
        for (const [k, v] of Object.entries(a.identity)) if (v !== undefined) upd[k] = v;
      }
      const miles = newDrives.reduce((sum, d) => sum + d.doc.distanceMi, 0);
      const kwh = newCharges.reduce((sum, c) => sum + c.doc.energyAddedKwh, 0);
      const cost = newCharges.reduce((sum, c) => sum + (c.doc.cost ?? 0), 0);
      const ends = [...newDrives.map((d) => d.doc.endAt), ...newCharges.map((c) => c.doc.endAt)];
      const starts = [...newDrives.map((d) => d.doc.startAt), ...newCharges.map((c) => c.doc.startAt)];
      const exists = vSnap?.exists === true;
      if (exists) {
        if (newDrives.length > 0) {
          upd['totals.driveCount'] = FieldValue.increment(newDrives.length);
          upd['totals.distanceMi'] = FieldValue.increment(miles);
        }
        if (newCharges.length > 0) {
          upd['totals.chargeCount'] = FieldValue.increment(newCharges.length);
          upd['totals.energyAddedKwh'] = FieldValue.increment(kwh);
          if (cost > 0) upd['totals.cost'] = FieldValue.increment(cost);
        }
        if (ends.length > 0) {
          const prevLast = vData?.totals?.lastAt instanceof Timestamp ? vData.totals.lastAt.toMillis() : 0;
          upd['totals.lastAt'] = ts(Math.max(prevLast, ...ends));
          if (!(vData?.totals?.firstAt instanceof Timestamp)) upd['totals.firstAt'] = ts(Math.min(...starts));
        }
        if (latestRange100) {
          upd['range100.latestMi'] = latestRange100.mi;
          upd['range100.latestMonth'] = latestRange100.month;
          if (typeof vData?.range100?.firstMi !== 'number') {
            upd['range100.firstMi'] = latestRange100.mi;
            upd['range100.firstMonth'] = latestRange100.month;
          }
        }
        if (Object.keys(upd).length > 0) tx.update(vRef, upd);
      } else {
        // Should not happen (teslaExchange creates the document), but never lose a record over it.
        const { live, state, activity, activitySince, ...ident } = upd;
        tx.set(vRef, {
          vin,
          name: 'Tesla',
          model: 'unknown',
          linked: true,
          state: state ?? a.state.conn,
          activity: activity ?? a.state.activity,
          ...(activitySince ? { activitySince } : {}),
          ...(live ? { live } : {}),
          ...ident,
          totals: {
            driveCount: newDrives.length,
            distanceMi: miles,
            chargeCount: newCharges.length,
            energyAddedKwh: kwh,
            cost,
            ...(ends.length > 0 ? { firstAt: ts(Math.min(...starts)), lastAt: ts(Math.max(...ends)) } : {}),
          },
          range100: latestRange100
            ? { firstMi: latestRange100.mi, firstMonth: latestRange100.month, latestMi: latestRange100.mi, latestMonth: latestRange100.month }
            : {},
        });
      }
    }
    return { outcome: 'ok', newDrives, newCharges };
  });
}
