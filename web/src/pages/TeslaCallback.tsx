import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/firebase';
import { Mark } from './Gate';

type Result = { ok: true; names: string[] } | { ok: false; message: string };

// The code is single-use, and effects can run twice in development: remember what is in flight.
const inFlight = new Map<string, Promise<Result>>();

function exchange(code: string, state: string): Promise<Result> {
  let p = inFlight.get(code);
  if (!p) {
    p = api.teslaExchange(code, state).then(
      (r): Result => (r.ok ? { ok: true, names: (r.vehicles ?? []).map((v) => v.name).filter(Boolean) } : { ok: false, message: "Tesla didn't accept the sign-in. Try connecting again." }),
      (e): Result => {
        console.error(e);
        return { ok: false, message: errorMessage(e) };
      },
    );
    inFlight.set(code, p);
  }
  return p;
}

export default function TeslaCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [result, setResult] = useState<Result | null>(null);
  const code = params.get('code');
  const state = params.get('state');
  const denied = params.get('error');

  useEffect(() => {
    let live = true;
    if (denied || !code || !state) {
      setResult({
        ok: false,
        message: denied === 'access_denied' || denied === 'login_cancelled' ? 'You cancelled the Tesla sign-in. Nothing was changed.' : denied ? 'Tesla reported a problem with the sign-in. Try connecting again.' : 'This link is missing its sign-in code. Start again from Settings.',
      });
      return;
    }
    void exchange(code, state).then((r) => {
      if (!live) return;
      setResult(r);
      // Drop the single-use code from the address bar and history.
      window.history.replaceState(window.history.state, '', '/auth/tesla/callback');
      if (r.ok) setTimeout(() => live && navigate('/', { replace: true }), 2200);
    });
    return () => {
      live = false;
    };
  }, [code, state, denied, navigate]);

  return (
    <div className="auth fade" role="status" aria-live="polite">
      <Mark />
      {!result ? (
        <>
          <h1 className="h1" style={{ marginTop: 28 }}>
            Connecting to Tesla
          </h1>
          <p className="sub" style={{ marginTop: 12, fontSize: 16, display: 'flex', alignItems: 'center', gap: 10 }}>
            <Spinner /> Finishing the sign-in and finding your cars
          </p>
        </>
      ) : result.ok ? (
        <>
          <h1 className="h1" style={{ marginTop: 28 }}>
            Connected
          </h1>
          <p className="sub" style={{ marginTop: 12, fontSize: 16, lineHeight: 1.5 }}>
            {result.names.length ? `Found ${result.names.join(' and ')}. ` : ''}Taking you to the garage.
          </p>
          <Link className="btn primary block" to="/" replace style={{ marginTop: 32 }}>
            Go to Garage
          </Link>
        </>
      ) : (
        <>
          <h1 className="h1" style={{ marginTop: 28 }}>
            Couldn't connect
          </h1>
          <p className="sub" style={{ marginTop: 12, fontSize: 16, lineHeight: 1.5 }}>
            {result.message}
          </p>
          <div className="col" style={{ gap: 10, marginTop: 32 }}>
            <Link className="btn primary block" to="/settings#tesla" replace>
              Back to Settings
            </Link>
            <Link className="btn block" to="/" replace>
              Garage
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
