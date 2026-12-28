import { addDoc, collection, deleteDoc, deleteField, doc, serverTimestamp, setDoc, updateDoc, writeBatch, type Timestamp } from 'firebase/firestore';
import { db } from './firebase';
import type { Finish, Fitment, FitmentKind, Look } from './look';
import type { Model } from './types';

/** Writing looks and fitments, and the checks the security rules cannot make. Contract: docs/SETUP.md. */

export interface Paint {
  name: string;
  color: string;
  finish: Finish;
}

const FACTORY: Paint[] = [
  { name: 'Pearl White', color: '#E9E9E4', finish: 'gloss' },
  { name: 'Solid Black', color: '#0B0B0C', finish: 'gloss' },
  { name: 'Midnight Silver', color: '#3D4147', finish: 'gloss' },
  { name: 'Stealth Gray', color: '#4D5055', finish: 'gloss' },
  { name: 'Quicksilver', color: '#9EA3A8', finish: 'gloss' },
  { name: 'Deep Blue', color: '#1F3F8F', finish: 'gloss' },
  { name: 'Ultra Red', color: '#A8141E', finish: 'gloss' },
];
const WRAPS: Paint[] = [
  { name: 'Satin black', color: '#1A1B1D', finish: 'satin' },
  { name: 'Satin white', color: '#E8E8E4', finish: 'satin' },
  { name: 'Satin gray', color: '#565A60', finish: 'satin' },
  { name: 'Olive', color: '#565C44', finish: 'satin' },
  { name: 'Desert tan', color: '#B5A688', finish: 'satin' },
  { name: 'Slate blue', color: '#465A72', finish: 'satin' },
];

/** A short list of factory colors and common wraps, by model. Anything else goes through the custom color. */
export function paints(model: Model | undefined): Paint[] {
  if (model === 'cybertruck') return [{ name: 'Stainless steel', color: '#B4B8BC', finish: 'satin' }, ...WRAPS, { name: 'Gloss black', color: '#0B0B0C', finish: 'gloss' }, { name: 'Ultra Red', color: '#A8141E', finish: 'gloss' }];
  return [...FACTORY, ...WRAPS.slice(0, 3)];
}

export const KIND_LABEL: Record<FitmentKind, string> = { rack: 'Roof rack', tent: 'Rooftop tent', wheels: 'Wheels', other: 'Accessory' };

/** Names offered with one tap. Free text is always allowed. */
export function nameIdeas(kind: FitmentKind, model: Model | undefined): string[] {
  const truck = model === 'cybertruck';
  if (kind === 'rack') return truck ? ['Mars roof rack'] : ['Roof rack'];
  if (kind === 'tent') return truck ? ['Aeroblade tent'] : ['Rooftop tent'];
  if (kind === 'wheels') return ['Stock wheels', 'Winter set', 'All-terrain set'];
  return ['Bike rack', 'Cargo box', 'Tonneau cover'];
}

export const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s) && !Number.isNaN(Date.parse(s));

export interface FitmentDraft {
  id?: string;
  kind: FitmentKind;
  name: string;
  style?: string;
  fittedOn: string;
  removedOn?: string;
  note?: string;
}

/** Why this fitment cannot be saved, in plain words, or null when it can. `all` is the car's other fitments. */
export function checkFitment(d: FitmentDraft, all: Fitment[], today: string): string | null {
  const name = d.name.trim();
  if (!name) return 'Give it a name.';
  if (name.length > 60) return 'Keep the name under 60 characters.';
  if ((d.note ?? '').length > 280) return 'Keep the note under 280 characters.';
  if (!isDay(d.fittedOn)) return 'Pick the day it went on.';
  if (d.fittedOn > today) return "That day hasn't happened yet.";
  if (d.removedOn !== undefined) {
    if (!isDay(d.removedOn)) return 'Pick the day it came off.';
    if (d.removedOn > today) return "That day hasn't happened yet.";
    if (d.removedOn < d.fittedOn) return 'It cannot come off before it went on.';
  }
  const others = all.filter((f) => f.kind === d.kind && f.id !== d.id);
  if (d.kind === 'wheels' || d.kind === 'rack' || d.kind === 'tent') {
    if (!d.removedOn && others.some((f) => !f.removedOn)) return d.kind === 'wheels' ? 'Another wheel set is still on the car. Give this one an end day, or swap from the Wheels row.' : `Another ${KIND_LABEL[d.kind].toLowerCase()} is still fitted. Mark that one removed first.`;
  }
  if (d.kind === 'wheels') {
    const end = d.removedOn ?? '9999-12-31';
    const clash = others.find((f) => d.fittedOn < (f.removedOn ?? '9999-12-31') && f.fittedOn < end);
    if (clash) return `That overlaps ${clash.name} (${clash.fittedOn} to ${clash.removedOn ?? 'now'}). Only one wheel set is on the car at a time.`;
  }
  return null;
}

const clean = (d: FitmentDraft) => ({
  kind: d.kind,
  name: d.name.trim(),
  fittedOn: d.fittedOn,
  ...(d.kind === 'wheels' && d.style ? { style: d.style } : {}),
  ...(d.removedOn ? { removedOn: d.removedOn } : {}),
  ...(d.note?.trim() ? { note: d.note.trim() } : {}),
});

export async function saveLook(vin: string, look: Pick<Look, 'color' | 'finish' | 'colorName'>): Promise<void> {
  await setDoc(doc(db, 'vehicles', vin, 'prefs', 'look'), { color: look.color.toUpperCase(), finish: look.finish, ...(look.colorName ? { colorName: look.colorName.slice(0, 40) } : {}), updatedAt: serverTimestamp() });
}

export const resetLook = (vin: string): Promise<void> => deleteDoc(doc(db, 'vehicles', vin, 'prefs', 'look'));

export async function addFitment(vin: string, d: FitmentDraft, uid: string): Promise<void> {
  await addDoc(collection(db, 'vehicles', vin, 'fitments'), { ...clean(d), createdAt: serverTimestamp(), createdBy: uid });
}

/** A new wheel set goes on: the set that was on comes off the same day, in one write. */
export async function swapWheels(vin: string, d: FitmentDraft, open: Fitment | undefined, uid: string): Promise<void> {
  const batch = writeBatch(db);
  if (open) batch.update(doc(db, 'vehicles', vin, 'fitments', open.id), { removedOn: d.fittedOn });
  batch.set(doc(collection(db, 'vehicles', vin, 'fitments')), { ...clean(d), createdAt: serverTimestamp(), createdBy: uid });
  await batch.commit();
}

export async function updateFitment(vin: string, id: string, d: FitmentDraft): Promise<void> {
  const c = clean(d);
  await updateDoc(doc(db, 'vehicles', vin, 'fitments', id), {
    name: c.name,
    fittedOn: c.fittedOn,
    style: 'style' in c ? c.style : deleteField(),
    removedOn: 'removedOn' in c ? c.removedOn : deleteField(),
    note: 'note' in c ? c.note : deleteField(),
  });
}

export const removeFitment = (vin: string, id: string, day: string): Promise<void> => updateDoc(doc(db, 'vehicles', vin, 'fitments', id), { removedOn: day });
export const deleteFitment = (vin: string, id: string): Promise<void> => deleteDoc(doc(db, 'vehicles', vin, 'fitments', id));

/* ---------- vehicles/{vin}/stats/setup ---------- */

export interface SetupPeriod {
  key?: string;
  label?: string;
  from?: string;
  to?: string;
  fitmentIds?: string[];
  mi?: number;
  drives?: number;
  netWhPerMi?: number;
  tempAdjWhPerMi?: number;
  avgTempC?: number;
  enough?: boolean;
}
export interface SetupByFitment {
  id?: string;
  name?: string;
  kind?: string;
  miFitted?: number;
  withWhPerMi?: number;
  withoutWhPerMi?: number;
  deltaPct?: number;
  enough?: boolean;
}
export interface SetupStats {
  updatedAt?: Timestamp;
  periods?: SetupPeriod[];
  byFitment?: SetupByFitment[];
}

/** The days the setup changed, with what happened, oldest first: for markers on timelines. */
export function setupChanges(fitments: Fitment[]): { day: string; label: string }[] {
  const by = new Map<string, string[]>();
  const add = (day: string, text: string) => by.set(day, [...(by.get(day) ?? []), text]);
  for (const f of fitments) {
    add(f.fittedOn, `${f.name} on`);
    // A wheel set coming off is the next one going on; saying both is noise.
    if (f.removedOn && !(f.kind === 'wheels' && fitments.some((o) => o.kind === 'wheels' && o.fittedOn === f.removedOn))) add(f.removedOn, `${f.name} off`);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, texts]) => ({ day, label: texts.join(', ') }));
}
