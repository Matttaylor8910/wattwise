import { Component, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ErrorInfo, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router';
import { useMonthly } from '../lib/hooks';
import { useData, vehicleLabel, type YearChoice } from '../state/data';
import { Icon, type IconName } from './icons';

/* ---------- Tab bar ---------- */

export const TABS: { to: string; label: string; icon: IconName }[] = [
  { to: '/', label: 'Garage', icon: 'garage' },
  { to: '/drives', label: 'Drives', icon: 'drives' },
  { to: '/map', label: 'Map', icon: 'map' },
  { to: '/charging', label: 'Charging', icon: 'bolt' },
  { to: '/insights', label: 'Insights', icon: 'insights' },
];

export function TabBar() {
  // Battery health lives under Insights but keeps its old address.
  const { pathname } = useLocation();
  const inInsights = pathname === '/battery';
  return (
    <nav className="tabbar" aria-label="Main">
      {TABS.map((t) => (
        <NavLink key={t.to} to={t.to} end={t.to === '/'} viewTransition className={({ isActive }) => (isActive || (inInsights && t.to === '/insights') ? 'tab active' : 'tab')}>
          <Icon name={t.icon} size={22} />
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}

/* ---------- Skeleton ---------- */

export function Sk({ w = '100%', h = 16, r = 8, style }: { w?: number | string; h?: number | string; r?: number; style?: CSSProperties }) {
  return <span className="sk" aria-hidden="true" style={{ width: w, height: h, borderRadius: r, ...style }} />;
}

export function ListSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div className="row" key={i}>
          <span className="col" style={{ gap: 6 }}>
            <Sk w={90} h={15} />
            <Sk w={150} h={12} />
          </span>
          <span className="col" style={{ gap: 6, alignItems: 'flex-end' }}>
            <Sk w={60} h={17} />
            <Sk w={70} h={12} />
          </span>
        </div>
      ))}
    </div>
  );
}

/* ---------- Empty and error states ---------- */

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="card col" style={{ gap: 8, padding: 20, alignItems: 'flex-start' }}>
      <h2 className="n" style={{ fontSize: 18 }}>
        {title}
      </h2>
      {children && (
        <p className="sub" style={{ lineHeight: 1.5 }}>
          {children}
        </p>
      )}
      {action && <div style={{ marginTop: 8 }}>{action}</div>}
    </div>
  );
}

export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
    // A lazy chunk from a replaced build no longer exists: one reload picks up the new version.
    if (/dynamically imported module|Importing a module script failed|Failed to fetch/i.test(error.message)) {
      const key = 'ww.reloaded';
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, '1');
        window.location.reload();
      }
    }
  }
  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page">
        <Empty
          title="Something broke on this screen"
          action={
            <button className="btn" onClick={() => window.location.reload()}>
              Reload
            </button>
          }
        >
          The rest of the app is fine. Reloading usually clears it.
        </Empty>
      </div>
    );
  }
}

/* ---------- Sheet ---------- */

export function Sheet({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className="inner">
          <div className="between">
            <h2 className="n" style={{ fontSize: 20 }}>
              {title}
            </h2>
            <button className="iconbtn" style={{ marginRight: -10 }} aria-label="Close" onClick={onClose}>
              <Icon name="close" />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

/* ---------- Small controls ---------- */

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" className="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} />;
}

export function Stepper({
  value,
  onChange,
  min,
  max,
  step = 1,
  format,
  label,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  format: (v: number) => string;
  label: string;
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v * 1000) / 1000));
  return (
    <span className="stepper" role="group" aria-label={label}>
      <button type="button" aria-label={`Lower ${label}`} disabled={value <= min} onClick={() => onChange(clamp(value - step))}>
        −
      </button>
      <output aria-live="polite">{format(value)}</output>
      <button type="button" aria-label={`Raise ${label}`} disabled={value >= max} onClick={() => onChange(clamp(value + step))}>
        +
      </button>
    </span>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <span className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button type="button" key={o.value} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </span>
  );
}

export function Spinner() {
  return <span className="spin" role="status" aria-label="Working" />;
}

/* ---------- Toasts ---------- */

interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  sticky?: boolean;
}
let toasts: Toast[] = [];
let nextId = 1;
const subs = new Set<() => void>();
const emit = () => subs.forEach((s) => s());

export function toast(text: string, opts: { action?: Toast['action']; sticky?: boolean } = {}): void {
  const t: Toast = { id: nextId++, text, ...opts };
  toasts = [...toasts.filter((x) => x.text !== text), t].slice(-3);
  emit();
  if (!opts.sticky) {
    setTimeout(() => {
      toasts = toasts.filter((x) => x.id !== t.id);
      emit();
    }, 4500);
  }
}

export function Toasts() {
  const list = useSyncExternalStore(
    (l) => {
      subs.add(l);
      return () => subs.delete(l);
    },
    () => toasts,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div className="toast" key={t.id}>
          <span>{t.text}</span>
          {t.action && <button onClick={t.action.run}>{t.action.label}</button>}
        </div>
      ))}
    </div>
  );
}

/* ---------- Vehicle and year filter ---------- */

/** The year actually in effect: the hand-picked one when it has data, else the latest year with data. */
export function useYear(years: number[], loading: boolean): YearChoice | null {
  const { yearChoice } = useData();
  if (yearChoice === 'all') return 'all';
  if (yearChoice !== null && years.includes(yearChoice)) return yearChoice;
  if (years.length) return years[0];
  return loading ? null : 'all';
}

export function FilterButton({ withYear = true }: { withYear?: boolean }) {
  const { vehicles, vehicle, setVin, setYearChoice } = useData();
  const { years, loading } = useMonthly(withYear ? vehicle?.vin : undefined);
  const year = useYear(years, loading);
  const [open, setOpen] = useState(false);
  if (!vehicle) return null;
  const yearText = year === 'all' ? 'All time' : year;
  return (
    <>
      <button className="pill filter" style={{ minWidth: 0, flex: '0 1 auto' }} onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span className="trunc" style={{ maxWidth: 150 }}>
          {vehicle.name}
          {withYear && year !== null ? `, ${yearText}` : ''}
        </span>
        {vehicle.sold && <span className="badge">Sold</span>}
        <Icon name="down" size={16} />
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title={withYear ? 'Vehicle and year' : 'Vehicle'}>
        <div className="col" style={{ gap: 8 }}>
          <div className="k">Vehicle</div>
          <div className="pills wrap">
            {vehicles.map((v) => (
              <button
                key={v.vin}
                className={v.vin === vehicle.vin ? 'pill on' : 'pill'}
                aria-pressed={v.vin === vehicle.vin}
                onClick={() => {
                  setVin(v.vin);
                  if (!withYear) setOpen(false);
                }}
              >
                {vehicleLabel(v)}
              </button>
            ))}
          </div>
        </div>
        {withYear && (
          <div className="col" style={{ gap: 8 }}>
            <div className="k">Year</div>
            <div className="pills wrap">
              {years.map((y) => (
                <button
                  key={y}
                  className={y === year ? 'pill on' : 'pill'}
                  aria-pressed={y === year}
                  onClick={() => {
                    setYearChoice(y);
                    setOpen(false);
                  }}
                >
                  {y}
                </button>
              ))}
              {years.length !== 1 && (
                <button
                  className={year === 'all' ? 'pill on' : 'pill'}
                  aria-pressed={year === 'all'}
                  onClick={() => {
                    setYearChoice('all');
                    setOpen(false);
                  }}
                >
                  All time
                </button>
              )}
            </div>
            {!years.length && !loading && <p className="sub">Nothing recorded for {vehicle.name} yet.</p>}
          </div>
        )}
      </Sheet>
    </>
  );
}

export function Stat({ value, label, size = 24, color }: { value: ReactNode; label: string; size?: number; color?: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="n trunc" style={{ fontSize: size, color }}>
        {value}
      </div>
      <div className="sub">{label}</div>
    </div>
  );
}

export function Tile({ k, value, note, to, color }: { k: string; value: ReactNode; note?: ReactNode; to?: string; color?: string }) {
  const body = (
    <>
      <div className="k">{k}</div>
      <div className="n trunc" style={{ fontSize: 22, color }}>
        {value}
      </div>
      {note !== undefined && <div className="sub">{note}</div>}
    </>
  );
  return to ? (
    <NavLink to={to} viewTransition className="tile">
      {body}
    </NavLink>
  ) : (
    <div className="tile">{body}</div>
  );
}
