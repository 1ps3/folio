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
const CURRENT_CACHES = [SHELL_CACHE, ASSET_CACHE, COVER_CACHE, LIBRARY_CACHE];

// The only API answers that are ever kept. Settings and directories hold
// addresses and user names, so they are not on this list.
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
// sessionEpoch increments on both sign-out and fresh sign-in so a delayed 401
// from an earlier session cannot wipe a newly authenticated session's cache.
const AUTH_FRESH_MS = 10_000;
// Unique per worker startup so an idle SW restart never compares an older
// worker instance's sessionEpoch against this restarted worker's reset counter.
const WORKER_ID =
  typeof self.crypto?.randomUUID === 'function'
    ? self.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let lastAuthedAt = 0;
let sessionStartedAt = 0;
let signOutEpoch = 0;
let sessionEpoch = 0;
let nextAskId = 0;
let lastAuthedAskId = 0;
let authCheck = null;

function broadcastSessionEpoch() {
  self.clients
    ?.matchAll?.({ type: 'window', includeUncontrolled: true })
    ?.then((list) => {
      for (const client of list) client.postMessage?.({ type: 'session-epoch', workerId: WORKER_ID, epoch: sessionEpoch });
    })
    ?.catch?.(() => {});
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
        if (!BUILD.assets.includes(new URL(request.url).pathname)) await assets.delete(request);
      }
      // Otherwise the page of the very first visit would stay without a worker.
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  const { type, urls, script, workerId, epoch, startedAt } = event.data || {};
  if (type === 'keep') event.waitUntil(keepLoaded(urls));
  if (type === 'signed-out') {
    if (workerId === WORKER_ID && typeof epoch === 'number' && epoch !== sessionEpoch) return;
    if (typeof startedAt === 'number' && sessionStartedAt > 0 && startedAt < sessionStartedAt) return;
    event.waitUntil(forgetLibrary());
  }
  if (type === 'sync-epoch') event.source?.postMessage?.({ type: 'session-epoch', workerId: WORKER_ID, epoch: sessionEpoch });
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
  if (request.method !== 'GET' || url.origin !== self.location.origin || request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    // Downloads, feeds, favicon, and pictures opened on their own are files, not pages of the app.
    const isPage = !/^\/(?:(?:api|data|covers|assets)\/|opds(?:\/|$)|favicon\.ico$)/.test(url.pathname);
    if (isPage && !url.searchParams.has(SIGN_IN_MARK)) event.respondWith(openPage(event, url));
    return;
  }

  const cacheName = cacheFor(url);
  if (cacheName === LIBRARY_CACHE) event.respondWith(libraryAnswer(event));
  else if (cacheName === COVER_CACHE) event.respondWith(cover(event, url));
  else if (cacheName === ASSET_CACHE) event.respondWith(asset(event));
  else if (BUILD.extras.includes(url.pathname)) event.respondWith(extra(event));
});

/** The cache a request belongs in, or null for everything that is never kept. */
function cacheFor(url) {
  if (LIBRARY_PATHS.includes(url.pathname) && !url.search) return LIBRARY_CACHE;
  if (/^\/(data\/)?covers\//.test(url.pathname)) return COVER_CACHE;
  if (url.pathname.startsWith('/assets/')) return ASSET_CACHE;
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
    return response;
  }
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  const copy = await saved(LIBRARY_CACHE, event.request);
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  if (!copy) {
    const late = await network;
    return signOut !== signOutEpoch && late.status !== 401 ? new Response(null, { status: 401 }) : late;
  }
  const page = await self.clients.get(event.clientId);
  if (signOut !== signOutEpoch) return new Response(null, { status: 401 });
  page?.postMessage({ type: 'saved-copy' });
  const headers = new Headers(copy.headers);
  headers.set('X-Folio-Offline', '1');
  return new Response(copy.body, { status: copy.status, statusText: copy.statusText, headers });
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
  const askId = ++nextAskId;
  const signOut = signOutEpoch;
  const session = sessionEpoch;
  let response;
  try {
    response = init ? await fetch(request, init) : await fetch(request);
  } catch (err) {
    if (err?.name !== 'AbortError') lastSilence = Date.now();
    throw err;
  }
  lastSilence = 0;
  if (response.status === 401) {
    // Only invalidate if this request belongs to the current session AND no
    // newer request started after it has already confirmed a live session.
    if (session === sessionEpoch && askId >= lastAuthedAskId) await forgetLibrary();
  } else if (signOut === signOutEpoch && response.status >= 200 && response.status < 300 && !response.redirected && response.type === 'basic') {
    const pathname = pathnameOf(request);
    // Only non-cacheable authenticated JSON API responses prove a live server session
    // (immutable static assets may be served from browser HTTP cache after sign-out).
    if (pathname.startsWith('/api/') && pathname !== '/api/health' && contentTypeOf(response) === 'application/json') {
      const now = Date.now();
      if (askId > lastAuthedAskId) lastAuthedAskId = askId;
      if (lastAuthedAt === 0) {
        sessionEpoch += 1;
        sessionStartedAt = now;
        broadcastSessionEpoch();
      }
      lastAuthedAt = now;
    }
  }
  return response;
}

/** Coalesced, abortable sign-in check shared by concurrent cached private cover requests. */
function verifySession() {
  if (authCheck && authCheck.signOut === signOutEpoch) return authCheck.promise;
  const signOut = signOutEpoch;
  const session = sessionEpoch;
  const controller = new AbortController();
  const network = ask('/api/shelves', { method: 'HEAD', cache: 'no-store', redirect: 'manual', signal: controller.signal });
  const askId = nextAskId;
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
      if (session === sessionEpoch && askId >= lastAuthedAskId) {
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
  sessionEpoch += 1;
  lastAuthedAt = 0;
  sessionStartedAt = 0;
  lastAuthedAskId = 0;
  broadcastSessionEpoch();
  return Promise.all([caches.delete(LIBRARY_CACHE), caches.delete(COVER_CACHE)]);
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
