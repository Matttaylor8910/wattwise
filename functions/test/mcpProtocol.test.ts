/** JSON-RPC handling of the MCP endpoint, with stub tools and a stub token check. */
import { describe, expect, it } from 'vitest';
import { McpProtocol, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, PARSE_ERROR, PROTOCOL_VERSIONS, type RpcResponse } from '../src/mcp/protocol';
import { buildTools, INSTRUCTIONS } from '../src/mcp/tools';
import { ToolError, type Principal, type ToolDef } from '../src/mcp/types';
import { FakeFirestore, FakeRes, fakeReq } from './mcpHelpers';

const WHO: Principal = { uid: 'owner', role: 'owner', scopes: ['read'], clientId: 'c1', clientName: 'Test Client' };
const AUTH = { Authorization: 'Bearer good' };

const tool = (name: string, run: ToolDef['run']): ToolDef => ({
  name,
  title: name,
  description: `${name} tool`,
  inputSchema: { type: 'object', properties: {} },
  run,
});

const tools: ToolDef[] = [
  tool('echo', async (args, who) => ({ args, role: who.role })),
  tool('text', async () => 'plain words'),
  tool('refuse', async () => {
    throw new ToolError('No vehicle matches "x".');
  }),
  tool('crash', async () => {
    throw new Error('secret internal detail');
  }),
];

function setup(): { post: (body: unknown, headers?: Record<string, string>) => Promise<FakeRes>; logs: { level: string; message: string; fields?: Record<string, unknown> }[]; protocol: McpProtocol } {
  const logs: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const protocol = new McpProtocol({
    tools,
    verifyAccessToken: async (token) => (token === 'good' ? WHO : undefined),
    log: (level, message, fields) => logs.push({ level, message, fields }),
  });
  const post = async (body: unknown, headers: Record<string, string> = AUTH): Promise<FakeRes> => {
    const res = new FakeRes();
    await protocol.handlePost(fakeReq('POST', '/api/mcp', { body, headers }), res);
    return res;
  };
  return { post, logs, protocol };
}

const rpc = (method: string, params?: unknown, id: number | string = 1): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
/** A notification: a message with no id, which gets no answer. */
const note = (method: string): Record<string, unknown> => ({ jsonrpc: '2.0', method });

describe('mcp protocol', () => {
  it('initializes with the version asked for when it is supported', async () => {
    const { post } = setup();
    const res = await post(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
    expect(res.statusCode).toBe(200);
    const body = res.body as RpcResponse;
    expect(body).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(body.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'wattwise' },
      instructions: INSTRUCTIONS,
    });
  });

  it('falls back to its newest version for one it does not know', async () => {
    const { post } = setup();
    const res = await post(rpc('initialize', { protocolVersion: '1999-01-01' }));
    expect((res.body as RpcResponse).result).toMatchObject({ protocolVersion: PROTOCOL_VERSIONS[0] });
    const none = await post(rpc('initialize'));
    expect((none.body as RpcResponse).result).toMatchObject({ protocolVersion: PROTOCOL_VERSIONS[0] });
  });

  it('explains the data model in its instructions', () => {
    for (const word of ['read-only', 'sold', 'history-only', 'last 4', 'miles', 'kWh', 'timezone', 'rebuiltFromBill', 'estimated']) {
      expect(INSTRUCTIONS).toContain(word);
    }
  });

  it('answers ping', async () => {
    const { post } = setup();
    expect((await post(rpc('ping', undefined, 'abc'))).body).toEqual({ jsonrpc: '2.0', id: 'abc', result: {} });
  });

  it('lists tools as read-only', async () => {
    const { post } = setup();
    const res = await post(rpc('tools/list'));
    const listed = ((res.body as RpcResponse).result as { tools: Record<string, any>[] }).tools;
    expect(listed.map((t) => t.name)).toEqual(['echo', 'text', 'refuse', 'crash']);
    for (const t of listed) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it('calls a tool and returns text plus structured content', async () => {
    const { post, logs } = setup();
    const res = await post(rpc('tools/call', { name: 'echo', arguments: { vehicle: 'Testcar' } }));
    const result = (res.body as RpcResponse).result as Record<string, any>;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ args: { vehicle: 'Testcar' }, role: 'owner' });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    // The log names the tool and never its arguments or result.
    expect(JSON.stringify(logs)).toContain('echo');
    expect(JSON.stringify(logs)).not.toContain('Testcar');
  });

  it('returns a string result as text only, and treats missing or odd arguments as none', async () => {
    const { post } = setup();
    const text = (await post(rpc('tools/call', { name: 'text' }))).body as RpcResponse;
    expect(text.result).toEqual({ content: [{ type: 'text', text: 'plain words' }] });
    const odd = (await post(rpc('tools/call', { name: 'echo', arguments: ['not', 'an', 'object'] }))).body as RpcResponse;
    expect((odd.result as Record<string, any>).structuredContent.args).toEqual({});
  });

  it('reports a tool refusal in words the model can read', async () => {
    const { post } = setup();
    const res = (await post(rpc('tools/call', { name: 'refuse' }))).body as RpcResponse;
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({ isError: true, content: [{ type: 'text', text: 'No vehicle matches "x".' }] });
  });

  it('hides the detail of an unexpected failure', async () => {
    const { post, logs } = setup();
    const res = (await post(rpc('tools/call', { name: 'crash' }))).body as RpcResponse;
    const result = res.result as Record<string, any>;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('secret internal detail');
    expect(logs.some((l) => l.level === 'error')).toBe(true);
  });

  it('reports an unknown tool as a tool error and a missing name as invalid params', async () => {
    const { post } = setup();
    const unknown = (await post(rpc('tools/call', { name: 'start_climate' }))).body as RpcResponse;
    expect((unknown.result as Record<string, any>).isError).toBe(true);
    expect((unknown.result as Record<string, any>).content[0].text).toContain('Unknown tool');
    const missing = (await post(rpc('tools/call', {}))).body as RpcResponse;
    expect(missing.error?.code).toBe(INVALID_PARAMS);
  });

  it('rejects an unknown method', async () => {
    const { post } = setup();
    const res = (await post(rpc('resources/list'))).body as RpcResponse;
    expect(res).toMatchObject({ id: 1, error: { code: METHOD_NOT_FOUND } });
  });

  it('accepts notifications without answering', async () => {
    const { post } = setup();
    const res = await post(note('notifications/initialized'));
    expect(res.statusCode).toBe(202);
    expect(res.body).toBeUndefined();
    expect((await post(note('something/unknown'))).statusCode).toBe(202);
  });

  it('answers a batch in order, leaving notifications out', async () => {
    const { post } = setup();
    const res = await post([rpc('ping', undefined, 1), note('notifications/initialized'), rpc('nope', undefined, 2), rpc('tools/call', { name: 'text' }, 3)]);
    const body = res.body as RpcResponse[];
    expect(body.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(body[1]!.error?.code).toBe(METHOD_NOT_FOUND);
  });

  it('rejects malformed input', async () => {
    const { post } = setup();
    const parse = await post('{not json');
    expect(parse.statusCode).toBe(400);
    expect((parse.body as RpcResponse).error?.code).toBe(PARSE_ERROR);
    expect(((await post(undefined)).body as RpcResponse).error?.code).toBe(INVALID_REQUEST);
    expect(((await post([])).body as RpcResponse).error?.code).toBe(INVALID_REQUEST);
    expect(((await post(Array.from({ length: 21 }, (_, i) => rpc('ping', undefined, i)))).body as RpcResponse).error?.code).toBe(INVALID_REQUEST);
    expect(((await post({ id: 4, method: 'ping' })).body as RpcResponse).error?.code).toBe(INVALID_REQUEST);
    expect(((await post({ jsonrpc: '2.0', id: 5 })).body as RpcResponse).error?.code).toBe(INVALID_REQUEST);
    expect(((await post([42])).body as RpcResponse[])[0]!.error?.code).toBe(INVALID_REQUEST);
    // A JSON string body is parsed too.
    expect((await post(JSON.stringify(rpc('ping')))).body).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('turns a failure outside a tool into an internal error', async () => {
    const protocol = new McpProtocol({ tools, verifyAccessToken: async () => WHO });
    protocol.handleMessage = async () => {
      throw new Error('boom');
    };
    const res = new FakeRes();
    await protocol.handlePost(fakeReq('POST', '/api/mcp', { body: rpc('ping', undefined, 9), headers: AUTH }), res);
    expect(res.body).toMatchObject({ id: 9, error: { code: INTERNAL_ERROR, message: 'Internal error' } });
  });

  it('refuses a request without a valid bearer token', async () => {
    const { post } = setup();
    const attempts: Record<string, string>[] = [{}, { Authorization: 'Bearer bad' }, { Authorization: 'Basic good' }];
    for (const headers of attempts) {
      const res = await post(rpc('tools/list'), headers);
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    }
  });

  it('ships a real tool list that is well formed and has nothing that writes', () => {
    const real = buildTools({
      fs: new FakeFirestore().asFirestore(),
      now: Date.now,
      config: async () => ({ timezone: 'America/Boise', currency: 'USD' as const }),
      places: async () => [],
    });
    const names = real.map((t) => t.name);
    expect(names).toEqual([
      'list_vehicles', 'get_vehicle_status', 'list_drives', 'get_drive', 'list_charges', 'get_charge',
      'list_trips', 'get_trip', 'get_stats', 'monthly_summary', 'whoami',
    ]);
    expect(new Set(names).size).toBe(names.length);
    for (const t of real) {
      expect(t.name).toMatch(/^(list|get|monthly|whoami)/);
      expect(t.description.length).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe('object');
      for (const required of t.inputSchema.required ?? []) expect(t.inputSchema.properties).toHaveProperty(required);
    }
  });
});
