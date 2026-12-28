import '../../controls.css';
import { limit, orderBy, type Timestamp } from 'firebase/firestore';
import { useEffect, useMemo, useState } from 'react';
import { canCommand, noun } from '../../lib/commands';
import { api, errorMessage, type CommandStatus } from '../../lib/firebase';
import { useCollection } from '../../lib/hooks';
import { TABLET, useMedia } from '../../lib/layout';
import { qr, qrPath } from '../../lib/qr';
import { ago, dateShort, toDate } from '../../lib/time';
import type { Vehicle } from '../../lib/types';
import { useAuth } from '../../state/auth';
import { useData } from '../../state/data';
import { Icon } from '../icons';
import { Sk, Spinner, toast } from '../ui';

interface Audit {
  id: string;
  at?: Timestamp;
  uid?: string;
  via?: 'app' | 'mcp';
  client?: string;
  command?: string;
  params?: Record<string, unknown>;
  woke?: boolean;
  outcome?: string;
}

const LAST10 = [orderBy('at', 'desc'), limit(10)];

/** What was asked for, in a few words. */
function what(a: Audit): string {
  const p = a.params ?? {};
  const on = p.on === true ? 'on' : p.on === false ? 'off' : '';
  const names: Record<string, string> = {
    climate_on: 'Climate on',
    climate_off: 'Climate off',
    set_temperature: typeof p.driverC === 'number' ? `Temperature to ${p.driverC}°C` : 'Temperature',
    precondition_max: `Max defrost ${on}`,
    seat_heater: `Seat heat${typeof p.level === 'number' ? (p.level === 0 ? ' off' : ` level ${p.level}`) : ''}`,
    steering_wheel_heater: `Steering wheel heat ${on}`,
    charge_start: 'Start charging',
    charge_stop: 'Stop charging',
    set_charge_limit: `Charge limit${typeof p.percent === 'number' ? ` to ${p.percent}%` : ''}`,
    set_charging_amps: `Charging current${typeof p.amps === 'number' ? ` to ${p.amps} A` : ''}`,
    charge_port_open: 'Open charge port',
    charge_port_close: 'Close charge port',
    lock: 'Lock',
    flash_lights: 'Flash lights',
    honk_horn: 'Honk horn',
    vent_windows: 'Vent windows',
    close_windows: 'Close windows',
    sentry_mode: `Sentry Mode ${on}`,
  };
  return (names[a.command ?? ''] ?? (a.command ?? 'Command').replace(/_/g, ' ')).trim();
}

const OUTCOME: Record<string, { text: string; ok?: boolean }> = {
  sent: { text: 'Sent', ok: true },
  asleep: { text: 'Not sent, asleep' },
  wake_failed: { text: "Didn't wake" },
  key_not_paired: { text: 'Not sent, key not paired' },
  throttled: { text: 'Not sent, monthly budget reached' },
  rejected: { text: 'Declined by the car' },
  tesla_error: { text: 'Tesla error' },
  unavailable: { text: 'Not sent, service unreachable' },
  refused: { text: 'Refused' },
};

function History({ v }: { v: Vehicle }) {
  const { tz } = useData();
  const { user } = useAuth();
  const { items, loading } = useCollection<Audit>(`vehicles/${v.vin}/commands`, LAST10, 'last10');
  if (loading || !items.length) return null;
  return (
    <details className="cmd-hist">
      <summary>
        <span>Recent commands</span>
        <Icon name="down" size={16} />
      </summary>
      <ul>
        {items.map((a) => {
          const at = toDate(a.at);
          const o = OUTCOME[a.outcome ?? ''] ?? { text: a.outcome ?? '' };
          const who = a.via === 'mcp' ? 'via Claude' : a.uid && a.uid === user?.uid ? 'you' : 'someone else at home';
          return (
            <li key={a.id}>
              <span className={`dot${o.ok ? ' ok' : ''}`} aria-hidden="true" />
              <span className="grow" style={{ minWidth: 0 }}>
                <span className="t">{what(a)}</span>
                <span className="d">
                  {at ? ago(at, tz) : ''}, {who}
                  {a.woke ? ', woke it' : ''}
                </span>
              </span>
              <span className="sub" style={o.ok ? undefined : { color: 'var(--amber)' }}>
                {o.text}
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function Qr({ url }: { url: string }) {
  const code = useMemo(() => {
    const m = qr(url);
    return m ? qrPath(m) : null;
  }, [url]);
  if (!code) return null;
  return (
    <svg className="qr" viewBox={`0 0 ${code.size} ${code.size}`} role="img" aria-label="QR code for the pairing link" shapeRendering="crispEdges">
      <rect width={code.size} height={code.size} fill="#F3F1EA" />
      <path d={code.d} fill="#0C0D0F" />
    </svg>
  );
}

function CarControls({ v }: { v: Vehicle }) {
  const { tz } = useData();
  const wide = useMedia(TABLET);
  const [status, setStatus] = useState<CommandStatus | null>(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);

  const load = (refresh: boolean) => {
    setFailed('');
    setBusy(refresh);
    api.commandStatus(v.vin, refresh).then(
      (s) => {
        setStatus(s);
        setBusy(false);
        if (refresh) toast(s.ready ? `${v.name} is ready for commands.` : s.keyPaired === false ? `Not yet. The key isn't on ${v.name}.` : (s.reason ?? 'Not ready yet.'));
      },
      (e) => {
        setBusy(false);
        setFailed(errorMessage(e));
      },
    );
  };
  useEffect(() => load(false), [v.vin]);

  // Only ever send the browser to Tesla's own key page.
  const url = status && /^https:\/\/(www\.)?tesla\.com\/_ak\//.test(status.pairingUrl) ? status.pairingUrl : '';
  const checked = status?.checkedAt ? dateShort(new Date(status.checkedAt), tz) : null;
  const copy = () => navigator.clipboard.writeText(url).then(() => toast('Copied'), () => toast("Couldn't copy. Select the link instead."));

  return (
    <div className="card col" style={{ gap: 12, padding: 14 }}>
      {failed ? (
        <>
          <div className="t" style={{ fontWeight: 600 }}>
            Couldn't check {v.name}
          </div>
          <div className="sub">{failed}</div>
          <button className="btn small" style={{ alignSelf: 'flex-start' }} onClick={() => load(false)}>
            Try again
          </button>
        </>
      ) : !status ? (
        <>
          <Sk w={180} h={16} />
          <Sk h={13} />
          <Sk w={160} h={44} r={12} />
        </>
      ) : status.ready ? (
        <>
          <div className="t" style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: 'var(--lime)' }} />
            {v.name} is ready
          </div>
          <div className="sub" style={{ lineHeight: 1.45 }}>
            Wattwise's key is on the {noun(v)}, so climate, charging, lock and Sentry work from the Garage and from Claude. It can never unlock, open or drive it.
            {checked ? ` Checked ${checked}.` : ''}
          </div>
          <button className="btn small" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => load(true)}>
            {busy && <Spinner />}
            Check again
          </button>
        </>
      ) : (
        <>
          <div className="t" style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: 'var(--amber)' }} />
            {status.keyPaired === false ? `${v.name} needs Wattwise's key` : `${v.name} isn't ready for commands`}
          </div>
          {status.reason && <div className="sub" style={{ lineHeight: 1.45, color: 'var(--text)' }}>{status.reason}</div>}
          {status.keyPaired !== true && status.linked && (
            <>
              <div className="sub" style={{ lineHeight: 1.45 }}>
                The {noun(v)} only takes commands from apps whose key it holds. Add the key once: open the link on the phone that has the Tesla app, pick {v.name}, and approve. Then come back and check again.
              </div>
              {url && (
                <div className="pair">
                  {wide && <Qr url={url} />}
                  <div className="col" style={{ gap: 10, minWidth: 0, flex: 1 }}>
                    {wide && <div className="sub">Scan with the phone that has the Tesla app, or open the link there.</div>}
                    <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">
                      <Icon name="phone" size={18} /> Pair in the Tesla app
                    </a>
                    <div className="hrow">
                      <span className="sub grow" style={{ wordBreak: 'break-all', userSelect: 'all' }}>
                        {url}
                      </span>
                      <button className="btn small" onClick={() => void copy()}>
                        Copy
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
          <button className="btn small" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => load(true)}>
            {busy && <Spinner />}
            Check again
          </button>
          {checked && <div className="sub">Last checked {checked}.</div>}
        </>
      )}
      <History v={v} />
    </div>
  );
}

/** Pairing and readiness for sending commands, one card per car that can take them. */
export default function Controls() {
  const { vehicles } = useData();
  const cars = vehicles.filter(canCommand);
  if (!cars.length) return null;
  return (
    <section className="section" id="controls" aria-labelledby="controls-h">
      <h2 className="k" id="controls-h">
        Vehicle controls
      </h2>
      <div className="col" style={{ gap: 12 }}>
        {cars.map((v) => (
          <div key={v.vin} className="col" style={{ gap: 6 }}>
            {cars.length > 1 && <div className="sub">{v.name}</div>}
            <CarControls v={v} />
          </div>
        ))}
      </div>
    </section>
  );
}
