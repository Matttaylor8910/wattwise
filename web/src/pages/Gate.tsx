import { useAuth } from '../state/auth';
import { Spinner } from '../components/ui';

export function Mark({ size = 56 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="14" fill="#16181B" />
      <path d="M15.6 46.2A21 21 0 1 1 48.4 46.2" fill="none" stroke="#C8F135" strokeWidth="5" strokeLinecap="round" />
      <path d="M35 17 22 35h8.500L28 49l14-19h-9z" fill="#C8F135" />
    </svg>
  );
}

export function Splash({ checking }: { checking?: boolean }) {
  return (
    <div className="auth" style={{ alignItems: 'center', gap: 20 }} aria-busy="true">
      <Mark />
      <div className="sub" style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 24 }}>
        {checking && (
          <>
            <Spinner /> Checking your access
          </>
        )}
      </div>
    </div>
  );
}

export function Denied() {
  const { signOut, user, recheck } = useAuth();
  return (
    <div className="auth fade">
      <Mark />
      <h1 className="h1" style={{ marginTop: 28 }}>
        This Wattwise belongs to someone else
      </h1>
      <p className="sub" style={{ marginTop: 12, fontSize: 16, lineHeight: 1.5 }}>
        You're signed in{user?.phoneNumber ? ` as ${user.phoneNumber}` : ''}, but that number isn't part of this household. If it should be, ask the owner to add you,
        then check again.
      </p>
      <div className="col" style={{ gap: 10, marginTop: 32 }}>
        <button className="btn block" onClick={recheck}>
          Check again
        </button>
        <button className="btn block" onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
    </div>
  );
}

export function Unverified() {
  const { signOut, recheck } = useAuth();
  return (
    <div className="auth fade">
      <Mark />
      <h1 className="h1" style={{ marginTop: 28 }}>
        Couldn't check your access
      </h1>
      <p className="sub" style={{ marginTop: 12, fontSize: 16, lineHeight: 1.5 }}>
        You're signed in, but the server didn't answer. This is usually a patchy connection. Nothing is wrong with your account.
      </p>
      <div className="col" style={{ gap: 10, marginTop: 32 }}>
        <button className="btn primary block" onClick={recheck}>
          Try again
        </button>
        <button className="btn block" onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
    </div>
  );
}
