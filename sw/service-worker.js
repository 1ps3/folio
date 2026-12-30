// Folio's service worker: opens the app, with the shelves as they were last
// seen, when the home server cannot be reached.
//
// The build (sw/build-plugin.mjs) writes this file to dist/sw.js with a BUILD
// constant in front of it:
//
//   version   changes whenever any built file or this file changes
//   shell     the page, and the scripts and styles it needs to start
//   extras    the manifest and icons
//   assets    every file under /assets/ in this build
//
// The server stays in charge. Anything it answers reaches the page untouched;
// saved copies are used only when it gives no answer at all.

/* global BUILD */

const SHELL_CACHE = `folio-shell-${BUILD.version}`;
// These three outlive a new build: fonts, covers and shelves rarely change with it.
const ASSET_CACHE = 'folio-assets';
const COVER_CACHE = 'folio-covers';
const LIBRARY_CACHE = 'folio-library';
const AUTH_META_CACHE = 'folio-auth';
const AUTH_START_KEY = '/__folio-auth-start';
const CURRENT_CACHES = [SHELL_CACHE, ASSET_CACHE, COVER_CACHE, LIBRARY_CACHE, AUTH_META_CACHE];

// The only API answers that are ever kept. Settings, directories, and Book Clubs
// (/api/clubs/*) hold live/personal data and are never cached or served from cache.
const LIBRARY_PATHS = ['/api/books', '/api/shelves'];

const MAX_COVERS = 300;

// Away from home, a private address often swallows a request instead of refusing
// it, and the browser would wait a minute or more. After this long without a
// word the server counts as unreachable, provided there is a saved copy to show.
const PATIENCE_MS = 4000;

// When the server last failed to answer; 0 as soon as it answers again. For a
// while after a silence there is less waiting, and covers are not refreshed: the
// stuck requests would take up every connection the browser allows.
const SHORT_PATIENCE_MS = 1000;
const SILENCE_LASTS_MS = 30000;
let lastSilence = 0;
const wasSilent = () => Date.now() - lastSilence < SILENCE_LASTS_MS;

// Recently confirmed sign-in, shared across cached /data/covers/* requests so
// a shelf load triggers at most one coalesced HEAD check instead of N fetches.
// signOutEpoch increments only on sign-out (forgetLibrary) so in-flight reads
// or writes started before sign-out cannot leak cached private data or undo it.
// lastAuthedStart and lastSignOutAt compare authentication evidence by request
// start time across both worker-handled and page-handled API paths.
const AUTH_FRESH_MS = 10_000;
let lastAuthedAt = 0;
let lastAuthedStart = 0;
let lastSignOutAt = 0;
let signOutEpoch = 0;
let lastStamp = 0;
let authCheck = null;
let restoredAuthedStart = false;
let restorePromise = null;

function nowStamp() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function' && typeof performance.timeOrigin === 'number') {
    return performance.timeOrigin + performance.now();
  }
  return Date.now();
}

function nextStamp() {
  const now = nowStamp();
  lastStamp = now > lastStamp ? now : lastStamp + 0.001;
  return lastStamp;
}

/** Persists lastAuthedStart across idle worker restarts without ever moving it backward; cleared on sign-out. */
async function persistAuthedStart(stamp, signOut) {
  await restoreAuthedStart();
  if (signOut !== signOutEpoch || stamp < lastSignOutAt || stamp < lastAuthedStart) return;
  lastAuthedStart = stamp;
  try {
    const cache = await caches.open(AUTH_META_CACHE);
    if (signOut !== signOutEpoch || stamp < lastAuthedStart) return;
    await cache.put(AUTH_START_KEY, new Response(String(stamp), { headers: { 'content-type': 'text/plain' } }));
  } catch {
    // Storage is full or unavailable.
  }
}

/** Restores persisted lastAuthedStart once after a worker restart without creating empty caches. */
function restoreAuthedStart() {
  if (restoredAuthedStart) return Promise.resolve();
  if (!restorePromise) {
    const signOut = signOutEpoch;
    restorePromise = (async () => {
      try {
        const names = await caches.keys();
        if (signOut === signOutEpoch && names.includes(AUTH_META_CACHE)) {
          const cache = await caches.open(AUTH_META_CACHE);
          const entry = await cache.match(AUTH_START_KEY);
          if (entry && signOut === signOutEpoch) {
            const parsed = Number(await entry.text());
            if (Number.isFinite(parsed) && parsed > lastAuthedStart) {
              lastAuthedStart = parsed;
            }
          }
        }
      } catch {
        // Cache unavailable.
      } finally {
        restoredAuthedStart = true;
        restorePromise = null;
      }
    })();
  }
  return restorePromise;
}

// Marks a navigation that the browser must handle by itself. See openPage().
// src/offline.ts removes it from the address bar.
const SIGN_IN_MARK = 'folio-sign-in';

// ── Life cycle ──

self.addEventListener('install', (event) => {
  event.waitUntil(saveShell());
});

async function saveShell() {
  const cache = await caches.open(SHELL_CACHE);
  const save = async (path) => {
    const response = await fetch(path, { cache: 'no-cache' });
    if (!isKeepable(response)) throw new Error(`${path} answered ${response.status}`);
    const ct = contentTypeOf(response);
    if (path === '/' ? ct !== 'text/html' : !isAssetType(path, ct)) {
      throw new Error(`${path} answered unexpected content-type ${ct || '(none)'}`);
    }
    await cache.put(path, response);
  };
  // A shell with a part missing is worse than none, so this fails as a whole. The
  // browser then keeps the worker it had and tries again on a later visit.
  await Promise.all(BUILD.shell.map(save));
  // A missing icon is no reason to go without the rest.
  await Promise.allSettled(BUILD.extras.map(save));
}

// A new worker waits until no page of the previous build is open, because
// activating it throws away the files those pages may still ask for. It is let in
// early only when the one open page already runs the new build (takeOver).
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('folio-') && !CURRENT_CACHES.includes(name)) await caches.delete(name);
      }
      const assets = await caches.open(ASSET_CACHE);
      for (const request of await assets.keys()) {
        const pathname = new URL(request.url).pathname;
        if (!pathname.startsWith('/sounds/') && !BUILD.assets.includes(pathname)) await assets.delete(request);
      }
      // Otherwise the page of the very first visit would stay without a worker.
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  const { type, urls, script, startedAt } = event.data || {};
  if (type === 'keep') event.waitUntil(keepLoaded(urls));
  if (type === 'authed') {
    if (typeof startedAt === 'number' && startedAt >= lastSignOutAt && startedAt > lastAuthedStart) {
      lastAuthedStart = startedAt;
      event.waitUntil(persistAuthedStart(startedAt, signOutEpoch));
    }
  }
  if (type === 'signed-out') {
    event.waitUntil(
      (async () => {
        if (typeof startedAt === 'number') {
          await restoreAuthedStart();
          if (startedAt < lastAuthedStart || startedAt < lastSignOutAt) return;
        }
        await forgetLibrary();
      })()
    );
  }
  if (type === 'take-over') event.waitUntil(takeOver(event.source, script));
});

async function takeOver(page, script) {
  if (!page?.id || typeof script !== 'string' || !BUILD.shell.includes(script)) return;
  const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (open.every((client) => client.id === page.id)) await self.skipWaiting();
}

// ── Requests ──

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.headers.has('range')) return;

  if (request.method !== 'GET') {
    if (isObservedApi(request, url)) event.respondWith(observedApi(request));
    return;
  }

  if (request.mode === 'navigate') {
    // Downloads, feeds, favicon, sounds, and pictures opened on their own are files, not pages of the app.
    const isPage = !/^\/(?:(?:api|data|covers|assets|sounds)\/|opds(?:\/|$)|favicon\.ico$)/.test(url.pathname);
    if (isPage && !url.searchParams.has(SIGN_IN_MARK)) event.respondWith(openPage(event, url));
    return;
  }

  const cacheName = cacheFor(url);
  if (cacheName === LIBRARY_CACHE) event.respondWith(libraryAnswer(event));
  else if (cacheName === COVER_CACHE) event.respondWith(cover(event, url));
  else if (cacheName === ASSET_CACHE) event.respondWith(asset(event));
  else if (BUILD.extras.includes(url.pathname)) event.respondWith(extra(event));
  else if (isObservedApi(request, url)) event.respondWith(observedApi(request));
});

/** Same-origin authenticated API calls observed for synchronous auth ordering without caching. */
function isObservedApi(request, url) {
  if (request.keepalive) return false;
  const p = url.pathname;
  if (!p.startsWith('/api/') || p === '/api/health' || p === '/api/search/cover') return false;
  // Never intercept or buffer Book Club Server-Sent Events streams.
  if (/^\/api\/clubs\/[^/]+\/events$/.test(p)) return false;
  if ((request.headers.get('accept') || '').toLowerCase().includes('text/event-stream')) return false;
  if (/^\/api\/books\/(?:upload|import-csv|[^/]+\/(?:file|cover|download))$/.test(p)) return false;
  return (
    request.method === 'GET' ||
    request.method === 'POST' ||
    request.method === 'PUT' ||
    request.method === 'PATCH' ||
    request.method === 'DELETE'
  );
}

function withHeader(response, name, value) {
  const headers = new Headers(response.headers);
  headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isLiveJsonAuth(response) {
  return (
    response.status >= 200 &&
    response.status < 300 &&
    !response.redirected &&
    response.type === 'basic' &&
    contentTypeOf(response) === 'application/json'
  );
}

/** Network-only pass-through for non-cached API routes so auth ordering stays synchronous in the worker. */
async function observedApi(request) {
  const signOut = signOutEpoch;
  // Pass URL strings for GETs to match the worker's standard fetch style without holding auth prompts.
  const response = await ask(request.method === 'GET' ? request.url : request);
  if (signOut !== signOutEpoch && response.status !== 401) {
    return new Response(null, { status: 401, headers: { 'X-Folio-SW-Auth': '1' } });
  }
  if (response.status === 401) return withHeader(response, 'X-Folio-SW-Auth', '1');
  return response;
}

/** The cache a request belongs in, or null for everything that is never kept. */
function cacheFor(url) {
  if (LIBRARY_PATHS.includes(url.pathname) && !url.search) return LIBRARY_CACHE;
  if (/^\/(data\/)?covers\//.test(url.pathname)) return COVER_CACHE;
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/sounds/')) return ASSET_CACHE;
  return null;
}

/** Network first; the saved page only when the server gives no answer. */
async function openPage(event, url) {
  const network = ask(event.request);
  event.waitUntil(network.catch(() => {}));
  const response = await answerOf(network);
  if (!response) return (await saved(SHELL_CACHE, '/')) || network;
  if (response.status !== 401) return response;
  // Signing in happens in the browser's own prompt, which it need not show for a
  // 401 that comes from a worker. Send it to the same address with a mark on it:
  // this worker leaves marked navigations alone, so the browser asks natively.
  url.searchParams.set(SIGN_IN_MARK, '1');
  return Response.redirect(url.href, 302);
}

/** Books and shelves: network first, then the last good answer. */
async function libraryAnswer(event) {
  const signOut = signOutEpoch;
  const network = ask(event.request.url).then(async (response) => {
    await keep(LIBRARY_CACHE, event.request.url, response, signOut);
    return response;
  });
  event.waitUntil(network.catch(() => {}));
  const response = await answerOf(network);
  if (response) {
    if (signOut !== signOutEpoch && response.status !== 401) return new Response(null, { status: 401 });
    return isLiveJsonAuth(response) ? withHeader(response, 'X-Folio-SW-Live', '1') : response;
  }
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  const copy = await saved(LIBRARY_CACHE, event.request);
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  if (!copy) {
    const late = await network;
    if (signOut !== signOutEpoch && late.status !== 401) return new Response(null, { status: 401 });
    return isLiveJsonAuth(late) ? withHeader(late, 'X-Folio-SW-Live', '1') : late;
  }
  const page = await self.clients.get(event.clientId);
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  page?.postMessage({ type: 'saved-copy' });
  return withHeader(copy, 'X-Folio-Offline', '1');
}

/** Covers: the saved picture at once; private covers re-check sign-in first when stale. */
async function cover(event, url = new URL(event.request.url)) {
  const signOut = signOutEpoch;
  const isPrivate = url.pathname.startsWith('/data/covers/');
  const refresh = async (reqSignOut = signOutEpoch) => {
    if (isPrivate && reqSignOut !== signOutEpoch) return new Response(null, { status: 401 });
    const response = await ask(event.request.url);
    await keep(COVER_CACHE, event.request.url, response, reqSignOut);
    if (isPrivate && reqSignOut !== signOutEpoch && response.status !== 401) {
      return new Response(null, { status: 401 });
    }
    return response;
  };
  const copy = await saved(COVER_CACHE, event.request);
  if (isPrivate && signOut !== signOutEpoch) return new Response(null, { status: 401 });
  if (!copy) return refresh(signOut);
  if (isPrivate) {
    if (!wasSilent() && Date.now() - lastAuthedAt >= AUTH_FRESH_MS) {
      const auth = await verifySession();
      if (auth.state === 'unauthed') return auth.response.clone();
    }
    if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
    return copy;
  }
  if (!wasSilent()) event.waitUntil(refresh(signOut).catch(() => {}));
  return copy;
}

/** Files under /assets/ carry a fingerprint in their name, so a saved one is never out of date. */
async function asset(event) {
  const copy = (await saved(SHELL_CACHE, event.request)) || (await saved(ASSET_CACHE, event.request));
  if (copy) return copy;
  const response = await ask(event.request.url);
  event.waitUntil(keep(ASSET_CACHE, event.request.url, response));
  return response;
}

async function extra(event) {
  const network = ask(event.request.url);
  event.waitUntil(network.catch(() => {}));
  return (await answerOf(network)) || (await saved(SHELL_CACHE, event.request)) || network;
}

// ── Helpers ──

function contentTypeOf(response) {
  return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
}

const isHtmlType = (ct) => ct === 'text/html' || ct === 'application/xhtml+xml';

/** True when a shell or /assets/ response carries a safe, expected Content-Type for its path. */
function isAssetType(pathOrUrl, ct) {
  if (!ct || isHtmlType(ct) || ct === 'text/plain' || ct === 'text/xml' || ct === 'application/xml') return false;
  const pathname = pathnameOf(pathOrUrl).toLowerCase();
  if (pathname.endsWith('.js') || pathname.endsWith('.mjs')) {
    return ct === 'application/javascript' || ct === 'text/javascript';
  }
  if (pathname.endsWith('.css')) return ct === 'text/css';
  if (pathname.endsWith('.wasm')) return ct === 'application/wasm';
  if (pathname.endsWith('.json') || pathname.endsWith('.webmanifest')) {
    return ct === 'application/json' || ct === 'application/manifest+json';
  }
  if (pathname.endsWith('.svg')) return ct === 'image/svg+xml';
  if (/\.(?:png|jpe?g|webp|gif|ico)$/.test(pathname)) return ct.startsWith('image/') && ct !== 'image/svg+xml';
  if (/\.(?:woff2?|ttf|otf)$/.test(pathname)) {
    return ct.startsWith('font/') || ct.startsWith('application/font') || ct === 'application/octet-stream';
  }
  if (/\.(?:wav|mp3|ogg|m4a)$/.test(pathname)) {
    return ct.startsWith('audio/');
  }
  return ct !== 'image/svg+xml';
}

function pathnameOf(request) {
  try {
    return new URL(typeof request === 'string' ? request : request.url, self.location.origin).pathname;
  } catch {
    return '';
  }
}

/**
 * Asks the server. A 401 means this browser is not signed in any more.
 *
 * Everything but a page is asked for by its address, not by passing on the page's
 * own request: that one carries the page's window along, and on a 401 Chrome
 * would hold the answer back until someone has filled in its sign-in prompt. The
 * silence would look like an unreachable server, and bring out the saved copy.
 */
async function ask(request, init) {
  const pathname = pathnameOf(request);
  const isApiAuth = pathname.startsWith('/api/') && pathname !== '/api/health';
  const startedAt = isApiAuth ? nextStamp() : nowStamp();
  const signOut = signOutEpoch;
  let response;
  try {
    response = init ? await fetch(request, init) : await fetch(request);
  } catch (err) {
    if (err?.name !== 'AbortError') lastSilence = Date.now();
    throw err;
  }
  lastSilence = 0;
  if (response.status === 401) {
    // Restore persisted auth ordering across worker restarts before deciding whether this 401 is stale.
    await restoreAuthedStart();
    if (signOut === signOutEpoch && startedAt >= lastAuthedStart) await forgetLibrary();
  } else if (
    signOut === signOutEpoch &&
    response.status >= 200 &&
    response.status < 300 &&
    !response.redirected &&
    response.type === 'basic'
  ) {
    // Only non-cacheable authenticated JSON API responses prove a live server session
    // (immutable static assets may be served from browser HTTP cache after sign-out).
    if (isApiAuth && contentTypeOf(response) === 'application/json') {
      if (startedAt > lastAuthedStart) lastAuthedStart = startedAt;
      lastAuthedAt = Date.now();
      await persistAuthedStart(startedAt, signOut);
    }
  }
  return response;
}

/** Coalesced, abortable sign-in check shared by concurrent cached private cover requests. */
function verifySession() {
  if (authCheck && authCheck.signOut === signOutEpoch) return authCheck.promise;
  const signOut = signOutEpoch;
  const controller = new AbortController();
  const network = ask('/api/shelves', { method: 'HEAD', cache: 'no-store', redirect: 'manual', signal: controller.signal });
  const startedAt = lastStamp;
  network.catch(() => {});
  const entry = { signOut, promise: null };
  entry.promise = answerOf(network)
    .then(async (response) => {
      if (signOut !== signOutEpoch) {
        controller.abort();
        return { state: 'unauthed', response: new Response(null, { status: 401 }) };
      }
      if (!response) {
        controller.abort();
        return { state: 'offline', response: null };
      }
      if (
        response.status === 200 &&
        !response.redirected &&
        response.type === 'basic' &&
        contentTypeOf(response) === 'application/json'
      ) {
        return { state: 'ok', response: null };
      }
      // Fail closed on 401, 403, 429 lockout, 5xx, auth-gateway redirects, or non-JSON responses.
      await restoreAuthedStart();
      if (signOut === signOutEpoch && startedAt >= lastAuthedStart) {
        lastAuthedAt = 0;
        if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect' || response.redirected) {
          await forgetLibrary();
        }
      }
      const denied = response.status >= 400 && response.status < 600 ? response : new Response(null, { status: 401 });
      return { state: 'unauthed', response: denied };
    })
    .finally(() => {
      if (authCheck === entry) authCheck = null;
    });
  authCheck = entry;
  return entry.promise;
}

/** What the server said, or null when the request failed or stayed unanswered too long. */
function answerOf(network) {
  let timer;
  const silence = new Promise((resolve) => {
    timer = setTimeout(() => {
      lastSilence = Date.now();
      resolve(null);
    }, wasSilent() ? SHORT_PATIENCE_MS : PATIENCE_MS);
  });
  return Promise.race([network.catch(() => null), silence]).finally(() => clearTimeout(timer));
}

/**
 * What was saved while signed in must not be readable by someone who is not:
 * the shelves, and the covers, which show what stands on them.
 */
function forgetLibrary() {
  signOutEpoch += 1;
  lastSignOutAt = nowStamp();
  lastAuthedAt = 0;
  lastAuthedStart = 0;
  restoredAuthedStart = true;
  return Promise.all([caches.delete(LIBRARY_CACHE), caches.delete(COVER_CACHE), caches.delete(AUTH_META_CACHE)]);
}

async function saved(cacheName, request) {
  const cache = await caches.open(cacheName);
  return cache.match(request, { ignoreVary: true });
}

/** Only a plain 200 from this server. A redirected answer could not be used for a page. */
function isKeepable(response) {
  return response.status === 200 && response.type === 'basic' && !response.redirected;
}

async function keep(cacheName, url, response, signOut = signOutEpoch) {
  if (!isKeepable(response)) return;
  if (signOut !== signOutEpoch && (cacheName === LIBRARY_CACHE || cacheName === COVER_CACHE)) return;
  const ct = contentTypeOf(response);
  // A gateway's own web page (or SVG wrapper) must never poison these caches.
  if (cacheName === LIBRARY_CACHE && ct !== 'application/json') return;
  if (cacheName === COVER_CACHE && (!ct.startsWith('image/') || ct === 'image/svg+xml')) return;
  if (cacheName === ASSET_CACHE && !isAssetType(url, ct)) return;
  const copy = response.clone();
  try {
    const cache = await caches.open(cacheName);
    if (signOut !== signOutEpoch && (cacheName === LIBRARY_CACHE || cacheName === COVER_CACHE)) return;
    await cache.put(url, copy);
    if (cacheName !== COVER_CACHE) return;
    // The oldest come first, and saving a cover again moves it to the end.
    const covers = await cache.keys();
    await Promise.all(covers.slice(0, Math.max(0, covers.length - MAX_COVERS)).map((old) => cache.delete(old)));
  } catch {
    // Storage is full or not allowed. The page still gets its answer.
  }
}

/** Fetches again what a page loaded before this worker was looking after it. */
async function keepLoaded(urls) {
  if (!Array.isArray(urls)) return;
  const signOut = signOutEpoch;
  const safeUrls = urls.filter((href) => typeof href === 'string' && href.length > 0 && href.length <= 2000).slice(0, 200);
  await Promise.allSettled(
    safeUrls.map(async (href) => {
      const url = new URL(href, self.location.origin);
      const cacheName = url.origin === self.location.origin ? cacheFor(url) : null;
      if (!cacheName) return;
      const isPrivateCache = cacheName === LIBRARY_CACHE || cacheName === COVER_CACHE;
      if (isPrivateCache && signOut !== signOutEpoch) return;
      if (cacheName !== LIBRARY_CACHE && ((await saved(SHELL_CACHE, href)) || (await saved(cacheName, href)))) return;
      if (isPrivateCache && signOut !== signOutEpoch) return;
      await keep(cacheName, href, await ask(href), signOut);
    })
  );
}
