import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import '../insights.css';
import { EXPLAIN, type ExplainId } from '../lib/explain';
import { int, type Fmt } from '../lib/format';
import { useDoc, type DocState } from '../lib/hooks';
import { HISTORY_ONLY } from '../lib/layout';
import { Count } from '../lib/motion';
import { yearsOf, type StatsDoc } from '../lib/statsTypes';
import { dateShort, dayKey, toDate } from '../lib/time';
import type { Vehicle } from '../lib/types';
import { BackLink } from '../pages/DriveDetail';
import { useData, vehicleLabel } from '../state/data';
import { Icon, type IconName } from './icons';
import { Empty, Sheet, Sk } from './ui';

/* ---------- Scope: which car and which period, kept in the URL ---------- */

export type Need = 'any' | 'lifetime' | 'year';
export type Period = number | 'all';

export interface Scope {
  vehicle: Vehicle | null;
  vehicles: Vehicle[];
  vehiclesLoading: boolean;
  /** The period in effect on this page; null while it is still being decided. */
  year: Period | null;
  /** Years that have data, newest first. */
  years: number[];
  /** The lifetime document: always read, it also lists the years. */
  life: DocState<StatsDoc>;
  /** The document for the period in effect. */
  stats: DocState<StatsDoc>;
  setYear: (y: Period) => void;
  setVehicle: (vin: string) => void;
  /** Adds the current car and period to a path inside Insights. */
  link: (path: string) => string;
}

/**
 * `?v=<vehicle>&y=<year>` on every Insights URL. The car is shared with the rest of the app;
 * the period belongs to Insights and defaults to lifetime.
 */
export function useScope(need: Need = 'any'): Scope {
  const [params, setParams] = useSearchParams();
  const { vehicles, vehicle, vehiclesLoading, setVin, tz } = useData();
  const v = params.get('v');
  const y = params.get('y');
  const vin = vehicle?.vin;
  const urlVehicle = v ? vehicles.find((x) => x.vin === v) : undefined;

  useEffect(() => {
    if (!vin) return;
    if (urlVehicle && urlVehicle.vin !== vin) setVin(urlVehicle.vin);
    else if (v !== vin)
      setParams(
        (p) => {
          p.set('v', vin);
          return p;
        },
        { replace: true },
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v, vin, urlVehicle?.vin]);

  const life = useDoc<StatsDoc>(vin ? `vehicles/${vin}/stats/lifetime` : null);
  const years = useMemo(() => yearsOf(life.data), [life.data]);
  const raw: Period = y && /^\d{4}$/.test(y) ? Number(y) : 'all';

  let year: Period | null = raw;
  if (need === 'lifetime') year = 'all';
  else if (typeof raw === 'number' && years.length && !years.includes(raw)) year = need === 'year' ? years[0] : 'all';
  else if (need === 'year' && raw === 'all') year = years[0] ?? (life.loading ? null : Number(dayKey(new Date(), tz).slice(0, 4)));

  const yearDoc = useDoc<StatsDoc>(vin && typeof year === 'number' ? `vehicles/${vin}/stats/year_${year}` : null);
  const stats: DocState<StatsDoc> = year === 'all' ? life : year === null ? { data: null, loading: true, error: false } : yearDoc;

  const setYear = useCallback(
    (next: Period) =>
      setParams(
        (p) => {
          if (next === 'all') p.delete('y');
          else p.set('y', String(next));
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const setVehicle = useCallback(
    (next: string) => {
      setVin(next);
      setParams(
        (p) => {
          p.set('v', next);
          return p;
        },
        { replace: true },
      );
    },
    [setVin, setParams],
  );
  const link = useCallback(
    (path: string) => {
      const q = new URLSearchParams();
      if (vin) q.set('v', vin);
      if (raw !== 'all') q.set('y', String(raw));
      const s = q.toString();
      return s ? `${path}${path.includes('?') ? '&' : '?'}${s}` : path;
    },
    [vin, raw],
  );

  return { vehicle, vehicles, vehiclesLoading, year, years, life, stats, setYear, setVehicle, link };
}

export const periodLabel = (year: Period | null): string => (year === 'all' || year === null ? 'Lifetime' : String(year));
/** "all time" or "in 2026", for sentences. */
export const periodPhrase = (year: Period | null): string => (year === 'all' || year === null ? 'all time' : `in ${year}`);

export function ScopeButton({ scope, need = 'any' }: { scope: Scope; need?: Need }) {
  const [open, setOpen] = useState(false);
  const { vehicle, vehicles, years, year } = scope;
  if (!vehicle) return null;
  const withYear = need !== 'lifetime';
  return (
    <>
      <button className="pill filter" style={{ minWidth: 0, flex: '0 1 auto' }} onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span className="trunc" style={{ maxWidth: 170 }}>
          {vehicle.name}
          {withYear && year !== null ? `, ${periodLabel(year)}` : ''}
        </span>
        {vehicle.sold && <span className="badge">Sold</span>}
        <Icon name="down" size={16} />
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title={withYear ? 'Vehicle and period' : 'Vehicle'}>
        <div className="col" style={{ gap: 8 }}>
          <div className="k">Vehicle</div>
          <div className="pills wrap">
            {vehicles.map((v) => (
              <button
                key={v.vin}
                className={v.vin === vehicle.vin ? 'pill on' : 'pill'}
                aria-pressed={v.vin === vehicle.vin}
                onClick={() => {
                  scope.setVehicle(v.vin);
                  if (!withYear) setOpen(false);
                }}
              >
                {vehicleLabel(v)}
              </button>
            ))}
          </div>
        </div>
        {withYear && (
          <div className="col" style={{ gap: 8 }}>
            <div className="k">Period</div>
            <div className="pills wrap">
              {need === 'any' && (
                <button
                  className={year === 'all' ? 'pill on' : 'pill'}
                  aria-pressed={year === 'all'}
                  onClick={() => {
                    scope.setYear('all');
                    setOpen(false);
                  }}
                >
                  Lifetime
                </button>
              )}
              {years.map((yr) => (
                <button
                  key={yr}
                  className={yr === year ? 'pill on' : 'pill'}
                  aria-pressed={yr === year}
                  onClick={() => {
                    scope.setYear(yr);
                    setOpen(false);
                  }}
                >
                  {yr}
                </button>
              ))}
            </div>
            {need === 'year' && <p className="sub">This page looks at one year at a time.</p>}
          </div>
        )}
      </Sheet>
    </>
  );
}

/* ---------- Page shell ---------- */

export interface Ctx {
  vehicle: Vehicle;
  vin: string;
  /** The document for the period in effect. */
  stats: StatsDoc;
  /** The lifetime document, when it exists. */
  life: StatsDoc | null;
  year: Period;
  years: number[];
  link: (path: string) => string;
  fmt: Fmt;
  tz: string;
  scope: Scope;
}

/** Heading block. It is the first child of `.page`, which keeps its right edge clear of the Duo status rail. */
export function InsightHead({ title, scope, need, back }: { title: string; scope: Scope; need?: Need; back?: { to: string; label: string } }) {
  return (
    <div className="col clear-rail" style={{ gap: 4 }}>
      <div className="between">
        <BackLink to={back?.to ?? scope.link('/insights')} label={back?.label ?? 'Insights'} />
        <ScopeButton scope={scope} need={need} />
      </div>
      <h1 className="h1">{title}</h1>
    </div>
  );
}

/**
 * Frame for one Insights screen: heading, car and period picker, and the loading, empty and
 * not-yet-built states, so each page only describes what it shows.
 */
export function InsightPage({
  title,
  need = 'any',
  back,
  skeleton,
  layout,
  tracked,
  children,
}: {
  title: string;
  /** The page is built from recorded drives or battery readings, so a car known only from Tesla's bills has nothing for it. */
  tracked?: boolean;
  /** A named desktop arrangement for the body; see insights.css. */
  layout?: 'trip';
  need?: Need;
  back?: { to: string; label: string };
  skeleton?: ReactNode;
  children: (ctx: Ctx) => ReactNode;
}) {
  const scope = useScope(need);
  const { fmt, tz } = useData();
  const { vehicle, stats, life, year } = scope;
  let body: ReactNode;
  if (scope.vehiclesLoading || (vehicle && (stats.loading || year === null))) {
    body = skeleton ?? (
      <div className="col" style={{ gap: 16 }} aria-busy="true" aria-label="Loading">
        <Sk h={72} r={10} />
        <Sk h={190} r={14} />
        <Sk h={150} r={14} />
      </div>
    );
  } else if (!vehicle) {
    body = <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>;
  } else if (!stats.data) {
    body = <NotBuilt vehicle={vehicle} year={year} error={stats.error} />;
  } else if (tracked && isBare(vehicle, stats.data)) {
    body = <Untracked vehicle={vehicle} what={title.toLowerCase()} to={scope.link('/insights/charging')} />;
  } else {
    body = children({ vehicle, vin: vehicle.vin, stats: stats.data, life: life.data, year: year as Period, years: scope.years, link: scope.link, fmt, tz, scope });
  }
  return (
    <div className="page fade">
      <InsightHead title={title} scope={scope} need={need} back={back} />
      {/* `display: contents` on a phone; from 700 px its panels flow into two columns. */}
      <div className={layout ? `ins ${layout}` : 'ins'}>{body}</div>
      {stats.data && vehicle && <BuiltNote stats={stats.data} />}
    </div>
  );
}

/** A car known only from Tesla's bills: Supercharger sessions, and no drives or battery readings. */
export const isBare = (vehicle: Vehicle | null | undefined, stats?: StatsDoc | null): boolean => !!vehicle?.historyOnly && !(stats?.totals?.driveCount ?? 0);

/** What a page built from drives shows for a car that was never tracked. */
export function Untracked({ vehicle, what, to }: { vehicle: Vehicle; what: string; to?: string }) {
  return (
    <Empty
      title={`No ${what} for this car`}
      action={
        to ? (
          <Link className="btn small" to={to}>
            See its charging habits <Icon name="right" size={18} />
          </Link>
        ) : undefined
      }
    >
      {HISTORY_ONLY}. {vehicle.name} was never tracked, so there are no drives or battery readings to work this out from.
    </Empty>
  );
}

export function NotBuilt({ vehicle, year, error }: { vehicle: Vehicle; year: Period | null; error?: boolean }) {
  if (error) return <Empty title="Couldn't load this">Check your connection and try again.</Empty>;
  if (vehicle.historyOnly)
    return (
      <Empty title="Nothing to work out">
        {HISTORY_ONLY}. {vehicle.name} was never tracked, so there are no drives, battery readings or efficiency figures to build insights from. Its sessions and costs are under Charging.
      </Empty>
    );
  return (
    <Empty title={typeof year === 'number' ? `Nothing worked out for ${year}` : 'Not worked out yet'}>
      Insights are rebuilt every night from {vehicle.name}'s drives and charges. {typeof year === 'number' ? 'There is no summary for that year.' : 'The first set has not been built yet, so check back tomorrow.'}
    </Empty>
  );
}

/** Small print at the foot of a page: when the figures were built and from how much. */
export function BuiltNote({ stats }: { stats: StatsDoc }) {
  const { tz } = useData();
  const at = toDate(stats.computedAt);
  const t = stats.totals ?? {};
  const bits = [t.driveCount ? `${int(t.driveCount)} drives` : null, t.chargeCount ? `${int(t.chargeCount)} charges` : null].filter(Boolean);
  if (!at && !bits.length) return null;
  return (
    <p className="sub" style={{ lineHeight: 1.45, marginTop: 'auto', paddingTop: 8 }}>
      {at ? `Worked out ${dateShort(at, tz)}` : 'Worked out'}
      {bits.length ? ` from ${bits.join(' and ')}` : ''}. Rebuilt every night.
    </p>
  );
}

/* ---------- "How this is worked out" ---------- */

export interface HowProps {
  id: ExplainId;
  /** How many samples the figure rests on. */
  n?: number;
  /** What the samples are: "drives", "charges", "parked stretches". */
  unit?: string;
  /** Extra facts for this car, e.g. "Rated efficiency: 395 Wh per rated mile". */
  facts?: (string | null | undefined | false)[];
  label?: string;
}

export function How({ id, n, unit = 'samples', facts, label = 'How this is worked out' }: HowProps) {
  const [open, setOpen] = useState(false);
  const e = EXPLAIN[id];
  const extra = (facts ?? []).filter(Boolean) as string[];
  return (
    <>
      <button type="button" className="how" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <Icon name="info" size={16} />
        <span>{label}</span>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title={e.title}>
        <p style={{ lineHeight: 1.5 }}>{e.how}</p>
        <div className="col" style={{ gap: 8 }}>
          <div className="k">What goes in</div>
          <ul className="howlist">
            {e.inputs.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </div>
        {(n !== undefined || extra.length > 0) && (
          <div className="col" style={{ gap: 8 }}>
            <div className="k">For this figure</div>
            <ul className="howlist">
              {n !== undefined && (
                <li style={{ color: 'var(--text)' }}>
                  Based on {int(n)} {unit}
                  {n < 5 ? '. That is very few, so treat it as a rough guide.' : ''}
                </li>
              )}
              {extra.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        )}
        {e.caveat && (
          <p className="sub" style={{ lineHeight: 1.5 }}>
            {e.caveat}
          </p>
        )}
      </Sheet>
    </>
  );
}

/** The line every page can add about this car's rated efficiency. */
export function kFact(stats: StatsDoc | null | undefined): string | null {
  if (!stats?.k) return null;
  return `Rated efficiency used: ${int(stats.k)} Wh per rated mile${stats.kSource === 'default' ? ' (a standard figure for the model: too few charges to derive it)' : " (derived from this car's charges)"}`;
}

/* ---------- Building blocks ---------- */

export function Panel({ k, note, how, children, gap = 12, tone, wide }: { k: string; note?: ReactNode; how?: HowProps; children: ReactNode; gap?: number; tone?: string; /** Keeps the full width where panels pair up. */ wide?: boolean }) {
  return (
    <section className={wide ? 'card col wide' : 'card col'} style={{ gap }} aria-label={k}>
      <div className="between baseline">
        <h2 className="k" style={tone ? { color: tone } : undefined}>
          {k}
        </h2>
        {note !== undefined && (
          <span className="sub" style={{ textAlign: 'right' }}>
            {note}
          </span>
        )}
      </div>
      {children}
      {how && <How {...how} />}
    </section>
  );
}

/**
 * A page's headline figure, with an optional second figure on the right. It sits near the top of the
 * page, so it carries `clear-rail` to keep the right-hand figure out from under the Duo status rail.
 */
/** A whole number written with thousands separators counts up once; anything else is shown as it is. */
function Figure({ value, id }: { value: ReactNode; id: string }) {
  if (typeof value === 'string' && /^\d{1,3}(,\d{3})*$|^\d+$/.test(value)) return <Count value={Number(value.replace(/,/g, ''))} id={id} />;
  return <>{value}</>;
}

export function Headline({ value, unit, label, right, color }: { value: ReactNode; unit?: string; label: ReactNode; right?: { value: ReactNode; label: string; color?: string }; color?: string }) {
  const { pathname } = useLocation();
  return (
    <div className="between clear-rail" style={{ alignItems: 'flex-end' }}>
      <div style={{ minWidth: 0 }}>
        <div className="big" style={{ color }}>
          <Figure value={value} id={`${pathname}|${unit ?? ''}`} />
          {unit && <small> {unit}</small>}
        </div>
        <div className="sub" style={{ paddingTop: 6 }}>
          {label}
        </div>
      </div>
      {right && (
        <div style={{ textAlign: 'right', flex: 'none' }}>
          <div className="n" style={{ fontSize: 24, color: right.color }}>
            {right.value}
          </div>
          <div className="sub">{right.label}</div>
        </div>
      )}
    </div>
  );
}

export type Tone = 'lime' | 'blue' | 'amber' | 'plain';

/** The tinted square icon that leads a list row (`.ricon`); shared with the Charging and Drives lists. */
export function RowIcon({ icon, tone = 'plain', small }: { icon: IconName; tone?: Tone; small?: boolean }) {
  return (
    <span className={`ricon ${tone}${small ? ' sm' : ''}`} aria-hidden="true">
      <Icon name={icon} size={small ? 16 : 18} />
    </span>
  );
}

export function Tag({ children, tone }: { children: ReactNode; tone?: 'amber' | 'lime' | 'blue' }) {
  return <span className={`tag${tone ? ` ${tone}` : ''}`}>{children}</span>;
}

/** A from-to battery bar, as on the Charging list. */
export function SocBar({ from, to, color = 'var(--lime)' }: { from: number; to: number; color?: string }) {
  const a = Math.max(0, Math.min(100, from));
  const b = Math.max(0, Math.min(100, to));
  return (
    <span className="socbar" aria-hidden="true">
      <i style={{ left: `${Math.min(a, b)}%`, width: `${Math.max(3, Math.abs(b - a))}%`, background: color }} />
    </span>
  );
}

export function KV({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="kv">
      <span className="muted">{k}</span>
      <span>{children}</span>
    </div>
  );
}

/** "about 12,400": for projections and anything scaled up from partial data. */
export const about = (text: string): string => `about ${text}`;

/** Rounds to two significant figures, so an estimate does not pretend to more precision than it has. */
export function round2(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(Math.abs(n))) - 1);
  return Math.round(n / p) * p;
}

/** Share of energy whose cost is known, 0 to 100, or null when there is no energy. */
export function costCoverage(t: StatsDoc['totals']): number | null {
  const kwh = t?.energyAddedKwh ?? 0;
  if (!(kwh > 0)) return null;
  return Math.max(0, Math.min(100, ((t?.costKnownKwh ?? 0) / kwh) * 100));
}

/** "Cost is known for 82% of the energy." Null when it is all known. */
export function coverageNote(t: StatsDoc['totals']): string | null {
  const c = costCoverage(t);
  if (c === null || c >= 99.5) return null;
  if (c <= 0) return 'No cost was recorded for any of this energy.';
  return `Cost is known for ${Math.round(c)}% of the energy; the rest has no price recorded.`;
}
