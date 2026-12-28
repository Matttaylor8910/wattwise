import { Columns, HeatGrid, HeatKey, LineChart, RGB, type Col } from '../../components/insightCharts';
import { Headline, InsightPage, KV, Panel, periodPhrase, round2, type Ctx } from '../../components/insights';
import { Empty } from '../../components/ui';
import { int } from '../../lib/format';
import { HISTORY_ONLY } from '../../lib/layout';
import { arr, grid7x24, num } from '../../lib/statsTypes';
import { WEEKDAYS, hourLabel, monthLabel } from '../../lib/time';

const ROW_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => (h === 0 ? '12a' : h === 6 ? '6a' : h === 12 ? '12p' : h === 18 ? '6p' : ''));

function peak(rows: number[][]): { d: number; h: number; v: number; total: number } {
  let best = { d: 0, h: 0, v: -1 };
  let total = 0;
  rows.forEach((r, d) =>
    r.forEach((v, h) => {
      total += v;
      if (v > best.v) best = { d, h, v };
    }),
  );
  return { ...best, total };
}

/** "5 PM to 6 PM" */
const hourSpan = (h: number): string => `${hourLabel(h)} to ${hourLabel((h + 1) % 24)}`;

function StartsGrid({ k, rows, rgb, noun, how }: { k: string; rows: number[][]; rgb: string; noun: [string, string]; how?: boolean }) {
  const p = peak(rows);
  const word = (v: number) => (v === 1 ? noun[0] : noun[1]);
  return (
    <Panel k={k} note={`${int(p.total)} ${word(p.total)}`} how={how ? { id: 'patterns', n: p.total, unit: noun[1] } : undefined}>
      <HeatGrid
        rows={rows}
        rowLabels={ROW_LABELS}
        colLabels={HOUR_LABELS}
        rgb={rgb}
        title={(d, h, v) => `${WEEKDAYS[d]}, ${hourSpan(h)}: ${v > 0 ? `${int(v)} ${word(v)}` : `no ${noun[1]}`}`}
        summary={`Busiest: ${WEEKDAYS[p.d]}s, ${hourSpan(p.h)}`}
        label={`${k} by weekday and hour. Busiest is ${WEEKDAYS[p.d]} from ${hourSpan(p.h)}, with ${int(p.v)} of ${int(p.total)} ${noun[1]}.`}
      />
      <HeatKey rgb={rgb} low="fewer" high="more" empty="none" />
    </Panel>
  );
}

function Body({ stats, life, fmt, year, vehicle }: Ctx) {
  const pat = stats.patterns ?? {};
  const drives = grid7x24(pat.driveStarts);
  const charges = grid7x24(pat.chargeStarts);
  const wd = arr(pat.driveMiByWeekday);
  const hasWd = wd.length === 7 && wd.some((x) => (num(x) ?? 0) > 0);
  const phrase = periodPhrase(year);
  const mil = life?.mileage;
  const lt = life?.totals ?? {};

  const maxWd = hasWd ? Math.max(...wd) : 0;
  const totalWd = hasWd ? wd.reduce((a, b) => a + (num(b) ?? 0), 0) : 0;
  const wdCols: Col[] = hasWd
    ? wd.map((mi, i) => ({
        key: String(i),
        label: ROW_LABELS[i],
        value: fmt.conv(num(mi) ?? 0),
        color: mi === maxWd ? 'var(--lime)' : undefined,
        title: `${WEEKDAYS[i]}s: ${fmt.dist(mi)} ${fmt.dU}, ${Math.round(((num(mi) ?? 0) / Math.max(1e-9, totalWd)) * 100)}% of the total`,
      }))
    : [];
  const busiest = hasWd ? wd.indexOf(maxWd) : -1;
  const weekend = hasWd ? ((wd[5] + wd[6]) / Math.max(1e-9, totalWd)) * 100 : null;

  const odo = arr(mil?.series)
    .filter((p) => p.month && /^\d{4}-\d{2}$/.test(p.month) && num(p.odometerMi) !== undefined)
    .map((p) => {
      const [y, m] = p.month!.split('-').map(Number);
      return { x: y * 12 + (m - 1), y: fmt.conv(p.odometerMi!), month: p.month! };
    })
    .sort((a, b) => a.x - b.x);
  const ticks: { x: number; label: string }[] = [];
  if (odo.length > 1) {
    for (let x = Math.ceil(odo[0].x / 12) * 12; x <= odo[odo.length - 1].x; x += 12) ticks.push({ x, label: String(x / 12) });
    if (ticks.length < 2) {
      ticks.length = 0;
      const short = (x: number) => monthLabel(`${Math.floor(x / 12)}-${String((x % 12) + 1).padStart(2, '0')}`).replace(/^(\w{3})\w*/, '$1');
      ticks.push({ x: odo[0].x, label: short(odo[0].x) }, { x: odo[odo.length - 1].x, label: short(odo[odo.length - 1].x) });
    }
  }
  const xText = (x: number) => monthLabel(`${Math.floor(x / 12)}-${String((x % 12) + 1).padStart(2, '0')}`);
  const coverage = lt.distanceMi && lt.odometerDeltaMi && lt.odometerDeltaMi > 0 ? Math.min(100, (lt.distanceMi / lt.odometerDeltaMi) * 100) : null;
  const shortHistory = (lt.daysCovered ?? 0) < 365;
  const hasMileage = odo.length > 1 || mil?.perDay30 !== undefined || mil?.perDay365 !== undefined || mil?.projectedYearMi !== undefined;

  if (!drives && !charges && !hasWd && !hasMileage) {
    return <Empty title="No patterns yet">Patterns need a few weeks of drives and charges {phrase}. They build up as {vehicle.name} is used.</Empty>;
  }

  return (
    <>
      {busiest >= 0 && (
        <Headline
          value={`${WEEKDAYS[busiest]}s`}
          label={`carry the most ${fmt.km ? 'kilometers' : 'miles'}, ${phrase}`}
          right={weekend !== null ? { value: `${Math.round(weekend)}%`, label: 'on weekends' } : undefined}
        />
      )}

      {hasWd && (
        <Panel k={`${fmt.km ? 'Kilometers' : 'Miles'} by weekday`} note={`${fmt.dist(totalWd)} ${fmt.dU}`}>
          <Columns cols={wdCols} height={88} label={`Distance driven on each day of the week, ${phrase}`} summary={`${WEEKDAYS[busiest]}s: ${fmt.dist(maxWd)} ${fmt.dU}`} />
        </Panel>
      )}

      {drives ? (
        <StartsGrid k="When drives start" rows={drives} rgb={RGB.lime} noun={['drive', 'drives']} how />
      ) : (
        <Panel k="When drives start">
          <p className="sub">{vehicle.historyOnly ? `${HISTORY_ONLY}, so there are no drive times.` : `No data ${phrase}.`}</p>
        </Panel>
      )}

      {charges && <StartsGrid k="When charges start" rows={charges} rgb={RGB.blue} noun={['charge', 'charges']} how={!drives} />}
      {pat.offPeakChargeKwhPct !== undefined && (
        <Panel k="Off-peak charging" note="10 PM to 6 AM" how={{ id: 'offPeak', n: stats.totals?.ac?.count, unit: 'AC sessions' }}>
          <div className="between" style={{ alignItems: 'flex-end' }}>
            <div className="n" style={{ fontSize: 30, color: 'var(--blue)' }}>
              {Math.round(pat.offPeakChargeKwhPct)}%
            </div>
            <div className="sub" style={{ textAlign: 'right' }}>
              of AC energy went in overnight
            </div>
          </div>
          <div className="meter" role="img" aria-label={`${Math.round(pat.offPeakChargeKwhPct)} percent of AC energy was charged off-peak`}>
            <span style={{ width: `${Math.max(0, Math.min(100, pat.offPeakChargeKwhPct))}%` }} />
          </div>
        </Panel>
      )}

      {hasMileage && (
        <Panel
          k="Mileage, lifetime"
          note={lt.odometerMi !== undefined ? `${fmt.dist(lt.odometerMi)} ${fmt.dU} on the clock` : undefined}
          how={{ id: 'mileage', n: odo.length || undefined, unit: 'months of odometer readings' }}
        >
          {odo.length > 1 && (
            <LineChart
              series={[{ key: 'odo', label: 'Odometer', color: 'var(--lime)', points: odo.map((p) => ({ x: p.x, y: p.y })), area: true }]}
              height={140}
              xTicks={ticks}
              yFormat={(v) => int(v)}
              xFormat={xText}
              aria={`Odometer by month, from ${int(odo[0].y)} ${fmt.dU} in ${xText(odo[0].x)} to ${int(odo[odo.length - 1].y)} ${fmt.dU} in ${xText(odo[odo.length - 1].x)}`}
            />
          )}
          <div>
            <KV k="Last 30 days">{mil?.perDay30 !== undefined ? <span className="n">{fmt.dist1(mil.perDay30)} {fmt.dU} a day</span> : <span className="muted">no data</span>}</KV>
            <KV k={shortHistory ? 'Since tracking began' : 'Last 365 days'}>{mil?.perDay365 !== undefined ? <span className="n">{fmt.dist1(mil.perDay365)} {fmt.dU} a day</span> : <span className="muted">no data</span>}</KV>
            <KV k="Yearly pace">{mil?.projectedYearMi !== undefined ? <span className="n">about {int(round2(fmt.conv(mil.projectedYearMi)))} {fmt.dU}</span> : <span className="muted">no data</span>}</KV>
          </div>
          {shortHistory && mil?.projectedYearMi !== undefined && (
            <p className="sub" style={{ lineHeight: 1.45 }}>
              Less than a year of history, so the yearly pace is scaled up from {int(lt.daysCovered ?? 0)} days.
            </p>
          )}
        </Panel>
      )}

      {coverage !== null && (
        <Panel k="Data coverage, lifetime" note={`${Math.round(coverage)}%`} how={{ id: 'coverage', n: lt.driveCount, unit: 'recorded drives' }}>
          <div className="meter" role="img" aria-label={`${Math.round(coverage)} percent of odometer distance is in recorded drives`}>
            <span style={{ width: `${coverage}%`, background: coverage < 90 ? 'var(--amber)' : 'var(--lime)' }} />
          </div>
          <p className="sub" style={{ lineHeight: 1.45 }}>
            {fmt.dist(lt.distanceMi)} {fmt.dU} in recorded drives, against {fmt.dist(lt.odometerDeltaMi)} {fmt.dU} on the odometer.{coverage < 99.5 ? ` About ${fmt.dist(Math.max(0, (lt.odometerDeltaMi ?? 0) - (lt.distanceMi ?? 0)))} ${fmt.dU} went unrecorded.` : ''}
          </p>
        </Panel>
      )}
    </>
  );
}

export default function Patterns() {
  return <InsightPage title="Patterns">{(ctx) => <Body {...ctx} />}</InsightPage>;
}
