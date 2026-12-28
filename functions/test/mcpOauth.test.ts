/**
 * The MCP server's OAuth flow end to end through its request handler, on an
 * in-memory Firestore. Ids, tokens and accounts are all made up here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SITE_ORIGIN } from '../src/config';
import { ACCESS_TOKEN_TTL_MS, AUTH_CODE_TTL_MS, MCP_PATH, OAUTH_PATH, REFRESH_REUSE_GRACE_MS, REFRESH_TOKEN_TTL_MS, STORE, UNUSED_CLIENT_TTL_MS } from '../src/mcp/config';
import { createMcpApp, type McpApp } from '../src/mcp/index';
import { isAllowedRedirectUri, OAuthServer, sha256Hex, verifyPkce } from '../src/mcp/oauth';
import { McpProtocol } from '../src/mcp/protocol';
import { FakeFirestore, FakeRes, fakeReq, pkce } from './mcpHelpers';

const REDIRECT = 'https://client.example/callback';
const ID_TOKENS: Record<string, string> = { 'id-owner': 'owner', 'id-member': 'member1', 'id-stranger': 'stranger' };

describe('mcp oauth', () => {
  let store: FakeFirestore;
  let now: number;
  let app: McpApp;
  let revoked: Set<string>;

  const call = async (method: string, path: string, opts: Parameters<typeof fakeReq>[2] = {}): Promise<FakeRes> => {
    const res = new FakeRes();
    await app.handle(fakeReq(method, path, opts), res);
    return res;
  };

  const register = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await call('POST', `${OAUTH_PATH}/register`, { body: { client_name: 'Test Client', redirect_uris: [REDIRECT], ...extra } });
    expect(res.statusCode).toBe(201);
    return res.json_.client_id as string;
  };

  const authorizeBody = (clientId: string, challenge: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'st-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    decision: 'allow',
    id_token: 'id-owner',
    ...extra,
  });

  /** Registers a client and approves it; returns what the token endpoint needs. */
  const approve = async (idToken = 'id-owner', seed = 'a'): Promise<{ clientId: string; code: string; verifier: string }> => {
    const clientId = await register();
    const { verifier, challenge } = pkce(seed);
    const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { id_token: idToken }) });
    expect(res.statusCode).toBe(302);
    return { clientId, code: res.redirected.get('code')!, verifier };
  };

  const exchange = (p: { clientId: string; code: string; verifier: string }, extra: Record<string, unknown> = {}): Promise<FakeRes> =>
    call('POST', `${OAUTH_PATH}/token`, {
      body: { grant_type: 'authorization_code', client_id: p.clientId, code: p.code, code_verifier: p.verifier, redirect_uri: REDIRECT, ...extra },
    });

  const connect = async (idToken = 'id-owner'): Promise<{ clientId: string; access: string; refresh: string }> => {
    const p = await approve(idToken);
    const res = await exchange(p);
    expect(res.statusCode).toBe(200);
    return { clientId: p.clientId, access: res.json_.access_token, refresh: res.json_.refresh_token };
  };

  const refresh = (token: string, clientId?: string): Promise<FakeRes> =>
    call('POST', `${OAUTH_PATH}/token`, { body: { grant_type: 'refresh_token', refresh_token: token, ...(clientId ? { client_id: clientId } : {}) } });

  beforeEach(async () => {
    store = new FakeFirestore();
    now = Date.UTC(2026, 0, 1);
    revoked = new Set();
    await store.doc('config/access').set({ ownerUid: 'owner', memberUids: ['member1'] });
    const oauth = new OAuthServer({
      fs: store.asFirestore(),
      now: () => now,
      verifyIdToken: async (token, checkRevoked) => {
        const uid = ID_TOKENS[token];
        if (!uid || (checkRevoked && revoked.has(uid))) throw new Error('bad token');
        return { uid };
      },
    });
    const protocol = new McpProtocol({ tools: [], verifyAccessToken: (t) => oauth.verifyAccessToken(t) });
    app = createMcpApp({ oauth, protocol, sweepChance: () => false });
  });

  describe('helpers', () => {
    it('verifies PKCE S256 and nothing else', () => {
      const { verifier, challenge } = pkce();
      expect(verifyPkce(verifier, challenge)).toBe(true);
      expect(verifyPkce(pkce('b').verifier, challenge)).toBe(false);
      // The "plain" method (challenge equals verifier) must not pass.
      expect(verifyPkce(verifier, verifier)).toBe(false);
      expect(verifyPkce('short', challenge)).toBe(false);
      expect(verifyPkce(`${verifier}!`, challenge)).toBe(false);
      expect(verifyPkce('', '')).toBe(false);
    });

    it('allows https and loopback http redirect URIs only', () => {
      expect(isAllowedRedirectUri('https://client.example/cb')).toBe(true);
      expect(isAllowedRedirectUri('http://localhost:6274/oauth/callback')).toBe(true);
      expect(isAllowedRedirectUri('http://127.0.0.1:8080/cb')).toBe(true);
      expect(isAllowedRedirectUri('http://client.example/cb')).toBe(false);
      expect(isAllowedRedirectUri('http://localhost.evil.example/cb')).toBe(false);
      expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
      expect(isAllowedRedirectUri('myapp://callback')).toBe(false);
      expect(isAllowedRedirectUri('https://user:pw@client.example/cb')).toBe(false);
      expect(isAllowedRedirectUri('https://client.example/cb#frag')).toBe(false);
      expect(isAllowedRedirectUri('not a url')).toBe(false);
      expect(isAllowedRedirectUri(`https://client.example/${'x'.repeat(3000)}`)).toBe(false);
    });
  });

  describe('discovery', () => {
    it('describes the authorization server', async () => {
      const res = await call('GET', '/.well-known/oauth-authorization-server', { headers: { 'x-forwarded-host': 'wattwise-tesla-4821.web.app' } });
      expect(res.statusCode).toBe(200);
      expect(res.json_).toMatchObject({
        issuer: SITE_ORIGIN,
        authorization_endpoint: `${SITE_ORIGIN}${OAUTH_PATH}/authorize`,
        token_endpoint: `${SITE_ORIGIN}${OAUTH_PATH}/token`,
        registration_endpoint: `${SITE_ORIGIN}${OAUTH_PATH}/register`,
        revocation_endpoint: `${SITE_ORIGIN}${OAUTH_PATH}/revoke`,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['read', 'control'],
      });
    });

    it('describes the protected resource, also under the path-suffixed form', async () => {
      for (const path of ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${MCP_PATH}`]) {
        const res = await call('GET', path);
        expect(res.json_).toMatchObject({ resource: `${SITE_ORIGIN}${MCP_PATH}`, authorization_servers: [SITE_ORIGIN] });
      }
    });

    it('does not believe a forged host', async () => {
      const res = await call('GET', '/.well-known/oauth-authorization-server', { headers: { 'x-forwarded-host': 'evil.example' } });
      expect(res.json_.issuer).toBe(SITE_ORIGIN);
      expect(JSON.stringify(res.body)).not.toContain('evil.example');
    });
  });

  describe('registration', () => {
    it('registers a public client under private/', async () => {
      const res = await call('POST', `${OAUTH_PATH}/register`, { body: { client_name: 'Claude', redirect_uris: [REDIRECT, 'http://localhost:6274/cb'] } });
      expect(res.statusCode).toBe(201);
      expect(res.json_).toMatchObject({ client_name: 'Claude', token_endpoint_auth_method: 'none', redirect_uris: [REDIRECT, 'http://localhost:6274/cb'] });
      expect(res.json_.client_secret).toBeUndefined();
      expect(store.docs.get(`${STORE.clients}/${res.json_.client_id}`)).toMatchObject({ clientName: 'Claude' });
      expect([...store.docs.keys()].every((k) => k.startsWith('private/') || k.startsWith('config/'))).toBe(true);
    });

    it('rejects bad redirect URIs and confidential clients', async () => {
      const bad = async (body: unknown): Promise<string> => {
        const res = await call('POST', `${OAUTH_PATH}/register`, { body });
        expect(res.statusCode).toBe(400);
        return res.json_.error;
      };
      expect(await bad({ redirect_uris: [] })).toBe('invalid_redirect_uri');
      expect(await bad({})).toBe('invalid_redirect_uri');
      expect(await bad({ redirect_uris: ['http://client.example/cb'] })).toBe('invalid_redirect_uri');
      expect(await bad({ redirect_uris: [REDIRECT, 'javascript:alert(1)'] })).toBe('invalid_redirect_uri');
      expect(await bad({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://client.example/${i}`) })).toBe('invalid_redirect_uri');
      expect(await bad({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post' })).toBe('invalid_client_metadata');
      expect(store.docs.size).toBe(1); // only config/access
    });
  });

  describe('authorize', () => {
    it('shows the consent page with the client, the grant and no way to be framed', async () => {
      const clientId = await register({ client_name: '<script>alert(1)</script>' });
      const { challenge } = pkce();
      const res = await call('GET', `${OAUTH_PATH}/authorize`, {
        query: { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'st"1', code_challenge: challenge, code_challenge_method: 'S256' },
      });
      expect(res.statusCode).toBe(200);
      const html = String(res.body);
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('value="st&quot;1"');
      expect(html).toContain('Read-only access');
      expect(html).toContain('client.example');
      expect(html).toContain(`${SITE_ORIGIN}${OAUTH_PATH}/authorize`);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['cache-control']).toBe('no-store');
      // The page is for a browser on our own origin: no CORS.
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('never redirects to an address the client did not register', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const base = { response_type: 'code', client_id: clientId, state: 's', code_challenge: challenge, code_challenge_method: 'S256' };
      for (const redirect_uri of ['https://evil.example/callback', `${REDIRECT}/extra`, `${REDIRECT}?x=1`, 'https://client.example/', '']) {
        const get = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...base, redirect_uri } });
        expect(get.statusCode).toBe(400);
        expect(get.redirectUrl).toBeUndefined();
        const post = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { redirect_uri }) });
        expect(post.statusCode).toBe(400);
        expect(post.redirectUrl).toBeUndefined();
      }
      const unknown = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...base, client_id: 'ww_mcp_client_doesnotexistdoesnotexist', redirect_uri: REDIRECT } });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.redirectUrl).toBeUndefined();
      const pathy = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...base, client_id: '../../config/access', redirect_uri: REDIRECT } });
      expect(pathy.statusCode).toBe(400);
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.codes))).toBe(false);
    });

    it('requires response_type=code and PKCE S256', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const q = { client_id: clientId, redirect_uri: REDIRECT, state: 'st-9' };
      const noType = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...q, response_type: 'token', code_challenge: challenge, code_challenge_method: 'S256' } });
      expect(noType.redirected.get('error')).toBe('unsupported_response_type');
      expect(noType.redirected.get('state')).toBe('st-9');
      const noPkce = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...q, response_type: 'code' } });
      expect(noPkce.redirected.get('error')).toBe('invalid_request');
      const plain = await call('GET', `${OAUTH_PATH}/authorize`, { query: { ...q, response_type: 'code', code_challenge: challenge, code_challenge_method: 'plain' } });
      expect(plain.redirected.get('error')).toBe('invalid_request');
      const postPlain = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { code_challenge_method: 'plain' }) });
      expect(postPlain.redirected.get('error')).toBe('invalid_request');
      expect(postPlain.redirected.get('code')).toBeNull();
    });

    it('tells the consent page whether the signed-in person is a member', async () => {
      expect((await call('POST', `${OAUTH_PATH}/who`, { body: { id_token: 'id-owner' } })).json_).toEqual({ member: true, role: 'owner' });
      expect((await call('POST', `${OAUTH_PATH}/who`, { body: { id_token: 'id-member' } })).json_).toEqual({ member: true, role: 'member' });
      expect((await call('POST', `${OAUTH_PATH}/who`, { body: { id_token: 'id-stranger' } })).json_).toEqual({ member: false });
      expect((await call('POST', `${OAUTH_PATH}/who`, { body: { id_token: 'nonsense' } })).statusCode).toBe(401);
      expect((await call('POST', `${OAUTH_PATH}/who`, { body: {} })).statusCode).toBe(401);
    });

    it('issues a code to a member and stores only its hash', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { id_token: 'id-member' }) });
      expect(res.statusCode).toBe(302);
      expect(res.redirectUrl!.startsWith(`${REDIRECT}?`)).toBe(true);
      expect(res.redirected.get('state')).toBe('st-1');
      const code = res.redirected.get('code')!;
      expect(code).toMatch(/^ww_mcp_code_/);
      expect(store.docs.get(`${STORE.codes}/${sha256Hex(code)}`)).toMatchObject({ uid: 'member1', clientId, scope: 'read', redirectUri: REDIRECT });
      expect(store.dump()).not.toContain(code);
    });

    it('refuses a signed-in non-member clearly and issues nothing', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { id_token: 'id-stranger' }) });
      expect(res.statusCode).toBe(403);
      expect(res.redirectUrl).toBeUndefined();
      expect(String(res.body)).toContain('Not a household member');
      expect(String(res.body)).toContain('nothing was connected');
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.codes) || k.startsWith(STORE.tokens))).toBe(false);
    });

    it('refuses when there is no household yet', async () => {
      await store.doc('config/access').delete();
      const clientId = await register();
      const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, pkce().challenge) });
      expect(res.statusCode).toBe(403);
    });

    it('refuses a missing, invalid or revoked sign-in', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      for (const id_token of ['', 'nonsense', undefined]) {
        const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, { id_token }) });
        expect(res.statusCode).toBe(401);
        expect(res.redirectUrl).toBeUndefined();
      }
      revoked.add('owner');
      expect((await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge) })).statusCode).toBe(401);
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.codes))).toBe(false);
    });

    it('sends a cancel back as access_denied', async () => {
      const clientId = await register();
      const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, pkce().challenge, { decision: 'deny', id_token: '' }) });
      expect(res.redirected.get('error')).toBe('access_denied');
      expect(res.redirected.get('state')).toBe('st-1');
      expect(res.redirected.get('code')).toBeNull();
    });
  });

  describe('token', () => {
    it('exchanges a code for tokens and stores only their hashes', async () => {
      const p = await approve();
      const res = await exchange(p);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json_).toMatchObject({ token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_MS / 1000, scope: 'read' });
      const { access_token, refresh_token } = res.json_;
      expect(access_token).toMatch(/^ww_mcp_at_/);
      expect(refresh_token).toMatch(/^ww_mcp_rt_/);
      expect(store.docs.get(`${STORE.tokens}/${sha256Hex(access_token)}`)).toMatchObject({ kind: 'access', uid: 'owner' });
      expect(store.docs.get(`${STORE.tokens}/${sha256Hex(refresh_token)}`)).toMatchObject({ kind: 'refresh', uid: 'owner' });
      const dump = store.dump();
      for (const secret of [access_token, refresh_token, p.code, p.verifier]) expect(dump).not.toContain(secret);
      expect(await app.oauth.verifyAccessToken(access_token)).toMatchObject({ uid: 'owner', role: 'owner', scopes: ['read'], clientName: 'Test Client' });
    });

    it('makes a code single use', async () => {
      const p = await approve();
      expect((await exchange(p)).statusCode).toBe(200);
      const again = await exchange(p);
      expect(again.statusCode).toBe(400);
      expect(again.json_.error).toBe('invalid_grant');
    });

    it('lets only one of two simultaneous exchanges win', async () => {
      const p = await approve();
      const results = await Promise.all([exchange(p), exchange(p), exchange(p)]);
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(results.filter((r) => r.json_.error === 'invalid_grant')).toHaveLength(2);
    });

    it('rejects an expired code', async () => {
      const p = await approve();
      now += AUTH_CODE_TTL_MS + 1000;
      const res = await exchange(p);
      expect(res.json_.error).toBe('invalid_grant');
      expect(store.docs.has(`${STORE.codes}/${sha256Hex(p.code)}`)).toBe(false);
    });

    it('rejects a wrong PKCE verifier and burns the code', async () => {
      const p = await approve();
      const wrong = await exchange({ ...p, verifier: pkce('z').verifier });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json_).toMatchObject({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
      // The right verifier no longer helps: the code is gone.
      expect((await exchange(p)).json_.error).toBe('invalid_grant');
    });

    it('rejects another client, another redirect URI and missing parts', async () => {
      const other = await register();
      const a = await approve();
      expect((await exchange({ ...a, clientId: other })).json_.error).toBe('invalid_grant');
      const b = await approve();
      expect((await exchange(b, { redirect_uri: 'https://evil.example/callback' })).json_.error).toBe('invalid_grant');
      const c = await approve();
      expect((await exchange({ ...c, verifier: '' })).json_.error).toBe('invalid_request');
      expect((await call('POST', `${OAUTH_PATH}/token`, { body: { grant_type: 'password' } })).json_.error).toBe('unsupported_grant_type');
      expect((await call('POST', `${OAUTH_PATH}/token`, { body: undefined })).json_.error).toBe('unsupported_grant_type');
    });

    it('does not hand tokens to someone removed between approval and exchange', async () => {
      const p = await approve('id-member');
      await store.doc('config/access').set({ ownerUid: 'owner', memberUids: [] });
      expect((await exchange(p)).json_.error).toBe('invalid_grant');
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.tokens))).toBe(false);
    });
  });

  describe('refresh', () => {
    it('rotates: new tokens come back and the old refresh token soon stops working', async () => {
      const c = await connect();
      now += 30 * 60_000;
      const first = await refresh(c.refresh, c.clientId);
      expect(first.statusCode).toBe(200);
      expect(first.json_.refresh_token).not.toBe(c.refresh);
      expect(first.json_.access_token).not.toBe(c.access);
      expect(await app.oauth.verifyAccessToken(first.json_.access_token)).toMatchObject({ uid: 'owner' });

      // Inside the grace window a retry of the same refresh still works (a lost answer, two tabs).
      now += REFRESH_REUSE_GRACE_MS - 1000;
      expect((await refresh(c.refresh)).statusCode).toBe(200);

      // The chain carries on from the new token.
      const next = await refresh(first.json_.refresh_token);
      expect(next.statusCode).toBe(200);
    });

    it('treats a rotated token offered after the grace window as stolen and revokes the connection', async () => {
      const c = await connect();
      const first = await refresh(c.refresh);
      expect(first.statusCode).toBe(200);
      now += REFRESH_REUSE_GRACE_MS + 1000;
      const replay = await refresh(c.refresh);
      expect(replay.statusCode).toBe(400);
      expect(replay.json_.error).toBe('invalid_grant');
      expect(await app.oauth.verifyAccessToken(first.json_.access_token)).toBeUndefined();
      expect((await refresh(first.json_.refresh_token)).json_.error).toBe('invalid_grant');
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.tokens))).toBe(false);
    });

    it('rejects unknown, expired and mismatched refresh tokens, and access tokens used as one', async () => {
      const c = await connect();
      expect((await refresh('ww_mcp_rt_unknown')).json_.error).toBe('invalid_grant');
      expect((await refresh('')).json_.error).toBe('invalid_request');
      expect((await refresh(c.access)).json_.error).toBe('invalid_grant');
      const other = await register();
      expect((await refresh(c.refresh, other)).json_.error).toBe('invalid_grant');
      // The mismatch did not consume it.
      now += REFRESH_TOKEN_TTL_MS + 1000;
      expect((await refresh(c.refresh, c.clientId)).json_.error).toBe('invalid_grant');
    });

    it('cuts off a person who is no longer in the household', async () => {
      const c = await connect('id-member');
      await store.doc('config/access').set({ ownerUid: 'owner', memberUids: [] });
      const res = await refresh(c.refresh);
      expect(res.statusCode).toBe(400);
      expect(res.json_.error).toBe('invalid_grant');
      expect([...store.docs.keys()].some((k) => k.startsWith(STORE.tokens))).toBe(false);
    });
  });

  describe('revoke', () => {
    it('revoking either token ends the whole connection, and only that one', async () => {
      const a = await connect();
      const b = await connect('id-member');
      const res = await call('POST', `${OAUTH_PATH}/revoke`, { body: { token: a.refresh } });
      expect(res.statusCode).toBe(200);
      expect(await app.oauth.verifyAccessToken(a.access)).toBeUndefined();
      expect((await refresh(a.refresh)).json_.error).toBe('invalid_grant');
      expect(await app.oauth.verifyAccessToken(b.access)).toMatchObject({ uid: 'member1', role: 'member' });

      await call('POST', `${OAUTH_PATH}/revoke`, { body: { token: b.access } });
      expect((await refresh(b.refresh)).json_.error).toBe('invalid_grant');
    });

    it('answers 200 for a token nobody knows', async () => {
      expect((await call('POST', `${OAUTH_PATH}/revoke`, { body: { token: 'ww_mcp_at_unknown' } })).statusCode).toBe(200);
      expect((await call('POST', `${OAUTH_PATH}/revoke`, { body: {} })).statusCode).toBe(200);
    });
  });

  describe('bearer tokens', () => {
    it('expire after an hour', async () => {
      const c = await connect();
      now += ACCESS_TOKEN_TTL_MS - 1000;
      expect(await app.oauth.verifyAccessToken(c.access)).toBeDefined();
      now += 2000;
      expect(await app.oauth.verifyAccessToken(c.access)).toBeUndefined();
    });

    it('are access tokens only', async () => {
      const c = await connect();
      expect(await app.oauth.verifyAccessToken(c.refresh)).toBeUndefined();
      expect(await app.oauth.verifyAccessToken('ww_mcp_at_unknown')).toBeUndefined();
      expect(await app.oauth.verifyAccessToken('')).toBeUndefined();
      expect(await app.oauth.verifyAccessToken(sha256Hex(c.access))).toBeUndefined();
    });

    it('stop working within a minute of the person leaving the household', async () => {
      const c = await connect('id-member');
      expect(await app.oauth.verifyAccessToken(c.access)).toMatchObject({ role: 'member' });
      await store.doc('config/access').set({ ownerUid: 'owner', memberUids: [] });
      now += 61_000;
      expect(await app.oauth.verifyAccessToken(c.access)).toBeUndefined();
    });
  });

  describe('the endpoint', () => {
    it('answers 401 with the metadata pointer when there is no token', async () => {
      const res = await call('POST', MCP_PATH, { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${SITE_ORIGIN}/.well-known/oauth-protected-resource"`);
      expect(res.headers['access-control-expose-headers']).toBe('WWW-Authenticate');
    });

    it('answers 401 invalid_token for a bad or revoked token', async () => {
      const bad = await call('POST', MCP_PATH, { headers: { Authorization: 'Bearer ww_mcp_at_nope' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
      expect(bad.statusCode).toBe(401);
      expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
      const c = await connect();
      await call('POST', `${OAUTH_PATH}/revoke`, { body: { token: c.access } });
      const gone = await call('POST', MCP_PATH, { headers: { Authorization: `Bearer ${c.access}` }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
      expect(gone.statusCode).toBe(401);
    });

    it('serves a connected client', async () => {
      const c = await connect();
      const res = await call('POST', MCP_PATH, { headers: { Authorization: `Bearer ${c.access}` }, body: { jsonrpc: '2.0', id: 7, method: 'ping' } });
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
      expect(res.headers['access-control-allow-origin']).toBe('*');
    });

    it('handles preflight, the unused verbs and unknown routes', async () => {
      const pre = await call('OPTIONS', MCP_PATH);
      expect(pre.statusCode).toBe(204);
      expect(pre.headers['access-control-allow-headers']).toContain('Authorization');
      const get = await call('GET', MCP_PATH);
      expect(get.statusCode).toBe(405);
      expect(get.headers.allow).toBe('POST');
      expect((await call('DELETE', MCP_PATH)).statusCode).toBe(405);
      expect((await call('GET', `${OAUTH_PATH}/token`)).statusCode).toBe(404);
      expect((await call('GET', '/api/other')).statusCode).toBe(404);
      // A trailing slash is the same route.
      expect((await call('GET', `${MCP_PATH}/`)).statusCode).toBe(405);
    });
  });

  describe('the control scope', () => {
    const page = async (clientId: string, scope?: string): Promise<string> => {
      const res = await call('GET', `${OAUTH_PATH}/authorize`, {
        query: { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge, code_challenge_method: 'S256', ...(scope === undefined ? {} : { scope }) },
      });
      expect(res.statusCode).toBe(200);
      return String(res.body);
    };
    /** Approves with the given form fields and returns the tokens. */
    const connectWith = async (extra: Record<string, unknown>): Promise<{ scope: string; access: string; refresh: string }> => {
      const clientId = await register();
      const { verifier, challenge } = pkce();
      const res = await call('POST', `${OAUTH_PATH}/authorize`, { body: authorizeBody(clientId, challenge, extra) });
      expect(res.statusCode).toBe(302);
      const tokens = await exchange({ clientId, code: res.redirected.get('code')!, verifier });
      expect(tokens.statusCode).toBe(200);
      return { scope: tokens.json_.scope, access: tokens.json_.access_token, refresh: tokens.json_.refresh_token };
    };

    it('offers control as a separate box that is not ticked, and says what it can never do', async () => {
      const clientId = await register();
      for (const scope of [undefined, 'read control', 'control']) {
        const html = await page(clientId, scope);
        const box = /<input[^>]*name="allow_control"[^>]*>/.exec(html)?.[0] ?? '';
        expect(box).toContain('type="checkbox"');
        expect(box).toContain('value="1"');
        expect(box).not.toMatch(/checked/i);
        expect(html).not.toMatch(/checked/i);
        expect(html).toContain('Also allow sending commands');
        expect(html).toContain('Read-only access');
        for (const words of ['climate', 'charging', 'Sentry Mode', 'wake a sleeping car', 'cannot unlock the car', 'start the car or drive it', 'Leave the box empty and it can only read']) {
          expect(html.replace(/\s+/g, ' ')).toContain(words);
        }
      }
    });

    it('does not offer control to a client that asked for read alone', async () => {
      const clientId = await register();
      const html = await page(clientId, 'read');
      expect(html).not.toContain('allow_control');
      expect(html).toContain('It cannot send commands to a car');
    });

    it('grants read alone unless the box was ticked', async () => {
      for (const extra of [{}, { allow_control: '' }, { allow_control: '0' }, { allow_control: 'on' }, { allow_control: true }, { scope: 'read control' }, { scope: 'control' }]) {
        const c = await connectWith(extra);
        expect(c.scope, JSON.stringify(extra)).toBe('read');
        expect((await app.oauth.verifyAccessToken(c.access))!.scopes).toEqual(['read']);
      }
    });

    it('grants control when the box was ticked, and keeps it across a refresh', async () => {
      const c = await connectWith({ allow_control: '1' });
      expect(c.scope).toBe('read control');
      expect((await app.oauth.verifyAccessToken(c.access))!.scopes).toEqual(['read', 'control']);
      const next = await refresh(c.refresh);
      expect(next.json_.scope).toBe('read control');
      expect((await app.oauth.verifyAccessToken(next.json_.access_token))!.scopes).toEqual(['read', 'control']);
    });

    it('never grants more than the client asked for', async () => {
      const c = await connectWith({ allow_control: '1', scope: 'read' });
      expect(c.scope).toBe('read');
      expect((await app.oauth.verifyAccessToken(c.access))!.scopes).toEqual(['read']);
    });

    it('leaves a connection made before control existed with read alone, however often it refreshes', async () => {
      // What such a connection looks like in storage: scope "read".
      const old = await connect();
      expect(store.docs.get(`${STORE.tokens}/${sha256Hex(old.refresh)}`)).toMatchObject({ scope: 'read' });
      let token = old.refresh;
      for (let i = 0; i < 3; i++) {
        const res = await refresh(token, old.clientId);
        expect(res.statusCode).toBe(200);
        expect(res.json_.scope).toBe('read');
        expect((await app.oauth.verifyAccessToken(res.json_.access_token))!.scopes).toEqual(['read']);
        token = res.json_.refresh_token;
        // A refresh request cannot ask for more either.
        const greedy = await call('POST', `${OAUTH_PATH}/token`, { body: { grant_type: 'refresh_token', refresh_token: token, scope: 'read control', allow_control: '1' } });
        expect(greedy.json_.scope).toBe('read');
        token = greedy.json_.refresh_token;
      }
    });
  });

  describe('sweep', () => {
    it('removes expired codes and tokens and clients nobody used, and keeps the rest', async () => {
      const used = await connect();
      const abandonedCode = await approve('id-member', 'c');
      const unused = await register();
      now += AUTH_CODE_TTL_MS + ACCESS_TOKEN_TTL_MS + 1000;
      expect(await app.oauth.sweepExpired()).toBe(2); // one code, one access token
      expect(store.docs.has(`${STORE.codes}/${sha256Hex(abandonedCode.code)}`)).toBe(false);
      expect(store.docs.has(`${STORE.tokens}/${sha256Hex(used.access)}`)).toBe(false);
      expect(store.docs.has(`${STORE.tokens}/${sha256Hex(used.refresh)}`)).toBe(true);

      now += UNUSED_CLIENT_TTL_MS;
      await app.oauth.sweepExpired();
      expect(store.docs.has(`${STORE.clients}/${unused}`)).toBe(false);
      expect(store.docs.has(`${STORE.clients}/${abandonedCode.clientId}`)).toBe(false);
      expect(store.docs.has(`${STORE.clients}/${used.clientId}`)).toBe(true);
      expect((await refresh(used.refresh)).statusCode).toBe(200);
    });
  });
});
