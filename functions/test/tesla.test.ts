import { describe, expect, it } from 'vitest';
import { ALLOWED_REDIRECT_URIS, BUDGET, TESLA_BILLING_LIMIT_USD, TESLA_MONTHLY_CREDIT_USD, TESLA_PRICE_USD, TESLA_TOKEN_URL } from '../src/config';
import { TeslaApiError, TeslaClient, VEHICLE_DATA_ENDPOINTS, type TokenProvider } from '../src/tesla/client';
import type { HttpRequest, HttpResponse, Transport } from '../src/tesla/http';
import { isDcChargerType, isMoving, modelFrom, normalizeConnectivity, normalizeVehicleData, toLive, yearFromVin } from '../src/tesla/normalize';
import { TeslaAuthError, buildAuthorizeUrl, exchangeCode, newState, partnerToken, refreshTokens } from '../src/tesla/oauth';
import { ensurePartnerRegistered } from '../src/tesla/partner';
import { estimateUsd, throttleLevel } from '../src/usage';
import { FAKE_VIN } from './fakeCar';

/** Shaped like Tesla's documented vehicle_data response; every value is made up. */
const VEHICLE_DATA = {
  id: 1,
  vin: FAKE_VIN,
  state: 'online',
  charge_state: {
    battery_level: 42,
    usable_battery_level: 41,
    battery_range: 133.99,
    est_battery_range: 143.88,
    charge_limit_soc: 90,
    charging_state: 'Charging',
    charger_power: 11,
    charge_rate: 32.5,
    charge_energy_added: 4.45,
    minutes_to_full_charge: 185,
    fast_charger_present: false,
    fast_charger_type: 'ACSingleWireCAN',
    conn_charge_cable: '<invalid>',
    timestamp: 1_750_000_000_000,
  },
  climate_state: { inside_temp: 38.4, outside_temp: 36.5, is_climate_on: false, timestamp: 1_750_000_000_100 },
  drive_state: { heading: 289, latitude: 10.5, longitude: 20.5, power: 1, shift_state: null, speed: null, timestamp: 1_750_000_000_050 },
  vehicle_state: {
    car_version: '2025.20.1 0123456789ab',
    df: 0, dr: 0, pf: 0, pr: 1,
    fd_window: 0, fp_window: 0, rd_window: 0, rp_window: 0,
    ft: 0, rt: 0,
    is_user_present: false,
    locked: true,
    sentry_mode: false,
    odometer: 15720.074889,
    software_update: { download_perc: 0, install_perc: 1, status: '', version: ' ' },
    tpms_pressure_fl: 3.1, tpms_pressure_fr: 3.1, tpms_pressure_rl: 3.15, tpms_pressure_rr: 3,
    vehicle_name: 'Testcar',
    timestamp: 1_750_000_000_200,
  },
  vehicle_config: { car_type: 'cybertruck', trim_badging: 'awd', exterior_color: 'Steel' },
};

describe('normalizeVehicleData', () => {
  const s = normalizeVehicleData(VEHICLE_DATA, 1_750_000_005_000);

  it('maps every block into contract units without converting what is already metric', () => {
    expect(s.t).toBe(1_750_000_005_000);
    expect(s.dataT).toBe(1_750_000_000_200);
    expect(s.batteryLevel).toBe(42);
    expect(s.usableBatteryLevel).toBe(41);
    expect(s.ratedRangeMi).toBe(133.99);
    expect(s.estRangeMi).toBe(143.88);
    expect(s.chargeLimitSoc).toBe(90);
    expect(s.chargingState).toBe('Charging');
    expect(s.chargerPowerKw).toBe(11);
    expect(s.chargeRateMph).toBe(32.5);
    expect(s.energyAddedKwh).toBe(4.45);
    expect(s.minutesToFull).toBe(185);
    expect(s.insideTempC).toBe(38.4); // Celsius on the wire
    expect(s.outsideTempC).toBe(36.5);
    expect(s.tpmsBar).toEqual({ fl: 3.1, fr: 3.1, rl: 3.15, rr: 3 }); // bar on the wire
    expect(s.odometerMi).toBe(15720.074889);
    expect(s.softwareVersion).toBe('2025.20.1');
    expect(s.lat).toBe(10.5);
    expect(s.lng).toBe(20.5);
    expect(s.heading).toBe(289);
    expect(s.shiftState).toBeNull();
    expect(s.speedMph).toBe(0);
    expect(s.name).toBe('Testcar');
    expect(s.carType).toBe('cybertruck');
  });

  it('derives doors, windows and trunks from the individual sensors', () => {
    expect(s.doorsOpen).toBe(true); // pr = 1
    expect(s.windowsOpen).toBe(false);
    expect(s.trunkOpen).toBe(false);
    expect(s.locked).toBe(true);
    expect(s.sentryMode).toBe(false);
    expect(s.userPresent).toBe(false);
  });

  it('drops Tesla placeholders and empty software updates', () => {
    expect(s.softwareUpdate).toBeUndefined();
    expect('softwareUpdate' in s).toBe(false);
    expect(s.fastChargerType).toBe('ACSingleWireCAN');
    const withUpdate = normalizeVehicleData({ vehicle_state: { software_update: { status: 'available', version: '2025.26.3 ' } } }, 1);
    expect(withUpdate.softwareUpdate).toEqual({ status: 'available', version: '2025.26.3' });
  });

  it('a cached snapshot is partial: no position, gear or speed', () => {
    const p = normalizeVehicleData(VEHICLE_DATA, 5, true);
    expect(p.partial).toBe(true);
    expect(p.lat).toBeUndefined();
    expect(p.shiftState).toBeUndefined();
    expect(p.speedMph).toBeUndefined();
    expect(p.batteryLevel).toBe(42);
    expect(p.locked).toBe(true);
    expect(isMoving(p)).toBe(false);
  });

  it('survives an empty or odd body', () => {
    expect(normalizeVehicleData({}, 7)).toEqual({ t: 7, shiftState: null, speedMph: 0 });
    expect(normalizeVehicleData(null, 7).t).toBe(7);
    const zero = normalizeVehicleData({ drive_state: { latitude: 0, longitude: 0 } }, 7);
    expect(zero.lat).toBeUndefined(); // 0,0 is "no fix", not a place
  });

  it('builds the live document, with pluggedIn derived', () => {
    const live = toLive(s)!;
    expect(live.batteryLevel).toBe(42);
    expect(live.ratedRangeMi).toBe(133.99);
    expect(live.pluggedIn).toBe(true);
    expect(live.odometerMi).toBe(15720.07);
    expect(live.shiftState).toBeNull();
    expect(Object.values(live).includes(undefined)).toBe(false);
    expect(toLive({ t: 1 })).toBeUndefined();
    expect(toLive({ ...s, chargingState: 'Disconnected' })!.pluggedIn).toBe(false);
  });

  it('knows when the car is moving', () => {
    expect(isMoving({ t: 0, shiftState: 'D', speedMph: 0 })).toBe(true);
    expect(isMoving({ t: 0, shiftState: 'R' })).toBe(true);
    expect(isMoving({ t: 0, shiftState: 'P', speedMph: 0 })).toBe(false);
    expect(isMoving({ t: 0, shiftState: null, speedMph: 3 })).toBe(true);
    expect(isMoving({ t: 0, shiftState: null })).toBe(false);
  });

  it('classifies chargers, models and connectivity', () => {
    expect(isDcChargerType('Tesla')).toBe(true);
    expect(isDcChargerType('CCS')).toBe(true);
    expect(isDcChargerType('ACSingleWireCAN')).toBe(false);
    expect(isDcChargerType(undefined)).toBe(false);
    expect(modelFrom('lychee', FAKE_VIN)).toBe('models');
    expect(modelFrom('cybertruck', FAKE_VIN)).toBe('cybertruck');
    expect(modelFrom(undefined, 'XXXS00000A0000000')).toBe('models');
    expect(modelFrom(undefined, 'XXXC00000S0000000')).toBe('cybertruck');
    expect(modelFrom(undefined, 'XXXQ00000S0000000')).toBe('unknown');
    expect(yearFromVin('XXXS00000M0000000')).toBe(2021);
    expect(yearFromVin('XXXC00000R0000000')).toBe(2024);
    expect(normalizeConnectivity('asleep')).toBe('asleep');
    expect(normalizeConnectivity('waking')).toBe('unknown');
  });
});

function fakeTransport(handler: (req: HttpRequest) => HttpResponse): { transport: Transport; calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  return {
    calls,
    transport: async (req) => {
      calls.push(req);
      return handler(req);
    },
  };
}

describe('TeslaClient', () => {
  const tokens = (): TokenProvider & { asked: (string | undefined)[] } => {
    const asked: (string | undefined)[] = [];
    return { asked, getAccessToken: async (rejected) => (asked.push(rejected), rejected ? 'token-2' : 'token-1') };
  };

  it('lists vehicles with their connectivity, as a free request', async () => {
    const metered: string[] = [];
    const { transport, calls } = fakeTransport(() => ({
      status: 200,
      body: { response: [{ id: 1, id_s: '1', vin: FAKE_VIN, display_name: 'Testcar', state: 'asleep' }, { nope: true }], count: 1 },
    }));
    const client = new TeslaClient(tokens(), (k, b) => metered.push(`${k}:${b}`), transport, 'https://tesla.invalid');
    const list = await client.listVehicles();
    expect(list).toEqual([{ vin: FAKE_VIN, teslaId: '1', name: 'Testcar', state: 'asleep', color: undefined }]);
    expect(calls[0]!.url).toBe('https://tesla.invalid/api/1/vehicles');
    expect(calls[0]!.headers!.Authorization).toBe('Bearer token-1');
    expect(metered).toEqual(['list:true']);
    expect(TESLA_PRICE_USD.list).toBe(0);
  });

  it('asks for location_data and meters vehicle_data as billed', async () => {
    const metered: string[] = [];
    const { transport, calls } = fakeTransport(() => ({ status: 200, body: { response: VEHICLE_DATA } }));
    const client = new TeslaClient(tokens(), (k, b) => metered.push(`${k}:${b}`), transport, 'https://tesla.invalid');
    const r = await client.vehicleData(FAKE_VIN, 99);
    expect(r.kind).toBe('ok');
    expect(r.kind === 'ok' && r.sample.batteryLevel).toBe(42);
    expect(VEHICLE_DATA_ENDPOINTS.split(';')).toContain('location_data');
    expect(decodeURIComponent(calls[0]!.url)).toContain(`/vehicle_data?endpoints=${VEHICLE_DATA_ENDPOINTS}`);
    expect(metered).toEqual(['data:true']);
  });

  it('401: refreshes and retries once', async () => {
    const t = tokens();
    let n = 0;
    const { transport, calls } = fakeTransport(() => (++n === 1 ? { status: 401, body: {} } : { status: 200, body: { response: [] } }));
    const client = new TeslaClient(t, () => undefined, transport);
    await client.listVehicles();
    expect(calls).toHaveLength(2);
    expect(t.asked).toEqual([undefined, 'token-1']);
    expect(calls[1]!.headers!.Authorization).toBe('Bearer token-2');
  });

  it('401 twice: gives up instead of looping', async () => {
    const { transport, calls } = fakeTransport(() => ({ status: 401, body: { error: 'invalid bearer token' } }));
    const client = new TeslaClient(tokens(), () => undefined, transport);
    await expect(client.listVehicles()).rejects.toBeInstanceOf(TeslaApiError);
    expect(calls).toHaveLength(2);
  });

  it('408 is "unavailable" and is still billed; 5xx is not', async () => {
    const metered: string[] = [];
    let status = 408;
    const { transport } = fakeTransport(() => ({ status, body: { error: 'vehicle unavailable' } }));
    const client = new TeslaClient(tokens(), (k, b) => metered.push(`${k}:${b}`), transport);
    expect(await client.vehicleData(FAKE_VIN, 1)).toEqual({ kind: 'unavailable' });
    status = 503;
    expect((await client.vehicleData(FAKE_VIN, 1)).kind).toBe('error');
    expect(metered).toEqual(['data:true', 'data:false']);
  });

  it('429 carries Retry-After', async () => {
    const { transport } = fakeTransport(() => ({ status: 429, body: {}, retryAfterS: 42 }));
    const client = new TeslaClient(tokens(), () => undefined, transport);
    expect(await client.vehicleData(FAKE_VIN, 1)).toEqual({ kind: 'rateLimited', retryAfterS: 42 });
    await expect(client.listVehicles()).rejects.toMatchObject({ status: 429, retryAfterS: 42 });
  });

  it('cached endpoint: free, partial, and 404/412 mean unsupported', async () => {
    const metered: string[] = [];
    let status = 200;
    const { transport, calls } = fakeTransport(() => ({ status, body: status === 200 ? { response: VEHICLE_DATA } : {} }));
    const client = new TeslaClient(tokens(), (k, b) => metered.push(`${k}:${b}`), transport);
    const ok = await client.vehicleDataCached(FAKE_VIN, 1);
    expect(ok.kind === 'ok' && ok.sample.partial).toBe(true);
    expect(calls[0]!.url).toContain('/vehicle_data_cached');
    status = 412;
    expect(await client.vehicleDataCached(FAKE_VIN, 1)).toEqual({ kind: 'unsupported', status: 412 });
    status = 404;
    expect(await client.vehicleDataCached(FAKE_VIN, 1)).toEqual({ kind: 'unsupported', status: 404 });
    expect(metered.every((m) => m.startsWith('cached'))).toBe(true);
    expect(TESLA_PRICE_USD.cached).toBe(0);
  });

  it('wake posts to wake_up and is metered as a wake', async () => {
    const metered: string[] = [];
    const { transport, calls } = fakeTransport(() => ({ status: 200, body: { response: { state: 'online' } } }));
    const client = new TeslaClient(tokens(), (k) => metered.push(k), transport);
    expect(await client.wake(FAKE_VIN)).toBe('online');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toContain('/wake_up');
    expect(metered).toEqual(['wake']);
  });
});

describe('OAuth', () => {
  it('builds the authorize URL with the contract scopes', () => {
    const url = new URL(buildAuthorizeUrl('client-abc', ALLOWED_REDIRECT_URIS[0]!, 'state-123'));
    expect(url.origin + url.pathname).toBe('https://auth.tesla.com/oauth2/v3/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('redirect_uri')).toBe(ALLOWED_REDIRECT_URIS[0]);
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('scope')).toBe('openid offline_access vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds');
  });

  it('states are long, random and URL safe', () => {
    const a = newState();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newState()).not.toBe(a);
  });

  it('exchanges a code with the audience and reads the token set', async () => {
    const { transport, calls } = fakeTransport(() => ({
      status: 200,
      body: { access_token: 'a.b.c', refresh_token: 'r1', expires_in: 28800, scope: 'openid offline_access vehicle_device_data' },
    }));
    const set = await exchangeCode({ code: 'c', redirectUri: ALLOWED_REDIRECT_URIS[0]!, clientId: 'id', clientSecret: 'sec' }, transport, 1000);
    expect(calls[0]!.url).toBe(TESLA_TOKEN_URL);
    expect(calls[0]!.form).toMatchObject({ grant_type: 'authorization_code', code: 'c', audience: 'https://fleet-api.prd.na.vn.cloud.tesla.com', client_secret: 'sec' });
    expect(set).toEqual({ accessToken: 'a.b.c', refreshToken: 'r1', expiresAt: 1000 + 28_800_000, scopes: ['openid', 'offline_access', 'vehicle_device_data'] });
  });

  it('refresh sends only the client id and returns the rotated token', async () => {
    const { transport, calls } = fakeTransport(() => ({ status: 200, body: { access_token: 'x', refresh_token: 'r2', expires_in: 100 } }));
    const set = await refreshTokens({ refreshToken: 'r1', clientId: 'id' }, transport, 0);
    expect(calls[0]!.form).toEqual({ grant_type: 'refresh_token', client_id: 'id', refresh_token: 'r1' });
    expect(set.refreshToken).toBe('r2');
  });

  it('a dead grant asks for a relink; an outage does not', async () => {
    const dead = fakeTransport(() => ({ status: 401, body: { error: 'login_required' } }));
    await expect(refreshTokens({ refreshToken: 'r', clientId: 'id' }, dead.transport)).rejects.toMatchObject({ relink: true });
    const down = fakeTransport(() => ({ status: 503, body: {} }));
    const err = await refreshTokens({ refreshToken: 'r', clientId: 'id' }, down.transport).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TeslaAuthError);
    expect((err as TeslaAuthError).relink).toBe(false);
  });

  it('partner token uses client_credentials', async () => {
    const { transport, calls } = fakeTransport(() => ({ status: 200, body: { access_token: 'p', expires_in: 28800 } }));
    await partnerToken({ clientId: 'id', clientSecret: 'sec' }, transport);
    expect(calls[0]!.form).toMatchObject({ grant_type: 'client_credentials', audience: 'https://fleet-api.prd.na.vn.cloud.tesla.com' });
  });
});

describe('partner registration', () => {
  const token = { status: 200, body: { access_token: 'p', expires_in: 100 } };

  it('does nothing when the domain is already registered', async () => {
    const { transport, calls } = fakeTransport((req) => (req.url === TESLA_TOKEN_URL ? token : { status: 200, body: { response: { public_key: '04aabbccddeeff0011', name: 'x' } } }));
    const r = await ensurePartnerRegistered({ clientId: 'id', clientSecret: 's' }, 'example.test', transport);
    expect(r).toMatchObject({ registered: true, alreadyRegistered: true, domain: 'example.test', keyTail: 'ddeeff0011'.slice(-8) });
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/partner_accounts'))).toHaveLength(0);
  });

  it('registers when the lookup comes back empty, then confirms', async () => {
    let registered = false;
    const { transport, calls } = fakeTransport((req) => {
      if (req.url === TESLA_TOKEN_URL) return token;
      if (req.method === 'POST') {
        registered = true;
        return { status: 200, body: { response: { domain: 'example.test' } } };
      }
      return registered ? { status: 200, body: { response: { public_key: '0411223344556677' } } } : { status: 404, body: {} };
    });
    const r = await ensurePartnerRegistered({ clientId: 'id', clientSecret: 's' }, 'example.test', transport);
    expect(r).toMatchObject({ registered: true, alreadyRegistered: false, keyTail: '44556677' });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/partner_accounts'))!;
    expect(post.json).toEqual({ domain: 'example.test' });
    expect(post.headers!.Authorization).toBe('Bearer p');
  });

  it('reports Tesla’s reason when registration is refused', async () => {
    const { transport } = fakeTransport((req) => {
      if (req.url === TESLA_TOKEN_URL) return token;
      return req.method === 'POST' ? { status: 424, body: { error: 'failed to fetch public key' } } : { status: 404, body: {} };
    });
    const r = await ensurePartnerRegistered({ clientId: 'id', clientSecret: 's' }, 'example.test', transport);
    expect(r).toMatchObject({ registered: false, status: 424, error: 'failed to fetch public key' });
  });
});

describe('budget guard', () => {
  const mid = Date.UTC(2025, 5, 16, 0, 0); // half way through June
  const tz = 'UTC';

  it('prices requests from the verified table', () => {
    expect(TESLA_PRICE_USD.data).toBe(0.002);
    expect(TESLA_PRICE_USD.wake).toBe(0.02);
    expect(TESLA_PRICE_USD.command).toBe(0.001);
    expect(estimateUsd({ data: 5000, wakes: 0, commands: 0 })).toBeCloseTo(TESLA_MONTHLY_CREDIT_USD, 10);
    expect(estimateUsd({ data: 100, wakes: 3, commands: 10 })).toBeCloseTo(0.27, 10);
  });

  it('on pace: no throttling', () => {
    expect(throttleLevel(0, mid, tz)).toBe(0);
    expect(throttleLevel(5, mid, tz)).toBe(0);
    expect(throttleLevel(6.4, mid, tz)).toBe(0); // within the headroom
    expect(throttleLevel(BUDGET.slowParkedAtUsd - 0.1, Date.UTC(2025, 5, 30, 12), tz)).toBe(0);
  });

  it('ahead of pace: parked intervals stretch', () => {
    expect(throttleLevel(7, mid, tz)).toBe(1);
    expect(throttleLevel(2, Date.UTC(2025, 5, 1, 6), tz)).toBe(1);
    expect(throttleLevel(BUDGET.slowParkedAtUsd, Date.UTC(2025, 5, 30, 23), tz)).toBe(1);
  });

  it('near the cap: driving slows, then everything paid stops below $4 out of pocket', () => {
    expect(throttleLevel(BUDGET.slowDrivingAtUsd, mid, tz)).toBe(2);
    expect(throttleLevel(BUDGET.hardCapUsd, mid, tz)).toBe(3);
    expect(throttleLevel(50, mid, tz)).toBe(3);
    expect(BUDGET.hardCapUsd - TESLA_MONTHLY_CREDIT_USD).toBeLessThan(4);
    expect(BUDGET.manualHardCapUsd - TESLA_MONTHLY_CREDIT_USD).toBeLessThan(4);
    // and never past what Tesla will let the application spend before disabling it
    expect(BUDGET.manualHardCapUsd).toBeLessThan(TESLA_MONTHLY_CREDIT_USD + TESLA_BILLING_LIMIT_USD);
    expect(BUDGET.slowParkedAtUsd).toBeLessThan(BUDGET.slowDrivingAtUsd);
    expect(BUDGET.slowDrivingAtUsd).toBeLessThan(BUDGET.hardCapUsd);
  });
});
