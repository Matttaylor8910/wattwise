/**
 * Partner account registration. Each developer application must register its
 * domain once per region before the Fleet API accepts user tokens
 * (POST /api/1/partner_accounts with a partner token). Tesla then fetches the
 * public key from https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem.
 * GET /api/1/partner_accounts/public_key?domain= confirms it. Neither call is billed.
 */
import { PARTNER_DOMAIN, TESLA_API_BASE } from '../config';
import { errorText, fetchTransport, type Transport } from './http';
import { partnerToken } from './oauth';

export interface PartnerResult {
  registered: boolean;
  domain: string;
  /** Short fingerprint of the registered key, safe to store and log. */
  keyTail?: string;
  alreadyRegistered?: boolean;
  status?: number;
  error?: string;
}

async function lookup(token: string, domain: string, transport: Transport): Promise<{ status: number; key?: string }> {
  const res = await transport({
    method: 'GET',
    url: `${TESLA_API_BASE}/api/1/partner_accounts/public_key?domain=${encodeURIComponent(domain)}`,
    headers: { Authorization: `Bearer ${token}` },
  });
  const key = (res.body as { response?: { public_key?: unknown } } | undefined)?.response?.public_key;
  return { status: res.status, key: typeof key === 'string' && key.length > 0 ? key : undefined };
}

/** Idempotent: looks the domain up first and registers only when it is missing. */
export async function ensurePartnerRegistered(
  creds: { clientId: string; clientSecret: string },
  domain: string = PARTNER_DOMAIN,
  transport: Transport = fetchTransport,
): Promise<PartnerResult> {
  let token: string;
  try {
    token = (await partnerToken(creds, transport)).accessToken;
  } catch (err) {
    return { registered: false, domain, error: err instanceof Error ? err.message : 'partner token failed' };
  }

  const before = await lookup(token, domain, transport);
  if (before.status === 200 && before.key) {
    return { registered: true, domain, keyTail: before.key.slice(-8), alreadyRegistered: true };
  }

  const res = await transport({
    method: 'POST',
    url: `${TESLA_API_BASE}/api/1/partner_accounts`,
    headers: { Authorization: `Bearer ${token}` },
    json: { domain },
    timeoutMs: 30_000,
  });
  if (res.status !== 200) {
    return { registered: false, domain, status: res.status, error: errorText(res.body) || `HTTP ${res.status}` };
  }
  const after = await lookup(token, domain, transport);
  const key =
    after.key ?? ((res.body as { response?: { public_key?: unknown } } | undefined)?.response?.public_key as string | undefined);
  return { registered: true, domain, keyTail: typeof key === 'string' ? key.slice(-8) : undefined, alreadyRegistered: false };
}
