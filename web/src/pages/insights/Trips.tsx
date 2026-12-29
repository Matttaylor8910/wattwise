import { Fragment, useMemo } from 'react';
import { Link } from 'react-router';
import DayMap from '../../components/DayMap';
import { Headline, How, InsightPage, RowIcon, type Ctx } from '../../components/insights';
import { Empty, ListSkeleton } from '../../components/ui';
import { int } from '../../lib/format';
import { useDoc } from '../../lib/hooks';
import { arr, regionName, type Trip, type TripsDoc } from '../../lib/statsTypes';
import { dayShort } from '../../lib/time';
import { useTripNames, type TripNames } from '../../lib/tripNames';

/** "Jun 3 to 7", "Jun 28 to Jul 2", "Dec 30, 2025 to Jan 2, 2026" */
export function tripDates(t: Trip, withYear = false): string {
  const a = t.startDay;
  const b = t.endDay;
  if (!a) return '';
  if (!b || a === b) return dayShort(a, withYear);
  const crossYear = a.slice(0, 4) !== b.slice(0, 4);
  if (a.slice(0, 7) === b.slice(0, 7)) return `${dayShort(a)} to ${Number(b.slice(8))}${withYear ? `, ${b.slice(0, 4)}` : ''}`;
  return `${dayShort(a, crossYear)} to ${dayShort(b, withYear || crossYear)}`;
}

export const tripTitle = (t: Trip, names?: TripNames): string => (t.id && names?.[t.id]) || t.title || (arr(t.regions).length ? arr(t.regions).map((code) => regionName(code)).join(', ') : 'Road trip');

function Body({ c }: { c: Ctx }) {
  const { vin, fmt, link, stats } = c;
  const { data, loading, error } = useDoc<TripsDoc>(`vehicles/${vin}/stats/trips`);
  const trips = useMemo(() => arr(data?.trips).filter((t) => t.id && t.startDay), [data]);
  const names = useTripNames(vin);

  if (loading) return <ListSkeleton rows={6} />;
  if (!trips.length) {
    return (
      <>
        <Empty title={error ? "Couldn't load trips" : 'No road trips yet'}>
          {error ? 'Check your connection and try again.' : 'A trip shows up here when the car goes 75 miles or more from home, or stays away overnight, and then comes back.'}
        </Empty>
        <How id="trips" />
      </>
    );
  }

  const totalMi = trips.reduce((s, t) => s + (t.distanceMi ?? 0), 0);
  const totalDays = trips.reduce((s, t) => s + (t.days ?? 0), 0);
  const longest = Math.max(1e-9, ...trips.map((t) => t.distanceMi ?? 0));
  const allMi = stats.totals?.distanceMi ?? 0;
  const share = allMi > 0 && totalMi > 0 ? Math.min(100, Math.round((totalMi / allMi) * 100)) : null;

  return (
    <>
      <Headline
        value={int(trips.length)}
        unit={trips.length === 1 ? 'trip' : 'trips'}
        label={`${int(totalDays)} ${totalDays === 1 ? 'day' : 'days'} away${share !== null ? `, ${share}% of all ${fmt.km ? 'kilometers' : 'miles'}` : ''}`}
        right={{ value: `${fmt.dist(totalMi)} ${fmt.dU}`, label: 'on the road' }}
      />
      <div className="tripgrid">
        {trips.map((t, i) => {
          const yr = t.startDay!.slice(0, 4);
          const newYear = i === 0 || trips[i - 1].startDay!.slice(0, 4) !== yr;
          const mi = t.distanceMi ?? 0;
          const top = mi >= longest && trips.length > 1;
          const sub = [tripDates(t), t.driveCount ? `${int(t.driveCount)} ${t.driveCount === 1 ? 'drive' : 'drives'}` : null].filter(Boolean).join(', ');
          return (
            <Fragment key={t.id}>
              {newYear && (
                <h2 className="daysep k" style={i === 0 ? { borderTop: 0, paddingTop: 0 } : undefined}>
                  {yr}
                </h2>
              )}
              <Link className="tripcard" to={link(`/insights/trips/${encodeURIComponent(t.id!)}`)}>
                {t.path && <DayMap polylines={[t.path]} label={`Route of the trip, ${tripDates(t)}`} />}
                <span className="row" style={{ borderTop: 0 }}>
                <RowIcon icon="drives" tone={top ? 'lime' : 'plain'} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="t trunc">{names[t.id!] || tripTitle(t).replace(/,\s*\d+\s+days?$/i, '')}</span>
                  <span className="sub trunc" style={{ display: 'block' }}>
                    {sub}
                  </span>
                </span>
                <span style={{ textAlign: 'right', flex: 'none' }}>
                  <span className="n v">
                    {fmt.dist(mi)} {fmt.dU}
                  </span>
                  <span className="sub soc">
                    <span className="socbar" aria-hidden="true" style={{ width: 56 }}>
                      <i style={{ left: 0, width: `${Math.max(4, (mi / longest) * 100)}%`, background: top ? 'var(--lime)' : 'var(--muted)' }} />
                    </span>
                    {t.days ? `${int(t.days)} ${t.days === 1 ? 'day' : 'days'}` : ''}
                  </span>
                </span>
                </span>
              </Link>
            </Fragment>
          );
        })}
      </div>
      <p className="sub" style={{ lineHeight: 1.45 }}>
        The bar under each distance compares it with the longest trip.{trips.length >= 200 ? ' Showing the latest 200.' : ''}
      </p>
      <How id="trips" n={trips.length} unit="trips" />
    </>
  );
}

export default function Trips() {
  return (
    <InsightPage title="Trips" need="lifetime" tracked>
      {(c) => <Body c={c} />}
    </InsightPage>
  );
}
