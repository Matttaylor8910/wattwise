/**
 * Client of the command proxy (commands-proxy/, a private Cloud Run service
 * built from Tesla's vehicle-command module). The proxy signs the command
 * with the application's key and passes it to the Fleet API; this side only
 * says which command, for which car, with which Tesla token.
 *
 * Two credentials travel with each request:
 *   Authorization               the Tesla OAuth token, which the proxy needs
 *   X-Serverless-Authorization  a Google ID token for Cloud Run's IAM check
 *                               (Cloud Run reads this header first and leaves
 *                               Authorization alone)
 */
import { COMMANDS } from '../config';
import type { Meter, TokenProvider } from '../tesla/client';
import { fetchTransport, type HttpResponse, type Transport } from '../tesla/http';

export type SendResult =
  | { kind: 'ok' }
  /** The car received it and said no: already in that state, not plugged in, and so on. */
  | { kind: 'rejected'; reason: string }
  /** The car does not hold the application's virtual key. */
  | { kind: 'not_paired' }
  /** The car went to sleep or out of reach between the check and the command. */
  | { kind: 'asleep' }
  /** The proxy itself could not be reached or would not let us in. Nothing went to Tesla. */
  | { kind: 'unavailable'; status: number }
  | { kind: 'error'; status: number; message: string };

export interface CommandSender {
  send(vin: string, endpoint: string, body: Record<string, unknown>): Promise<SendResult>;
}

const REQUESTS_HEADER = 'x-tesla-requests';
const SEND_TIMEOUT_MS = 30_000;

/** Tesla's and the proxy's error text with anything shaped like a VIN removed. */
export function cleanErrorText(text: string): string {
  return text
    .replace(/\b[A-Z0-9]{17}\b/gi, '[vin]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function errorFields(body: unknown): { reason?: string; result?: boolean; text: string } {
  if (!body || typeof body !== 'object') return { text: '' };
  const b = body as Record<string, unknown>;
  const response = b.response && typeof b.response === 'object' ? (b.response as Record<string, unknown>) : undefined;
  const parts = [b.error, b.error_description, b.raw].filter((x): x is string => typeof x === 'string' && x !== '');
  return {
    result: typeof response?.result === 'boolean' ? response.result : undefined,
    reason: typeof response?.reason === 'string' ? response.reason : undefined,
    text: parts.join(': '),
  };
}

/** Pure: what one reply from the proxy means. */
export function interpretReply(res: HttpResponse): SendResult {
  const fromProxy = res.headers?.[REQUESTS_HEADER] !== undefined;
  const f = errorFields(res.body);
  const all = `${f.text} ${f.reason ?? ''}`;
  // No header: Cloud Run's front end answered (not deployed, not allowed in, busy), or nothing did.
  if (!fromProxy && res.status !== 200) return { kind: 'unavailable', status: res.status };
  if (/has not been paired|key.{0,40}not.{0,20}paired/i.test(all)) return { kind: 'not_paired' };
  if (res.status === 408 || /offline or asleep|vehicle unavailable|vehicle is offline/i.test(all)) return { kind: 'asleep' };
  if (res.status === 200) {
    if (f.result === true) return { kind: 'ok' };
    return { kind: 'rejected', reason: cleanErrorText(f.reason || f.text || 'no reason given') };
  }
  return { kind: 'error', status: res.status, message: cleanErrorText(f.text || f.reason || '') };
}

/** How many requests to Tesla one reply stands for, for the meter. */
export function billedRequests(res: HttpResponse): number {
  const header = res.headers?.[REQUESTS_HEADER];
  if (header !== undefined) {
    const n = Number(header);
    if (Number.isInteger(n) && n >= 0 && n <= 20) return n;
  }
  // Refused at Cloud Run's door: Tesla never heard of it.
  if ([401, 403, 404, 429, 503].includes(res.status)) return 0;
  // A timeout or an answer we cannot read may still have reached Tesla: assume the most.
  return COMMANDS.assumedRequests;
}

export class ProxyClient implements CommandSender {
  constructor(
    private readonly tokens: TokenProvider,
    /** A Google ID token whose audience is the proxy. */
    private readonly idToken: () => Promise<string>,
    private readonly meter: Meter = () => undefined,
    private readonly transport: Transport = fetchTransport,
    private readonly base: string = proxyBase(),
  ) {}

  async send(vin: string, endpoint: string, body: Record<string, unknown>): Promise<SendResult> {
    let token = await this.tokens.getAccessToken();
    for (let attempt = 0; ; attempt++) {
      let idToken: string;
      try {
        idToken = await this.idToken();
      } catch {
        return { kind: 'unavailable', status: 0 };
      }
      const res = await this.transport({
        method: 'POST',
        url: `${this.base}/api/1/vehicles/${encodeURIComponent(vin)}/command/${endpoint}`,
        headers: { Authorization: `Bearer ${token}`, 'X-Serverless-Authorization': `Bearer ${idToken}` },
        json: body,
        timeoutMs: SEND_TIMEOUT_MS,
      });
      for (let i = billedRequests(res); i > 0; i--) this.meter('command', true);
      // Tesla (not Cloud Run) said the token is stale: get a fresh one and try once more.
      if (res.status === 401 && res.headers?.[REQUESTS_HEADER] !== undefined && attempt === 0) {
        token = await this.tokens.getAccessToken(token);
        continue;
      }
      return interpretReply(res);
    }
  }
}

export function proxyBase(): string {
  return (process.env.COMMAND_PROXY_URL || COMMANDS.proxyUrl).replace(/\/+$/, '');
}

/**
 * ID tokens from the metadata server, which every Cloud Functions instance
 * has: no key and no extra dependency. Cached until shortly before expiry.
 */
export function metadataIdToken(audience: string, transport?: typeof fetch, now: () => number = Date.now): () => Promise<string> {
  let held: { token: string; until: number } | undefined;
  return async () => {
    if (held && held.until > now()) return held.token;
    const res = await (transport ?? fetch)(
      `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}`,
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) throw new Error(`metadata server answered ${res.status}`);
    const token = (await res.text()).trim();
    // Google's ID tokens last an hour.
    held = { token, until: now() + 45 * 60_000 };
    return token;
  };
}
