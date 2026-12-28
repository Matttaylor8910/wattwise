/** Household access: one owner, optional members, everything else denied. */
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { Cached, db } from './firebase';
import { resolveSettings, type Member } from './notify/engine';
import { DEFAULT_SETTINGS } from './types';

export interface Access {
  ownerUid?: string;
  memberUids: string[];
}

export function parseAccess(data: FirebaseFirestore.DocumentData | undefined): Access {
  const members = Array.isArray(data?.memberUids)
    ? data.memberUids.filter((u: unknown): u is string => typeof u === 'string')
    : [];
  return { ownerUid: typeof data?.ownerUid === 'string' ? data.ownerUid : undefined, memberUids: members };
}

export function roleOf(access: Access, uid: string): 'owner' | 'member' | undefined {
  if (access.ownerUid === uid) return 'owner';
  return access.memberUids.includes(uid) ? 'member' : undefined;
}

export interface ClaimResult {
  allowed: boolean;
  role?: 'owner' | 'member';
}

/**
 * First caller becomes owner. Later callers are allowed only when already
 * listed. Creates users/{uid} for anyone allowed.
 */
export async function claimAccess(fs: Firestore, uid: string, phone: string | undefined): Promise<ClaimResult> {
  const accessRef = fs.doc('config/access');
  const userRef = fs.doc(`users/${uid}`);
  return fs.runTransaction(async (tx) => {
    const [accessSnap, userSnap] = await Promise.all([tx.get(accessRef), tx.get(userRef)]);
    const access = parseAccess(accessSnap.data());
    let role = roleOf(access, uid);
    if (!role) {
      if (access.ownerUid) return { allowed: false };
      tx.set(accessRef, { ownerUid: uid, memberUids: access.memberUids }, { merge: true });
      role = 'owner';
    }
    if (!userSnap.exists) {
      tx.set(userRef, {
        phone: phone ?? '',
        createdAt: FieldValue.serverTimestamp(),
        settings: DEFAULT_SETTINGS,
      });
    }
    return { allowed: true, role };
  });
}

/** Every callable except claimAccess starts here. Returns the caller's uid. */
export async function assertMember(req: CallableRequest<unknown>): Promise<string> {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const snap = await db().doc('config/access').get();
  if (!roleOf(parseAccess(snap.data()), uid)) {
    throw new HttpsError('permission-denied', 'This account is not a member of this household.');
  }
  return uid;
}

export async function loadMembers(fs: Firestore): Promise<{ members: Member[]; ownerUid?: string }> {
  const access = parseAccess((await fs.doc('config/access').get()).data());
  const uids = [...new Set([access.ownerUid, ...access.memberUids].filter((u): u is string => !!u))];
  if (uids.length === 0) return { members: [], ownerUid: access.ownerUid };
  const snaps = await fs.getAll(...uids.map((u) => fs.doc(`users/${u}`)));
  const members: Member[] = [];
  snaps.forEach((snap, i) => {
    if (!snap.exists) return;
    members.push({ uid: uids[i]!, settings: resolveSettings(snap.data()?.settings) });
  });
  return { members, ownerUid: access.ownerUid };
}

export const membersCache = new Cached(10 * 60_000, () => loadMembers(db()));
