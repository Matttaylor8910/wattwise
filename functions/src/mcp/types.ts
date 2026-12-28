/** Shared shapes of the MCP server. */

/** The parts of an Express request the handlers use (so tests can pass plain objects). */
export interface HttpReq {
  method: string;
  path: string;
  query: Record<string, unknown>;
  body: unknown;
  get(name: string): string | undefined;
}

/** The parts of an Express response the handlers use. */
export interface HttpRes {
  headersSent: boolean;
  status(code: number): this;
  set(field: string, value: string): this;
  type(type: string): this;
  json(body: unknown): this;
  send(body: string): this;
  end(): this;
  redirect(status: number, url: string): void;
}

/**
 * Who is calling, worked out from the bearer token on every request, so a
 * person removed from the household loses access at once rather than when the
 * token expires.
 */
export interface Principal {
  uid: string;
  role: 'owner' | 'member';
  scopes: string[];
  clientId: string;
  clientName: string;
}

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  /** Shown to people in the client's tool list. */
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** The OAuth scope a connection must hold to see and call this tool. Default `read`. */
  scope?: 'read' | 'control';
  /** MCP tool annotations. Default: a read of this household's stored data. */
  annotations?: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: Args, who: Principal): Promise<unknown>;
}

/**
 * A failure the model should read as plain words: bad input, nothing found,
 * an ambiguous vehicle. Anything else thrown is reported as an internal error.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}
