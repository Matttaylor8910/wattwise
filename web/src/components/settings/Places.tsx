import { collection, deleteDoc, deleteField, doc, writeBatch } from 'firebase/firestore';
import { Suspense, lazy, useState } from 'react';
import { db, errorMessage } from '../../lib/firebase';
import { useCollection } from '../../lib/hooks';
import type { Place } from '../../lib/types';
import { useData } from '../../state/data';
import { Icon } from '../icons';
import { Sheet, Sk, Spinner, Stepper, Switch, toast } from '../ui';

const PlacePicker = lazy(() => import('../PlacePicker'));

interface Draft {
  id: string | null;
  name: string;
  lat: number | null;
  lng: number | null;
  radiusM: number;
  rate: string;
  isHome: boolean;
}

const blank: Draft = { id: null, name: '', lat: null, lng: null, radiusM: 100, rate: '', isHome: false };

function Editor({ draft, places, onDone }: { draft: Draft; places: Place[]; onDone: () => void }) {
  const { vehicles } = useData();
  const [d, setD] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const rate = d.rate.trim() === '' ? null : Number(d.rate);
  const rateOk = rate === null || (Number.isFinite(rate) && rate >= 0 && rate < 5);
  const ok = d.name.trim().length > 0 && d.lat !== null && d.lng !== null && rateOk;
  // Open the picker near a car when there is nothing else to go on.
  const car = vehicles.find((v) => v.live?.lat !== undefined && v.live?.lng !== undefined)?.live;
  const hint: [number, number] | null = car ? [car.lng!, car.lat!] : places[0] ? [places[0].lng, places[0].lat] : null;

  const locate = () => {
    if (!('geolocation' in navigator)) {
      toast("This device can't share its location.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setD((x) => ({ ...x, lat: pos.coords.latitude, lng: pos.coords.longitude }));
        setLocating(false);
      },
      (err) => {
        setLocating(false);
        toast(err.code === err.PERMISSION_DENIED ? 'Location is blocked for this site. Tap the map instead.' : "Couldn't get your location. Tap the map instead.");
      },
      { enableHighAccuracy: true, timeout: 12000 },
    );
  };

  const save = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      const batch = writeBatch(db);
      const ref = d.id ? doc(db, 'places', d.id) : doc(collection(db, 'places'));
      batch.set(
        ref,
        { name: d.name.trim(), lat: d.lat, lng: d.lng, radiusM: d.radiusM, isHome: d.isHome, ratePerKwh: rate === null ? deleteField() : rate },
        { merge: true },
      );
      // Only one place is home.
      if (d.isHome) for (const p of places) if (p.isHome && p.id !== d.id) batch.set(doc(db, 'places', p.id), { isHome: false }, { merge: true });
      await batch.commit();
      onDone();
    } catch (e) {
      toast(errorMessage(e));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!d.id) return;
    setBusy(true);
    try {
      await deleteDoc(doc(db, 'places', d.id));
      onDone();
    } catch (e) {
      toast(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <form
      className="col"
      style={{ gap: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div>
        <label className="label" htmlFor="place-name">
          Name
        </label>
        <input id="place-name" className="input" value={d.name} maxLength={40} placeholder="Home, Work, Cabin" onChange={(e) => setD({ ...d, name: e.target.value })} autoComplete="off" />
      </div>
      <div className="col" style={{ gap: 8 }}>
        <div className="between">
          <span className="label" style={{ margin: 0 }}>
            {d.lat === null ? 'Tap the map to set the spot' : 'Tap the map to move it'}
          </span>
          <button type="button" className="btn small" onClick={locate} disabled={locating}>
            {locating ? <Spinner /> : <Icon name="locate" size={18} />} Use my location
          </button>
        </div>
        <Suspense fallback={<Sk h={220} r={14} />}>
          <PlacePicker lat={d.lat} lng={d.lng} radiusM={d.radiusM} hint={hint} onPick={(lat, lng) => setD((x) => ({ ...x, lat, lng }))} />
        </Suspense>
      </div>
      <div className="between">
        <div>
          <div style={{ fontWeight: 500 }}>Radius</div>
          <div className="sub">How close counts as being here.</div>
        </div>
        <Stepper label="radius" value={d.radiusM} min={50} max={1000} step={50} format={(v) => `${v} m`} onChange={(v) => setD({ ...d, radiusM: v })} />
      </div>
      <div>
        <label className="label" htmlFor="place-rate">
          Electricity rate, $ per kWh (optional)
        </label>
        <input
          id="place-rate"
          className="input"
          inputMode="decimal"
          placeholder="0.11"
          value={d.rate}
          aria-invalid={!rateOk}
          onChange={(e) => setD({ ...d, rate: e.target.value.replace(/[^\d.]/g, '') })}
          autoComplete="off"
        />
        <div className="sub" style={{ marginTop: 6 }}>
          {rateOk ? 'Charging here is costed at this rate when Tesla reports no price.' : 'Enter a price like 0.11.'}
        </div>
      </div>
      <div className="between">
        <div>
          <div style={{ fontWeight: 500 }}>This is home</div>
          <div className="sub">Used for plug-in reminders and Sentry alerts.</div>
        </div>
        <Switch checked={d.isHome} onChange={(v) => setD({ ...d, isHome: v })} label="This is home" />
      </div>
      <button className="btn primary block" type="submit" disabled={!ok || busy}>
        {busy ? <Spinner /> : d.id ? 'Save place' : 'Add place'}
      </button>
      {d.id &&
        (confirmDelete ? (
          <button type="button" className="btn block danger" onClick={() => void remove()} disabled={busy}>
            Yes, delete {d.name || 'this place'}
          </button>
        ) : (
          <button type="button" className="btn block" onClick={() => setConfirmDelete(true)} disabled={busy}>
            Delete place
          </button>
        ))}
    </form>
  );
}

export default function Places() {
  const { items, loading } = useCollection<Place>('places');
  const [draft, setDraft] = useState<Draft | null>(null);
  const places = [...items].filter((p) => typeof p.lat === 'number' && typeof p.lng === 'number').sort((a, b) => Number(!!b.isHome) - Number(!!a.isHome) || (a.name ?? '').localeCompare(b.name ?? ''));

  return (
    <section className="section" id="places" aria-labelledby="places-h">
      <h2 className="k" id="places-h">
        Places
      </h2>
      <div className="card">
        {loading ? (
          <div className="set">
            <Sk w={140} h={16} />
          </div>
        ) : places.length === 0 ? (
          <div className="set">
            <div className="d" style={{ margin: 0 }}>
              Name the spots you park and charge, like Home. Drives and charges there get the name, and charging can be costed at your rate.
            </div>
          </div>
        ) : (
          places.map((p) => (
            <button
              key={p.id}
              className="set"
              style={{ width: '100%', background: 'none', border: 0, borderTop: undefined, textAlign: 'left' }}
              onClick={() => setDraft({ id: p.id, name: p.name ?? '', lat: p.lat, lng: p.lng, radiusM: p.radiusM ?? 100, rate: p.ratePerKwh !== undefined ? String(p.ratePerKwh) : '', isHome: !!p.isHome })}
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', minWidth: 0 }}>
                <Icon name={p.isHome ? 'garage' : 'pin'} color="var(--muted)" />
                <div style={{ minWidth: 0 }}>
                  <div className="t trunc">{p.name || 'Unnamed'}</div>
                  <div className="d">
                    {p.radiusM ?? 100} m{p.ratePerKwh !== undefined ? `, $${p.ratePerKwh.toFixed(2)} per kWh` : ''}
                    {p.isHome ? ', home' : ''}
                  </div>
                </div>
              </div>
              <Icon name="right" color="var(--muted)" />
            </button>
          ))
        )}
      </div>
      <button className="btn block" onClick={() => setDraft({ ...blank, isHome: places.length === 0 })}>
        <Icon name="plus" size={18} /> Add a place
      </button>
      <Sheet open={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit place' : 'New place'}>
        {draft && <Editor key={draft.id ?? 'new'} draft={draft} places={places} onDone={() => setDraft(null)} />}
      </Sheet>
    </section>
  );
}
