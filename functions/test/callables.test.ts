/**
 * The callables end to end against the Firestore emulator, with Tesla's HTTP
 * API replaced by a stub. Skipped without FIRESTORE_EMULATOR_HOST (see
 * integration.test.ts). Client id, secret and tokens are placeholders.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_REDIRECT_URIS, COMMANDS, PARTNER_DOMAIN, TESLA_TOKEN_URL } from '../src/config';
import { appConfigCache, db } from '../src/firebase';
import { membersCache } from '../src/access';
import * as functions from '../src/index';
import { invalidateRoster } from '../src/poller/run';
import { FAKE_VIN } from './fakeCar';

const enabled = !!process.env.FIRESTORE_EMULATOR_HOST;
const SOLD_VIN = 'TESTVIN0000000002';
const GONE_VIN = 'TESTVIN0000000003';

process.env.TESLA_CLIENT_ID = 'test-client-id';
process.env.TESLA_CLIENT_SECRET = 'test-client-secret';
process.env.VAPID_PRIVATE_KEY = 'test-vapid-key';

type Callable = { run: (req: unknown) => Promise<unknown> };

interface Call {
  url: string;
  method: string;
  body: string;
  auth: string | null;
}

describe.skipIf(!enabled)('callables', () => {
  let fs: Firestore;
  let fx: Record<string, Callable>;
  let calls: Call[] = [];
  let partnerKnown = false;
  let teslaVehicles: Record<string, unknown>[] = [];
  let tokenStatus = 200;
  let keyPaired = true;

  const as = (uid: string | null, data: unknown = {}) => ({
    data,
    auth: uid ? { uid, token: { phone_number: '+10000000001' } } : undefined,
    rawRequest: {},
  });
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  beforeAll(() => {
    process.env.GCLOUD_PROJECT = 'demo-wattwise-callables';
    fs = db();
    fx = functions as unknown as Record<string, Callable>;
  });

  beforeEach(async () => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('refusing to wipe: not an emulator');
    for (const col of await fs.listCollections()) await fs.recursiveDelete(col);
    membersCache.clear();
    appConfigCache.clear();
    invalidateRoster();
    calls = [];
    partnerKnown = false;
    tokenStatus = 200;
    keyPaired = true;
    teslaVehicles = [
      { id: 11, id_s: '11', vin: FAKE_VIN, display_name: 'Testcar', state: 'asleep' },
    ];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '', auth: headers.get('authorization') });
      if (url === TESLA_TOKEN_URL) {
        const form = new URLSearchParams(String(init?.body));
        if (form.get('grant_type') === 'client_credentials') return json(200, { access_token: 'partner-token', expires_in: 28800 });
        if (tokenStatus !== 200) return json(tokenStatus, { error: 'invalid_auth_code' });
        return json(200, { access_token: 'user-access', refresh_token: 'user-refresh', expires_in: 28800, scope: 'openid offline_access vehicle_device_data vehicle_location' });
      }
      if (url.includes('/partner_accounts/public_key')) {
        return partnerKnown ? json(200, { response: { public_key: '04aabbccdd11223344' } }) : json(404, { error: 'not found' });
      }
      if (url.endsWith('/api/1/partner_accounts')) {
        partnerKnown = true;
        return json(200, { response: { domain: PARTNER_DOMAIN } });
      }
      if (url.endsWith('/api/1/vehicles')) return json(200, { response: teslaVehicles, count: teslaVehicles.length });
      if (url.endsWith('/api/1/vehicles/fleet_status')) {
        return json(200, { response: { key_paired_vins: keyPaired ? [FAKE_VIN] : [], unpaired_vins: keyPaired ? [] : [FAKE_VIN], vehicle_info: { [FAKE_VIN]: { vehicle_command_protocol_required: true } } } });
      }
      if (url.endsWith(`/api/1/vehicles/${FAKE_VIN}`)) return json(200, { response: teslaVehicles[0] });
      if (url.startsWith('http://metadata.google.internal/')) return new Response('google-id-token');
      if (url.startsWith(COMMANDS.proxyUrl)) {
        return new Response(JSON.stringify({ response: { result: true, reason: '' } }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Tesla-Requests': '2' } });
      }
      return json(404, {});
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function owner(): Promise<void> {
    expect(await fx.claimAccess!.run(as('owner'))).toEqual({ allowed: true, role: 'owner' });
  }

  it('claimAccess creates the user with the phone from the token; everything else needs membership', async () => {
    await expect(fx.claimAccess!.run(as(null))).rejects.toMatchObject({ code: 'unauthenticated' });
    await owner();
    expect((await fs.doc('users/owner').get()).data()!.phone).toBe('+10000000001');
    expect(await fx.claimAccess!.run(as('stranger'))).toEqual({ allowed: false });

    for (const name of ['teslaAuthUrl', 'teslaExchange', 'teslaStatus', 'teslaUnlink', 'refreshVehicle', 'sendTestPush', 'vehicleCommand', 'commandStatus']) {
      await expect(fx[name]!.run(as('stranger', { redirectUri: ALLOWED_REDIRECT_URIS[0], code: 'c', state: 's', vin: FAKE_VIN })), name).rejects.toMatchObject({ code: 'permission-denied' });
      await expect(fx[name]!.run(as(null)), name).rejects.toMatchObject({ code: 'unauthenticated' });
    }
    expect(calls).toHaveLength(0); // no stranger ever reaches Tesla
  });

  it('teslaAuthUrl only accepts the two redirect URIs and stores a state', async () => {
    await owner();
    await expect(fx.teslaAuthUrl!.run(as('owner', { redirectUri: 'https://evil.invalid/cb' }))).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(fx.teslaAuthUrl!.run(as('owner', {}))).rejects.toMatchObject({ code: 'invalid-argument' });
    for (const redirectUri of ALLOWED_REDIRECT_URIS) {
      const { url } = (await fx.teslaAuthUrl!.run(as('owner', { redirectUri }))) as { url: string };
      const u = new URL(url);
      expect(u.searchParams.get('client_id')).toBe('test-client-id');
      expect(u.searchParams.get('redirect_uri')).toBe(redirectUri);
      const state = u.searchParams.get('state')!;
      const saved = (await fs.doc(`private/oauthState_${state}`).get()).data()!;
      expect(saved.uid).toBe('owner');
      expect(saved.redirectUri).toBe(redirectUri);
      expect(saved.createdAt).toBeInstanceOf(Timestamp);
    }
  });

  async function link(): Promise<{ ok: true; vehicles: { vin: string; name: string }[] }> {
    const { url } = (await fx.teslaAuthUrl!.run(as('owner', { redirectUri: ALLOWED_REDIRECT_URIS[0] }))) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    return (await fx.teslaExchange!.run(as('owner', { code: 'auth-code', state }))) as { ok: true; vehicles: { vin: string; name: string }[] };
  }

  it('teslaExchange links the account, registers the partner domain and upserts vehicles', async () => {
    await owner();
    // imported history, a sold car and a car that has left the account
    await fs.doc(`vehicles/${FAKE_VIN}`).set({
      vin: FAKE_VIN, name: 'Imported name', model: 'unknown', linked: false, state: 'unknown', activity: 'unknown',
      totals: { driveCount: 100, distanceMi: 2500, chargeCount: 40, energyAddedKwh: 900, cost: 95 },
      range100: { firstMi: 320, firstMonth: '2024-05' },
    });
    await fs.doc(`vehicles/${SOLD_VIN}`).set({ vin: SOLD_VIN, name: 'Old car', model: 'models', linked: false, sold: true, state: 'unknown', activity: 'unknown', totals: { driveCount: 5 }, range100: {} });
    await fs.doc(`vehicles/${GONE_VIN}`).set({ vin: GONE_VIN, name: 'Gone', model: 'model3', linked: true, state: 'asleep', activity: 'asleep', totals: {}, range100: {} });

    const out = await link();
    expect(out).toEqual({ ok: true, vehicles: [{ vin: FAKE_VIN, name: 'Testcar' }] });

    // the code exchange carried the stored redirect URI, the secret and the audience
    const exchange = calls.find((c) => c.url === TESLA_TOKEN_URL && c.body.includes('authorization_code'))!;
    const form = new URLSearchParams(exchange.body);
    expect(form.get('code')).toBe('auth-code');
    expect(form.get('redirect_uri')).toBe(ALLOWED_REDIRECT_URIS[0]);
    expect(form.get('client_secret')).toBe('test-client-secret');
    expect(form.get('audience')).toBe('https://fleet-api.prd.na.vn.cloud.tesla.com');
    expect(calls.find((c) => c.url.endsWith('/api/1/vehicles'))!.auth).toBe('Bearer user-access');

    const auth = (await fs.doc('private/teslaAuth').get()).data()!;
    expect(auth).toMatchObject({ accessToken: 'user-access', refreshToken: 'user-refresh', linkedByUid: 'owner', invalid: false });
    expect(auth.scopes).toContain('vehicle_location');
    expect(auth.expiresAt.toMillis()).toBeGreaterThan(Date.now() + 7 * 3600_000);
    expect(auth.linkedAt).toBeInstanceOf(Timestamp);

    const partner = (await fs.doc('private/partner').get()).data()!;
    expect(partner).toMatchObject({ registered: true, domain: PARTNER_DOMAIN });
    const register = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/1/partner_accounts'))!;
    expect(JSON.parse(register.body)).toEqual({ domain: PARTNER_DOMAIN });
    expect(register.auth).toBe('Bearer partner-token');

    const v = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
    expect(v).toMatchObject({ linked: true, name: 'Testcar', teslaId: '11', state: 'asleep' });
    expect(v.totals).toEqual({ driveCount: 100, distanceMi: 2500, chargeCount: 40, energyAddedKwh: 900, cost: 95 }); // untouched
    expect(v.range100).toEqual({ firstMi: 320, firstMonth: '2024-05' });
    expect(v.sold).toBeUndefined();

    // a sold car Tesla did not return stays exactly as it was
    expect((await fs.doc(`vehicles/${SOLD_VIN}`).get()).data()).toMatchObject({ linked: false, sold: true, name: 'Old car' });
    // a car that left the account becomes history only
    expect((await fs.doc(`vehicles/${GONE_VIN}`).get()).data()).toMatchObject({ linked: false, state: 'unknown' });
    // only the live car is polled
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([FAKE_VIN]);
    // the state cannot be replayed
    expect((await fs.collection('private').where('uid', '==', 'owner').get()).size).toBe(0);
  });

  it('teslaExchange creates a new vehicle with zeroed totals, and never polls a sold one Tesla still lists', async () => {
    await owner();
    await fs.doc(`vehicles/${SOLD_VIN}`).set({ vin: SOLD_VIN, name: 'Old car', model: 'models', linked: false, sold: true, state: 'unknown', activity: 'unknown', totals: {}, range100: {} });
    teslaVehicles.push({ id: 12, id_s: '12', vin: SOLD_VIN, display_name: 'Old car', state: 'online' });
    await link();
    const fresh = (await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!;
    expect(fresh).toMatchObject({ vin: FAKE_VIN, name: 'Testcar', linked: true, activity: 'unknown', model: 'unknown' });
    expect(fresh.totals).toEqual({ driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0 });
    expect(fresh.range100).toEqual({});
    const sold = (await fs.doc(`vehicles/${SOLD_VIN}`).get()).data()!;
    expect(sold.sold).toBe(true); // linked because Tesla returned it, but still sold
    expect(sold.linked).toBe(true);
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([FAKE_VIN]);
    await expect(fx.refreshVehicle!.run(as('owner', { vin: SOLD_VIN, wake: true }))).resolves.toMatchObject({ ok: false });
    expect(calls.some((c) => c.url.includes('wake_up'))).toBe(false);
  });

  it('teslaExchange rejects a wrong, foreign, reused or expired state', async () => {
    await owner();
    await fs.doc('config/access').update({ memberUids: ['other'] });
    await expect(fx.teslaExchange!.run(as('owner', { code: 'c', state: 'nope' }))).rejects.toMatchObject({ code: 'failed-precondition' });
    await expect(fx.teslaExchange!.run(as('owner', { code: 'c', state: '../teslaAuth' }))).rejects.toMatchObject({ code: 'invalid-argument' });

    const { url } = (await fx.teslaAuthUrl!.run(as('owner', { redirectUri: ALLOWED_REDIRECT_URIS[0] }))) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    await expect(fx.teslaExchange!.run(as('other', { code: 'c', state }))).rejects.toMatchObject({ code: 'failed-precondition' });
    // that attempt consumed it
    await expect(fx.teslaExchange!.run(as('owner', { code: 'c', state }))).rejects.toMatchObject({ code: 'failed-precondition' });

    await fs.doc('private/oauthState_old').set({ uid: 'owner', redirectUri: ALLOWED_REDIRECT_URIS[0], createdAt: Timestamp.fromMillis(Date.now() - 11 * 60_000) });
    await expect(fx.teslaExchange!.run(as('owner', { code: 'c', state: 'old' }))).rejects.toMatchObject({ code: 'failed-precondition' });
    expect((await fs.doc('private/teslaAuth').get()).exists).toBe(false);
  });

  it('teslaExchange surfaces a refused code without storing anything', async () => {
    await owner();
    tokenStatus = 400;
    await expect(link()).rejects.toMatchObject({ code: 'failed-precondition' });
    expect((await fs.doc('private/teslaAuth').get()).exists).toBe(false);
  });

  it('teslaStatus reports link and registration, registering on demand', async () => {
    await owner();
    expect(await fx.teslaStatus!.run(as('owner'))).toEqual({ linked: false, partnerRegistered: true });
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/partner_accounts'))).toHaveLength(1);
    // registered now: no further partner calls
    const n = calls.length;
    await link();
    const status = (await fx.teslaStatus!.run(as('owner'))) as { linked: boolean; linkedAt: number; partnerRegistered: boolean };
    expect(status.linked).toBe(true);
    expect(status.partnerRegistered).toBe(true);
    expect(Math.abs(status.linkedAt - Date.now())).toBeLessThan(60_000);
    expect(calls.slice(n).some((c) => c.url.includes('partner_accounts'))).toBe(false);

    await fs.doc('private/teslaAuth').update({ invalid: true });
    expect(await fx.teslaStatus!.run(as('owner'))).toMatchObject({ linked: false, needsRelink: true });
  });

  it('teslaUnlink removes the tokens, stops polling and keeps the history', async () => {
    await owner();
    await link();
    await fs.doc(`private/poll_${FAKE_VIN}`).set({ v: 1, vin: FAKE_VIN, rev: 3 });
    await fs.collection(`vehicles/${FAKE_VIN}/drives`).doc('1').set({ distanceMi: 3 });
    expect(await fx.teslaUnlink!.run(as('owner'))).toEqual({ ok: true });
    expect((await fs.doc('private/teslaAuth').get()).exists).toBe(false);
    expect((await fs.doc(`private/poll_${FAKE_VIN}`).get()).exists).toBe(false);
    expect((await fs.doc('private/poller').get()).data()!.vins).toEqual([]);
    expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()).toMatchObject({ linked: false, state: 'unknown' });
    expect((await fs.collection(`vehicles/${FAKE_VIN}/drives`).get()).size).toBe(1);
    expect(await fx.teslaStatus!.run(as('owner'))).toMatchObject({ linked: false });
    await expect(fx.refreshVehicle!.run(as('owner', { vin: FAKE_VIN }))).resolves.toMatchObject({ ok: false });
  });

  it('refreshVehicle validates its input', async () => {
    await owner();
    await expect(fx.refreshVehicle!.run(as('owner', {}))).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(fx.refreshVehicle!.run(as('owner', { vin: 'a/b' }))).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(fx.refreshVehicle!.run(as('owner', { vin: 'UNKNOWNVIN' }))).rejects.toMatchObject({ code: 'not-found' });
  });

  it('sendTestPush reports how many devices were reached', async () => {
    await owner();
    expect(await fx.sendTestPush!.run(as('owner'))).toEqual({ sent: 0 });
    const history = await fs.collection('users/owner/notifications').get();
    expect(history.docs[0]!.data()).toMatchObject({ type: 'test', url: '/settings' });
  });

  describe('vehicleCommand and commandStatus', () => {
    const toProxy = (): Call[] => calls.filter((c) => c.url.startsWith(COMMANDS.proxyUrl));
    const wakes = (): Call[] => calls.filter((c) => c.url.endsWith('/wake_up'));

    it('refuses what is not allowed with a clear error and sends nothing', async () => {
      await owner();
      await link();
      calls = [];
      await expect(fx.vehicleCommand!.run(as('owner', { vin: FAKE_VIN, command: 'door_unlock' }))).rejects.toMatchObject({ code: 'permission-denied', message: expect.stringContaining('never unlocks') });
      await expect(fx.vehicleCommand!.run(as('owner', { vin: FAKE_VIN, command: 'remote_start_drive' }))).rejects.toMatchObject({ code: 'permission-denied' });
      await expect(fx.vehicleCommand!.run(as('owner', { vin: FAKE_VIN, command: 'set_charge_limit', params: { percent: 10 } }))).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(fx.vehicleCommand!.run(as('owner', { vin: 'TESTVIN0000000009', command: 'climate_on' }))).rejects.toMatchObject({ code: 'not-found' });
      await expect(fx.vehicleCommand!.run(as('owner', { command: 'climate_on' }))).rejects.toMatchObject({ code: 'invalid-argument' });
      await fs.doc(`vehicles/${SOLD_VIN}`).set({ vin: SOLD_VIN, name: 'Old car', linked: false, sold: true });
      await expect(fx.vehicleCommand!.run(as('owner', { vin: SOLD_VIN, command: 'climate_on' }))).rejects.toMatchObject({ code: 'failed-precondition' });
      expect(calls).toHaveLength(0);
      const audit = await fs.collection(`vehicles/${FAKE_VIN}/commands`).get();
      expect(audit.docs.map((d) => d.data().outcome)).toEqual(['refused', 'refused', 'refused']);
    });

    it('does not wake a sleeping car unless asked, and reports readiness', async () => {
      await owner();
      await link();
      calls = [];
      const out = (await fx.vehicleCommand!.run(as('owner', { vin: FAKE_VIN, command: 'climate_on' }))) as Record<string, unknown>;
      expect(out).toMatchObject({ ok: false, outcome: 'asleep', woke: false, command: 'climate_on' });
      expect(wakes()).toHaveLength(0);
      expect(toProxy()).toHaveLength(0);
      const audit = await fs.collection(`vehicles/${FAKE_VIN}/commands`).get();
      expect(audit.docs.map((d) => d.data())).toMatchObject([{ uid: 'owner', role: 'owner', via: 'app', command: 'climate_on', outcome: 'asleep', params: {} }]);

      keyPaired = false;
      // The link in this test was made without the command scopes.
      const st = (await fx.commandStatus!.run(as('owner', { vin: FAKE_VIN }))) as Record<string, unknown>;
      expect(st).toMatchObject({ ready: false, linked: true, scopesOk: false, keyPaired: true, pairingUrl: COMMANDS.pairingUrl });
      const fresh = (await fx.commandStatus!.run(as('owner', { vin: FAKE_VIN, refresh: true }))) as Record<string, unknown>;
      expect(fresh).toMatchObject({ ready: false, keyPaired: true }); // asked seconds ago: not asked again
      expect((await fs.doc(`vehicles/${FAKE_VIN}`).get()).data()!.commandAccess).toMatchObject({ keyPaired: true, protocolRequired: true });
    });

    it('sends to an online car through the proxy with both credentials and meters it', async () => {
      await owner();
      await link();
      teslaVehicles = [{ id: 11, id_s: '11', vin: FAKE_VIN, display_name: 'Testcar', state: 'online' }];
      calls = [];
      const out = (await fx.vehicleCommand!.run(as('owner', { vin: FAKE_VIN, command: 'set_temperature', params: { driver: 70 } }))) as Record<string, unknown>;
      expect(out).toMatchObject({ ok: true, outcome: 'sent', woke: false, state: 'online' });
      const sent = toProxy();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe(`${COMMANDS.proxyUrl}/api/1/vehicles/${FAKE_VIN}/command/set_temps`);
      expect(sent[0]!.auth).toBe('Bearer user-access');
      expect(JSON.parse(sent[0]!.body)).toEqual({ driver_temp: 21, passenger_temp: 21 });
      expect(wakes()).toHaveLength(0);
      const month = (await fs.collection('usage').get()).docs[0]!.data();
      expect(month.teslaCommands).toBe(2);
      expect(month.teslaWakes ?? 0).toBe(0);
    });
  });
});
