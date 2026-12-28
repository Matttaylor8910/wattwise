import { Suspense, lazy, useEffect } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import Sidebar from './components/Sidebar';
import Split from './components/Split';
import { ErrorBoundary, Sk, TabBar, Toasts, toast } from './components/ui';
import { onNotificationNavigate, usePwa } from './lib/pwa';
import Garage from './pages/Garage';
import { Denied, Splash, Unverified } from './pages/Gate';
import SignIn from './pages/SignIn';
import { useAuth } from './state/auth';
import { DataProvider } from './state/data';

const Drives = lazy(() => import('./pages/Drives'));
const DriveDetail = lazy(() => import('./pages/DriveDetail'));
const MapPage = lazy(() => import('./pages/MapPage'));
const Charging = lazy(() => import('./pages/Charging'));
const ChargeDetail = lazy(() => import('./pages/ChargeDetail'));
const Battery = lazy(() => import('./pages/Battery'));
const InsHub = lazy(() => import('./pages/insights/Hub'));
const InsYearReview = lazy(() => import('./pages/insights/YearReview'));
const InsRecords = lazy(() => import('./pages/insights/Records'));
const InsCalendarPage = lazy(() => import('./pages/insights/CalendarPage'));
const InsEfficiency = lazy(() => import('./pages/insights/Efficiency'));
const InsChargingHabits = lazy(() => import('./pages/insights/ChargingHabits'));
const InsParked = lazy(() => import('./pages/insights/Parked'));
const InsTrips = lazy(() => import('./pages/insights/Trips'));
const InsTripDetail = lazy(() => import('./pages/insights/TripDetail'));
const InsPlaces = lazy(() => import('./pages/insights/Places'));
const InsPatterns = lazy(() => import('./pages/insights/Patterns'));
const InsSavings = lazy(() => import('./pages/insights/Savings'));
const InsTimeline = lazy(() => import('./pages/insights/Timeline'));
const Settings = lazy(() => import('./pages/Settings'));
const TeslaCallback = lazy(() => import('./pages/TeslaCallback'));

function PageSkeleton() {
  return (
    <div className="page" aria-busy="true" aria-label="Loading">
      <div className="between">
        <Sk w={140} h={34} />
        <Sk w={120} h={44} r={22} />
      </div>
      <Sk h={64} r={14} />
      <Sk h={150} r={14} />
      <Sk h={56} r={14} />
      <Sk h={56} r={14} />
    </div>
  );
}

function Shell({ tabs = true }: { tabs?: boolean }) {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return (
    <>
      <Sidebar />
      <main className={tabs ? 'app' : 'app app-narrow'}>
        <ErrorBoundary resetKey={pathname}>
          <Suspense fallback={<PageSkeleton />}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>
      {tabs && <TabBar />}
    </>
  );
}

function UpdateWatcher() {
  const { updated } = usePwa();
  const navigate = useNavigate();
  useEffect(() => {
    if (updated) toast('Updated to the latest version.', { sticky: true, action: { label: 'Reload', run: () => window.location.reload() } });
  }, [updated]);
  useEffect(() => onNotificationNavigate((url) => navigate(url)), [navigate]);
  return null;
}

export default function App() {
  const { status } = useAuth();

  let body;
  if (status === 'loading' || status === 'checking') body = <Splash checking={status === 'checking'} />;
  else if (status === 'signedOut') body = <SignIn />;
  else if (status === 'denied') body = <Denied />;
  else if (status === 'unverified') body = <Unverified />;
  else
    body = (
      <DataProvider>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<Garage />} />
            <Route path="drives" element={<Split list={<Drives />} sub="drives" icon="drives" title="Pick a drive" hint="Choose a drive from the list to see its route, speed and battery." />}>
              <Route path=":vin/:id" element={<DriveDetail />} />
            </Route>
            <Route path="map" element={<MapPage />} />
            <Route path="charging" element={<Split list={<Charging />} sub="charges" icon="bolt" title="Pick a session" hint="Choose a charging session from the list to see its power, cost and battery." />}>
              <Route path=":vin/:id" element={<ChargeDetail />} />
            </Route>
            <Route path="battery" element={<Battery />} />
            <Route path="insights/battery" element={<Battery />} />
            <Route path="insights" element={<InsHub />} />
            <Route path="insights/year" element={<InsYearReview />} />
            <Route path="insights/records" element={<InsRecords />} />
            <Route path="insights/calendar" element={<InsCalendarPage />} />
            <Route path="insights/efficiency" element={<InsEfficiency />} />
            <Route path="insights/charging" element={<InsChargingHabits />} />
            <Route path="insights/parked" element={<InsParked />} />
            <Route path="insights/trips" element={<InsTrips />} />
            <Route path="insights/trips/:id" element={<InsTripDetail />} />
            <Route path="insights/places" element={<InsPlaces />} />
            <Route path="insights/patterns" element={<InsPatterns />} />
            <Route path="insights/savings" element={<InsSavings />} />
            <Route path="insights/timeline" element={<InsTimeline />} />
          </Route>
          <Route element={<Shell tabs={false} />}>
            <Route path="settings" element={<Settings />} />
            <Route path="auth/tesla/callback" element={<TeslaCallback />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </DataProvider>
    );

  return (
    <>
      {body}
      <UpdateWatcher />
      <Toasts />
    </>
  );
}
