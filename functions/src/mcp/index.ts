/**
 * The Wattwise MCP server: lets a household member point Claude (or any other
 * MCP client) at the site and ask about their vehicles, drives, charging and
 * trips, signing in with their phone the way they do in the app. Read-only,
 * unless the person also ticks "allow sending commands" when they connect:
 * then the same connection can send the allowed vehicle commands.
 *
 * Hosting rewrites send these here (firebase.json):
 *   /api/mcp, /api/mcp/oauth/*      the endpoint and its OAuth server
 *   /.well-known/oauth-*            OAuth discovery, from the origin root
 * Contract: docs/ARCHITECTURE.md, "MCP server".
 */
import { getAuth } from 'firebase-admin/auth';
import { logger } from 'firebase-functions/v2';
import { onRequest } from 'firebase-functions/v2/https';
import { appConfigCache, db, placesCache } from '../firebase';
import { COMMAND_SECRETS, commandService } from '../runtime';
import { MCP_PATH, OAUTH_PATH, publicBase } from './config';
import { authorizationServerMetadata, OAuthServer, protectedResourceMetadata } from './oauth';
import { McpProtocol } from './protocol';
import { buildTools } from './tools';
import type { HttpReq, HttpRes } from './types';

type Handler = (req: HttpReq, res: HttpRes) => Promise<void> | void;

/**
 * MCP clients that run in a browser (the inspector, web chat apps) need CORS.
 * Tokens go in a header, never a cookie, so any origin is safe.
 */
function cors(res: HttpRes): void {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
  res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.set('Access-Control-Expose-Headers', 'WWW-Authenticate');
}

export interface McpApp {
  oauth: OAuthServer;
  protocol: McpProtocol;
  handle(req: HttpReq, res: HttpRes): Promise<void>;
}

/** The whole server as one request handler, with its dependencies passed in so tests can run it. */
export function createMcpApp(deps: { oauth: OAuthServer; protocol: McpProtocol; sweepChance?: () => boolean }): McpApp {
  const { oauth, protocol } = deps;
  const sweepChance = deps.sweepChance ?? (() => Math.random() < 0.05);
  const routes: Record<string, Handler> = {
    [`POST ${MCP_PATH}`]: protocol.handlePost,
    [`GET ${MCP_PATH}`]: protocol.handleOther,
    [`DELETE ${MCP_PATH}`]: protocol.handleOther,
    [`POST ${OAUTH_PATH}/register`]: oauth.handleRegister,
    [`GET ${OAUTH_PATH}/authorize`]: oauth.handleAuthorizeGet,
    [`POST ${OAUTH_PATH}/authorize`]: oauth.handleAuthorizePost,
    [`POST ${OAUTH_PATH}/who`]: oauth.handleWho,
    [`POST ${OAUTH_PATH}/token`]: async (req, res) => {
      await oauth.handleToken(req, res);
      // Now and then tidy up what has expired. Awaited: a v2 instance may be frozen once the response is sent.
      if (sweepChance()) await oauth.sweepExpired().catch((e) => logger.error('mcp sweep failed', { error: e instanceof Error ? e.message : String(e) }));
    },
    [`POST ${OAUTH_PATH}/revoke`]: oauth.handleRevoke,
  };

  const handle = async (req: HttpReq, res: HttpRes): Promise<void> => {
    const path = req.path.replace(/\/+$/, '') || '/';
    // The consent page and the form it posts are for a person's browser on our own origin: no CORS there.
    const isPage = path === `${OAUTH_PATH}/authorize`;
    if (!isPage) cors(res);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    try {
      if (req.method === 'GET' && path.startsWith('/.well-known/oauth-authorization-server')) {
        res.set('Cache-Control', 'public, max-age=300').json(authorizationServerMetadata(publicBase(req)));
        return;
      }
      if (req.method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
        res.set('Cache-Control', 'public, max-age=300').json(protectedResourceMetadata(publicBase(req)));
        return;
      }
      const handler = routes[`${req.method} ${path}`];
      if (!handler) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      await handler(req, res);
    } catch (e) {
      // The message only: a stack or the request could carry a token or a location.
      logger.error('mcp request failed', { error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) res.status(500).json({ error: 'server_error' });
    }
  };
  return { oauth, protocol, handle };
}

let app: McpApp | undefined;

function liveApp(): McpApp {
  if (!app) {
    const fs = db(); // also makes sure the default Admin app exists before getAuth()
    const oauth = new OAuthServer({
      fs,
      verifyIdToken: (token, checkRevoked) => getAuth().verifyIdToken(token, checkRevoked),
      log: (message, fields) => logger.info(message, fields ?? {}),
    });
    const protocol = new McpProtocol({
      tools: buildTools({
        fs,
        now: Date.now,
        config: () => appConfigCache.get(),
        places: () => placesCache.get(),
        // Built on first use: the data tools need no secret and no Tesla client.
        commands: { run: (req) => commandService().run(req), status: (vin, refresh) => commandService().status(vin, refresh) },
      }),
      verifyAccessToken: (token) => oauth.verifyAccessToken(token),
      log: (level, message, fields) => logger[level](message, fields ?? {}),
    });
    app = createMcpApp({ oauth, protocol });
  }
  return app;
}

/**
 * Public by design: MCP clients arrive with no Google credentials, and every
 * data route checks its own bearer token. The secrets are for the command
 * tools only (the Tesla token refresh, and the push sender the refresh after a
 * command may use); the timeout allows for a wake before a command.
 */
export const mcp = onRequest({ invoker: 'public', cors: false, timeoutSeconds: 120, memory: '256MiB', maxInstances: 5, secrets: COMMAND_SECRETS }, async (req, res) => {
  await liveApp().handle(req, res as unknown as HttpRes);
});
