/**
 * Access-token manager backed by private/teslaAuth.
 *
 * Tesla refresh tokens are single use, so only one invocation may refresh at
 * a time. A Firestore transaction alone does not guarantee that (two
 * transactions can both read the old token and both call Tesla before either
 * commits), so the refresh is guarded by a short lock stored in the document:
 *   1. transaction: token still fresh -> use it; lock held -> wait;
 *      otherwise take the lock
 *   2. call Tesla outside the transaction
 *   3. store the rotated tokens and release the lock
 * Anyone who finds the lock held polls until the fresh token appears. If the
 * holder dies, the lock expires; and because Tesla keeps the previous refresh
 * token valid for 24 hours, a refresh whose result was never saved can simply
 * be repeated.
 */
import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { TokenProvider } from './client';
import type { Transport } from './http';
import { fetchTransport } from './http';
import { TeslaAuthError, refreshTokens } from './oauth';

export class NotLinkedError extends Error {
  constructor(readonly needsRelink: boolean) {
    super(needsRelink ? 'Tesla link has expired' : 'No Tesla account linked');
    this.name = 'NotLinkedError';
  }
}

const REFRESH_MARGIN_MS = 5 * 60_000;
const LOCK_MS = 30_000;
const WAIT_STEP_MS = 400;
const WAIT_MAX_MS = 25_000;

export const AUTH_DOC = 'private/teslaAuth';

interface Fresh {
  accessToken: string;
  expiresAt: number;
}

type Step =
  | { kind: 'fresh'; token: Fresh }
  | { kind: 'wait' }
  | { kind: 'refresh'; refreshToken: string }
  | { kind: 'error'; error: NotLinkedError };

export class FirestoreTokens implements TokenProvider {
  private cache?: Fresh;
  private inFlight?: Promise<string>;
  private readonly id = randomUUID();

  constructor(
    private readonly fs: Firestore,
    private readonly clientId: () => string,
    private readonly transport: Transport = fetchTransport,
    private readonly clock: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.cache = undefined;
  }

  async getAccessToken(rejected?: string): Promise<string> {
    const c = this.cache;
    if (c && c.accessToken !== rejected && c.expiresAt - REFRESH_MARGIN_MS > this.clock()) return c.accessToken;
    // One trip to Firestore per instance at a time.
    this.inFlight ??= this.resolve(rejected).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async resolve(rejected?: string): Promise<string> {
    const ref = this.fs.doc(AUTH_DOC);
    const started = Date.now();
    for (;;) {
      const now = this.clock();
      const step = await this.fs.runTransaction<Step>(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.data();
        if (!snap.exists || !d || typeof d.accessToken !== 'string') return { kind: 'error', error: new NotLinkedError(false) };
        if (d.invalid === true) return { kind: 'error', error: new NotLinkedError(true) };
        const expiresAt = d.expiresAt instanceof Timestamp ? d.expiresAt.toMillis() : 0;
        if (d.accessToken !== rejected && expiresAt - REFRESH_MARGIN_MS > now) {
          return { kind: 'fresh', token: { accessToken: d.accessToken as string, expiresAt } };
        }
        if (typeof d.refreshToken !== 'string' || d.refreshToken === '') {
          tx.update(ref, { invalid: true, invalidAt: Timestamp.fromMillis(now) });
          return { kind: 'error', error: new NotLinkedError(true) };
        }
        // The lock is real time, not the injected clock: it guards a network call.
        const lockUntil = typeof d.refreshLockUntil === 'number' ? d.refreshLockUntil : 0;
        if (lockUntil > Date.now() && d.refreshLockBy !== this.id) return { kind: 'wait' };
        tx.update(ref, { refreshLockUntil: Date.now() + LOCK_MS, refreshLockBy: this.id });
        return { kind: 'refresh', refreshToken: d.refreshToken };
      });

      if (step.kind === 'fresh') {
        this.cache = step.token;
        return step.token.accessToken;
      }
      if (step.kind === 'error') {
        this.cache = undefined;
        throw step.error;
      }
      if (step.kind === 'wait') {
        if (Date.now() - started > WAIT_MAX_MS) throw new Error('timed out waiting for a Tesla token refresh');
        await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
        continue;
      }

      const unlock = { refreshLockUntil: FieldValue.delete(), refreshLockBy: FieldValue.delete() };
      try {
        const set = await refreshTokens({ refreshToken: step.refreshToken, clientId: this.clientId() }, this.transport, now);
        await ref.update({
          accessToken: set.accessToken,
          refreshToken: set.refreshToken ?? step.refreshToken,
          expiresAt: Timestamp.fromMillis(set.expiresAt),
          ...(set.scopes.length > 0 ? { scopes: set.scopes } : {}),
          refreshedAt: Timestamp.fromMillis(now),
          ...unlock,
        });
        this.cache = { accessToken: set.accessToken, expiresAt: set.expiresAt };
        return set.accessToken;
      } catch (err) {
        this.cache = undefined;
        if (err instanceof TeslaAuthError && err.relink) {
          // The grant is dead (revoked, password reset, or unused for three months).
          await ref.update({ invalid: true, invalidAt: Timestamp.fromMillis(now), ...unlock }).catch(() => undefined);
          throw new NotLinkedError(true);
        }
        await ref.update(unlock).catch(() => undefined);
        throw err;
      }
    }
  }
}
