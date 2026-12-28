import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../lib/firebase';
import { dateShort } from '../../lib/time';
import { useData } from '../../state/data';
import { Sheet, Sk, Spinner, toast } from '../ui';

type Status = { linked: boolean; linkedAt?: number; partnerRegistered?: boolean };

export default function Tesla() {
  const { tz, vehicles } = useData();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const load = () => {
    setFailed('');
    api.teslaStatus().then(setStatus, (e) => {
      console.warn(e);
      setFailed(errorMessage(e));
    });
  };
  useEffect(load, []);

  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await api.teslaAuthUrl(`${window.location.origin}/auth/tesla/callback`);
      // Only ever hand the browser to Tesla's own sign-in.
      if (!/^https:\/\/([a-z0-9-]+\.)*tesla\.(com|cn)\//i.test(url)) throw new Error('unexpected sign-in address');
      window.location.assign(url);
    } catch (e) {
      console.error(e);
      toast((e as { code?: string }).code ? errorMessage(e) : "Couldn't start the Tesla sign-in. Try again.");
      setBusy(false);
    }
  };

  const unlink = async () => {
    setConfirm(false);
    setBusy(true);
    try {
      await api.teslaUnlink();
      setStatus({ linked: false, partnerRegistered: status?.partnerRegistered });
      toast('Tesla account disconnected.');
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const linkedCars = vehicles.filter((v) => v.linked && !v.sold);

  return (
    <section className="section" id="tesla" aria-labelledby="tesla-h">
      <h2 className="k" id="tesla-h">
        Tesla account
      </h2>
      <div className="card col" style={{ gap: 12, padding: 14 }}>
        {failed ? (
          <>
            <div className="t" style={{ fontWeight: 600 }}>
              Couldn't check the connection
            </div>
            <div className="sub">{failed}</div>
            <button className="btn small" style={{ alignSelf: 'flex-start' }} onClick={load}>
              Try again
            </button>
          </>
        ) : !status ? (
          <>
            <Sk w={160} h={16} />
            <Sk h={13} />
            <Sk w={140} h={44} r={12} />
          </>
        ) : status.linked ? (
          <>
            <div className="t" style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: 'var(--lime)' }} />
              Connected{status.linkedAt ? ` since ${dateShort(new Date(status.linkedAt), tz)}` : ''}
            </div>
            <div className="sub" style={{ lineHeight: 1.45 }}>
              {linkedCars.length
                ? `Reading ${linkedCars.map((v) => v.name).join(' and ')}. Wattwise checks more often while a car is awake and stops while it sleeps, so it never keeps one awake.`
                : 'Connected, but no cars have shown up yet. They usually appear within a minute.'}
              {status.partnerRegistered === false && ' Tesla has not confirmed this app\u2019s registration yet, so live data may not arrive.'}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn small" onClick={() => void connect()} disabled={busy}>
                Reconnect
              </button>
              <button className="btn small danger" onClick={() => setConfirm(true)} disabled={busy}>
                Disconnect
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="t" style={{ fontWeight: 600 }}>
              Not connected
            </div>
            <div className="sub" style={{ lineHeight: 1.45 }}>
              Sign in with Tesla to see live battery, range, charging and status, and to record new drives. Wattwise reads only: it can wake a car when you ask, and nothing else.
            </div>
            <button className="btn primary" onClick={() => void connect()} disabled={busy}>
              {busy && <Spinner />} Connect Tesla
            </button>
          </>
        )}
      </div>
      <Sheet open={confirm} onClose={() => setConfirm(false)} title="Disconnect Tesla?">
        <p style={{ lineHeight: 1.5 }}>Live data and new drives stop until you connect again. Everything already recorded stays.</p>
        <button className="btn block danger" onClick={() => void unlink()}>
          Disconnect
        </button>
      </Sheet>
    </section>
  );
}
