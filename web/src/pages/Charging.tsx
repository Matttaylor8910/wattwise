import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Bars } from '../components/charts';
import { Empty, FilterButton, ListSkeleton, Sk, Switch, useYear } from '../components/ui';
import { int, money, moneyRound, one } from '../lib/format';
import { useInView, useMonthly, usePaged } from '../lib/hooks';
import { gapNote, inYear, slots, sum } from '../lib/stats';
import { dateShort, duration, monthKey } from '../lib/time';
import type { Charge } from '../lib/types';
import { useData } from '../state/data';

/** Sessions under this are top-ups while plugged in; they are folded out of the list by default. */
const TOP_UP_KWH = 1;

export const typeLabel = (c: Charge): string => (c.type === 'dc' ? 'Fast' : 'AC');

export default function Charging() {
  const { vehicle, vehiclesLoading, fmt, tz } = useData();
  const vin = vehicle?.vin;
  const { months, years, loading: monthsLoading } = useMonthly(vin);
  const year = useYear(years, monthsLoading);
  const paged = usePaged<Charge>(vin, 'charges', year, tz);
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
          <div className="between" style={{ alignItems: 'flex-end' }}>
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
          {shown.map((c) => (
            <Link className="row" key={c.id} to={`/charging/${vehicle.vin}/${c.id}`}>
              <span style={{ minWidth: 0 }}>
                <span className="t trunc">
                  {dateShort(c.startAt.toDate(), tz, now)}
                  {c.place && <span className="muted" style={{ fontWeight: 400 }}>{`  ${c.place}`}</span>}
                </span>
                <span className="sub">
                  {typeLabel(c)}, {one(c.energyAddedKwh)} kWh{c.durationS ? ` in ${duration(c.durationS)}` : ''}
                </span>
              </span>
              <span style={{ textAlign: 'right', flex: 'none' }}>
                {/* No recorded cost is not the same as free: show the energy instead of $0. */}
                <span className="n v">{c.cost !== undefined && c.cost > 0 ? money(c.cost) : `${one(c.energyAddedKwh)} kWh`}</span>
                {c.startBattery !== undefined && c.endBattery !== undefined && (
                  <span className="sub">
                    {Math.round(c.startBattery)} to {Math.round(c.endBattery)}%
                  </span>
                )}
              </span>
            </Link>
          ))}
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
