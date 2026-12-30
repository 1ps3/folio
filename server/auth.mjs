// Request guards shared by every route:
//
//   * an optional sign-in, switched on by setting FOLIO_PASSWORD
//   * refusal of writes that another website triggered in the visitor's browser
//   * a few response headers that cost nothing
//
// Folio serves its own front end, so it deliberately sends no CORS headers:
// other origins cannot read the API from a browser.
//
// Sign-in uses the browser's own HTTP Basic prompt, so the app needs no login
// screen. A successful sign-in also sets a signed, HttpOnly session cookie: a
// phone that runs Folio from its home screen is then not asked again every
// time the app is reopened.

import crypto from 'node:crypto';
import net from 'node:net';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Ranges that Fastify knows by name: this machine, link-local, and private networks.
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

// Reachable without signing in: the container health check, and the files a
// phone fetches without credentials when it installs the app to a home screen.
const PUBLIC_PATHS = new Set([
  '/api/health',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/favicon.ico'
]);

const MAX_FAILURES = 20;
const MAX_FAILURE_KEYS = 10_000;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const SESSION_COOKIE = 'folio_session';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function parseBasic(header) {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header || '');
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const split = decoded.indexOf(':');
  if (split < 0) return null;
  return { username: decoded.slice(0, split), password: decoded.slice(split + 1) };
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function firstValue(header) {
  return String(Array.isArray(header) ? header[0] : header || '').split(',')[0].trim().toLowerCase();
}

function lastValue(header) {
  const raw = Array.isArray(header) ? header[header.length - 1] : header;
  const parts = String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return parts[parts.length - 1] || '';
}

/**
 * Normalizes a client IP for sign-in lockout bucketing:
 *   * IPv4 and IPv4-mapped IPv6 (::ffff:a.b.c.d) -> exact IPv4 address
 *   * ::1 -> ::1
 *   * native IPv6 -> /64 prefix so rotating addresses inside one /64 cannot bypass lockout
 */
export function failureKey(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(raw);
  if (family === 4) return raw;
  if (family !== 6) return raw || 'unknown';
  if (raw === '::1') return '::1';

  // Expand IPv6 (including embedded IPv4 tail like ::ffff:10.0.0.1) to 8 16-bit groups.
  let text = raw;
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.includes('.')) {
    const v4 = text.slice(lastColon + 1);
    if (net.isIP(v4) === 4) {
      const octets = v4.split('.').map(Number);
      const hi = ((octets[0] << 8) | octets[1]).toString(16);
      const lo = ((octets[2] << 8) | octets[3]).toString(16);
      text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }
  const halves = text.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array(missing).fill('0'), ...right].map((g) => g.padStart(4, '0'));
  if (groups.length !== 8) return raw;

  // IPv4-mapped IPv6 (::ffff:0:0/96): bucket by the embedded IPv4 address, not 0000:0000:0000:0000.
  if (
    groups[0] === '0000' && groups[1] === '0000' && groups[2] === '0000' &&
    groups[3] === '0000' && groups[4] === '0000' && groups[5] === 'ffff'
  ) {
    const hi = parseInt(groups[6], 16);
    const lo = parseInt(groups[7], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  if (groups.slice(0, 7).every((g) => g === '0000') && groups[7] === '0001') return '::1';
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** "https://folio.example, http://nas.lan:8080" -> a set of normalised origins. */
export function parseAllowedOrigins(raw) {
  const origins = new Set();
  for (const entry of String(raw || '').split(',')) {
    try {
      const origin = new URL(entry.trim()).origin;
      if (origin !== 'null') origins.add(origin);
    } catch {
      // Not a URL; ignore it.
    }
  }
  return origins;
}

/**
 * FOLIO_MODE -> 'all' (default: personal library + book clubs) or 'clubs'
 * (dedicated Book Clubs Hub without personal library routes).
 */
export function parseMode(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return 'all';
  if (value === 'all' || value === 'clubs') return value;
  const err = new Error(`FOLIO_MODE must be "all" or "clubs" (got "${String(raw).trim()}").`);
  err.code = 'FOLIO_CONFIG';
  throw err;
}

/**
 * FOLIO_CLUBS_ENABLED -> boolean (default true unless 0|false|no|off).
 * Cannot be disabled when mode is 'clubs'.
 */
export function parseClubsEnabled(raw, mode = 'all') {
  let enabled;
  if (typeof raw === 'boolean') {
    enabled = raw;
  } else {
    const value = String(raw ?? '').trim().toLowerCase();
    enabled = !/^(0|false|no|off)$/.test(value);
  }
  if (mode === 'clubs' && !enabled) {
    const err = new Error('FOLIO_CLUBS_ENABLED cannot be false when FOLIO_MODE=clubs.');
    err.code = 'FOLIO_CONFIG';
    throw err;
  }
  return enabled;
}

/**
 * Returns the normalized request Origin when it is explicitly listed in
 * allowedOrigins, or '' otherwise.
 */
export function matchedAllowedOrigin(req, allowedOrigins) {
  if (!allowedOrigins || allowedOrigins.size === 0) return '';
  const raw = String(req.headers.origin || '').trim();
  if (!raw || raw === 'null') return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return allowedOrigins.has(url.origin) ? url.origin : '';
  } catch {
    return '';
  }
}

/** CORS headers emitted for /api/clubs/* ONLY when Origin is explicitly allowed. */
export function clubCorsHeaders(origin) {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
  };
}

function isAddressOrRange(entry) {
  if (NAMED_RANGES.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  const family = net.isIP(address);
  if (!family || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * FOLIO_TRUST_PROXY -> Fastify's `trustProxy`: whose word to take for a
 * visitor's address when a reverse proxy sits in front of Folio.
 *
 *   ""                          nobody's: whoever connects is the visitor (the default)
 *   "172.18.0.2"                the proxy at this address
 *   "172.16.0.0/12, loopback"   proxies in these ranges ("loopback" is this machine)
 *
 * Only addresses are accepted. Fastify ignores a bare number of proxies,
 * because that would believe any machine that reaches Folio's port, and "true"
 * believes the whole X-Forwarded-For header, which a visitor writes. Anything
 * else throws a sentence for the start-up message: a typo here must not
 * quietly leave the lockout counting the proxy.
 */
export function parseTrustProxy(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text || text === 'false' || text === 'off' || text === 'no') return false;
  const entries = text.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0 || !entries.every(isAddressOrRange)) {
    const err = new Error(
      `FOLIO_TRUST_PROXY must be the address your reverse proxy connects from, or a range: for example 172.18.0.2, 172.16.0.0/12 or loopback. It is "${String(raw).trim()}".`
    );
    err.code = 'FOLIO_CONFIG';
    throw err;
  }
  return entries;
}

export function originMatchesRequest(sourceUrl, req, { trustProxy = false } = {}) {
  if (sourceUrl.protocol !== 'http:' && sourceUrl.protocol !== 'https:') return false;

  // When a protocol is explicitly known, reject cross-scheme origins (e.g. http -> https).
  const rawProto = req.protocol === 'http' || req.protocol === 'https' ? req.protocol : '';
  const fwdProto = !trustProxy ? lastValue(req.headers['x-forwarded-proto']) : '';
  const knownProto = trustProxy
    ? rawProto
    : (fwdProto === 'http' || fwdProto === 'https' ? fwdProto : rawProto === 'https' ? 'https' : '');
  if (knownProto && sourceUrl.protocol !== `${knownProto}:`) return false;

  const asked = trustProxy
    ? [String(req.host || '').trim().toLowerCase() || firstValue(req.headers.host)].filter(Boolean)
    : [firstValue(req.headers.host), lastValue(req.headers['x-forwarded-host'])].filter(Boolean);
  return asked.includes(sourceUrl.host.toLowerCase());
}

/**
 * True when a state-changing request was started by a page on another origin.
 *
 * Browsers describe that in Sec-Fetch-Site, but only when the server is reached
 * over https or on localhost. On a plain http://192.168.x.x address that header
 * is absent, so the Origin header is compared with the host the browser asked
 * for instead. A request that carries neither (nor Referer) did not come from a
 * web page (curl, a script), and no browser will attach a visitor's sign-in to it.
 */
export function isCrossSiteWrite(req, allowedOrigins = new Set(), options = {}) {
  if (SAFE_METHODS.has(req.method)) return false;
  const origin = String(req.headers.origin || '').trim();

  let originUrl = null;
  if (origin && origin !== 'null') {
    try {
      originUrl = new URL(origin);
    } catch {
      return true;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return true;
    if (allowedOrigins.has(originUrl.origin)) return false;
  }

  // "same-site" is still another origin (a different port or subdomain), so only
  // the page's own origin and direct user actions ("none") pass.
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site) return site !== 'same-origin' && site !== 'none';

  if (origin) {
    if (!originUrl) return true; // "null": a sandboxed frame, a file:// page, a redirect chain
    return !originMatchesRequest(originUrl, req, options);
  }

  // Defense-in-depth: if Origin and Sec-Fetch-Site are both absent, still reject a cross-origin Referer.
  const referer = String(req.headers.referer || '').trim();
  if (!referer) return false;
  let refUrl;
  try {
    refUrl = new URL(referer);
  } catch {
    return true;
  }
  if (allowedOrigins.has(refUrl.origin)) return false;
  return !originMatchesRequest(refUrl, req, options);
}

const OUTBOUND_GET_PATH = /^\/api\/(?:search(?:\/|$)|isbn\/)/;

function isCrossSiteOutboundGet(req, allowedOrigins) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const pathname = req.url.split('?')[0];
  if (!OUTBOUND_GET_PATH.test(pathname)) return false;
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site !== 'cross-site') return false;
  if (String(req.headers['sec-fetch-mode'] || '').toLowerCase() === 'navigate') return false;
  const origin = String(req.headers.origin || '').trim();
  if (origin && origin !== 'null') {
    try {
      if (allowedOrigins.has(new URL(origin).origin)) return false;
    } catch {
      // ignore malformed origin
    }
  }
  return true;
}

/**
 * options:
 *   username, password   an empty password leaves sign-in off
 *   sessionSecret        signs the session cookie; without it no cookie is set
 *   allowedOrigins       a Set of extra origins whose pages may send writes
 *   trustProxy           whether Fastify's trustProxy is enabled
 */
export function registerSecurity(app, options = {}) {
  const {
    username = 'folio',
    password = '',
    sessionSecret = '',
    allowedOrigins = new Set(),
    trustProxy = false,
    clubsEnabled = true
  } = options;
  const authEnabled = Boolean(password);
  const failures = new Map(); // failureKey(ip) -> { count, resetAt }

  // Changing the user name or the password changes the key, which signs everyone out.
  const sessionKey =
    authEnabled && sessionSecret
      ? crypto.createHmac('sha256', String(sessionSecret)).update(`folio-session\n${username}\n${password}`).digest()
      : null;

  function sign(expires) {
    return crypto.createHmac('sha256', sessionKey).update(String(expires)).digest('hex');
  }

  function hasSession(req) {
    if (!sessionKey) return false;
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    const dot = token.indexOf('.');
    if (dot < 1) return false;
    const expires = token.slice(0, dot);
    const given = token.slice(dot + 1);
    if (!/^\d{1,16}$/.test(expires) || !/^[0-9a-f]{64}$/.test(given) || Number(expires) < Date.now()) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(sign(expires)));
  }

  /**
   * True when auth is disabled or the request carries a valid signed session cookie.
   * Deliberately never validates Basic credentials so public routes (like /api/health)
   * cannot act as an unthrottled password-guessing oracle bypassing lockout.
   */
  function hasSignedSession(req) {
    if (!authEnabled) return true;
    return hasSession(req);
  }

  function startSession(req, reply) {
    if (!sessionKey) return;
    const expires = Date.now() + SESSION_MS;
    const secure = trustProxy
      ? req.protocol === 'https'
      : req.protocol === 'https' || lastValue(req.headers['x-forwarded-proto']) === 'https';
    reply.header(
      'Set-Cookie',
      `${SESSION_COOKIE}=${expires}.${sign(expires)}; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
    );
  }

  function recordFailure(ip) {
    const now = Date.now();
    // Map insertion order matches expiration order because resetAt is only set on insert/reset.
    for (const [k, v] of failures) {
      if (v.resetAt > now) break;
      failures.delete(k);
    }
    const key = failureKey(ip);
    const entry = failures.get(key);
    if (!entry || entry.resetAt <= now) {
      failures.delete(key);
      if (failures.size >= MAX_FAILURE_KEYS) {
        failures.delete(failures.keys().next().value);
      }
      failures.set(key, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }

  function lockedOutFor(ip) {
    const key = failureKey(ip);
    const entry = failures.get(key);
    if (!entry || entry.resetAt <= Date.now() || entry.count < MAX_FAILURES) return 0;
    return Math.ceil((entry.resetAt - Date.now()) / 1000);
  }

  app.addHook('onRequest', async (req, reply) => {
    if (isCrossSiteWrite(req, allowedOrigins, { trustProxy }) || isCrossSiteOutboundGet(req, allowedOrigins)) {
      reply.code(403).send({
        error:
          'Folio refused this request because it came from another website. Behind a reverse proxy, forward the Host header or list the public address in FOLIO_ALLOWED_ORIGINS.'
      });
      return reply;
    }

    if (!authEnabled) return undefined;
    const pathname = req.url.split('?')[0];
    if (PUBLIC_PATHS.has(pathname)) return undefined;
    if (
      clubsEnabled &&
      req.method === 'OPTIONS' &&
      (pathname === '/api/clubs' || pathname.startsWith('/api/clubs/')) &&
      matchedAllowedOrigin(req, allowedOrigins)
    ) {
      return undefined;
    }

    // Someone already signed in is not affected by another device's failed guesses.
    if (hasSession(req)) return undefined;

    const retryAfter = lockedOutFor(req.ip);
    if (retryAfter > 0) {
      reply.code(429).header('Retry-After', String(retryAfter)).send({ error: 'Too many failed sign-in attempts. Try again later.' });
      return reply;
    }

    const given = parseBasic(req.headers.authorization);
    if (given) {
      // Compare both parts every time so the timing says nothing about which one was wrong.
      const userOk = sameSecret(given.username, username);
      const passOk = sameSecret(given.password, password);
      if (userOk && passOk) {
        failures.delete(failureKey(req.ip));
        startSession(req, reply);
        return undefined;
      }
      recordFailure(req.ip);
    }

    reply
      .code(401)
      .header('WWW-Authenticate', 'Basic realm="folio", charset="UTF-8"')
      .send({ error: 'Sign in to Folio.' });
    return reply;
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.hasHeader('Content-Security-Policy')) {
      reply.header('Content-Security-Policy', SPA_CSP);
    }
    // Cover art is loaded from other sites; do not tell them this server's address.
    reply.header('Referrer-Policy', 'same-origin');
    const pathname = req.url.split('?')[0];
    if ((pathname.startsWith('/api/') || pathname === '/opds' || pathname.startsWith('/opds/')) && !reply.hasHeader('Cache-Control')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  return { authEnabled, hasSignedSession };
}
