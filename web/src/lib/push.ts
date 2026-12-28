import { deleteDoc, doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { VAPID_PUBLIC_KEY } from './defaults';
import { db } from './firebase';

export type DevicePushState =
  | 'unsupported' // this browser cannot do web push at all
  | 'needs-install' // iPhone or iPad: only works once added to the Home Screen
  | 'blocked' // permission denied in browser settings
  | 'off' // can be enabled
  | 'on'; // subscribed on this device

export const isIos = (): boolean =>
  /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isStandalone = (): boolean =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

const supported = (): boolean => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return null;
  // Wait for an active worker, but never hang.
  return Promise.race([navigator.serviceWorker.ready, new Promise<ServiceWorkerRegistration>((r) => setTimeout(() => r(reg), 4000))]);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function save(uid: string, sub: PushSubscription): Promise<void> {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error('This browser returned an incomplete subscription.');
  const ref = doc(db, 'users', uid, 'pushSubscriptions', await sha256Hex(json.endpoint));
  const base = { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }, userAgent: navigator.userAgent };
  let exists = false;
  try {
    exists = (await getDoc(ref)).exists();
  } catch {
    // offline: write anyway
  }
  await setDoc(ref, exists ? base : { ...base, createdAt: serverTimestamp() }, { merge: true });
}

/** What this device can do right now. Also re-saves an existing subscription so the server copy never goes stale. */
export async function devicePushState(uid: string): Promise<DevicePushState> {
  if (!supported()) return isIos() && !isStandalone() ? 'needs-install' : 'unsupported';
  if (isIos() && !isStandalone()) return 'needs-install';
  if (Notification.permission === 'denied') return 'blocked';
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  if (sub && Notification.permission === 'granted') {
    void save(uid, sub).catch(() => undefined);
    return 'on';
  }
  return 'off';
}

/** Asks for permission (call only from a tap) and subscribes this device. */
export async function enablePush(uid: string): Promise<DevicePushState> {
  if (!supported()) return isIos() ? 'needs-install' : 'unsupported';
  const permission = await Notification.requestPermission();
  if (permission === 'denied') return 'blocked';
  if (permission !== 'granted') return 'off';
  const reg = await registration();
  if (!reg) throw new Error('The app is still getting ready. Reload and try again.');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  await save(uid, sub);
  return 'on';
}

export async function disablePush(uid: string): Promise<DevicePushState> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    const id = await sha256Hex(sub.endpoint);
    await sub.unsubscribe().catch(() => undefined);
    await deleteDoc(doc(db, 'users', uid, 'pushSubscriptions', id)).catch(() => undefined);
  }
  return 'off';
}

/** A signed-out device must stop receiving the household's notifications. */
export async function removePushForSignOut(uid: string): Promise<void> {
  if (!supported()) return;
  await Promise.race([disablePush(uid), new Promise((r) => setTimeout(r, 3000))]);
}
