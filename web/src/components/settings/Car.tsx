import '../../settings.css';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/firebase';
import { WHEEL_STYLES, isHex, isWheelStyle, setupOn, useFitments, useLook, type Finish, type Fitment, type FitmentKind, type WheelStyle } from '../../lib/look';
import { KIND_LABEL, addFitment, checkFitment, deleteFitment, nameIdeas, paints, removeFitment, resetLook, saveLook, swapWheels, updateFitment, type FitmentDraft } from '../../lib/setup';
import { dayKey, dayShort } from '../../lib/time';
import type { Vehicle } from '../../lib/types';
import { useAuth } from '../../state/auth';
import { useData } from '../../state/data';
import CarArt from '../CarArt';
import { Icon, type IconName } from '../icons';
import { Segmented, Sheet, Sk, toast } from '../ui';

const KIND_ICON: Record<FitmentKind, IconName> = { rack: 'rack', tent: 'tent', wheels: 'gauge', other: 'plus' };

const span = (f: Fitment): string => {
  const sameYear = f.removedOn?.slice(0, 4) === f.fittedOn.slice(0, 4);
  return f.removedOn ? `${dayShort(f.fittedOn, !sameYear)} to ${dayShort(f.removedOn, true)}` : `Since ${dayShort(f.fittedOn, true)}`;
};

function LookCard({ v, fitments }: { v: Vehicle; fitments: Fitment[] }) {
  const look = useLook(v);
  // What the hand is on right now; the saved look catches up a moment later.
  const [draft, setDraft] = useState<{ color: string; finish: Finish; colorName?: string } | null>(null);
  const [hex, setHex] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setDraft(null);
    setHex('');
    return () => window.clearTimeout(timer.current);
  }, [v.vin]);

  const now = draft ?? look;
  const on = setupOn(fitments);
  const list = paints(v.model);
  const preset = list.find((p) => p.color.toUpperCase() === now.color.toUpperCase() && p.finish === now.finish);
  const name = preset?.name ?? now.colorName ?? 'Custom color';

  const commit = (next: { color: string; finish: Finish; colorName?: string }, wait = 0) => {
    setDraft(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      saveLook(v.vin, next).catch((e) => {
        setDraft(null);
        toast(errorMessage(e));
      });
    }, wait);
  };

  return (
    <section className="section" id="look" aria-labelledby="look-h">
      <h2 className="k" id="look-h">
        Look
      </h2>
      <div className="card col" style={{ gap: 14, padding: 14 }}>
        <div className="look-stage depth">
          <CarArt model={v.model} color={now.color} finish={now.finish} rack={!!on.rack || !!on.tent} tent={!!on.tent} wheels={isWheelStyle(on.wheels?.style) ? on.wheels.style : 'stock'} mode="parked" label={`${v.name} in ${name}`} />
        </div>
        <div className="between" style={{ gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div className="t" style={{ fontSize: 15, fontWeight: 600 }}>
              {name}
            </div>
            <div className="sub">{now.finish === 'satin' ? 'Satin finish' : 'Gloss finish'}</div>
          </div>
          <Segmented
            label="Finish"
            value={now.finish}
            options={[
              { value: 'gloss', label: 'Gloss' },
              { value: 'satin', label: 'Satin' },
            ]}
            onChange={(finish) => commit({ color: now.color, finish, colorName: list.find((p) => p.color.toUpperCase() === now.color.toUpperCase() && p.finish === finish)?.name ?? now.colorName })}
          />
        </div>
        <div className="swatches" role="group" aria-label="Color">
          {list.map((p) => (
            <button key={p.name} type="button" className={`swatch ${p.finish}`} style={{ ['--c' as string]: p.color }} aria-label={`${p.name}, ${p.finish}`} title={p.name} aria-pressed={preset === p} onClick={() => commit({ color: p.color, finish: p.finish, colorName: p.name })} />
          ))}
          <label className={`swatch custom${preset ? '' : ' on'}`} title="Custom color">
            <input
              type="color"
              aria-label="Custom color"
              value={now.color}
              onChange={(e) => {
                setHex('');
                commit({ color: e.target.value.toUpperCase(), finish: now.finish, colorName: 'Custom color' }, 350);
              }}
            />
            <Icon name="paint" size={16} />
          </label>
        </div>
        <div className="hrow">
          <input
            className="input hex"
            aria-label="Color as a hex code"
            inputMode="text"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={7}
            placeholder="#RRGGBB"
            value={hex || now.color.toUpperCase()}
            onChange={(e) => {
              const raw = e.target.value.trim();
              const val = raw.startsWith('#') ? raw : `#${raw}`;
              setHex(val);
              if (isHex(val)) commit({ color: val.toUpperCase(), finish: now.finish, colorName: 'Custom color' }, 350);
            }}
            onBlur={() => setHex('')}
          />
          <span className="sub grow">Any color works. Wraps count.</span>
          {look.saved && (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                window.clearTimeout(timer.current);
                setDraft(null);
                setHex('');
                resetLook(v.vin).catch((e) => toast(errorMessage(e)));
              }}
            >
              Reset
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

type Form = { mode: 'add'; kind: FitmentKind } | { mode: 'edit'; fitment: Fitment } | { mode: 'remove'; fitment: Fitment };

function FitmentForm({ v, form, fitments, onDone }: { v: Vehicle; form: Form; fitments: Fitment[]; onDone: () => void }) {
  const { tz } = useData();
  const { user } = useAuth();
  const today = dayKey(new Date(), tz);
  const editing = form.mode === 'edit' ? form.fitment : null;
  const kind: FitmentKind = form.mode === 'add' ? form.kind : form.fitment.kind;
  const ideas = nameIdeas(kind, v.model);
  const openWheels = fitments.find((f) => f.kind === 'wheels' && !f.removedOn);

  const [name, setName] = useState(editing?.name ?? (kind === 'rack' || kind === 'tent' ? ideas[0] : ''));
  const [style, setStyle] = useState<WheelStyle>(isWheelStyle(editing?.style) ? editing.style : 'stock');
  const [fittedOn, setFittedOn] = useState(editing?.fittedOn ?? today);
  const [still, setStill] = useState(editing ? !editing.removedOn : true);
  const [removedOn, setRemovedOn] = useState(form.mode === 'remove' ? today : (editing?.removedOn ?? today));
  const [note, setNote] = useState(editing?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (p: Promise<void>, done: string) => {
    setBusy(true);
    // Firestore resolves a write when the server has it; offline it is queued, so do not hold the sheet open for it.
    p.catch((e) => toast(errorMessage(e)));
    toast(done);
    onDone();
  };

  if (form.mode === 'remove') {
    const f = form.fitment;
    const bad = removedOn < f.fittedOn ? 'It cannot come off before it went on.' : removedOn > today ? "That day hasn't happened yet." : null;
    return (
      <>
        <p className="sub" style={{ lineHeight: 1.5 }}>
          {f.name} has been on since {dayShort(f.fittedOn, true)}. Efficiency from this day on counts as without it.
        </p>
        <label>
          <span className="label">Came off on</span>
          <input className="input" type="date" value={removedOn} min={f.fittedOn} max={today} onChange={(e) => setRemovedOn(e.target.value)} />
        </label>
        {bad && <p className="formerr">{bad}</p>}
        <button className="btn block primary" disabled={busy || !!bad || !removedOn} onClick={() => run(removeFitment(v.vin, f.id, removedOn), `${f.name} marked removed`)}>
          Mark removed
        </button>
      </>
    );
  }

  const draft: FitmentDraft = { id: editing?.id, kind, name, style: kind === 'wheels' ? style : undefined, fittedOn, removedOn: editing && !still ? removedOn : undefined, note };
  // A new wheel set takes the place of the one that is on, so that one is not a clash.
  const swapping = !editing && kind === 'wheels' && !!openWheels;
  const others = swapping ? fitments.map((f) => (f.id === openWheels.id ? { ...f, removedOn: fittedOn } : f)) : fitments;
  const submit = () => {
    const problem = swapping && fittedOn <= openWheels.fittedOn ? `${openWheels.name} went on ${dayShort(openWheels.fittedOn, true)}. Pick a later day, or edit that set in the history.` : checkFitment(draft, others, today);
    setError(problem);
    if (problem) return;
    if (editing) return run(updateFitment(v.vin, editing.id, draft), 'Saved');
    if (!user) return;
    if (kind === 'wheels') return run(swapWheels(v.vin, draft, openWheels, user.uid), `${name.trim()} fitted`);
    run(addFitment(v.vin, draft, user.uid), `${name.trim()} fitted`);
  };

  return (
    <>
      <label>
        <span className="label">Name</span>
        <input className="input" value={name} maxLength={60} placeholder={ideas[0]} onChange={(e) => setName(e.target.value)} />
      </label>
      {!editing && ideas.length > 0 && (
        <div className="hrow" style={{ flexWrap: 'wrap', gap: 8, marginTop: -6 }}>
          {ideas.map((i) => (
            <button key={i} type="button" className={`pill${name === i ? ' on' : ''}`} onClick={() => setName(i)}>
              {i}
            </button>
          ))}
        </div>
      )}
      {kind === 'wheels' && (
        <div>
          <span className="label">Style</span>
          <div className="wheelpick" role="group" aria-label="Wheel style">
            {WHEEL_STYLES.map((w) => (
              <button key={w.value} type="button" aria-pressed={style === w.value} onClick={() => setStyle(w.value)}>
                <span className="wp" aria-hidden="true">
                  <CarArt model={v.model} color="#8D939B" finish="satin" wheels={w.value} mode="parked" />
                </span>
                <span>{w.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="dates">
        <label>
          <span className="label">Went on</span>
          <input className="input" type="date" value={fittedOn} max={today} onChange={(e) => setFittedOn(e.target.value)} />
        </label>
        {editing && !still && (
          <label>
            <span className="label">Came off</span>
            <input className="input" type="date" value={removedOn} min={fittedOn} max={today} onChange={(e) => setRemovedOn(e.target.value)} />
          </label>
        )}
      </div>
      {editing && (
        <label className="hrow" style={{ minHeight: 44 }}>
          <input type="checkbox" className="check" checked={still} onChange={(e) => setStill(e.target.checked)} />
          <span>Still on the car</span>
        </label>
      )}
      <label>
        <span className="label">Note, optional</span>
        <input className="input" value={note} maxLength={280} placeholder={kind === 'wheels' ? 'Tire model, size, pressure' : 'Anything worth remembering'} onChange={(e) => setNote(e.target.value)} />
      </label>
      {swapping && (
        <p className="sub" style={{ lineHeight: 1.5 }}>
          {openWheels.name} comes off the same day.
        </p>
      )}
      {error && (
        <p className="formerr" role="alert">
          {error}
        </p>
      )}
      <button className="btn block primary" disabled={busy} onClick={submit}>
        {editing ? 'Save' : kind === 'wheels' && openWheels ? 'Swap wheels' : 'Mark fitted'}
      </button>
      {editing &&
        (confirmDelete ? (
          <button className="btn block danger" disabled={busy} onClick={() => run(deleteFitment(v.vin, editing.id), 'Deleted')}>
            Delete for good
          </button>
        ) : (
          <button className="btn block" onClick={() => setConfirmDelete(true)}>
            Delete this entry
          </button>
        ))}
    </>
  );
}

function SetupCard({ v, fitments, loading }: { v: Vehicle; fitments: Fitment[]; loading: boolean }) {
  const [form, setForm] = useState<Form | null>(null);
  const on = setupOn(fitments);

  const slot = (kind: 'rack' | 'tent', f: Fitment | undefined) => (
    <div className="set">
      <span className={`ricon ${f ? 'plain' : ''}`} aria-hidden>
        <Icon name={KIND_ICON[kind]} size={18} />
      </span>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="t">{f ? f.name : KIND_LABEL[kind]}</div>
        <div className="d">{f ? span(f) : 'Not fitted'}</div>
      </div>
      {f ? (
        <button className="btn small" onClick={() => setForm({ mode: 'remove', fitment: f })}>
          Remove
        </button>
      ) : (
        <button className="btn small" onClick={() => setForm({ mode: 'add', kind })}>
          Fit
        </button>
      )}
    </div>
  );

  const title = !form ? '' : form.mode === 'remove' ? `Remove ${form.fitment.name}?` : form.mode === 'edit' ? `Edit ${KIND_LABEL[form.fitment.kind].toLowerCase()}` : form.kind === 'wheels' ? (on.wheels ? 'Swap wheels' : 'Add a wheel set') : form.kind === 'other' ? 'Add an accessory' : `Fit a ${KIND_LABEL[form.kind].toLowerCase()}`;

  return (
    <section className="section" id="setup" aria-labelledby="setup-h">
      <h2 className="k" id="setup-h">
        Setup
      </h2>
      <div className="card">
        {loading ? (
          <div className="col" style={{ gap: 10, padding: '14px 0' }}>
            <Sk h={34} />
            <Sk h={34} />
            <Sk h={34} />
          </div>
        ) : (
          <>
            {slot('rack', on.rack)}
            {slot('tent', on.tent)}
            <div className="set">
              <span className={`ricon ${on.wheels ? 'plain' : ''}`} aria-hidden>
                <Icon name="gauge" size={18} />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="t">{on.wheels ? on.wheels.name : 'Wheels'}</div>
                <div className="d">{on.wheels ? `${WHEEL_STYLES.find((w) => w.value === on.wheels?.style)?.label ?? 'Wheels'}. ${span(on.wheels)}` : 'Add the set that is on now to start tracking swaps.'}</div>
              </div>
              <button className="btn small" onClick={() => setForm({ mode: 'add', kind: 'wheels' })}>
                {on.wheels ? 'Swap' : 'Add'}
              </button>
            </div>
            {on.other.map((f) => (
              <div className="set" key={f.id}>
                <span className="ricon plain" aria-hidden>
                  <Icon name="plus" size={18} />
                </span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="t">{f.name}</div>
                  <div className="d">{span(f)}</div>
                </div>
                <button className="btn small" onClick={() => setForm({ mode: 'remove', fitment: f })}>
                  Remove
                </button>
              </div>
            ))}
            <div className="set">
              <div>
                <div className="d" style={{ marginTop: 0 }}>
                  Anything else that changes drag or weight: a bike rack, a cargo box, a bed cover.
                </div>
              </div>
              <button className="btn small" onClick={() => setForm({ mode: 'add', kind: 'other' })}>
                Add
              </button>
            </div>
          </>
        )}
      </div>
      <p className="sub" style={{ marginTop: 8, lineHeight: 1.5 }}>
        Dates let Wattwise compare efficiency with and without each one. You can backdate.
      </p>

      {fitments.length > 0 && (
        <>
          <h3 className="k" style={{ marginTop: 18 }}>
            History
          </h3>
          <div className="card">
            {fitments.map((f) => (
              <button type="button" className="set hist" key={f.id} onClick={() => setForm({ mode: 'edit', fitment: f })} aria-label={`Edit ${f.name}, ${span(f)}`}>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="t">
                    {f.name}
                    {!f.removedOn && <span className="tagon">On now</span>}
                  </div>
                  <div className="d">
                    {KIND_LABEL[f.kind]}. {span(f)}
                    {f.note ? `. ${f.note}` : ''}
                  </div>
                </div>
                <Icon name="edit" size={17} color="var(--muted)" />
              </button>
            ))}
          </div>
        </>
      )}

      <Sheet open={!!form} onClose={() => setForm(null)} title={title}>
        {form && <FitmentForm key={form.mode + ('fitment' in form ? form.fitment.id : form.kind)} v={v} form={form} fitments={fitments} onDone={() => setForm(null)} />}
      </Sheet>
    </section>
  );
}

/** Per-car settings: how it looks, and what is bolted to it. */
export default function Car() {
  const { vehicles, vehicle } = useData();
  const [vin, setVin] = useState<string | null>(null);
  const v = vehicles.find((x) => x.vin === vin) ?? vehicle ?? vehicles[0];
  const { fitments, loading } = useFitments(v?.vin);
  if (!v) return null;
  return (
    <>
      {vehicles.length > 1 && (
        <div className="pills carpick" role="group" aria-label="Car to set up">
          {vehicles.map((x) => (
            <button key={x.vin} type="button" className={`pill${x.vin === v.vin ? ' on' : ''}`} aria-pressed={x.vin === v.vin} onClick={() => setVin(x.vin)}>
              {x.name}
            </button>
          ))}
        </div>
      )}
      <LookCard v={v} fitments={fitments} />
      {!v.historyOnly && <SetupCard v={v} fitments={fitments} loading={loading} />}
    </>
  );
}
