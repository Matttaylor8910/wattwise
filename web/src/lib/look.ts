import type { Timestamp } from 'firebase/firestore';
import { useMemo } from 'react';
import { useCollection, useDoc } from './hooks';
import type { Model, Vehicle } from './types';

/**
 * How a car looks and what is bolted to it. The contract is docs/SETUP.md:
 * `vehicles/{vin}/prefs/look` and `vehicles/{vin}/fitments/{id}`.
 */

export type Finish = 'gloss' | 'satin';

export interface Look {
  /** `#RRGGBB` */
  color: string;
  colorName?: string;
  finish: Finish;
  updatedAt?: Timestamp;
}

export type FitmentKind = 'rack' | 'tent' | 'wheels' | 'other';
export type WheelStyle = 'stock' | 'allterrain' | 'winter' | 'aero';

export interface Fitment {
  id: string;
  kind: FitmentKind;
  name: string;
  /** Wheel art style, for kind 'wheels'. */
  style?: string;
  /** `YYYY-MM-DD`, household timezone. */
  fittedOn: string;
  /** Absent while it is still on the car. */
  removedOn?: string;
  note?: string;
  createdAt?: Timestamp;
  createdBy?: string;
}

export const WHEEL_STYLES: { value: WheelStyle; label: string }[] = [
  { value: 'stock', label: 'Stock' },
  { value: 'allterrain', label: 'All-terrain' },
  { value: 'winter', label: 'Winter' },
  { value: 'aero', label: 'Aero' },
];

export const isWheelStyle = (s: unknown): s is WheelStyle => typeof s === 'string' && WHEEL_STYLES.some((w) => w.value === s);

/** What each model wears until someone picks a color. */
const FACTORY: Record<Model, Look> = {
  cybertruck: { color: '#B4B8BC', colorName: 'Stainless steel', finish: 'satin' },
  models: { color: '#3D4147', colorName: 'Midnight Silver', finish: 'gloss' },
  model3: { color: '#E9E9E4', colorName: 'Pearl White', finish: 'gloss' },
  modelx: { color: '#E9E9E4', colorName: 'Pearl White', finish: 'gloss' },
  modely: { color: '#3D4147', colorName: 'Midnight Silver', finish: 'gloss' },
  unknown: { color: '#8D939B', colorName: 'Silver', finish: 'gloss' },
};

export const factoryLook = (model: Model | undefined): Look => FACTORY[model ?? 'unknown'] ?? FACTORY.unknown;

export const isHex = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-fA-F]{6}$/.test(s);

/** What is on the car on `day` (default: now): the open fitments, or those whose period covers the day. */
export function setupOn(fitments: Fitment[], day?: string): { rack?: Fitment; tent?: Fitment; wheels?: Fitment; other: Fitment[] } {
  const on = fitments.filter((f) => (day ? f.fittedOn <= day && (!f.removedOn || f.removedOn > day) : !f.removedOn));
  const pick = (kind: FitmentKind) => on.filter((f) => f.kind === kind).sort((a, b) => b.fittedOn.localeCompare(a.fittedOn))[0];
  return { rack: pick('rack'), tent: pick('tent'), wheels: pick('wheels'), other: on.filter((f) => f.kind === 'other') };
}

export function useLook(v: Vehicle | null | undefined): Look & { loading: boolean; saved: boolean } {
  const { data, loading } = useDoc<Partial<Look>>(v ? `vehicles/${v.vin}/prefs/look` : null);
  return useMemo(() => {
    const base = factoryLook(v?.model);
    if (!data || !isHex(data.color)) return { ...base, loading, saved: false };
    return { color: data.color, colorName: data.colorName, finish: data.finish === 'satin' ? 'satin' : 'gloss', loading, saved: true };
  }, [data, loading, v?.model]);
}

/** Every fitment of a car, newest first. A handful of documents, so they are read whole. */
export function useFitments(vin: string | null | undefined): { fitments: Fitment[]; loading: boolean; error: boolean } {
  const { items, loading, error } = useCollection<Fitment>(vin ? `vehicles/${vin}/fitments` : null);
  return useMemo(() => {
    const fitments = items.filter((f) => typeof f.fittedOn === 'string' && typeof f.name === 'string').sort((a, b) => b.fittedOn.localeCompare(a.fittedOn) || a.name.localeCompare(b.name));
    return { fitments, loading, error };
  }, [items, loading, error]);
}

/** The art props for a car as it stands today: paint, finish and whatever is fitted. */
export function useCarLook(v: Vehicle | null | undefined) {
  const look = useLook(v);
  const { fitments } = useFitments(v?.vin);
  return useMemo(() => {
    const now = setupOn(fitments);
    return {
      model: v?.model,
      color: look.color,
      finish: look.finish,
      rack: !!now.rack || !!now.tent,
      tent: !!now.tent,
      wheels: isWheelStyle(now.wheels?.style) ? now.wheels.style : ('stock' as WheelStyle),
    };
  }, [look.color, look.finish, fitments, v?.model]);
}
