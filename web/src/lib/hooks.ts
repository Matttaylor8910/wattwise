import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
  Timestamp,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { db } from './firebase';
import { yearStart } from './time';
import type { Monthly } from './types';

export interface DocState<T> {
  data: T | null;
  loading: boolean;
  error: boolean;
}

/** Live document. `path` null means "not yet". */
export function useDoc<T>(path: string | null): DocState<T> {
  const [state, setState] = useState<DocState<T> & { path: string | null }>({ data: null, loading: true, error: false, path });
  useEffect(() => {
    if (!path) return;
    return onSnapshot(
      doc(db, path),
      { includeMetadataChanges: true },
      (snap) => {
        // A miss from the local cache is not an answer while the server can still be asked.
        if (!snap.exists() && snap.metadata.fromCache && navigator.onLine) return;
        setState({ data: snap.exists() ? ({ id: snap.id, ...snap.data() } as T) : null, loading: false, error: false, path });
      },
      (e) => {
        console.warn(path, e);
        setState({ data: null, loading: false, error: true, path });
      },
    );
  }, [path]);
  if (state.path !== path) return { data: null, loading: true, error: false };
  return state;
}

/** Live query over a small collection (monthly docs, places, recent items). */
export function useCollection<T>(path: string | null, constraints: QueryConstraint[] = [], key = ''): { items: T[]; loading: boolean; error: boolean } {
  const id = path ? `${path}|${key}` : null;
  const [state, setState] = useState<{ items: T[]; loading: boolean; error: boolean; id: string | null }>({ items: [], loading: true, error: false, id });
  useEffect(() => {
    if (!path) return;
    return onSnapshot(
      query(collection(db, path), ...constraints),
      { includeMetadataChanges: true },
      (snap) => {
        if (snap.empty && snap.metadata.fromCache && navigator.onLine) return;
        setState({ items: snap.docs.map((d) => ({ ...d.data(), id: d.id }) as T), loading: false, error: false, id });
      },
      (e) => {
        console.warn(path, e);
        setState({ items: [], loading: false, error: true, id });
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (state.id !== id) return { items: [], loading: true, error: false };
  return state;
}

/** Every monthly aggregate for a vehicle, oldest first. Small (one doc per month), so it is read whole. */
export function useMonthly(vin: string | undefined): { months: Monthly[]; years: number[]; loading: boolean } {
  const { items, loading } = useCollection<Monthly>(vin ? `vehicles/${vin}/monthly` : null);
  return useMemo(() => {
    const months = items
      .map((m) => ({ ...m, month: m.month ?? (m as unknown as { id: string }).id }))
      .filter((m) => /^\d{4}-\d{2}$/.test(m.month))
      .map((m) => ({ ...m, year: m.year ?? Number(m.month.slice(0, 4)) }))
      .sort((a, b) => a.month.localeCompare(b.month));
    const years = [...new Set(months.map((m) => m.year))].sort((a, b) => b - a);
    return { months, years, loading };
  }, [items, loading]);
}

const PAGE = 40;

/**
 * Drives or charges, newest first, a page at a time. The year filter is a range on `startAt`
 * (the year's bounds in the household timezone), so it needs no composite index.
 */
export function usePaged<T>(vin: string | undefined, sub: 'drives' | 'charges', year: number | 'all' | null, tz: string) {
  const key = vin && year !== null ? `${vin}|${sub}|${year}|${tz}` : null;
  const [state, setState] = useState<{ key: string | null; items: T[]; loading: boolean; more: boolean; error: boolean }>({
    key,
    items: [],
    loading: true,
    more: false,
    error: false,
  });
  const cursor = useRef<QueryDocumentSnapshot | null>(null);
  const seq = useRef(0);
  const loadingMore = useRef(false);

  const load = useCallback(
    async (reset: boolean) => {
      if (!key || !vin || year === null) return;
      if (!reset && loadingMore.current) return;
      // A reset supersedes anything in flight; a stale page is dropped when it lands.
      const mine = reset ? ++seq.current : seq.current;
      if (reset) cursor.current = null;
      else loadingMore.current = true;
      setState((s) => (reset || s.key !== key ? { key, items: [], loading: true, more: false, error: false } : { ...s, loading: true, error: false }));
      try {
        const parts: QueryConstraint[] = [];
        if (year !== 'all') {
          parts.push(where('startAt', '>=', Timestamp.fromDate(yearStart(year, tz))), where('startAt', '<', Timestamp.fromDate(yearStart(year + 1, tz))));
        }
        parts.push(orderBy('startAt', 'desc'));
        if (cursor.current) parts.push(startAfter(cursor.current));
        parts.push(limit(PAGE));
        const snap = await getDocs(query(collection(db, 'vehicles', vin, sub), ...parts));
        if (mine !== seq.current) return;
        cursor.current = snap.docs[snap.docs.length - 1] ?? cursor.current;
        const page = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as T);
        setState((s) => ({ key, items: s.key === key && !reset ? [...s.items, ...page] : page, loading: false, more: snap.docs.length === PAGE, error: false }));
      } catch (e) {
        console.warn(sub, e);
        if (mine === seq.current) setState((s) => ({ ...s, key, loading: false, error: true }));
      } finally {
        if (!reset) loadingMore.current = false;
      }
    },
    [key, vin, sub, year, tz],
  );

  useEffect(() => {
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const loadMore = useCallback(() => void load(false), [load]);
  if (state.key !== key) return { items: [] as T[], loading: true, more: false, error: false, loadMore };
  return { items: state.items, loading: state.loading, more: state.more, error: state.error, loadMore };
}

/** Calls `fn` when the returned ref's element scrolls into view. */
export function useInView(fn: () => void, enabled: boolean) {
  const saved = useRef(fn);
  saved.current = fn;
  const [el, setEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!el || !enabled || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && saved.current(), { rootMargin: '600px' });
    io.observe(el);
    return () => io.disconnect();
  }, [el, enabled]);
  return setEl;
}

/** Re-renders on an interval, for "3 min ago" labels. */
export function useNow(ms = 30000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
