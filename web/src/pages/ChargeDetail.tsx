import { useParams } from 'react-router';
import { SeriesChart } from '../components/charts';
import { LineChart, type LineSeries } from '../components/insightCharts';
import { Icon } from '../components/icons';
import { How } from '../components/insights';
import { Empty, Sk, Stat, Tile } from '../components/ui';
import { money, one } from '../lib/format';
import { useDoc } from '../lib/hooks';
import { clock, clockShort, dayKey, dayLabel, duration } from '../lib/time';
import { arr, num, type StatsDoc } from '../lib/statsTypes';
import type { Charge } from '../lib/types';
import { useData } from '../state/data';
import { BackLink } from './DriveDetail';

const SOURCE: Record<string, string> = { teslascope: 'From Teslascope', manual: 'Entered by hand', tesla: 'Billed by Tesla' };

/**
 * This session's power against battery level, one point per whole percent, with the car's median
 * fast-charging curve behind it when the lifetime stats have one.
 */
function sessionCurve(c: Charge, life: StatsDoc | null): { series: LineSeries[]; usual: boolean; verdict?: string } | null {
  const power = c.series?.power;
  const battery = c.series?.battery;
  if (!power || !battery) return null;
  const byPct = new Map<number, number>();
  for (let i = 0; i < Math.min(power.length, battery.length); i++) {
    const pct = Math.round(battery[i]);
    if (!Number.isFinite(pct) || !Number.isFinite(power[i]) || pct < 0 || pct > 100) continue;
    byPct.set(pct, Math.max(byPct.get(pct) ?? 0, power[i]));
  }
  const mine = [...byPct.entries()].sort((a, b) => a[0] - b[0]).map(([x, y]) => ({ x, y }));
  if (mine.length < 3) return null;
  const usual = arr(life?.charging?.dcCurve)
    .filter((p) => num(p.soc) !== undefined && num(p.medianKw) !== undefined)
    .sort((a, b) => a.soc! - b.soc!);
  const series: LineSeries[] = [];
  if (usual.length > 1) series.push({ key: 'usual', label: 'Usual (median)', color: 'var(--muted)', dashed: true, width: 2, quiet: true, points: usual.map((p) => ({ x: p.soc!, y: p.medianKw! })) });
  series.push({ key: 'mine', label: 'This session', color: 'var(--lime)', points: mine });
  // Compare where the two overlap: each usual point against this session's nearest percent.
  let diff = 0;
  let n = 0;
  for (const p of usual) {
    const near = mine.find((m) => Math.abs(m.x - p.soc!) <= 2);
    if (!near || p.medianKw! <= 0) continue;
    diff += (near.y - p.medianKw!) / p.medianKw!;
    n++;
  }
  const avg = n >= 2 ? (diff / n) * 100 : null;
  const verdict = avg === null ? undefined : Math.abs(avg) < 8 ? 'About the usual speed' : `About ${Math.round(Math.abs(avg) / 5) * 5}% ${avg > 0 ? 'faster' : 'slower'} than usual`;
  return { series, usual: usual.length > 1, verdict };
}

export default function ChargeDetail() {
  const { vin = '', id = '' } = useParams();
  const { vehicles, fmt, tz } = useData();
  const vehicle = vehicles.find((v) => v.vin === vin);
  const { data: c, loading, error } = useDoc<Charge>(vin && id ? `vehicles/${vin}/charges/${id}` : null);
  // For a fast charge, the car's usual curve is drawn behind this session's. One cached document; fine if it is missing.
  const { data: life } = useDoc<StatsDoc>(vin && c?.type === 'dc' ? `vehicles/${vin}/stats/lifetime` : null);

  const head = (
    <div className="between">
      <BackLink to="/charging" label="Charging" />
      <span className="k">{vehicle ? (vehicle.sold ? `${vehicle.name} (sold)` : vehicle.name) : ''}</span>
    </div>
  );
  if (loading) {
    return (
      <div className="page" aria-busy="true">
        {head}
        <Sk w={220} h={34} />
        <Sk h={50} r={10} />
        <Sk h={140} r={14} />
        <Sk h={120} r={14} />
      </div>
    );
  }
  const start = c?.startAt?.toDate();
  if (!c || !start) {
    return (
      <div className="page">
        {head}
        <Empty title={error ? "Couldn't load this session" : 'This session is gone'}>{error ? 'Check your connection and try again.' : 'Find it in the list.'}</Empty>
      </div>
    );
  }

  const end = c.endAt?.toDate();
  const s = c.series;
  const at = (t: number) => clockShort(new Date(start.getTime() + t * 1000), tz);
  const maxKw = c.maxPowerKw ?? (s?.power?.length ? Math.max(...s.power) : undefined);
  const hours = c.durationS ? c.durationS / 3600 : 0;
  const avgKw = hours > 0 && c.energyAddedKwh ? c.energyAddedKwh / hours : undefined;
  const hasCost = c.cost !== undefined && c.cost > 0;
  const added = c.startRangeMi !== undefined && c.endRangeMi !== undefined ? c.endRangeMi - c.startRangeMi : undefined;
  const billed = c.billedKwh !== undefined && c.billedKwh > 0 ? c.billedKwh : undefined;
  // Tesla bills for energy at the charger; every other source is priced on what reached the battery.
  const pricedKwh = c.costSource === 'tesla' && billed ? billed : c.energyAddedKwh;
  const perKwh = hasCost && pricedKwh ? `${one((c.cost! / pricedKwh) * 100)}¢ per kWh` : null;
  const costNote =
    c.costSource === 'rate'
      ? `${c.place ? `${c.place} rate` : 'Your rate'}${perKwh ? `, ${perKwh}` : ''}`
      : [SOURCE[c.costSource ?? ''] ?? 'Recorded', perKwh].filter(Boolean).join(', ');
  const dc = c.type === 'dc';
  const color = dc ? 'var(--lime)' : 'var(--blue)';

  const curve = dc ? sessionCurve(c, life) : null;
  // Rebuilt from a Tesla bill: time, place, energy and cost are known; battery levels and power never were.
  const billOnly = c.source === 'tesla' || (c.costSource === 'tesla' && c.startBattery === undefined && c.endBattery === undefined && !s?.power?.length);
  const hasLevels = c.startBattery !== undefined && c.endBattery !== undefined;

  return (
    <div className="page fade">
      {head}
      <div className="col" style={{ gap: 4 }}>
        <h1 className="h1">
          {dayLabel(c.day ?? dayKey(start, tz), tz)}, {clock(start, tz)}
        </h1>
        <div className="sub">
          {dc ? `Fast charge${c.fastChargerType ? ` (${c.fastChargerType})` : ''}` : 'AC charge'}
          {c.place ? ` at ${c.place}` : ''}
          {end ? `, ended ${clock(end, tz)}` : ''}
        </div>
      </div>

      <div className="grid3">
        <Stat size={26} value={one(c.energyAddedKwh)} label="kWh added" />
        <Stat size={26} value={duration(c.durationS).replace(' min', 'm').replace(' h', 'h') || '--'} label="duration" />
        {maxKw === undefined && avgKw !== undefined ? (
          <Stat size={26} value={one(avgKw).replace(/\.0$/, '')} label="kW average" />
        ) : (
          <Stat size={26} value={maxKw !== undefined ? one(maxKw).replace(/\.0$/, '') : '--'} label="kW peak" />
        )}
      </div>

      {s?.t && s.power && s.power.length >= 2 && (
        <SeriesChart
          title="Power"
          summary={avgKw !== undefined ? `Average ${one(avgKw)} kW` : undefined}
          t={s.t}
          v={s.power}
          color={color}
          value={(v) => `${one(v)} kW`}
          time={at}
          aria={`Charging power over the session${maxKw !== undefined ? `, peaking at ${one(maxKw)} kilowatts` : ''}`}
        />
      )}
      {curve && (
        <div className="card col" style={{ gap: 10 }}>
          <div className="between baseline">
            <span className="k">Against the usual curve</span>
            <span className="sub" style={{ flex: 'none' }}>kW by battery %</span>
          </div>
          <LineChart
            series={curve.series}
            height={140}
            yMin={0}
            xMin={0}
            xMax={100}
            xTicks={[0, 20, 40, 60, 80, 100].map((x) => ({ x, label: `${x}%` }))}
            xFormat={(x) => `At ${Math.round(x)}%`}
            yFormat={(y) => `${Math.round(y)} kW`}
            summary={curve.verdict}
            aria={`This session's charging power against battery level${curve.usual ? ", over the car's usual fast-charging curve" : ''}. ${curve.verdict ?? ''}`}
          />
          {curve.usual && <How id="dcCurve" n={life?.totals?.dc?.count} unit="fast-charge sessions" label="How the usual curve is worked out" />}
        </div>
      )}
      {s?.t && s.battery && s.battery.length >= 2 && (
        <SeriesChart
          title="Battery"
          summary={c.chargeLimitSoc !== undefined ? `Limit ${c.chargeLimitSoc}%` : undefined}
          t={s.t}
          v={s.battery}
          color="var(--text)"
          height={56}
          min={0}
          max={100}
          value={(v) => `${Math.round(v)}%`}
          time={at}
          aria="Battery level over the session"
        />
      )}

      {billOnly && (
        <div className="card notice sub">
          <Icon name="info" size={18} color="var(--blue)" />
          <span>Rebuilt from a Tesla bill. The time, place, energy and cost are known; battery levels and the charging curve were never recorded for this session.</span>
        </div>
      )}

      <div className="grid2">
        {(hasLevels || !billOnly) && (
          <Tile
            k="Battery"
            value={hasLevels ? `${Math.round(c.startBattery!)} to ${Math.round(c.endBattery!)}%` : '--'}
            note={added !== undefined ? `${fmt.dist(Math.max(0, added))} rated ${fmt.km ? 'km' : 'miles'} added` : c.chargeLimitSoc !== undefined ? `limit ${c.chargeLimitSoc}%` : 'range not recorded'}
          />
        )}
        <Tile
          k="Cost"
          value={hasCost ? money(c.cost) : 'Not recorded'}
          note={hasCost ? costNote : 'add a rate for this place in Settings'}
        />
        {billed !== undefined && (
          <Tile
            k="Billed"
            value={`${one(billed)} kWh`}
            note={c.energyAddedKwh && billed > c.energyAddedKwh ? `from the charger, ${Math.round((billed / c.energyAddedKwh - 1) * 100)}% more than reached the battery` : 'energy from the charger'}
          />
        )}
        <Tile k="Type" value={dc ? 'Fast (DC)' : 'AC'} note={c.fastChargerType || (dc ? 'direct current' : 'home or destination')} />
        {avgKw !== undefined && maxKw !== undefined && <Tile k="Average" value={`${one(avgKw)} kW`} note={c.odometerMi !== undefined ? `at ${fmt.dist(c.odometerMi)} ${fmt.dU}` : 'over the session'} />}
      </div>
    </div>
  );
}
