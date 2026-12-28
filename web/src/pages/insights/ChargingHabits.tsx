import { ColumnKey, Columns, LineChart, SrTable, type Col, type LineSeries } from '../../components/insightCharts';
import { HISTORY_ONLY } from '../../lib/layout';
import { Headline, InsightPage, KV, Panel, RowIcon, coverageNote, isBare, periodPhrase, type Ctx } from '../../components/insights';
import { Empty } from '../../components/ui';
import { int, money, one } from '../../lib/format';
import { arr, isThin, num } from '../../lib/statsTypes';

const plural = (n: number, one: string, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;
const hours = (s: number | undefined): string => {
  if (!s || s <= 0) return 'no data';
  const h = s / 3600;
  return h >= 10 ? `${int(h)} h` : `${one(h)} h`;
};
const cents = (perKwh: number | undefined): string => (perKwh !== undefined && perKwh > 0 ? `${one(perKwh * 100)}¢` : 'no data');

function socCols(hist: number[], what: string): Col[] {
  return Array.from({ length: 20 }, (_, i) => {
    const n = num(hist[i]) ?? 0;
    return { key: String(i), label: i % 4 === 0 ? String(i * 5) : '', value: n, title: `${what} ${i * 5} to ${i * 5 + 5}%: ${plural(n, 'session')}` };
  });
}
const peakOf = (cols: Col[]): Col | null => cols.reduce<Col | null>((a, b) => ((b.value ?? 0) > (a?.value ?? 0) ? b : a), null);

function Body({ c }: { c: Ctx }) {
  const { stats, year } = c;
  const t = stats.totals ?? {};
  const ch = stats.charging ?? {};
  const phrase = periodPhrase(year);
  const sessions = t.chargeCount ?? 0;
  const real = Math.max(0, sessions - (t.topUpCount ?? 0));
  if (!sessions && !arr(ch.startSocHist).length) return <Empty title="No charging here">Nothing was charged {phrase}, so there are no habits to show yet.</Empty>;

  const acKwh = t.ac?.kwh ?? 0;
  const dcKwh = t.dc?.kwh ?? 0;
  const acShare = acKwh + dcKwh > 0 ? (acKwh / (acKwh + dcKwh)) * 100 : null;

  const startCols = arr(ch.startSocHist).some((x) => x > 0) ? socCols(arr(ch.startSocHist), 'Started at') : [];
  const endCols = arr(ch.endSocHist).some((x) => x > 0) ? socCols(arr(ch.endSocHist), 'Ended at') : [];
  const histN = endCols.reduce((s, x) => s + (x.value ?? 0), 0) || startCols.reduce((s, x) => s + (x.value ?? 0), 0);
  const startPeak = peakOf(startCols);
  const endPeak = peakOf(endCols);
  const range = (col: Col | null) => (col ? `${Number(col.key) * 5} to ${Number(col.key) * 5 + 5}%` : '');

  // Days with any charging are only countable from a year's calendar; otherwise sessions are the yardstick.
  const chargeDays = stats.calendar ? Object.values(stats.calendar).filter((d) => (d?.kwh ?? 0) > 0).length : 0;
  const billsOnly = isBare(c.vehicle, stats) && !startCols.length && !endCols.length;
  const above = num(ch.daysEndedAbove90);
  const full = num(ch.sessionsToFull);

  const curve = arr(ch.dcCurve)
    .filter((p) => num(p.soc) !== undefined && num(p.medianKw) !== undefined)
    .sort((a, b) => a.soc! - b.soc!);
  const curveSeries: LineSeries[] = [];
  if (curve.length > 1) {
    curveSeries.push({ key: 'median', label: 'Typical (median)', color: 'var(--lime)', dots: true, points: curve.map((p) => ({ x: p.soc!, y: p.medianKw!, faded: isThin(p.n) })) });
    const p90 = curve.filter((p) => num(p.p90Kw) !== undefined);
    if (p90.length > 1) curveSeries.push({ key: 'p90', label: 'Best one in ten', color: 'var(--muted)', dashed: true, width: 2, points: p90.map((p) => ({ x: p.soc!, y: p.p90Kw! })) });
  }
  const curvePeak = curve.reduce<(typeof curve)[number] | null>((a, b) => (a === null || b.medianKw! > a.medianKw! ? b : a), null);
  const thinCurve = curve.some((p) => isThin(p.n));

  const ac = arr(ch.acPowerHist)
    .filter((x) => num(x.kw) !== undefined)
    .sort((a, b) => a.kw! - b.kw!);
  const acTotal = ac.reduce((s, x) => s + (x.n ?? 0), 0);
  const acCols: Col[] = ac.map((x, i) => {
    const next = ac[i + 1]?.kw;
    const n = x.n ?? 0;
    return { key: String(x.kw), label: next !== undefined ? `${x.kw}` : `${x.kw}+`, value: n, title: `${next !== undefined ? `${x.kw} to ${next} kW` : `${x.kw} kW or more`}: ${plural(n, 'session')}${acTotal ? ` (${Math.round((n / acTotal) * 100)}%)` : ''}` };
  });
  const acPeak = peakOf(acCols);

  const places = arr(ch.topPlaces).filter((p) => (p.kwh ?? 0) > 0 || (p.count ?? 0) > 0);
  const maxKwh = Math.max(1e-9, ...places.map((p) => p.kwh ?? 0));
  const cpk = ch.costPerKwh ?? {};
  const offPeak = num(stats.patterns?.offPeakChargeKwhPct);
  const note = coverageNote(t);
  const acS = t.ac?.durationS ?? 0;
  const dcS = t.dc?.durationS ?? 0;
  const totalS = t.chargeDurationS ?? acS + dcS;

  return (
    <>
      <Headline
        value={int(t.energyAddedKwh ?? 0)}
        unit="kWh"
        label={`over ${plural(sessions, 'session')}, ${phrase}${t.topUpCount ? `, ${plural(t.topUpCount, 'top-up')} included` : ''}`}
        right={acShare !== null && !isBare(c.vehicle, stats) ? { value: `${Math.round(acShare)}%`, label: 'from AC', color: 'var(--blue)' } : undefined}
      />

      {(startCols.length > 0 || endCols.length > 0) && (
        <Panel k="Battery level, start and end" how={{ id: 'chargeSoc', n: histN, unit: 'sessions' }}>
          {startCols.length > 0 && (
            <div>
              <div className="sub" style={{ marginBottom: 2 }}>
                Plugged in at
              </div>
              <Columns cols={startCols} height={56} gap={3} color="var(--bar)" label={`Battery level when charging started. ${startCols.filter((x) => x.value).map((x) => x.title).join('. ')}`} summary={startPeak ? `Most often ${range(startPeak)}` : undefined} />
            </div>
          )}
          {endCols.length > 0 && (
            <div>
              <div className="sub" style={{ marginBottom: 2 }}>
                Finished at
              </div>
              <Columns cols={endCols} height={56} gap={3} color="var(--blue)" label={`Battery level when charging ended. ${endCols.filter((x) => x.value).map((x) => x.title).join('. ')}`} summary={endPeak ? `Most often ${range(endPeak)}` : undefined} />
            </div>
          )}
          <div className="sub" style={{ fontSize: 12 }}>
            Battery %, in steps of 5. Top-ups under 1 kWh are left out.
          </div>
        </Panel>
      )}

      {billsOnly ? (
        <Panel wide k="Battery levels">
          <p className="sub" style={{ lineHeight: 1.5 }}>
            {HISTORY_ONLY}. Tesla's bills give energy, time and cost, not the battery level, so where charges started and ended is not known.
          </p>
        </Panel>
      ) : (above !== undefined || full !== undefined) && (
        <Panel k="Charging high" how={{ id: 'above90', n: chargeDays || real || undefined, unit: chargeDays ? 'days with a charge' : 'sessions' }}>
          <div className="grid2">
            {above !== undefined && (
              <div>
                <div className="n" style={{ fontSize: 28, color: chargeDays && above / chargeDays > 0.5 ? 'var(--amber)' : undefined }}>
                  {chargeDays ? `${Math.round((above / chargeDays) * 100)}%` : int(above)}
                </div>
                <div className="sub" style={{ lineHeight: 1.4 }}>
                  {chargeDays ? `of the ${plural(chargeDays, 'day')} it was charged ended above 90% (${plural(above, 'day')})` : `${above === 1 ? 'day' : 'days'} ended above 90%${real ? `, across ${plural(real, 'session')}` : ''}`}
                </div>
              </div>
            )}
            {full !== undefined && (
              <div>
                <div className="n" style={{ fontSize: 28 }}>
                  {int(full)}
                </div>
                <div className="sub" style={{ lineHeight: 1.4 }}>
                  {full === 1 ? 'session' : 'sessions'} went to full{real > 0 ? ` (${Math.round((full / real) * 100)}% of ${int(real)})` : ''}
                </div>
              </div>
            )}
          </div>
        </Panel>
      )}

      {curveSeries.length > 0 && (
        <Panel k="Fast charging curve" tone="var(--lime)" how={{ id: 'dcCurve', n: t.dc?.count, unit: 'fast-charge sessions' }}>
          <LineChart
            series={curveSeries}
            yMin={0}
            xMin={0}
            xMax={100}
            xTicks={[0, 20, 40, 60, 80, 100].map((x) => ({ x, label: `${x}%` }))}
            xFormat={(x) => `At ${x}%`}
            yFormat={(y) => `${int(y)} kW`}
            summary={curvePeak ? `Typically peaks near ${int(curvePeak.medianKw!)} kW around ${curvePeak.soc}%` : undefined}
            aria={`Fast charging power against battery level${curvePeak ? `, typically peaking near ${int(curvePeak.medianKw!)} kilowatts around ${curvePeak.soc} percent` : ''}`}
          />
          {thinCurve && <div className="sub" style={{ fontSize: 12 }}>Faded points rest on fewer than 5 sessions.</div>}
          <SrTable caption="Fast charging power by battery level" head={['Battery %', 'Median kW', 'Top tenth kW', 'Sessions']} rows={curve.map((p) => [p.soc!, int(p.medianKw!), p.p90Kw !== undefined ? int(p.p90Kw) : '', p.n ?? ''])} />
        </Panel>
      )}

      {acCols.length > 0 && acTotal > 0 && (
        <Panel k="AC power, kW" tone="var(--blue)" how={{ id: 'acPower', n: acTotal, unit: 'AC sessions' }}>
          <Columns cols={acCols} height={84} color="var(--blue)" label={`AC sessions by peak power. ${acCols.map((x) => x.title).join('. ')}`} summary={acPeak ? `Most often ${acPeak.title.split(':')[0]}` : undefined} />
          <ColumnKey cols={acCols} />
        </Panel>
      )}

      {places.length > 0 && (
        <Panel k="Where the energy came from" note={`${plural(places.length, 'place')}`} how={{ id: 'topPlaces', n: places.reduce((s, p) => s + (p.count ?? 0), 0), unit: 'sessions' }} gap={4}>
          <div>
            {places.map((p, i) => {
              const dc = p.type === 'dc';
              const tone = dc ? 'lime' : p.type === 'ac' ? 'blue' : 'plain';
              return (
                <div className="row" key={`${p.name}-${i}`} style={i === 0 ? { borderTop: 0 } : undefined}>
                  <RowIcon icon={dc ? 'bolt' : p.type === 'ac' ? 'plug' : 'pin'} tone={tone} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc">{p.name || 'Unnamed place'}</span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {plural(p.count ?? 0, 'session')}, {dc ? 'fast' : p.type === 'ac' ? 'AC' : 'AC and fast'}
                    </span>
                    <span className="meter" style={{ display: 'block', marginTop: 6 }} aria-hidden="true">
                      <span style={{ width: `${Math.max(2, ((p.kwh ?? 0) / maxKwh) * 100)}%`, background: dc ? 'var(--lime)' : p.type === 'ac' ? 'var(--blue)' : 'var(--muted)' }} />
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="n v">{int(p.kwh ?? 0)} kWh</span>
                    <span className="sub">{p.cost !== undefined && p.cost > 0 ? money(p.cost) : 'no cost recorded'}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      <Panel k="Cost per kWh" how={{ id: 'costPerKwh', n: undefined, facts: [t.costKnownKwh !== undefined ? `${int(t.costKnownKwh)} kWh of ${int(t.energyAddedKwh ?? 0)} kWh has a cost` : null] }}>
        {cpk.ac === undefined && cpk.dc === undefined && cpk.all === undefined ? (
          <p className="sub" style={{ lineHeight: 1.45 }}>
            No data: no cost was recorded for charging{year === 'all' ? '' : ` ${phrase}`}. Add a rate for home in Settings and new sessions will be priced.
          </p>
        ) : (
          <>
            <div className="grid3">
              <div>
                <div className="n" style={{ fontSize: 24, color: 'var(--blue)' }}>
                  {cents(cpk.ac)}
                </div>
                <div className="sub">AC</div>
              </div>
              <div>
                <div className="n" style={{ fontSize: 24, color: 'var(--lime)' }}>
                  {cents(cpk.dc)}
                </div>
                <div className="sub">fast</div>
              </div>
              <div>
                <div className="n" style={{ fontSize: 24 }}>{cents(cpk.all)}</div>
                <div className="sub">overall</div>
              </div>
            </div>
            {note && (
              <p className="sub" style={{ lineHeight: 1.45 }}>
                {note}
              </p>
            )}
          </>
        )}
      </Panel>

      {offPeak !== undefined && (
        <Panel k="Off-peak" note="10 PM to 6 AM" how={{ id: 'offPeak', n: t.ac?.count, unit: 'AC sessions' }}>
          <div className="between baseline">
            <span className="n" style={{ fontSize: 28 }}>
              {Math.round(offPeak)}%
            </span>
            <span className="sub">of AC energy{acKwh > 0 ? `, about ${int((acKwh * offPeak) / 100)} of ${int(acKwh)} kWh` : ''}</span>
          </div>
          <div className="meter" role="img" aria-label={`${Math.round(offPeak)} percent of AC energy went in on sessions started off-peak`}>
            <span style={{ width: `${Math.max(0, Math.min(100, offPeak))}%` }} />
          </div>
        </Panel>
      )}

      {totalS > 0 && (
        <Panel k="Time plugged in and charging">
          <div>
            <KV k="AC">
              <span className="n">{hours(acS)}</span>
              {acS > 0 && acKwh > 0 && <span className="sub">{`  ${one(acKwh / (acS / 3600))} kW average`}</span>}
            </KV>
            <KV k="Fast">
              <span className="n">{hours(dcS)}</span>
              {dcS > 0 && dcKwh > 0 && <span className="sub">{`  ${int(dcKwh / (dcS / 3600))} kW average`}</span>}
            </KV>
            <KV k="All charging">
              <span className="n">{hours(totalS)}</span>
              {sessions > 0 && <span className="sub">{`  ${int(totalS / sessions / 60)} min a session`}</span>}
            </KV>
          </div>
          <p className="sub" style={{ lineHeight: 1.45 }}>
            Session time from start to finish, added up. Averages are energy divided by that time, so they sit below peak power.
          </p>
        </Panel>
      )}
    </>
  );
}

export default function ChargingHabits() {
  return (
    <InsightPage title="Charging habits" need="any">
      {(c) => <Body c={c} />}
    </InsightPage>
  );
}
