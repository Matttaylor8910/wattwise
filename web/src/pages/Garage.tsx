import { limit, orderBy } from 'firebase/firestore';
import { Suspense, lazy, useMemo, useState } from 'react';
import { Link } from 'react-router';
import CarArt, { type CarMode } from '../components/CarArt';
import CarThumb from '../components/CarThumb';
import type { ControlGroup } from '../components/Controls';
import GarageTeasers from '../components/GarageTeasers';
import TripsLink from '../components/TripsLink';
import { Icon, type IconName } from '../components/icons';
import { Empty, Sheet, Sk, Spinner, Tile, toast } from '../components/ui';
import { canCommand } from '../lib/commands';
import { api, errorMessage } from '../lib/firebase';
import { MODEL_NAMES, int, money, one } from '../lib/format';
import { useCollection, useDoc, useNow } from '../lib/hooks';
import { HISTORY_ONLY, TABLET, trimLabel, useMedia } from '../lib/layout';
import { useCarLook } from '../lib/look';
import { Count } from '../lib/motion';
import { ago, clock, dateShort, dayKey, duration, monthKey, monthLabel, monthName, toDate } from '../lib/time';
import type { Charge, Drive, Usage, Vehicle } from '../lib/types';
import { useData } from '../state/data';

const CarMap = lazy(() => import('../components/CarMap'));
const Controls = lazy(() => import('../components/Controls'));

const RECENT = [orderBy('startAt', 'desc'), limit(12)];
const LAST = [orderBy('startAt', 'desc'), limit(1)];

function Header() {
  const { vehicles, vehicle, setVin } = useData();
  return (
    <div className="between g-head">
      <div className="pills" role="group" aria-label="Vehicle">
        {vehicles.map((v) => (
          <button key={v.vin} className={v.vin === vehicle?.vin ? 'carchip on' : 'carchip'} aria-pressed={v.vin === vehicle?.vin} onClick={() => setVin(v.vin)}>
            <CarThumb v={v} />
            {v.name}
          </button>
        ))}
      </div>
      <Link to="/settings" className="iconbtn" aria-label="Settings" style={{ marginRight: -10 }}>
        <Icon name="gear" size={22} />
      </Link>
    </div>
  );
}

function modelLine(v: Vehicle): string {
  return [v.year, MODEL_NAMES[v.model ?? 'unknown'] ?? 'Tesla', trimLabel(v.trim)].filter(Boolean).join(' ');
}

/** A fast (DC) charge: the charger says so, or the power is beyond anything AC delivers. DC is lime, AC blue. */
const isFast = (v: Vehicle): boolean => {
  const l = v.live;
  return l?.chargingState === 'Charging' && (/^(tesla|ccs|combo|chademo|gb_dc|supercharger)/i.test(l.fastChargerType ?? '') || (l.chargerPowerKw ?? 0) > 25);
};

function statusOf(v: Vehicle): { label: string; color: string } {
  if (v.sold) return { label: 'Sold', color: 'var(--muted)' };
  if (!v.linked && !v.live) return { label: 'History only', color: 'var(--muted)' };
  if (v.activity === 'driving') return { label: 'Driving', color: 'var(--lime)' };
  if (v.activity === 'charging') return { label: isFast(v) ? 'Fast charging' : 'Charging', color: isFast(v) ? 'var(--lime)' : 'var(--blue)' };
  if (v.state === 'asleep' || v.activity === 'asleep') return { label: 'Asleep', color: 'var(--muted)' };
  if (v.state === 'offline') return { label: 'Offline', color: 'var(--muted)' };
  if (v.activity === 'parked') return { label: 'Parked', color: 'var(--lime)' };
  return { label: v.state === 'online' ? 'Online' : 'Waiting', color: 'var(--muted)' };
}

function StatusLine({ v }: { v: Vehicle }) {
  const s = statusOf(v);
  return (
    <div className="between clear-rail">
      <div className="k trunc">{modelLine(v)}</div>
      <div className="k" style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: s.color }} />
        {s.label}
      </div>
    </div>
  );
}

function range100Note(v: Vehicle, now: Date, tz: string): string | undefined {
  const r = v.range100;
  if (!r?.latestMi || !r.firstMi || !r.firstMonth) return undefined;
  const pct = Math.round(((r.latestMi - r.firstMi) / r.firstMi) * 100);
  const [fy, fm] = r.firstMonth.split('-').map(Number);
  const since = String(fy) === dayKey(now, tz).slice(0, 4) ? monthName(fm) : String(fy);
  if (r.firstMonth === r.latestMonth) return `first reading, ${monthLabel(r.firstMonth)}`;
  if (pct === 0) return `no change since ${since}`;
  return `${pct < 0 ? 'down' : 'up'} ${Math.abs(pct)}% since ${since}`;
}

/* ---------- Live vehicle ---------- */

function Chip({ icon, label, tone = 'on', onClick, hint }: { icon: IconName; label: string; tone?: 'on' | 'off' | 'warn' | 'charge' | 'fast'; onClick?: () => void; hint?: string }) {
  const cls = `act ${tone === 'on' ? '' : tone}`;
  if (!onClick) {
    return (
      <div className={cls}>
        <Icon name={icon} />
        {label}
      </div>
    );
  }
  return (
    <button type="button" className={`${cls} tap`} onClick={onClick} aria-label={`${label}. ${hint ?? 'Controls'}`} aria-haspopup="dialog">
      <Icon name={icon} />
      {label}
    </button>
  );
}

function RefreshRow({ v }: { v: Vehicle }) {
  const { tz } = useData();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const asleep = v.state === 'asleep' || v.state === 'offline' || v.activity === 'asleep';
  const updated = toDate(v.live?.updatedAt);

  const run = async (wake: boolean) => {
    setConfirm(false);
    setBusy(true);
    try {
      const res = await api.refreshVehicle(v.vin, wake);
      if (!res.ok) toast(wake ? `${v.name} didn't wake up. Try again in a minute.` : `${v.name} is ${res.state || 'asleep'}. Nothing new to read.`);
      else toast(wake ? `${v.name} is awake.` : 'Up to date.');
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="between">
      <span className="sub">{updated ? `Updated ${ago(updated, tz, now)}` : 'No reading yet'}</span>
      <button className="btn small" disabled={busy} onClick={() => (asleep ? setConfirm(true) : void run(false))}>
        {busy ? <Spinner /> : <Icon name="refresh" size={18} />}
        {busy ? (asleep ? 'Waking' : 'Refreshing') : asleep ? 'Wake and refresh' : 'Refresh'}
      </button>
      <Sheet open={confirm} onClose={() => setConfirm(false)} title={`Wake ${v.name}?`}>
        <p style={{ lineHeight: 1.5 }}>
          Waking costs about 2 cents on Tesla's API and uses a little battery. It can take half a minute. {v.name} goes back to sleep by itself.
        </p>
        <div className="col" style={{ gap: 10 }}>
          <button className="btn primary block" onClick={() => void run(true)}>
            Wake and refresh
          </button>
          <button className="btn block" onClick={() => void run(false)}>
            Check without waking (free)
          </button>
        </div>
      </Sheet>
    </div>
  );
}

function Hero({ v, lastSeen }: { v: Vehicle; lastSeen: { pct: number; at: Date } | null }) {
  const { fmt, tz, settings, anyLinked } = useData();
  const live = v.live;
  const hasLive = live?.batteryLevel !== undefined;
  const pct = hasLive ? Math.round(live!.batteryLevel!) : lastSeen ? Math.round(lastSeen.pct) : null;
  const asleep = v.state === 'asleep' || v.activity === 'asleep';
  const charging = v.activity === 'charging' || live?.chargingState === 'Charging';
  const plugged = live?.pluggedIn ?? (live?.chargingState ? !['Disconnected', ''].includes(live.chargingState) : undefined);
  const lowAt = settings.notifications.lowBattery.thresholdPct;
  const low = pct !== null && pct < lowAt && !charging;
  const limitPct = live?.chargeLimitSoc;
  const car = useCarLook(v);
  const fast = charging && isFast(v);
  const mode: CarMode = !hasLive ? 'asleep' : charging ? 'charging' : v.activity === 'driving' ? 'driving' : asleep || v.state === 'offline' ? 'asleep' : 'parked';

  let note = '';
  let noteColor = 'var(--muted)';
  if (!hasLive) {
    note = lastSeen ? `Last seen ${dateShort(lastSeen.at, tz)}` : anyLinked || v.linked ? 'Waiting for the first reading' : 'No live data yet';
  } else if (charging) {
    const bits = ['Charging'];
    if (live?.chargerPowerKw) bits[0] += ` at ${one(live.chargerPowerKw).replace(/\.0$/, '')} kW`;
    if (live?.minutesToFull) bits.push(`${duration(live.minutesToFull * 60)} to go`);
    note = bits.join(', ');
    noteColor = fast ? 'var(--lime)' : 'var(--blue)';
  } else if (v.activity === 'driving') {
    note = live?.speedMph ? `Driving, ${fmt.speed(live.speedMph)} ${fmt.speedU}` : 'Driving';
    noteColor = 'var(--lime)';
  } else if (low && !plugged) {
    note = `Under ${lowAt}%. Plug in tonight.`;
    noteColor = 'var(--amber)';
  } else if (asleep) {
    note = 'Asleep. Not polling, not billing.';
  } else if (live?.chargingState === 'Complete') {
    note = 'Charge complete.';
    noteColor = 'var(--blue)';
  } else if (plugged) {
    note = 'Plugged in, not charging.';
  } else if (v.state === 'offline') {
    note = 'Offline. No signal from the car.';
  } else {
    const since = toDate(v.activitySince);
    note = since ? `Parked since ${dayKey(since, tz) === dayKey(new Date(), tz) ? clock(since, tz) : dateShort(since, tz)}` : 'Parked';
  }
  const barColor = charging && !fast ? '#6FB1FF' : low ? '#FFB454' : '#C8F135';

  return (
    <div className="hero-stage depth">
      <StatusLine v={v} />
      <CarArt
        {...car}
        mode={mode}
        dc={fast}
        label={`${v.name}. ${pct !== null ? `Battery ${pct} percent${limitPct ? `, charge limit ${limitPct} percent` : ''}` : 'Battery level unknown'}`}
      />
      <div className="between baseline clear-rail">
        <h1 className="n hero-pct" style={{ opacity: hasLive ? 1 : 0.6 }}>
          <span className="sr-only">Battery </span>
          {pct !== null ? <Count value={pct} id={`pct-${v.vin}`} /> : '--'}
          <span className="u">%</span>
        </h1>
        {hasLive && live?.ratedRangeMi !== undefined && (
          <div style={{ textAlign: 'right' }}>
            <div className="n" style={{ fontSize: 28 }}>
              <Count value={fmt.conv(live.ratedRangeMi)} id={`range-${v.vin}`} /> {fmt.dU}
            </div>
            <div className="sub">rated range</div>
          </div>
        )}
      </div>
      <div className="battbar" aria-hidden="true" style={{ margin: '14px 0 12px' }}>
        <div className="fill" style={{ width: `${pct ?? 0}%`, background: hasLive ? barColor : '#3A3F46' }} />
        {limitPct !== undefined && <div className="tick" style={{ left: `calc(${limitPct}% - 1px)` }} />}
      </div>
      <div className="between sub">
        <span style={{ color: noteColor }}>{note}</span>
        {limitPct !== undefined && <span style={{ flex: 'none' }}>Limit {limitPct}%</span>}
      </div>
    </div>
  );
}

function StatusChips({ v }: { v: Vehicle }) {
  const live = v.live;
  const [group, setGroup] = useState<ControlGroup | null>(null);
  // The sheet and everything it needs loads the first time a chip is tapped.
  const [used, setUsed] = useState(false);
  if (!live) return null;
  const charging = live.chargingState === 'Charging';
  const plugged = live.pluggedIn ?? (live.chargingState !== undefined ? live.chargingState !== 'Disconnected' : undefined);
  const open = [live.doorsOpen && 'Door', live.windowsOpen && 'Window', live.trunkOpen && 'Trunk'].filter(Boolean) as string[];
  // Each chip is the state and the way to change it. Sold and history-only cars never get here; an unlinked one stays read-only.
  const can = canCommand(v);
  const tap = (g: ControlGroup) =>
    can
      ? () => {
          setUsed(true);
          setGroup(g);
        }
      : undefined;
  return (
    <>
      <div className={`grid4 g-controls${can ? ' can' : ''}`} role="list" aria-label={can ? 'Status and controls' : 'Status'}>
        <div role="listitem">
          {live.locked === undefined ? (
            <Chip icon="lock" label="Lock unknown" tone="off" onClick={tap('lock')} hint="Lock" />
          ) : live.locked ? (
            <Chip icon="lock" label="Locked" onClick={tap('lock')} hint="Lock" />
          ) : (
            <Chip icon="unlock" label="Unlocked" tone="warn" onClick={tap('lock')} hint="Lock" />
          )}
        </div>
        <div role="listitem">
          <Chip icon="climate" label={live.isClimateOn ? 'Climate on' : 'Climate off'} tone={live.isClimateOn ? 'on' : 'off'} onClick={tap('climate')} hint="Climate controls" />
        </div>
        <div role="listitem">
          <Chip icon="sentry" label={live.sentryMode ? 'Sentry on' : 'Sentry off'} tone={live.sentryMode ? 'on' : 'off'} onClick={tap('sentry')} hint="Turn Sentry Mode on or off" />
        </div>
        <div role="listitem">
          <Chip icon="plug" label={charging ? 'Charging' : plugged ? 'Plugged in' : 'Unplugged'} tone={charging ? (isFast(v) ? 'fast' : 'charge') : plugged ? 'on' : 'off'} onClick={tap('charging')} hint="Charging controls" />
        </div>
        {can && (
          <div role="listitem">
            <button type="button" className="act off tap more" onClick={tap('more')} aria-label="More controls: lights, horn and windows" aria-haspopup="dialog">
              <Icon name="dots" />
              More
            </button>
          </div>
        )}
      </div>
      {open.length > 0 && (
        <div className="banner" role="status">
          <Icon name="door" />
          {open.join(', ').replace(/, ([^,]*)$/, ' and $1')} open
        </div>
      )}
      {used && (
        <Suspense fallback={null}>
          <Controls v={v} group={group} onClose={() => setGroup(null)} />
        </Suspense>
      )}
    </>
  );
}

function Tires({ v }: { v: Vehicle }) {
  const { fmt, settings } = useData();
  const t = v.live?.tpmsBar;
  if (!t || [t.fl, t.fr, t.rl, t.rr].every((x) => x === undefined)) return null;
  const low = settings.notifications.tirePressure.lowBar;
  const cell = (label: string, bar?: number) => (
    <span aria-label={`${label} ${fmt.pressure(bar)} ${fmt.pressureU}`} className="n" style={{ fontSize: 17, color: bar !== undefined && bar < low ? 'var(--amber)' : undefined }}>
      {fmt.pressure(bar)}
    </span>
  );
  const anyLow = [t.fl, t.fr, t.rl, t.rr].some((x) => x !== undefined && x < low);
  return (
    <div className="tile">
      <div className="k">Tires, {fmt.pressureU}</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 12px', maxWidth: 110 }}>
        {cell('Front left', t.fl)}
        {cell('Front right', t.fr)}
        {cell('Rear left', t.rl)}
        {cell('Rear right', t.rr)}
      </div>
      <div className="sub" style={anyLow ? { color: 'var(--amber)' } : undefined}>
        {anyLow ? 'Low pressure' : 'front over rear'}
      </div>
    </div>
  );
}

function Software({ v }: { v: Vehicle }) {
  const live = v.live;
  if (!live?.softwareVersion && !live?.softwareUpdate?.version) return null;
  const up = live.softwareUpdate;
  const pending = up?.status && up.version ? `${up.version} ${up.status.replace(/_/g, ' ')}` : null;
  return <Tile k="Software" value={(live.softwareVersion ?? '--').split(' ')[0]} note={pending ?? 'up to date'} />;
}

function CostMeter() {
  const { tz, settings } = useData();
  const now = new Date();
  const month = monthKey(now, tz);
  const { data, loading } = useDoc<Usage>(`usage/${month}`);
  const spent = data?.estTeslaUsd ?? 0;
  const budget = settings.budgetUsd;
  const over = spent > budget;
  return (
    <Link to="/settings#cost" className="col g-cost" style={{ gap: 8, padding: '4px 2px', marginTop: 'auto' }} aria-label={`Running cost for ${monthLabel(month, false)}: ${money(spent)} of ${money(budget)}`}>
      <div className="between" style={{ fontSize: 13 }}>
        <span className="muted">Running cost, {monthLabel(month, false)}</span>
        {loading ? (
          <Sk w={90} h={13} />
        ) : (
          <span style={{ fontWeight: 600, color: over ? 'var(--amber)' : undefined }}>
            {money(spent)} of {money(budget)}
          </span>
        )}
      </div>
      <div className="meter">
        <span style={{ width: `${Math.min(100, budget > 0 ? (spent / budget) * 100 : 0)}%`, background: over ? 'var(--amber)' : undefined }} />
      </div>
    </Link>
  );
}

function LastDrive({ drives, loading }: { drives: Drive[]; loading: boolean }) {
  const { fmt, tz } = useData();
  const summary = useMemo(() => {
    if (!drives.length) return null;
    const today = dayKey(new Date(), tz);
    const todays = drives.filter((d) => (d.day ?? dayKey(d.startAt.toDate(), tz)) === today);
    if (todays.length) {
      const mi = todays.reduce((s, d) => s + (d.distanceMi ?? 0), 0);
      return { label: 'Today', text: `${todays.length}${todays.length === drives.length && drives.length >= 12 ? '+' : ''} ${todays.length === 1 ? 'drive' : 'drives'}, ${fmt.dist1(mi)} ${fmt.dU}` };
    }
    const d = drives[0];
    return { label: 'Last drive', text: `${fmt.trip(d.distanceMi)}, ${dateShort(d.startAt.toDate(), tz)}` };
  }, [drives, fmt, tz]);
  if (loading) return <Sk h={66} r={14} />;
  if (!summary) return null;
  return (
    <Link to="/drives" className="card between g-last">
      <div className="col" style={{ gap: 6 }}>
        <div className="k">{summary.label}</div>
        <div style={{ fontSize: 15, fontWeight: 500 }}>{summary.text}</div>
      </div>
      <Icon name="right" color="var(--muted)" />
    </Link>
  );
}

function LiveVehicle({ v }: { v: Vehicle }) {
  const { fmt, tz, anyLinked } = useData();
  const now = useNow(60000);
  const recent = useCollection<Drive>(`vehicles/${v.vin}/drives`, RECENT, 'recent');
  const lastCharge = useCollection<Charge>(`vehicles/${v.vin}/charges`, LAST, 'last');
  const live = v.live;
  const hasLive = live?.batteryLevel !== undefined;
  const roomy = useMedia(TABLET);

  const lastSeen = useMemo(() => {
    const d = recent.items[0];
    const c = lastCharge.items[0];
    const a = d?.endBattery !== undefined ? { pct: d.endBattery, at: toDate(d.endAt ?? d.startAt)! } : null;
    const b = c?.endBattery !== undefined ? { pct: c.endBattery, at: toDate(c.endAt ?? c.startAt)! } : null;
    if (a && b) return a.at > b.at ? a : b;
    return a ?? b;
  }, [recent.items, lastCharge.items]);

  const t = v.totals ?? {};
  const first = toDate(t.firstAt);
  const asleep = v.state === 'asleep' || v.activity === 'asleep';

  const spot = roomy && typeof live?.lat === 'number' && typeof live?.lng === 'number' ? { lat: live.lat, lng: live.lng } : null;
  const s = statusOf(v);
  const updated = toDate(live?.updatedAt);

  // The wrappers are `display: contents` on a phone, so the page stays one column there.
  return (
    <div className={spot ? 'g-dash' : 'g-dash nomap'}>
      <section className="g-hero depth" aria-label="Battery and status">
        <Hero v={v} lastSeen={lastSeen} />
        {hasLive ? (
          <>
            <StatusChips v={v} />
            <RefreshRow v={v} />
          </>
        ) : v.linked ? (
          <RefreshRow v={v} />
        ) : (
          !anyLinked && (
            <Empty
              title="Connect Tesla for live data"
              action={
                <Link to="/settings#tesla" className="btn primary">
                  Connect Tesla
                </Link>
              }
            >
              Battery, range, charging and status appear here once your Tesla account is linked. Everything below comes from imported history.
            </Empty>
          )
        )}
      </section>
      <div className="grid2 g-tiles">
        {hasLive && (
          <Tile
            k="Cabin"
            value={asleep && live?.insideTempC === undefined ? 'Asleep' : live?.insideTempC !== undefined ? `${fmt.temp(live.insideTempC)} inside` : '--'}
            note={live?.outsideTempC !== undefined ? `${fmt.temp(live.outsideTempC)} outside${asleep ? ', when last awake' : ''}` : asleep ? 'No reading until it wakes' : 'No outside reading'}
          />
        )}
        <Tile
          k="Tracked"
          value={`${fmt.dist(t.distanceMi ?? 0)} ${fmt.dU}`}
          note={first ? `since ${monthLabel(monthKey(first, tz))}` : `${int(t.driveCount ?? 0)} drives`}
        />
        <Tile k="Range at 100%" to="/battery" value={v.range100?.latestMi ? `${fmt.dist(v.range100.latestMi)} ${fmt.dU}` : '--'} note={range100Note(v, now, tz) ?? 'needs a charge to 80% or more'} />
        <Tile
          k="Charged"
          to="/charging"
          value={`${int(t.energyAddedKwh ?? 0)} kWh`}
          note={`${int(t.chargeCount ?? 0)} ${t.chargeCount === 1 ? 'session' : 'sessions'}${t.cost ? `, ${money(t.cost)}` : ''}`}
        />
        {live?.odometerMi !== undefined && <Tile k="Odometer" value={`${fmt.dist(live.odometerMi)} ${fmt.dU}`} note={live.estRangeMi !== undefined ? `${fmt.dist(live.estRangeMi)} ${fmt.dU} estimated range` : 'on the clock'} />}
        <Tires v={v} />
        <Software v={v} />
      </div>
      <LastDrive drives={recent.items} loading={recent.loading} />
      <TripsLink v={v} />
      <GarageTeasers v={v} />
      {spot && (
        <section className="card mapbox g-map" aria-label={`Where ${v.name} is`}>
          <Suspense fallback={<Sk h="100%" r={0} />}>
            <CarMap lat={spot.lat} lng={spot.lng} color={v.activity === 'charging' && !isFast(v) ? '#6FB1FF' : '#C8F135'} label={`Map showing where ${v.name} is`} />
          </Suspense>
          <div className="g-map-tag glass">
            <span className="k" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: s.color }} />
              {s.label}
            </span>
            <span className="sub">{updated ? `seen ${ago(updated, tz, now)}` : 'last known spot'}</span>
          </div>
          <Link to="/map" className="btn small glass g-map-open">
            <Icon name="map" size={16} /> Routes
          </Link>
        </section>
      )}
      <CostMeter />
    </div>
  );
}

/* ---------- Sold vehicle: a calm history card ---------- */

function SoldVehicle({ v }: { v: Vehicle }) {
  const { fmt, tz } = useData();
  const car = useCarLook(v);
  const lastDrive = useCollection<Drive>(`vehicles/${v.vin}/drives`, LAST, 'last');
  const lastCharge = useCollection<Charge>(`vehicles/${v.vin}/charges`, LAST, 'last');
  const t = v.totals ?? {};
  const first = toDate(t.firstAt);
  const last = toDate(t.lastAt);
  const r = v.range100 ?? {};
  const pct = r.firstMi && r.latestMi ? Math.round(((r.latestMi - r.firstMi) / r.firstMi) * 100) : null;
  const d = lastDrive.items[0];
  const c = lastCharge.items[0];
  // Known only from Tesla's bills: there are no drives, so say so instead of showing zeros.
  const bare = !!v.historyOnly && !(t.driveCount ?? 0);
  const firstMonth = first ? monthLabel(monthKey(first, tz)) : null;
  const lastMonth = last ? monthLabel(monthKey(last, tz)) : null;
  return (
    <div className="g-dash sold">
      <div className="col g-intro depth" style={{ gap: 10 }}>
        <StatusLine v={v} />
        <CarArt {...car} mode="muted" label={`${v.name}, ${modelLine(v)}`} />
        <h1 className="h1" style={{ fontSize: 34 }}>
          {v.name}
        </h1>
        <p className="sub" style={{ fontSize: 14, lineHeight: 1.45 }}>
          {bare
            ? `${HISTORY_ONLY}. It was never tracked here, so its charging was rebuilt from Tesla's bills${firstMonth && lastMonth && firstMonth !== lastMonth ? `, ${firstMonth} through ${lastMonth}` : lastMonth ? `, through ${lastMonth}` : ''}. There are no drives, battery readings or efficiency figures.`
            : `${last ? `History through ${lastMonth}.` : 'History only.'} No longer in the garage, so nothing here is live and it never costs anything to keep.`}
        </p>
      </div>
      <div className="grid2 g-tiles">
        {bare ? (
          <Tile k="Supercharging" to="/charging" value={first && last ? (first.getFullYear() === last.getFullYear() ? String(first.getFullYear()) : `${first.getFullYear()}-${last.getFullYear()}`) : 'Bills only'} note="from Tesla's bills" />
        ) : (
          <Tile
            k="Tracked"
            to="/drives"
            value={`${fmt.dist(t.distanceMi ?? 0)} ${fmt.dU}`}
            note={`${int(t.driveCount ?? 0)} drives${first ? ` since ${monthLabel(monthKey(first, tz))}` : ''}`}
          />
        )}
        <Tile k="Charged" to="/charging" value={`${int(t.energyAddedKwh ?? 0)} kWh`} note={`${int(t.chargeCount ?? 0)} ${t.chargeCount === 1 ? 'session' : 'sessions'}${t.cost ? `, ${money(t.cost)}` : ''}`} />
      </div>
      {r.latestMi !== undefined && (
        <Link to="/battery" className="card between g-range">
          <div className="col" style={{ gap: 6 }}>
            <div className="k">Range at 100%</div>
            <div className="n" style={{ fontSize: 22 }}>
              {r.firstMi !== undefined && r.firstMonth !== r.latestMonth ? `${fmt.dist(r.firstMi)} to ${fmt.dist(r.latestMi)} ${fmt.dU}` : `${fmt.dist(r.latestMi)} ${fmt.dU}`}
            </div>
            <div className="sub">
              {r.firstMonth && r.latestMonth && r.firstMonth !== r.latestMonth ? `${monthLabel(r.firstMonth)} to ${monthLabel(r.latestMonth)}` : monthLabel(r.latestMonth)}
            </div>
          </div>
          {pct !== null && pct !== 0 && (
            <span className="n" style={{ fontSize: 22, color: pct <= -10 ? 'var(--amber)' : undefined }}>
              {pct > 0 ? '+' : ''}
              {pct}%
            </span>
          )}
        </Link>
      )}
      <div className="col g-rows">
        {lastDrive.loading || lastCharge.loading ? (
          <Sk h={112} r={14} />
        ) : (
          <>
            {d && (
              <Link className="row" to={`/drives/${v.vin}/${d.id}`}>
                <span>
                  <span className="t">Last drive</span>
                  <span className="sub">
                    {dateShort(d.startAt.toDate(), tz)}, {duration(d.durationS)}
                  </span>
                </span>
                <span className="n v">{fmt.trip(d.distanceMi)}</span>
              </Link>
            )}
            {c && (
              <Link className="row" to={`/charging/${v.vin}/${c.id}`}>
                <span>
                  <span className="t">Last charge</span>
                  <span className="sub">
                    {dateShort(c.startAt.toDate(), tz)}, {c.type === 'dc' ? 'Fast' : 'AC'}
                  </span>
                </span>
                <span className="n v">{one(c.energyAddedKwh)} kWh</span>
              </Link>
            )}
          </>
        )}
      </div>
      <TripsLink v={v} />
      <GarageTeasers v={v} />
      <Link to="/map" className="btn block g-mapbtn" style={{ marginTop: 'auto' }}>
        <Icon name="map" size={18} /> {bare ? `See ${v.name}'s estimated routes` : `See everywhere ${v.name} went`}
      </Link>
    </div>
  );
}

function GarageSkeleton() {
  return (
    <div className="col" style={{ gap: 16 }} aria-busy="true" aria-label="Loading">
      <div className="between">
        <div style={{ display: 'flex', gap: 8 }}>
          <Sk w={84} h={44} r={22} />
          <Sk w={84} h={44} r={22} />
        </div>
      </div>
      <Sk w={120} h={12} />
      <Sk h={132} r={14} />
      <Sk w={190} h={72} r={14} />
      <div className="grid4">
        {[0, 1, 2, 3].map((i) => (
          <Sk key={i} h={64} r={14} />
        ))}
      </div>
      <div className="grid2">
        {[0, 1, 2, 3].map((i) => (
          <Sk key={i} h={92} r={14} />
        ))}
      </div>
    </div>
  );
}

export default function Garage() {
  const { vehicle, vehiclesLoading, vehiclesError } = useData();
  if (vehiclesLoading && !vehicle) {
    return (
      <div className="page">
        <GarageSkeleton />
      </div>
    );
  }
  if (!vehicle) {
    return (
      <div className="page fade">
        <div className="between">
          <h1 className="h1">Garage</h1>
          <Link to="/settings" className="iconbtn" aria-label="Settings" style={{ marginRight: -10 }}>
            <Icon name="gear" size={22} />
          </Link>
        </div>
        {vehiclesError ? (
          <Empty title="Couldn't load the garage">Check your connection and reload. Your data is safe.</Empty>
        ) : (
          <Empty
            title="The garage is empty"
            action={
              <Link to="/settings#tesla" className="btn primary">
                Connect Tesla
              </Link>
            }
          >
            Link your Tesla account and your cars show up here within a minute. Imported history appears as soon as the import finishes.
          </Empty>
        )}
      </div>
    );
  }
  return (
    <div className="page fade" key={vehicle.vin}>
      <Header />
      {vehicle.sold ? <SoldVehicle v={vehicle} /> : <LiveVehicle v={vehicle} />}
    </div>
  );
}
