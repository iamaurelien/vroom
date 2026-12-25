import { useEffect, useState } from 'preact/hooks';

/** Client routes (history API). Keep in sync with server/http/static.ts SPA_ROUTES. */
export const ROUTES = {
  live: '/',
  car: '/',
  map: '/map',
  trips: '/trips',
  parking: '/parking',
  sentry: '/sentry',
  charging: '/charging',
  /** Legacy alias kept working; normalized to /charging on load. */
  charges: '/charges',
  stats: '/stats',
  settings: '/settings',
  login: '/login',
  setup: '/setup',
  connect: '/connect',
  /** Where Tesla sends the browser back after sign-in. */
  teslaCallback: '/tesla/callback',
} as const;
export type RoutePath = (typeof ROUTES)[keyof typeof ROUTES];

const KNOWN = new Set<string>(Object.values(ROUTES));

function normalize(pathname: string): RoutePath {
  if (pathname === ROUTES.charges) return ROUTES.charging;
  return (KNOWN.has(pathname) ? pathname : ROUTES.car) as RoutePath;
}

function splitTarget(rawTarget: string): { path: RoutePath; search: string; hash: string } {
  const hashIdx = rawTarget.indexOf('#');
  const hash = hashIdx >= 0 ? rawTarget.slice(hashIdx) : '';
  const withoutHash = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
  const queryIdx = withoutHash.indexOf('?');
  const search = queryIdx >= 0 ? withoutHash.slice(queryIdx) : '';
  const pathname = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  return { path: normalize(pathname), search, hash };
}

function current(): RoutePath {
  return normalize(location.pathname);
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (cb: () => void) => unknown;
};

/**
 * Navigate to an in-app route (supports optional ?query and #hash for push notification deep links).
 */
export function navigate(target: string, replace = false, transition = true): void {
  const { path, search, hash } = splitTarget(target);
  const full = `${path}${search}${hash}`;
  const currentFull = `${location.pathname}${location.search}${location.hash}`;
  if (currentFull === full && !replace) return;

  const commit = () => {
    if (replace) history.replaceState(null, '', full);
    else history.pushState(null, '', full);
    dispatchEvent(new PopStateEvent('popstate'));
  };

  const doc = typeof document !== 'undefined' ? (document as DocumentWithViewTransition) : undefined;
  if (transition && doc?.startViewTransition && !prefersReducedMotion()) {
    try {
      doc.startViewTransition(commit);
      return;
    } catch {
      // Fallback to immediate navigation if View Transitions rejects.
    }
  }
  commit();
}

export function useRoute(): RoutePath {
  const [route, setRoute] = useState<RoutePath>(current);
  useEffect(() => {
    // Normalize legacy /charges URL in the address bar without creating an extra history entry.
    if (location.pathname === ROUTES.charges) {
      history.replaceState(null, '', `${ROUTES.charging}${location.search}${location.hash}`);
    }
    const onPop = () => setRoute(current());
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  return route;
}

/** Reactive location search string (`?foo=bar`) updated on popstate / navigate(). */
export function useLocationSearch(): string {
  const [search, setSearch] = useState<string>(() => (typeof location !== 'undefined' ? location.search : ''));
  useEffect(() => {
    const onPop = () => setSearch(location.search);
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  return search;
}
