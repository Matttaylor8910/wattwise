import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ColumnKey, Columns, HeatKey, RGB, YearMonths, type Col } from '../../components/insightCharts';
import { Headline, InsightPage, KV, Panel, isBare, type Ctx } from '../../components/insights';
import { HISTORY_ONLY } from '../../lib/layout';
import { Icon } from '../../components/icons';
import { Empty, Segmented } from '../../components/ui';
import { int, money, moneyRound, one } from '../../lib/format';
import { arr, type CalendarDay } from '../../lib/statsTypes';
import { addDays, dayFull, dayKey, dayShort, duration, monthShort } from '../../lib/time';

type Metric = 'mi' | 'kwh' | 'cost' | 'time';

function Body({ stats, fmt, tz, year, vehicle }: Ctx) {
  // Known only from Tesla's bills: the calendar is the days it charged.
  const bare = isBare(vehicle, stats);
  const [metric, setMetric] = useState<Metric>(bare ? 'kwh' : 'mi');
  const [picked, setPicked] = useState<string | null>(null);
  const yr = year as number;
  const cal = stats.calendar ?? {};
  const days = Object.keys(cal).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const today = dayKey(new Date(), tz);
  const current = today.startsWith(String(yr));
  const hasCost = days.some((d) => (cal[d]?.cost ?? 0) > 0);
  const hasKwh = days.some((d) => (cal[d]?.kwh ?? 0) > 0);
  const hasTime = days.some((d) => (cal[d]?.s ?? 0) > 0);
  const m: Metric = (metric === 'cost' && !hasCost) || (metric === 'kwh' && !hasKwh) || (metric === 'time' && !hasTime) ? 'mi' : bare && metric === 'mi' && hasKwh ? 'kwh' : metric;
  const rgb = m === 'kwh' || m === 'cost' ? RGB.blue : RGB.lime;
  const color = m === 'kwh' || m === 'cost' ? 'var(--blue)' : 'var(--lime)';

  const pick = (d: CalendarDay | undefined): number | undefined => {
    if (!d) return undefined;
    const v = m === 'mi' ? d.mi : m === 'kwh' ? d.kwh : m === 'cost' ? d.cost : d.s;
    return v !== undefined && v > 0 ? v : undefined;
  };
  const values = useMemo(() => Object.fromEntries(days.map((d) => [d, pick(cal[d])])), [cal, m]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = stats.totals ?? {};
  const driven = t.daysDriven ?? days.filter((d) => (cal[d]?.n ?? 0) > 0).length;
  const charged = days.filter((d) => (cal[d]?.kwh ?? 0) > 0).length;
  const busiest = stats.records?.mostMilesInDay;

  const weeks = useMemo(() => {
    const src = arr(stats.byWeek).filter((w) => w.week && /^\d{4}-\d{2}-\d{2}$/.test(w.week));
    if (!src.length) return null;
    const by = new Map(src.map((w) => [w.week!, w]));
    const keys = [...by.keys()].sort();
    const cols: Col[] = [];
    let lastMonth = '';
    for (let k = keys[0], guard = 0; k <= keys[keys.length - 1] && guard < 60; k = addDays(k, 7), guard++) {
      const w = by.get(k);
      const raw = !w ? null : m === 'mi' ? w.mi : m === 'kwh' ? w.kwh : m === 'cost' ? w.cost : w.drives;
      const value = raw === undefined || raw === null ? null : m === 'mi' ? fmt.conv(raw) : raw;
      const month = k.slice(5, 7);
      const label = month !== lastMonth && Number(k.slice(8)) <= 7 ? monthShort(Number(month))[0] : '';
      lastMonth = month;
      const what = value === null ? 'no data' : m === 'mi' ? `${fmt.dist(raw!)} ${fmt.dU}` : m === 'kwh' ? `${int(raw!)} kWh` : m === 'cost' ? moneyRound(raw!) : `${int(raw!)} ${raw === 1 ? 'drive' : 'drives'}`;
      cols.push({ key: k, label, value, title: `Week of ${dayShort(k)}: ${what}` });
    }
    const top = cols.reduce<Col | null>((a, c) => ((c.value ?? 0) > (a?.value ?? 0) ? c : a), null);
    return { cols, top };
  }, [stats.byWeek, m, fmt]);

  if (!days.length && !weeks) {
    return <Empty title={`No days recorded in ${yr}`}>The calendar fills in from drives and charges, a day at a time.</Empty>;
  }

  const options: { value: Metric; label: string }[] = [
    ...(bare ? [] : [{ value: 'mi' as const, label: fmt.km ? 'Km' : 'Miles' }]),
    ...(hasKwh ? [{ value: 'kwh' as const, label: 'kWh' }] : []),
    ...(hasCost ? [{ value: 'cost' as const, label: 'Cost' }] : []),
    ...(hasTime ? [{ value: 'time' as const, label: 'Time' }] : []),
  ];
  const sel = picked ? cal[picked] : undefined;
  const selEmpty = !sel || (!(sel.n ?? 0) && !(sel.mi ?? 0) && !(sel.kwh ?? 0));
  const metricName = m === 'mi' ? (fmt.km ? 'kilometers' : 'miles') : m === 'kwh' ? 'energy charged' : m === 'cost' ? 'charging cost' : 'time driving';

  return (
    <>
      <Headline
        value={int(bare ? charged : driven)}
        unit={bare ? (charged === 1 ? 'day charged' : 'days charged') : driven === 1 ? 'day driven' : 'days driven'}
        label={bare ? `at Superchargers in ${yr}. ${HISTORY_ONLY}.` : t.daysCovered ? `of ${int(t.daysCovered)} days on record in ${yr}` : `in ${yr}`}
        right={busiest?.value !== undefined ? { value: `${fmt.dist(busiest.value)} ${fmt.dU}`, label: busiest.day ? `busiest, ${dayShort(busiest.day)}` : 'busiest day' } : undefined}
      />

      {options.length > 1 && (
        <div style={{ overflowX: 'auto', margin: '0 -2px', padding: 2 }}>
          <Segmented label="What the calendar shows" value={m} options={options} onChange={setMetric} />
        </div>
      )}

      {days.length > 0 && (
        <Panel wide k={`${yr}, by day`} note={picked ? undefined : 'tap a day'} how={{ id: 'calendar', n: days.length, unit: 'days with something recorded' }}>
          <YearMonths year={yr} values={values} rgb={rgb} selected={picked} onSelect={(d) => setPicked((p) => (p === d ? null : d))} lastDay={current ? today : undefined} label={`${metricName} on each day of ${yr}`} />
          <HeatKey rgb={rgb} />
        </Panel>
      )}

      {picked && (
        <section className="card col" style={{ gap: 12 }} aria-live="polite" aria-label={dayFull(picked, true)}>
          <div className="between">
            <h2 className="n" style={{ fontSize: 18 }}>
              {dayFull(picked, true)}
            </h2>
            <button className="iconbtn" style={{ margin: '-10px -10px -10px 0' }} aria-label="Close day" onClick={() => setPicked(null)}>
              <Icon name="close" size={18} />
            </button>
          </div>
          {selEmpty ? (
            <p className="sub">Nothing recorded on this day.</p>
          ) : (
            <>
              <div>
                {!bare && <KV k={fmt.km ? 'Kilometers' : 'Miles'}>{(sel!.n ?? 0) > 0 ? <span className="n">{fmt.trip(sel!.mi ?? 0)}</span> : <span className="muted">no drives</span>}</KV>}
                {(sel!.n ?? 0) > 0 && (
                  <KV k="Drives">
                    <span className="n">{int(sel!.n)}</span>
                  </KV>
                )}
                {(sel!.s ?? 0) > 0 && (
                  <KV k="Time driving">
                    <span className="n">{duration(sel!.s)}</span>
                  </KV>
                )}
                <KV k="Charged">{(sel!.kwh ?? 0) > 0 ? <span className="n">{one(sel!.kwh)} kWh</span> : <span className="muted">no charging</span>}</KV>
                {(sel!.kwh ?? 0) > 0 && <KV k="Charging cost">{sel!.cost !== undefined && sel!.cost > 0 ? <span className="n">{money(sel!.cost)}</span> : <span className="muted">not recorded</span>}</KV>}
              </div>
              {(sel!.n ?? 0) > 0 && (
                <Link className="btn block" to={`/drives?day=${picked}`}>
                  See {sel!.n === 1 ? 'the drive' : `the ${int(sel!.n)} drives`}
                  <Icon name="right" size={18} />
                </Link>
              )}
            </>
          )}
        </section>
      )}

      {weeks && weeks.cols.length > 1 && (
        <Panel k={`${m === 'mi' ? (fmt.km ? 'Kilometers' : 'Miles') : m === 'kwh' ? 'Energy' : m === 'cost' ? 'Cost' : 'Drives'} by week`} note={m === 'time' ? 'weeks count drives, not time' : undefined}>
          <Columns cols={weeks.cols} color={color} gap={2} height={84} label={`${m === 'time' ? 'drives' : metricName} in each week of ${yr}`} summary={weeks.top ? `Peak, ${weeks.top.title.replace('Week of', 'week of')}` : undefined} />
          <ColumnKey cols={weeks.cols} />
        </Panel>
      )}
    </>
  );
}

export default function CalendarPage() {
  return (
    <InsightPage title="Calendar" need="year">
      {(ctx) => <Body {...ctx} />}
    </InsightPage>
  );
}
