import { limit, orderBy } from 'firebase/firestore';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/firebase';
import { useCollection } from '../../lib/hooks';
import { devicePushState, disablePush, enablePush, isIos, type DevicePushState } from '../../lib/push';
import { ago, hourLabel } from '../../lib/time';
import type { NotificationSettings, SentNotification } from '../../lib/types';
import { useAuth } from '../../state/auth';
import { useData } from '../../state/data';
import { Icon } from '../icons';
import { Spinner, Stepper, Switch, toast } from '../ui';

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const RECENT = [orderBy('sentAt', 'desc'), limit(6)];

function HourSelect({ value, onChange, label }: { value: number; onChange: (h: number) => void; label: string }) {
  return (
    <select className="select" aria-label={label} value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {HOURS.map((h) => (
        <option key={h} value={h}>
          {hourLabel(h)}
        </option>
      ))}
    </select>
  );
}

function Row({ title, desc, checked, onChange, children }: { title: string; desc?: string; checked: boolean; onChange: (v: boolean) => void; children?: ReactNode }) {
  return (
    <div className="set" style={{ alignItems: 'flex-start' }}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="t">{title}</div>
        {desc && <div className="d">{desc}</div>}
        {checked && children && <div className="extra">{children}</div>}
      </div>
      <div style={{ paddingTop: 2 }}>
        <Switch checked={checked} onChange={onChange} label={title} />
      </div>
    </div>
  );
}

function DeviceCard({ state, busy, onEnable, onDisable }: { state: DevicePushState | null; busy: boolean; onEnable: () => void; onDisable: () => void }) {
  if (state === null) return <div className="card sub">Checking this device</div>;
  const ios = isIos();
  const copy: Record<DevicePushState, { title: string; body: ReactNode; tone?: string }> = {
    on: { title: 'On for this device', body: 'Notifications arrive here even when Wattwise is closed.', tone: 'var(--lime)' },
    off: { title: 'Off for this device', body: "Turn them on here and your browser will ask for permission. That's the only time it asks." },
    blocked: {
      title: 'Blocked in browser settings',
      tone: 'var(--amber)',
      body: ios
        ? 'Open the Settings app, then Notifications, then Wattwise, and allow notifications. Come back here afterwards.'
        : "Notifications for this site are blocked. Tap the icon beside the address bar, open site settings, and set Notifications to Allow. Then reload.",
    },
    'needs-install': {
      title: 'Add Wattwise to your Home Screen first',
      tone: 'var(--amber)',
      body: (
        <>
          iPhone and iPad only deliver notifications to installed apps.
          <ol style={{ margin: '8px 0 0', paddingLeft: 20, lineHeight: 1.6 }}>
            <li>
              In Safari, tap Share <span style={{ verticalAlign: '-3px', display: 'inline-block' }}><Icon name="share" size={16} /></span> and choose Add to Home Screen.
            </li>
            <li>Open Wattwise from the Home Screen and come back to this page.</li>
          </ol>
        </>
      ),
    },
    unsupported: { title: "This browser can't receive notifications", body: 'Try Chrome, Edge, Firefox or Safari, or install Wattwise on your phone.' },
  };
  const c = copy[state];
  return (
    <div className="card col" style={{ gap: 10, padding: 14 }}>
      <div className="between">
        <div className="t" style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ width: 8, height: 8, borderRadius: 4, background: c.tone ?? 'var(--muted)', flex: 'none' }} />
          {c.title}
        </div>
      </div>
      <div className="sub" style={{ lineHeight: 1.45 }}>
        {c.body}
      </div>
      {state === 'off' && (
        <button className="btn primary" onClick={onEnable} disabled={busy}>
          {busy ? <Spinner /> : <Icon name="bell" size={18} />} Turn on for this device
        </button>
      )}
      {state === 'on' && (
        <button className="btn small" style={{ alignSelf: 'flex-start' }} onClick={onDisable} disabled={busy}>
          Turn off for this device
        </button>
      )}
    </div>
  );
}

export default function Notifications() {
  const { user } = useAuth();
  const { settings, updateSettings, fmt, tz } = useData();
  const uid = user?.uid;
  const n = settings.notifications;
  const [device, setDevice] = useState<DevicePushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const recent = useCollection<SentNotification>(uid ? `users/${uid}/notifications` : null, RECENT, 'recent');

  const refresh = useCallback(() => {
    if (!uid) return;
    devicePushState(uid).then(setDevice, () => setDevice('unsupported'));
  }, [uid]);
  useEffect(() => {
    refresh();
    // Permission may be changed in browser settings while the app is in the background.
    const onShow = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [refresh]);

  const set = (patch: Partial<{ [K in keyof NotificationSettings]: Partial<NotificationSettings[K]> | NotificationSettings[K] }>) => {
    updateSettings({ notifications: patch as never }).catch((e) => toast(errorMessage(e)));
  };

  const enableDevice = async (): Promise<boolean> => {
    if (!uid) return false;
    setBusy(true);
    try {
      const next = await enablePush(uid);
      setDevice(next);
      if (next === 'blocked') toast('Notifications are blocked for this site in your browser settings.');
      return next === 'on';
    } catch (e) {
      console.error(e);
      toast((e as Error)?.message && !(e as { code?: string }).code ? (e as Error).message : errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const disableDevice = async () => {
    if (!uid) return;
    setBusy(true);
    try {
      setDevice(await disablePush(uid));
    } finally {
      setBusy(false);
    }
  };

  const master = (on: boolean) => {
    set({ enabled: on });
    // Turning notifications on is the moment to ask this device for permission (never on page load).
    if (on && device === 'off') void enableDevice();
  };

  const test = async () => {
    setTesting(true);
    try {
      const { sent } = await api.sendTestPush();
      toast(sent > 0 ? `Sent to ${sent} ${sent === 1 ? 'device' : 'devices'}. It should arrive in a few seconds.` : 'No device is set up to receive notifications yet.');
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const psi = !fmt.km;
  const off = !n.enabled;

  return (
    <section className="section" id="notifications" aria-labelledby="notifications-h">
      <h2 className="k" id="notifications-h">
        Notifications
      </h2>
      <DeviceCard state={device} busy={busy} onEnable={() => void enableDevice()} onDisable={() => void disableDevice()} />

      <div className="card">
        <div className="set">
          <div>
            <div className="t" style={{ fontWeight: 600 }}>
              Notifications
            </div>
            <div className="d">{n.enabled ? 'On for your account. Choose what to hear about below.' : 'Off everywhere. Nothing is sent to any of your devices.'}</div>
          </div>
          <Switch checked={n.enabled} onChange={master} label="Notifications" />
        </div>
      </div>

      <div className={off ? 'dim col' : 'col'} style={{ gap: 8 }} aria-hidden={off || undefined} inert={off || undefined}>
        <div className="k" style={{ marginTop: 8 }}>
          Charging
        </div>
        <div className="card">
          <Row title="Charge complete" desc="When the battery reaches its limit." checked={n.chargeComplete} onChange={(v) => set({ chargeComplete: v })} />
          <Row title="Charge interrupted" desc="When charging stops before the limit while still plugged in." checked={n.chargeInterrupted} onChange={(v) => set({ chargeInterrupted: v })} />
          <Row title="Charge started" desc="Each time charging begins." checked={n.chargeStarted} onChange={(v) => set({ chargeStarted: v })} />
        </div>

        <div className="k" style={{ marginTop: 8 }}>
          Battery
        </div>
        <div className="card">
          <Row title="Low battery" desc="Parked and unplugged below this level." checked={n.lowBattery.enabled} onChange={(v) => set({ lowBattery: { enabled: v } })}>
            <Stepper label="low battery level" value={n.lowBattery.thresholdPct} min={5} max={50} step={5} format={(v) => `${v}%`} onChange={(v) => set({ lowBattery: { thresholdPct: v } })} />
          </Row>
          <Row title="Plug-in reminder" desc="In the evening, if the car is home, unplugged and below this level." checked={n.pluginReminder.enabled} onChange={(v) => set({ pluginReminder: { enabled: v } })}>
            <Stepper label="reminder level" value={n.pluginReminder.thresholdPct} min={10} max={80} step={5} format={(v) => `${v}%`} onChange={(v) => set({ pluginReminder: { thresholdPct: v } })} />
            <span className="sub">at</span>
            <HourSelect label="Reminder time" value={n.pluginReminder.hour} onChange={(h) => set({ pluginReminder: { hour: h } })} />
          </Row>
        </div>

        <div className="k" style={{ marginTop: 8 }}>
          Security
        </div>
        <div className="card">
          <Row title="Left unlocked" desc="Parked and unlocked for longer than this." checked={n.leftUnlocked.enabled} onChange={(v) => set({ leftUnlocked: { enabled: v } })}>
            <Stepper label="minutes unlocked" value={n.leftUnlocked.minutes} min={5} max={60} step={5} format={(v) => `${v} min`} onChange={(v) => set({ leftUnlocked: { minutes: v } })} />
          </Row>
          <Row title="Left open" desc="A door, window or trunk open for longer than this." checked={n.leftOpen.enabled} onChange={(v) => set({ leftOpen: { enabled: v } })}>
            <Stepper label="minutes open" value={n.leftOpen.minutes} min={5} max={60} step={5} format={(v) => `${v} min`} onChange={(v) => set({ leftOpen: { minutes: v } })} />
          </Row>
          <Row title="Sentry off away from home" desc="Parked somewhere other than home with Sentry Mode off." checked={n.sentryOffAway} onChange={(v) => set({ sentryOffAway: v })} />
        </div>

        <div className="k" style={{ marginTop: 8 }}>
          The car
        </div>
        <div className="card">
          <Row title="Low tyre pressure" desc="Any tyre below this pressure." checked={n.tirePressure.enabled} onChange={(v) => set({ tirePressure: { enabled: v } })}>
            {psi ? (
              <Stepper
                label="tyre pressure"
                value={Math.round(n.tirePressure.lowBar * 14.5038)}
                min={28}
                max={48}
                format={(v) => `${v} psi`}
                onChange={(v) => set({ tirePressure: { lowBar: Math.round((v / 14.5038) * 1000) / 1000 } })}
              />
            ) : (
              <Stepper label="tyre pressure" value={Math.round(n.tirePressure.lowBar * 10) / 10} min={1.9} max={3.3} step={0.1} format={(v) => `${v.toFixed(1)} bar`} onChange={(v) => set({ tirePressure: { lowBar: v } })} />
            )}
          </Row>
          <Row title="Software update" desc="When an update is ready to install." checked={n.softwareUpdate} onChange={(v) => set({ softwareUpdate: v })} />
        </div>

        <div className="k" style={{ marginTop: 8 }}>
          Summaries
        </div>
        <div className="card">
          <Row title="Weekly summary" desc="Miles, energy and cost for the week, on Monday morning." checked={n.weeklySummary} onChange={(v) => set({ weeklySummary: v })} />
          <Row title="Drive summary" desc="Distance and efficiency after every drive." checked={n.driveSummary} onChange={(v) => set({ driveSummary: v })} />
          <Row title="Running cost over budget" desc="When this month's Tesla API cost passes your budget." checked={n.monthlyCost} onChange={(v) => set({ monthlyCost: v })} />
        </div>

        <div className="k" style={{ marginTop: 8 }}>
          Quiet hours
        </div>
        <div className="card">
          <Row title="Quiet hours" desc="Hold everything back between these times." checked={n.quietHours.enabled} onChange={(v) => set({ quietHours: { enabled: v } })}>
            <HourSelect label="Quiet hours start" value={n.quietHours.startHour} onChange={(h) => set({ quietHours: { startHour: h } })} />
            <span className="sub">to</span>
            <HourSelect label="Quiet hours end" value={n.quietHours.endHour} onChange={(h) => set({ quietHours: { endHour: h } })} />
          </Row>
        </div>

        <button className="btn block" style={{ marginTop: 8 }} onClick={() => void test()} disabled={testing}>
          {testing ? <Spinner /> : <Icon name="bell" size={18} />} Send a test notification
        </button>
      </div>

      {recent.items.length > 0 && (
        <>
          <div className="k" style={{ marginTop: 8 }}>
            Recently sent
          </div>
          <div className="card">
            {recent.items.map((r) => (
              <div className="set" key={r.id} style={{ minHeight: 52 }}>
                <div style={{ minWidth: 0 }}>
                  <div className="t trunc">{r.title ?? 'Notification'}</div>
                  {r.body && <div className="d">{r.body}</div>}
                </div>
                <span className="sub" style={{ flex: 'none' }}>
                  {ago(r.sentAt?.toDate() ?? null, tz)}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
