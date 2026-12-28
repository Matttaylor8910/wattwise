/**
 * Where the MCP endpoint and its OAuth routes live. Hosting rewrites /api/mcp,
 * /api/mcp/** and /.well-known/oauth-* to the `mcp` function (firebase.json),
 * so they sit on the app's own origin.
 */
import { SITE_ORIGIN } from '../config';
import type { HttpReq } from './types';

export const MCP_PATH = '/api/mcp';
export const OAUTH_PATH = `${MCP_PATH}/oauth`;

/**
 * `read` is every connection: stored data only. `control` is granted only when
 * the person ticks its box on the consent page, and lets the connection send
 * the allowed vehicle commands (src/commands/allowlist.ts). A connection made
 * before `control` existed holds `read` alone and keeps exactly that.
 */
export const READ_SCOPE = 'read';
export const CONTROL_SCOPE = 'control';
export const SCOPES: readonly string[] = [READ_SCOPE, CONTROL_SCOPE];

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
/**
 * A refresh token keeps working this long after it has been exchanged, so a
 * client that refreshes twice at once, or retries a lost answer, is not told
 * to sign in again while its other copy still works.
 */
export const REFRESH_REUSE_GRACE_MS = 2 * 60 * 1000;
/** A registered client nobody ever connected with is removed after this long. */
export const UNUSED_CLIENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A client that was connected is removed once it has issued no token for this long. */
export const CLIENT_IDLE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** Server-only storage: firestore.rules denies `private/**` to every client. */
export const STORE = {
  clients: 'private/mcp/clients',
  codes: 'private/mcp/codes',
  tokens: 'private/mcp/tokens',
} as const;

export const TOKEN_PREFIX = {
  client: 'ww_mcp_client_',
  code: 'ww_mcp_code_',
  access: 'ww_mcp_at_',
  refresh: 'ww_mcp_rt_',
} as const;

/**
 * The web config the consent page signs a person in with: the same public
 * identifiers that ship in the web app's bundle (web/src/lib/firebase.ts).
 */
export const FIREBASE_WEB_CONFIG = {
  apiKey: 'AIzaSyDYsTZulljTWA8Q672X3cAxLWefE2LWv8c',
  authDomain: 'wattwise-tesla-4821.firebaseapp.com',
  projectId: 'wattwise-tesla-4821',
  appId: '1:737754094366:web:97a8565371ee199204c70f',
};

/** Hosts this function answers to; anything else is treated as the site. */
const OWN_HOSTS = new Set(['wattwise-tesla-4821.web.app', 'wattwise-tesla-4821.firebaseapp.com']);

/**
 * The origin the client reached us on. Only our own hosts are believed, so a
 * forged Host header cannot point the OAuth metadata somewhere else.
 */
export function publicBase(req: HttpReq): string {
  const forwarded = req.get('x-forwarded-host') || req.get('host') || '';
  const host = (forwarded.split(',')[0] ?? '').trim().toLowerCase();
  return OWN_HOSTS.has(host) ? `https://${host}` : SITE_ORIGIN;
}
