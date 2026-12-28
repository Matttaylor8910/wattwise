/**
 * Orchestration: one scheduler tick over every polled vehicle, and the manual
 * refresh. All decisions live in machine.ts; this file only wires Tesla,
 * Firestore, the usage meter and notifications together.
 */
import { randomUUID } from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { membersCache } from '../access';
import { BUDGET } from '../config';
import { appConfigCache, placesCache } from '../firebase';
import { evaluateVehicle, hasPendingConditions } from '../notify/engine';
import { sendAll, type PushSender } from '../notify/send';
import { TeslaApiError, type TeslaApi } from '../tesla/client';
import { modelFrom } from '../tesla/normalize';
import { NotLinkedError } from '../tesla/tokens';
import type { BuiltCharge, BuiltDrive, Connectivity, DailyDoc, PollState } from '../types';
import type { UsageMeter } from '../usage';
import { vinTail } from '../util/units';
import { tickVehicle, type ThrottleLevel, type TickResult } from './machine';
import { dailyDoc, flushDue, minuteOfDay } from './history';
import { buildCharge, buildDrive } from './records';
import { ROSTER_DOC, acquireLease, commitTick, loadPollState, writeDaily, type Identity } from './store';

export interface Runtime {
  fs: Firestore;
  tesla: TeslaApi;
  meter: UsageMeter;
  sender: PushSender;
  now: () => number;
}

const INSTANCE = randomUUID();
const ROSTER_TTL_MS = 10 * 60_000;

let roster: { vins: string[]; at: number } | undefined;
let pausedUntil = 0;
/** When each vehicle's day document was last written by this instance. */
const dailyFlushedAt = new Map<string, number>();

export function invalidateRoster(): void {
  roster = undefined;
  pausedUntil = 0;
  dailyFlushedAt.clear();
}

/** VINs to poll: linked, not sold. Maintained by teslaExchange / teslaUnlink / the hourly job. */
async function loadRoster(fs: Firestore, now: number): Promise<string[]> {
  // An empty roster is re-read every minute so a fresh link starts polling at once.
  if (roster && now - roster.at < (roster.vins.length > 0 ? ROSTER_TTL_MS : 55_000)) return roster.vins;
  const snap = await fs.doc(ROSTER_DOC).get();
  const vins = snap.data()?.vins;
  roster = { vins: Array.isArray(vins) ? vins.filter((v): v is string => typeof v === 'string') : [], at: now };
  return roster.vins;
}

/**
 * Rebuild the roster from vehicles/* (linked and not sold). Returns the VINs.
 * A sold vehicle is never polled, woken or notified about.
 */
export async function syncRoster(fs: Firestore, now: number): Promise<string[]> {
  const [vehicles, auth, current] = await Promise.all([
    fs.collection('vehicles').where('linked', '==', true).get(),
    fs.doc('private/teslaAuth').get(),
    fs.doc(ROSTER_DOC).get(),
  ]);
  const linked = auth.exists && auth.data()?.invalid !== true;
  const vins = linked
    ? vehicles.docs.filter((d) => d.data().sold !== true).map((d) => d.id).sort()
    : [];
  const before = current.data()?.vins;
  if (!Array.isArray(before) || before.join(',') !== vins.join(',')) {
    await fs.doc(ROSTER_DOC).set({ vins, updatedAt: Timestamp.fromMillis(now) }, { merge: true });
  }
  roster = { vins, at: now };
  return vins;
}

export interface VehicleOutcome {
  conn: Connectivity;
  sampled: boolean;
  committed: boolean;
  note?: string;
}

function identityOf(state: PollState): { identity?: Identity; sig?: string } {
  const k = state.known;
  if (!k) return {};
  const identity: Identity = {
    name: k.name,
    model: k.carType ? modelFrom(k.carType, state.vin) : undefined,
    trim: k.trim,
    color: k.color,
  };
  const sig = [identity.name ?? '', identity.model ?? '', identity.trim ?? '', identity.color ?? ''].join('|');
  if (sig === '|||' || sig === state.identSig) return {};
  return { identity, sig };
}

/** One vehicle, one tick: decide, sample if due, save, notify. */
export async function processVehicle(
  rt: Runtime,
  vin: string,
  conn: Connectivity,
  opts: { throttle: ThrottleLevel; force?: boolean; woke?: boolean },
): Promise<VehicleOutcome> {
  const { fs } = rt;
  const now = rt.now();
  const tz = (await appConfigCache.get(now)).timezone;
  const { state: base } = await loadPollState(fs, vin, now);
  if ((base.leaseUntil ?? 0) > now && base.leaseBy !== INSTANCE) {
    return { conn, sampled: false, committed: false, note: 'leased' };
  }

  let leased = false;
  const result: TickResult = await tickVehicle(
    base,
    {
      probe: () => rt.tesla.vehicleDataCached(vin, rt.now()),
      sample: async () => {
        if (!leased) {
          if (!(await acquireLease(fs, base, INSTANCE, rt.now()))) {
            return { kind: 'error', status: 0, message: 'lease lost' };
          }
          leased = true;
        }
        return rt.tesla.vehicleData(vin, rt.now());
      },
    },
    { now, conn, throttle: opts.throttle, force: opts.force, history: { tz }, woke: opts.woke },
  );
  if (result.note === 'error 0' && !leased) {
    // Another process holds this vehicle: drop this tick's view entirely.
    return { conn, sampled: false, committed: false, note: 'lease lost' };
  }

  const state = result.state;
  // Worth knowing on day one: these decide how drive starts are detected and what the month costs.
  if (state.probeUnsupportedUntil !== undefined && base.probeUnsupportedUntil === undefined) {
    logger.warn('vehicle_data_cached is not available for this vehicle: using paid polling windows only', { vin: vinTail(vin) });
  }
  if (state.probeDistrustUntil !== undefined && state.probeDistrustUntil !== base.probeDistrustUntil) {
    logger.warn('a drive started without the cached snapshot showing it: not relying on it for a week', { vin: vinTail(vin) });
  }
  // Live history: a day that just ended, plus today's document when its state changed or it is due.
  const hist = result.history;
  const daily: DailyDoc[] = [];
  if (hist?.closed) daily.push(hist.closed);
  if (state.hist && flushDue(state.hist, dailyFlushedAt.get(vin), now, hist?.transition === true || hist?.closed !== undefined)) {
    daily.push(dailyDoc(state.hist, minuteOfDay(now, tz)));
  }
  /** The periodic rewrite on a tick with nothing else to save: one small write, no transaction. */
  const flushOnly = async (): Promise<void> => {
    if (daily.length === 0) return;
    try {
      await writeDaily(fs, vin, daily);
      dailyFlushedAt.set(vin, now);
    } catch (err) {
      logger.warn('daily history write failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
    }
  };

  const pending = hasPendingConditions(state);
  if (!result.changed && !leased && result.effects.length === 0 && !pending) {
    await flushOnly();
    return { conn, sampled: false, committed: false, note: result.note };
  }

  // Finished records and notifications need the household config; only load it when there is something to do.
  let drives: BuiltDrive[] = [];
  let charges: BuiltCharge[] = [];
  const [config, places, household] = await Promise.all([appConfigCache.get(now), placesCache.get(now), membersCache.get(now)]);
  const ctx = { timezone: config.timezone, places, homeRatePerKwh: config.homeRatePerKwh };
  for (const e of result.effects) {
    if (e.kind === 'drive') drives.push(buildDrive(e.draft, ctx));
    else if (e.kind === 'charge') charges.push(buildCharge(e.draft, ctx));
  }
  // Two records can only share an id if they started in the same second.
  drives = drives.filter((d, i) => drives.findIndex((o) => o.id === d.id) === i);
  charges = charges.filter((c, i) => charges.findIndex((o) => o.id === c.id) === i);

  const marksBefore = JSON.stringify(state.marks);
  const outgoing = evaluateVehicle(
    {
      vin,
      name: state.known?.name ?? 'Your Tesla',
      now,
      timezone: config.timezone,
      state,
      prevKnown: base.known,
      places,
      effects: result.effects,
      drives,
      charges,
    },
    household.members,
  );
  const marksChanged = JSON.stringify(state.marks) !== marksBefore;

  const { identity, sig } = identityOf(state);
  if (sig !== undefined) state.identSig = sig;

  if (!result.changed && !leased && !marksChanged && identity === undefined) {
    await flushOnly();
    return { conn, sampled: false, committed: false, note: result.note };
  }

  const commit = await commitTick(fs, {
    me: INSTANCE,
    baseRev: base.rev,
    now,
    state,
    publish: result.publish,
    identity,
    drives,
    charges,
    daily,
    software: hist?.software,
  });
  if (commit.outcome === 'ok' && daily.length > 0) dailyFlushedAt.set(vin, now);
  if (commit.outcome === 'sold') {
    logger.info('vehicle is marked sold: dropping it from the roster', { vin: vinTail(vin) });
    await syncRoster(fs, now);
    return { conn, sampled: result.sampled, committed: false, note: 'sold' };
  }
  if (commit.outcome === 'conflict') {
    logger.warn('poll state changed underneath this tick: skipped', { vin: vinTail(vin) });
    return { conn, sampled: result.sampled, committed: false, note: 'conflict' };
  }

  for (const d of commit.newDrives) {
    logger.info('drive recorded', { vin: vinTail(vin), id: d.id, mi: d.doc.distanceMi, s: d.doc.durationS, partial: d.doc.partial === true });
  }
  for (const c of commit.newCharges) {
    logger.info('charge recorded', { vin: vinTail(vin), id: c.id, kwh: c.doc.energyAddedKwh, type: c.doc.type, end: c.endReason });
  }
  if (outgoing.length > 0) await sendAll(fs, rt.sender, outgoing, now);
  return { conn, sampled: result.sampled, committed: true, note: result.note };
}

/** The scheduled tick. Never throws because of one vehicle. */
export async function runTick(rt: Runtime): Promise<void> {
  const now = rt.now();
  if (now < pausedUntil) return;
  const vins = await loadRoster(rt.fs, now);
  if (vins.length === 0) return;

  let list;
  try {
    list = await rt.tesla.listVehicles();
  } catch (err) {
    if (err instanceof NotLinkedError) {
      logger.warn('Tesla is not linked or the link expired: pausing the poller', { relink: err.needsRelink });
      pausedUntil = now + ROSTER_TTL_MS;
      roster = undefined;
      return;
    }
    if (err instanceof TeslaApiError && err.status === 429) {
      pausedUntil = now + Math.min(Math.max(err.retryAfterS ?? 120, 60), 900) * 1000;
      logger.warn('vehicle list rate limited', { retryAfterS: err.retryAfterS });
      return;
    }
    logger.warn('vehicle list failed', { error: err instanceof Error ? err.message : String(err) });
    return;
  }

  const config = await appConfigCache.get(now);
  const throttle = await rt.meter.level(rt.fs, now, config.timezone);
  const byVin = new Map(list.map((v) => [v.vin, v]));

  for (const vin of vins) {
    try {
      // A VIN missing from the list (sold, removed from the account) is left alone.
      const conn = byVin.get(vin)?.state ?? 'unknown';
      const out = await processVehicle(rt, vin, conn, { throttle });
      if (out.note && out.note !== 'min gap') logger.debug('tick note', { vin: vinTail(vin), note: out.note });
    } catch (err) {
      if (err instanceof NotLinkedError) {
        pausedUntil = now + ROSTER_TTL_MS;
        roster = undefined;
        return;
      }
      logger.error('vehicle tick failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
    }
  }

  try {
    await rt.meter.flush(rt.fs, rt.now(), config.timezone);
  } catch (err) {
    logger.warn('usage flush failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Manual refresh from the app. With `wake`, sends a (billed) wake and waits
 * up to about 30 seconds for the car to come online.
 */
export async function refreshVehicle(rt: Runtime, vin: string, wake: boolean): Promise<{ ok: boolean; state: string }> {
  const config = await appConfigCache.get(rt.now());
  const tz = config.timezone;
  const spend = await rt.meter.spendUsd(rt.fs, rt.now(), tz);
  const allowPaid = spend < BUDGET.manualHardCapUsd;
  const throttle = await rt.meter.level(rt.fs, rt.now(), tz);

  let conn = await rt.tesla.vehicleState(vin);
  let woke = false;
  if (conn !== 'online' && wake && allowPaid) {
    woke = true;
    try {
      conn = await rt.tesla.wake(vin);
    } catch (err) {
      logger.warn('wake failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
    }
    const deadline = rt.now() + 30_000;
    while (conn !== 'online' && rt.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      conn = await rt.tesla.vehicleState(vin);
    }
  }

  let ok = false;
  try {
    const out = await processVehicle(rt, vin, conn, { throttle, force: allowPaid, woke });
    ok = conn === 'online' ? out.sampled : out.note !== 'conflict';
  } finally {
    await rt.meter.flush(rt.fs, rt.now(), tz, true).catch(() => undefined);
  }
  return { ok, state: conn };
}
