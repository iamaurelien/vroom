import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { AuthStatus } from '../shared/auth-api.ts';
import { APP_NAME, APP_SHORT_NAME, DEFAULT_LOCALE, DEFAULT_TIME_ZONE } from '../shared/brand.ts';
import type { TeslaStatus } from '../shared/tesla-setup.ts';
import { apiTeslaStatus, onUnauthenticated } from './api.ts';
import { getAuthStatus } from './auth.ts';
import { LocationIndicator } from './components/HostedAccount.tsx';
import { TabBar } from './components/TabBar.tsx';
import { TeslaProblemBanner } from './components/TeslaAccount.tsx';
import { ErrorState, OfflineBanner } from './components/Ui.tsx';
import { I18nProvider, useT } from './lib/i18n.tsx';
import { SettingsProvider } from './lib/settings-context.tsx';
import { navigate, ROUTES, useRoute } from './router.ts';
import { ChargesView } from './views/Charges.tsx';
import { ConnectView } from './views/Connect.tsx';
import { LiveView } from './views/Live.tsx';
import { LoginView } from './views/Login.tsx';
import { MapView } from './views/Map.tsx';
import { SettingsView } from './views/Settings.tsx';
import { SetupView } from './views/Setup.tsx';
import { StatsView } from './views/Stats.tsx';
import { TripsView } from './views/Trips.tsx';

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const loadAuth = useCallback(async () => {
    setBootError(null);
    try {
      const status = await getAuthStatus();
      setAuth(status);
    } catch {
      setBootError('server');
    }
  }, []);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

  useEffect(() => {
    return onUnauthenticated(() => {
      setAuth((prev) => ({
        authenticated: false,
        setupRequired: prev?.setupRequired ?? false,
        canAddPasskey: false,
        appName: prev?.appName ?? APP_NAME,
        appShortName: prev?.appShortName ?? APP_SHORT_NAME,
        locale: prev?.locale ?? DEFAULT_LOCALE,
        timeZone: prev?.timeZone ?? DEFAULT_TIME_ZONE,
      }));
      navigate(ROUTES.login, true);
    });
  }, []);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: unknown; url?: unknown } | null;
      if (msg?.type === 'vroom:navigate' && typeof msg.url === 'string' && msg.url.startsWith('/')) {
        navigate(msg.url);
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, []);

  const handleAuthSuccess = useCallback(async () => {
    await loadAuth();
    navigate(ROUTES.car, true);
  }, [loadAuth]);

  const handleLogout = useCallback(() => {
    setAuth((prev) => ({
      authenticated: false,
      setupRequired: prev?.setupRequired ?? false,
      canAddPasskey: false,
      appName: prev?.appName ?? APP_NAME,
      appShortName: prev?.appShortName ?? APP_SHORT_NAME,
      locale: prev?.locale ?? DEFAULT_LOCALE,
      timeZone: prev?.timeZone ?? DEFAULT_TIME_ZONE,
    }));
    navigate(ROUTES.login, true);
  }, []);

  return (
    <I18nProvider timeZone={auth?.timeZone ?? DEFAULT_TIME_ZONE}>
      <AppShell
        auth={auth}
        bootError={bootError}
        loadAuth={loadAuth}
        onAuthSuccess={handleAuthSuccess}
        onLogout={handleLogout}
      />
    </I18nProvider>
  );
}

function AppShell({
  auth,
  bootError,
  loadAuth,
  onAuthSuccess,
  onLogout,
}: {
  auth: AuthStatus | null;
  bootError: string | null;
  loadAuth: () => Promise<void>;
  onAuthSuccess: () => Promise<void>;
  onLogout: () => void;
}) {
  const route = useRoute();
  const t = useT();
  const [tesla, setTesla] = useState<TeslaStatus | null>(null);
  const isConnect = route === ROUTES.connect || route === ROUTES.teslaCallback;

  const authenticated = auth?.authenticated === true;
  const loadTesla = useCallback(async () => {
    setTesla(await apiTeslaStatus());
  }, []);
  // Reloaded when the owner leaves the connection screen, so the banner and Settings follow.
  useEffect(() => {
    if (!authenticated || isConnect) return;
    // Best effort: without it the app simply shows no connection state.
    loadTesla().catch(() => {});
  }, [authenticated, isConnect, loadTesla]);

  // A new install has nothing to show yet: go straight to the connection, once per visit.
  const offered = useRef(false);
  useEffect(() => {
    if (offered.current || !tesla?.enabled) return;
    offered.current = true;
    if (tesla.step !== 'done' && !tesla.problem && route === ROUTES.car) navigate(ROUTES.connect, true);
  }, [tesla, route]);

  if (bootError && !auth) {
    return (
      <div class="shell">
        <OfflineBanner />
        <div class="view view--center">
          <ErrorState message={t('common.serverUnreachable')} onRetry={loadAuth} />
        </div>
      </div>
    );
  }

  if (!auth) {
    return (
      <div class="shell">
        <OfflineBanner />
        <div class="view view--center">
          <output class="boot-spinner" aria-label={t('common.loading')} />
        </div>
      </div>
    );
  }

  if (route === ROUTES.setup || auth.setupRequired) {
    return (
      <div class="shell">
        <OfflineBanner />
        <SetupView appName={auth.appName} setupRequired={auth.setupRequired} onSuccess={onAuthSuccess} />
      </div>
    );
  }

  if (!auth.authenticated || route === ROUTES.login) {
    return (
      <div class="shell">
        <OfflineBanner />
        <LoginView appName={auth.appName} onSuccess={onAuthSuccess} />
      </div>
    );
  }

  if (isConnect) {
    return (
      <div class="shell">
        <OfflineBanner />
        <ConnectView />
      </div>
    );
  }

  const isMap = route === ROUTES.map;
  const isSettings = route === ROUTES.settings;
  const isCharging = route === ROUTES.charging || route === ROUTES.charges;
  const isActivity = route === ROUTES.trips || route === ROUTES.parking || route === ROUTES.sentry;

  return (
    <SettingsProvider authenticated={auth.authenticated}>
      <div class="shell">
        <OfflineBanner />
        <TeslaProblemBanner status={tesla} />
        <LocationIndicator status={tesla} />
        <main class={isMap ? 'content content--map' : isSettings ? 'content content--settings' : 'content'}>
          {route === ROUTES.car && <LiveView appName={auth.appName} />}
          {route === ROUTES.map && <MapView />}
          {isActivity && <TripsView route={route} />}
          {isCharging && <ChargesView />}
          {route === ROUTES.stats && <StatsView />}
          {isSettings && <SettingsView authStatus={auth} tesla={tesla} onTeslaChange={loadTesla} onLogout={onLogout} />}
        </main>
        {!isSettings && <TabBar route={route} />}
      </div>
    </SettingsProvider>
  );
}
