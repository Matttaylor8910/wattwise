/**
 * Firestore integration tests. They run only against the emulator:
 *
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm test
 *
 * (start one with `firebase emulators:start --only firestore --project demo-wattwise`).
 * Without FIRESTORE_EMULATOR_HOST the whole file is skipped. All data is synthetic.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claimAccess, loadMembers, membersCache } from '../src/access';
import { TESLA_TOKEN_URL } from '../src/config';
import { appConfigCache, db, placesCache } from '../src/firebase';
import { cleanupOauthStates, runHourly, runNightly } from '../src/jobs';
import { sendToUser, type PushSender } from '../src/notify/send';
import { invalidateRoster, processVehicle, refreshVehicle, runTick, syncRoster, type Runtime } from '../src/poller/run';
import { acquireLease, loadPollState } from '../src/poller/store';
import { syncTeslaBilling, type BilledSession, type BillingApi } from '../src/tesla/billing';
import type { DataResult, TeslaApi, VehicleSummary } from '../src/tesla/client';
import type { Transport } from '../src/tesla/http';
import { FirestoreTokens, NotLinkedError } from '../src/tesla/tokens';
import { DEFAULT_SETTINGS, type Connectivity, type Sample } from '../src/types';
import { UsageMeter } from '../src/usage';
import { FAKE_VIN, MIN, T0, asCached, driving, parked } from './fakeCar';

const enabled = !!process.env.FIRESTORE_EMULATOR_HOST;
const SOLD_VIN = 'TESTVIN0000000002';

async function wipe(fs: Firestore): Promise<void> {
  // Belt and braces: this must never run against a real project.
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('refusing to wipe: not an emulator');
  for (const col of await fs.listCollections()) await fs.recursiveDelete(col);
}

class FakeTesla implements TeslaApi {
  conn: Connectivity = 'online';
  car: Partial<Sample> = parked();
  calls = { list: 0, data: 0, cached: 0, wake: 0, state: 0 };
  constructor(
    private readonly meter: UsageMeter,
    private readonly clock: () => number,
  ) {}
  async listVehicles(): Promise<VehicleSummary[]> {
    this.calls.list++;
    this.meter.record('list', true);
    return [{ vin: FAKE_VIN, state: this.conn, name: 'Testcar' }];
  }
  async vehicleState(): Promise<Connectivity> {
    this.calls.state++;
    this.meter.record('list', true);
    return this.conn;
  }
  async vehicleData(): Promise<DataResult> {
    this.calls.data++;
    this.meter.record('data', true);
    if (this.conn !== 'online') return { kind: 'unavailable' };
    return { kind: 'ok', sample: { t: this.clock(), ...this.car, carType: 'cybertruck' } as Sample };
  }
  async vehicleDataCached(): Promise<DataResult> {
    this.calls.cached++;
    this.meter.record('cached', true);
    return { kind: 'ok', sample: asCached(this.car, this.clock()) };
  }
  async wake(): Promise<Connectivity> {
    this.calls.wake++;
    this.meter.record('wake', true);
    this.conn = 'online';
    return 'online';
  }
}

class FakeSender implements PushSender {
  sent: { endpoint: string; body: { title: string; body: string; tag: string; url: string } }[] = [];
  status = 201;
  async send(sub: { endpoint: string }, body: string): Promise<number> {
    if (this.status < 300) this.sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) });
    return this.status;
  }
}

describe.skipIf(!enabled)('with the Firestore emulator', () => {
  let fs: Firestore;
  let now = T0;
  let meter: UsageMeter;
  let tesla: FakeTesla;
  let sender: FakeSender;
  let rt: Runtime;

  const tick = async (minutes = 1): Promise<void> => {
    for (let i = 0; i < minutes; i++) {
      await runTick(rt);
      now += MIN;
    }
  };

  async function seedHousehold(): Promise<void> {
    await claimAccess(fs, 'owner', '+10000000000');
    await fs.doc('config/app').set({ timezone: 'America/Boise', homeRatePerKwh: 0.1, currency: 'USD' });
    await fs.collection('places').doc('home').set({ name: 'Home', lat: 10, lng: 20, radiusM: 150, isHome: true });
    await fs.collection('users/owner/pushSubscriptions').doc('s1').set({
      endpoint: 'https://push.invalid/s1', keys: { p256dh: 'k', auth: 'a' }, userAgent: 'test', createdAt: Timestamp.now(),
    });
    // An imported vehicle with history: totals and range100 must survive.
    await fs.doc(`vehicles/${FAKE_VIN}`).set({
      vin: FAKE_VIN, name: 'Testcar', model: 'cybertruck', linked: true, state: 'unknown', activity: 'unknown',
      totals: { driveCount: 100, distanceMi: 2500, chargeCount: 40, energyAddedKwh: 900, cost: 95, firstAt: Timestamp.fromMillis(T0 - 400 * 86_400_000), lastAt: Timestamp.fromMillis(T0 - 86_400_000) },
      range100: { firstMi: 320, firstMonth: '2024-05', latestMi: 310, latestMonth: '2025-05' },
    });
    await fs.doc(`vehicles/${SOLD_VIN}`).set({
      vin: SOLD_VIN, name: 'Old car', model: 'models', linked: true, sold: true, state: 'unknown', activity: 'unknown',
      totals: { driveCount: 5, distanceMi: 50, chargeCount: 1, energyAddedKwh: 10, cost: 1 }, range100: {},
    });
    await fs.doc('private/teslaAuth').set({ accessToken: 'a', refreshToken: 'r', expiresAt: Timestamp.fromMillis(now + 3600_000), scopes: [], linkedByUid: 'owner', linkedAt: Timestamp.now() });
    await syncRoster(fs, now);
  }

  beforeAll(() => {
    // Each test file gets its own emulator project so parallel files cannot wipe each other.
    process.env.GCLOUD_PROJECT = 'demo-wattwise-integration';
    fs = db();
  });

  beforeEach(async () => {
    await wipe(fs);
    now = T0;
    meter = new UsageMeter();
    tesla = new FakeTesla(meter, () => now);
    sender = new FakeSender();
    rt = { fs, tesla, meter, sender, now: () => now };
    membersCache.clear();
    appConfigCache.clear();
    placesCache.clear();
    invalidateRoster();
  });

  it('claimAccess: first caller owns, strangers are refused, listed members get in', async () => {
    expect(await claimAccess(fs, 'u1', '+10000000001')).toEqual({ allowed: true, role: 'owner' });
    expect(await claimAccess(fs, 'u1', '+10000000001')).toEqual({ allowed: true, role: 'owner' });
    expect(await claimAccess(fs, 'u2', '+10000000002')).toEqual({ allowed: false });
    expect((await fs.doc('users/u2').get()).exists).toBe(false);

    const user = (await fs.doc('users/u1').get()).data()!;
    expect(user.phone).toBe('+10000000001');
    expect(user.settings).toEqual(DEFAULT_SETTINGS);
    expect(user.createdAt).toBeInstanceOf(Timestamp);

    await fs.doc('config/access').update({ memberUids: ['u2'] });
    expect(await claimAccess(fs, 'u2', '+10000000002')).toEqual({ allowed: true, role: 'member' });
    expect((await fs.doc('config/access').get()).data()).toEqual({ ownerUid: 'u1', memberUids: ['u2'] });
    const { members, ownerUid } = await loadMembers(fs);
    expect(ownerUid).toBe('u1');
    expect(members.map((m) => m.uid).sort()).toEqual(['u1', 'u2']);
  });

  it('claimAccess: two first-time callers at once produce exactly one owner', async () => {
    const results = await Promise.all([claimAccess(fs, 'a', undefined), claimAccess(fs, 'b', undefined)]);
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    expect(results.filter((r) => !r.allowed)).toHaveLength(1);
  });

  it('claimAccess does not overwrite existing settings', async () => {
    await claimAccess(fs, 'u1', '+10000000001');
    await fs.doc('users/u1').update({ 'settings.budgetUsd': 2 });
    await claimAccess(fs, 'u1', '+10000000001');
    expect((await fs.doc('users/u1').get()).data()!.settings.budgetUsd).toBe(2);
  });

  it('roster: sold vehicles are never polled', async () => {
    await seedHousehold();
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([FAKE_VIN]);
    await tick(3);
    expect((await fs.doc(`private/poll_${SOLD_VIN}`).get()).exists).toBe(false);
    const sold = (await fs.doc(`vehicles/${SOLD_VIN}`).get()).data()!;
    expect(sold.live).toBeUndefined();
    expect(sold.state).toBe('unknown');
  });

  it('a vehicle marked sold while being polled is dropped at the next write', async () => {
    await seedHousehold();
    await tick(1);
    await fs.doc(`vehicles/${FAKE_VIN}`).update({ sold: true });
    tesla.car = parked({ batteryLevel: 55, locked: false });
    await tick(3);
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([]);
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.live.batteryLevel).toBe(70);
    const before = tesla.calls.data;
    await tick(5);
    expect(tesla.calls.data).toBe(before);
  });

  it('an asleep car costs no Firestore writes and no paid requests', async () => {
    await seedHousehold();
    tesla.conn = 'asleep';
    await tick(2);
    const v1 = await fs.doc(`vehicles/${FAKE_VIN}`).get();
    const p1 = await fs.doc(`private/poll_${FAKE_VIN}`).get();
    expect(v1.data()!.state).toBe('asleep');
    expect(v1.data()!.activity).toBe('asleep');
    await tick(20);
    const v2 = await fs.doc(`vehicles/${FAKE_VIN}`).get();
    const p2 = await fs.doc(`private/poll_${FAKE_VIN}`).get();
    expect(v2.updateTime!.isEqual(v1.updateTime!)).toBe(true);
    expect(p2.updateTime!.isEqual(p1.updateTime!)).toBe(true);
    expect(tesla.calls.data).toBe(0);
    expect(tesla.calls.cached).toBe(1); // one free snapshot on the first tick, so the dashboard is not empty
    expect(v2.data()!.live.batteryLevel).toBe(70);
    expect(tesla.calls.list).toBe(22);
    // free requests are batched, not written every minute
    expect((await fs.collection('usage').get()).size).toBe(0);
  });

  it('records a drive end to end: live state, drive doc, monthly, bundle, totals, usage', async () => {
    await seedHousehold();
    await fs.doc('users/owner').update({ 'settings.notifications.driveSummary': true });
    await tick(2); // parked at home
    let live = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
    expect(live.state).toBe('online');
    expect(live.activity).toBe('parked');
    expect(live.model).toBe('cybertruck');
    expect(live.live.batteryLevel).toBe(70);
    expect(live.live.lat).toBe(10);
    expect(live.live.pluggedIn).toBe(false);
    expect(live.live.updatedAt).toBeInstanceOf(Timestamp);
    expect(live.activitySince).toBeInstanceOf(Timestamp);

    tesla.car = parked({ userPresent: true, doorsOpen: true, locked: false });
    await tick(1);
    for (let i = 1; i <= 20; i++) {
      tesla.car = driving(i * 0.5);
      await tick(1);
      if (i === 10) {
        live = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
        expect(live.activity).toBe('driving');
        expect(live.live.speedMph).toBe(30);
        expect(live.live.shiftState).toBe('D');
      }
    }
    tesla.car = parked({ odometerMi: 1010, lng: 20 + 10 / 68, batteryLevel: 67, ratedRangeMi: 198 });
    await tick(5);

    const drives = await fs.collection(`vehicles/${FAKE_VIN}/drives`).get();
    expect(drives.size).toBe(1);
    const d = drives.docs[0]!.data();
    expect(drives.docs[0]!.id).toBe(String(Math.floor(d.startAt.toMillis() / 1000)));
    expect(d.startAt).toBeInstanceOf(Timestamp);
    expect(d.endAt).toBeInstanceOf(Timestamp);
    expect(d.distanceMi).toBe(10);
    expect(d.source).toBe('live');
    expect(d.startPlace).toBe('Home');
    expect(d.month).toBe('2025-06');
    expect(d.polyline.length).toBeGreaterThan(4);
    expect(d.series.t.length).toBeGreaterThan(15);
    expect(d.startBattery).toBe(70);
    expect(d.endBattery).toBe(67);

    const monthly = (await fs.doc(`vehicles/${FAKE_VIN}/monthly/2025-06`).get()).data()!;
    expect(monthly).toMatchObject({ month: '2025-06', year: 2025, driveCount: 1, distanceMi: 10, chargeCount: 0, ratedMiUsed: 12, range100Samples: 0 });
    expect(monthly.ac).toEqual({ count: 0, kwh: 0, cost: 0 });

    const bundle = (await fs.doc(`vehicles/${FAKE_VIN}/routeBundles/2025-06`).get()).data()!;
    expect(bundle.month).toBe('2025-06');
    expect(bundle.routes).toHaveLength(1);
    expect(bundle.routes[0]).toMatchObject({ id: drives.docs[0]!.id, mi: 10 });
    expect(typeof bundle.routes[0].p).toBe('string');

    const v = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
    expect(v.totals.driveCount).toBe(101); // imported 100 + 1
    expect(v.totals.distanceMi).toBe(2510);
    expect(v.totals.chargeCount).toBe(40);
    expect(v.totals.firstAt.toMillis()).toBe(T0 - 400 * 86_400_000); // untouched
    expect(v.totals.lastAt.toMillis()).toBe(d.endAt.toMillis());
    expect(v.range100).toEqual({ firstMi: 320, firstMonth: '2024-05', latestMi: 310, latestMonth: '2025-05' });
    expect(v.activity).toBe('parked');
    expect(v.live.odometerMi).toBe(1010);

    const usage = (await fs.doc('usage/2025-06').get()).data()!;
    expect(usage.teslaDataRequests).toBe(tesla.calls.data);
    expect(usage.teslaDataRequests).toBeGreaterThanOrEqual(22);
    expect(usage.estTeslaUsd).toBeCloseTo(tesla.calls.data * 0.002, 6);
    expect(usage.days['2025-06-10'].data).toBe(tesla.calls.data);
    expect(usage.throttled).toBe(false);
    expect(usage.month).toBe('2025-06');

    // the opted-in drive summary went out and was logged
    const pushes = sender.sent.filter((p) => p.body.url.startsWith('/drives/'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.body.url).toBe(`/drives/${FAKE_VIN}/${drives.docs[0]!.id}`);
    const history = await fs.collection('users/owner/notifications').get();
    expect(history.docs.map((x) => x.data().type)).toContain('driveSummary');
    expect(history.docs[0]!.data().sentAt).toBeInstanceOf(Timestamp);
  });

  it('records a charge with cost from the home rate and notifies once', async () => {
    await seedHousehold();
    await tick(2);
    for (let i = 0; i < 60; i++) {
      tesla.car = parked({ chargingState: 'Charging', chargerPowerKw: 11, energyAddedKwh: Math.round(i * 0.18 * 100) / 100, batteryLevel: 60 + Math.floor(i / 3), ratedRangeMi: 180 + i });
      await tick(1);
    }
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.activity).toBe('charging');
    tesla.car = parked({ chargingState: 'Complete', energyAddedKwh: 10.8, batteryLevel: 80, ratedRangeMi: 240 });
    await tick(3);

    const charges = await fs.collection(`vehicles/${FAKE_VIN}/charges`).get();
    expect(charges.size).toBe(1);
    const c = charges.docs[0]!.data();
    expect(c).toMatchObject({ type: 'ac', energyAddedKwh: 10.8, startBattery: 60, endBattery: 80, cost: 1.08, costSource: 'rate', currency: 'USD', place: 'Home', source: 'live' });
    expect(c.series.t.length).toBeGreaterThan(5);

    const monthly = (await fs.doc(`vehicles/${FAKE_VIN}/monthly/2025-06`).get()).data()!;
    expect(monthly).toMatchObject({ chargeCount: 1, energyAddedKwh: 10.8, cost: 1.08, range100Mi: 300, range100Samples: 1 });
    expect(monthly.ac).toEqual({ count: 1, kwh: 10.8, cost: 1.08 });

    const v = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
    expect(v.totals.chargeCount).toBe(41);
    expect(v.totals.energyAddedKwh).toBeCloseTo(910.8, 6);
    expect(v.totals.cost).toBeCloseTo(96.08, 6);
    expect(v.range100).toEqual({ firstMi: 320, firstMonth: '2024-05', latestMi: 300, latestMonth: '2025-06' });

    const done = sender.sent.filter((p) => p.body.title === 'Testcar finished charging');
    expect(done).toHaveLength(1);
    expect(done[0]!.body.body).toContain('$1.08');
    // far fewer paid requests than minutes
    expect(tesla.calls.data).toBeLessThan(15);
    await tick(10);
    expect(sender.sent.filter((p) => p.body.title === 'Testcar finished charging')).toHaveLength(1);
  });

  it('lease: a second process cannot sample the same vehicle at the same time', async () => {
    await seedHousehold();
    const { state } = await loadPollState(fs, FAKE_VIN, now);
    expect(await acquireLease(fs, state, 'other-process', now)).toBe(true);
    const out = await processVehicle(rt, FAKE_VIN, 'online', { throttle: 0 });
    expect(out.note).toBe('leased');
    expect(tesla.calls.data).toBe(0);
    // once the lease expires the vehicle is processed again
    now += 2 * MIN;
    const later = await processVehicle(rt, FAKE_VIN, 'online', { throttle: 0 });
    expect(later.sampled).toBe(true);
    expect(tesla.calls.data).toBe(1);
  });

  it('two overlapping ticks apply a sample once', async () => {
    await seedHousehold();
    const [a, b] = await Promise.all([
      processVehicle(rt, FAKE_VIN, 'online', { throttle: 0 }),
      processVehicle(rt, FAKE_VIN, 'online', { throttle: 0 }),
    ]);
    expect([a.committed, b.committed].filter(Boolean)).toHaveLength(1);
    const { state } = await loadPollState(fs, FAKE_VIN, now);
    expect(state.rev).toBe(1);
    expect(state.leaseUntil).toBeUndefined();
  });

  it('refreshVehicle: forces a sample; wakes only when asked', async () => {
    await seedHousehold();
    await tick(8);
    const before = tesla.calls.data;
    expect(await refreshVehicle(rt, FAKE_VIN, false)).toEqual({ ok: true, state: 'online' });
    expect(tesla.calls.data).toBe(before + 1);

    tesla.conn = 'asleep';
    now += MIN;
    expect(await refreshVehicle(rt, FAKE_VIN, false)).toEqual({ ok: true, state: 'asleep' });
    expect(tesla.calls.wake).toBe(0);
    expect(tesla.calls.data).toBe(before + 1);
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.state).toBe('asleep');

    now += MIN;
    expect(await refreshVehicle(rt, FAKE_VIN, true)).toEqual({ ok: true, state: 'online' });
    expect(tesla.calls.wake).toBe(1);
    expect(tesla.calls.data).toBe(before + 2);
    const usage = (await fs.doc('usage/2025-06').get()).data()!;
    expect(usage.teslaWakes).toBe(1);
    expect(usage.days['2025-06-10'].wakes).toBe(1);
  });

  it('usage meter: paid requests are written at once and the throttle flag follows spend', async () => {
    const m = new UsageMeter();
    for (let i = 0; i < 100; i++) m.record('data', true);
    m.record('data', false); // a 5xx is not billed
    m.record('wake', true);
    m.record('list', true);
    m.record('cached', true);
    await m.flush(fs, T0, 'UTC');
    let u = (await fs.doc('usage/2025-06').get()).data()!;
    expect(u).toMatchObject({ teslaDataRequests: 100, teslaWakes: 1, teslaCommands: 0, teslaListRequests: 2, throttled: false, creditUsd: 10 });
    expect(u.estTeslaUsd).toBeCloseTo(0.22, 9);
    expect(u.days['2025-06-10']).toEqual({ data: 100, wakes: 1, list: 2 });

    // a burst that puts the month far ahead of pace
    for (let i = 0; i < 3000; i++) m.record('data', true);
    await m.flush(fs, T0, 'UTC');
    u = (await fs.doc('usage/2025-06').get()).data()!;
    expect(u.teslaDataRequests).toBe(3100);
    expect(u.throttled).toBe(true);
    expect(await m.level(fs, T0, 'UTC')).toBe(1);
    // a fresh instance picks the spend up from the document
    expect(await new UsageMeter().level(fs, T0, 'UTC')).toBe(1);
  });

  it('token manager: concurrent callers trigger exactly one refresh, and the rotated token is stored', async () => {
    await fs.doc('private/teslaAuth').set({ accessToken: 'old', refreshToken: 'r1', expiresAt: Timestamp.fromMillis(T0 - 1000), scopes: ['openid'], linkedByUid: 'owner', linkedAt: Timestamp.now() });
    let refreshes = 0;
    const transport: Transport = async (req) => {
      expect(req.url).toBe(TESLA_TOKEN_URL);
      expect(req.form!.refresh_token).toBe('r1');
      refreshes++;
      await new Promise((r) => setTimeout(r, 50));
      return { status: 200, body: { access_token: 'new', refresh_token: 'r2', expires_in: 28800 } };
    };
    const a = new FirestoreTokens(fs, () => 'client', transport, () => T0);
    const b = new FirestoreTokens(fs, () => 'client', transport, () => T0);
    const got = await Promise.all([a.getAccessToken(), b.getAccessToken(), a.getAccessToken()]);
    expect(got).toEqual(['new', 'new', 'new']);
    expect(refreshes).toBe(1);
    const stored = (await fs.doc('private/teslaAuth').get()).data()!;
    expect(stored.accessToken).toBe('new');
    expect(stored.refreshToken).toBe('r2');
    expect(stored.expiresAt.toMillis()).toBe(T0 + 28_800_000);
    expect(stored.linkedByUid).toBe('owner');
    // cached now: no further reads of Tesla
    await a.getAccessToken();
    expect(refreshes).toBe(1);
  });

  it('token manager: a rejected token forces a refresh; a dead grant is flagged for relink', async () => {
    await fs.doc('private/teslaAuth').set({ accessToken: 'tok', refreshToken: 'r1', expiresAt: Timestamp.fromMillis(T0 + 3600_000), scopes: [] });
    let dead = false;
    const transport: Transport = async () => (dead ? { status: 401, body: { error: 'login_required' } } : { status: 200, body: { access_token: 'tok2', refresh_token: 'r2', expires_in: 100 } });
    const t = new FirestoreTokens(fs, () => 'client', transport, () => T0);
    expect(await t.getAccessToken()).toBe('tok');
    expect(await t.getAccessToken('tok')).toBe('tok2');
    dead = true;
    await expect(t.getAccessToken('tok2')).rejects.toBeInstanceOf(NotLinkedError);
    expect((await fs.doc('private/teslaAuth').get()).data()!.invalid).toBe(true);
    await expect(t.getAccessToken()).rejects.toMatchObject({ needsRelink: true });
    await fs.doc('private/teslaAuth').delete();
    await expect(t.getAccessToken()).rejects.toMatchObject({ needsRelink: false });
  });

  it('push: delivers to every subscription, prunes dead ones, logs history', async () => {
    await claimAccess(fs, 'owner', undefined);
    const subs = fs.collection('users/owner/pushSubscriptions');
    await subs.doc('good').set({ endpoint: 'https://push.invalid/good', keys: { p256dh: 'k', auth: 'a' } });
    await subs.doc('gone').set({ endpoint: 'https://push.invalid/gone', keys: { p256dh: 'k', auth: 'a' } });
    await subs.doc('junk').set({ endpoint: 42 });
    const picky: PushSender = { send: async (sub) => (sub.endpoint.endsWith('gone') ? 410 : 201) };
    const sent = await sendToUser(fs, picky, 'owner', 'test', { title: 't', body: 'b', tag: 'x', url: '/settings' }, undefined, T0);
    expect(sent).toBe(1);
    const left = await subs.get();
    expect(left.docs.map((d) => d.id)).toEqual(['good']);
    expect(left.docs[0]!.data().lastSuccessAt.toMillis()).toBe(T0);
    const history = await fs.collection('users/owner/notifications').get();
    expect(history.docs[0]!.data()).toMatchObject({ type: 'test', title: 't', body: 'b', url: '/settings' });
  });

  it('hourly: plug-in reminder once a day at the chosen hour, never for a sold vehicle', async () => {
    await seedHousehold();
    const low = { batteryLevel: 22, ratedRangeMi: 66, pluggedIn: false, lat: 10, lng: 20, updatedAt: Timestamp.now() };
    await fs.doc(`vehicles/${FAKE_VIN}`).update({ live: low, activity: 'parked' });
    await fs.doc(`vehicles/${SOLD_VIN}`).update({ live: low, activity: 'parked' });
    const ninePm = Date.UTC(2025, 5, 11, 3, 0); // 21:00 MDT on the 10th
    await runHourly(fs, sender, ninePm - 3600_000);
    expect(sender.sent).toHaveLength(0);
    await runHourly(fs, sender, ninePm);
    expect(sender.sent.map((p) => p.body.title)).toEqual(['Plug in Testcar']);
    await runHourly(fs, sender, ninePm + 60_000);
    expect(sender.sent).toHaveLength(1);
    await runHourly(fs, sender, ninePm + 24 * 3600_000);
    expect(sender.sent).toHaveLength(2);
  });

  it('hourly: weekly summary on Sunday evening covers the week and skips sold vehicles', async () => {
    await seedHousehold();
    const sunday = Date.UTC(2025, 5, 16, 0, 0); // Sunday 18:00 MDT
    const day = 86_400_000;
    await fs.collection(`vehicles/${FAKE_VIN}/drives`).doc('1').set({ startAt: Timestamp.fromMillis(sunday - 2 * day), distanceMi: 30.5 });
    await fs.collection(`vehicles/${FAKE_VIN}/drives`).doc('2').set({ startAt: Timestamp.fromMillis(sunday - 3 * day), distanceMi: 12 });
    await fs.collection(`vehicles/${FAKE_VIN}/drives`).doc('old').set({ startAt: Timestamp.fromMillis(sunday - 9 * day), distanceMi: 500 });
    await fs.collection(`vehicles/${FAKE_VIN}/charges`).doc('1').set({ startAt: Timestamp.fromMillis(sunday - day), energyAddedKwh: 40, cost: 4 });
    await fs.collection(`vehicles/${SOLD_VIN}/drives`).doc('1').set({ startAt: Timestamp.fromMillis(sunday - day), distanceMi: 999 });
    await runHourly(fs, sender, sunday);
    const weekly = sender.sent.filter((p) => p.body.tag === 'weekly-summary');
    expect(weekly).toHaveLength(1);
    expect(weekly[0]!.body.body).toBe('42.5 mi over 2 drives · 40 kWh added in 1 charge · $4.00 charging cost.');
    await runHourly(fs, sender, sunday + 60_000);
    expect(sender.sent.filter((p) => p.body.tag === 'weekly-summary')).toHaveLength(1);
  });

  it('hourly: cost alerts and an expired link are each announced once', async () => {
    await seedHousehold();
    const t = Date.UTC(2025, 5, 20, 18, 0);
    await fs.doc('usage/2025-06').set({ month: '2025-06', estTeslaUsd: 11.2, throttled: true });
    await runHourly(fs, sender, t);
    expect(sender.sent.map((p) => p.body.title)).toEqual(['Polling slowed to protect your budget']);
    await fs.doc('usage/2025-06').update({ estTeslaUsd: 14.5 });
    await runHourly(fs, sender, t + 3600_000);
    expect(sender.sent.map((p) => p.body.title)).toEqual(['Polling slowed to protect your budget', 'Running cost passed your budget']);
    expect(sender.sent[1]!.body.body).toContain('$4.50 beyond the $10.00 credit');
    await runHourly(fs, sender, t + 2 * 3600_000);
    expect(sender.sent).toHaveLength(2);

    await fs.doc('private/teslaAuth').update({ invalid: true, invalidAt: Timestamp.fromMillis(t) });
    await runHourly(fs, sender, t + 3 * 3600_000);
    await runHourly(fs, sender, t + 4 * 3600_000);
    expect(sender.sent.filter((p) => p.body.title === 'Tesla link expired')).toHaveLength(1);
    // and an expired link empties the roster
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([]);
  });

  it('hourly: expired OAuth states are removed, fresh ones kept', async () => {
    await fs.doc('private/oauthState_old').set({ uid: 'u', redirectUri: 'x', createdAt: Timestamp.fromMillis(T0 - 11 * MIN) });
    await fs.doc('private/oauthState_new').set({ uid: 'u', redirectUri: 'x', createdAt: Timestamp.fromMillis(T0 - MIN) });
    await fs.doc('private/teslaAuth').set({ accessToken: 'keep' });
    expect(await cleanupOauthStates(fs, T0)).toBe(1);
    expect((await fs.doc('private/oauthState_old').get()).exists).toBe(false);
    expect((await fs.doc('private/oauthState_new').get()).exists).toBe(true);
    expect((await fs.doc('private/teslaAuth').get()).exists).toBe(true);
  });

  it('live history: the day document is written on a change and then every 20 minutes, not every tick', async () => {
    await seedHousehold();
    tesla.car = parked({ softwareVersion: '2025.20.3' });
    await tick(3);
    const ref = fs.doc(`vehicles/${FAKE_VIN}/daily/2025-06-10`);
    const d1 = await ref.get();
    expect(d1.exists).toBe(true);
    // Written when the state first became known; the open interval has no length yet.
    expect(d1.data()!.states).toEqual([]);
    expect(d1.data()!.samples.length).toBeGreaterThanOrEqual(1);
    expect(d1.data()!.samples[0]).toMatchObject({ soc: 70 });
    await tick(10);
    expect((await ref.get()).updateTime!.isEqual(d1.updateTime!)).toBe(true);
    await tick(15);
    const d3 = await ref.get();
    expect(d3.updateTime!.isEqual(d1.updateTime!)).toBe(false);
    expect(d3.data()!.states[0]).toMatchObject({ s: 'online', from: 540 });
    expect(d3.data()!.onlineMin).toBeGreaterThanOrEqual(20);
    expect(d3.data()!.paidRequests).toBeGreaterThan(0);
    expect((await fs.collection(`vehicles/${FAKE_VIN}/daily`).get()).size).toBe(1);

    const sw = await fs.collection(`vehicles/${FAKE_VIN}/software`).get();
    expect(sw.docs.map((d) => d.id)).toEqual(['2025.20.3']);
    expect(sw.docs[0]!.data().version).toBe('2025.20.3');
    expect(sw.docs[0]!.data().firstSeenAt.toMillis()).toBe(T0);

    tesla.car = parked({ softwareVersion: '2025.26.1' });
    await refreshVehicle(rt, FAKE_VIN, false);
    const after = await fs.collection(`vehicles/${FAKE_VIN}/software`).get();
    expect(after.docs.map((d) => d.id).sort()).toEqual(['2025.20.3', '2025.26.1']);
    expect(after.docs.find((d) => d.id === '2025.20.3')!.data().firstSeenAt.toMillis()).toBe(T0);
  });

  it('live history: an asleep car writes its day at most hourly', async () => {
    await seedHousehold();
    tesla.conn = 'asleep';
    await tick(2);
    const ref = fs.doc(`vehicles/${FAKE_VIN}/daily/2025-06-10`);
    const d1 = await ref.get();
    expect(d1.data()!.states).toEqual([]);
    await tick(55);
    expect((await ref.get()).updateTime!.isEqual(d1.updateTime!)).toBe(true);
    await tick(10);
    const d2 = await ref.get();
    expect(d2.updateTime!.isEqual(d1.updateTime!)).toBe(false);
    expect(d2.data()!.states).toEqual([{ s: 'asleep', from: 540, to: 600 }]);
    expect(d2.data()!.asleepMin).toBe(60);
    expect(d2.data()!.paidRequests).toBe(0);
  });

  class FakeBilling implements BillingApi {
    calls = 0;
    constructor(public sessions: BilledSession[]) {}
    async chargingHistory(pageNo: number): Promise<{ sessions: BilledSession[]; rows: number }> {
      this.calls++;
      return pageNo === 1 ? { sessions: this.sessions, rows: this.sessions.length } : { sessions: [], rows: 0 };
    }
  }

  async function seedCharges(): Promise<void> {
    const at = (daysAgo: number): number => T0 - daysAgo * 86_400_000;
    const charge = (startAt: number, o: Record<string, unknown>): Record<string, unknown> => ({
      startAt: Timestamp.fromMillis(startAt), endAt: Timestamp.fromMillis(startAt + 30 * MIN), durationS: 1800,
      day: '2025-06-08', month: '2025-06', year: 2025, type: 'dc', energyAddedKwh: 46, startBattery: 20, endBattery: 70,
      startRangeMi: 60, endRangeMi: 210, lat: 11, lng: 21, source: 'live', ...o,
    });
    const col = fs.collection(`vehicles/${FAKE_VIN}/charges`);
    await col.doc('rated').set(charge(at(2), { cost: 4.6, currency: 'USD', costSource: 'rate' }));
    await col.doc('manual').set(charge(at(4), { cost: 20, currency: 'USD', costSource: 'manual' }));
    await col.doc('home').set(charge(at(1), { type: 'ac', cost: 1.1, costSource: 'rate', place: 'Home' }));
    await fs.doc(`vehicles/${FAKE_VIN}/monthly/2025-06`).set({ month: '2025-06', cost: 25.7, ac: { cost: 1.1, kwh: 11 }, dc: { cost: 24.6, kwh: 92 }, distanceMi: 300 });
  }

  it('tesla billing: a matched fast charge takes the billed total and the aggregates move by the difference', async () => {
    await seedHousehold();
    await seedCharges();
    const session = (id: string, daysAgo: number, total: number): BilledSession => ({
      id, vin: FAKE_VIN, startS: (T0 - daysAgo * 86_400_000) / 1000 - 180, stopS: (T0 - daysAgo * 86_400_000) / 1000 + 1700, total, currency: 'USD', site: 'Testville, ID', kwh: 48.2,
    });
    const api = new FakeBilling([session('s-home', 1, 9), session('s-rated', 2, 18.4), session('s-manual', 4, 17), session('s-none', 9, 5), { ...session('s-old', 60, 5) }, { ...session('s-other', 2, 99), vin: SOLD_VIN }]);
    const r1 = await syncTeslaBilling(fs, api, T0);
    expect(r1).toEqual({ sessions: 5, changed: [FAKE_VIN], updated: 1 });

    const col = fs.collection(`vehicles/${FAKE_VIN}/charges`);
    expect((await col.doc('rated').get()).data()).toMatchObject({ cost: 18.4, costSource: 'tesla', teslaSessionId: 's-rated', billedKwh: 48.2, place: 'Testville, ID', energyAddedKwh: 46 });
    expect((await col.doc('manual').get()).data()).toMatchObject({ cost: 20, costSource: 'manual' });
    expect((await col.doc('manual').get()).data()!.teslaSessionId).toBeUndefined();
    expect((await col.doc('home').get()).data()).toMatchObject({ cost: 1.1, costSource: 'rate', place: 'Home' }); // AC is never matched
    const month = (await fs.doc(`vehicles/${FAKE_VIN}/monthly/2025-06`).get()).data()!;
    expect(month).toMatchObject({ cost: 39.5, ac: { cost: 1.1, kwh: 11 }, dc: { cost: 38.4, kwh: 92 }, distanceMi: 300 });
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.totals).toMatchObject({ cost: 108.8, driveCount: 100, energyAddedKwh: 900 });

    // The next night finds nothing to do and writes nothing.
    const before = await col.doc('rated').get();
    expect(await syncTeslaBilling(fs, api, T0 + 86_400_000)).toMatchObject({ changed: [], updated: 0 });
    expect((await col.doc('rated').get()).updateTime!.isEqual(before.updateTime!)).toBe(true);
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.totals.cost).toBe(108.8);
  });

  it('nightly: insights are computed at 03:00 for the linked car only, and not again until something changes', async () => {
    await seedHousehold();
    await seedCharges();
    const drives = fs.collection(`vehicles/${FAKE_VIN}/drives`);
    for (let i = 0; i < 6; i++) {
      const startAt = T0 - (6 - i) * 86_400_000;
      await drives.doc(String(startAt / 1000)).set({
        startAt: Timestamp.fromMillis(startAt), endAt: Timestamp.fromMillis(startAt + 30 * MIN), durationS: 1800, distanceMi: 20,
        day: `2025-06-0${4 + i}`, month: '2025-06', year: 2025, startBattery: 80, endBattery: 72, startRangeMi: 240, endRangeMi: 216,
        startOdometerMi: 1000 + i * 20, endOdometerMi: 1020 + i * 20, avgSpeedMph: 40, maxSpeedMph: 60, outsideTempC: 18,
        startLat: 10, startLng: 20, endLat: 10.2, endLng: 20, source: 'live',
        series: { t: [0, 600, 1200, 1800], speed: [0, 45, 50, 0], battery: [80, 77, 74, 72], power: [0, 20, 22, 0] },
      });
    }
    await fs.collection(`vehicles/${SOLD_VIN}/drives`).doc('1').set({ startAt: Timestamp.fromMillis(T0 - 86_400_000), endAt: Timestamp.fromMillis(T0), day: '2025-06-09', distanceMi: 9 });
    const three = Date.UTC(2025, 5, 11, 9, 5); // 03:05 in Boise
    await fs.doc(`vehicles/${FAKE_VIN}`).update({ 'totals.driveCount': 6, 'totals.chargeCount': 3, 'totals.lastAt': Timestamp.fromMillis(T0 - 86_400_000 + 30 * MIN) });

    await runNightly(fs, three - 3600_000, 'America/Boise'); // 02:05: not yet
    expect((await fs.collection(`vehicles/${FAKE_VIN}/stats`).get()).size).toBe(0);

    const api = new FakeBilling([{ id: 's-rated', vin: FAKE_VIN, startS: (T0 - 2 * 86_400_000) / 1000, stopS: (T0 - 2 * 86_400_000) / 1000 + 1800, total: 18.4, currency: 'USD' }]);
    await runNightly(fs, three, 'America/Boise', api);
    const stats = await fs.collection(`vehicles/${FAKE_VIN}/stats`).get();
    expect(stats.docs.map((d) => d.id).sort()).toEqual(['drain', 'lifetime', 'trips', 'year_2025']);
    const life = stats.docs.find((d) => d.id === 'lifetime')!;
    expect(life.data()).toMatchObject({ v: 1, scope: 'lifetime', totals: { driveCount: 6, distanceMi: 120, chargeCount: 3 } });
    expect(life.data().computedAt.toMillis()).toBe(three);
    expect(life.data().totals.cost).toBeCloseTo(18.4 + 20 + 1.1, 2); // the bill applied just before
    expect(life.data().patterns.driveStarts).toHaveLength(168);
    expect((await fs.collection(`vehicles/${SOLD_VIN}/stats`).get()).size).toBe(0);

    await runNightly(fs, three + 86_400_000, 'America/Boise', api);
    expect((await fs.doc(`vehicles/${FAKE_VIN}/stats/lifetime`).get()).updateTime!.isEqual(life.updateTime!)).toBe(true);

    await drives.doc('later').set({ startAt: Timestamp.fromMillis(three + 3600_000), endAt: Timestamp.fromMillis(three + 5400_000), day: '2025-06-11', distanceMi: 12 });
    await fs.doc(`vehicles/${FAKE_VIN}`).update({ 'totals.driveCount': 7, 'totals.lastAt': Timestamp.fromMillis(three + 5400_000) });
    await runNightly(fs, three + 2 * 86_400_000, 'America/Boise', api);
    expect((await fs.doc(`vehicles/${FAKE_VIN}/stats/lifetime`).get()).data()!.totals.driveCount).toBe(7);
  });
});
