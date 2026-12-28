import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import { Icon } from '../components/icons';
import Car from '../components/settings/Car';
import Controls from '../components/settings/Controls';
import Comparison from '../components/settings/Comparison';
import Cost from '../components/settings/Cost';
import Notifications from '../components/settings/Notifications';
import Places from '../components/settings/Places';
import Tesla from '../components/settings/Tesla';
import { Segmented, Sheet, toast } from '../components/ui';
import { errorMessage } from '../lib/firebase';
import { isIos, isStandalone } from '../lib/push';
import { promptInstall, usePwa } from '../lib/pwa';
import { useAuth } from '../state/auth';
import { useData } from '../state/data';
import { BackLink } from './DriveDetail';

function Install() {
  const { canInstall, installed } = usePwa();
  const standalone = isStandalone();
  if (standalone || installed) {
    return (
      <div className="set">
        <div>
          <div className="t">Installed</div>
          <div className="d">You're using the installed app.</div>
        </div>
        <Icon name="download" color="var(--lime)" />
      </div>
    );
  }
  if (canInstall) {
    return (
      <div className="set">
        <div>
          <div className="t">Install Wattwise</div>
          <div className="d">Opens from your home screen, full screen, and can notify you.</div>
        </div>
        <button className="btn small primary" onClick={() => void promptInstall()}>
          Install
        </button>
      </div>
    );
  }
  return (
    <div className="set">
      <div>
        <div className="t">Install Wattwise</div>
        <div className="d">
          {isIos() ? (
            <>
              In Safari, tap Share <span style={{ verticalAlign: '-3px', display: 'inline-block' }}><Icon name="share" size={15} /></span>, then Add to Home Screen. That also lets iPhone deliver notifications.
            </>
          ) : (
            "Open your browser's menu and choose Install app or Add to Home Screen."
          )}
        </div>
      </div>
    </div>
  );
}

const MCP_URL = 'https://wattwise-tesla-4821.web.app/api/mcp';

function ConnectClaude() {
  const copy = () => navigator.clipboard.writeText(MCP_URL).then(() => toast('Copied'), () => toast("Couldn't copy. Select the address instead."));
  return (
    <div className="set">
      <div>
        <div className="t">Connect to Claude</div>
        <div className="d">In Claude, open Settings, Connectors, Add custom connector, and paste this address.</div>
        <div className="d">Sign in with your phone number to allow read-only access to your vehicles, drives and charging.</div>
        <div className="d" style={{ wordBreak: 'break-all', userSelect: 'all' }}>{MCP_URL}</div>
      </div>
      <button className="btn small" onClick={() => void copy()}>
        Copy
      </button>
    </div>
  );
}

export default function Settings() {
  const { settings, updateSettings, setDefaultVin, vehicles } = useData();
  const { user, signOut, role } = useAuth();
  const { hash } = useLocation();
  const [confirmOut, setConfirmOut] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const active = vehicles.filter((v) => !v.sold);
  const save = (p: Promise<void>) => p.catch((e) => toast(errorMessage(e)));

  useEffect(() => {
    if (!hash) return;
    // Sections render synchronously; wait a frame for layout.
    const t = requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(t);
  }, [hash]);

  const defaultVin = settings.defaultVin && active.some((v) => v.vin === settings.defaultVin) ? settings.defaultVin : '';

  return (
    <div className="page bare fade" style={{ gap: 28 }}>
      <div className="col" style={{ gap: 4 }}>
        <BackLink to="/" label="Garage" />
        <h1 className="h1">Settings</h1>
      </div>

      <Notifications />
      <Tesla />
      <Controls />
      <Car />

      <section className="section" aria-labelledby="prefs-h">
        <h2 className="k" id="prefs-h">
          Preferences
        </h2>
        <div className="card">
          <div className="set">
            <div className="t">Distance</div>
            <Segmented
              label="Distance unit"
              value={settings.units.distance}
              options={[
                { value: 'mi', label: 'mi' },
                { value: 'km', label: 'km' },
              ]}
              onChange={(v) => save(updateSettings({ units: { distance: v } }))}
            />
          </div>
          <div className="set">
            <div className="t">Temperature</div>
            <Segmented
              label="Temperature unit"
              value={settings.units.temperature}
              options={[
                { value: 'F', label: '°F' },
                { value: 'C', label: '°C' },
              ]}
              onChange={(v) => save(updateSettings({ units: { temperature: v } }))}
            />
          </div>
          {active.length > 1 && (
            <div className="set">
              <div>
                <div className="t">Opens on</div>
                <div className="d">The car you see first.</div>
              </div>
              <select className="select" aria-label="Default vehicle" value={defaultVin} onChange={(e) => save(setDefaultVin(e.target.value || null))}>
                <option value="">Automatic</option>
                {active.map((v) => (
                  <option key={v.vin} value={v.vin}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </section>

      <Places />
      <Comparison />
      <Cost />

      <section className="section" aria-labelledby="app-h">
        <h2 className="k" id="app-h">
          App
        </h2>
        <div className="card">
          <Install />
          <ConnectClaude />
          <div className="set">
            <div>
              <div className="t">Signed in</div>
              <div className="d">
                {user?.phoneNumber ?? 'Phone'}
                {role === 'owner' ? ', owner' : ''}
              </div>
            </div>
            <button className="btn small" onClick={() => setConfirmOut(true)}>
              Sign out
            </button>
          </div>
        </div>
        <p className="sub" style={{ textAlign: 'center', marginTop: 8 }}>
          Wattwise, build {__BUILD_ID__}
        </p>
      </section>

      <Sheet open={confirmOut} onClose={() => setConfirmOut(false)} title="Sign out?">
        <p style={{ lineHeight: 1.5 }}>This device stops getting notifications and its offline copy of your data is cleared. Nothing is deleted from your account.</p>
        <button
          className="btn block danger"
          disabled={leaving}
          onClick={() => {
            setLeaving(true);
            void signOut();
          }}
        >
          Sign out
        </button>
      </Sheet>
    </div>
  );
}
