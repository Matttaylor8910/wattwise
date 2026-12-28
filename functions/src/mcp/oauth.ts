/**
 * A small OAuth 2.1 authorization server, so Claude or any other MCP client can
 * connect on behalf of one household member.
 *
 *  - Clients register themselves (RFC 7591): public clients only, PKCE S256 required.
 *  - The consent page signs the person in with Firebase phone auth, the way the
 *    app does, and posts the ID token back. It is verified here, the uid is
 *    checked against config/access, and only then is a short-lived code minted.
 *  - Codes and tokens are random strings stored by SHA-256 hash, so reading the
 *    database never yields a usable credential, and revoking is a delete.
 *    Access tokens last an hour; refresh tokens 30 days and rotate on use.
 *  - Membership is checked again on every refresh and on every request (cached
 *    for a minute), so removing someone from the household cuts their clients off.
 *
 * Storage (server only, `private/**` is denied to clients by firestore.rules):
 *   private/mcp/clients/{clientId}
 *   private/mcp/codes/{sha256(code)}
 *   private/mcp/tokens/{sha256(token)}
 *
 * Nothing here logs a token, a code, an ID token or a phone number.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { parseAccess, roleOf } from '../access';
import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  MCP_PATH,
  OAUTH_PATH,
  publicBase,
  REFRESH_REUSE_GRACE_MS,
  REFRESH_TOKEN_TTL_MS,
  CONTROL_SCOPE,
  READ_SCOPE,
  SCOPES,
  STORE,
  TOKEN_PREFIX,
  CLIENT_IDLE_TTL_MS,
  UNUSED_CLIENT_TTL_MS,
} from './config';
import { renderConsentPage, renderMessagePage } from './consent-page';
import type { HttpReq, HttpRes, Principal } from './types';

export type Role = 'owner' | 'member';

export interface OAuthDeps {
  fs: Firestore;
  /** Verifies a Firebase ID token and returns its uid; rejects when invalid, expired or revoked. */
  verifyIdToken(idToken: string, checkRevoked: boolean): Promise<{ uid: string }>;
  now?: () => number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

interface ClientDoc {
  clientName: string;
  redirectUris: string[];
  createdAtMillis: number;
  /** When the sweep may delete this registration. Pushed out each time tokens are issued. */
  sweepAtMillis: number;
}

interface CodeDoc {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  uid: string;
  scope: string;
  resource: string;
  expiresAtMillis: number;
}

interface TokenDoc {
  kind: 'access' | 'refresh';
  clientId: string;
  uid: string;
  scope: string;
  expiresAtMillis: number;
  createdAtMillis: number;
  /** Ties every token descended from one approval together, so revoking one revokes all. */
  familyId: string;
  /** Refresh tokens only: set once it has been exchanged. */
  rotatedAtMillis?: number;
}

type Body = Record<string, unknown>;

const MEMBER_TTL_MS = 60_000;
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_PARAM_LENGTH = 2000;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function randomToken(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url');
}

function str(value: unknown, max = MAX_PARAM_LENGTH): string {
  return typeof value === 'string' && value.length <= max ? value : '';
}

function bodyOf(req: HttpReq): Body {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Body) : {};
}

function oauthError(res: HttpRes, status: number, error: string, description: string): void {
  res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description });
}

/** https anywhere, or http on this machine (the inspector and CLI clients register loopback addresses). */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length > MAX_URI_LENGTH) return false;
  try {
    const parsed = new URL(uri);
    if (parsed.hash || parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the stored challenge. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  // RFC 7636 section 4.1: 43 to 128 unreserved characters.
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function redirectWithParams(res: HttpRes, redirectUri: string, params: Record<string, string>): void {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  res.set('Cache-Control', 'no-store').redirect(302, url.toString());
}

/** The consent page must never be framed (clickjacking) or cached. */
function pageHeaders(res: HttpRes): HttpRes {
  return res
    .set('Cache-Control', 'no-store')
    .set('X-Frame-Options', 'DENY')
    .set('Content-Security-Policy', "frame-ancestors 'none'")
    .set('Referrer-Policy', 'no-referrer')
    .set('X-Content-Type-Options', 'nosniff');
}

interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string;
}

function readAuthorizeRequest(source: Body): AuthorizeRequest {
  return {
    clientId: str(source.client_id, 200),
    redirectUri: str(source.redirect_uri),
    state: str(source.state),
    codeChallenge: str(source.code_challenge, 200),
    codeChallengeMethod: str(source.code_challenge_method, 20) || 'plain',
    scope: str(source.scope, 200),
    resource: str(source.resource),
  };
}

/**
 * Whether the consent page may offer `control` for this request: when the
 * client asked for it, or asked for no scope in particular. A client that
 * asked for `read` alone is never given more than it asked for.
 */
export function offersControl(requestedScope: string): boolean {
  const asked = requestedScope.split(/\s+/).filter(Boolean);
  return asked.length === 0 || asked.includes(CONTROL_SCOPE);
}

// ---------------------------------------------------------------- metadata

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata(base: string): object {
  return {
    issuer: base,
    authorization_endpoint: `${base}${OAUTH_PATH}/authorize`,
    token_endpoint: `${base}${OAUTH_PATH}/token`,
    registration_endpoint: `${base}${OAUTH_PATH}/register`,
    revocation_endpoint: `${base}${OAUTH_PATH}/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
  };
}

/** RFC 9728 protected resource metadata. */
export function protectedResourceMetadata(base: string): object {
  return {
    resource: `${base}${MCP_PATH}`,
    authorization_servers: [base],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Wattwise',
  };
}

// ------------------------------------------------------------------ server

export class OAuthServer {
  private readonly fs: Firestore;
  private readonly now: () => number;
  private readonly log: (message: string, fields?: Record<string, unknown>) => void;
  private readonly roles = new Map<string, { at: number; role: Role | undefined }>();

  constructor(private readonly deps: OAuthDeps) {
    this.fs = deps.fs;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  // -------------------------------------------------------------- identity

  /**
   * The household role of an account, from config/access. Cached for a minute
   * so a request costs one read at most; `fresh` skips the cache for the
   * moments that grant something (consent, refresh).
   */
  async roleFor(uid: string, fresh = false): Promise<Role | undefined> {
    const held = this.roles.get(uid);
    if (!fresh && held && this.now() - held.at < MEMBER_TTL_MS) return held.role;
    const snap = await this.fs.doc('config/access').get();
    const role = roleOf(parseAccess(snap.data()), uid);
    this.roles.set(uid, { at: this.now(), role });
    return role;
  }

  // ---------------------------------------------------------- registration

  handleRegister = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const body = bodyOf(req);
    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every((u) => typeof u === 'string' && isAllowedRedirectUri(u))
    ) {
      oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be a list of https (or loopback http) URLs');
      return;
    }
    const method = str(body.token_endpoint_auth_method, 40) || 'none';
    if (method !== 'none') {
      oauthError(res, 400, 'invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are served');
      return;
    }
    const rawName = typeof body.client_name === 'string' ? body.client_name : '';
    // Control characters out: the name is shown on the consent page and in whoami.
    const clientName = (rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || 'MCP client').slice(0, 120);
    const clientId = randomToken(TOKEN_PREFIX.client);
    const now = this.now();
    const doc: ClientDoc = {
      clientName,
      redirectUris: redirectUris as string[],
      createdAtMillis: now,
      sweepAtMillis: now + UNUSED_CLIENT_TTL_MS,
    };
    await this.fs.collection(STORE.clients).doc(clientId).set(doc);
    this.log('mcp oauth: client registered');
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: doc.redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPES.join(' '),
    });
  };

  private async getClient(clientId: string): Promise<ClientDoc | undefined> {
    // Ids are ours: anything else cannot name a document (and must not be used as a path).
    if (!/^ww_mcp_client_[A-Za-z0-9_-]{20,80}$/.test(clientId)) return undefined;
    const snap = await this.fs.collection(STORE.clients).doc(clientId).get();
    const data = snap.data() as Partial<ClientDoc> | undefined;
    if (!data || !Array.isArray(data.redirectUris) || typeof data.clientName !== 'string') return undefined;
    return data as ClientDoc;
  }

  // ------------------------------------------------------------- authorize

  /**
   * Checks the parts of a request that decide whether we may redirect to the
   * client at all. Writes a plain error page and returns undefined when not.
   */
  private async validateClient(request: AuthorizeRequest, res: HttpRes): Promise<ClientDoc | undefined> {
    const client = await this.getClient(request.clientId);
    if (!client) {
      pageHeaders(res)
        .status(400)
        .type('html')
        .send(renderMessagePage('Unknown app', "This app isn't registered with Wattwise. Remove the connector and add it again."));
      return undefined;
    }
    // Exact match only: no prefixes, no wildcards.
    if (!request.redirectUri || !client.redirectUris.includes(request.redirectUri)) {
      pageHeaders(res)
        .status(400)
        .type('html')
        .send(renderMessagePage('Wrong address', "That address isn't the one this app registered with Wattwise."));
      return undefined;
    }
    return client;
  }

  /** GET authorize: the consent page. */
  handleAuthorizeGet = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const query = req.query as Body;
    const request = readAuthorizeRequest(query);
    const client = await this.validateClient(request, res);
    if (!client) return;

    if (str(query.response_type, 20) !== 'code') {
      redirectWithParams(res, request.redirectUri, {
        error: 'unsupported_response_type',
        error_description: 'Only response_type=code is supported',
        state: request.state,
      });
      return;
    }
    if (!request.codeChallenge || request.codeChallengeMethod !== 'S256') {
      redirectWithParams(res, request.redirectUri, {
        error: 'invalid_request',
        error_description: 'PKCE with code_challenge_method=S256 is required',
        state: request.state,
      });
      return;
    }

    const base = publicBase(req);
    pageHeaders(res)
      .type('html')
      .send(
        renderConsentPage({
          clientName: client.clientName,
          clientId: request.clientId,
          redirectUri: request.redirectUri,
          redirectHost: new URL(request.redirectUri).host,
          state: request.state,
          codeChallenge: request.codeChallenge,
          codeChallengeMethod: request.codeChallengeMethod,
          scope: request.scope,
          offerControl: offersControl(request.scope),
          resource: request.resource,
          postUrl: `${base}${OAUTH_PATH}/authorize`,
          whoUrl: `${base}${OAUTH_PATH}/who`,
        }),
      );
  };

  /** Tells the consent page whether the person who just signed in is a household member. */
  handleWho = async (req: HttpReq, res: HttpRes): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    let uid: string;
    try {
      uid = (await this.deps.verifyIdToken(str(bodyOf(req).id_token, 8192), false)).uid;
    } catch {
      res.status(401).json({ error: 'sign_in_expired' });
      return;
    }
    const role = await this.roleFor(uid, true);
    res.json(role ? { member: true, role } : { member: false });
  };

  /** POST authorize: the person said yes or no on the consent page. */
  handleAuthorizePost = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const body = bodyOf(req);
    const request = readAuthorizeRequest(body);
    const client = await this.validateClient(request, res);
    if (!client) return;

    if (str(body.decision, 20) !== 'allow') {
      redirectWithParams(res, request.redirectUri, {
        error: 'access_denied',
        error_description: 'The user declined the connection',
        state: request.state,
      });
      return;
    }
    if (!request.codeChallenge || request.codeChallengeMethod !== 'S256') {
      redirectWithParams(res, request.redirectUri, {
        error: 'invalid_request',
        error_description: 'PKCE with code_challenge_method=S256 is required',
        state: request.state,
      });
      return;
    }

    // The ID token is the proof that a person approved this in their own browser:
    // another site cannot obtain one, so a forged cross-site POST fails here.
    let uid: string;
    try {
      uid = (await this.deps.verifyIdToken(str(body.id_token, 8192), true)).uid;
    } catch {
      this.log('mcp oauth: id token rejected');
      pageHeaders(res).status(401).type('html').send(renderMessagePage('Sign-in expired', 'Go back and sign in again.'));
      return;
    }
    const role = await this.roleFor(uid, true);
    if (!role) {
      this.log('mcp oauth: refused a signed-in non-member');
      pageHeaders(res)
        .status(403)
        .type('html')
        .send(
          renderMessagePage(
            'Not a household member',
            'This number is not part of this Wattwise household, so nothing was connected. Sign in with the number you use in the Wattwise app.',
          ),
        );
      return;
    }

    // `read` always; `control` only when it was offered and the person ticked its box.
    const control = offersControl(request.scope) && str(body.allow_control, 10) === '1';
    const code = randomToken(TOKEN_PREFIX.code);
    const codeDoc: CodeDoc = {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      uid,
      scope: control ? `${READ_SCOPE} ${CONTROL_SCOPE}` : READ_SCOPE,
      resource: request.resource,
      expiresAtMillis: this.now() + AUTH_CODE_TTL_MS,
    };
    await this.fs.collection(STORE.codes).doc(sha256Hex(code)).set(codeDoc);
    this.log('mcp oauth: connection approved', { role, control });
    redirectWithParams(res, request.redirectUri, { code, state: request.state });
  };

  // ----------------------------------------------------------------- token

  private async issueTokens(
    source: Pick<TokenDoc, 'clientId' | 'uid' | 'scope'>,
    familyId: string,
  ): Promise<{ access: string; refresh: string }> {
    const now = this.now();
    const access = randomToken(TOKEN_PREFIX.access);
    const refresh = randomToken(TOKEN_PREFIX.refresh);
    const base = { clientId: source.clientId, uid: source.uid, scope: source.scope, familyId, createdAtMillis: now };
    const tokens = this.fs.collection(STORE.tokens);
    const batch = this.fs.batch();
    const accessDoc: TokenDoc = { ...base, kind: 'access', expiresAtMillis: now + ACCESS_TOKEN_TTL_MS };
    const refreshDoc: TokenDoc = { ...base, kind: 'refresh', expiresAtMillis: now + REFRESH_TOKEN_TTL_MS };
    batch.set(tokens.doc(sha256Hex(access)), accessDoc);
    batch.set(tokens.doc(sha256Hex(refresh)), refreshDoc);
    // A client in use is kept; one that goes quiet for a year is swept.
    batch.set(this.fs.collection(STORE.clients).doc(source.clientId), { sweepAtMillis: now + CLIENT_IDLE_TTL_MS }, { merge: true });
    await batch.commit();
    return { access, refresh };
  }

  private tokenResponse(res: HttpRes, tokens: { access: string; refresh: string }, scope: string): void {
    res
      .set('Cache-Control', 'no-store')
      .set('Pragma', 'no-cache')
      .json({
        access_token: tokens.access,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: tokens.refresh,
        scope,
      });
  }

  private async revokeFamily(familyId: string): Promise<number> {
    const family = await this.fs.collection(STORE.tokens).where('familyId', '==', familyId).get();
    if (family.empty) return 0;
    const batch = this.fs.batch();
    family.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    return family.size;
  }

  handleToken = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const body = bodyOf(req);
    const grantType = str(body.grant_type, 40);
    const clientId = str(body.client_id, 200);

    if (grantType === 'authorization_code') {
      const code = str(body.code, 200);
      const verifier = str(body.code_verifier, 200);
      const redirectUri = str(body.redirect_uri);
      if (!code || !verifier || !clientId) {
        oauthError(res, 400, 'invalid_request', 'code, code_verifier and client_id are required');
        return;
      }
      // Single use: read and delete in one transaction, before any other check,
      // so neither a replay nor two exchanges racing each other can both succeed.
      const codeRef = this.fs.collection(STORE.codes).doc(sha256Hex(code));
      const codeDoc = await this.fs.runTransaction(async (tx) => {
        const snap = await tx.get(codeRef);
        if (!snap.exists) return undefined;
        tx.delete(codeRef);
        return snap.data() as CodeDoc;
      });
      if (!codeDoc || codeDoc.expiresAtMillis < this.now()) {
        oauthError(res, 400, 'invalid_grant', 'Authorization code is invalid or expired');
        return;
      }
      if (codeDoc.clientId !== clientId) {
        oauthError(res, 400, 'invalid_grant', 'Authorization code was issued to a different client');
        return;
      }
      if (redirectUri && redirectUri !== codeDoc.redirectUri) {
        oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request');
        return;
      }
      if (!verifyPkce(verifier, codeDoc.codeChallenge)) {
        oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
        return;
      }
      if (!(await this.roleFor(codeDoc.uid, true))) {
        oauthError(res, 400, 'invalid_grant', 'This account is not a household member');
        return;
      }
      const tokens = await this.issueTokens(codeDoc, randomToken('fam_'));
      this.tokenResponse(res, tokens, codeDoc.scope);
      return;
    }

    if (grantType === 'refresh_token') {
      const refresh = str(body.refresh_token, 200);
      if (!refresh) {
        oauthError(res, 400, 'invalid_request', 'refresh_token is required');
        return;
      }
      const ref = this.fs.collection(STORE.tokens).doc(sha256Hex(refresh));
      const now = this.now();
      // Rotation is decided inside a transaction so the grace window is set exactly once.
      const outcome = await this.fs.runTransaction(async (tx) => {
        const doc = (await tx.get(ref)).data() as TokenDoc | undefined;
        if (!doc || doc.kind !== 'refresh') return { kind: 'invalid' as const };
        if (clientId && clientId !== doc.clientId) return { kind: 'wrong_client' as const };
        if (doc.expiresAtMillis < now) {
          // An already-exchanged token offered again after its grace window: treat as stolen.
          return doc.rotatedAtMillis ? { kind: 'reused' as const, doc } : { kind: 'invalid' as const };
        }
        if (!doc.rotatedAtMillis) {
          tx.update(ref, { rotatedAtMillis: now, expiresAtMillis: Math.min(doc.expiresAtMillis, now + REFRESH_REUSE_GRACE_MS) });
        }
        return { kind: 'ok' as const, doc };
      });
      if (outcome.kind === 'wrong_client') {
        oauthError(res, 400, 'invalid_grant', 'Refresh token belongs to a different app');
        return;
      }
      if (outcome.kind === 'reused') {
        await this.revokeFamily(outcome.doc.familyId);
        this.log('mcp oauth: refresh token reused after rotation, connection revoked');
        oauthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
        return;
      }
      if (outcome.kind === 'invalid') {
        oauthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
        return;
      }
      const doc = outcome.doc;
      // Still in the household? If not, everything from this approval goes.
      if (!(await this.roleFor(doc.uid, true))) {
        await this.revokeFamily(doc.familyId);
        oauthError(res, 400, 'invalid_grant', 'This account is no longer a household member');
        return;
      }
      const tokens = await this.issueTokens(doc, doc.familyId);
      this.tokenResponse(res, tokens, doc.scope);
      return;
    }

    oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  };

  /** RFC 7009. Revoking any token of a connection revokes all of it. */
  handleRevoke = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const token = str(bodyOf(req).token, 200);
    if (token) {
      const doc = (await this.fs.collection(STORE.tokens).doc(sha256Hex(token)).get()).data() as TokenDoc | undefined;
      if (doc) {
        await this.revokeFamily(doc.familyId);
        this.log('mcp oauth: connection revoked');
      }
    }
    // Always 200, even for a token nobody knows.
    res.status(200).set('Cache-Control', 'no-store').end();
  };

  // ---------------------------------------------------------- bearer lookup

  /** Who a bearer token belongs to, or undefined when it is unknown, expired, or its owner is no longer a member. */
  async verifyAccessToken(token: string): Promise<Principal | undefined> {
    if (!token.startsWith(TOKEN_PREFIX.access) || token.length > 200) return undefined;
    const doc = (await this.fs.collection(STORE.tokens).doc(sha256Hex(token)).get()).data() as TokenDoc | undefined;
    if (!doc || doc.kind !== 'access' || doc.expiresAtMillis < this.now()) return undefined;
    const [role, client] = await Promise.all([this.roleFor(doc.uid), this.getClient(doc.clientId)]);
    if (!role) return undefined;
    return {
      uid: doc.uid,
      role,
      scopes: doc.scope.split(' ').filter(Boolean),
      clientId: doc.clientId,
      clientName: client?.clientName ?? 'MCP client',
    };
  }

  /**
   * Deletes expired codes and tokens and client registrations nobody uses.
   * Called now and then from the token endpoint, so nothing grows forever
   * without a scheduled job.
   */
  async sweepExpired(): Promise<number> {
    const now = this.now();
    let removed = 0;
    for (const [path, field] of [
      [STORE.codes, 'expiresAtMillis'],
      [STORE.tokens, 'expiresAtMillis'],
      [STORE.clients, 'sweepAtMillis'],
    ] as const) {
      const snap = await this.fs.collection(path).where(field, '<', now).limit(200).get();
      if (snap.empty) continue;
      const batch = this.fs.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      removed += snap.size;
    }
    if (removed > 0) this.log('mcp oauth: swept expired records', { removed });
    return removed;
  }
}
