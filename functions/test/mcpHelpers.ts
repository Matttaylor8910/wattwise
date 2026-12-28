/**
 * Test doubles for the MCP server: an in-memory stand-in for the parts of the
 * Admin Firestore API it uses, and plain request and response objects.
 * Everything stored through these is synthetic.
 */
import { createHash } from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { HttpReq, HttpRes } from '../src/mcp/types';

type Data = Record<string, unknown>;

function clone<T>(v: T): T {
  if (v instanceof Timestamp) return v;
  if (Array.isArray(v)) return v.map(clone) as T;
  if (v && typeof v === 'object') {
    const out: Data = {};
    for (const [k, x] of Object.entries(v as Data)) if (x !== undefined) out[k] = clone(x);
    return out as T;
  }
  return v;
}

function merge(into: Data, from: Data): Data {
  for (const [k, v] of Object.entries(from)) {
    const cur = into[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp) && cur && typeof cur === 'object' && !Array.isArray(cur) && !(cur instanceof Timestamp)) {
      merge(cur as Data, v as Data);
    } else if (v !== undefined) {
      into[k] = clone(v);
    }
  }
  return into;
}

function field(d: Data, path: string): unknown {
  let cur: unknown = d;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Data)[part];
  }
  return cur;
}

function compare(a: unknown, b: unknown): number {
  if (a instanceof Timestamp && b instanceof Timestamp) return a.seconds - b.seconds || a.nanoseconds - b.nanoseconds;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  throw new Error('fake Firestore: cannot compare these values');
}

class FakeDocRef {
  constructor(
    private readonly store: FakeFirestore,
    readonly path: string,
  ) {}
  get id(): string {
    return this.path.slice(this.path.lastIndexOf('/') + 1);
  }
  collection(name: string): FakeCollection {
    return this.store.collection(`${this.path}/${name}`);
  }
  async get(): Promise<FakeSnap> {
    this.store.reads++;
    return new FakeSnap(this, this.store.docs.get(this.path));
  }
  async set(data: Data, opts?: { merge?: boolean }): Promise<void> {
    const cur = this.store.docs.get(this.path);
    this.store.docs.set(this.path, opts?.merge && cur ? merge(clone(cur), data) : clone(data));
  }
  async update(data: Data): Promise<void> {
    const cur = this.store.docs.get(this.path);
    if (!cur) throw new Error(`fake Firestore: no document to update at ${this.path}`);
    this.store.docs.set(this.path, { ...cur, ...clone(data) });
  }
  async delete(): Promise<void> {
    this.store.docs.delete(this.path);
  }
}

class FakeSnap {
  constructor(
    readonly ref: FakeDocRef,
    private readonly value: Data | undefined,
    private readonly fields?: readonly string[],
  ) {}
  get id(): string {
    return this.ref.id;
  }
  get exists(): boolean {
    return this.value !== undefined;
  }
  data(): Data | undefined {
    if (!this.value) return undefined;
    if (!this.fields) return clone(this.value);
    const out: Data = {};
    for (const f of this.fields) {
      const v = field(this.value, f);
      if (v === undefined) continue;
      // A mask such as 'series.battery' keeps that one nested field, as Firestore does.
      const parts = f.split('.');
      let into = out;
      for (const part of parts.slice(0, -1)) into = (into[part] ??= {}) as Data;
      into[parts[parts.length - 1]!] = clone(v);
    }
    return out;
  }
}

interface QueryState {
  filters: { path: string; op: string; value: unknown }[];
  order?: { path: string; desc: boolean };
  after?: unknown;
  max?: number;
  fields?: string[];
}

class FakeQuery {
  constructor(
    protected readonly store: FakeFirestore,
    readonly path: string,
    private readonly state: QueryState = { filters: [] },
  ) {}
  private with(patch: Partial<QueryState>): FakeQuery {
    return new FakeQuery(this.store, this.path, { ...this.state, ...patch });
  }
  where(path: string, op: string, value: unknown): FakeQuery {
    return this.with({ filters: [...this.state.filters, { path, op, value }] });
  }
  orderBy(path: string, dir: 'asc' | 'desc' = 'asc'): FakeQuery {
    return this.with({ order: { path, desc: dir === 'desc' } });
  }
  startAfter(value: unknown): FakeQuery {
    return this.with({ after: value });
  }
  limit(max: number): FakeQuery {
    return this.with({ max });
  }
  select(...fields: string[]): FakeQuery {
    return this.with({ fields });
  }
  async get(): Promise<{ docs: FakeSnap[]; size: number; empty: boolean }> {
    const { filters, order, after, max, fields } = this.state;
    const prefix = `${this.path}/`;
    let rows = [...this.store.docs.entries()].filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
    for (const f of filters) {
      rows = rows.filter(([, d]) => {
        const v = field(d, f.path);
        if (v === undefined) return false;
        const c = compare(v, f.value);
        return f.op === '==' ? c === 0 : f.op === '<' ? c < 0 : f.op === '<=' ? c <= 0 : f.op === '>' ? c > 0 : f.op === '>=' ? c >= 0 : false;
      });
    }
    // Like Firestore: an inequality orders by its field, and an ordered query leaves out documents without the field.
    const sort = order ?? (filters.find((f) => f.op !== '==') ? { path: filters.find((f) => f.op !== '==')!.path, desc: false } : undefined);
    if (sort) {
      rows = rows.filter(([, d]) => field(d, sort.path) !== undefined);
      rows.sort((a, b) => compare(field(a[1], sort.path), field(b[1], sort.path)) * (sort.desc ? -1 : 1) || (a[0] < b[0] ? -1 : 1));
      if (after !== undefined) rows = rows.filter(([, d]) => compare(field(d, sort.path), after) * (sort.desc ? -1 : 1) > 0);
    } else {
      rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    }
    if (max !== undefined) rows = rows.slice(0, max);
    this.store.reads += Math.max(1, rows.length);
    const docs = rows.map(([p, d]) => new FakeSnap(new FakeDocRef(this.store, p), d, fields));
    return { docs, size: docs.length, empty: docs.length === 0 };
  }
}

class FakeCollection extends FakeQuery {
  doc(id: string): FakeDocRef {
    if (!id || id.includes('/')) throw new Error('fake Firestore: bad document id');
    return new FakeDocRef(this.store, `${this.path}/${id}`);
  }
}

type Write = () => Promise<void>;

/** The subset of Firestore the MCP server touches. Transactions run one at a time, as real ones effectively do on one document. */
export class FakeFirestore {
  readonly docs = new Map<string, Data>();
  reads = 0;
  private lock: Promise<unknown> = Promise.resolve();

  doc(path: string): FakeDocRef {
    if (path.split('/').length % 2 !== 0) throw new Error(`fake Firestore: not a document path: ${path}`);
    return new FakeDocRef(this, path);
  }
  collection(path: string): FakeCollection {
    if (path.split('/').length % 2 !== 1) throw new Error(`fake Firestore: not a collection path: ${path}`);
    return new FakeCollection(this, path);
  }
  batch(): { set: (ref: FakeDocRef, data: Data, opts?: { merge?: boolean }) => void; update: (ref: FakeDocRef, data: Data) => void; delete: (ref: FakeDocRef) => void; commit: () => Promise<void> } {
    const writes: Write[] = [];
    return {
      set: (ref, data, opts) => void writes.push(() => ref.set(data, opts)),
      update: (ref, data) => void writes.push(() => ref.update(data)),
      delete: (ref) => void writes.push(() => ref.delete()),
      commit: async () => {
        for (const w of writes) await w();
      },
    };
  }
  runTransaction<T>(fn: (tx: { get: (ref: FakeDocRef) => Promise<FakeSnap>; set: (ref: FakeDocRef, data: Data, opts?: { merge?: boolean }) => void; update: (ref: FakeDocRef, data: Data) => void; delete: (ref: FakeDocRef) => void }) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const writes: Write[] = [];
      const result = await fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => void writes.push(() => ref.set(data, opts)),
        update: (ref, data) => void writes.push(() => ref.update(data)),
        delete: (ref) => void writes.push(() => ref.delete()),
      });
      for (const w of writes) await w();
      return result;
    };
    const next = this.lock.then(run, run);
    this.lock = next.catch(() => undefined);
    return next;
  }
  /** Everything stored, as one string: for asserting that a secret never reaches the database. */
  dump(): string {
    return JSON.stringify([...this.docs.entries()]);
  }
  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

// --------------------------------------------------------------------- HTTP

export class FakeRes implements HttpRes {
  statusCode = 200;
  headers: Record<string, string> = {};
  body: unknown;
  redirectUrl?: string;
  headersSent = false;
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  set(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }
  type(type: string): this {
    return this.set('content-type', type);
  }
  json(body: unknown): this {
    this.body = body;
    this.headersSent = true;
    return this;
  }
  send(body: string): this {
    this.body = body;
    this.headersSent = true;
    return this;
  }
  end(): this {
    this.headersSent = true;
    return this;
  }
  redirect(status: number, url: string): void {
    this.statusCode = status;
    this.redirectUrl = url;
    this.headersSent = true;
  }
  /** The query parameters of the redirect target. */
  get redirected(): URLSearchParams {
    return new URL(this.redirectUrl ?? 'https://none.invalid').searchParams;
  }
  get json_(): Record<string, any> {
    return this.body as Record<string, any>;
  }
}

export function fakeReq(method: string, path: string, opts: { query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> } = {}): HttpReq {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
  return { method, path, query: opts.query ?? {}, body: opts.body, get: (name) => headers[name.toLowerCase()] };
}

/** A PKCE pair: a verifier of the right length and its S256 challenge. */
export function pkce(seed = 'a'): { verifier: string; challenge: string } {
  const verifier = seed.repeat(50).slice(0, 50);
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
