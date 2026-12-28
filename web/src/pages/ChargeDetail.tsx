import { useParams } from 'react-router';
import { SeriesChart } from '../components/charts';
import { Empty, Sk, Stat, Tile } from '../components/ui';
import { money, one } from '../lib/format';
import { useDoc } from '../lib/hooks';
import { clock, clockShort, dayKey, dayLabel, duration } from '../lib/time';
import type { Charge } from '../lib/types';
import { useData } from '../state/data';
import { BackLink } from './DriveDetail';

const SOURCE: Record<string, string> = { teslascope: 'as imported', rate: 'from your rate for this place', manual: 'entered by hand' };

export default function ChargeDetail() {
  const { vin = '', id = '' } = useParams();
  const { vehicles, fmt, tz } = useData();
  const vehicle = vehicles.find((v) => v.vin === vin);
  const { data: c, loading, error } = useDoc<Charge>(vin && id ? `vehicles/${vin}/charges/${id}` : null);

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
  const dc = c.type === 'dc';
  const color = dc ? 'var(--lime)' : 'var(--blue)';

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
        <Stat size={26} value={maxKw !== undefined ? one(maxKw).replace(/\.0$/, '') : '--'} label="kW peak" />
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

      <div className="grid2">
        <Tile
          k="Battery"
          value={c.startBattery !== undefined && c.endBattery !== undefined ? `${Math.round(c.startBattery)} to ${Math.round(c.endBattery)}%` : '--'}
          note={added !== undefined ? `${fmt.dist(Math.max(0, added))} rated ${fmt.km ? 'km' : 'miles'} added` : c.chargeLimitSoc !== undefined ? `limit ${c.chargeLimitSoc}%` : 'range not recorded'}
        />
        <Tile
          k="Cost"
          value={hasCost ? money(c.cost) : 'Not recorded'}
          note={hasCost ? `${c.energyAddedKwh ? `${one((c.cost! / c.energyAddedKwh) * 100)}¢ per kWh, ` : ''}${SOURCE[c.costSource ?? ''] ?? 'recorded'}` : 'add a rate for this place in Settings'}
        />
        <Tile k="Type" value={dc ? 'Fast (DC)' : 'AC'} note={c.fastChargerType || (dc ? 'direct current' : 'home or destination')} />
        {avgKw !== undefined && <Tile k="Average" value={`${one(avgKw)} kW`} note={c.odometerMi !== undefined ? `at ${fmt.dist(c.odometerMi)} ${fmt.dU}` : 'over the session'} />}
      </div>
    </div>
  );
}
