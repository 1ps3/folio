// Authentication, OIDC ID-token verification, signed session tokens, and
// rate limiting for the Folio Book Clubs Hub.
//
// Supports three profile providers with zero external dependencies:
//   * local   — display-name + avatar-color profile stored in club_profiles
//   * apple   — Sign in with Apple OIDC ID tokens verified against Apple JWKS
//   * google  — Sign in with Google OIDC ID tokens verified against Google JWKS
//
// Native mobile/desktop clients authenticate with `Authorization: Bearer <token>`,
// while browser clients can use the HttpOnly `folio_club_session` cookie.

import crypto from 'node:crypto';
import { failureKey } from './auth.mjs';
import { db, internalSecret, newId } from './db.mjs';
import { UserError } from './errors.mjs';
import { fetchJson } from './net.mjs';

export const CLUB_SESSION_COOKIE = 'folio_club_session';

const DEFAULT_APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const DEFAULT_GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const APPLE_ISSUER = 'https://appleid.apple.com';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

const ALLOWED_JWT_ALGS = new Set(['RS256', 'ES256']);
const MAX_JWT_BYTES = 16 * 1024;
const MAX_SUB_LEN = 255;
const MAX_DISPLAY_NAME_LEN = 60;
const MAX_EMAIL_LEN = 254;
const CLOCK_SKEW_SEC = 60;
const MAX_FUTURE_IAT_SEC = 300;

const DEFAULT_JWKS_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const JWKS_TIMEOUT_MS = 10 * 1000;
const JWKS_MAX_BYTES = 256 * 1024;
const MAX_JWKS_KEYS = 100;
const MAX_RATE_KEYS = 10_000;
const MIN_CLUB_SECRET_LEN = 32;
const JWKS_ERROR_BACKOFF_MS = 5_000;
const ES256_SIG_BYTES = 64;
const SESSION_PRUNE_INTERVAL = 64;

const SESSION_VERSION = 'fc1';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const JWT_TYP_RE = /^(?:application\/)?jwt$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ILLEGAL_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g;

const AVATAR_PALETTE = [
  '#e2729b',
  '#d8ac62',
  '#c96a50',
  '#7da3eb',
  '#5c9c7d',
  '#a87cc7',
  '#d98555',
  '#6b8ea3'
];

const DEFAULT_RATE_LIMITS = {
  auth: { max: 20, windowMs: 10 * 60 * 1000 },
  join: { max: 15, windowMs: 10 * 60 * 1000 },
  write: { max: 120, windowMs: 60 * 1000 }
};

function parseLocalAuthEnabled(raw) {
  if (typeof raw === 'boolean') return raw;
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return true;
  if (/^(1|true|yes|on)$/.test(value)) return true;
  if (/^(0|false|no|off)$/.test(value)) return false;
  const err = new Error(`FOLIO_CLUBS_LOCAL_AUTH must be true or false (got "${String(raw).trim()}").`);
  err.code = 'FOLIO_CONFIG';
  throw err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function hasCookieName(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return true;
  }
  return false;
}

function lastValue(header) {
  const raw = Array.isArray(header) ? header[header.length - 1] : header;
  const parts = String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function appendSetCookie(reply, cookie) {
  const existing = reply.getHeader('set-cookie');
  if (!existing) {
    reply.header('Set-Cookie', cookie);
  } else if (Array.isArray(existing)) {
    reply.header('Set-Cookie', [...existing, cookie]);
  } else {
    reply.header('Set-Cookie', [String(existing), cookie]);
  }
}

function bodyOf(req) {
  const body = req.body;
  if (!isPlainObject(body)) {
    throw new UserError('Send a JSON object.', 400);
  }
  return body;
}

function sanitizeDisplayName(raw) {
  return String(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(ILLEGAL_CONTROL_RE, '')
    .toWellFormed()
    .trim();
}

function validateDisplayName(raw) {
  if (typeof raw !== 'string') {
    throw new UserError('Display name is required.', 400);
  }
  const cleaned = sanitizeDisplayName(raw);
  if (cleaned.length < 1 || cleaned.length > MAX_DISPLAY_NAME_LEN) {
    throw new UserError(`Display name must be between 1 and ${MAX_DISPLAY_NAME_LEN} characters.`, 400);
  }
  return cleaned;
}

function validateOptionalDisplayName(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new UserError('Display name must be text.', 400);
  }
  const cleaned = sanitizeDisplayName(raw);
  if (cleaned.length > MAX_DISPLAY_NAME_LEN) {
    throw new UserError(`Display name must be at most ${MAX_DISPLAY_NAME_LEN} characters.`, 400);
  }
  return cleaned;
}

function validateHexColor(raw) {
  if (typeof raw !== 'string' || !HEX_COLOR_RE.test(raw)) {
    throw new UserError('Avatar color must be a hex color like #e2729b.', 400);
  }
  return raw.toLowerCase();
}

function pickAvatarColor(seed = '') {
  let hash = 0;
  const text = String(seed || '');
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function sanitizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t]+/g, '')
    .replace(ILLEGAL_CONTROL_RE, '')
    .toWellFormed()
    .trim()
    .slice(0, MAX_EMAIL_LEN)
    .toWellFormed();
}

function emailLocalPart(email) {
  if (typeof email !== 'string') return '';
  const at = email.indexOf('@');
  if (at <= 0) return '';
  return sanitizeDisplayName(email.slice(0, at)).slice(0, MAX_DISPLAY_NAME_LEN).toWellFormed().trim();
}

function decodeCanonicalBase64Url(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !BASE64URL_RE.test(segment) || segment.length % 4 === 1) {
    return null;
  }
  const buf = Buffer.from(segment, 'base64url');
  // Reject non-canonical base64url encodings (non-zero unused trailing bits).
  if (buf.toString('base64url') !== segment) {
    return null;
  }
  return buf;
}

function decodeBase64UrlJson(segment) {
  const buf = decodeCanonicalBase64Url(segment);
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseStrictJwt(idToken) {
  if (typeof idToken !== 'string' || idToken.length === 0) {
    throw new UserError('Invalid identity token.', 401);
  }
  if (idToken.length > MAX_JWT_BYTES || Buffer.byteLength(idToken, 'utf8') > MAX_JWT_BYTES) {
    throw new UserError('Identity token is too large.', 401);
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new UserError('Invalid identity token.', 401);
  }
  const [headerB64, payloadB64, sigB64] = parts;

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    throw new UserError('Invalid identity token.', 401);
  }

  // RFC 7515 §4.1.11: reject any JWT declaring unsupported critical header extensions.
  if (Object.hasOwn(header, 'crit') && header.crit !== undefined) {
    throw new UserError('Unsupported critical identity token header.', 401);
  }

  // RFC 8725 §3.11: when typ is present, only accept standard JWT media types.
  if (Object.hasOwn(header, 'typ') && header.typ !== undefined) {
    if (typeof header.typ !== 'string' || !JWT_TYP_RE.test(header.typ.trim())) {
      throw new UserError('Unsupported identity token type.', 401);
    }
  }

  if (typeof header.alg !== 'string' || !ALLOWED_JWT_ALGS.has(header.alg)) {
    throw new UserError('Unsupported identity token algorithm.', 401);
  }
  if (typeof header.kid !== 'string' || header.kid.trim().length === 0 || header.kid.length > 256) {
    throw new UserError('Identity token is missing a key identifier.', 401);
  }

  const sigBuf = decodeCanonicalBase64Url(sigB64);
  if (!sigBuf || sigBuf.length === 0) {
    throw new UserError('Invalid identity token signature.', 401);
  }
  if (header.alg === 'ES256' && sigBuf.length !== ES256_SIG_BYTES) {
    throw new UserError('Invalid identity token signature.', 401);
  }

  return { headerB64, payloadB64, header, payload, sigBuf };
}

function jwkMatchesAlgorithm(jwk, alg) {
  if (!isPlainObject(jwk)) return false;
  if (alg === 'RS256' && jwk.kty !== 'RSA') return false;
  if (alg === 'ES256' && (jwk.kty !== 'EC' || jwk.crv !== 'P-256')) return false;
  if (Object.hasOwn(jwk, 'use') && jwk.use !== undefined && jwk.use !== null && jwk.use !== 'sig') return false;
  if (Object.hasOwn(jwk, 'alg') && jwk.alg !== undefined && jwk.alg !== null && jwk.alg !== alg) return false;
  if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes('verify')) return false;
  return true;
}

function createJwksResolver(jwksUrl, { allowPrivateJwks, jwksTtlMs, jwksRefreshCooldownMs, jwksErrorBackoffMs }) {
  let byKid = new Map(); // kid -> Array<{ jwk, keyObject? }>
  let fetchedAt = null;
  let lastForcedRefreshAt = null;
  let lastForcedErrorAt = null;
  let inflight = null;

  function refreshJwks({ forced = false } = {}) {
    if (inflight) return inflight;
    const promise = (async () => {
      try {
        let result;
        try {
          result = await fetchJson(jwksUrl, {
            timeoutMs: JWKS_TIMEOUT_MS,
            maxBytes: JWKS_MAX_BYTES,
            allowPrivateHost: allowPrivateJwks ? () => true : () => false
          });
        } catch {
          throw new UserError('Unable to fetch identity provider signing keys.', 503);
        }

        const json = result?.json;
        if (!isPlainObject(json) || !Array.isArray(json.keys)) {
          throw new UserError('Identity provider returned invalid signing keys.', 503);
        }

        const next = new Map();
        for (const jwk of json.keys.slice(0, MAX_JWKS_KEYS)) {
          if (!isPlainObject(jwk) || typeof jwk.kid !== 'string' || !jwk.kid) continue;
          let list = next.get(jwk.kid);
          if (!list) {
            list = [];
            next.set(jwk.kid, list);
          }
          list.push({ jwk, keyObject: null });
        }

        // Unconditionally reject empty key sets with 503 so cold starts never cache an
        // empty map and warm caches are never wiped by a degraded upstream response.
        if (next.size === 0) {
          throw new UserError('Identity provider returned no signing keys.', 503);
        }

        byKid = next;
        const completedAt = Date.now();
        fetchedAt = completedAt;
        if (forced) {
          lastForcedRefreshAt = completedAt;
          lastForcedErrorAt = null;
        }
        return byKid;
      } catch (err) {
        if (forced) {
          lastForcedErrorAt = Date.now();
        }
        throw err;
      } finally {
        inflight = null;
      }
    })();
    inflight = promise;
    return promise;
  }

  function matchingKeys(kid, alg) {
    const entries = byKid.get(kid);
    if (!entries || entries.length === 0) return [];
    const keys = [];
    for (const entry of entries) {
      if (!jwkMatchesAlgorithm(entry.jwk, alg)) continue;
      if (!entry.keyObject) {
        try {
          entry.keyObject = crypto.createPublicKey({ key: entry.jwk, format: 'jwk' });
        } catch {
          continue;
        }
      }
      keys.push(entry.keyObject);
    }
    return keys;
  }

  async function resolveKeys(kid, alg) {
    const now = Date.now();
    let refreshedThisCall = false;

    if (fetchedAt === null || now - fetchedAt >= jwksTtlMs) {
      await refreshJwks({ forced: false });
      refreshedThisCall = true;
    }

    if (byKid.has(kid)) {
      return matchingKeys(kid, alg);
    }

    // Unknown kid: coalesce on any in-flight refresh rather than issuing a duplicate upstream fetch.
    if (inflight) {
      await inflight;
      refreshedThisCall = true;
      if (byKid.has(kid)) return matchingKeys(kid, alg);
    }

    // Already refreshed (or awaited a refresh) on this call: no second back-to-back fetch.
    if (refreshedThisCall) {
      return [];
    }

    const refreshNow = Date.now();
    const inSuccessCooldown = lastForcedRefreshAt !== null && refreshNow - lastForcedRefreshAt < jwksRefreshCooldownMs;
    const inErrorBackoff = lastForcedErrorAt !== null && refreshNow - lastForcedErrorAt < jwksErrorBackoffMs;

    if (!inSuccessCooldown && !inErrorBackoff) {
      await refreshJwks({ forced: true });
      return matchingKeys(kid, alg);
    }

    return [];
  }

  return { resolveKeys };
}

function verifySignature(alg, signingInput, keyObject, sigBuf) {
  try {
    const verifyKey = alg === 'ES256' ? { key: keyObject, dsaEncoding: 'ieee-p1363' } : keyObject;
    return crypto.verify('sha256', signingInput, verifyKey, sigBuf);
  } catch {
    return false;
  }
}

function validateAudience(payload, allowedClientIds) {
  if (Object.hasOwn(payload, 'azp') && payload.azp !== undefined) {
    if (typeof payload.azp !== 'string' || payload.azp.trim().length === 0) {
      return false;
    }
  }
  const aud = payload.aud;
  if (typeof aud === 'string') {
    return allowedClientIds.has(aud);
  }
  if (Array.isArray(aud) && aud.length > 0) {
    const matched = aud.some((item) => typeof item === 'string' && allowedClientIds.has(item));
    if (!matched) return false;
    if (aud.length > 1) {
      return typeof payload.azp === 'string' && allowedClientIds.has(payload.azp);
    }
    return true;
  }
  return false;
}

function validateCommonClaims(payload, { allowedClientIds, nonce }) {
  if (!validateAudience(payload, allowedClientIds)) {
    throw new UserError('Invalid identity token audience.', 401);
  }

  if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0 || payload.sub.length > MAX_SUB_LEN) {
    throw new UserError('Invalid identity token subject.', 401);
  }

  const nowSec = Date.now() / 1000;

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || !(nowSec < payload.exp + CLOCK_SKEW_SEC)) {
    throw new UserError('Identity token has expired.', 401);
  }

  if (Object.hasOwn(payload, 'nbf') && payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || !(nowSec + CLOCK_SKEW_SEC >= payload.nbf)) {
      throw new UserError('Identity token is not valid yet.', 401);
    }
  }

  // OIDC Core §2 requires iat on ID tokens.
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || !(payload.iat <= nowSec + MAX_FUTURE_IAT_SEC)) {
    throw new UserError('Identity token issue time is invalid.', 401);
  }

  if (nonce !== undefined && nonce !== null && typeof nonce !== 'string') {
    throw new UserError('Invalid nonce.', 400);
  }
  const hasCallerNonce = typeof nonce === 'string' && nonce.length > 0;
  const hasTokenNonce = Object.hasOwn(payload, 'nonce') && payload.nonce !== undefined;

  if (hasTokenNonce || hasCallerNonce) {
    if (!hasCallerNonce || typeof payload.nonce !== 'string' || payload.nonce.length === 0) {
      throw new UserError('Identity token nonce mismatch.', 401);
    }
    // Strict SHA-256 preimage verification: prevents an attacker with an intercepted
    // JWT from echoing payload.nonce verbatim without knowing the client's raw nonce.
    const expectedHash = crypto.createHash('sha256').update(nonce, 'utf8').digest('hex');
    if (!timingSafeStringEqual(payload.nonce.toLowerCase(), expectedHash)) {
      throw new UserError('Identity token nonce mismatch.', 401);
    }
  }
}

function isUniqueConstraintError(err) {
  const message = String(err?.message || '');
  return message.includes('UNIQUE constraint failed') || err?.errcode === 2067;
}

/** Parses a comma-separated string or array of OAuth/OIDC client IDs into a Set. */
export function parseClientIds(raw) {
  const ids = new Set();
  if (raw == null) return ids;
  const entries = Array.isArray(raw) || raw instanceof Set ? [...raw] : [raw];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed) ids.add(trimmed);
    }
  }
  return ids;
}

export function createClubsAuth(options = {}) {
  const appleIds = parseClientIds(
    options.appleClientIds !== undefined
      ? options.appleClientIds
      : process.env.FOLIO_APPLE_CLIENT_ID || process.env.APPLE_CLIENT_ID || ''
  );
  const googleIds = parseClientIds(
    options.googleClientIds !== undefined
      ? options.googleClientIds
      : process.env.FOLIO_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || ''
  );

  const localAuthEnabled = parseLocalAuthEnabled(
    options.localAuthEnabled !== undefined ? options.localAuthEnabled : process.env.FOLIO_CLUBS_LOCAL_AUTH
  );
  if (!localAuthEnabled && appleIds.size === 0 && googleIds.size === 0) {
    const err = new Error(
      'FOLIO_CLUBS_LOCAL_AUTH cannot be false unless FOLIO_APPLE_CLIENT_ID or FOLIO_GOOGLE_CLIENT_ID is configured.'
    );
    err.code = 'FOLIO_CONFIG';
    throw err;
  }

  const rawConfiguredSecret =
    options.clubSecret !== undefined
      ? String(options.clubSecret ?? '')
      : String(process.env.FOLIO_CLUB_SECRET ?? '');
  const configuredSecret = rawConfiguredSecret.trim();
  if (configuredSecret.length > 0 && configuredSecret.length < MIN_CLUB_SECRET_LEN) {
    const err = new Error(
      `FOLIO_CLUB_SECRET must be at least ${MIN_CLUB_SECRET_LEN} characters long (or left blank to auto-generate one).`
    );
    err.code = 'FOLIO_CONFIG';
    throw err;
  }

  const appleJwksUrl = String(options.appleJwksUrl || DEFAULT_APPLE_JWKS_URL);
  const googleJwksUrl = String(options.googleJwksUrl || DEFAULT_GOOGLE_JWKS_URL);
  const allowPrivateJwks = Boolean(options.allowPrivateJwks);

  const jwksTtlMs =
    typeof options.jwksTtlMs === 'number' && Number.isFinite(options.jwksTtlMs) && options.jwksTtlMs > 0
      ? options.jwksTtlMs
      : DEFAULT_JWKS_TTL_MS;

  const jwksRefreshCooldownMs =
    typeof options.jwksRefreshCooldownMs === 'number' &&
    Number.isFinite(options.jwksRefreshCooldownMs) &&
    options.jwksRefreshCooldownMs >= 0
      ? options.jwksRefreshCooldownMs
      : DEFAULT_JWKS_REFRESH_COOLDOWN_MS;

  const jwksErrorBackoffMs =
    typeof options.jwksErrorBackoffMs === 'number' &&
    Number.isFinite(options.jwksErrorBackoffMs) &&
    options.jwksErrorBackoffMs >= 0
      ? options.jwksErrorBackoffMs
      : Math.min(JWKS_ERROR_BACKOFF_MS, jwksRefreshCooldownMs);

  const trustProxy = Boolean(options.trustProxy);

  const sessionTtlMs =
    typeof options.sessionTtlMs === 'number' && Number.isFinite(options.sessionTtlMs) && options.sessionTtlMs > 0
      ? options.sessionTtlMs
      : DEFAULT_SESSION_TTL_MS;

  const rateLimitConfig = {
    auth: { ...DEFAULT_RATE_LIMITS.auth, ...(options.rateLimits?.auth || {}) },
    join: { ...DEFAULT_RATE_LIMITS.join, ...(options.rateLimits?.join || {}) },
    write: { ...DEFAULT_RATE_LIMITS.write, ...(options.rateLimits?.write || {}) }
  };
  if (isPlainObject(options.rateLimits)) {
    for (const [bucket, cfg] of Object.entries(options.rateLimits)) {
      if (bucket !== 'auth' && bucket !== 'join' && bucket !== 'write' && isPlainObject(cfg)) {
        rateLimitConfig[bucket] = { ...DEFAULT_RATE_LIMITS.auth, ...cfg };
      }
    }
  }

  const appleJwks = createJwksResolver(appleJwksUrl, {
    allowPrivateJwks,
    jwksTtlMs,
    jwksRefreshCooldownMs,
    jwksErrorBackoffMs
  });
  const googleJwks = createJwksResolver(googleJwksUrl, {
    allowPrivateJwks,
    jwksTtlMs,
    jwksRefreshCooldownMs,
    jwksErrorBackoffMs
  });

  const rateBuckets = new Map(); // `${bucket}:${ipKey}` -> { count, resetAt }
  const sessionRevokedListeners = new Set();
  let issuedCount = 0;
  let consumedCount = 0;

  function pruneAuthTables(nowSec = Math.floor(Date.now() / 1000)) {
    db.prepare("DELETE FROM club_sessions WHERE expires_at <= ? OR revoked_at <> ''").run(nowSec);
    db.prepare('DELETE FROM club_consumed_tokens WHERE expires_at <= ?').run(nowSec);
  }

  // Prune expired/revoked sessions and expired consumed OIDC digests on startup.
  pruneAuthTables();

  function consumeIdToken(provider, headerB64, payloadB64, expSec) {
    const nowSec = Math.floor(Date.now() / 1000);
    const digest = crypto.createHash('sha256').update(`${provider}\n${headerB64}.${payloadB64}`, 'utf8').digest('hex');
    const expiresAt = Math.ceil(expSec + CLOCK_SKEW_SEC);

    db.prepare('DELETE FROM club_consumed_tokens WHERE digest = ? AND expires_at <= ?').run(digest, nowSec);
    const inserted = db
      .prepare('INSERT OR IGNORE INTO club_consumed_tokens (digest, expires_at) VALUES (?, ?)')
      .run(digest, expiresAt);
    if (inserted.changes === 0) {
      throw new UserError('This identity token has already been used.', 401);
    }

    consumedCount += 1;
    if (consumedCount % SESSION_PRUNE_INTERVAL === 0) {
      db.prepare('DELETE FROM club_consumed_tokens WHERE expires_at <= ?').run(nowSec);
    }
  }

  let derivedSessionKey = null;
  function getSessionKey() {
    if (derivedSessionKey) return derivedSessionKey;
    const rawSecret = configuredSecret || internalSecret('club_session');
    if (!rawSecret) {
      throw new Error('Club session secret is unavailable.');
    }
    derivedSessionKey = crypto
      .createHmac('sha256', String(rawSecret))
      .update('folio-club-session-v1')
      .digest();
    return derivedSessionKey;
  }

  function isSecureRequest(req) {
    const proto = req?.protocol;
    if (trustProxy) return proto === 'https';
    return proto === 'https' || lastValue(req?.headers?.['x-forwarded-proto']) === 'https';
  }

  function providers() {
    return {
      local: localAuthEnabled,
      apple: appleIds.size > 0,
      google: googleIds.size > 0
    };
  }

  async function verifyOidcToken(
    idToken,
    { provider, resolver, allowedClientIds, validateIssuer, requireEmailVerified, nonce }
  ) {
    const { headerB64, payloadB64, header, payload, sigBuf } = parseStrictJwt(idToken);
    const keys = await resolver.resolveKeys(header.kid, header.alg);
    if (keys.length === 0) {
      throw new UserError('Unknown identity token signing key.', 401);
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const verified = keys.some((keyObject) => verifySignature(header.alg, signingInput, keyObject, sigBuf));
    if (!verified) {
      throw new UserError('Invalid identity token signature.', 401);
    }

    if (!validateIssuer(payload.iss)) {
      throw new UserError('Invalid identity token issuer.', 401);
    }

    validateCommonClaims(payload, { allowedClientIds, nonce });

    if (requireEmailVerified && payload.email_verified !== true) {
      throw new UserError('Google account email must be verified.', 401);
    }

    consumeIdToken(provider, headerB64, payloadB64, payload.exp);
    return payload;
  }

  async function verifyAppleIdToken(idToken, { nonce } = {}) {
    if (appleIds.size === 0) {
      throw new UserError('Sign in with Apple is not configured on this server.', 503);
    }
    return verifyOidcToken(idToken, {
      provider: 'apple',
      resolver: appleJwks,
      allowedClientIds: appleIds,
      validateIssuer: (iss) => iss === APPLE_ISSUER,
      requireEmailVerified: false,
      nonce
    });
  }

  async function verifyGoogleIdToken(idToken, { nonce } = {}) {
    if (googleIds.size === 0) {
      throw new UserError('Sign in with Google is not configured on this server.', 503);
    }
    return verifyOidcToken(idToken, {
      provider: 'google',
      resolver: googleJwks,
      allowedClientIds: googleIds,
      validateIssuer: (iss) => typeof iss === 'string' && GOOGLE_ISSUERS.has(iss),
      requireEmailVerified: true,
      nonce
    });
  }

  function issueSessionToken(profileId) {
    if (typeof profileId !== 'string' || !profileId.trim()) {
      throw new Error('Cannot issue session token without a profile ID.');
    }
    const sid = newId('cses', 8);
    const iat = Math.floor(Date.now() / 1000);
    const ttlSec = Math.max(1, Math.floor(sessionTtlMs / 1000));
    const exp = iat + ttlSec;

    db.prepare('INSERT INTO club_sessions (id, profile_id, expires_at) VALUES (?, ?, ?)').run(sid, profileId, exp);
    issuedCount += 1;
    if (issuedCount % SESSION_PRUNE_INTERVAL === 0) {
      pruneAuthTables(iat);
    }

    const payloadB64 = Buffer.from(JSON.stringify({ sid, pid: profileId, iat, exp }), 'utf8').toString('base64url');
    const signingInput = `${SESSION_VERSION}.${payloadB64}`;
    const sigB64 = crypto.createHmac('sha256', getSessionKey()).update(signingInput).digest('base64url');
    return `${signingInput}.${sigB64}`;
  }

  function verifySessionToken(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [version, payloadB64, sigB64] = parts;
    if (version !== SESSION_VERSION) return null;
    if (!decodeCanonicalBase64Url(payloadB64)) return null;
    if (!BASE64URL_RE.test(sigB64) || sigB64.length !== 43 || !decodeCanonicalBase64Url(sigB64)) return null;

    const expectedSigB64 = crypto
      .createHmac('sha256', getSessionKey())
      .update(`${version}.${payloadB64}`)
      .digest('base64url');

    const givenBuf = Buffer.from(sigB64, 'utf8');
    const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
    if (givenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(givenBuf, expectedBuf)) {
      return null;
    }

    const payload = decodeBase64UrlJson(payloadB64);
    if (!payload) return null;
    if (typeof payload.sid !== 'string' || payload.sid.length === 0 || payload.sid.length > 128) return null;
    if (typeof payload.pid !== 'string' || payload.pid.length === 0 || payload.pid.length > 200) return null;
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!(payload.exp > nowSec)) return null;

    return { sid: payload.sid, pid: payload.pid, iat: payload.iat, exp: payload.exp };
  }

  function setSessionCookie(req, reply, token) {
    const maxAge = Math.max(0, Math.floor(sessionTtlMs / 1000));
    const secure = isSecureRequest(req);
    appendSetCookie(
      reply,
      `${CLUB_SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
    );
  }

  function clearSessionCookie(req, reply) {
    const secure = isSecureRequest(req);
    appendSetCookie(
      reply,
      `${CLUB_SESSION_COOKIE}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
    );
  }

  function publicProfile(row) {
    if (!row) return null;
    return {
      id: row.id,
      provider: row.provider,
      display_name: row.display_name,
      avatar_color: row.avatar_color,
      email: row.email,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  }

  function extractAllRequestTokens(req) {
    const tokens = new Set();
    const rawAuth = req?.headers?.authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (typeof authHeader === 'string') {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (match) tokens.add(match[1]);
    }
    const cookieToken = readCookie(req?.headers?.cookie, CLUB_SESSION_COOKIE);
    if (cookieToken) tokens.add(cookieToken);
    return [...tokens];
  }

  function hasExplicitHubAuth(req) {
    const rawAuth = req?.headers?.authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (typeof authHeader === 'string' && /^Bearer(?:\s|$)/i.test(authHeader.trim())) {
      return true;
    }
    return hasCookieName(req?.headers?.cookie, CLUB_SESSION_COOKIE);
  }

  function extractRequestToken(req) {
    const rawAuth = req?.headers?.authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (typeof authHeader === 'string') {
      const trimmed = authHeader.trim();
      if (/^Bearer(?:\s|$)/i.test(trimmed)) {
        const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
        return match ? match[1] : '';
      }
      // Explicitly ignore HTTP Basic (and any non-Bearer schemes) and fall back to the session cookie.
    }
    return readCookie(req?.headers?.cookie, CLUB_SESSION_COOKIE);
  }

  function authenticateSession(req) {
    const token = extractRequestToken(req);
    if (!token) return null;
    const verified = verifySessionToken(token);
    if (!verified) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const row = db
      .prepare(
        `
        SELECT
          p.id,
          p.provider,
          p.display_name,
          p.avatar_color,
          p.email,
          p.created_at,
          p.updated_at,
          s.id AS session_id,
          s.expires_at AS session_expires_at
        FROM club_sessions s
        JOIN club_profiles p ON p.id = s.profile_id
        WHERE s.id = ? AND s.profile_id = ? AND s.revoked_at = '' AND s.expires_at > ?
      `
      )
      .get(verified.sid, verified.pid, nowSec);
    if (!row) return null;
    return {
      profile: publicProfile(row),
      session: {
        sid: row.session_id,
        pid: row.id,
        iat: verified.iat,
        exp: Math.min(verified.exp, row.session_expires_at)
      }
    };
  }

  function authenticateRequest(req) {
    return authenticateSession(req)?.profile ?? null;
  }

  function requireSession(req) {
    const auth = authenticateSession(req);
    if (!auth) {
      throw new UserError('Sign in to access Book Clubs.', 401);
    }
    return auth;
  }

  function requireProfile(req) {
    return requireSession(req).profile;
  }

  function isSessionActive(sid, profileId) {
    if (!sid || !profileId) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    const row = db
      .prepare(
        "SELECT 1 FROM club_sessions WHERE id = ? AND profile_id = ? AND revoked_at = '' AND expires_at > ?"
      )
      .get(sid, profileId, nowSec);
    return Boolean(row);
  }

  function revokeSession(sid, profileId) {
    if (!sid) return;
    const result = db.prepare('DELETE FROM club_sessions WHERE id = ?').run(sid);
    if (result.changes === 0) return;
    for (const listener of sessionRevokedListeners) {
      try {
        listener({ sid, profileId });
      } catch {
        // Ignore listener errors during teardown.
      }
    }
  }

  function onSessionRevoked(listener) {
    if (typeof listener !== 'function') return () => {};
    sessionRevokedListeners.add(listener);
    return () => sessionRevokedListeners.delete(listener);
  }

  function checkRateLimit(req, bucket, override = undefined) {
    const bucketName = String(bucket || 'auth');
    const defaults = rateLimitConfig[bucketName] || DEFAULT_RATE_LIMITS.auth;
    const max =
      typeof override?.max === 'number' && Number.isFinite(override.max) ? override.max : defaults.max;
    const windowMs =
      typeof override?.windowMs === 'number' && Number.isFinite(override.windowMs) && override.windowMs > 0
        ? override.windowMs
        : defaults.windowMs;

    const now = Date.now();
    if (max <= 0) {
      throw new UserError('Too many attempts. Try again later.', 429, {
        retry_after: Math.max(1, Math.ceil(windowMs / 1000))
      });
    }

    // Opportunistically drop expired entries at the front of the map.
    for (const [k, v] of rateBuckets) {
      if (v.resetAt > now) break;
      rateBuckets.delete(k);
    }

    const key = `${bucketName}:${failureKey(req?.ip)}`;
    const entry = rateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
      rateBuckets.delete(key);
      if (rateBuckets.size >= MAX_RATE_KEYS) {
        for (const [k, v] of rateBuckets) {
          if (v.resetAt <= now) rateBuckets.delete(k);
        }
      }
      if (rateBuckets.size >= MAX_RATE_KEYS) {
        rateBuckets.delete(rateBuckets.keys().next().value);
      }
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }

    if (entry.count >= max) {
      const retry_after = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      throw new UserError('Too many attempts. Try again later.', 429, { retry_after });
    }

    entry.count += 1;
  }

  function upsertOidcProfile({ provider, sub, fallbackName, requestedColor, email }) {
    const selectBySub = db.prepare(
      'SELECT id, provider, display_name, avatar_color, email, created_at, updated_at FROM club_profiles WHERE provider = ? AND provider_sub = ?'
    );
    const selectById = db.prepare(
      'SELECT id, provider, display_name, avatar_color, email, created_at, updated_at FROM club_profiles WHERE id = ?'
    );

    let existing = selectBySub.get(provider, sub);
    if (!existing) {
      const id = newId('prof', 6);
      const avatarColor = requestedColor || pickAvatarColor(`${provider}:${sub}`);
      try {
        db.prepare(
          'INSERT INTO club_profiles (id, provider, provider_sub, auth_provider, auth_subject, display_name, avatar_color, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(id, provider, sub, provider, sub, fallbackName, avatarColor, email);
        return selectById.get(id);
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        existing = selectBySub.get(provider, sub);
        if (!existing) throw err;
      }
    }

    const nextName = existing.display_name && existing.display_name.trim() ? existing.display_name : fallbackName;
    const nextEmail = email || existing.email || '';
    if (nextName !== existing.display_name || nextEmail !== existing.email) {
      db.prepare("UPDATE club_profiles SET display_name = ?, email = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextName, nextEmail, existing.id);
      return selectById.get(existing.id);
    }

    return existing;
  }

  function registerClubAuthRoutes(app, { includeProfileRoutes = true } = {}) {
    app.get('/api/clubs/auth/providers', async () => providers());

    app.post('/api/clubs/auth/apple', async (req, reply) => {
      checkRateLimit(req, 'auth');
      const body = bodyOf(req);
      const idToken = body.id_token ?? body.idToken;
      const requestedName = validateOptionalDisplayName(body.display_name ?? body.displayName);
      const rawColor = body.avatar_color ?? body.avatarColor;
      const requestedColor = rawColor === undefined || rawColor === null || rawColor === '' ? '' : validateHexColor(rawColor);
      const nonce = body.nonce;
      if (nonce !== undefined && nonce !== null && typeof nonce !== 'string') {
        throw new UserError('Nonce must be text.', 400);
      }

      const claims = await verifyAppleIdToken(idToken, { nonce });
      const email = sanitizeEmail(claims.email);
      const fallbackName = requestedName || emailLocalPart(email) || 'Apple Reader';
      const row = upsertOidcProfile({
        provider: 'apple',
        sub: claims.sub,
        fallbackName,
        requestedColor,
        email
      });

      const token = issueSessionToken(row.id);
      setSessionCookie(req, reply, token);
      return { profile: publicProfile(row), token };
    });

    app.post('/api/clubs/auth/google', async (req, reply) => {
      checkRateLimit(req, 'auth');
      const body = bodyOf(req);
      const idToken = body.id_token ?? body.idToken;
      const requestedName = validateOptionalDisplayName(body.display_name ?? body.displayName);
      const rawColor = body.avatar_color ?? body.avatarColor;
      const requestedColor = rawColor === undefined || rawColor === null || rawColor === '' ? '' : validateHexColor(rawColor);
      const nonce = body.nonce;
      if (nonce !== undefined && nonce !== null && typeof nonce !== 'string') {
        throw new UserError('Nonce must be text.', 400);
      }

      const claims = await verifyGoogleIdToken(idToken, { nonce });
      const email = sanitizeEmail(claims.email);
      const claimName =
        typeof claims.name === 'string'
          ? sanitizeDisplayName(claims.name).slice(0, MAX_DISPLAY_NAME_LEN).toWellFormed().trim()
          : '';
      const fallbackName = requestedName || claimName || emailLocalPart(email) || 'Google Reader';
      const row = upsertOidcProfile({
        provider: 'google',
        sub: claims.sub,
        fallbackName,
        requestedColor,
        email
      });

      const token = issueSessionToken(row.id);
      setSessionCookie(req, reply, token);
      return { profile: publicProfile(row), token };
    });

    app.post('/api/clubs/auth/local', async (req, reply) => {
      if (!localAuthEnabled) {
        throw new UserError('Local profiles are disabled on this server. Sign in with Apple or Google.', 403);
      }
      checkRateLimit(req, 'auth');
      const body = bodyOf(req);
      const displayName = validateDisplayName(body.display_name ?? body.displayName);
      const rawColor = body.avatar_color ?? body.avatarColor;
      const avatarColor =
        rawColor === undefined || rawColor === null || rawColor === ''
          ? pickAvatarColor(displayName)
          : validateHexColor(rawColor);

      const id = newId('prof', 6);
      db.prepare(
        "INSERT INTO club_profiles (id, provider, provider_sub, auth_provider, auth_subject, display_name, avatar_color, email) VALUES (?, 'local', '', 'local', '', ?, ?, '')"
      ).run(id, displayName, avatarColor);

      const row = db
        .prepare(
          'SELECT id, provider, display_name, avatar_color, email, created_at, updated_at FROM club_profiles WHERE id = ?'
        )
        .get(id);

      const token = issueSessionToken(row.id);
      setSessionCookie(req, reply, token);
      return { profile: publicProfile(row), token };
    });

    app.post('/api/clubs/auth/logout', async (req, reply) => {
      checkRateLimit(req, 'write');
      for (const token of extractAllRequestTokens(req)) {
        const verified = verifySessionToken(token);
        if (verified) {
          revokeSession(verified.sid, verified.pid);
        }
      }
      clearSessionCookie(req, reply);
      return { ok: true };
    });

    if (includeProfileRoutes) {
      app.get('/api/clubs/profile', async (req) => requireProfile(req));

      app.put('/api/clubs/profile', async (req) => {
        checkRateLimit(req, 'write');
        const profile = requireProfile(req);
        const body = bodyOf(req);

        const updates = [];
        const values = [];

        if (Object.hasOwn(body, 'display_name') || Object.hasOwn(body, 'displayName')) {
          const rawName = Object.hasOwn(body, 'display_name') ? body.display_name : body.displayName;
          updates.push('display_name = ?');
          values.push(validateDisplayName(rawName));
        }

        if (Object.hasOwn(body, 'avatar_color') || Object.hasOwn(body, 'avatarColor')) {
          const rawColor = Object.hasOwn(body, 'avatar_color') ? body.avatar_color : body.avatarColor;
          updates.push('avatar_color = ?');
          values.push(validateHexColor(rawColor));
        }

        if (updates.length > 0) {
          updates.push("updated_at = datetime('now')");
          values.push(profile.id);
          const result = db.prepare(`UPDATE club_profiles SET ${updates.join(', ')} WHERE id = ?`).run(...values);
          if (result.changes === 0) {
            throw new UserError('Sign in to access Book Clubs.', 401);
          }
        }

        const row = db
          .prepare(
            'SELECT id, provider, display_name, avatar_color, email, created_at, updated_at FROM club_profiles WHERE id = ?'
          )
          .get(profile.id);
        if (!row) {
          throw new UserError('Sign in to access Book Clubs.', 401);
        }
        return publicProfile(row);
      });
    }
  }

  return {
    providers,
    localAuthEnabled,
    verifyAppleIdToken,
    verifyGoogleIdToken,
    issueSessionToken,
    verifySessionToken,
    setSessionCookie,
    clearSessionCookie,
    hasExplicitHubAuth,
    authenticateSession,
    authenticateRequest,
    requireSession,
    requireProfile,
    isSessionActive,
    revokeSession,
    onSessionRevoked,
    checkRateLimit,
    validateDisplayName,
    validateHexColor,
    publicProfile,
    registerClubAuthRoutes
  };
}
