import { collection, deleteField, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { DEFAULT_CONFIG, DEFAULT_SETTINGS, withDefaults } from '../lib/defaults';
import { db } from '../lib/firebase';
import { formatters, type Fmt } from '../lib/format';
import type { AppConfig, Settings, Vehicle } from '../lib/types';
import { useAuth } from './auth';

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type YearChoice = number | 'all';

interface DataValue {
  /** Active vehicles first, sold ones last. */
  vehicles: Vehicle[];
  vehiclesLoading: boolean;
  vehiclesError: boolean;
  /** The selected vehicle, shared by every screen. */
  vehicle: Vehicle | null;
  setVin: (vin: string) => void;
  /** Year filter chosen by hand; null means "the latest year that has data". */
  yearChoice: YearChoice | null;
  setYearChoice: (y: YearChoice | null) => void;
  settings: Settings;
  updateSettings: (patch: DeepPartial<Settings>) => Promise<void>;
  setDefaultVin: (vin: string | null) => Promise<void>;
  config: AppConfig;
  tz: string;
  fmt: Fmt;
  anyLinked: boolean;
}

const Ctx = createContext<DataValue | null>(null);
const VIN_KEY = 'ww.vin';

export function vehicleLabel(v: Vehicle): string {
  return v.sold ? `${v.name} (sold)` : v.name;
}

export function DataProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const uid = user?.uid;
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [vehiclesLoading, setVehiclesLoading] = useState(true);
  const [vehiclesError, setVehiclesError] = useState(false);
  const [stored, setStored] = useState<unknown>(undefined);
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [picked, setPicked] = useState<string | null>(() => sessionStorage.getItem(VIN_KEY));
  const [yearChoice, setYearChoice] = useState<YearChoice | null>(null);

  useEffect(
    () =>
      onSnapshot(
        collection(db, 'vehicles'),
        { includeMetadataChanges: true },
        (snap) => {
          const list = snap.docs.map((d) => {
            const data = d.data() as Partial<Vehicle>;
            return { ...data, vin: d.id, name: data.name || 'Tesla' } as Vehicle;
          });
          list.sort((a, b) => Number(!!a.sold) - Number(!!b.sold) || Number(!b.linked) - Number(!a.linked) || a.name.localeCompare(b.name));
          setVehicles(list);
          setVehiclesError(false);
          // An empty answer from the local cache says nothing yet; wait for the server.
          if (!(snap.empty && snap.metadata.fromCache && navigator.onLine)) setVehiclesLoading(false);
        },
        (e) => {
          console.warn('vehicles', e);
          setVehiclesError(true);
          setVehiclesLoading(false);
        },
      ),
    [],
  );

  useEffect(() => {
    if (!uid) return;
    return onSnapshot(
      doc(db, 'users', uid),
      (snap) => setStored(snap.data()?.settings),
      (e) => console.warn('settings', e),
    );
  }, [uid]);

  useEffect(
    () =>
      onSnapshot(
        doc(db, 'config', 'app'),
        (snap) => setConfig(withDefaults(DEFAULT_CONFIG, snap.data())),
        (e) => console.warn('config', e),
      ),
    [],
  );

  const settings = useMemo(() => withDefaults(DEFAULT_SETTINGS, stored), [stored]);

  const vehicle = useMemo(() => {
    if (!vehicles.length) return null;
    const byVin = (vin?: string | null) => (vin ? vehicles.find((v) => v.vin === vin) : undefined);
    const preferred = byVin(settings.defaultVin);
    return byVin(picked) ?? (preferred && !preferred.sold ? preferred : undefined) ?? vehicles.find((v) => !v.sold) ?? vehicles[0];
  }, [vehicles, picked, settings.defaultVin]);

  const setVin = useCallback((vin: string) => {
    sessionStorage.setItem(VIN_KEY, vin);
    setPicked(vin);
    setYearChoice(null);
  }, []);

  const updateSettings = useCallback(
    async (patch: DeepPartial<Settings>) => {
      if (!uid) return;
      // Firestore applies the write locally first, so the listener above updates the UI at once.
      await setDoc(doc(db, 'users', uid), { settings: patch }, { merge: true });
    },
    [uid],
  );

  const setDefaultVin = useCallback(
    async (vin: string | null) => {
      if (!uid) return;
      await setDoc(doc(db, 'users', uid), { settings: { defaultVin: vin ?? deleteField() } }, { merge: true });
    },
    [uid],
  );

  const fmt = useMemo(() => formatters(settings.units), [settings.units.distance, settings.units.temperature]); // eslint-disable-line react-hooks/exhaustive-deps

  const value = useMemo<DataValue>(
    () => ({
      vehicles,
      vehiclesLoading,
      vehiclesError,
      vehicle,
      setVin,
      yearChoice,
      setYearChoice,
      settings,
      updateSettings,
      setDefaultVin,
      config,
      tz: config.timezone,
      fmt,
      anyLinked: vehicles.some((v) => v.linked && !v.sold),
    }),
    [vehicles, vehiclesLoading, vehiclesError, vehicle, setVin, yearChoice, settings, updateSettings, setDefaultVin, config, fmt],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useData(): DataValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useData outside DataProvider');
  return v;
}
