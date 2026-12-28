import { Suspense, lazy, useMemo } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { SeriesChart } from '../components/charts';
import { Icon } from '../components/icons';
import { Empty, Sk, Stat } from '../components/ui';
import { placeLine } from '../lib/format';
import { useDoc, useMonthly } from '../lib/hooks';
import { driveInsight } from '../lib/insight';
import { efficiency } from '../lib/stats';
import { clock, clockShort, dayKey, dayLabel, duration } from '../lib/time';
import type { Drive } from '../lib/types';
import { useData } from '../state/data';

const DriveMap = lazy(() => import('../components/DriveMap'));

export function BackLink({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  // Go back when we came from inside the app (keeps scroll and loaded pages); otherwise go to the list.
  const canGoBack = typeof window !== 'undefined' && (window.history.state as { idx?: number } | null)?.idx !== undefined && (window.history.state as { idx: number }).idx > 0;
  return (
    <Link
      to={to}
      className="back"
      onClick={(e) => {
        if (canGoBack) {
          e.preventDefault();
          navigate(-1);
        }
      }}
    >
      <Icon name="left" />
      {label}
    </Link>
  );
}

export default function DriveDetail() {
  const { vin = '', id = '' } = useParams();
  const { vehicles, fmt, tz } = useData();
  const vehicle = vehicles.find((v) => v.vin === vin);
  const { data: d, loading, error } = useDoc<Drive>(vin && id ? `vehicles/${vin}/drives/${id}` : null);
  const { months } = useMonthly(vin);

  const start = d?.startAt?.toDate();
  const year = d?.year ?? (start ? Number(dayKey(start, tz).slice(0, 4)) : undefined);
  const yearAvg = useMemo(() => efficiency(months.filter((m) => m.year === year)), [months, year]);
  const insight = useMemo(() => (d ? driveInsight(d, yearAvg, fmt) : null), [d, yearAvg, fmt]);

  const head = (
    <div className="between">
      <BackLink to="/drives" label="Drives" />
      <span className="k">{vehicle ? (vehicle.sold ? `${vehicle.name} (sold)` : vehicle.name) : ''}</span>
    </div>
  );

  if (loading) {
    return (
      <div className="page" aria-busy="true">
        {head}
        <Sk w={220} h={34} />
        <Sk h={200} r={14} />
        <Sk h={50} r={10} />
        <Sk h={140} r={14} />
      </div>
    );
  }
  if (!d || !start) {
    return (
      <div className="page">
        {head}
        <Empty title={error ? "Couldn't load this drive" : 'This drive is gone'}>{error ? 'Check your connection and try again.' : 'It may have been re-imported under a new id. Find it in the list.'}</Empty>
      </div>
    );
  }

  const end = d.endAt?.toDate();
  const day = d.day ?? dayKey(start, tz);
  const minutes = d.durationS !== undefined ? Math.round(d.durationS / 60) : undefined;
  const avg = d.avgSpeedMph ?? (d.durationS && d.distanceMi ? d.distanceMi / (d.durationS / 3600) : undefined);
  const s = d.series;
  const used = d.startRangeMi !== undefined && d.endRangeMi !== undefined ? d.startRangeMi - d.endRangeMi : undefined;
  const at = (t: number) => clockShort(new Date(start.getTime() + t * 1000), tz);
  const top = d.maxSpeedMph ?? (s?.speed?.length ? Math.max(...s.speed) : undefined);
  const eff = d.efficiencyPct;
  const effTone = eff !== undefined && yearAvg !== null ? (eff <= yearAvg - 12 ? 'var(--amber)' : eff >= yearAvg + 12 ? 'var(--lime)' : undefined) : eff !== undefined && eff < 70 ? 'var(--amber)' : undefined;
  const hasBattery = !!s?.t && !!s.battery && s.battery.length >= 2 && Math.max(...s.battery) - Math.min(...s.battery) >= 2;

  return (
    <div className="page fade">
      {head}
      <div className="col" style={{ gap: 4 }}>
        <h1 className="h1">
          {dayLabel(day, tz)}, {clock(start, tz)}
        </h1>
        <div className="sub">
          {end ? `Ended ${clock(end, tz)}` : duration(d.durationS)}
          {placeLine(d.startPlace, d.endPlace) ? `, ${placeLine(d.startPlace, d.endPlace)}` : ''}
        </div>
      </div>

      {d.polyline ? (
        <Suspense fallback={<Sk h={200} r={14} />}>
          <DriveMap polyline={d.polyline} />
        </Suspense>
      ) : (
        <div className="card sub">No route was recorded for this drive.</div>
      )}

      <div className="grid3">
        <Stat size={26} value={(d.distanceMi ?? 0) > 0 ? fmt.dist1(d.distanceMi) : fmt.km ? '<1' : '<0.5'} label={fmt.km ? 'kilometres' : 'miles'} />
        <Stat size={26} value={minutes !== undefined ? (minutes >= 100 ? duration(d.durationS).replace(' min', 'm').replace(' h', 'h') : minutes) : '--'} label={minutes !== undefined && minutes >= 100 ? 'duration' : 'minutes'} />
        <Stat size={26} value={avg !== undefined && avg > 0 ? fmt.speed(avg) : '--'} label={`${fmt.speedU} average`} />
      </div>

      {s?.t && s.speed && s.speed.length >= 2 && (
        <SeriesChart
          title="Speed"
          summary={top !== undefined ? `Top ${fmt.speed(top)} ${fmt.speedU}` : undefined}
          t={s.t}
          v={s.speed.map(fmt.conv)}
          color="var(--lime)"
          value={(v) => `${Math.round(v)} ${fmt.speedU}`}
          time={at}
          aria={`Speed over the drive${top !== undefined ? `, peaking at ${fmt.speed(top)} ${fmt.speedU}` : ''}`}
        />
      )}

      {hasBattery && (
        <SeriesChart
          title="Battery"
          summary={d.startBattery !== undefined && d.endBattery !== undefined ? `${Math.round(d.startBattery)} to ${Math.round(d.endBattery)}%` : undefined}
          t={s!.t!}
          v={s!.battery!}
          color="var(--blue)"
          height={56}
          min={Math.max(0, Math.floor(Math.min(...s!.battery!) / 5) * 5 - 5)}
          max={Math.min(100, Math.ceil(Math.max(...s!.battery!) / 5) * 5)}
          value={(v) => `${Math.round(v)}%`}
          time={at}
          aria="Battery level over the drive"
        />
      )}

      <div className="grid2">
        <div className="tile">
          <div className="k">Battery</div>
          <div className="n" style={{ fontSize: 22 }}>
            {d.startBattery !== undefined && d.endBattery !== undefined ? `${Math.round(d.startBattery)} to ${Math.round(d.endBattery)}%` : '--'}
          </div>
          <div className="sub">{used !== undefined ? `${fmt.dist(Math.max(0, used))} rated ${fmt.km ? 'km' : 'miles'} used` : 'range not recorded'}</div>
        </div>
        <div className="tile">
          <div className="k">Efficiency</div>
          <div className="n" style={{ fontSize: 22, color: effTone }}>
            {eff !== undefined ? `${Math.round(eff)}%` : '--'}
          </div>
          <div className="sub">{yearAvg !== null && year ? `${year} average is ${Math.round(yearAvg)}%` : 'of rated range'}</div>
        </div>
        {(d.outsideTempC !== undefined || d.insideTempC !== undefined) && (
          <div className="tile">
            <div className="k">Temperature</div>
            <div className="n" style={{ fontSize: 22 }}>
              {d.outsideTempC !== undefined ? fmt.temp(d.outsideTempC) : fmt.temp(d.insideTempC)}
            </div>
            <div className="sub">{d.outsideTempC !== undefined ? (d.insideTempC !== undefined ? `outside, ${fmt.temp(d.insideTempC)} in the cabin` : 'outside') : 'in the cabin'}</div>
          </div>
        )}
        {top !== undefined && !(s?.speed && s.speed.length >= 2) && (
          <div className="tile">
            <div className="k">Top speed</div>
            <div className="n" style={{ fontSize: 22 }}>
              {fmt.speed(top)} {fmt.speedU}
            </div>
            <div className="sub">fastest moment</div>
          </div>
        )}
      </div>

      {insight && (
        <div className="notice">
          <Icon name={insight.icon} color={insight.tone === 'low' ? 'var(--amber)' : 'var(--lime)'} />
          <span>{insight.text}</span>
        </div>
      )}
    </div>
  );
}
