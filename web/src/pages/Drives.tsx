import { useMemo } from 'react';
import { Link } from 'react-router';
import { Bars } from '../components/charts';
import { Empty, FilterButton, ListSkeleton, Sk, Stat, useYear } from '../components/ui';
import { int, placeLine } from '../lib/format';
import { useInView, useMonthly, usePaged } from '../lib/hooks';
import { gapNote, inYear, slots, sum } from '../lib/stats';
import { clock, dayFull, dayKey, dayLabel, duration, monthKey } from '../lib/time';
import type { Drive } from '../lib/types';
import { useData } from '../state/data';

export function effColor(pct: number | undefined): string | undefined {
  if (pct === undefined) return undefined;
  return pct < 70 ? 'var(--amber)' : undefined;
}

export default function Drives() {
  const { vehicle, vehiclesLoading, fmt, tz } = useData();
  const vin = vehicle?.vin;
  const { months, years, loading: monthsLoading } = useMonthly(vin);
  const year = useYear(years, monthsLoading);
  const paged = usePaged<Drive>(vin, 'drives', year, tz);
  const sentinel = useInView(paged.loadMore, paged.more && !paged.loading);
  const now = new Date();
  const thisMonth = monthKey(now, tz);

  const total = useMemo(() => sum(inYear(months, year)), [months, year]);
  const chart = useMemo(() => {
    if (year === null) return null;
    const all = slots(months, year, thisMonth);
    const bars = all.map((s) => {
      const mi = sum(s.months).distanceMi;
      return { key: s.key, label: s.label, value: fmt.conv(mi), highlight: s.current, title: s.months.length ? `${s.name}: ${fmt.dist(mi)} ${fmt.dU}` : `${s.name}: no data` };
    });
    const peak = bars.reduce<(typeof bars)[number] | null>((a, b) => (b.value > (a?.value ?? 0) ? b : a), null);
    const peakSlot = peak ? all.find((s) => s.key === peak.key) : null;
    return { bars, peak: peak && peakSlot ? `Peak ${int(peak.value)} in ${peakSlot.name}` : '', gap: gapNote(all, (s) => sum(s.months).driveCount > 0) };
  }, [months, year, thisMonth, fmt]);

  const groups = useMemo(() => {
    const out: { day: string; drives: Drive[]; mi: number }[] = [];
    for (const d of paged.items) {
      const day = d.day ?? dayKey(d.startAt.toDate(), tz);
      let g = out[out.length - 1];
      if (!g || g.day !== day) out.push((g = { day, drives: [], mi: 0 }));
      g.drives.push(d);
      g.mi += d.distanceMi ?? 0;
    }
    return out;
  }, [paged.items, tz]);

  const loadingTop = vehiclesLoading || monthsLoading;

  return (
    <div className="page fade">
      <div className="between">
        <h1 className="h1">Drives</h1>
        <FilterButton />
      </div>

      {loadingTop ? (
        <>
          <Sk h={46} r={10} />
          <Sk h={170} r={14} />
        </>
      ) : !vehicle ? (
        <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>
      ) : (
        <>
          <div className="grid3">
            <Stat value={fmt.dist(total.distanceMi)} label={fmt.km ? 'kilometres' : 'miles'} />
            <Stat value={int(total.driveCount)} label="drives" />
            <Stat value={total.driveCount ? fmt.dist1(total.distanceMi / total.driveCount) : '--'} label={`${fmt.dU} per drive`} />
          </div>
          {chart && chart.bars.length > 1 && (
            <div className="card col" style={{ gap: 12 }}>
              <div className="between baseline">
                <span className="k">{year === 'all' ? `${fmt.km ? 'Kilometres' : 'Miles'} by year` : `${fmt.km ? 'Kilometres' : 'Miles'} by month`}</span>
                <span className="sub">{chart.peak}</span>
              </div>
              <Bars bars={chart.bars} label={`Distance driven ${year === 'all' ? 'each year' : `each month of ${year}`}`} />
              {chart.gap && <div className="sub">{chart.gap}</div>}
            </div>
          )}
        </>
      )}

      {vehicle && (
        <div className="col">
          {groups.map((g, gi) => {
            const partial = gi === groups.length - 1 && paged.more;
            const label = dayLabel(g.day, tz, now);
            return (
              <section key={g.day} aria-label={label}>
                <div className="between" style={{ padding: gi === 0 ? '0 0 8px' : '14px 0 8px', borderTop: gi === 0 ? 0 : '1px solid var(--line)' }}>
                  <h2 className="k">{label}</h2>
                  <span className="sub">
                    {label === 'Yesterday'
                      ? dayFull(g.day)
                      : partial
                        ? ''
                        : `${g.drives.length} ${g.drives.length === 1 ? 'drive' : 'drives'}${g.mi > 0 ? `, ${fmt.dist1(g.mi)} ${fmt.dU}` : ''}`}
                  </span>
                </div>
                {g.drives.map((d) => (
                  <DriveRow key={d.id} d={d} vin={vehicle.vin} />
                ))}
              </section>
            );
          })}
          {paged.loading && <ListSkeleton rows={groups.length ? 3 : 6} />}
          {!paged.loading && !paged.error && !groups.length && !loadingTop && (
            <Empty title="No drives here">{year === 'all' || year === null ? `Nothing has been recorded for ${vehicle.name} yet.` : `${vehicle.name} has no drives recorded in ${year}.`}</Empty>
          )}
          {paged.error && (
            <Empty
              title="Couldn't load drives"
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

function DriveRow({ d, vin }: { d: Drive; vin: string }) {
  const { fmt, tz } = useData();
  const place = placeLine(d.startPlace, d.endPlace);
  const bits = [duration(d.durationS)];
  if (d.efficiencyPct !== undefined) bits.push(`${Math.round(d.efficiencyPct)}% efficiency`);
  return (
    <Link className="row" to={`/drives/${vin}/${d.id}`}>
      <span style={{ minWidth: 0 }}>
        <span className="t trunc">
          {clock(d.startAt.toDate(), tz)}
          {place && <span className="muted" style={{ fontWeight: 400 }}>{`  ${place}`}</span>}
        </span>
        <span className="sub">{bits.filter(Boolean).join(', ')}</span>
      </span>
      <span style={{ textAlign: 'right', flex: 'none' }}>
        {(d.distanceMi ?? 0) > 0 ? (
          <span className="n v">{fmt.trip(d.distanceMi)}</span>
        ) : (
          <span className="v muted" style={{ fontSize: 14 }}>
            {fmt.trip(d.distanceMi ?? 0)}
          </span>
        )}
        {d.startBattery !== undefined && d.endBattery !== undefined && (
          <span className="sub">
            {Math.round(d.startBattery)} to {Math.round(d.endBattery)}%
          </span>
        )}
      </span>
    </Link>
  );
}
