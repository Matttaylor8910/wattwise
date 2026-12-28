import { useLayoutEffect, useRef } from 'react';

/** True when the person has asked the system for less motion: nothing counts up, draws in or pulses. */
export const reducedMotion = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Figures that have already counted up this session, so going back to a screen does not replay them. */
const seen = new Set<string>();
const whole = (n: number): string => Math.round(n).toLocaleString('en-US');

/**
 * A number that counts up once, the first time its screen shows it (`id` names the figure), and
 * glides to a new value when the data changes. The text is written straight to the DOM, so a
 * count never re-renders anything.
 */
export function Count({ value, format = whole, id, ms = 520 }: { value: number; format?: (n: number) => string; id?: string; ms?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  const fmt = useRef(format);
  fmt.current = format;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = shown.current === null;
    const from = first ? 0 : shown.current!;
    shown.current = value;
    const replay = first && !!id && seen.has(id);
    if (id) seen.add(id);
    if (reducedMotion() || from === value || replay || !Number.isFinite(value)) {
      el.textContent = fmt.current(value);
      return;
    }
    let raf = 0;
    let done = false;
    const t0 = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / (first ? ms : 380));
      el.textContent = fmt.current(from + (value - from) * (1 - Math.pow(1 - p, 3)));
      if (p < 1) raf = requestAnimationFrame(step);
      else done = true;
    };
    el.textContent = fmt.current(from);
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      // Cut short (a remount, or React's development double run): let the next run start over.
      if (!done && first) {
        shown.current = null;
        if (id) seen.delete(id);
      }
    };
  }, [value, id, ms]);

  return <span ref={ref}>{format(value)}</span>;
}
