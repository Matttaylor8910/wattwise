/**
 * A command service wired to fakes: an in-memory Firestore, a scripted Tesla
 * Fleet API, a scripted command proxy and a clock that only moves when the
 * code sleeps. Nothing here can reach Tesla or a car. The VIN, the tokens and
 * the coordinates (the made-up grid near 10, 20) are placeholders.
 */
import { Timestamp } from 'firebase-admin/firestore';
import { ProxyClient } from '../src/commands/proxy';
import { CommandService } from '../src/commands/service';
import type { TeslaRequestKind } from '../src/config';
import { TeslaClient } from '../src/tesla/client';
import type { HttpRequest, HttpResponse } from '../src/tesla/http';
import type { Connectivity } from '../src/types';
import { UsageMeter } from '../src/usage';
import { FakeFirestore } from './mcpHelpers';

export const VIN = 'TESTVIN0000000001';
export const SOLD_VIN = 'TESTVIN0000000002';
export const TZ = 'America/Boise';
export const T0 = Date.UTC(2026, 5, 10, 18, 0, 0);
export const TESLA_BASE = 'https://tesla.test';
export const PROXY_BASE = 'https://proxy.test';
export const LAT = 10.123456;
export const LNG = 20.654321;

export interface Harness {
  store: FakeFirestore;
  service: CommandService;
  meter: UsageMeter;
  /** Requests counted by the meter, by Tesla's pricing category. */
  counts: Record<TeslaRequestKind, number>;
  teslaCalls: HttpRequest[];
  proxyCalls: HttpRequest[];
  sleeps: number[];
  refreshes: string[];
  logs: { message: string; fields?: Record<string, unknown> }[];
  /** Mutable script. */
  car: {
    state: Connectivity;
    /** Fake-clock time at which a woken car reports online. */
    onlineAt?: number;
    paired: boolean;
    fleetStatusCalls: number;
    fleetStatusFails: boolean;
    /** Replies of the proxy, in order; the last one repeats. */
    proxyReplies: HttpResponse[];
    teslaToken: string;
  };
  now: () => number;
  advance: (ms: number) => void;
  wakes: () => number;
  audits: () => Record<string, any>[];
  spend: () => Promise<number>;
}

export const proxyOk = (requests = 1): HttpResponse => ({
  status: 200,
  body: { response: { result: true, reason: '' } },
  headers: { 'x-tesla-requests': String(requests) },
});

export async function harness(opts: { spentUsd?: number; scopes?: string[] } = {}): Promise<Harness> {
  const store = new FakeFirestore();
  let clock = T0;
  const car: Harness['car'] = { state: 'online', paired: true, fleetStatusCalls: 0, fleetStatusFails: false, proxyReplies: [proxyOk()], teslaToken: 'tesla-token-1' };
  const teslaCalls: HttpRequest[] = [];
  const proxyCalls: HttpRequest[] = [];
  const sleeps: number[] = [];
  const refreshes: string[] = [];
  const logs: Harness['logs'] = [];
  const counts: Record<TeslaRequestKind, number> = { data: 0, wake: 0, command: 0, list: 0, cached: 0 };

  await store.doc('config/access').set({ ownerUid: 'owner', memberUids: ['member1'] });
  await store.doc('config/app').set({ timezone: TZ, currency: 'USD' });
  await store.doc('private/teslaAuth').set({
    accessToken: 'tesla-token-1',
    refreshToken: 'tesla-refresh',
    expiresAt: Timestamp.fromMillis(T0 + 3600_000),
    scopes: opts.scopes ?? ['openid', 'offline_access', 'vehicle_device_data', 'vehicle_location', 'vehicle_cmds', 'vehicle_charging_cmds'],
  });
  await store.doc(`vehicles/${VIN}`).set({
    vin: VIN, name: 'Testcar', model: 'cybertruck', linked: true, state: 'online', activity: 'parked',
    live: { updatedAt: Timestamp.fromMillis(T0 - 60_000), batteryLevel: 70, ratedRangeMi: 210, lat: LAT, lng: LNG },
    totals: { driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0 }, range100: {},
  });
  await store.doc(`vehicles/${SOLD_VIN}`).set({
    vin: SOLD_VIN, name: 'Oldcar', model: 'models', linked: false, sold: true, state: 'unknown', activity: 'unknown',
    totals: { driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0 }, range100: {},
  });
  if (opts.spentUsd !== undefined) await store.doc('usage/2026-06').set({ month: '2026-06', estTeslaUsd: opts.spentUsd });

  const meter = new UsageMeter();
  const record = (kind: TeslaRequestKind, billable: boolean): void => {
    if (billable) counts[kind]++;
    meter.record(kind, billable);
  };

  const currentState = (): Connectivity => {
    if (car.onlineAt !== undefined && clock >= car.onlineAt) car.state = 'online';
    return car.state;
  };
  const teslaTransport = async (req: HttpRequest): Promise<HttpResponse> => {
    teslaCalls.push(req);
    const path = req.url.slice(TESLA_BASE.length);
    if (req.method === 'GET' && path === `/api/1/vehicles/${VIN}`) return { status: 200, body: { response: { state: currentState() } } };
    if (req.method === 'POST' && path === `/api/1/vehicles/${VIN}/wake_up`) return { status: 200, body: { response: { state: currentState() } } };
    if (req.method === 'POST' && path === '/api/1/vehicles/fleet_status') {
      car.fleetStatusCalls++;
      if (car.fleetStatusFails) return { status: 500, body: { error: 'upstream' } };
      return {
        status: 200,
        body: {
          response: {
            key_paired_vins: car.paired ? [VIN] : [],
            unpaired_vins: car.paired ? [] : [VIN],
            vehicle_info: { [VIN]: { firmware_version: '2026.20.1', vehicle_command_protocol_required: true, total_number_of_keys: 3 } },
          },
        },
      };
    }
    return { status: 404, body: {} };
  };
  const proxyTransport = async (req: HttpRequest): Promise<HttpResponse> => {
    proxyCalls.push(req);
    const next = car.proxyReplies.length > 1 ? car.proxyReplies.shift()! : car.proxyReplies[0]!;
    return next;
  };

  const tokens = { getAccessToken: async (rejected?: string) => (rejected ? (car.teslaToken = 'tesla-token-2') : car.teslaToken) };
  const service = new CommandService({
    fs: store.asFirestore(),
    tesla: new TeslaClient(tokens, record, teslaTransport, TESLA_BASE),
    sender: new ProxyClient(tokens, async () => 'google-id-token', record, proxyTransport, PROXY_BASE),
    meter,
    timezone: async () => TZ,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    refresh: async (vin) => {
      refreshes.push(vin);
      return true;
    },
    log: (message, fields) => logs.push({ message, fields }),
  });

  return {
    store, service, meter, counts, teslaCalls, proxyCalls, sleeps, refreshes, logs, car,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    wakes: () => teslaCalls.filter((c) => c.url.endsWith('/wake_up')).length,
    audits: () =>
      [...store.docs.entries()]
        // In the order they were written.
        .filter(([path]) => path.startsWith(`vehicles/${VIN}/commands/`))
        .map(([, d]) => d as Record<string, any>),
    spend: () => meter.spendUsd(store.asFirestore(), clock, TZ),
  };
}

export const asOwner = (command: unknown, params?: unknown, extra: Record<string, unknown> = {}) => ({
  uid: 'owner',
  role: 'owner' as const,
  via: 'app' as const,
  vin: VIN,
  command,
  params,
  ...extra,
});
