/**
 * The MCP command tools: who may see and call them (the `control` scope), how
 * they are described to a model, and that they reach the car only through the
 * command service. Tesla and the proxy are fakes (commandHelpers.ts).
 */
import { describe, expect, it } from 'vitest';
import { COMMAND_NAMES, commandsIn } from '../src/commands/allowlist';
import { COMMANDS } from '../src/config';
import { McpProtocol, type RpcResponse } from '../src/mcp/protocol';
import { buildTools, INSTRUCTIONS, type CommandApi } from '../src/mcp/tools';
import type { Principal } from '../src/mcp/types';
import { VIN, harness, type Harness } from './commandHelpers';
import { FakeRes, fakeReq } from './mcpHelpers';

const READER: Principal = { uid: 'member1', role: 'member', scopes: ['read'], clientId: 'c1', clientName: 'Old Connection' };
const CONTROLLER: Principal = { uid: 'owner', role: 'owner', scopes: ['read', 'control'], clientId: 'c2', clientName: 'Claude' };
const DATA_TOOLS = ['list_vehicles', 'get_vehicle_status', 'list_drives', 'get_drive', 'list_charges', 'get_charge', 'list_trips', 'get_trip', 'get_stats', 'monthly_summary', 'whoami'];
const COMMAND_TOOLS = ['get_command_readiness', 'climate_command', 'charging_command', 'vehicle_command'];

interface Setup {
  t: Harness;
  logs: { level: string; message: string; fields?: Record<string, unknown> }[];
  list: (token: string) => Promise<Record<string, any>[]>;
  call: (token: string, name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; text: string; data?: Record<string, any> }>;
  /** Calls that reached the command service. */
  reached: () => number;
}

async function setup(): Promise<Setup> {
  const t = await harness();
  let reached = 0;
  const commands: CommandApi = {
    run: (req) => {
      reached++;
      return t.service.run(req);
    },
    status: (vin, refresh) => {
      reached++;
      return t.service.status(vin, refresh);
    },
  };
  const logs: Setup['logs'] = [];
  const protocol = new McpProtocol({
    tools: buildTools({ fs: t.store.asFirestore(), now: t.now, config: async () => ({ timezone: 'America/Boise', currency: 'USD' }), places: async () => [], commands }),
    verifyAccessToken: async (token) => (token === 'read-token' ? READER : token === 'control-token' ? CONTROLLER : undefined),
    log: (level, message, fields) => logs.push({ level, message, fields }),
  });
  const post = async (token: string, method: string, params?: unknown): Promise<any> => {
    const res = new FakeRes();
    await protocol.handlePost(fakeReq('POST', '/api/mcp', { body: { jsonrpc: '2.0', id: 1, method, params }, headers: { Authorization: `Bearer ${token}` } }), res);
    expect(res.statusCode).toBe(200);
    return (res.body as RpcResponse).result;
  };
  return {
    t,
    logs,
    list: async (token) => (await post(token, 'tools/list')).tools,
    call: async (token, name, args = {}) => {
      const r = await post(token, 'tools/call', { name, arguments: args });
      return { isError: r.isError, text: r.content[0].text, data: r.structuredContent };
    },
    reached: () => reached,
  };
}

describe('mcp command tools', () => {
  it('shows a read-only connection exactly the tools it always had', async () => {
    const s = await setup();
    expect((await s.list('read-token')).map((t) => t.name)).toEqual(DATA_TOOLS);
    expect((await s.list('control-token')).map((t) => t.name)).toEqual([...DATA_TOOLS, ...COMMAND_TOOLS]);
  });

  it('refuses every command tool to a read-only token, before anything runs', async () => {
    const s = await setup();
    for (const name of COMMAND_TOOLS) {
      const out = await s.call('read-token', name, { command: 'climate_on', wake: true });
      expect(out.isError, name).toBe(true);
      expect(out.text).toContain('read-only');
      expect(out.text).toContain('Also allow sending commands');
    }
    expect(s.reached()).toBe(0);
    expect(s.t.teslaCalls).toHaveLength(0);
    expect(s.t.proxyCalls).toHaveLength(0);
    expect(s.t.audits()).toHaveLength(0);
    expect(s.logs.filter((l) => l.message === 'mcp tool refused')).toHaveLength(COMMAND_TOOLS.length);
    // The data tools still work for it.
    expect((await s.call('read-token', 'list_vehicles')).isError).toBeUndefined();
  });

  it('shows nothing to a token that holds no scope at all', async () => {
    const s = await setup();
    // A principal is whatever its token says: no scope, no tool.
    const none: Principal = { ...READER, scopes: [] };
    const protocol = new McpProtocol({ tools: buildTools({ fs: s.t.store.asFirestore(), now: s.t.now, config: async () => ({ timezone: 'UTC', currency: 'USD' }), places: async () => [] }), verifyAccessToken: async () => none });
    const res = new FakeRes();
    await protocol.handlePost(fakeReq('POST', '/api/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { Authorization: 'Bearer x' } }), res);
    expect(((res.body as RpcResponse).result as { tools: unknown[] }).tools).toEqual([]);
  });

  it('has only the data tools when no command service is given', () => {
    const tools = buildTools({ fs: undefined as never, now: Date.now, config: async () => ({ timezone: 'UTC', currency: 'USD' }), places: async () => [] });
    expect(tools.map((t) => t.name)).toEqual(DATA_TOOLS);
  });

  it('annotates the command tools as actions, and the data tools as reads', async () => {
    const s = await setup();
    const tools = Object.fromEntries((await s.list('control-token')).map((t) => [t.name, t]));
    for (const name of DATA_TOOLS) expect(tools[name]!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(tools.climate_command!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(tools.charging_command!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(tools.vehicle_command!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(tools.get_command_readiness!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  });

  it('offers exactly the allowlist, split over three tools, and nothing forbidden', async () => {
    const s = await setup();
    const tools = Object.fromEntries((await s.list('control-token')).map((t) => [t.name, t]));
    expect(tools.climate_command!.inputSchema.properties.command.enum).toEqual(commandsIn('climate'));
    expect(tools.charging_command!.inputSchema.properties.command.enum).toEqual(commandsIn('charging'));
    expect(tools.vehicle_command!.inputSchema.properties.command.enum).toEqual(commandsIn('vehicle'));
    const offered = ['climate_command', 'charging_command', 'vehicle_command'].flatMap((n) => tools[n]!.inputSchema.properties.command.enum as string[]);
    expect(offered.sort()).toEqual([...COMMAND_NAMES].sort());
    for (const name of offered) expect(name).not.toMatch(/unlock|trunk|frunk|tonneau|start_drive|summon/);
    expect(Object.keys(tools.climate_command!.inputSchema.properties).sort()).toEqual(['command', 'driver', 'level', 'on', 'passenger', 'seat', 'unit', 'vehicle', 'wake']);
    expect(Object.keys(tools.charging_command!.inputSchema.properties).sort()).toEqual(['amps', 'command', 'percent', 'vehicle', 'wake']);
    expect(tools.climate_command!.inputSchema.properties.on.description).toContain('For precondition_max, steering_wheel_heater:');
    for (const n of ['climate_command', 'charging_command', 'vehicle_command']) {
      expect(tools[n]!.inputSchema.required).toEqual(['command']);
      expect(tools[n]!.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('tells the model to confirm everything except climate, and what it can never do', async () => {
    const s = await setup();
    const tools = Object.fromEntries((await s.list('control-token')).map((t) => [t.name, t]));
    expect(tools.climate_command!.description).toContain('no extra confirmation is needed');
    for (const n of ['charging_command', 'vehicle_command']) {
      expect(tools[n]!.description).toContain('tell the person exactly what you will send and get a clear yes');
    }
    for (const n of ['climate_command', 'charging_command', 'vehicle_command']) {
      expect(tools[n]!.description).toContain('cannot unlock the car');
      expect(tools[n]!.description).toContain('real car');
      expect(tools[n]!.inputSchema.properties.wake.description).toContain('Default false');
    }
    for (const phrase of ['get a clear yes from the person first', 'Climate commands may be sent as soon as the person asks', 'ask before waking', 'never unlock', 'read-only']) {
      expect(INSTRUCTIONS.toLowerCase()).toContain(phrase.toLowerCase());
    }
  });

  it('sends a climate command for a connection with control, and records who and how', async () => {
    const s = await setup();
    const out = await s.call('control-token', 'climate_command', { command: 'set_temperature', driver: 70, vehicle: 'Testcar' });
    expect(out.isError).toBeUndefined();
    expect(out.data).toMatchObject({ ok: true, outcome: 'sent', command: 'set_temperature', carState: 'online', vehicle: { name: 'Testcar', vinLast4: '0001' } });
    expect(out.data!.message).toBe('Sent: set the cabin temperature.');
    expect(s.t.proxyCalls).toHaveLength(1);
    expect(s.t.proxyCalls[0]!.url.endsWith('/command/set_temps')).toBe(true);
    expect(s.t.proxyCalls[0]!.json).toEqual({ driver_temp: 21, passenger_temp: 21 });
    expect(s.t.audits()[0]).toMatchObject({ uid: 'owner', role: 'owner', via: 'mcp', client: 'Claude', command: 'set_temperature', outcome: 'sent' });
    // Results and logs carry the last 4 of the VIN at most.
    expect(out.text).not.toContain(VIN);
    expect(JSON.stringify(s.logs)).not.toContain(VIN);
    expect(JSON.stringify(s.logs)).not.toContain('70');
  });

  it('never wakes unless the model passes wake, and says what happened either way', async () => {
    const s = await setup();
    s.t.car.state = 'asleep';
    const asleep = await s.call('control-token', 'climate_command', { command: 'climate_on' });
    expect(asleep.data).toMatchObject({ ok: false, outcome: 'asleep', carState: 'asleep' });
    expect(asleep.data!.message).toContain('not woken');
    expect(asleep.data!.wokeTheCar).toBeUndefined();
    expect(s.t.wakes()).toBe(0);
    // "true" as text is not a yes.
    await s.call('control-token', 'climate_command', { command: 'climate_on', wake: 'true' });
    expect(s.t.wakes()).toBe(0);
    s.t.car.onlineAt = s.t.now() + 5000;
    const woken = await s.call('control-token', 'climate_command', { command: 'climate_on', wake: true });
    expect(woken.data).toMatchObject({ ok: true, outcome: 'sent', wokeTheCar: true, statusRefreshed: true });
    expect(s.t.wakes()).toBe(1);
  });

  it('hands the pairing link to the model when the key is not on the car', async () => {
    const s = await setup();
    s.t.car.paired = false;
    const out = await s.call('control-token', 'vehicle_command', { command: 'lock' });
    expect(out.data).toMatchObject({ ok: false, outcome: 'key_not_paired', pairingUrl: COMMANDS.pairingUrl });
    const ready = await s.call('control-token', 'get_command_readiness');
    expect(ready.data).toMatchObject({ ready: false, keyOnCar: false, pairingUrl: COMMANDS.pairingUrl, teslaAccountLinked: true, commandPermissionGranted: true });
    expect(ready.data!.commands.vehicle_command).toEqual(commandsIn('vehicle'));
    expect(ready.data!.never).toContain('cannot unlock');
    expect(s.t.proxyCalls).toHaveLength(0);
    expect(s.t.wakes()).toBe(0);
  });

  it('refuses commands from another tool, forbidden ones and bad parameters in plain words', async () => {
    const s = await setup();
    const cases: [string, Record<string, unknown>, string][] = [
      ['climate_command', { command: 'lock' }, 'command must be one of: climate_on'],
      ['vehicle_command', { command: 'door_unlock' }, 'cannot unlock the car'],
      ['vehicle_command', { command: 'unlock' }, 'cannot unlock the car'],
      ['vehicle_command', { command: 'actuate_trunk' }, 'command must be one of: lock'],
      ['vehicle_command', {}, 'command must be one of: lock'],
      ['charging_command', { command: 'set_charge_limit', percent: 30 }, 'percent must be a whole number from 50 to 100'],
      ['charging_command', { command: 'charge_start', percent: 80 }, 'charge_start does not take "percent"'],
      ['climate_command', { command: 'set_temperature', driver: 22 }, 'for Celsius pass unit "C"'],
      ['climate_command', { command: 'climate_on', vehicle: 'Oldcar' }, 'not linked to the Tesla account'],
      ['climate_command', { command: 'climate_on', vehicle: 'Nope' }, 'No vehicle matches'],
    ];
    for (const [tool, args, words] of cases) {
      const out = await s.call('control-token', tool, args);
      expect(out.isError, JSON.stringify(args)).toBe(true);
      expect(out.text).toContain(words);
    }
    expect(s.t.proxyCalls).toHaveLength(0);
    expect(s.t.wakes()).toBe(0);
  });

  it('says in whoami what kind of connection this is', async () => {
    const s = await setup();
    expect((await s.call('read-token', 'whoami')).data!.access).toContain('read-only');
    const control = (await s.call('control-token', 'whoami')).data!.access as string;
    expect(control).toContain('sending commands');
    expect(control).toContain('Never unlock');
  });
});
