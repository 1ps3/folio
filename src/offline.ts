// The page's side of offline use: registers the service worker (sw/service-worker.js)
// and tells React whether the shelves on screen are a saved copy.

import { useSyncExternalStore } from 'react';

/** The same mark as in sw/service-worker.js: a page load that was handed to the browser to sign in. */
const SIGN_IN_MARK = 'folio-sign-in';
const PROBE_EVERY_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

// Browsers offer service workers only on https:// and localhost. Anywhere else
// nothing in this file does anything and Folio behaves as it does without it.
const supported = import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext;

export interface OfflineState {
  /** The server cannot be reached; what is on screen is the last known copy. */
  offline: boolean;
  /** How many times the server came back. When it changes, load everything again. */
  returns: number;
}

let state: OfflineState = { offline: false, returns: 0 };
const listeners = new Set<() => void>();

function setOffline(offline: boolean) {
  if (offline !== state.offline) {
    state = { offline, returns: state.returns + (offline ? 0 : 1) };
    listeners.forEach((listener) => listener());
  }
  if (offline) scheduleProbe();
}

export function useOffline(): OfflineState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state
  );
}

// ── Is the server there? ──

let probeTimer: number | undefined;
function scheduleProbe() {
  window.clearTimeout(probeTimer);
  probeTimer = window.setTimeout(probe, PROBE_EVERY_MS);
}

/** Asks the server itself: a device can be "online" and still be far from home. */
async function probe() {
  if (!supported) return;
  let reachable = false;
  try {
    const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    reachable = res.ok && (await res.json()).ok === true;
  } catch {
    // No answer, or an answer from something that is not Folio.
  }
  setOffline(!reachable);
}

let refreshTimer: number | undefined;

export interface RequestToken {
  id: number;
  startedAt: number;
  hadController: boolean;
}

let nextRequestId = 0;
let authFloorId = 0;
let lastPageStamp = 0;

function nowStamp(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function' && typeof performance.timeOrigin === 'number') {
    return performance.timeOrigin + performance.now();
  }
  return Date.now();
}

function nextPageStamp(): number {
  const now = nowStamp();
  lastPageStamp = now > lastPageStamp ? now : lastPageStamp + 0.001;
  return lastPageStamp;
}

/** Captures request start order before fetch() so a stale 401 cannot clear a newer session. */
export function beginRequest(): RequestToken {
  return {
    id: ++nextRequestId,
    startedAt: nextPageStamp(),
    hadController: Boolean(supported && navigator.serviceWorker.controller)
  };
}

/**
 * Called by the API client after every request. The current worker observes
 * standard API routes directly (marking 401s with X-Folio-SW-Auth); older
 * workers during upgrades and non-observed routes still learn from here.
 * `status` is 0 when there was no answer.
 */
export function noticeAnswer(
  url: string,
  method: string | undefined,
  status: number,
  token?: RequestToken,
  authedJson = status >= 200 && status < 300,
  swHandledAuth = false,
  swLive = false
) {
  if (!supported) return;
  let pathname = url;
  let hasSearch = false;
  try {
    const parsed = new URL(url, window.location.origin);
    pathname = parsed.pathname;
    hasSearch = Boolean(parsed.search);
  } catch {
    const q = url.indexOf('?');
    if (q >= 0) {
      pathname = url.slice(0, q);
      hasSearch = q < url.length - 1;
    }
  }
  const upperMethod = (method || 'GET').toUpperCase();
  const reqId = token?.id ?? ++nextRequestId;
  // Every version of Folio's worker intercepts GET /api/books and GET /api/shelves;
  // other routes only skip the 401 message when the active worker confirmed handling it.
  const handledByLibrarySw =
    Boolean(token?.hadController) &&
    upperMethod === 'GET' &&
    !hasSearch &&
    (pathname === '/api/books' || pathname === '/api/shelves');
  // Controlled library responses can come from cache under an older worker without
  // X-Folio-Offline, so only advance auth ordering on explicit live server proof.
  const provedLiveAuth =
    authedJson &&
    pathname.startsWith('/api/') &&
    pathname !== '/api/health' &&
    (!handledByLibrarySw || swLive);

  if (status === 0) void probe();
  if (provedLiveAuth) {
    if (reqId > authFloorId) authFloorId = reqId;
    if (token && !handledByLibrarySw) {
      navigator.serviceWorker.controller?.postMessage({ type: 'authed', startedAt: token.startedAt });
    }
  }
  if (status === 401) {
    const staleOnPage = token ? token.id < authFloorId : false;
    if (!handledByLibrarySw && !swHandledAuth && !staleOnPage) {
      window.clearTimeout(refreshTimer);
      const msg: { type: 'signed-out'; startedAt?: number } = { type: 'signed-out' };
      if (token) msg.startedAt = token.startedAt;
      navigator.serviceWorker.controller?.postMessage(msg);
    }
  }

  // A change to the library makes the saved copy out of date. Reading both lists
  // again, through the worker, renews it.
  const changedLibrary = method && method !== 'GET' && status >= 200 && status < 300 && /^\/api\/(books|shelves)\b/.test(pathname);
  if (changedLibrary && navigator.serviceWorker.controller) {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      for (const path of ['/api/books', '/api/shelves']) fetch(path).catch(() => {});
    }, 400);
  }
}

// ── The worker ──

/**
 * On a first visit the page loads its scripts, fonts, covers and shelves before
 * there is a worker to save them. List them, so the worker can fetch its own copy.
 */
function reportLoadedFiles(worker: ServiceWorker) {
  const observer = new PerformanceObserver((list) => {
    const urls = list
      .getEntries()
      .map((entry) => entry.name)
      .filter((name) => name.startsWith(`${window.location.origin}/`));
    if (urls.length > 0) worker.postMessage({ type: 'keep', urls });
  });
  observer.observe({ type: 'resource', buffered: true });
  // Once the worker is in charge it sees requests itself. Give the ones already under way time to end.
  navigator.serviceWorker.addEventListener(
    'controllerchange',
    () => window.setTimeout(() => observer.disconnect(), 10_000),
    { once: true }
  );

  // Fonts load when text first needs them, so other views may use weights this one
  // did not. Load the Latin files now; the many other scripts still wait for use.
  document.fonts.forEach((face) => {
    if (/^U\+0+-0*FF\b/i.test(face.unicodeRange)) face.load().catch(() => {});
  });
}

/** Lets a new version in as soon as this page, already running it, is the only one open. */
function offerTakeOver(registration: ServiceWorkerRegistration) {
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  if (script) registration.waiting?.postMessage({ type: 'take-over', script: new URL(script.src).pathname });
}

async function registerWorker() {
  try {
    const wasControlled = Boolean(navigator.serviceWorker.controller);
    const registration = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    offerTakeOver(registration);
    // The browser may have found a new version before this line, or may find one later.
    const watchInstall = () =>
      registration.installing?.addEventListener('statechange', () => offerTakeOver(registration));
    watchInstall();
    registration.addEventListener('updatefound', watchInstall);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') offerTakeOver(registration);
    });
    const { active } = await navigator.serviceWorker.ready;
    if (active && !wasControlled) reportLoadedFiles(active);
  } catch {
    // Refused by the browser, or the server went away: Folio works without it.
  }
}

/** Called once, before the app renders. */
export function startOffline() {
  const url = new URL(window.location.href);
  if (url.searchParams.has(SIGN_IN_MARK)) {
    url.searchParams.delete(SIGN_IN_MARK);
    window.history.replaceState(window.history.state, '', url);
  }
  if (!supported) return;

  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'saved-copy') setOffline(true);
  });
  window.addEventListener('online', probe);
  window.addEventListener('offline', probe);
  // A phone keeps the app open in the background while its owner leaves the house.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void probe();
  });

  if (document.readyState === 'complete') void registerWorker();
  else window.addEventListener('load', () => void registerWorker(), { once: true });
}
