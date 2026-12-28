import '../controls.css';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { noun, retryText, useCommander } from '../lib/commands';
import { api, errorMessage, type CommandStatus } from '../lib/firebase';
import type { Vehicle } from '../lib/types';
import { useData } from '../state/data';
import { Icon } from './icons';
import { Sheet, Sk, Spinner, Stepper, Switch } from './ui';

export type ControlGroup = 'climate' | 'charging' | 'lock' | 'sentry' | 'more';

const TITLE: Record<ControlGroup, string> = { climate: 'Climate', charging: 'Charging', lock: 'Lock', sentry: 'Sentry Mode', more: 'More controls' };

const SEATS = [
  { value: 'driver', label: 'Driver' },
  { value: 'passenger', label: 'Passenger' },
  { value: 'rear_left', label: 'Rear left' },
  { value: 'rear_center', label: 'Rear center' },
  { value: 'rear_right', label: 'Rear right' },
];

type Cmd = ReturnType<typeof useCommander>;

function Row({ t, d, children }: { t: string; d?: ReactNode; children: ReactNode }) {
  return (
    <div className="set">
      <div style={{ minWidth: 0 }}>
        <div className="t">{t}</div>
        {d && <div className="d">{d}</div>}
      </div>
      <div className="hrow" style={{ gap: 8, flex: 'none' }}>
        {children}
      </div>
    </div>
  );
}

/** A button that shows it is the one being sent. */
function Act({ cmd, k, children, primary, onClick, label }: { cmd: Cmd; k: string; children: ReactNode; primary?: boolean; onClick: () => void; /** Spoken name, when the visible word alone is ambiguous. */ label?: string }) {
  const mine = cmd.busy === k;
  return (
    <button type="button" className={`btn small${primary ? ' primary' : ''}`} disabled={!!cmd.busy || !!cmd.ask} aria-busy={mine} aria-label={label} onClick={onClick}>
      {mine && <Spinner />}
      {children}
    </button>
  );
}

/** Two plain buttons for things the car does not report back, so no state is pretended. */
function OnOff({ cmd, k, command, labels = ['On', 'Off'] }: { cmd: Cmd; k: string; command: string; labels?: [string, string] }) {
  return (
    <>
      <Act cmd={cmd} k={`${k}-on`} onClick={() => cmd.send({ key: `${k}-on`, command, params: { on: true } })}>
        {labels[0]}
      </Act>
      <Act cmd={cmd} k={`${k}-off`} onClick={() => cmd.send({ key: `${k}-off`, command, params: { on: false } })}>
        {labels[1]}
      </Act>
    </>
  );
}

function Climate({ v, cmd }: { v: Vehicle; cmd: Cmd }) {
  const { settings, fmt } = useData();
  const f = settings.units.temperature === 'F';
  const [temp, setTemp] = useState(f ? 70 : 21);
  const [seat, setSeat] = useState('driver');
  const [levels, setLevels] = useState<Record<string, string>>({});
  const on = cmd.shown('climate', !!v.live?.isClimateOn);
  const inside = v.live?.insideTempC;
  return (
    <div>
      <Row t="Climate" d={inside !== undefined ? `${fmt.temp(inside)} inside${v.live?.outsideTempC !== undefined ? `, ${fmt.temp(v.live.outsideTempC)} outside` : ''}` : 'Heats or cools to the set temperature'}>
        {cmd.busy === 'climate' && <Spinner />}
        <Switch label="Climate" checked={on} disabled={!!cmd.busy || !!cmd.ask} onChange={(next) => cmd.send({ key: 'climate', command: next ? 'climate_on' : 'climate_off', hold: next })} />
      </Row>
      <Row t="Temperature" d="Both sides">
        <Stepper label="Temperature" value={temp} min={f ? 59 : 15} max={f ? 82 : 28} step={f ? 1 : 0.5} format={(n) => `${n}°${f ? 'F' : 'C'}`} onChange={setTemp} />
        <Act cmd={cmd} k="temp" onClick={() => cmd.send({ key: 'temp', command: 'set_temperature', params: { driver: temp, passenger: temp, unit: f ? 'F' : 'C' } })}>
          Set
        </Act>
      </Row>
      <Row t="Max defrost" d="Full heat on the windshield">
        <OnOff cmd={cmd} k="defrost" command="precondition_max" />
      </Row>
      <div className="set" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
        <div className="between">
          <div className="t">Seat heat</div>
          <select className="select" aria-label="Seat" value={seat} onChange={(e) => setSeat(e.target.value)}>
            {SEATS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div className="hrow">
          <span className="seg wide" role="group" aria-label={`${SEATS.find((s) => s.value === seat)?.label} seat heat`}>
            {['0', '1', '2', '3'].map((l) => (
              <button
                type="button"
                key={l}
                aria-pressed={levels[seat] === l}
                disabled={!!cmd.busy || !!cmd.ask}
                onClick={() => {
                  setLevels((x) => ({ ...x, [seat]: l }));
                  cmd.send({ key: 'seat', command: 'seat_heater', params: { seat, level: Number(l) } });
                }}
              >
                {l === '0' ? 'Off' : l === '1' ? 'Low' : l === '2' ? 'Medium' : 'High'}
              </button>
            ))}
          </span>
          {cmd.busy === 'seat' && <Spinner />}
        </div>
      </div>
      <Row t="Steering wheel heat">
        <OnOff cmd={cmd} k="wheel" command="steering_wheel_heater" />
      </Row>
    </div>
  );
}

function Charging({ v, cmd }: { v: Vehicle; cmd: Cmd }) {
  const live = v.live;
  const charging = cmd.shown('charge', live?.chargingState === 'Charging');
  const plugged = live?.pluggedIn ?? (live?.chargingState !== undefined && live.chargingState !== 'Disconnected');
  const liveLimit = Math.round(live?.chargeLimitSoc ?? 80);
  const [limit, setLimit] = useState(liveLimit);
  const [amps, setAmps] = useState(32);
  useEffect(() => setLimit(liveLimit), [liveLimit]);
  const shownLimit = cmd.shown('limit', limit);
  return (
    <div>
      {plugged ? (
        <Row t={charging ? 'Charging' : 'Plugged in'} d={charging && live?.chargerPowerKw ? `${Math.round(live.chargerPowerKw)} kW${live.minutesToFull ? `, about ${live.minutesToFull} min to the limit` : ''}` : charging ? undefined : 'Not charging right now'}>
          <Act cmd={cmd} k="charge" primary={!charging} onClick={() => cmd.send({ key: 'charge', command: charging ? 'charge_stop' : 'charge_start', hold: !charging })}>
            {charging ? 'Stop charging' : 'Start charging'}
          </Act>
        </Row>
      ) : (
        <Row t="Not plugged in" d="Starting and stopping appear here once the cable is in.">
          <span />
        </Row>
      )}
      <div className="set" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
        <div className="between">
          <div className="t">Charge limit</div>
          <div className="hrow">
            <span className="n" style={{ fontSize: 20 }}>
              {shownLimit}%
            </span>
            {(limit !== liveLimit || cmd.busy === 'limit') && (
              <Act cmd={cmd} k="limit" primary onClick={() => cmd.send({ key: 'limit', command: 'set_charge_limit', params: { percent: limit }, hold: limit })}>
                Set
              </Act>
            )}
          </div>
        </div>
        <input className="range" type="range" min={50} max={100} step={1} value={limit} aria-label="Charge limit, percent" disabled={!!cmd.busy || !!cmd.ask} onChange={(e) => setLimit(Number(e.target.value))} />
        <div className="between sub" style={{ fontSize: 12 }}>
          <span>50%</span>
          <span>100%</span>
        </div>
        <div className="sub">For daily driving, 80% or below is easiest on the battery.</div>
      </div>
      {plugged && (
        <Row t="Charging current" d="For home and other AC charging">
          <Stepper label="Charging current, amps" value={amps} min={5} max={48} format={(n) => `${n} A`} onChange={setAmps} />
          <Act cmd={cmd} k="amps" onClick={() => cmd.send({ key: 'amps', command: 'set_charging_amps', params: { amps } })}>
            Set
          </Act>
        </Row>
      )}
      <Row t="Charge port">
        <Act cmd={cmd} k="port-open" label="Open charge port" onClick={() => cmd.send({ key: 'port-open', command: 'charge_port_open' })}>
          Open
        </Act>
        <Act cmd={cmd} k="port-close" label="Close charge port" onClick={() => cmd.send({ key: 'port-close', command: 'charge_port_close' })}>
          Close
        </Act>
      </Row>
    </div>
  );
}

function Lock({ v, cmd }: { v: Vehicle; cmd: Cmd }) {
  const locked = cmd.shown('lock', v.live?.locked);
  return (
    <div>
      <Row t={locked === undefined ? 'Lock' : locked ? 'Locked' : 'Unlocked'} d={locked ? `The ${noun(v)} is already locked.` : 'Locks every door.'}>
        <Act cmd={cmd} k="lock" primary={locked === false} onClick={() => cmd.send({ key: 'lock', command: 'lock', hold: true })}>
          <Icon name="lock" size={16} /> Lock
        </Act>
      </Row>
      <p className="sub" style={{ lineHeight: 1.5, paddingTop: 10 }}>
        Wattwise can lock the {noun(v)} but never unlock it. To unlock, use the Tesla app or your key.
      </p>
    </div>
  );
}

function Sentry({ v, cmd }: { v: Vehicle; cmd: Cmd }) {
  const on = cmd.shown('sentry', !!v.live?.sentryMode);
  return (
    <div>
      <Row t="Sentry Mode" d="Cameras keep watch while parked. Uses battery, about a mile of range an hour.">
        {cmd.busy === 'sentry' && <Spinner />}
        <Switch label="Sentry Mode" checked={on} disabled={!!cmd.busy || !!cmd.ask} onChange={(next) => cmd.send({ key: 'sentry', command: 'sentry_mode', params: { on: next }, hold: next })} />
      </Row>
    </div>
  );
}

function More({ v, cmd }: { v: Vehicle; cmd: Cmd }) {
  const n = noun(v);
  return (
    <div>
      <Row t="Lights" d={`Flashes the headlights, to find the ${n}.`}>
        <Act cmd={cmd} k="flash" label="Flash lights" onClick={() => cmd.send({ key: 'flash', command: 'flash_lights' })}>
          Flash
        </Act>
      </Row>
      <Row t="Horn" d="One short honk.">
        <Act cmd={cmd} k="honk" label="Honk horn" onClick={() => cmd.send({ key: 'honk', command: 'honk_horn', confirm: { title: 'Honk the horn?', text: `Everyone near the ${n} will hear it.`, yes: 'Honk' } })}>
          Honk
        </Act>
      </Row>
      <Row t="Windows" d="Vent opens every window a crack.">
        <Act cmd={cmd} k="vent" label="Vent windows" onClick={() => cmd.send({ key: 'vent', command: 'vent_windows', confirm: { title: 'Vent the windows?', text: `All four windows open a little, wherever the ${n} is parked. Rain can get in until they are closed.`, yes: 'Vent windows' } })}>
          Vent
        </Act>
        <Act cmd={cmd} k="close" label="Close windows" onClick={() => cmd.send({ key: 'close', command: 'close_windows' })}>
          Close
        </Act>
      </Row>
    </div>
  );
}

function Body({ v, group }: { v: Vehicle; group: ControlGroup }) {
  const cmd = useCommander(v);
  const n = noun(v);
  return (
    <>
      {group === 'climate' && <Climate v={v} cmd={cmd} />}
      {group === 'charging' && <Charging v={v} cmd={cmd} />}
      {group === 'lock' && <Lock v={v} cmd={cmd} />}
      {group === 'sentry' && <Sentry v={v} cmd={cmd} />}
      {group === 'more' && <More v={v} cmd={cmd} />}
      <div className="cmd-status" aria-live="polite">
        {cmd.ask ? (
          <div className="cmd-ask" role="alertdialog" aria-label={cmd.ask.title}>
            <div className="t">{cmd.ask.title}</div>
            <p>{cmd.ask.text}</p>
            <div className="hrow">
              <button className="btn primary grow" onClick={cmd.ask.go}>
                {cmd.ask.yes}
              </button>
              <button className="btn grow" onClick={cmd.cancel}>
                Cancel
              </button>
            </div>
          </div>
        ) : cmd.busy ? (
          <div className="cmd-note">
            <Spinner />
            <span>{cmd.waking ? `Waking the ${n}. This can take up to a minute.` : `Sending to the ${n}.`}</span>
          </div>
        ) : cmd.note ? (
          <div className={`cmd-note ${cmd.note.tone}`}>
            <Icon name={cmd.note.tone === 'ok' ? 'check' : 'info'} size={18} />
            <span>
              {cmd.note.text}
              {cmd.note.outcome === 'rate_limited' && cmd.note.retryAfterS ? ` ${retryText(cmd.note.retryAfterS)}` : ''}
              {cmd.note.outcome === 'key_not_paired' && (
                <>
                  {' '}
                  <Link to="/settings#controls">Pair in Settings</Link>
                </>
              )}
            </span>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** Asks whether the car will take commands before showing any, and sends people to pairing when it will not. */
function Gate({ v, children }: { v: Vehicle; children: ReactNode }) {
  const known = v.commandAccess?.keyPaired === true;
  const [status, setStatus] = useState<CommandStatus | null>(null);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    if (known) return;
    let live = true;
    api.commandStatus(v.vin).then(
      (s) => live && setStatus(s),
      (e) => live && setFailed(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [known, v.vin]);

  if (known || status?.ready) return <>{children}</>;
  if (!status && !failed) {
    return (
      <div className="col" style={{ gap: 12 }}>
        <Sk h={18} w="70%" />
        <Sk h={14} />
        <Sk h={48} r={14} />
      </div>
    );
  }
  return (
    <>
      <p style={{ lineHeight: 1.5 }}>
        {failed
          ? `Couldn't check whether ${v.name} takes commands. ${failed}`
          : (status?.reason ?? `${v.name} needs Wattwise's key before it will take commands. Adding it takes a minute in the Tesla app, and you only do it once.`)}
      </p>
      <Link className="btn primary block" to="/settings#controls">
        {failed ? 'Open vehicle controls in Settings' : 'Set up in Settings'}
      </Link>
    </>
  );
}

export default function Controls({ v, group, onClose }: { v: Vehicle; group: ControlGroup | null; onClose: () => void }) {
  // Keep the last group while the sheet closes, so the title does not blank out.
  const [last, setLast] = useState<ControlGroup>('climate');
  useEffect(() => {
    if (group) setLast(group);
  }, [group]);
  const g = group ?? last;
  return (
    <Sheet open={!!group} onClose={onClose} title={TITLE[g]}>
      <Gate v={v}>
        <Body key={g} v={v} group={g} />
      </Gate>
    </Sheet>
  );
}
