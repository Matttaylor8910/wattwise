/**
 * MCP over Streamable HTTP, the stateless kind: each POST carries one JSON-RPC
 * message (or a batch), the answer is plain JSON, and there is no session or
 * event stream to keep alive. Enough for a server of tools, and it suits a
 * function that sleeps between calls.
 *
 * Spec: modelcontextprotocol.io/specification/2025-06-18/basic/transports
 */
import { MCP_PATH, publicBase } from './config';
import { INSTRUCTIONS } from './tools';
import { ToolError, type HttpReq, type HttpRes, type Principal, type ToolDef } from './types';

export const SERVER_NAME = 'wattwise';
export const SERVER_VERSION = '1.0.0';
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface ProtocolDeps {
  tools: readonly ToolDef[];
  verifyAccessToken(token: string): Promise<Principal | undefined>;
  log?: (level: 'info' | 'error', message: string, fields?: Record<string, unknown>) => void;
}

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

const MAX_BATCH = 20;

function ok(id: string | number | null, result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: string | number | null, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** The 401 that tells a client where to find the OAuth metadata. */
function unauthorized(req: HttpReq, res: HttpRes, hadToken: boolean): void {
  const metadata = `${publicBase(req)}/.well-known/oauth-protected-resource`;
  const parts = [`Bearer resource_metadata="${metadata}"`];
  if (hadToken) parts.push('error="invalid_token"', 'error_description="The access token is invalid or expired"');
  res.status(401).set('WWW-Authenticate', parts.join(', ')).set('Cache-Control', 'no-store').json({ error: 'unauthorized' });
}

function descriptor(tool: ToolDef): object {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    // Unless a tool says otherwise, it reads this household's own stored data and nothing else.
    annotations: { title: tool.title, ...(tool.annotations ?? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }) },
  };
}

/** Whether a connection's scopes cover a tool. */
export function mayUse(tool: ToolDef, who: Principal): boolean {
  return who.scopes.includes(tool.scope ?? 'read');
}

const NEEDS_CONTROL =
  'This connection is read-only, so it cannot send commands to a car. To allow it, the person must disconnect Wattwise ' +
  'in this app, connect it again, and tick "Also allow sending commands" on the Wattwise page.';

function toolError(text: string): object {
  return { isError: true, content: [{ type: 'text', text }] };
}

export class McpProtocol {
  private readonly log: NonNullable<ProtocolDeps['log']>;

  constructor(private readonly deps: ProtocolDeps) {
    this.log = deps.log ?? (() => undefined);
  }

  private async callTool(who: Principal, name: string, args: unknown): Promise<object> {
    const tool = this.deps.tools.find((t) => t.name === name);
    if (!tool) return toolError(`Unknown tool "${name.slice(0, 60)}". Call tools/list for what is available.`);
    // Checked here, for every tool, so no tool can forget: a token without the scope never reaches run().
    if (!mayUse(tool, who)) {
      this.log('info', 'mcp tool refused', { tool: name, role: who.role, missingScope: tool.scope ?? 'read' });
      return toolError(tool.scope === 'control' ? NEEDS_CONTROL : 'This connection is not allowed to use this tool.');
    }
    const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    const startedAt = Date.now();
    try {
      const result = await tool.run(input, who);
      // Tool name, role and timing only: arguments and results hold places and coordinates.
      this.log('info', 'mcp tool ok', { tool: name, role: who.role, ms: Date.now() - startedAt });
      const response: Record<string, unknown> = {
        content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
      };
      if (result && typeof result === 'object' && !Array.isArray(result)) response.structuredContent = result;
      return response;
    } catch (e) {
      if (e instanceof ToolError) {
        this.log('info', 'mcp tool refused', { tool: name, role: who.role });
        return toolError(e.message);
      }
      this.log('error', 'mcp tool failed', { tool: name, error: e instanceof Error ? e.message : String(e) });
      return toolError(`Something went wrong running ${name}. Try again.`);
    }
  }

  /** One JSON-RPC message. Returns undefined for a notification, which gets no answer. */
  async handleMessage(who: Principal, message: RpcRequest): Promise<RpcResponse | undefined> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(null, INVALID_REQUEST, 'Invalid request');
    const id = message.id ?? null;
    const notification = message.id === undefined || message.id === null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return notification ? undefined : fail(id, INVALID_REQUEST, 'Invalid request');
    }
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    switch (message.method) {
      case 'initialize': {
        const asked = String(params.protocolVersion ?? '');
        return ok(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: 'Wattwise', version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        // A connection is shown only what it may call.
        return ok(id, { tools: this.deps.tools.filter((t) => mayUse(t, who)).map(descriptor) });
      case 'tools/call':
        if (typeof params.name !== 'string') return fail(id, INVALID_PARAMS, 'tools/call needs a tool name');
        if (notification) return undefined;
        return ok(id, await this.callTool(who, params.name, params.arguments));
      default:
        if (notification || message.method.startsWith('notifications/')) return undefined;
        return fail(id, METHOD_NOT_FOUND, `Not supported: ${message.method.slice(0, 80)}`);
    }
  }

  /** POST /api/mcp */
  handlePost = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const who = match ? await this.deps.verifyAccessToken(match[1]!.trim()) : undefined;
    if (!who) {
      unauthorized(req, res, !!match);
      return;
    }

    let body: unknown = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        res.status(400).json(fail(null, PARSE_ERROR, 'Not valid JSON'));
        return;
      }
    }
    if (!body || typeof body !== 'object') {
      res.status(400).json(fail(null, INVALID_REQUEST, 'Expected JSON-RPC'));
      return;
    }
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as RpcRequest[];
    if (messages.length === 0 || messages.length > MAX_BATCH) {
      res.status(400).json(fail(null, INVALID_REQUEST, `Send 1 to ${MAX_BATCH} messages`));
      return;
    }

    const responses: RpcResponse[] = [];
    for (const message of messages) {
      try {
        const response = await this.handleMessage(who, message);
        if (response) responses.push(response);
      } catch (e) {
        this.log('error', 'mcp unhandled', { error: e instanceof Error ? e.message : String(e) });
        responses.push(fail(message?.id ?? null, INTERNAL_ERROR, 'Internal error'));
      }
    }
    res.set('Cache-Control', 'no-store');
    if (responses.length === 0) {
      res.status(202).end();
      return;
    }
    res.status(200).json(batch ? responses : responses[0]);
  };

  /** No server-sent stream here: GET and DELETE are not part of the stateless flavour. */
  handleOther = (_req: HttpReq, res: HttpRes): void => {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed', error_description: `POST JSON-RPC to ${MCP_PATH}` });
  };
}
