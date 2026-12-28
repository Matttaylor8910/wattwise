import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Spark } from '../../components/insightCharts';
import { NotBuilt, RowIcon, ScopeButton, periodLabel, periodPhrase, useScope, type Tone } from '../../components/insights';
import { Icon, type IconName } from '../../components/icons';
import { Empty, Sk } from '../../components/ui';
import { int, moneyRound, one } from '../../lib/format';
import { co2Text, savings } from '../../lib/savings';
import { arr, grid7x24, monthMi } from '../../lib/statsTypes';
import { WEEKDAYS, dayKey } from '../../lib/time';
import { useData } from '../../state/data';

function Card({ to, icon, tone, k, value, unit, note, wide, right }: { to: string; icon: IconName; tone: Tone; k: string; value: ReactNode; unit?: string; note?: ReactNode; wide?: boolean; right?: ReactNode }) {
  if (wide) {
    return (
      <Link to={to} className="hubcard wide">
        <div className="between">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <RowIcon icon={icon} tone={tone} />
            <div style={{ minWidth: 0 }}>
              <div className="k">{k}</div>
              <div className="n trunc" style={{ marginTop: 4 }}>
                {value}
                {unit && <small> {unit}</small>}
              </div>
            </div>
          </div>
          {right ?? <Icon name="right" color="var(--muted)" />}
        </div>
        {note && <div className="sub">{note}</div>}
      </Link>
    );
  }
  return (
    <Link to={to} className="hubcard">
      <div className="between">
        <RowIcon icon={icon} tone={tone} small />
        <Icon name="right" size={16} color="var(--bar)" />
      </div>
      <div className="k">{k}</div>
      <div className="n trunc">
        {value}
        {unit && <small> {unit}</small>}
      </div>
      {note && <div className="sub foot">{note}</div>}
    </Link>
  );
}

export default function Hub() {
  const scope = useScope('any');
  const { fmt, tz, settings } = useData();
  const { vehicle, stats, life, year, link } = scope;
  const loading = scope.vehiclesLoading || (!!vehicle && (stats.loading || year === null));
  const s = stats.data;

  let body: ReactNode;
  if (loading) {
    body = (
      <div className="col" style={{ gap: 10 }} aria-busy="true" aria-label="Loading">
        <Sk h={92} r={14} />
        <div className="hub">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Sk key={i} h={132} r={14} />
          ))}
        </div>
      </div>
    );
  } else if (!vehicle) {
    body = <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>;
  } else if (!s) {
    body = <NotBuilt vehicle={vehicle} year={year} error={stats.error} />;
  } else {
    const t = s.totals ?? {};
    const r = s.records ?? {};
    const lifeDoc = life.data;
    const thisYear = Number(dayKey(new Date(), tz).slice(0, 4));
    const storyYear = typeof year === 'number' ? year : (scope.years[0] ?? thisYear);
    const storyMonths = arr(lifeDoc?.byMonth).filter((m) => m.month?.startsWith(String(storyYear)));
    const storyMi = storyMonths.reduce((a, m) => a + (monthMi(m) ?? 0), 0);
    const phrase = periodPhrase(year);

    const cap = lifeDoc?.capacity;
    const drain = s.drain;
    const regions = arr(s.visited?.regions);
    const wd = arr(s.patterns?.driveMiByWeekday);
    const busiest = wd.length === 7 && wd.some((x) => x > 0) ? WEEKDAYS[wd.indexOf(Math.max(...wd))] : null;
    const sv = savings(t, settings.comparison);
    const acKwh = t.ac?.kwh ?? 0;
    const dcKwh = t.dc?.kwh ?? 0;
    const acShare = acKwh + dcKwh > 0 ? Math.round((acKwh / (acKwh + dcKwh)) * 100) : null;
    const milestones = arr(lifeDoc?.milestones).filter((m) => m.day && m.label);
    const latest = milestones.length ? [...milestones].sort((a, b) => (a.day! < b.day! ? 1 : -1))[0] : null;
    const hasPatterns = busiest || grid7x24(s.patterns?.driveStarts);
    const live = vehicle.live;

    body = (
      <>
        <Card
          wide
          to={`/insights/year?v=${encodeURIComponent(vehicle.vin)}&y=${storyYear}`}
          icon="star"
          tone="lime"
          k={`${storyYear} in review`}
          value={storyMi > 0 ? fmt.dist(storyMi) : 'Open'}
          unit={storyMi > 0 ? `${fmt.dU}${storyYear === thisYear && !vehicle.sold ? ' so far' : ''}` : undefined}
          right={storyMonths.length > 2 ? <Spark values={storyMonths.map((m) => monthMi(m) ?? 0)} label={`Miles by month in ${storyYear}`} /> : undefined}
          note={`The year as a story: totals, bests, places and a day-by-day calendar.`}
        />
        <div className="hub">
          <Card
            to={link('/insights/records')}
            icon="trophy"
            tone="amber"
            k="Records"
            value={r.longestDriveMi?.value !== undefined ? fmt.dist(r.longestDriveMi.value) : '--'}
            unit={r.longestDriveMi?.value !== undefined ? fmt.dU : undefined}
            note={r.longestDriveMi?.value !== undefined ? `longest drive${latest ? `. Latest: ${latest.label}` : ''}` : 'Bests and milestones'}
          />
          <Card
            to={link('/insights/efficiency')}
            icon="gauge"
            tone="lime"
            k="Efficiency"
            value={t.netWhPerMi !== undefined ? int(t.netWhPerMi / (fmt.km ? 1.609344 : 1)) : t.effPct !== undefined ? `${Math.round(t.effPct)}%` : '--'}
            unit={t.netWhPerMi !== undefined ? `Wh/${fmt.dU}` : undefined}
            note={t.effPct !== undefined ? `${Math.round(t.effPct)}% of rated, ${phrase}` : 'By temperature and speed'}
          />
          <Card
            to={link('/insights/battery')}
            icon="battery"
            tone="lime"
            k="Battery"
            value={cap?.nowKwh !== undefined ? one(cap.nowKwh) : vehicle.range100?.latestMi ? fmt.dist(vehicle.range100.latestMi) : '--'}
            unit={cap?.nowKwh !== undefined ? 'kWh' : vehicle.range100?.latestMi ? fmt.dU : undefined}
            note={cap?.degradationPct !== undefined ? (cap.degradationPct < 0.5 ? 'about where it started' : `about ${Math.round(cap.degradationPct)}% below its best`) : vehicle.range100?.latestMi ? 'rated range at 100%' : 'Capacity over time'}
          />
          <Card
            to={link('/insights/charging')}
            icon="bolt"
            tone="blue"
            k="Charging habits"
            value={acShare !== null ? `${acShare}%` : int(t.chargeCount ?? 0)}
            unit={acShare !== null ? 'AC' : 'sessions'}
            note={s.patterns?.offPeakChargeKwhPct !== undefined ? `${Math.round(s.patterns.offPeakChargeKwhPct)}% of AC off-peak` : `${int(t.chargeCount ?? 0)} sessions ${phrase}`}
          />
          <Card
            to={link('/insights/parked')}
            icon="moon"
            tone="plain"
            k="Parked loss"
            value={drain?.miPerDay !== undefined ? fmt.dist1(drain.miPerDay) : '--'}
            unit={drain?.miPerDay !== undefined ? `${fmt.dU} a day` : undefined}
            note={drain?.avgW !== undefined ? `about ${int(drain.avgW)} W while parked` : 'What the car uses standing still'}
          />
          <Card
            to={link('/insights/savings')}
            icon="coin"
            tone="lime"
            k="Savings"
            value={sv ? moneyRound(Math.abs(sv.saved ?? sv.gasCost)) : '--'}
            note={sv ? `${sv.saved !== null ? (sv.saved >= 0 ? 'saved against gas' : 'more than gas would cost') : 'of gas not bought'}, ${sv.co2SavedKg >= 0 ? `${co2Text(sv.co2SavedKg)} CO2 avoided` : `${co2Text(-sv.co2SavedKg)} more CO2`}` : 'Against a gas car'}
          />
          <Card
            to={link('/insights/calendar')}
            icon="calendar"
            tone="plain"
            k="Calendar"
            value={int(t.daysDriven ?? 0)}
            unit="days driven"
            note={t.daysCovered ? `of ${int(t.daysCovered)} tracked` : 'Day by day'}
          />
          <Card
            to={link('/insights/trips')}
            icon="drives"
            tone="lime"
            k="Trips"
            value={r.longestTripMi?.value !== undefined ? fmt.dist(r.longestTripMi.value) : 'Road trips'}
            unit={r.longestTripMi?.value !== undefined ? fmt.dU : undefined}
            note={r.longestTripMi?.value !== undefined ? `longest trip${r.longestTripMi.label ? `: ${r.longestTripMi.label}` : ''}` : 'Every time the car left town'}
          />
          <Card
            to={link('/insights/places')}
            icon="globe"
            tone="blue"
            k="Places"
            value={regions.length ? int(regions.length) : '--'}
            unit={regions.length ? (regions.length === 1 ? 'region' : 'regions') : undefined}
            note={s.visited?.farthestFromHomeMi !== undefined ? `farthest ${fmt.dist(s.visited.farthestFromHomeMi)} ${fmt.dU} from home` : 'Where the car has been'}
          />
          <Card
            to={link('/insights/patterns')}
            icon="clock"
            tone="plain"
            k="Patterns"
            value={busiest ? `${busiest}s` : hasPatterns ? 'By hour' : '--'}
            note={busiest ? `most ${fmt.km ? 'kilometres' : 'miles'}, ${phrase}` : 'When you drive and charge'}
          />
        </div>
          <Card
            to={link('/insights/timeline')}
            icon="pulse"
            tone={live ? 'lime' : 'plain'}
            k="Timeline"
            wide
            value={live?.softwareVersion ? live.softwareVersion.split(' ')[0] : 'Day by day'}
            note={vehicle.sold ? 'Live history is kept for cars in the garage.' : live ? 'Awake and asleep through each day, tyres, temperature and software updates.' : 'Starts once Tesla is connected.'}
          />
        <p className="sub" style={{ lineHeight: 1.45 }}>
          Showing {vehicle.name}, {periodLabel(year).toLowerCase()}. Every figure has a note on how it is worked out, and estimates are marked as such.
        </p>
      </>
    );
  }

  return (
    <div className="page fade">
      <div className="between">
        <h1 className="h1">Insights</h1>
        <ScopeButton scope={scope} />
      </div>
      {body}
    </div>
  );
}
