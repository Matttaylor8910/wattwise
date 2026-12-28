import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, NavLink } from 'react-router';
import { Bars } from '../components/charts';
import { Icon, type IconName } from '../components/icons';
import { Empty, FilterButton, ListSkeleton, Sk, Switch, useYear } from '../components/ui';
import { int, money, moneyRound, one } from '../lib/format';
import { useCollection, useInView, useMonthly, usePaged } from '../lib/hooks';
import { gapNote, inYear, slots, sum } from '../lib/stats';
import { clock, dayKey, dayLabel, duration, monthKey } from '../lib/time';
import type { Charge, Place } from '../lib/types';
import { useData } from '../state/data';

/** Sessions under this are top-ups while plugged in; they are folded out of the list by default. */
const TOP_UP_KWH = 1;

export const typeLabel = (c: Charge): string => (c.type === 'dc' ? 'Fast' : 'AC');

/** Where a session happened, as an icon: a Supercharger stall, home, another fast charger, or a plug somewhere else. */
export function chargeIcon(c: Charge, homes: Set<string>): IconName {
  if (c.type === 'dc') return c.source === 'tesla' || /tesla|supercharger/i.test(`${c.fastChargerType ?? ''} ${c.place ?? ''}`) ? 'supercharger' : 'bolt';
  return c.place && homes.has(c.place) ? 'home' : 'plug';
}

export default function Charging() {
  const { vehicle, vehiclesLoading, fmt, tz } = useData();
  const vin = vehicle?.vin;
  const { months, years, loading: monthsLoading } = useMonthly(vin);
  const year = useYear(years, monthsLoading);
  const paged = usePaged<Charge>(vin, 'charges', year, tz);
  const places = useCollection<Place>('places');
  const homes = useMemo(() => new Set(places.items.filter((p) => p.isHome).map((p) => p.name)), [places.items]);
  const sentinel = useInView(paged.loadMore, paged.more && !paged.loading);
  const now = new Date();
  const thisMonth = monthKey(now, tz);

  const [topUps, setTopUps] = useState(false);
  const isTopUp = (c: Charge) => (c.energyAddedKwh ?? 0) < TOP_UP_KWH;
  const hiddenCount = useMemo(() => paged.items.filter(isTopUp).length, [paged.items]);
  const shown = topUps ? paged.items : paged.items.filter((c) => !isTopUp(c));
  // A page of nothing but top-ups shows no rows: keep going until there is something to see.
  const { more, loading: pageLoading, loadMore } = paged;
  useEffect(() => {
    if (!topUps && more && !pageLoading && shown.length < 8) loadMore();
  }, [topUps, more, pageLoading, shown.length, loadMore]);

  const total = useMemo(() => sum(inYear(months, year)), [months, year]);
  const hasCost = total.cost > 0;

  const chart = useMemo(() => {
    if (year === null) return null;
    const all = slots(months, year, thisMonth);
    const bars = all.map((s) => {
      const t = sum(s.months);
      const value = hasCost ? t.cost : t.energyAddedKwh;
      return { key: s.key, label: s.label, value, highlight: false, title: s.months.length ? `${s.name}: ${hasCost ? money(t.cost) : `${int(t.energyAddedKwh)} kWh`}` : `${s.name}: no data` };
    });
    const peak = bars.reduce<(typeof bars)[number] | null>((a, b) => (b.value > (a?.value ?? 0) ? b : a), null);
    const peakSlot = peak ? all.find((s) => s.key === peak.key) : null;
    return {
      bars,
      peak: peak && peakSlot ? `Peak ${hasCost ? moneyRound(peak.value) : `${int(peak.value)} kWh`} in ${peakSlot.name}` : '',
      gap: gapNote(all, (s) => sum(s.months).chargeCount > 0),
    };
  }, [months, year, thisMonth, hasCost]);

  const splitTotal = total.ac.kwh + total.dc.kwh;
  const acShare = splitTotal > 0 ? (total.ac.kwh / splitTotal) * 100 : 0;
  const loadingTop = vehiclesLoading || monthsLoading;
  const span = year === 'all' ? 'all time' : String(year ?? '');

  return (
    <div className="page fade">
      <div className="between">
        <h1 className="h1">Charging</h1>
        <FilterButton />
      </div>

      {loadingTop ? (
        <>
          <Sk h={80} r={10} />
          <Sk h={64} r={10} />
          <Sk h={170} r={14} />
        </>
      ) : !vehicle ? (
        <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>
      ) : total.chargeCount === 0 ? null : (
        <>
          <div className="between clear-rail" style={{ alignItems: 'flex-end' }}>
            <div style={{ minWidth: 0 }}>
              <div className="n" style={{ fontSize: hasCost && total.cost >= 10000 ? 46 : 56, lineHeight: 1, letterSpacing: '-0.03em' }}>
                {hasCost ? (
                  money(total.cost)
                ) : (
                  <>
                    {int(total.energyAddedKwh)}
                    <span style={{ fontSize: 24, color: 'var(--muted)', letterSpacing: 0 }}> kWh</span>
                  </>
                )}
              </div>
              <div className="sub" style={{ paddingTop: 6 }}>
                {hasCost ? `${int(total.energyAddedKwh)} kWh over ${int(total.chargeCount)} ${total.chargeCount === 1 ? 'session' : 'sessions'}` : `over ${int(total.chargeCount)} ${total.chargeCount === 1 ? 'session' : 'sessions'}`}
                {hiddenCount > 0 ? ', top-ups included' : ''}
              </div>
              {!hasCost && (
                <div className="sub" style={{ paddingTop: 6 }}>
                  No cost was recorded.{' '}
                  <Link to="/settings#places" style={{ color: 'var(--lime)', textDecoration: 'underline', textUnderlineOffset: 3 }}>
                    Set a home rate in Settings
                  </Link>
                </div>
              )}
            </div>
            {hasCost && total.distanceMi > 0 && (
              <div style={{ textAlign: 'right', flex: 'none' }}>
                <div className="n" style={{ fontSize: 24 }}>
                  {fmt.centsPer(total.cost, total.distanceMi)}
                </div>
                <div className="sub">per {fmt.km ? 'km' : 'mile'}</div>
              </div>
            )}
          </div>

          {splitTotal > 0 && (
            <div className="col" style={{ gap: 10 }}>
              <div
                role="img"
                aria-label={`${Math.round(acShare)}% of energy from AC charging, ${Math.round(100 - acShare)}% from fast charging`}
                style={{ display: 'flex', gap: 3, height: 10 }}
              >
                {total.ac.kwh > 0 && <div style={{ width: `${acShare}%`, minWidth: 6, background: 'var(--blue)', borderRadius: 5 }} />}
                {total.dc.kwh > 0 && <div style={{ flex: 1, minWidth: 6, background: 'var(--lime)', borderRadius: 5 }} />}
              </div>
              {(
                [
                  ['AC', total.ac, 'var(--blue)'],
                  ['Fast', total.dc, 'var(--lime)'],
                ] as const
              ).map(([name, part, color]) => (
                <div className="between" key={name} style={{ fontSize: 13 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ width: 8, height: 8, borderRadius: 4, background: color }} />
                    {name}, {int(part.count)} {part.count === 1 ? 'session' : 'sessions'}
                  </span>
                  <span className="sub">
                    {int(part.kwh)} kWh{part.cost > 0 ? `, ${money(part.cost)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {chart && chart.bars.length > 1 && (
            <div className="card col" style={{ gap: 12 }}>
              <div className="between baseline">
                <span className="k">
                  {hasCost ? 'Cost' : 'Energy'} by {year === 'all' ? 'year' : 'month'}
                </span>
                <span className="sub">{chart.peak}</span>
              </div>
              <Bars bars={chart.bars} height={84} color="var(--blue)" label={`${hasCost ? 'Charging cost' : 'Energy charged'} ${year === 'all' ? 'each year' : `each month of ${year}`}`} />
              {chart.gap && <div className="sub">{chart.gap}</div>}
            </div>
          )}
        </>
      )}

      {vehicle && !loadingTop && total.chargeCount > 0 && (
        <Link to={`/insights/charging?v=${encodeURIComponent(vehicle.vin)}${typeof year === 'number' ? `&y=${year}` : ''}`} className="card between">
          <span style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <span className="ricon ac" aria-hidden="true">
              <Icon name="insights" size={18} />
            </span>
            <span style={{ minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 15, fontWeight: 500 }}>Charging habits</span>
              <span className="sub trunc" style={{ display: 'block' }}>
                Charging curve, battery levels, places and cost per kWh
              </span>
            </span>
          </span>
          <Icon name="right" color="var(--muted)" />
        </Link>
      )}

      {vehicle && (
        <div className="col">
          {paged.items.length > 0 && (
            <div className="between" style={{ paddingBottom: 8, minHeight: 44 }}>
              <h2 className="k">Sessions, {span}</h2>
              {hiddenCount > 0 && (
                <span className="sub" style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  Show top-ups
                  <Switch checked={topUps} onChange={setTopUps} label="Show top-ups under 1 kWh" />
                </span>
              )}
            </div>
          )}
          {shown.map((c, i) => {
            const at = c.startAt.toDate();
            const day = dayKey(at, tz);
            const newDay = i === 0 || dayKey(shown[i - 1].startAt.toDate(), tz) !== day;
            const dc = c.type === 'dc';
            const tone = dc ? 'var(--lime)' : 'var(--blue)';
            const from = c.startBattery !== undefined ? Math.max(0, Math.min(100, c.startBattery)) : undefined;
            const to = c.endBattery !== undefined ? Math.max(0, Math.min(100, c.endBattery)) : undefined;
            // Peak power when the car reported it, otherwise the session average.
            const avgKw = c.durationS && c.durationS > 0 && c.energyAddedKwh ? c.energyAddedKwh / (c.durationS / 3600) : undefined;
            const power = c.maxPowerKw && c.maxPowerKw > 0 ? `peak ${int(c.maxPowerKw)} kW` : avgKw && avgKw >= 1 ? `${int(avgKw)} kW average` : null;
            const hasCost = c.cost !== undefined && c.cost > 0;
            return (
              <Fragment key={c.id}>
                {newDay && (
                  <h3 className="daysep k">{dayLabel(day, tz, now)}</h3>
                )}
                <NavLink viewTransition className={({ isActive }) => (isActive ? 'row on' : 'row')} to={`/charging/${vehicle.vin}/${c.id}`}>
                  <span className={dc ? 'ricon dc' : 'ricon ac'} aria-hidden="true">
                    <Icon name={chargeIcon(c, homes)} size={18} />
                  </span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc">
                      {clock(at, tz)}
                      {c.place && <span className="muted" style={{ fontWeight: 400 }}>{`  ${c.place}`}</span>}
                    </span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {[typeLabel(c), c.durationS ? duration(c.durationS) : null, power, hasCost ? `${one(c.energyAddedKwh)} kWh` : null].filter(Boolean).join(', ')}
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    {/* No recorded cost is not the same as free: show the energy instead of $0. */}
                    <span className="n v">{hasCost ? money(c.cost) : `${one(c.energyAddedKwh)} kWh`}</span>
                    {from !== undefined && to !== undefined && (
                      <span className="sub soc">
                        <span className="socbar" aria-hidden="true">
                          <i style={{ left: `${Math.min(Math.min(from, to), 92)}%`, width: `${Math.max(8, Math.abs(to - from))}%`, background: tone }} />
                        </span>
                        {Math.round(from)} to {Math.round(to)}%
                      </span>
                    )}
                  </span>
                </NavLink>
              </Fragment>
            );
          })}
          {paged.loading && <ListSkeleton rows={shown.length ? 3 : 6} />}
          {!paged.loading && !paged.more && hiddenCount > 0 && !topUps && (
            <p className="sub" style={{ padding: '14px 0 0', borderTop: '1px solid var(--line)' }}>
              {hiddenCount} {hiddenCount === 1 ? 'top-up' : 'top-ups'} under 1 kWh {hiddenCount === 1 ? 'is' : 'are'} hidden.
            </p>
          )}
          {!paged.loading && !paged.error && !paged.items.length && !loadingTop && (
            <Empty title="No charging here">{year === 'all' || year === null ? `No charging sessions have been recorded for ${vehicle.name} yet.` : `${vehicle.name} has no charging sessions recorded in ${year}.`}</Empty>
          )}
          {paged.error && (
            <Empty
              title="Couldn't load sessions"
              action={
                <button className="btn" onClick={paged.loadMore}>
                  Try again
                </button>
              }
            >
              Check your connection.
            </Empty>
          )}
          {paged.more && !paged.loading && (
            <button ref={sentinel} className="btn block" style={{ marginTop: 16 }} onClick={paged.loadMore}>
              Load more
            </button>
          )}
        </div>
      )}
    </div>
  );
}
