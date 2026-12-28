/**
 * Tesla OAuth (https://developer.tesla.com/docs/fleet-api/authentication).
 * All token calls go to fleet-auth.prd.vn.cloud.tesla.com with the Fleet API
 * base URL as `audience`. Refresh tokens are single use: every refresh
 * returns a new one, and the previous one stays valid for up to 24 hours in
 * case the new one was not saved.
 */
import { randomBytes } from 'node:crypto';
import {
  TESLA_API_BASE,
  TESLA_AUTHORIZE_URL,
  TESLA_SCOPES,
  TESLA_TOKEN_URL,
} from '../config';
import { errorText, fetchTransport, type Transport } from './http';

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt: number;
  scopes: string[];
}

export class TeslaAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The grant is dead: the user must link again. */
    readonly relink: boolean,
  ) {
    super(message);
    this.name = 'TeslaAuthError';
  }
}

export function newState(): string {
  return randomBytes(24).toString('base64url');
}

export function buildAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: TESLA_SCOPES,
    state,
    locale: 'en-US',
    prompt_missing_scopes: 'true',
  });
  return `${TESLA_AUTHORIZE_URL}?${q.toString()}`;
}

function scopesFromJwt(accessToken: string): string[] {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return [];
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { scp?: unknown };
    return Array.isArray(json.scp) ? json.scp.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

async function tokenRequest(
  form: Record<string, string>,
  transport: Transport,
  now: number,
): Promise<TokenSet> {
  const res = await transport({ method: 'POST', url: TESLA_TOKEN_URL, form, timeoutMs: 20_000 });
  const body = (res.body ?? {}) as Record<string, unknown>;
  if (res.status !== 200 || typeof body.access_token !== 'string') {
    const text = errorText(res.body);
    const relink =
      (res.status === 400 || res.status === 401) &&
      /login_required|invalid_grant|invalid_auth_code|invalid_request/.test(text);
    throw new TeslaAuthError(`Tesla token request failed (${res.status}) ${text}`.trim(), res.status, relink);
  }
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 8 * 3600;
  const scopeField = typeof body.scope === 'string' ? body.scope.split(' ').filter(Boolean) : [];
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
    expiresAt: now + expiresIn * 1000,
    scopes: scopeField.length > 0 ? scopeField : scopesFromJwt(body.access_token),
  };
}

export function exchangeCode(
  args: { code: string; redirectUri: string; clientId: string; clientSecret: string },
  transport: Transport = fetchTransport,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    {
      grant_type: 'authorization_code',
      client_id: args.clientId,
      client_secret: args.clientSecret,
      code: args.code,
      audience: TESLA_API_BASE,
      redirect_uri: args.redirectUri,
    },
    transport,
    now,
  );
}

export function refreshTokens(
  args: { refreshToken: string; clientId: string },
  transport: Transport = fetchTransport,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    { grant_type: 'refresh_token', client_id: args.clientId, refresh_token: args.refreshToken },
    transport,
    now,
  );
}

/** client_credentials token for the partner endpoints (registration, public key lookup). */
export function partnerToken(
  args: { clientId: string; clientSecret: string },
  transport: Transport = fetchTransport,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    {
      grant_type: 'client_credentials',
      client_id: args.clientId,
      client_secret: args.clientSecret,
      scope: 'openid vehicle_device_data vehicle_cmds vehicle_charging_cmds',
      audience: TESLA_API_BASE,
    },
    transport,
    now,
  );
}
