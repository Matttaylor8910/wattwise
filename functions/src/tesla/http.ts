/** Minimal HTTP seam so everything above it can be tested without the network. */

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  /** JSON object or a pre-encoded form body. */
  json?: unknown;
  form?: Record<string, string>;
  timeoutMs?: number;
}

export interface HttpResponse {
  /** 0 = network failure or timeout (nothing reached Tesla, or no answer came back). */
  status: number;
  body: unknown;
  retryAfterS?: number;
  /** Response headers, lower-case names. Only the command proxy's reply is read this way. */
  headers?: Record<string, string>;
}

export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.round((date - now) / 1000));
}

export const fetchTransport: Transport = async (req) => {
  const headers: Record<string, string> = { Accept: 'application/json', ...req.headers };
  let body: string | undefined;
  if (req.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(req.form).toString();
  } else if (req.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(req.json);
  }
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(req.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text.slice(0, 300) };
      }
    }
    return {
      status: res.status,
      body: parsed,
      retryAfterS: parseRetryAfter(
        res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset'),
        Date.now(),
      ),
      headers: Object.fromEntries(res.headers.entries()),
    };
  } catch (err) {
    return { status: 0, body: { error: err instanceof Error ? err.name : 'network' } };
  }
};

/** Tesla wraps errors as { error, error_description } or { response: null, error }. Never includes secrets. */
export function errorText(body: unknown): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const parts = [b.error, b.error_description].filter((x) => typeof x === 'string');
    if (parts.length > 0) return parts.join(': ').slice(0, 200);
  }
  return '';
}
