import { Suspense, lazy, useEffect } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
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
      <main className="app">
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
            <Route path="drives" element={<Drives />} />
            <Route path="drives/:vin/:id" element={<DriveDetail />} />
            <Route path="map" element={<MapPage />} />
            <Route path="charging" element={<Charging />} />
            <Route path="charging/:vin/:id" element={<ChargeDetail />} />
            <Route path="battery" element={<Battery />} />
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
