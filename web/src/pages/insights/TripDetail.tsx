import { collection, getDocs, limit, orderBy, query, where, Timestamp } from 'firebase/firestore';
import { Fragment, Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { Icon } from '../../components/icons';
import { How, InsightPage, RowIcon, SocBar, type Ctx } from '../../components/insights';
import { Empty, ListSkeleton, Sheet, Sk, Stat, Tile } from '../../components/ui';
import { db } from '../../lib/firebase';
import { int, money, one, placeLine } from '../../lib/format';
import { useDoc } from '../../lib/hooks';
import { arr, regionName, type Trip, type TripsDoc } from '../../lib/statsTypes';
import { addDays, clock, dayFull, dayKey, dayStart, duration } from '../../lib/time';
import type { Charge, Drive } from '../../lib/types';
import { useData } from '../../state/data';
import { TRIP_NAME_MAX, renameTrip, useTripNames } from '../../lib/tripNames';
import { tripDates, tripTitle } from './Trips';

const TripMap = lazy(() => import('../../components/TripMap'));

const MAX_DRIVES = 300;
const MAX_CHARGES = 200;

interface Loaded {
  key: string;
  drives: Drive[];
  charges: Charge[];
  truncated: boolean;
  error: boolean;
}

/** The drives and charges of one trip: two range reads on `startAt`, so no composite index is needed. */
function useTripEvents(vin: string, trip: Trip | undefined, tz: string): { data: Loaded | null; loading: boolean } {
  const key = trip?.id && trip.startDay ? `${vin}|${trip.id}|${trip.startDay}|${trip.endDay ?? ''}|${tz}` : null;
  const [data, setData] = useState<Loaded | null>(null);
  useEffect(() => {
    if (!key || !trip?.startDay) return;
    let gone = false;
    const from = Timestamp.fromDate(dayStart(trip.startDay, tz));
    const to = Timestamp.fromDate(dayStart(addDays(trip.endDay ?? trip.startDay, 1), tz));
    const read = (sub: string, max: number) => getDocs(query(collection(db, 'vehicles', vin, sub), where('startAt', '>=', from), where('startAt', '<', to), orderBy('startAt'), limit(max)));
    Promise.all([read('drives', MAX_DRIVES), read('charges', MAX_CHARGES)])
      .then(([ds, cs]) => {
        if (gone) return;
        let drives = ds.docs.map((d) => ({ ...d.data(), id: d.id }) as Drive);
        const truncated = ds.docs.length >= MAX_DRIVES;
        // The day range can catch errands before leaving and after getting back: keep the trip's own span.
        const a = drives.findIndex((d) => d.id === trip.firstDriveId);
        const b = drives.findIndex((d) => d.id === trip.lastDriveId);
        if (a >= 0 && b >= a) drives = drives.slice(a, b + 1);
        let charges = cs.docs.map((d) => ({ ...d.data(), id: d.id }) as Charge);
        if (a >= 0 && b >= a && drives.length) {
          const t0 = drives[0].startAt.toMillis();
          const last = drives[drives.length - 1];
          const t1 = (last.endAt ?? last.startAt).toMillis();
          charges = charges.filter((c) => c.startAt.toMillis() >= t0 && c.startAt.toMillis() <= t1);
        }
        setData({ key, drives, charges, truncated, error: false });
      })
      .catch((e) => {
        console.warn('trip', e);
        if (!gone) setData({ key, drives: [], charges: [], truncated: false, error: true });
      });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const mine = data && data.key === key ? data : null;
  return { data: mine, loading: !!key && !mine };
}

type Item = { at: number; drive?: Drive; charge?: Charge };

function Body({ c, trip, loading, error }: { c: Ctx; trip: Trip | undefined; loading: boolean; error: boolean }) {
  const { vin, fmt, tz } = c;
  const events = useTripEvents(vin, trip, tz);

  const items = useMemo(() => {
    const out: Item[] = [];
    for (const d of events.data?.drives ?? []) out.push({ at: d.startAt.toMillis(), drive: d });
    for (const ch of events.data?.charges ?? []) out.push({ at: ch.startAt.toMillis(), charge: ch });
    return out.sort((a, b) => a.at - b.at);
  }, [events.data]);
  const polylines = useMemo(() => (events.data?.drives ?? []).map((d) => d.polyline).filter((p): p is string => !!p), [events.data]);

  if (loading) {
    return (
      <div className="col" style={{ gap: 16 }} aria-busy="true" aria-label="Loading">
        <Sk h={50} r={10} />
        <Sk h={240} r={14} />
        <Sk h={120} r={14} />
      </div>
    );
  }
  if (!trip) return <Empty title={error ? "Couldn't load this trip" : 'This trip is gone'}>{error ? 'Check your connection and try again.' : 'Trips are rebuilt every night, so it may have been merged into another. Find it in the list.'}</Empty>;

  const driveS = trip.driveDurationS ?? 0;
  const chargeS = trip.chargeDurationS ?? 0;
  const driveShare = driveS + chargeS > 0 ? (driveS / (driveS + chargeS)) * 100 : 0;
  const hasCost = trip.cost !== undefined && trip.cost > 0;
  const mi = trip.distanceMi ?? 0;
  const noRoutes = !!events.data && !events.data.error && events.data.drives.length > 0 && !polylines.length;

  return (
    <>
      <div className="between clear-rail" style={{ marginTop: -8, gap: 12, alignItems: 'flex-start' }}>
        <div className="sub" style={{ minWidth: 0 }}>
          {tripDates(trip, true)}
          {arr(trip.regions).length > 0 ? `, through ${arr(trip.regions).map((code) => regionName(code, c.stats, c.life)).join(', ').replace(/, ([^,]*)$/, ' and $1')}` : ''}
        </div>
        <Rename vin={c.vin} trip={trip} />
      </div>

      <div className="grid3 clear-rail">
        <Stat size={26} value={fmt.dist(mi)} label={fmt.km ? 'kilometers' : 'miles'} />
        <Stat size={26} value={trip.days !== undefined ? int(trip.days) : '--'} label={trip.days === 1 ? 'day' : 'days'} />
        <Stat size={26} value={trip.driveCount !== undefined ? int(trip.driveCount) : '--'} label={trip.driveCount === 1 ? 'drive' : 'drives'} />
      </div>

      {events.loading ? (
        <Sk h={240} r={14} />
      ) : polylines.length ? (
        <Suspense fallback={<Sk h={240} r={14} />}>
          <TripMap polylines={polylines} />
        </Suspense>
      ) : (
        noRoutes && <p className="sub">No routes were recorded for these drives, so there is no map.</p>
      )}

      {driveS + chargeS > 0 && (
        <div className="col" style={{ gap: 10 }}>
          <div role="img" aria-label={`${Math.round(driveShare)}% of the time driving, ${Math.round(100 - driveShare)}% charging`} style={{ display: 'flex', gap: 3, height: 10 }}>
            {driveS > 0 && <div style={{ width: `${driveShare}%`, minWidth: 6, background: 'var(--lime)', borderRadius: 5 }} />}
            {chargeS > 0 && <div style={{ flex: 1, minWidth: 6, background: 'var(--blue)', borderRadius: 5 }} />}
          </div>
          {(
            [
              ['Driving', driveS, 'var(--lime)', trip.driveCount, 'drive'],
              ['Charging', chargeS, 'var(--blue)', trip.chargeCount, 'stop'],
            ] as const
          ).map(([name, s, color, n, unit]) => (
            <div className="between" key={name} style={{ fontSize: 13 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 8, height: 8, borderRadius: 4, background: color }} />
                {name}
                {n !== undefined ? `, ${int(n)} ${n === 1 ? unit : `${unit}s`}` : ''}
              </span>
              <span className="sub">{s > 0 ? duration(s) : 'none'}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid2">
        <Tile k="Energy" value={trip.kwh !== undefined ? `${int(trip.kwh)} kWh` : '--'} note={trip.chargeCount !== undefined ? `added over ${int(trip.chargeCount)} ${trip.chargeCount === 1 ? 'charge' : 'charges'}` : 'added along the way'} />
        <Tile
          k="Cost"
          value={hasCost ? money(trip.cost) : 'Not recorded'}
          note={hasCost ? (mi > 0 ? `${fmt.centsPer(trip.cost!, mi)} per ${fmt.km ? 'km' : 'mile'}, where a cost is known` : 'where a cost is known') : 'no charge on this trip has a cost'}
        />
        <Tile
          k="Efficiency"
          value={trip.effPct !== undefined ? `${Math.round(trip.effPct)}%` : '--'}
          color={trip.effPct !== undefined && trip.effPct < 70 ? 'var(--amber)' : undefined}
          note={c.stats.totals?.effPct !== undefined ? `of rated range; ${Math.round(c.stats.totals.effPct)}% overall` : 'of rated range'}
        />
        <Tile k="Farthest" value={trip.farthestMi !== undefined ? `${fmt.dist(trip.farthestMi)} ${fmt.dU}` : '--'} note="from home, in a straight line" />
      </div>

      <section className="col" aria-label="Drives and charges on this trip">
        <div className="between" style={{ paddingBottom: 8, minHeight: 44 }}>
          <h2 className="k">Along the way</h2>
          {items.length > 0 && <span className="sub">in order</span>}
        </div>
        {events.loading && <ListSkeleton rows={5} />}
        {events.data?.error && (
          <p className="sub" style={{ padding: '14px 0', borderTop: '1px solid var(--line)' }}>
            Couldn't load the drives. Check your connection.
          </p>
        )}
        {events.data && !events.data.error && !items.length && (
          <p className="sub" style={{ padding: '14px 0', borderTop: '1px solid var(--line)' }}>
            The drives for these days are no longer on record.
          </p>
        )}
        {items.map((it, i) => {
          const day = dayKey(new Date(it.at), tz);
          const newDay = i === 0 || dayKey(new Date(items[i - 1].at), tz) !== day;
          const head = newDay && (
            <h3 className="daysep k" style={i === 0 ? { borderTop: 0, paddingTop: 0 } : undefined}>
              {dayFull(day)}
            </h3>
          );
          if (it.drive) {
            const d = it.drive;
            const place = placeLine(d.startPlace, d.endPlace);
            const low = d.efficiencyPct !== undefined && d.efficiencyPct < 70;
            return (
              <Fragment key={`d${d.id}`}>
                {head}
                <Link className="row" to={`/drives/${vin}/${d.id}`}>
                  <RowIcon icon="drives" tone={low ? 'amber' : 'lime'} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc">
                      {clock(d.startAt.toDate(), tz)}
                      {place && <span className="muted" style={{ fontWeight: 400 }}>{`  ${place}`}</span>}
                    </span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {[duration(d.durationS), d.efficiencyPct !== undefined ? `${Math.round(d.efficiencyPct)}% efficiency` : null].filter(Boolean).join(', ')}
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="n v">{fmt.trip(d.distanceMi)}</span>
                    {d.startBattery !== undefined && d.endBattery !== undefined && (
                      <span className="sub soc">
                        <SocBar from={d.endBattery} to={d.startBattery} color={low ? 'var(--amber)' : 'var(--lime)'} />
                        {Math.round(d.startBattery)} to {Math.round(d.endBattery)}%
                      </span>
                    )}
                  </span>
                </Link>
              </Fragment>
            );
          }
          const ch = it.charge!;
          const dc = ch.type === 'dc';
          const cost = ch.cost !== undefined && ch.cost > 0;
          return (
            <Fragment key={`c${ch.id}`}>
              {head}
              <Link className="row" to={`/charging/${vin}/${ch.id}`}>
                <span className={dc ? 'ricon dc' : 'ricon ac'} aria-hidden="true">
                  <Icon name={dc ? 'bolt' : 'plug'} size={18} />
                </span>
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="t trunc">
                    {clock(ch.startAt.toDate(), tz)}
                    {ch.place && <span className="muted" style={{ fontWeight: 400 }}>{`  ${ch.place}`}</span>}
                  </span>
                  <span className="sub trunc" style={{ display: 'block' }}>
                    {[dc ? 'Fast' : 'AC', ch.durationS ? duration(ch.durationS) : null, ch.maxPowerKw ? `peak ${int(ch.maxPowerKw)} kW` : null, cost ? `${one(ch.energyAddedKwh)} kWh` : null].filter(Boolean).join(', ')}
                  </span>
                </span>
                <span style={{ textAlign: 'right', flex: 'none' }}>
                  <span className="n v">{cost ? money(ch.cost) : `${one(ch.energyAddedKwh)} kWh`}</span>
                  {ch.startBattery !== undefined && ch.endBattery !== undefined && (
                    <span className="sub soc">
                      <SocBar from={ch.startBattery} to={ch.endBattery} color={dc ? 'var(--lime)' : 'var(--blue)'} />
                      {Math.round(ch.startBattery)} to {Math.round(ch.endBattery)}%
                    </span>
                  )}
                </span>
              </Link>
            </Fragment>
          );
        })}
        {events.data?.truncated && (
          <p className="sub" style={{ padding: '14px 0 0', borderTop: '1px solid var(--line)' }}>
            Showing the first {MAX_DRIVES} drives of this trip.
          </p>
        )}
      </section>

      <How id="trips" n={trip.driveCount} unit="drives on this trip" facts={['Totals come from the nightly summary; the list and map are read from the drives themselves.']} />
    </>
  );
}

/** Lets the household give a trip its own name, or go back to the automatic one. */
function Rename({ vin, trip }: { vin: string; trip: Trip }) {
  const names = useTripNames(vin);
  const custom = trip.id ? names[trip.id] : undefined;
  const auto = tripTitle(trip);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!trip.id) return null;
  const save = async (name: string) => {
    setBusy(true);
    setFailed(false);
    try {
      await renameTrip(vin, trip.id!, name);
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        className="btn small"
        style={{ flex: 'none', marginTop: -4 }}
        onClick={() => {
          setValue(custom ?? auto);
          setFailed(false);
          setOpen(true);
        }}
      >
        <Icon name="edit" size={16} /> Rename
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Rename trip">
        <form
          className="col"
          style={{ gap: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            void save(value.trim() === auto ? '' : value);
          }}
        >
          <label className="sub" htmlFor="trip-name">
            Name
          </label>
          <input id="trip-name" className="input" value={value} maxLength={TRIP_NAME_MAX} placeholder={auto} autoFocus enterKeyHint="done" onChange={(e) => setValue(e.target.value)} />
          {failed && (
            <div className="sub" role="alert" style={{ color: 'var(--amber)' }}>
              Couldn't save the name. Check your connection and try again.
            </div>
          )}
          <button className="btn primary" type="submit" disabled={busy}>
            Save
          </button>
          {custom && (
            <button className="btn" type="button" disabled={busy} onClick={() => void save('')}>
              Use the automatic name
            </button>
          )}
        </form>
      </Sheet>
    </>
  );
}

export default function TripDetail() {
  const { id = '' } = useParams();
  const { search } = useLocation();
  const { vehicle } = useData();
  const doc = useDoc<TripsDoc>(vehicle ? `vehicles/${vehicle.vin}/stats/trips` : null);
  const trip = arr(doc.data?.trips).find((t) => t.id === id);
  const names = useTripNames(vehicle?.vin);
  return (
    <InsightPage layout="trip" title={trip ? tripTitle(trip, names) : 'Trip'} need="lifetime" back={{ to: `/insights/trips${search}`, label: 'Trips' }}>
      {(c) => <Body c={c} trip={trip} loading={doc.loading} error={doc.error} />}
    </InsightPage>
  );
}
