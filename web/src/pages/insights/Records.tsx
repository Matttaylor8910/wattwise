import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { How, InsightPage, RowIcon, periodPhrase, round2, type Ctx, type Tone } from '../../components/insights';
import { Icon, type IconName } from '../../components/icons';
import { Empty, Tile } from '../../components/ui';
import { int, one, type Fmt } from '../../lib/format';
import { arr, type Rec, type RecordKey } from '../../lib/statsTypes';
import { dayKey, dayShort, duration, monthLabel, toDate } from '../../lib/time';

interface Def {
  key: RecordKey;
  title: string;
  icon: IconName;
  tone: Tone;
  value: (v: number, fmt: Fmt) => string;
  kind: 'drive' | 'charge' | 'trip' | 'day' | 'none';
  /** Extra words for the second line. */
  sub?: (r: Rec) => string | null;
}

const pct = (v: number) => `${Math.round(v)}%`;

const GROUPS: { title: string; defs: Def[] }[] = [
  {
    title: 'Driving',
    defs: [
      { key: 'longestDriveMi', title: 'Longest drive', icon: 'drives', tone: 'lime', value: (v, f) => `${f.dist1(v)} ${f.dU}`, kind: 'drive' },
      { key: 'longestDriveDurationS', title: 'Longest time driving', icon: 'clock', tone: 'lime', value: (v) => duration(v), kind: 'drive' },
      { key: 'mostMilesInDay', title: 'Biggest day', icon: 'calendar', tone: 'lime', value: (v, f) => `${f.dist(v)} ${f.dU}`, kind: 'day' },
      { key: 'mostDrivesInDay', title: 'Most drives in a day', icon: 'calendar', tone: 'plain', value: (v) => `${int(v)} drives`, kind: 'day' },
      { key: 'topSpeedMph', title: 'Top speed', icon: 'gauge', tone: 'plain', value: (v, f) => `${f.speed(v)} ${f.speedU}`, kind: 'drive' },
      { key: 'longestTripMi', title: 'Longest road trip', icon: 'map', tone: 'lime', value: (v, f) => `${f.dist(v)} ${f.dU}`, kind: 'trip', sub: (r) => r.label ?? null },
    ],
  },
  {
    title: 'Efficiency and weather',
    defs: [
      { key: 'bestEfficiencyPct', title: 'Most efficient drive', icon: 'leaf', tone: 'lime', value: pct, kind: 'drive', sub: () => 'of rated' },
      { key: 'worstEfficiencyPct', title: 'Least efficient drive', icon: 'gauge', tone: 'amber', value: pct, kind: 'drive', sub: () => 'of rated' },
      { key: 'coldestDriveC', title: 'Coldest drive', icon: 'snow', tone: 'blue', value: (v, f) => f.temp(v), kind: 'drive' },
      { key: 'hottestDriveC', title: 'Hottest drive', icon: 'sun', tone: 'amber', value: (v, f) => f.temp(v), kind: 'drive' },
      { key: 'lowestBatteryPct', title: 'Lowest battery', icon: 'battery', tone: 'amber', value: pct, kind: 'drive' },
    ],
  },
  {
    title: 'Charging',
    defs: [
      { key: 'biggestChargeKwh', title: 'Biggest charge', icon: 'bolt', tone: 'blue', value: (v) => `${one(v)} kWh`, kind: 'charge' },
      { key: 'peakChargeKw', title: 'Fastest charging', icon: 'up', tone: 'blue', value: (v) => `${int(v)} kW`, kind: 'charge' },
      { key: 'longestChargeS', title: 'Longest session', icon: 'plug', tone: 'blue', value: (v) => duration(v), kind: 'charge' },
    ],
  },
  {
    title: 'Streaks and busy spells',
    defs: [
      { key: 'longestStreakDays', title: 'Longest streak', icon: 'flag', tone: 'lime', value: (v) => `${int(v)} days`, kind: 'none', sub: () => 'in a row' },
      { key: 'busiestWeekMi', title: 'Busiest week', icon: 'calendar', tone: 'plain', value: (v, f) => `${f.dist(v)} ${f.dU}`, kind: 'none', sub: (r) => (r.label && /^\d{4}-\d{2}-\d{2}$/.test(r.label) ? `week of ${dayShort(r.label, true)}` : null) },
      { key: 'busiestMonthMi', title: 'Busiest month', icon: 'calendar', tone: 'plain', value: (v, f) => `${f.dist(v)} ${f.dU}`, kind: 'none', sub: (r) => (r.label && /^\d{4}-\d{2}$/.test(r.label) ? monthLabel(r.label) : null) },
    ],
  },
];

function RecordRow({ def, rec, ctx }: { def: Def; rec: Rec; ctx: Ctx }) {
  const { fmt, tz, vin, year, link } = ctx;
  const at = toDate(rec.at);
  const day = rec.day ?? (at ? dayKey(at, tz) : undefined);
  const extra = def.sub?.(rec) ?? null;
  // The label of a week or month already says when; a plain date would only repeat it.
  const dated = def.key === 'busiestWeekMi' || def.key === 'busiestMonthMi' || (def.kind === 'trip' && extra) ? null : dayShort(day, year === 'all');
  const sub = [extra, dated].filter(Boolean).join(', ');
  let to: string | null = null;
  if (def.kind === 'drive' && rec.id) to = `/drives/${vin}/${rec.id}`;
  else if (def.kind === 'charge' && rec.id) to = `/charging/${vin}/${rec.id}`;
  else if (def.kind === 'trip' && rec.id) to = link(`/insights/trips/${encodeURIComponent(rec.id)}`);
  else if (def.kind === 'day' && day) to = `/drives?day=${day}`;

  const body: ReactNode = (
    <>
      <RowIcon icon={def.icon} tone={def.tone} />
      <span style={{ minWidth: 0, flex: 1 }}>
        <span className="t trunc">{def.title}</span>
        <span className="sub trunc" style={{ display: 'block' }}>
          {sub || '\u00a0'}
        </span>
      </span>
      <span className="n v" style={{ flex: 'none', textAlign: 'right' }}>
        {def.value(rec.value!, fmt)}
      </span>
      {to ? <Icon name="right" size={16} color="var(--bar)" /> : <span style={{ width: 16, flex: 'none' }} />}
    </>
  );
  return to ? (
    <Link className="row" to={to} aria-label={`${def.title}: ${def.value(rec.value!, fmt)}${sub ? `, ${sub}` : ''}`}>
      {body}
    </Link>
  ) : (
    <div className="row">{body}</div>
  );
}

function Milestones({ ctx }: { ctx: Ctx }) {
  const { life, year } = ctx;
  const all = arr(life?.milestones)
    .filter((m) => m.label && m.day && /^\d{4}-\d{2}-\d{2}/.test(m.day))
    .filter((m) => year === 'all' || m.day!.startsWith(String(year)))
    .sort((a, b) => (a.day! < b.day! ? 1 : a.day! > b.day! ? -1 : 0));
  if (!all.length) {
    if (!arr(life?.milestones).length) return null;
    return (
      <section className="col half" style={{ gap: 8 }} aria-label="Milestones">
        <h2 className="k">Milestones</h2>
        <p className="sub">No milestones were passed in {year}.</p>
      </section>
    );
  }
  const out: ReactNode[] = [];
  let lastYear = '';
  all.forEach((m, i) => {
    const y = m.day!.slice(0, 4);
    if (year === 'all' && y !== lastYear) {
      out.push(
        <div key={`y${y}`} className="tl-year k">
          {y}
        </div>,
      );
      lastYear = y;
    }
    // Distance and energy round numbers are the headline ones; firsts are quieter.
    const big = /^(mi|km|mwh|kwh|odo)/i.test(m.key ?? '') || /\d{1,3}(,\d{3})+|MWh/.test(m.label!);
    out.push(
      <div key={`${m.key ?? m.label}-${i}`} className={big ? 'hi' : undefined}>
        <div style={{ fontSize: 15, fontWeight: 500 }}>{m.label}</div>
        <div className="sub">{dayShort(m.day, false)}</div>
      </div>,
    );
  });
  return (
    <section className="col half" style={{ gap: 8 }} aria-label="Milestones">
      <div className="between baseline">
        <h2 className="k">Milestones</h2>
        <span className="sub">{year === 'all' ? `${all.length} so far` : `${all.length} in ${year}`}</span>
      </div>
      <div className="card">
        <div className="tl">{out}</div>
      </div>
    </section>
  );
}

const EARTH_MI = 24901;
const MOON_MI = 238855;
const HOME_KWH_DAY = 29;

function Scale({ ctx }: { ctx: Ctx }) {
  const { stats, fmt, year } = ctx;
  const t = stats.totals ?? {};
  const mi = t.distanceMi ?? 0;
  const hours = (t.driveDurationS ?? 0) / 3600;
  const kwh = t.energyAddedKwh ?? 0;
  if (!(mi > 0) && !(kwh > 0)) return null;
  const laps = mi / EARTH_MI;
  const moon = (mi / MOON_MI) * 100;
  const frac = (n: number) => (n >= 10 ? int(round2(n)) : n >= 1 ? one(n) : n.toFixed(2));
  return (
    <section className="col half" style={{ gap: 8 }} aria-label="For scale">
      <div className="between baseline">
        <h2 className="k">For scale</h2>
        <span className="sub">rough equivalents, {periodPhrase(year)}</span>
      </div>
      <div className="grid2">
        {mi > 0 && <Tile k="Around the Earth" value={laps >= 0.95 ? `${frac(laps)} ${laps < 1.05 ? 'lap' : 'laps'}` : `${Math.max(1, Math.round(laps * 100))}%`} note={laps >= 0.95 ? `roughly, at ${fmt.dist(EARTH_MI)} ${fmt.dU} each` : `or so of one ${fmt.dist(EARTH_MI)} ${fmt.dU} lap`} />}
        {mi > 0 && <Tile k="To the Moon" value={moon >= 100 ? `${frac(moon / 100)}x` : `${moon < 1 ? moon.toFixed(1) : Math.round(moon)}%`} note={`or so of the ${fmt.dist(MOON_MI)} ${fmt.dU} there`} />}
        {hours >= 1 && <Tile k="Behind the wheel" value={hours >= 48 ? `${frac(hours / 24)} days` : `${int(hours)} h`} note={hours >= 48 ? `about ${int(hours)} hours of driving` : 'of driving'} />}
        {kwh > 0 && <Tile k="Energy charged" value={`${int(round2(kwh / HOME_KWH_DAY))} days`} note={`about that long for a typical home, at ${HOME_KWH_DAY} kWh a day`} />}
      </div>
    </section>
  );
}

function Body(ctx: Ctx) {
  const { stats, year, vehicle } = ctx;
  const recs = stats.records ?? {};
  const groups = GROUPS.map((g) => ({ ...g, defs: g.defs.filter((d) => typeof recs[d.key]?.value === 'number' && Number.isFinite(recs[d.key]!.value)) })).filter((g) => g.defs.length);
  const count = groups.reduce((a, g) => a + g.defs.length, 0);
  const t = stats.totals ?? {};
  return (
    <>
      {count === 0 ? (
        <Empty title="No records yet">Records need a few drives and charges {periodPhrase(year)}. They fill in as {vehicle.name} is driven.</Empty>
      ) : (
        <div className="col">
          {groups.map((g, gi) => (
            <section key={g.title} className="rows2" aria-label={g.title}>
              <h2 className="daysep k" style={gi === 0 ? { borderTop: 0, paddingTop: 0 } : undefined}>
                {g.title}
              </h2>
              {g.defs.map((d) => (
                <RecordRow key={d.key} def={d} rec={recs[d.key]!} ctx={ctx} />
              ))}
            </section>
          ))}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 20px', borderTop: '1px solid var(--line)', paddingTop: 14, marginTop: 4 }}>
            <How id="records" n={(t.driveCount ?? 0) + (t.chargeCount ?? 0) || undefined} unit="drives and charges" label="How records are picked" />
            {recs.longestStreakDays?.value !== undefined && <How id="streak" n={t.daysDriven} unit="days with a drive" label="How the streak is counted" />}
          </div>
        </div>
      )}
      <Milestones ctx={ctx} />
      <Scale ctx={ctx} />
    </>
  );
}

export default function Records() {
  return <InsightPage title="Records">{(ctx) => <Body {...ctx} />}</InsightPage>;
}
