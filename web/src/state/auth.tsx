import {
  RecaptchaVerifier,
  onAuthStateChanged,
  signInWithPhoneNumber,
  signOut as fbSignOut,
  type ConfirmationResult,
  type User,
} from 'firebase/auth';
import { clearIndexedDbPersistence, doc, getDocFromServer, terminate } from 'firebase/firestore';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, auth, db } from '../lib/firebase';
import { removePushForSignOut } from '../lib/push';

/**
 * loading: waiting for Firebase to restore the session.
 * checking: signed in, asking the server whether this person belongs to the household.
 * unverified: the check could not be completed (offline, server not reachable).
 */
export type AuthStatus = 'loading' | 'signedOut' | 'checking' | 'denied' | 'unverified' | 'member';

interface AuthValue {
  status: AuthStatus;
  user: User | null;
  role: 'owner' | 'member' | null;
  sendCode: (phoneE164: string, host: HTMLElement, visible?: boolean) => Promise<void>;
  verifyCode: (code: string) => Promise<void>;
  signOut: () => Promise<void>;
  recheck: () => void;
}

const Ctx = createContext<AuthValue | null>(null);
const accessKey = (uid: string) => `ww.access.${uid}`;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [role, setRole] = useState<'owner' | 'member' | null>(null);
  const confirmation = useRef<ConfirmationResult | null>(null);
  const verifier = useRef<RecaptchaVerifier | null>(null);
  const sendAttempt = useRef(0);
  const [nonce, setNonce] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(
    () =>
      onAuthStateChanged(
        auth,
        (u) => {
          setUser(u);
          setReady(true);
        },
        () => setReady(true),
      ),
    [],
  );

  useEffect(() => {
    if (!ready) return;
    if (!user) {
      setStatus('signedOut');
      setRole(null);
      return;
    }
    let live = true;
    const remembered = localStorage.getItem(accessKey(user.uid));
    // A remembered yes lets the app open instantly (and offline); the server is still asked below.
    if (remembered) {
      setRole(remembered === 'owner' ? 'owner' : 'member');
      setStatus('member');
    } else {
      setStatus('checking');
    }
    (async () => {
      try {
        const res = await api.claimAccess();
        if (!live) return;
        if (res.allowed) {
          const r = res.role ?? 'member';
          localStorage.setItem(accessKey(user.uid), r);
          setRole(r);
          setStatus('member');
        } else {
          localStorage.removeItem(accessKey(user.uid));
          setStatus('denied');
        }
      } catch (e) {
        if (!live || remembered) return;
        console.warn('claimAccess failed', e);
        // The callable may be unreachable. Security rules are the real gate, so ask them:
        // only a household member can read config.
        try {
          await getDocFromServer(doc(db, 'config', 'app'));
          if (live) {
            localStorage.setItem(accessKey(user.uid), 'member');
            setRole('member');
            setStatus('member');
          }
        } catch (e2) {
          if (!live) return;
          // A refused read here does not prove this person was turned away: before anyone owns
          // the household, the rules refuse everyone. Only the server's own "no" means denied.
          console.warn('access fallback failed', e2);
          setStatus('unverified');
        }
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, user, nonce]);

  /**
   * Text a code. The reCAPTCHA check is invisible by default; pass `visible` to show the
   * "I'm not a robot" checkbox instead (used when the invisible check stalls).
   */
  const sendCode = useCallback(async (phoneE164: string, host: HTMLElement, visible = false) => {
    const attempt = ++sendAttempt.current;
    try {
      verifier.current?.clear();
    } catch {
      // already gone
    }
    // clear() can leave an abandoned challenge popup covering the page; remove it.
    document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]').forEach((f) => {
      let el: Element = f;
      while (el.parentElement && el.parentElement !== document.body) el = el.parentElement;
      el.remove();
    });
    host.innerHTML = '<div></div>';
    verifier.current = new RecaptchaVerifier(auth, host.firstElementChild as HTMLElement, {
      size: visible ? 'normal' : 'invisible',
    });
    const result = await signInWithPhoneNumber(auth, phoneE164, verifier.current);
    // Ignore a slow earlier attempt that finishes after a newer one started.
    if (attempt === sendAttempt.current) confirmation.current = result;
  }, []);

  const verifyCode = useCallback(async (code: string) => {
    if (!confirmation.current) throw new Error('Send a code first.');
    await confirmation.current.confirm(code);
  }, []);

  const signOut = useCallback(async () => {
    const u = auth.currentUser;
    if (u) {
      localStorage.removeItem(accessKey(u.uid));
      await removePushForSignOut(u.uid).catch(() => undefined);
    }
    await fbSignOut(auth);
    // Leave nothing of the household's data on a signed-out device.
    try {
      await terminate(db);
      await clearIndexedDbPersistence(db);
    } catch {
      // another tab is still using the cache
    }
    window.location.replace('/');
  }, []);

  const recheck = useCallback(() => setNonce((n) => n + 1), []);

  const value = useMemo<AuthValue>(
    () => ({ status, user, role, sendCode, verifyCode, signOut, recheck }),
    [status, user, role, sendCode, verifyCode, signOut, recheck],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}
