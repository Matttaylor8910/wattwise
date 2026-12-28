import { initializeApp } from 'firebase/app';
import { browserLocalPersistence, indexedDBLocalPersistence, initializeAuth } from 'firebase/auth';
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager, type Firestore } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';

// Public web configuration: safe to ship. Access is enforced by security rules.
const app = initializeApp({
  projectId: 'wattwise-tesla-4821',
  appId: '1:737754094366:web:97a8565371ee199204c70f',
  apiKey: 'AIzaSyDYsTZulljTWA8Q672X3cAxLWefE2LWv8c',
  authDomain: 'wattwise-tesla-4821.firebaseapp.com',
  storageBucket: 'wattwise-tesla-4821.firebasestorage.app',
  messagingSenderId: '737754094366',
});

// Phone sign-in only: skipping getAuth() leaves the popup and redirect machinery out of the bundle.
export const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });

function makeDb(): Firestore {
  try {
    // Persistent cache shared across tabs: repeat loads paint from disk and work offline.
    return initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  } catch {
    // Private browsing or no IndexedDB: fall back to memory.
    return getFirestore(app);
  }
}
export const db = makeDb();

const functions = getFunctions(app, 'us-central1');

// Local development against the Firebase emulators: VITE_EMULATORS=1 npm run dev. Never part of a production build.
if (import.meta.env.DEV && import.meta.env.VITE_EMULATORS) {
  const [{ connectAuthEmulator }, { connectFirestoreEmulator }, { connectFunctionsEmulator }] = await Promise.all([
    import('firebase/auth'),
    import('firebase/firestore'),
    import('firebase/functions'),
  ]);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  connectFunctionsEmulator(functions, '127.0.0.1', 5001);
}

export type CarState = 'online' | 'asleep' | 'offline' | 'unknown';
export type CommandOutcome = 'sent' | 'asleep' | 'wake_failed' | 'key_not_paired' | 'throttled' | 'rate_limited' | 'rejected' | 'tesla_error' | 'unavailable';

/** What `vehicleCommand` answers (docs/ARCHITECTURE.md, "Vehicle commands"). `message` is ready to show. */
export interface CommandResult {
  ok: boolean;
  outcome: CommandOutcome;
  message: string;
  command: string;
  state: CarState;
  woke: boolean;
  refreshed: boolean;
  pairingUrl?: string;
  retryAfterS?: number;
  auditId?: string;
}

export interface CommandStatus {
  ready: boolean;
  linked: boolean;
  scopesOk: boolean;
  /** null = Tesla has not answered yet. */
  keyPaired: boolean | null;
  protocolRequired: boolean | null;
  checkedAt: number | null;
  pairingUrl: string;
  reason?: string;
  state: CarState;
  commands: { name: string; group: 'climate' | 'charging' | 'vehicle'; label: string }[];
}

export function call<In, Out>(name: string, data?: In): Promise<Out> {
  return httpsCallable<In, Out>(functions, name)((data ?? {}) as In).then((r) => r.data);
}

export const api = {
  claimAccess: () => call<object, { allowed: boolean; role?: 'owner' | 'member' }>('claimAccess'),
  teslaAuthUrl: (redirectUri: string) => call<{ redirectUri: string }, { url: string }>('teslaAuthUrl', { redirectUri }),
  teslaExchange: (code: string, state: string) =>
    call<{ code: string; state: string }, { ok: boolean; vehicles?: { vin: string; name: string }[] }>('teslaExchange', { code, state }),
  teslaStatus: () => call<object, { linked: boolean; linkedAt?: number; partnerRegistered?: boolean }>('teslaStatus'),
  teslaUnlink: () => call<object, { ok: boolean }>('teslaUnlink'),
  refreshVehicle: (vin: string, wake: boolean) =>
    call<{ vin: string; wake: boolean }, { ok: boolean; state?: string }>('refreshVehicle', { vin, wake }),
  sendTestPush: () => call<object, { sent: number }>('sendTestPush'),
  commandStatus: (vin: string, refresh = false) => call<{ vin: string; refresh?: boolean }, CommandStatus>('commandStatus', refresh ? { vin, refresh } : { vin }),
  vehicleCommand: (vin: string, command: string, params?: Record<string, unknown>, wake = false) =>
    call<{ vin: string; command: string; params?: Record<string, unknown>; wake?: boolean }, CommandResult>('vehicleCommand', { vin, command, ...(params ? { params } : {}), ...(wake ? { wake } : {}) }),
};

/** A short, human message for anything thrown by Firebase. */
export function errorMessage(e: unknown): string {
  const code = (e as { code?: string })?.code ?? '';
  const map: Record<string, string> = {
    'auth/invalid-phone-number': "That phone number doesn't look right.",
    'auth/missing-phone-number': 'Enter your mobile number.',
    'auth/invalid-verification-code': "That code isn't right. Check the text and try again.",
    'auth/missing-verification-code': 'Enter the 6-digit code.',
    'auth/code-expired': 'That code expired. Send a new one.',
    'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
    'auth/quota-exceeded': 'Too many texts sent today. Try again later.',
    'auth/operation-not-allowed': "Phone sign-in isn't switched on for this project yet.",
    'auth/billing-not-enabled': "Text messages aren't switched on for this project yet.",
    'auth/captcha-check-failed': 'The security check failed. Reload and try again.',
    'auth/network-request-failed': "Can't reach the network. Check your connection and try again.",
    'auth/internal-error': 'Sign-in hit a snag. Reload and try again.',
    'permission-denied': "You don't have access to do that.",
    'functions/permission-denied': "You don't have access to do that.",
    'functions/unauthenticated': 'Sign in again to do that.',
    'functions/not-found': "The server isn't ready for that yet. Try again in a few minutes.",
    'functions/unavailable': "Can't reach the server. Check your connection and try again.",
    'functions/deadline-exceeded': 'That took too long. Try again.',
    'functions/internal': 'The server hit a snag. Try again in a moment.',
    unavailable: "You're offline. This will work again when you're back.",
  };
  if (map[code]) return map[code];
  const msg = (e as Error)?.message;
  // Callable errors with a server-written message are worth showing; raw SDK ones are not.
  if (msg && code.startsWith('functions/') && !/^internal$/i.test(msg)) return msg;
  return 'Something went wrong. Try again.';
}
