import { Link } from 'react-router';
import { int } from '../lib/format';
import { useDoc } from '../lib/hooks';
import { arr, type TripsDoc } from '../lib/statsTypes';
import { useTripNames } from '../lib/tripNames';
import type { Vehicle } from '../lib/types';
import { useData } from '../state/data';
import DayMap from './DayMap';
import { Icon } from './icons';

/** A way into Trips from the everyday screens: the latest trip, its route and how many there are. Nothing until a trip exists. */
export default function TripsLink({ v }: { v: Vehicle }) {
  const { fmt } = useData();
  const { data } = useDoc<TripsDoc>(`vehicles/${v.vin}/stats/trips`);
  const names = useTripNames(v.vin);
  const trips = arr(data?.trips).filter((t) => t.id && t.startDay);
  const t = trips[0];
  if (!t) return null;
  const name = names[t.id!] || (t.title ?? 'Road trip').replace(/,\s*\d+\s+days?$/i, '');
  return (
    <Link className="card tripslink" to={`/insights/trips?v=${encodeURIComponent(v.vin)}`} aria-label={`Trips: ${int(trips.length)}, latest ${name}`}>
      {t.path && <DayMap polylines={[t.path]} label="" />}
      <span className="row" style={{ borderTop: 0, padding: '8px 14px' }}>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span className="k" style={{ display: 'block' }}>
            Trips
          </span>
          <span className="trunc" style={{ display: 'block', fontSize: 14, marginTop: 2 }}>
            {int(trips.length)} {trips.length === 1 ? 'trip' : 'trips'}, latest {name}
            {t.distanceMi ? `, ${fmt.dist(t.distanceMi)} ${fmt.dU}` : ''}
          </span>
        </span>
        <Icon name="right" size={16} color="var(--muted)" />
      </span>
    </Link>
  );
}
