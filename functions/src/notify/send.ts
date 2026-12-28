/** Web Push delivery (standard VAPID, not FCM) and the in-app history. */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import webpush from 'web-push';
import { VAPID_PUBLIC_KEY, VAPID_SUBJECT } from '../config';
import type { NotificationType, PushPayload } from '../types';
import type { Outgoing } from './engine';

export interface PushSender {
  /** Resolves with the push service's HTTP status (201 on success). */
  send(sub: { endpoint: string; keys: { p256dh: string; auth: string } }, body: string): Promise<number>;
}

export function webPushSender(vapidPrivateKey: string): PushSender {
  return {
    async send(sub, body) {
      try {
        const res = await webpush.sendNotification(sub, body, {
          vapidDetails: { subject: VAPID_SUBJECT, publicKey: VAPID_PUBLIC_KEY, privateKey: vapidPrivateKey },
          TTL: 6 * 3600,
          urgency: 'normal',
          timeout: 10_000,
        });
        return res.statusCode;
      } catch (err) {
        const status = (err as { statusCode?: unknown }).statusCode;
        return typeof status === 'number' ? status : 0;
      }
    },
  };
}

/**
 * Send one notification to every subscription of one user. Subscriptions the
 * push service reports gone (404 / 410) are deleted. The notification is
 * logged to users/{uid}/notifications whether or not a device received it,
 * so the in-app history is complete.
 */
export async function sendToUser(
  fs: Firestore,
  sender: PushSender,
  uid: string,
  type: NotificationType,
  payload: PushPayload,
  vin?: string,
  now = Date.now(),
): Promise<number> {
  const subs = await fs.collection(`users/${uid}/pushSubscriptions`).limit(20).get();
  const body = JSON.stringify(payload);
  let sent = 0;
  const batch = fs.batch();
  await Promise.all(
    subs.docs.map(async (doc) => {
      const d = doc.data();
      const keys = d.keys as { p256dh?: unknown; auth?: unknown } | undefined;
      if (typeof d.endpoint !== 'string' || typeof keys?.p256dh !== 'string' || typeof keys.auth !== 'string') {
        batch.delete(doc.ref);
        return;
      }
      const status = await sender.send({ endpoint: d.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, body);
      if (status >= 200 && status < 300) {
        sent++;
        batch.update(doc.ref, { lastSuccessAt: Timestamp.fromMillis(now) });
      } else if (status === 404 || status === 410) {
        batch.delete(doc.ref);
      } else {
        logger.warn('push failed', { status, type });
      }
    }),
  );
  batch.set(fs.collection(`users/${uid}/notifications`).doc(), {
    type,
    title: payload.title,
    body: payload.body,
    url: payload.url,
    ...(vin ? { vin } : {}),
    sentAt: Timestamp.fromMillis(now),
  });
  await batch.commit();
  return sent;
}

export async function sendAll(fs: Firestore, sender: PushSender, items: readonly Outgoing[], now = Date.now()): Promise<void> {
  for (const o of items) {
    try {
      await sendToUser(fs, sender, o.uid, o.type, o.payload, o.vin, now);
    } catch (err) {
      logger.error('notification failed', { type: o.type, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
