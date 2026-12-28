/**
 * Wattwise Cloud Functions (v2, us-central1).
 * Contract: docs/ARCHITECTURE.md.
 */
import { createHash } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { logger, setGlobalOptions } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { assertMember, claimAccess as claim, membersCache, parseAccess, roleOf } from './access';
import { CommandRefused } from './commands/allowlist';
import { VehicleRefused } from './commands/service';
import { ALLOWED_REDIRECT_URIS, PARTNER_DOMAIN, REGION } from './config';
import { appConfigCache, db } from './firebase';
import { runHourly } from './jobs';
import { sendToUser, webPushSender } from './notify/send';
import { invalidateRoster, refreshVehicle as refresh, runTick, syncRoster } from './poller/run';
import { COMMAND_SECRETS, TESLA_CLIENT_ID, TESLA_CLIENT_SECRET, VAPID_PRIVATE_KEY, commandService, invalidateTeslaTokens, meter, runtime, teslaTokens } from './runtime';
import { computeVehicleSetup, computeVehicleStats } from './stats/run';
import { TeslaClient, type TokenProvider } from './tesla/client';
import { modelFrom, yearFromVin } from './tesla/normalize';
import { TeslaAuthError, buildAuthorizeUrl, exchangeCode, newState } from './tesla/oauth';
import { ensurePartnerRegistered } from './tesla/partner';
import { AUTH_DOC, NotLinkedError } from './tesla/tokens';
import { vinTail } from './util/units';

setGlobalOptions({ region: REGION, maxInstances: 5, memory: '256MiB', timeoutSeconds: 60 });

const PARTNER_DOC = 'private/partner';
const OAUTH_STATE_TTL_MS = 10 * 60_000;

function requireString(v: unknown, name: string, max = 4096): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) {
    throw new HttpsError('invalid-argument', `${name} is required.`);
  }
  return v;
}

async function partnerRegistered(tryRegister: boolean): Promise<boolean> {
  const ref = db().doc(PARTNER_DOC);
  const d = (await ref.get()).data();
  if (d?.registered === true && d.domain === PARTNER_DOMAIN) return true;
  if (!tryRegister) return false;
  // Do not hammer Tesla if registration keeps failing (for example before the site is deployed).
  const last = d?.checkedAt instanceof Timestamp ? d.checkedAt.toMillis() : 0;
  if (Date.now() - last < 60_000) return false;
  const res = await ensurePartnerRegistered({
    clientId: TESLA_CLIENT_ID.value().trim(),
    clientSecret: TESLA_CLIENT_SECRET.value().trim(),
  });
  await ref.set(
    {
      registered: res.registered,
      domain: res.domain,
      keyTail: res.keyTail ?? null,
      error: res.error ?? null,
      status: res.status ?? null,
      checkedAt: FieldValue.serverTimestamp(),
      ...(res.registered ? { registeredAt: FieldValue.serverTimestamp() } : {}),
    },
    { merge: true },
  );
  if (!res.registered) logger.warn('partner registration not complete', { status: res.status, error: res.error });
  return res.registered;
}

// ------------------------------------------------------------------- access

export const claimAccess = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const phone = typeof req.auth?.token.phone_number === 'string' ? req.auth.token.phone_number : undefined;
  const result = await claim(db(), uid, phone);
  if (result.allowed) membersCache.clear();
  return result;
});

// -------------------------------------------------------------- Tesla OAuth

export const teslaAuthUrl = onCall({ secrets: [TESLA_CLIENT_ID] }, async (req) => {
  const uid = await assertMember(req);
  const redirectUri = requireString((req.data as { redirectUri?: unknown } | null)?.redirectUri, 'redirectUri', 200);
  if (!ALLOWED_REDIRECT_URIS.includes(redirectUri)) {
    throw new HttpsError('invalid-argument', 'That redirect URI is not allowed.');
  }
  const state = newState();
  await db().doc(`private/oauthState_${state}`).set({ uid, redirectUri, createdAt: FieldValue.serverTimestamp() });
  return { url: buildAuthorizeUrl(TESLA_CLIENT_ID.value().trim(), redirectUri, state) };
});

export const teslaExchange = onCall(
  { secrets: [TESLA_CLIENT_ID, TESLA_CLIENT_SECRET], timeoutSeconds: 120, memory: '512MiB' },
  async (req) => {
    const uid = await assertMember(req);
    const data = (req.data ?? {}) as { code?: unknown; state?: unknown };
    const code = requireString(data.code, 'code');
    const state = requireString(data.state, 'state', 128);
    if (!/^[A-Za-z0-9_-]+$/.test(state)) throw new HttpsError('invalid-argument', 'Invalid state.');
    const fs = db();

    // The state is single use: read and delete it atomically.
    const stateRef = fs.doc(`private/oauthState_${state}`);
    const saved = await fs.runTransaction(async (tx) => {
      const snap = await tx.get(stateRef);
      if (!snap.exists) return undefined;
      tx.delete(stateRef);
      return snap.data();
    });
    const createdAt = saved?.createdAt instanceof Timestamp ? saved.createdAt.toMillis() : 0;
    if (!saved || saved.uid !== uid || Date.now() - createdAt > OAUTH_STATE_TTL_MS || typeof saved.redirectUri !== 'string') {
      throw new HttpsError('failed-precondition', 'This sign-in link has expired. Start again.');
    }

    // Tesla rejects user tokens for an application whose domain is not registered in the region.
    const registered = await partnerRegistered(true).catch(() => false);

    let set;
    try {
      set = await exchangeCode({
        code,
        redirectUri: saved.redirectUri,
        clientId: TESLA_CLIENT_ID.value().trim(),
        clientSecret: TESLA_CLIENT_SECRET.value().trim(),
      });
    } catch (err) {
      logger.warn('code exchange failed', { status: err instanceof TeslaAuthError ? err.status : 0 });
      throw new HttpsError('failed-precondition', 'Tesla did not accept the sign-in. Try linking again.');
    }
    if (!set.refreshToken) {
      throw new HttpsError('failed-precondition', 'Tesla did not grant offline access. Link again and allow every permission.');
    }

    await fs.doc(AUTH_DOC).set({
      accessToken: set.accessToken,
      refreshToken: set.refreshToken,
      expiresAt: Timestamp.fromMillis(set.expiresAt),
      scopes: set.scopes,
      linkedByUid: uid,
      linkedAt: FieldValue.serverTimestamp(),
      invalid: false,
    });
    invalidateTeslaTokens();

    const fixed: TokenProvider = { getAccessToken: async () => set.accessToken };
    let list;
    try {
      list = await new TeslaClient(fixed, meter.record).listVehicles();
    } catch (err) {
      logger.warn('vehicle list after linking failed', { registered, error: err instanceof Error ? err.message : String(err) });
      throw new HttpsError(
        'unavailable',
        registered
          ? 'Linked, but Tesla did not return your vehicles. Try again in a minute.'
          : 'Linked, but the app is not registered with Tesla yet. Open Settings and try again in a minute.',
      );
    }

    const returned = new Set(list.map((v) => v.vin));
    const existing = await fs.collection('vehicles').get();
    const known = new Map(existing.docs.map((d) => [d.id, d.data()]));
    // Linked for the first time (new, or imported history only until now).
    const firstLinked = list.map((v) => v.vin).filter((vin) => known.get(vin)?.linked !== true && known.get(vin)?.sold !== true);
    const batch = fs.batch();
    for (const v of list) {
      const ref = fs.doc(`vehicles/${v.vin}`);
      const cur = known.get(v.vin);
      if (!cur) {
        batch.set(ref, {
          vin: v.vin,
          teslaId: v.teslaId,
          name: v.name ?? 'Tesla',
          model: modelFrom(undefined, v.vin),
          year: yearFromVin(v.vin),
          color: v.color,
          state: v.state,
          activity: 'unknown',
          linked: true,
          totals: { driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0 },
          range100: {},
        });
      } else {
        // Imported history lives here too: only touch identity and link fields.
        // `sold` is the integrator's to set and is left exactly as it is.
        const upd: Record<string, unknown> = { linked: true, state: v.state };
        if (v.teslaId) upd.teslaId = v.teslaId;
        if (v.name) upd.name = v.name;
        if (!cur.model || cur.model === 'unknown') upd.model = modelFrom(undefined, v.vin);
        if (cur.year === undefined && yearFromVin(v.vin) !== undefined) upd.year = yearFromVin(v.vin);
        batch.update(ref, upd);
      }
    }
    // Vehicles no longer in the Tesla account become history only.
    for (const [vin, cur] of known) {
      if (!returned.has(vin) && cur.linked === true) batch.update(fs.doc(`vehicles/${vin}`), { linked: false, state: 'unknown' });
    }
    await batch.commit();

    const polled = await syncRoster(fs, Date.now());
    invalidateRoster();
    const tz = (await appConfigCache.get()).timezone;
    await meter.flush(fs, Date.now(), tz, true).catch(() => undefined);
    logger.info('Tesla linked', { vehicles: list.map((v) => vinTail(v.vin)), polled: polled.length });
    // Insights should not wait for the nightly run. A failure here must not fail the link.
    for (const vin of firstLinked) {
      try {
        const run = await computeVehicleStats(fs, vin, Date.now(), { timezone: tz });
        logger.info('stats', { ...run, vin: vinTail(vin) });
      } catch (err) {
        logger.warn('stats after linking failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: true as const, vehicles: list.map((v) => ({ vin: v.vin, name: v.name ?? 'Tesla' })) };
  },
);

export const teslaStatus = onCall({ secrets: [TESLA_CLIENT_ID, TESLA_CLIENT_SECRET] }, async (req) => {
  await assertMember(req);
  const auth = (await db().doc(AUTH_DOC).get()).data();
  const needsRelink = auth?.invalid === true;
  const linked = !!auth && typeof auth.refreshToken === 'string' && !needsRelink;
  const linkedAt = auth?.linkedAt instanceof Timestamp ? auth.linkedAt.toMillis() : undefined;
  const registered = await partnerRegistered(true).catch((err) => {
    logger.warn('partner check failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  });
  return {
    linked,
    ...(linkedAt !== undefined ? { linkedAt } : {}),
    partnerRegistered: registered,
    ...(needsRelink ? { needsRelink: true } : {}),
  };
});

export const teslaUnlink = onCall(async (req) => {
  await assertMember(req);
  const fs = db();
  const vehicles = await fs.collection('vehicles').where('linked', '==', true).get();
  const batch = fs.batch();
  batch.delete(fs.doc(AUTH_DOC));
  for (const doc of vehicles.docs) {
    batch.update(doc.ref, { linked: false, state: 'unknown', activity: 'unknown' });
    // Drop the poll state so a later re-link starts clean instead of resuming a stale drive.
    batch.delete(fs.doc(`private/poll_${doc.id}`));
  }
  batch.set(fs.doc('private/poller'), { vins: [], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await batch.commit();
  invalidateTeslaTokens();
  invalidateRoster();
  return { ok: true as const };
});

// ------------------------------------------------------------------ vehicle

export const refreshVehicle = onCall(
  { secrets: [TESLA_CLIENT_ID, VAPID_PRIVATE_KEY], timeoutSeconds: 90 },
  async (req) => {
    await assertMember(req);
    const data = (req.data ?? {}) as { vin?: unknown; wake?: unknown };
    const vin = requireString(data.vin, 'vin', 32);
    if (!/^[A-Za-z0-9]+$/.test(vin)) throw new HttpsError('invalid-argument', 'Invalid VIN.');
    const v = (await db().doc(`vehicles/${vin}`).get()).data();
    if (!v) throw new HttpsError('not-found', 'Unknown vehicle.');
    // A sold or history-only vehicle is never polled or woken.
    if (v.sold === true || v.linked !== true) return { ok: false, state: typeof v.state === 'string' ? v.state : 'unknown' };
    try {
      return await refresh(runtime(), vin, data.wake === true);
    } catch (err) {
      if (err instanceof NotLinkedError) throw new HttpsError('failed-precondition', 'Link your Tesla account first.');
      logger.error('refresh failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
      throw new HttpsError('unavailable', 'Tesla did not answer. Try again shortly.');
    }
  },
);

// ----------------------------------------------------------------- commands

/** Turns the service's plain-word refusals into callable errors. */
function commandError(err: unknown): never {
  if (err instanceof CommandRefused) throw new HttpsError(err.reason === 'not_allowed' ? 'permission-denied' : 'invalid-argument', err.message);
  if (err instanceof VehicleRefused) throw new HttpsError(err.reason === 'not_found' ? 'not-found' : 'failed-precondition', err.message);
  logger.error('command failed', { error: err instanceof Error ? err.name : 'error' });
  throw new HttpsError('unavailable', 'Something went wrong sending the command. Try again shortly.');
}

/**
 * Sends one allowed command (src/commands/allowlist.ts) to a linked, unsold
 * vehicle. Never wakes the car unless `wake` is true. Docs: "Vehicle commands".
 */
export const vehicleCommand = onCall({ secrets: COMMAND_SECRETS, timeoutSeconds: 120 }, async (req) => {
  const uid = await assertMember(req);
  const data = (req.data ?? {}) as { vin?: unknown; command?: unknown; params?: unknown; wake?: unknown };
  const vin = requireString(data.vin, 'vin', 32);
  const role = roleOf(parseAccess((await db().doc('config/access').get()).data()), uid) ?? 'member';
  try {
    return await commandService().run({ uid, role, via: 'app', vin, command: data.command, params: data.params, wake: data.wake === true });
  } catch (err) {
    return commandError(err);
  }
});

/** Whether commands can be sent to a vehicle: Tesla link, scopes and the virtual key. Cached on the vehicle document. */
export const commandStatus = onCall({ secrets: COMMAND_SECRETS }, async (req) => {
  await assertMember(req);
  const data = (req.data ?? {}) as { vin?: unknown; refresh?: unknown };
  const vin = requireString(data.vin, 'vin', 32);
  try {
    return await commandService().status(vin, data.refresh === true);
  } catch (err) {
    return commandError(err);
  }
});

// ------------------------------------------------------------ notifications

export const sendTestPush = onCall({ secrets: [VAPID_PRIVATE_KEY] }, async (req) => {
  const uid = await assertMember(req);
  const sent = await sendToUser(db(), webPushSender(VAPID_PRIVATE_KEY.value().trim()), uid, 'test', {
    title: 'Wattwise notifications are on',
    body: 'This device will get charge, battery and security alerts.',
    tag: `test-${createHash('sha256').update(uid).digest('hex').slice(0, 8)}`,
    url: '/settings',
  });
  return { sent };
});

// ---------------------------------------------------------------- scheduled

/**
 * Every minute. An asleep car costs one free Tesla request, one Firestore
 * read and no writes. maxInstances 1 plus the per-vehicle lease keep ticks
 * from overlapping.
 */
export const pollVehicles = onSchedule(
  {
    schedule: 'every 1 minutes',
    secrets: [TESLA_CLIENT_ID, VAPID_PRIVATE_KEY],
    maxInstances: 1,
    concurrency: 1,
    timeoutSeconds: 55,
    memory: '256MiB',
    retryCount: 0,
  },
  async () => {
    await runTick(runtime());
  },
);

/**
 * Top of every hour: roster sync, clean-up, plug-in reminder, weekly summary, cost alerts,
 * and at 03:00 household time the nightly insights run (hence the memory and the longer timeout).
 */
export const hourly = onSchedule(
  { schedule: '0 * * * *', timeZone: 'Etc/UTC', secrets: [VAPID_PRIVATE_KEY, TESLA_CLIENT_ID], maxInstances: 1, timeoutSeconds: 300, memory: '512MiB', retryCount: 0 },
  async () => {
    const billing = new TeslaClient(teslaTokens(), meter.record);
    await runHourly(db(), webPushSender(VAPID_PRIVATE_KEY.value().trim()), Date.now(), billing);
    // The billing requests are free ones: put them in the usage document now, this instance may not live long.
    const tz = (await appConfigCache.get()).timezone;
    await meter.flush(db(), Date.now(), tz, true).catch(() => undefined);
  },
);

// ---------------------------------------------------------------- Firestore

/**
 * A fitment was added, changed or deleted: recompute `stats/setup` for that vehicle (docs/SETUP.md) so the
 * comparison is right within seconds, not after the nightly run. Sold vehicles included. A wheel swap is two
 * writes and so two events; the second finds the first at work, or its result, and stops after three reads.
 */
export const setupOnFitmentWrite = onDocumentWritten(
  { document: 'vehicles/{vin}/fitments/{id}', memory: '512MiB', timeoutSeconds: 120, maxInstances: 2, retry: false },
  async (event) => {
    const vin = event.params.vin;
    try {
      const run = await computeVehicleSetup(db(), vin, Date.now());
      logger.info('setup stats', { ...run, vin: vinTail(vin) });
    } catch (err) {
      logger.error('setup stats failed', { vin: vinTail(vin), error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// ---------------------------------------------------------------------- MCP

/** The MCP server and its OAuth routes (src/mcp, docs/ARCHITECTURE.md "MCP server"). */
export { mcp } from './mcp/index';
