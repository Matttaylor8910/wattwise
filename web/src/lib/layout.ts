import { useSyncExternalStore } from 'react';
import type { Vehicle } from './types';

/**
 * Breakpoints, shared with styles.css: under 700 px is the phone layout, 700 to 1023 px is the
 * tablet layout (bottom tab bar, two-column grids), 1024 px and up is the desktop layout (sidebar).
 */
export const TABLET = '(min-width: 700px)';
export const DESKTOP = '(min-width: 1024px)';

const queries = new Map<string, MediaQueryList>();
function mq(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || !window.matchMedia) return null;
  let m = queries.get(query);
  if (!m) queries.set(query, (m = window.matchMedia(query)));
  return m;
}

export function matches(query: string): boolean {
  return mq(query)?.matches ?? false;
}

/** Live media query. Used where a layout mounts different components, not just different styles. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const m = mq(query);
      m?.addEventListener('change', notify);
      return () => m?.removeEventListener('change', notify);
    },
    () => matches(query),
    () => false,
  );
}

/**
 * Height for a chart drawn `width` px wide. Phones keep the designed height; on tablet and desktop
 * a chart grows with its width, up to twice the designed height, so a wide panel never holds a sliver.
 */
export function chartHeight(base: number, width: number): number {
  if (!matches(TABLET)) return base;
  return Math.round(base * Math.min(2, Math.max(1, width / 360)));
}

const NO_TRIM = new Set(['', 'default', 'unknown', 'none', 'null', 'undefined', 'n/a']);

/** Tesla's trim code, or undefined when it says nothing ("DEFAULT", empty, unknown). */
export function trimLabel(trim: string | undefined | null): string | undefined {
  const t = (trim ?? '').trim();
  return NO_TRIM.has(t.toLowerCase()) ? undefined : t;
}

/** The one sentence shown wherever a section is empty because the car was never tracked. */
export const HISTORY_ONLY = 'Only Supercharger sessions are known for this car';

export const isHistoryOnly = (v: Vehicle | null | undefined): boolean => !!v?.historyOnly;
