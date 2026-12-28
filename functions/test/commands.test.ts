/**
 * Vehicle commands: the allowlist, parameter checks, and the service's rules
 * (never wake unless asked, key pairing, rate limit, spend cap, metering,
 * audit). Tesla and the command proxy are fakes; see commandHelpers.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED, COMMAND_NAMES, CommandRefused, commandsIn, prepareCommand } from '../src/commands/allowlist';
import { billedRequests, cleanErrorText, interpretReply, metadataIdToken } from '../src/commands/proxy';
import { VehicleRefused } from '../src/commands/service';
import { BUDGET, COMMANDS, TESLA_PRICE_USD } from '../src/config';
import { LAT, LNG, PROXY_BASE, SOLD_VIN, VIN, asOwner, harness, proxyOk } from './commandHelpers';

const refused = (command: unknown, params?: unknown): CommandRefused => {
  try {
    prepareCommand(command, params, { lat: LAT, lng: LNG });
  } catch (e) {
    if (e instanceof CommandRefused) return e;
    throw e;
  }
  throw new Error(`expected ${String(command)} to be refused`);
};

describe('command allowlist', () => {
  it('maps every allowed command to its Tesla endpoint and body', () => {
    const cases: [string, unknown, string, Record<string, unknown>][] = [
      ['climate_on', undefined, 'auto_conditioning_start', {}],
      ['climate_off', {}, 'auto_conditioning_stop', {}],
      ['set_temperature', { driver: 70 }, 'set_temps', { driver_temp: 21, passenger_temp: 21 }],
      ['precondition_max', { on: true }, 'set_preconditioning_max', { on: true }],
      ['seat_heater', { seat: 'driver', level: 3 }, 'remote_seat_heater_request', { seat_position: 0, level: 3 }],
      ['steering_wheel_heater', { on: false }, 'remote_steering_wheel_heater_request', { on: false }],
      ['charge_start', undefined, 'charge_start', {}],
      ['charge_stop', undefined, 'charge_stop', {}],
      ['set_charge_limit', { percent: 80 }, 'set_charge_limit', { percent: 80 }],
      ['set_charging_amps', { amps: 32 }, 'set_charging_amps', { charging_amps: 32 }],
      ['charge_port_open', undefined, 'charge_port_door_open', {}],
      ['charge_port_close', undefined, 'charge_port_door_close', {}],
      ['lock', undefined, 'door_lock', {}],
      ['flash_lights', undefined, 'flash_lights', {}],
      ['honk_horn', undefined, 'honk_horn', {}],
      ['vent_windows', undefined, 'window_control', { command: 'vent', lat: 0, lon: 0 }],
      ['close_windows', undefined, 'window_control', { command: 'close', lat: LAT, lon: LNG }],
      ['sentry_mode', { on: true }, 'set_sentry_mode', { on: true }],
    ];
    // The table above is the whole allowlist: a new command must be added here on purpose.
    expect(cases.map((c) => c[0]).sort()).toEqual([...COMMAND_NAMES].sort());
    for (const [command, params, endpoint, body] of cases) {
      const p = prepareCommand(command, params, { lat: LAT, lng: LNG });
      expect([command, p.spec.endpoint, p.body]).toEqual([command, endpoint, body]);
    }
  });

  it('sorts every command into one of the three groups', () => {
    expect([...commandsIn('climate'), ...commandsIn('charging'), ...commandsIn('vehicle')].sort()).toEqual([...COMMAND_NAMES].sort());
    expect(commandsIn('vehicle')).toEqual(['lock', 'flash_lights', 'honk_horn', 'vent_windows', 'close_windows', 'sentry_mode']);
  });

  it('refuses unlock, remote start, trunk, frunk, tonneau, driving and anything unknown', () => {
    const never = [
      'unlock', 'door_unlock', 'remote_start', 'remote_start_drive', 'actuate_trunk', 'trunk', 'frunk', 'open_tonneau', 'close_tonneau',
      'stop_tonneau', 'summon', 'drive', 'trigger_homelink', 'wake_up', 'set_vehicle_name', 'erase_user_data', 'set_valet_mode',
      'speed_limit_deactivate', 'navigation_request', 'CLIMATE_ON', 'climate_on ', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '',
    ];
    for (const command of never) expect(refused(command).reason, command).toBe('not_allowed');
    for (const command of [undefined, null, 7, {}, ['climate_on']]) expect(refused(command).reason).toBe('not_allowed');
    expect(refused('door_unlock').message).toContain('never unlocks');
    expect(refused('remote_start_drive').message).toContain('never starts');
    expect(refused('actuate_trunk').message).toContain('trunk');
    expect(refused('open_tonneau').message).toContain('tonneau');
    expect(refused('set_vehicle_name').message).toContain('Commands Wattwise can send: climate_on');
    // Whatever was asked for is not echoed back raw.
    expect(refused('<script>alert(1)</script>').message).not.toContain('<script>');
  });

  it('has no forbidden Tesla endpoint anywhere in the table', () => {
    const endpoints = COMMAND_NAMES.map((n) => ALLOWED[n].endpoint);
    for (const e of endpoints) expect(e).not.toMatch(/unlock|remote_start|trunk|tonneau|homelink|wake|valet|erase|speed_limit|pin/);
  });

  it('keeps the signing service to the same list', () => {
    const go = readFileSync(join(__dirname, '../../commands-proxy/main.go'), 'utf8');
    const block = /var allowed = map\[string\]bool\{([^}]*)\}/.exec(go)![1]!;
    const inGo = [...block.matchAll(/"([a-z_]+)":\s*true/g)].map((m) => m[1]!).sort();
    const here = [...new Set(COMMAND_NAMES.map((n) => ALLOWED[n].endpoint as string))].sort();
    expect(inGo).toEqual(here);
  });

  it('converts and checks temperatures', () => {
    const temps = (params: unknown) => prepareCommand('set_temperature', params);
    expect(temps({ driver: 72 }).body).toEqual({ driver_temp: 22, passenger_temp: 22 });
    expect(temps({ driver: 68, passenger: 74, unit: 'F' }).body).toEqual({ driver_temp: 20, passenger_temp: 23.5 });
    expect(temps({ passenger: 21.5, unit: 'C' }).body).toEqual({ driver_temp: 21.5, passenger_temp: 21.5 });
    expect(temps({ driver: 59 }).body).toEqual({ driver_temp: 15, passenger_temp: 15 });
    expect(temps({ driver: 28, unit: 'C' }).audit).toEqual({ driverC: 28, passengerC: 28 });
    // 22 with no unit is Fahrenheit, which is far too cold: refused, with the hint.
    expect(refused('set_temperature', { driver: 22 }).message).toContain('for Celsius pass unit "C"');
    for (const bad of [{ driver: 90 }, { driver: 50 }, { driver: 29, unit: 'C' }, { driver: 14, unit: 'C' }, { driver: '70' }, { driver: NaN }, {}, { unit: 'F' }, { driver: 70, unit: 'K' }, { driver: 70, unit: 'f' }]) {
      expect(refused('set_temperature', bad).reason, JSON.stringify(bad)).toBe('invalid_params');
    }
  });

  it('checks every other parameter', () => {
    const bad: [string, unknown][] = [
      ['seat_heater', { seat: 'trunk', level: 1 }],
      ['seat_heater', { seat: 'driver', level: 4 }],
      ['seat_heater', { seat: 'driver', level: -1 }],
      ['seat_heater', { seat: 'driver', level: 1.5 }],
      ['seat_heater', { seat: 'driver' }],
      ['seat_heater', { seat: 'toString', level: 1 }],
      ['set_charge_limit', { percent: 49 }],
      ['set_charge_limit', { percent: 101 }],
      ['set_charge_limit', { percent: 80.5 }],
      ['set_charge_limit', { percent: '80' }],
      ['set_charge_limit', {}],
      ['set_charging_amps', { amps: 4 }],
      ['set_charging_amps', { amps: 49 }],
      ['set_charging_amps', { amps: 16.5 }],
      ['sentry_mode', {}],
      ['sentry_mode', { on: 'true' }],
      ['sentry_mode', { on: 1 }],
      ['precondition_max', { on: null }],
      ['steering_wheel_heater', { level: 1 }],
      ['climate_on', { driver: 70 }],
      ['lock', { on: false }],
      ['honk_horn', []],
      ['honk_horn', 'loud'],
      ['close_windows', { lat: 1, lon: 2 }],
    ];
    for (const [command, params] of bad) expect(refused(command, params).reason, `${command} ${JSON.stringify(params)}`).toBe('invalid_params');
    expect(prepareCommand('seat_heater', { seat: 'rear_center', level: 0 }).body).toEqual({ seat_position: 4, level: 0 });
    expect(prepareCommand('seat_heater', { seat: 'rear_right', level: 2 }).body).toEqual({ seat_position: 5, level: 2 });
    expect(prepareCommand('set_charge_limit', { percent: 50 }).body).toEqual({ percent: 50 });
    expect(prepareCommand('set_charging_amps', { amps: 48 }).body).toEqual({ charging_amps: 48 });
  });

  it('needs the stored location to close windows, and keeps it out of the audit record', () => {
    expect(() => prepareCommand('close_windows', undefined, {})).toThrow(/location is not known/);
    expect(() => prepareCommand('close_windows', undefined, { lat: LAT })).toThrow(CommandRefused);
    const p = prepareCommand('close_windows', undefined, { lat: LAT, lng: LNG });
    expect(p.audit).toEqual({});
    expect(JSON.stringify(p.audit)).not.toContain(String(LAT));
  });
});

describe('command proxy replies', () => {
  const h = (n: number) => ({ 'x-tesla-requests': String(n) });
  it('reads what the proxy and the car answered', () => {
    expect(interpretReply(proxyOk())).toEqual({ kind: 'ok' });
    expect(interpretReply({ status: 200, body: { response: { result: false, reason: 'already_set' } }, headers: h(1) })).toEqual({ kind: 'rejected', reason: 'already_set' });
    expect(interpretReply({ status: 500, body: { response: null, error: 'vehicle rejected request: your public key has not been paired with the vehicle' }, headers: h(1) })).toEqual({ kind: 'not_paired' });
    expect(interpretReply({ status: 500, body: { error: 'vehicle unavailable: vehicle is offline or asleep' }, headers: h(1) })).toEqual({ kind: 'asleep' });
    expect(interpretReply({ status: 408, body: { error: 'timeout' }, headers: h(1) })).toEqual({ kind: 'asleep' });
    expect(interpretReply({ status: 429, body: { error: 'too many requests' }, headers: h(1) })).toEqual({ kind: 'error', status: 429, message: 'too many requests' });
    // No header: Cloud Run's own answer (not deployed, not allowed in), or no answer at all.
    expect(interpretReply({ status: 403, body: { raw: '<html>Forbidden</html>' } })).toEqual({ kind: 'unavailable', status: 403 });
    expect(interpretReply({ status: 404, body: undefined })).toEqual({ kind: 'unavailable', status: 404 });
    expect(interpretReply({ status: 0, body: { error: 'TimeoutError' } })).toEqual({ kind: 'unavailable', status: 0 });
  });

  it('counts the requests Tesla will bill', () => {
    expect(billedRequests(proxyOk(3))).toBe(3);
    expect(billedRequests({ status: 403, body: {}, headers: h(0) })).toBe(0);
    expect(billedRequests({ status: 403, body: {} })).toBe(0);
    expect(billedRequests({ status: 404, body: {} })).toBe(0);
    // Unknown: assume the most a command can cost.
    expect(billedRequests({ status: 0, body: {} })).toBe(COMMANDS.assumedRequests);
    expect(billedRequests({ status: 200, body: {}, headers: { 'x-tesla-requests': 'lots' } })).toBe(COMMANDS.assumedRequests);
  });

  it('removes anything shaped like a VIN from error text', () => {
    expect(cleanErrorText(`vehicle ${VIN} said no`)).toBe('vehicle [vin] said no');
    expect(cleanErrorText('x'.repeat(500)).length).toBe(200);
  });

  it('caches the Google ID token', async () => {
    let calls = 0;
    let clock = 0;
    const get = metadataIdToken(PROXY_BASE, (async (url: string, init: RequestInit) => {
      calls++;
      expect(url).toContain(`audience=${encodeURIComponent(PROXY_BASE)}`);
      expect(new Headers(init.headers).get('metadata-flavor')).toBe('Google');
      return new Response(`id-${calls}\n`);
    }) as unknown as typeof fetch, () => clock);
    expect(await get()).toBe('id-1');
    expect(await get()).toBe('id-1');
    clock += 50 * 60_000;
    expect(await get()).toBe('id-2');
    expect(calls).toBe(2);
  });
});

describe('command service', () => {
  it('sends an allowed command to an online car through the proxy', async () => {
    const t = await harness();
    t.car.proxyReplies = [proxyOk(2)];
    const out = await t.service.run(asOwner('climate_on'));
    expect(out).toMatchObject({ ok: true, outcome: 'sent', command: 'climate_on', state: 'online', woke: false, refreshed: true });
    expect(out.message).toBe('Sent: turn climate on.');
    expect(t.proxyCalls).toHaveLength(1);
    const call = t.proxyCalls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`${PROXY_BASE}/api/1/vehicles/${VIN}/command/auto_conditioning_start`);
    // The Tesla token for the proxy, the Google token for Cloud Run.
    expect(call.headers).toEqual({ Authorization: 'Bearer tesla-token-1', 'X-Serverless-Authorization': 'Bearer google-id-token' });
    expect(call.json).toEqual({});
    expect(t.wakes()).toBe(0);
    // One refresh of the live state, after a short pause.
    expect(t.refreshes).toEqual([VIN]);
    expect(t.sleeps).toEqual([COMMANDS.refreshDelayS * 1000]);
  });

  it('meters every signed request at the command price', async () => {
    const t = await harness();
    const before = await t.spend();
    t.car.proxyReplies = [proxyOk(3)];
    await t.service.run(asOwner('charge_stop'));
    expect(t.counts).toMatchObject({ command: 3, wake: 0, data: 0 });
    expect((await t.spend()) - before).toBeCloseTo(3 * TESLA_PRICE_USD.command, 6);
    // A warm session is a single request.
    t.car.proxyReplies = [proxyOk(1)];
    await t.service.run(asOwner('charge_start'));
    expect(t.counts.command).toBe(4);
  });

  it('leaves a sleeping car asleep unless wake was asked for', async () => {
    const t = await harness();
    t.car.state = 'asleep';
    for (const wake of [undefined, false, 'true', 1]) {
      const out = await t.service.run(asOwner('climate_on', undefined, { wake }));
      expect(out).toMatchObject({ ok: false, outcome: 'asleep', state: 'asleep', woke: false, refreshed: false });
      expect(out.message).toContain('nothing was sent and it was not woken');
    }
    expect(t.wakes()).toBe(0);
    expect(t.proxyCalls).toHaveLength(0);
    expect(t.refreshes).toHaveLength(0);
    // Nothing billable happened.
    expect(t.counts).toMatchObject({ wake: 0, command: 0, data: 0 });
    expect(t.audits().map((a) => a.outcome)).toEqual(['asleep', 'asleep', 'asleep', 'asleep']);
  });

  it('wakes when asked, waits for the car on a bounded clock, then sends', async () => {
    const t = await harness();
    t.car.state = 'asleep';
    t.car.onlineAt = t.now() + 8000;
    const started = t.now();
    const before = await t.spend();
    t.car.proxyReplies = [proxyOk(3)];
    const out = await t.service.run(asOwner('climate_on', undefined, { wake: true }));
    expect(out).toMatchObject({ ok: true, outcome: 'sent', woke: true, state: 'online' });
    expect(out.message).toContain('The car was woken first');
    expect(t.wakes()).toBe(1);
    // Looked every 3 s: asleep at 3 and 6, online at 9. Then the pause before the refresh.
    expect(t.sleeps).toEqual([3000, 3000, 3000, COMMANDS.refreshDelayS * 1000]);
    expect(t.now() - started).toBe(9000 + COMMANDS.refreshDelayS * 1000);
    expect(t.proxyCalls).toHaveLength(1);
    // One wake at $0.02 and three signed requests at $0.001.
    expect(t.counts).toMatchObject({ wake: 1, command: 3 });
    expect((await t.spend()) - before).toBeCloseTo(TESLA_PRICE_USD.wake + 3 * TESLA_PRICE_USD.command, 6);
    expect(t.audits()[0]).toMatchObject({ outcome: 'sent', wakeRequested: true, woke: true });
  });

  it('gives up after the wake timeout and sends nothing', async () => {
    const t = await harness();
    t.car.state = 'asleep';
    const started = t.now();
    const out = await t.service.run(asOwner('charge_start', undefined, { wake: true }));
    expect(out).toMatchObject({ ok: false, outcome: 'wake_failed', woke: true, state: 'asleep' });
    expect(out.message).toContain(`${COMMANDS.wakeTimeoutS} seconds`);
    expect(t.now() - started).toBe(COMMANDS.wakeTimeoutS * 1000);
    expect(t.sleeps).toHaveLength(COMMANDS.wakeTimeoutS / COMMANDS.wakePollS);
    expect(t.wakes()).toBe(1);
    expect(t.proxyCalls).toHaveLength(0);
    expect(t.counts).toMatchObject({ wake: 1, command: 0 });
    expect(t.audits()[0]).toMatchObject({ outcome: 'wake_failed', woke: true });
  });

  it('says the key is not paired, with the link, before waking or sending', async () => {
    const t = await harness();
    t.car.paired = false;
    t.car.state = 'asleep';
    const out = await t.service.run(asOwner('climate_on', undefined, { wake: true }));
    expect(out).toMatchObject({ ok: false, outcome: 'key_not_paired', woke: false, pairingUrl: 'https://tesla.com/_ak/wattwise-tesla-4821.web.app' });
    expect(out.message).toContain('https://tesla.com/_ak/wattwise-tesla-4821.web.app');
    expect(t.wakes()).toBe(0);
    expect(t.proxyCalls).toHaveLength(0);
    expect(t.counts).toMatchObject({ wake: 0, command: 0 });
    expect(t.store.docs.get(`vehicles/${VIN}`)!.commandAccess).toMatchObject({ keyPaired: false, protocolRequired: true });
    expect(t.audits()[0]).toMatchObject({ outcome: 'key_not_paired' });

    // Once paired, the next try (after the short unpaired cache) goes through.
    t.car.paired = true;
    t.car.state = 'online';
    t.advance((COMMANDS.unpairedTtlS + 1) * 1000);
    expect(await t.service.run(asOwner('climate_on'))).toMatchObject({ outcome: 'sent' });
    expect(t.store.docs.get(`vehicles/${VIN}`)!.commandAccess).toMatchObject({ keyPaired: true });
  });

  it('believes the car when it says the key is gone', async () => {
    const t = await harness();
    expect(await t.service.run(asOwner('lock'))).toMatchObject({ outcome: 'sent' });
    t.car.proxyReplies = [{ status: 500, body: { response: null, error: 'vehicle rejected request: your public key has not been paired with the vehicle' }, headers: { 'x-tesla-requests': '1' } }];
    const out = await t.service.run(asOwner('lock'));
    expect(out).toMatchObject({ ok: false, outcome: 'key_not_paired', pairingUrl: COMMANDS.pairingUrl });
    expect(t.store.docs.get(`vehicles/${VIN}`)!.commandAccess).toMatchObject({ keyPaired: false });
    expect(t.car.fleetStatusCalls).toBe(1); // the paired answer had been cached
  });

  it('still tries when Tesla will not say whether the key is paired', async () => {
    const t = await harness();
    t.car.fleetStatusFails = true;
    expect(await t.service.run(asOwner('flash_lights'))).toMatchObject({ outcome: 'sent' });
  });

  it(`allows ${COMMANDS.rateLimit} commands per person in ${COMMANDS.rateWindowS / 60} minutes`, async () => {
    const t = await harness();
    t.car.state = 'asleep'; // the cheapest outcome; refused and unsent requests count too
    for (let i = 0; i < COMMANDS.rateLimit - 1; i++) {
      expect((await t.service.run(asOwner('climate_on'))).outcome).toBe('asleep');
      t.advance(1000);
    }
    await expect(t.service.run(asOwner('door_unlock'))).rejects.toBeInstanceOf(CommandRefused);
    const teslaBefore = t.teslaCalls.length;
    const over = await t.service.run(asOwner('climate_on'));
    expect(over).toMatchObject({ ok: false, outcome: 'rate_limited' });
    expect(over.retryAfterS).toBeGreaterThan(COMMANDS.rateWindowS - 30);
    expect(over.retryAfterS).toBeLessThanOrEqual(COMMANDS.rateWindowS);
    expect(over.auditId).toBeUndefined();
    // Not even the allowlist is consulted, and Tesla hears nothing.
    expect((await t.service.run(asOwner('door_unlock'))).outcome).toBe('rate_limited');
    expect(t.teslaCalls.length).toBe(teslaBefore);
    expect(t.audits()).toHaveLength(COMMANDS.rateLimit);
    // Someone else in the household is not affected.
    expect((await t.service.run({ ...asOwner('climate_on'), uid: 'member1', role: 'member' })).outcome).toBe('asleep');
    // The window slides.
    t.advance(COMMANDS.rateWindowS * 1000);
    expect((await t.service.run(asOwner('climate_on'))).outcome).toBe('asleep');
  });

  it('stops at the spend cap', async () => {
    const t = await harness({ spentUsd: BUDGET.manualHardCapUsd - 0.001 });
    const out = await t.service.run(asOwner('climate_on', undefined, { wake: true }));
    expect(out).toMatchObject({ ok: false, outcome: 'throttled', woke: false });
    expect(out.message).toContain('allowance');
    expect(t.teslaCalls).toHaveLength(0);
    expect(t.proxyCalls).toHaveLength(0);
    expect(t.audits()[0]).toMatchObject({ outcome: 'throttled' });
  });

  it('will not pay for a wake that would pass the cap, but still sends to an awake car', async () => {
    const t = await harness({ spentUsd: BUDGET.manualHardCapUsd - 0.01 });
    t.car.state = 'asleep';
    const out = await t.service.run(asOwner('climate_on', undefined, { wake: true }));
    expect(out).toMatchObject({ ok: false, outcome: 'throttled', woke: false });
    expect(out.message).toContain('was not woken');
    expect(t.wakes()).toBe(0);
    t.car.state = 'online';
    expect(await t.service.run(asOwner('climate_on'))).toMatchObject({ outcome: 'sent' });
  });

  it('writes one audit entry per command, without the location', async () => {
    const t = await harness();
    const out = await t.service.run({ ...asOwner('close_windows'), via: 'mcp', client: 'Claude', uid: 'member1', role: 'member' });
    expect(out.outcome).toBe('sent');
    // The location went to the proxy, for Tesla...
    expect(t.proxyCalls[0]!.json).toEqual({ command: 'close', lat: LAT, lon: LNG });
    await t.service.run(asOwner('set_temperature', { driver: 70, passenger: 68 }));
    const audits = t.audits();
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ uid: 'member1', role: 'member', via: 'mcp', client: 'Claude', command: 'close_windows', params: {}, outcome: 'sent', wakeRequested: false, woke: false });
    expect(audits[0]!.at.toMillis()).toBeGreaterThan(0);
    expect(audits[1]).toMatchObject({ uid: 'owner', role: 'owner', via: 'app', command: 'set_temperature', params: { driverC: 21, passengerC: 20 }, outcome: 'sent' });
    expect(audits[1]!.client).toBeUndefined();
    expect(out.auditId).toMatch(/^\d+_[0-9a-f]{8}$/);
    // ...and nowhere else.
    const stored = JSON.stringify(audits);
    for (const secret of [String(LAT), String(LNG), 'tesla-token', 'google-id-token']) expect(stored).not.toContain(secret);
  });

  it('records a refused command and sends nothing', async () => {
    const t = await harness();
    await expect(t.service.run(asOwner('door_unlock'))).rejects.toThrow(/never unlocks/);
    t.advance(1000);
    await expect(t.service.run(asOwner('set_charge_limit', { percent: 20 }))).rejects.toBeInstanceOf(CommandRefused);
    t.advance(1000);
    await expect(t.service.run(asOwner('x'.repeat(200) + '<b>'))).rejects.toBeInstanceOf(CommandRefused);
    expect(t.teslaCalls).toHaveLength(0);
    expect(t.proxyCalls).toHaveLength(0);
    const audits = t.audits();
    expect(audits.map((a) => [a.command, a.outcome, a.detail])).toEqual([
      ['door_unlock', 'refused', 'not_allowed'],
      ['set_charge_limit', 'refused', 'invalid_params'],
      ['x'.repeat(40), 'refused', 'not_allowed'],
    ]);
    expect(audits.every((a) => JSON.stringify(a.params) === '{}')).toBe(true);
  });

  it('refuses sold, unlinked and unknown vehicles', async () => {
    const t = await harness();
    await expect(t.service.run({ ...asOwner('climate_on'), vin: SOLD_VIN })).rejects.toBeInstanceOf(VehicleRefused);
    await expect(t.service.run({ ...asOwner('climate_on'), vin: 'TESTVIN0000000009' })).rejects.toThrow('Unknown vehicle.');
    await expect(t.service.run({ ...asOwner('climate_on'), vin: '../private/teslaAuth' })).rejects.toThrow('Unknown vehicle.');
    await t.store.doc(`vehicles/${VIN}`).set({ linked: false }, { merge: true });
    await expect(t.service.run(asOwner('climate_on'))).rejects.toThrow(/not linked/);
    expect(t.teslaCalls).toHaveLength(0);
    expect(t.proxyCalls).toHaveLength(0);
  });

  it('reports what the car and Tesla answered, in words, without the VIN', async () => {
    const t = await harness();
    t.car.proxyReplies = [{ status: 200, body: { response: { result: false, reason: 'already_set' } }, headers: { 'x-tesla-requests': '1' } }];
    const declined = await t.service.run(asOwner('set_charge_limit', { percent: 80 }));
    expect(declined).toMatchObject({ ok: false, outcome: 'rejected', refreshed: false });
    expect(declined.message).toBe('The car received the command and declined it: already_set.');

    t.car.proxyReplies = [{ status: 500, body: { response: null, error: `internal error for ${VIN}` }, headers: { 'x-tesla-requests': '2' } }];
    const failed = await t.service.run(asOwner('honk_horn'));
    expect(failed).toMatchObject({ ok: false, outcome: 'tesla_error' });
    expect(failed.message).toContain('internal error for [vin]');
    expect(failed.message).not.toContain(VIN);

    t.car.proxyReplies = [{ status: 500, body: { error: 'vehicle unavailable: vehicle is offline or asleep' }, headers: { 'x-tesla-requests': '1' } }];
    expect(await t.service.run(asOwner('honk_horn'))).toMatchObject({ outcome: 'asleep', state: 'asleep' });
    expect(t.refreshes).toHaveLength(0);
    expect(t.audits().map((a) => a.outcome)).toEqual(['rejected', 'tesla_error', 'asleep']);
    expect(JSON.stringify(t.audits())).not.toContain(VIN);
  });

  it('says so when the command service cannot be reached, and bills nothing', async () => {
    const t = await harness();
    t.car.proxyReplies = [{ status: 403, body: { raw: '<html>403 Forbidden</html>' } }];
    const out = await t.service.run(asOwner('climate_on'));
    expect(out).toMatchObject({ ok: false, outcome: 'unavailable' });
    expect(out.message).toContain('could not be reached');
    expect(t.counts.command).toBe(0);
  });

  it('gets a fresh Tesla token once when Tesla rejects the old one', async () => {
    const t = await harness();
    t.car.proxyReplies = [{ status: 401, body: { error: 'token expired' }, headers: { 'x-tesla-requests': '1' } }, proxyOk(1)];
    expect(await t.service.run(asOwner('climate_on'))).toMatchObject({ outcome: 'sent' });
    expect(t.proxyCalls.map((c) => c.headers!.Authorization)).toEqual(['Bearer tesla-token-1', 'Bearer tesla-token-2']);
    expect(t.counts.command).toBe(2);
  });

  it('logs the command name and the outcome only', async () => {
    const t = await harness();
    await t.service.run(asOwner('set_temperature', { driver: 71 }));
    await t.service.run(asOwner('close_windows'));
    await expect(t.service.run(asOwner('door_unlock'))).rejects.toBeInstanceOf(CommandRefused);
    expect(t.logs).toEqual([
      { message: 'command', fields: { command: 'set_temperature', outcome: 'sent' } },
      { message: 'command', fields: { command: 'close_windows', outcome: 'sent' } },
      { message: 'command', fields: { command: 'door_unlock', outcome: 'refused' } },
    ]);
  });
});

describe('command readiness', () => {
  it('is ready when the account is linked with command scopes and the key is on the car', async () => {
    const t = await harness();
    const st = await t.service.status(VIN);
    expect(st).toMatchObject({ ready: true, linked: true, scopesOk: true, keyPaired: true, protocolRequired: true, state: 'online', pairingUrl: COMMANDS.pairingUrl, checkedAt: t.now() });
    expect(st.reason).toBeUndefined();
    expect(st.commands.map((c) => c.name)).toEqual(COMMAND_NAMES);
    expect(st.commands.find((c) => c.name === 'seat_heater')).toMatchObject({ group: 'climate', label: 'Set a seat heater' });
    // Asking Tesla never touches the car.
    expect(t.wakes()).toBe(0);
    expect(t.counts).toMatchObject({ wake: 0, command: 0, data: 0 });
  });

  it('caches the answer on the vehicle document: a day when paired, a minute when not', async () => {
    const t = await harness();
    await t.service.status(VIN);
    t.advance(3600_000);
    await t.service.status(VIN);
    expect(t.car.fleetStatusCalls).toBe(1);
    // refresh asks again, but not twice within seconds.
    await t.service.status(VIN, true);
    await t.service.status(VIN, true);
    expect(t.car.fleetStatusCalls).toBe(2);

    const u = await harness();
    u.car.paired = false;
    const st = await u.service.status(VIN);
    expect(st).toMatchObject({ ready: false, keyPaired: false, linked: true, scopesOk: true });
    expect(st.reason).toContain(COMMANDS.pairingUrl);
    u.advance(30_000);
    await u.service.status(VIN);
    expect(u.car.fleetStatusCalls).toBe(1);
    u.car.paired = true;
    u.advance(31_000);
    expect(await u.service.status(VIN)).toMatchObject({ ready: true, keyPaired: true });
    expect(u.car.fleetStatusCalls).toBe(2);
  });

  it('explains a link without command permission, an unlinked account and a sold car', async () => {
    const t = await harness({ scopes: ['openid', 'offline_access', 'vehicle_device_data'] });
    const st = await t.service.status(VIN);
    expect(st).toMatchObject({ ready: false, scopesOk: false, keyPaired: true });
    expect(st.reason).toContain('permission to send commands');

    await t.store.doc('private/teslaAuth').delete();
    expect(await t.service.status(VIN)).toMatchObject({ ready: false, linked: false, keyPaired: null });
    const calls = t.car.fleetStatusCalls;
    expect(await t.service.status(SOLD_VIN)).toMatchObject({ ready: false, linked: false });
    expect(t.car.fleetStatusCalls).toBe(calls);
    await expect(t.service.status('TESTVIN0000000009')).rejects.toBeInstanceOf(VehicleRefused);
  });

  it('says it does not know when Tesla does not answer', async () => {
    const t = await harness();
    t.car.fleetStatusFails = true;
    const st = await t.service.status(VIN);
    expect(st).toMatchObject({ ready: false, keyPaired: null, checkedAt: null });
    expect(st.reason).toContain('Try again');
  });
});
