import { NavLink, useLocation, useNavigate, useSearchParams } from 'react-router';
import { MODEL_NAMES } from '../lib/format';
import { Mark } from '../pages/Gate';
import { useData } from '../state/data';
import CarThumb from './CarThumb';
import { Icon } from './icons';
import { TABS } from './ui';

/**
 * Desktop navigation (1024 px and up; hidden by CSS below that, where the tab bar is used).
 * Holds the five destinations, the vehicle everything else is showing, and Settings.
 */
export default function Sidebar() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { vehicles, vehicle, setVin } = useData();
  // Battery health lives under Insights but keeps its old address.
  const inInsights = pathname === '/battery';
  // Trips is filed under Insights, and has its own entry here.
  const inTrips = pathname.startsWith('/insights/trips');

  const pick = (vin: string) => {
    if (vin === vehicle?.vin) return;
    setVin(vin);
    // A drive, charge or trip belongs to one car: go back to that section's list.
    const detail = /^\/(drives|charging)\/[^/]+\/[^/]+/.exec(pathname);
    if (detail) navigate(`/${detail[1]}`);
    else if (/^\/insights\/trips\/./.test(pathname)) navigate(`/insights/trips?v=${encodeURIComponent(vin)}`);
    else if (params.has('v'))
      // Insights keeps the car in the URL.
      setParams(
        (p) => {
          p.set('v', vin);
          return p;
        },
        { replace: true },
      );
  };

  return (
    <aside className="sidebar">
      <NavLink to="/" className="wordmark" aria-label="Wattwise, Garage">
        <Mark size={32} />
        <span>Wattwise</span>
      </NavLink>
      <nav className="sidenav" aria-label="Main">
        {TABS.flatMap((t) => {
          const on = (isActive: boolean) => (t.to === '/insights' ? (isActive && !inTrips) || inInsights : isActive);
          const item = (
            <NavLink key={t.to} to={t.to} end={t.to === '/'} viewTransition className={({ isActive }) => (on(isActive) ? 'sidelink active' : 'sidelink')}>
              <Icon name={t.icon} size={20} />
              {t.label}
            </NavLink>
          );
          if (t.to !== '/drives') return [item];
          return [
            item,
            <NavLink key="trips" to={vehicle ? `/insights/trips?v=${encodeURIComponent(vehicle.vin)}` : '/insights/trips'} viewTransition className={inTrips ? 'sidelink active' : 'sidelink'}>
              <Icon name="flag" size={20} />
              Trips
            </NavLink>,
          ];
        })}
      </nav>
      {vehicles.length > 0 && (
        <div className="sidecars" role="group" aria-label="Vehicle">
          <div className="k">Vehicle</div>
          {vehicles.map((v) => {
            const on = v.vin === vehicle?.vin;
            return (
              <button key={v.vin} type="button" className={on ? 'sidecar on' : 'sidecar'} aria-pressed={on} onClick={() => pick(v.vin)}>
                <CarThumb v={v} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="trunc" style={{ display: 'block' }}>
                    {v.name}
                  </span>
                  <span className="sub trunc" style={{ display: 'block', fontSize: 12 }}>
                    {[v.year, MODEL_NAMES[v.model ?? 'unknown'] ?? 'Tesla'].filter(Boolean).join(' ')}
                  </span>
                </span>
                {v.sold && <span className="badge">Sold</span>}
              </button>
            );
          })}
        </div>
      )}
      <NavLink to="/settings" viewTransition className={({ isActive }) => (isActive ? 'sidelink active foot' : 'sidelink foot')}>
        <Icon name="gear" size={20} />
        Settings
      </NavLink>
    </aside>
  );
}
