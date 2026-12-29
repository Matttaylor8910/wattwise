import { deleteField, doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { db } from './firebase';
import { useDoc } from './hooks';

/**
 * Names the household gave its trips, in `vehicles/{vin}/prefs/trips` as `{ names: { [tripId]: name } }`.
 * Kept apart from `stats/trips`, which is rebuilt every night. A trip's id is the second its first drive began.
 */
export type TripNames = Record<string, string>;

const NONE: TripNames = {};
export const TRIP_NAME_MAX = 60;

export function useTripNames(vin: string | null | undefined): TripNames {
  const { data } = useDoc<{ names?: TripNames }>(vin ? `vehicles/${vin}/prefs/trips` : null);
  return data?.names ?? NONE;
}

/** Saves a name for one trip. An empty name goes back to the automatic one. */
export function renameTrip(vin: string, id: string, name: string): Promise<void> {
  const v = name.trim().slice(0, TRIP_NAME_MAX);
  return setDoc(doc(db, 'vehicles', vin, 'prefs', 'trips'), { names: { [id]: v || deleteField() }, updatedAt: serverTimestamp() }, { merge: true });
}
