// Unified Book Clubs REST API + spoiler-safe SSE event bus.
//
// Supports both:
//   * Book Clubs Hub protocol (`Authorization: Bearer fc1...`, `folio_club_session`
//     cookie, OIDC Apple/Google auth, and `FOLIO_MODE=clubs` standalone hubs)
//   * Personal Folio Web Book Clubs (`folio_club_profile` signed cookie and
//     optional trusted reverse-proxy OAuth/OIDC headers in `FOLIO_MODE=all`)
//
// Both protocols operate over the exact same SQLite tables and real-time SSE bus
// so Web and native iOS/macOS/Android members can collaborate in the same clubs.

import crypto from 'node:crypto';
import net from 'node:net';
import { fetchOfferedCover } from './acquire.mjs';
import { clubCorsHeaders, failureKey, matchedAllowedOrigin, originMatchesRequest } from './auth.mjs';
import { db, getOrCreateClubCookieSecret, newId, pickSpineColors, transaction } from './db.mjs';
import { allowedPrivateOrigins, coverSource } from './directories.mjs';
import { UserError } from './errors.mjs';
import { LOCAL_COVER, dropUnusedCover, storeCoverImage } from './library.mjs';
import { classifyAddress } from './net.mjs';

const CLUB_COOKIE = 'folio_club_profile';
const CLUB_COOKIE_MAX_AGE = 31536000; // 1 year
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ILLEGAL_TEXT_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g;
const CONTROL_OR_SPACE = /[\x00-\x1f\x7f\s]/;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (power of 2 -> unbiased)
const INVITE_LEN = 8;

const READING_STATUSES = new Set(['unread', 'reading', 'finished']);
const HUB_MEMBER_STATUSES = new Set(['reading', 'finished', 'paused']);
const THREAD_KINDS = new Set(['discussion', 'checkpoint', 'general']);
const COPY_FORMATS = new Set(['hardcover', 'paperback', 'audiobook', 'ebook', 'other']);
const HUB_COPY_STATUSES = new Set(['available', 'requested', 'lent', 'unavailable']);
const PROXY_AUTH_PROVIDERS = new Set(['google', 'apple', 'oidc']);
const AVATAR_PALETTE = ['#e2729b', '#d8ac62', '#7da3eb', '#7fa886', '#c87d5b', '#a884d4', '#5fa8a8', '#c86464'];

const MAX_CLUBS_PER_PROFILE = 50;
const MAX_THREADS_PER_CLUB = 200;
const MAX_MESSAGES_PER_THREAD = 10_000;
const MAX_POLLS_PER_CLUB = 200;
const MAX_INITIAL_POLL_OPTIONS = 20;
const MAX_POLL_OPTIONS = 30;
const MAX_COPIES_PER_CLUB = 500;

const MAX_HUB_SSE_PER_PROFILE = 10;
const MAX_HUB_SSE_PER_IP = 20;
const MAX_HUB_SSE_PER_CLUB = 100;
const MAX_HUB_SSE_GLOBAL = 500;
const MAX_SSE_BUFFERED_BYTES = 256 * 1024;
const MAX_WEB_SSE_PER_PROFILE = 8;
const MAX_WEB_SSE_GLOBAL = 200;
const SSE_HEARTBEAT_MS = 25_000;

let lastTimestampMs = 0;

/** Strictly monotonic ISO-8601 UTC timestamp so rapid sequential events order cleanly. */
function utcNow() {
  const ms = Math.max(Date.now(), lastTimestampMs + 1);
  lastTimestampMs = ms;
  return new Date(ms).toISOString();
}

function toIsoTimestamp(raw) {
  if (!raw) return utcNow();
  const s = String(raw);
  const normalized = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

function isClubLeaderRole(role) {
  return role === 'owner' || role === 'host';
}

// ── Shared Sanitization & Validation Helpers ──

/** Strict local-only cover sanitizer used for persisted Web club records (/covers/... or /data/covers/...). */
function sanitizeLocalCoverUrl(url) {
  if (typeof url !== 'string') return '';
  const raw = url.trim();
  if (!raw || raw.length > 2048) return '';
  if (CONTROL_OR_SPACE.test(raw) || raw.includes('\\') || raw.startsWith('//')) return '';
  if (!raw.startsWith('/covers/') && !raw.startsWith('/data/covers/')) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '';
  }
  if (raw.includes('..') || decoded.includes('..') || decoded.includes('\\') || CONTROL_OR_SPACE.test(decoded)) {
    return '';
  }
  return LOCAL_COVER.test(raw) ? raw : '';
}

/** Extracts and validates the inner http(s) URL from a /api/search/cover?url=... path, or '' if malformed. */
function extractSearchCoverInnerUrl(raw) {
  if (!raw.startsWith('/api/search/cover?url=')) return '';
  if (raw.includes('..') || raw.includes('#')) return '';
  let parsed;
  try {
    parsed = new URL(raw, 'http://folio.local');
  } catch {
    return '';
  }
  if (parsed.pathname !== '/api/search/cover' || parsed.hash) return '';
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'url') return '';
  const inner = parsed.searchParams.get('url') || '';
  if (!inner || inner.length > 1500 || CONTROL_OR_SPACE.test(inner)) return '';
  let target;
  try {
    target = new URL(inner);
  } catch {
    return '';
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || !target.hostname) return '';
  if (target.username || target.password) return '';
  return inner;
}

/**
 * Allows '', local /covers/... or /data/covers/... raster paths, or a vetted
 * /api/search/cover?url=<offered search result cover>. Rejects '..', control chars,
 * '//', 'javascript:', 'data:', arbitrary external URLs, and unvetted /api/search/cover
 * links not offered by a recent search.
 */
export function sanitizeCoverUrl(url) {
  if (typeof url !== 'string') return '';
  const raw = url.trim();
  if (!raw || raw.length > 2048) return '';
  if (CONTROL_OR_SPACE.test(raw) || raw.includes('\\') || raw.startsWith('//')) return '';

  const local = sanitizeLocalCoverUrl(raw);
  if (local) return local;

  const inner = extractSearchCoverInnerUrl(raw);
  if (!inner) return '';
  if (coverSource(inner) === undefined) return '';
  return `/api/search/cover?url=${encodeURIComponent(inner)}`;
}

/**
 * Persists a vetted /api/search/cover?url=... image locally under /data/covers/ so
 * Web club picks and poll nominations only ever store local /covers/ or /data/covers/ paths
 * (surviving restarts and eliminating external SSRF/beacon exposure).
 * Returns { url, newlyCached } so callers can clean up newly created files on rollback.
 */
async function resolveClubCoverUrl(url, idPrefix) {
  const local = sanitizeLocalCoverUrl(url);
  if (local) return { url: local, newlyCached: false };
  if (typeof url !== 'string') return { url: '', newlyCached: false };
  const raw = url.trim();
  if (!raw || raw.length > 2048 || CONTROL_OR_SPACE.test(raw) || raw.includes('\\')) {
    return { url: '', newlyCached: false };
  }
  const inner = extractSearchCoverInnerUrl(raw);
  if (!inner || coverSource(inner) === undefined) return { url: '', newlyCached: false };
  try {
    const { body } = await fetchOfferedCover(inner);
    const stored = storeCoverImage(idPrefix, body);
    return { url: stored, newlyCached: Boolean(stored) };
  } catch {
    return { url: '', newlyCached: false };
  }
}

function isDisallowedDownloadHost(hostname, origin) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const fam = net.isIP(host);
  if (fam) {
    if (classifyAddress(host) !== 'public') return true;
    // Also unwrap IPv4-mapped IPv6 literals (both dotted and hex form, e.g. ::ffff:7f00:1).
    if (host.startsWith('::ffff:')) {
      const tail = host.slice(7);
      if (net.isIP(tail) === 4) {
        return classifyAddress(tail) !== 'public';
      }
      const parts = tail.split(':');
      if (parts.length !== 2) return true;
      const hi = parseInt(parts[0], 16);
      const lo = parseInt(parts[1], 16);
      if (!Number.isFinite(hi) || !Number.isFinite(lo)) return true;
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return classifyAddress(v4) !== 'public';
    }
    return false;
  }
  // Reject single-label hostnames (e.g. `metadata`, `redis`) and `.lan` / `.home.arpa`
  // unless that exact origin is an enabled user-configured directory (e.g. `calibre-web-automated:8083`).
  const isInternalName = !host.includes('.') || host.endsWith('.lan') || host.endsWith('.home.arpa');
  if (isInternalName && !allowedPrivateOrigins().has(origin)) {
    return true;
  }
  return false;
}

/**
 * Allows '' or clean normalized http:// / https:// URLs (no backslashes, no embedded
 * credentials, no localhost or private/loopback/reserved IP literals, no unconfigured
 * single-label / .lan / .home.arpa hosts) or shelfmark:// / readarr:// handoff links
 * up to 1024 chars with no control characters.
 */
export function sanitizeDownloadUrl(url) {
  if (typeof url !== 'string') return '';
  const raw = url.trim();
  if (!raw || raw.length > 1024 || CONTROL_OR_SPACE.test(raw) || raw.includes('\\')) return '';
  const lower = raw.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    const afterScheme = raw.slice(raw.indexOf('://') + 3);
    const authority = afterScheme.split(/[/?#]/, 1)[0];
    if (authority.includes('@')) return '';
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';
      if (parsed.username || parsed.password) return '';
      if (isDisallowedDownloadHost(parsed.hostname, parsed.origin)) return '';
      return parsed.href.length <= 1024 ? parsed.href : '';
    } catch {
      return '';
    }
  }
  if (/^(?:shelfmark|readarr):\/\/[^\s\x00-\x1f\x7f@\\]+$/i.test(raw)) {
    return raw;
  }
  return '';
}

/** Validates strict 6-digit hex colors (#rrggbb) with a safe fallback. */
export function sanitizeColor(hex, fallback = '#e2729b') {
  if (typeof hex === 'string' && HEX_COLOR.test(hex.trim())) {
    return hex.trim().toLowerCase();
  }
  return fallback;
}

function bodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new UserError('Send a JSON object.', 400);
  }
  return body;
}

function optionalBodyOf(req) {
  if (req.body === undefined || req.body === null || req.body === '') return {};
  return bodyOf(req);
}

function hasKey(obj, snakeKey, camelKey) {
  return snakeKey in obj || (Boolean(camelKey) && camelKey in obj);
}

function pick(obj, snakeKey, camelKey) {
  if (snakeKey in obj) return obj[snakeKey];
  if (camelKey && camelKey in obj) return obj[camelKey];
  return undefined;
}

function cleanText(value, max, label, { multiline = false } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new UserError(`${label} must be text.`, 400);
  }
  let s = String(value).replace(ILLEGAL_TEXT_CHARS, '');
  if (!multiline) s = s.replace(/[\r\n\t]+/g, ' ');
  return s.toWellFormed().trim().slice(0, max).toWellFormed();
}

function cleanWebText(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new UserError(`${label} must be text.`, 400);
  }
  return String(value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '').toWellFormed().trim().slice(0, max).toWellFormed();
}

function clampedInt(value, min, max, label) {
  const n = Number(value);
  if (typeof value === 'boolean' || value === '' || value === null || !Number.isFinite(n)) {
    throw new UserError(`${label} must be a number.`, 400);
  }
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanStrictProgressPct(value, label = 'Progress') {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new UserError(`${label} must be a whole number from 0 to 100.`, 400);
    }
    n = Number(trimmed);
  } else {
    throw new UserError(`${label} must be a whole number from 0 to 100.`, 400);
  }
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw new UserError(`${label} must be a whole number from 0 to 100.`, 400);
  }
  return n;
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function cleanCalendarDate(value, label = 'Date') {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new UserError(`${label} must be a valid YYYY-MM-DD date.`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match || !isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    throw new UserError(`${label} must be a valid YYYY-MM-DD date.`, 400);
  }
  return trimmed;
}

function cleanIsoTimestamp(value, label = 'Timestamp') {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new UserError(`${label} must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-31T23:59:59Z).`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(trimmed);
  if (!match) {
    throw new UserError(`${label} must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-31T23:59:59Z).`, 400);
  }
  const [, y, m, d, hh, mm, ss = '00', , tz, tzH, tzM] = match;
  if (
    !isValidCalendarDate(Number(y), Number(m), Number(d)) ||
    Number(hh) > 23 ||
    Number(mm) > 59 ||
    Number(ss) > 59 ||
    (tz !== 'Z' && (Number(tzH) > 23 || Number(tzM) > 59))
  ) {
    throw new UserError(`${label} must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-31T23:59:59Z).`, 400);
  }
  if (!Number.isFinite(Date.parse(trimmed))) {
    throw new UserError(`${label} must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-31T23:59:59Z).`, 400);
  }
  return trimmed;
}

function cleanHubCoverUrl(value) {
  const ref = cleanText(value, 2000, 'Cover URL');
  if (!ref) return '';
  if (LOCAL_COVER.test(ref)) return ref;
  if (/\s/.test(ref)) {
    throw new UserError('Cover URL must be an http(s) URL or a local /covers/ path.', 400);
  }
  let parsed;
  try {
    parsed = new URL(ref);
  } catch {
    throw new UserError('Cover URL must be an http(s) URL or a local /covers/ path.', 400);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new UserError('Cover URL must be an http(s) URL or a local /covers/ path.', 400);
  }
  return ref;
}

function cleanIsbn(value) {
  return cleanText(value, 32, 'ISBN').replace(/[^0-9Xx-]/g, '').slice(0, 20);
}

function cleanLimit(raw, fallback = 100, min = 1, max = 200) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new UserError('limit must be a positive whole number.', 400);
    }
    n = Number(trimmed);
  } else {
    throw new UserError('limit must be a positive whole number.', 400);
  }
  if (!Number.isSafeInteger(n) || n < min) {
    throw new UserError(`limit must be a whole number of at least ${min}.`, 400);
  }
  return Math.min(max, n);
}

function generateHubInviteCode() {
  const bytes = crypto.randomBytes(INVITE_LEN);
  let out = '';
  for (let i = 0; i < INVITE_LEN; i++) {
    out += INVITE_ALPHABET[bytes[i] & 31];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function generateWebInviteCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(INVITE_LEN);
    let code = '';
    for (let i = 0; i < INVITE_LEN; i++) {
      code += INVITE_ALPHABET[bytes[i] & 31];
    }
    const taken = db.prepare('SELECT 1 FROM clubs WHERE invite_code = ?').get(code);
    if (!taken) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function normalizeInviteCode(raw) {
  return String(raw ?? '').replace(/[\s-]+/g, '').toUpperCase();
}

function isInviteCollision(err) {
  const msg = String(err?.message || '');
  return err?.errcode === 2067 || /UNIQUE constraint failed:\s*clubs\.invite_code/i.test(msg);
}

function isForbiddenSseBrowserRequest(req, allowedOrigins, options = {}) {
  const mode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
  const dest = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
  if (mode === 'navigate' || mode === 'nested-navigate' || (dest && dest !== 'empty')) {
    return true;
  }

  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site) {
    if (site !== 'same-origin' && site !== 'none' && !matchedAllowedOrigin(req, allowedOrigins)) {
      return true;
    }
    return false;
  }

  // Plain-HTTP LAN browsers omit Sec-Fetch-*; validate Origin and fall back to Referer
  // (matching isCrossSiteWrite) while keeping headerless native Bearer clients unaffected.
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    if (origin === 'null') return true;
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      return true;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return true;
    if (allowedOrigins.has(originUrl.origin)) return false;
    return !originMatchesRequest(originUrl, req, options);
  }

  const referer = String(req.headers.referer || '').trim();
  if (!referer) return false;
  let refUrl;
  try {
    refUrl = new URL(referer);
  } catch {
    return true;
  }
  if (refUrl.protocol !== 'http:' && refUrl.protocol !== 'https:') return true;
  if (allowedOrigins.has(refUrl.origin)) return false;
  return !originMatchesRequest(refUrl, req, options);
}

function pickAvatarColor(seed = '') {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

// ── Web Pick & Option Validation ──

/** Validates all synchronous Web pick fields BEFORE any network/disk cover caching occurs. */
function validateWebClubPickSync(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Current pick must be a book object.', 400);
  }
  const title = cleanWebText(raw.title, 300, 'Pick title');
  if (!title) throw new UserError('Pick title is required.', 400);
  const author = cleanWebText(raw.author, 200, 'Pick author');
  const defaults = pickSpineColors(title);
  const pickObj = {
    title,
    author,
    cover_url: '',
    spine_color: sanitizeColor(raw.spine_color, defaults.spineColor),
    spine_dark: sanitizeColor(raw.spine_dark, defaults.spineDark)
  };
  if (raw.isbn !== undefined && raw.isbn !== null && raw.isbn !== '') {
    pickObj.isbn = cleanWebText(raw.isbn, 20, 'ISBN').replace(/[^0-9Xx-]/g, '');
  }
  if (raw.year !== undefined && raw.year !== null && raw.year !== '') {
    pickObj.year = cleanWebText(raw.year, 12, 'Year');
  }
  if (raw.pages !== undefined && raw.pages !== null && raw.pages !== '') {
    const p = Number(raw.pages);
    if (Number.isFinite(p) && p > 0) pickObj.pages = Math.min(20000, Math.max(1, Math.round(p)));
  }
  const downloadUrl = sanitizeDownloadUrl(raw.download_url);
  if (downloadUrl) pickObj.download_url = downloadUrl;
  const sourceName = cleanWebText(raw.source_name, 80, 'Source');
  if (sourceName) pickObj.source_name = sourceName;
  if (raw.book_id !== undefined) {
    pickObj.book_id = raw.book_id === null || raw.book_id === '' ? null : cleanWebText(raw.book_id, 64, 'Book ID');
  }
  return { pick: pickObj, rawCoverUrl: raw.cover_url };
}

/** Validates all synchronous Web poll option fields BEFORE any network/disk cover caching occurs. */
function validateWebOptionSync(raw, optId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Poll option must be a JSON object.', 400);
  }
  const title = cleanWebText(raw.title, 300, 'Book title');
  if (!title) throw new UserError('Book title is required.', 400);
  const defaults = pickSpineColors(title);
  return {
    id: optId,
    title,
    author: cleanWebText(raw.author, 200, 'Author'),
    rawCoverUrl: raw.cover_url,
    cover_url: '',
    source_name: cleanWebText(raw.source_name, 80, 'Source'),
    download_url: sanitizeDownloadUrl(raw.download_url),
    spine_color: sanitizeColor(raw.spine_color, defaults.spineColor)
  };
}

function validateHubPollOption(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Each poll option must be a JSON object.', 400);
  }
  const title = cleanText(raw.title, 300, 'Option title');
  if (!title) throw new UserError('Option title is required.', 400);
  const defaults = pickSpineColors(title);
  return {
    title,
    author: cleanText(raw.author, 200, 'Option author'),
    cover_url: cleanHubCoverUrl(pick(raw, 'cover_url', 'coverUrl')),
    isbn: cleanIsbn(raw.isbn),
    pitch: cleanText(raw.pitch, 500, 'Pitch', { multiline: true }),
    spine_color: defaults.spineColor
  };
}

function parseStoredPickJson(jsonStr) {
  if (!jsonStr) return null;
  try {
    const parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.title) return null;
    return {
      ...parsed,
      cover_url: sanitizeLocalCoverUrl(parsed.cover_url),
      download_url: parsed.download_url ? sanitizeDownloadUrl(parsed.download_url) : undefined,
      spine_color: sanitizeColor(parsed.spine_color, '#7d1d1c')
    };
  } catch {
    return null;
  }
}

function buildWebPickFromClub(clubRow) {
  const fromJson = parseStoredPickJson(clubRow.current_pick_json);
  if (fromJson) return fromJson;
  if (!clubRow.current_book_title) return null;
  const defaults = pickSpineColors(clubRow.current_book_title);
  return {
    title: clubRow.current_book_title,
    author: clubRow.current_book_author || '',
    cover_url: sanitizeLocalCoverUrl(clubRow.current_book_cover_url),
    spine_color: defaults.spineColor,
    spine_dark: defaults.spineDark,
    ...(clubRow.current_book_isbn ? { isbn: clubRow.current_book_isbn } : {})
  };
}

function buildHubCurrentPick(club) {
  const title = club.current_book_title || parseStoredPickJson(club.current_pick_json)?.title || '';
  if (!title) return null;
  const fallbackPick = parseStoredPickJson(club.current_pick_json);
  return {
    id: `pick-${club.id}`,
    title,
    author: club.current_book_author || fallbackPick?.author || '',
    cover_url: club.current_book_cover_url || fallbackPick?.cover_url || '',
    isbn: club.current_book_isbn || fallbackPick?.isbn || '',
    checkpoint_label: club.pace_label || club.checkpoint_label || ''
  };
}

function buildPickJsonFromHubFields({ title, author = '', coverUrl = '', isbn = '' }) {
  if (!title) return '';
  const defaults = pickSpineColors(title);
  return JSON.stringify({
    title,
    author,
    cover_url: sanitizeLocalCoverUrl(coverUrl),
    spine_color: defaults.spineColor,
    spine_dark: defaults.spineDark,
    ...(isbn ? { isbn } : {})
  });
}

function collectClubCoverUrls(clubId) {
  const urls = [];
  const clubRow = db.prepare('SELECT current_pick_json, current_book_cover_url FROM clubs WHERE id = ?').get(clubId);
  const pickObj = parseStoredPickJson(clubRow?.current_pick_json);
  if (pickObj?.cover_url) urls.push(pickObj.cover_url);
  if (clubRow?.current_book_cover_url) urls.push(clubRow.current_book_cover_url);
  const optRows = db
    .prepare(
      `
      SELECT o.cover_url
      FROM club_poll_options o
      JOIN club_polls p ON p.id = o.poll_id
      WHERE p.club_id = ? AND o.cover_url <> ''
    `
    )
    .all(clubId);
  for (const row of optRows) {
    if (row.cover_url) urls.push(row.cover_url);
  }
  return [...new Set(urls)];
}

// ── Web Cookie & Reverse-Proxy Identity Helpers ──

function clubCookieSecret() {
  const envSecret = String(process.env.FOLIO_CLUB_SECRET || '').trim();
  return envSecret || getOrCreateClubCookieSecret();
}

function signProfileId(profileId) {
  const sig = crypto
    .createHmac('sha256', clubCookieSecret())
    .update(`folio-club-profile:${profileId}`)
    .digest('hex');
  return `${profileId}.${sig}`;
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function verifySignedProfileCookie(rawToken) {
  const token = String(rawToken || '').trim();
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const profileId = token.slice(0, dot);
  const givenSig = token.slice(dot + 1);
  if (!/^[a-z0-9_-]{4,64}$/i.test(profileId) || !/^[0-9a-f]{64}$/.test(givenSig)) return null;
  const expectedSig = crypto
    .createHmac('sha256', clubCookieSecret())
    .update(`folio-club-profile:${profileId}`)
    .digest('hex');
  const a = Buffer.from(givenSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return profileId;
}

function isSecureRequest(req, trustProxy) {
  if (req.protocol === 'https') return true;
  if (trustProxy) return false;
  const raw = req.headers['x-forwarded-proto'];
  const list = String(Array.isArray(raw) ? raw[raw.length - 1] : raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list[list.length - 1] === 'https';
}

function setWebProfileCookie(req, reply, profileId, trustProxy) {
  const secure = isSecureRequest(req, trustProxy);
  const cookie = `${CLUB_COOKIE}=${signProfileId(profileId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${CLUB_COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`;
  const existing = reply.getHeader('set-cookie');
  if (!existing) {
    reply.header('Set-Cookie', cookie);
  } else if (Array.isArray(existing)) {
    reply.header('Set-Cookie', [...existing, cookie]);
  } else {
    reply.header('Set-Cookie', [String(existing), cookie]);
  }
}

function buildTrustBlockList(trustProxy) {
  if (!Array.isArray(trustProxy) || trustProxy.length === 0) return null;
  const bl = new net.BlockList();
  for (const rawEntry of trustProxy) {
    const entry = String(rawEntry).trim().toLowerCase();
    if (entry === 'loopback') {
      bl.addSubnet('127.0.0.0', 8, 'ipv4');
      bl.addAddress('::1', 'ipv6');
    } else if (entry === 'linklocal') {
      bl.addSubnet('169.254.0.0', 16, 'ipv4');
      bl.addSubnet('fe80::', 10, 'ipv6');
    } else if (entry === 'uniquelocal') {
      bl.addSubnet('10.0.0.0', 8, 'ipv4');
      bl.addSubnet('172.16.0.0', 12, 'ipv4');
      bl.addSubnet('192.168.0.0', 16, 'ipv4');
      bl.addSubnet('fc00::', 7, 'ipv6');
    } else {
      const [addr, prefix] = entry.split('/');
      const fam = net.isIP(addr);
      if (!fam) continue;
      const type = fam === 6 ? 'ipv6' : 'ipv4';
      if (prefix === undefined) bl.addAddress(addr, type);
      else bl.addSubnet(addr, Number(prefix), type);
    }
  }
  return bl;
}

function isTrustedProxyPeer(req, blockList) {
  if (!blockList) return false;
  let addr = String(req.raw?.socket?.remoteAddress || req.socket?.remoteAddress || '').trim().toLowerCase();
  if (!addr) return false;
  addr = addr.split('%')[0];
  if (addr.startsWith('::ffff:')) {
    const v4 = addr.slice(7);
    if (net.isIP(v4) === 4) addr = v4;
  }
  const fam = net.isIP(addr);
  if (!fam) return false;
  return blockList.check(addr, fam === 6 ? 'ipv6' : 'ipv4');
}

function singleHeader(value) {
  if (Array.isArray(value)) return String(value[0] || '');
  return String(value || '');
}

function proxyHeadersActive() {
  return String(process.env.FOLIO_CLUB_AUTH_HEADERS || '').trim().toLowerCase() === 'true';
}

function webPublicProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    auth_provider: row.auth_provider || row.provider || 'local',
    created_at: row.created_at
  };
}

function hubPublicProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider || row.auth_provider || 'local',
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    email: row.email || '',
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at
  };
}

// ── Hub Hydration Helpers ──

function requireHubMember(clubId, profileId) {
  const member = db
    .prepare(
      'SELECT club_id, profile_id, role, progress_pct, reading_progress, current_chapter, status, joined_at, updated_at FROM club_members WHERE club_id = ? AND profile_id = ?'
    )
    .get(clubId, profileId);
  if (!member) throw new UserError('Club not found.', 404);
  return member;
}

function requireHubOwner(clubId, profileId) {
  const member = requireHubMember(clubId, profileId);
  if (!isClubLeaderRole(member.role)) {
    throw new UserError('Only a club owner can perform this action.', 403);
  }
  return member;
}

function listHubMembers(clubId) {
  return db
    .prepare(
      `
      SELECT
        m.profile_id,
        p.display_name,
        p.avatar_color,
        m.role,
        m.progress_pct,
        m.current_chapter,
        m.status,
        m.joined_at,
        m.updated_at
      FROM club_members m
      JOIN club_profiles p ON p.id = m.profile_id
      WHERE m.club_id = ?
      ORDER BY CASE WHEN m.role IN ('owner', 'host') THEN 0 ELSE 1 END, m.joined_at ASC, m.rowid ASC
    `
    )
    .all(clubId)
    .map((m) => ({
      ...m,
      role: isClubLeaderRole(m.role) ? 'owner' : 'member'
    }));
}

function hydrateHubMember(clubId, profileId) {
  const row = db
    .prepare(
      `
      SELECT
        m.club_id,
        m.profile_id,
        p.display_name,
        p.avatar_color,
        m.role,
        m.progress_pct,
        m.current_chapter,
        m.status,
        m.joined_at,
        m.updated_at
      FROM club_members m
      JOIN club_profiles p ON p.id = m.profile_id
      WHERE m.club_id = ? AND m.profile_id = ?
    `
    )
    .get(clubId, profileId);
  if (!row) return null;
  return { ...row, role: isClubLeaderRole(row.role) ? 'owner' : 'member' };
}

function hydrateHubClubRow(club, profileId) {
  const members = listHubMembers(club.id);
  const me = members.find((m) => m.profile_id === profileId);
  return {
    id: club.id,
    name: club.name,
    description: club.description,
    invite_code: club.invite_code,
    current_book_title: club.current_book_title,
    current_book_author: club.current_book_author,
    current_book_cover_url: club.current_book_cover_url,
    current_book_isbn: club.current_book_isbn,
    pace_label: club.pace_label,
    current_pick: buildHubCurrentPick(club),
    created_by: club.created_by,
    created_at: club.created_at,
    updated_at: club.updated_at,
    member_count: members.length,
    my_role: me?.role ?? 'member',
    my_progress_pct: me?.progress_pct ?? 0,
    members
  };
}

function hydrateHubClub(clubId, profileId) {
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId);
  if (!club) throw new UserError('Club not found.', 404);
  return hydrateHubClubRow(club, profileId);
}

function broadcastHubClubPayload(club) {
  return {
    club_id: club.id,
    id: club.id,
    name: club.name,
    description: club.description,
    invite_code: club.invite_code,
    current_book_title: club.current_book_title,
    current_book_author: club.current_book_author,
    current_book_cover_url: club.current_book_cover_url,
    current_book_isbn: club.current_book_isbn,
    pace_label: club.pace_label,
    current_pick: buildHubCurrentPick(club),
    created_by: club.created_by,
    created_at: club.created_at,
    updated_at: club.updated_at,
    member_count: club.member_count
  };
}

function formatHubMessageForViewer(msg, threadMinProgressPct, viewerProfileId, viewerProgressPct) {
  const effectiveMin = Math.max(Number(threadMinProgressPct) || 0, Number(msg.min_progress_pct) || 0);
  const authorId = msg.author_id || msg.profile_id;
  const spoilerHidden = viewerProgressPct < effectiveMin && authorId !== viewerProfileId;
  return {
    id: msg.id,
    club_id: msg.club_id,
    thread_id: msg.thread_id,
    author_id: authorId,
    author_name: msg.author_name,
    author_avatar_color: msg.author_avatar_color,
    body: spoilerHidden ? '' : msg.body,
    min_progress_pct: msg.min_progress_pct,
    effective_min_progress_pct: effectiveMin,
    quote_text: spoilerHidden ? '' : msg.quote_text,
    quote_chapter: spoilerHidden ? '' : msg.quote_chapter,
    spoiler_hidden: spoilerHidden,
    created_at: msg.created_at
  };
}

function isPollClosed(poll) {
  return poll.status !== 'open' || Boolean(poll.closes_at && Date.parse(poll.closes_at) <= Date.now());
}

function hydrateHubPollRow(poll, viewerProfileId) {
  const options = db
    .prepare(
      `
      SELECT o.id, o.title, o.author, o.cover_url,
        (SELECT json_group_array(v.profile_id ORDER BY v.profile_id)
         FROM club_poll_votes v WHERE v.poll_id = o.poll_id AND v.option_id = o.id) AS voter_ids
      FROM club_poll_options o
      WHERE o.poll_id = ? AND (o.club_id = ? OR o.club_id = '')
      ORDER BY o.created_at ASC, o.rowid ASC
    `
    )
    .all(poll.id, poll.club_id)
    .map((o) => {
      const voterIds = JSON.parse(o.voter_ids);
      return {
        id: o.id,
        title: o.title,
        author: o.author,
        cover_url: o.cover_url,
        vote_count: voterIds.length,
        voter_ids: voterIds,
        voted_by_me: voterIds.includes(viewerProfileId)
      };
    });

  const closed = isPollClosed(poll);
  return {
    id: poll.id,
    club_id: poll.club_id,
    title: poll.title,
    status: closed ? 'closed' : 'open',
    is_closed: closed,
    my_vote_option_id: options.find((o) => o.voted_by_me)?.id ?? null,
    created_at: toIsoTimestamp(poll.created_at),
    closes_at: poll.closes_at ? new Date(poll.closes_at).toISOString() : null,
    options
  };
}

function listHubPolls(clubId, profileId, limit) {
  const polls = db
    .prepare('SELECT * FROM club_polls WHERE club_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(clubId, limit);
  return polls.map((poll) => hydrateHubPollRow(poll, profileId));
}

function hydrateHubPoll(pollId, clubId, viewerProfileId) {
  const poll = db.prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?').get(pollId, clubId);
  if (!poll) throw new UserError('Poll not found.', 404);
  return hydrateHubPollRow(poll, viewerProfileId);
}

function hydrateHubCopy(copyId, clubId) {
  return db
    .prepare(
      `
      SELECT
        c.id,
        c.club_id,
        c.owner_id,
        c.title,
        c.author,
        c.isbn,
        c.format,
        c.condition_note,
        c.status,
        c.borrower_id,
        c.due_date,
        c.notes,
        c.created_at,
        c.updated_at,
        po.display_name AS owner_name,
        COALESCE(pb.display_name, c.borrower_name, '') AS borrower_name
      FROM club_copies c
      JOIN club_profiles po ON po.id = COALESCE(NULLIF(c.owner_id, ''), c.profile_id)
      LEFT JOIN club_profiles pb ON pb.id = c.borrower_id AND c.borrower_id <> ''
      WHERE c.id = ? AND c.club_id = ?
    `
    )
    .get(copyId, clubId);
}

// ── Web Domain Query Builders ──

function formatWebClubSummary(row) {
  return {
    id: row.id,
    name: row.name,
    accent_color: row.accent_color,
    invite_code: row.invite_code,
    current_pick: buildWebPickFromClub(row),
    meeting_at: row.meeting_at,
    checkpoint_label: row.checkpoint_label || row.pace_label || '',
    created_by: row.created_by,
    created_at: row.created_at,
    role: isClubLeaderRole(row.my_role) ? 'host' : 'member',
    member_count: Number(row.member_count || 0),
    unread_count: Number(row.unread_count || 0),
    my_progress: Number(row.my_progress || 0),
    my_status: READING_STATUSES.has(row.my_status) ? row.my_status : 'unread',
    share_progress: Boolean(row.my_share_progress)
  };
}

function buildWebClubSummary(clubId, profileId) {
  const row = db
    .prepare(
      `
      SELECT
        c.*,
        cm.role AS my_role,
        cm.reading_progress AS my_progress,
        cm.reading_status AS my_status,
        cm.share_progress AS my_share_progress,
        cm.last_seen_at AS my_last_seen_at,
        (SELECT COUNT(*) FROM club_members m2 WHERE m2.club_id = c.id) AS member_count,
        (
          SELECT COUNT(*) FROM club_messages msg
          WHERE msg.club_id = c.id
            AND msg.profile_id <> ?
            AND replace(replace(msg.created_at, 'T', ' '), 'Z', '') > replace(replace(cm.last_seen_at, 'T', ' '), 'Z', '')
        ) AS unread_count
      FROM clubs c
      JOIN club_members cm ON cm.club_id = c.id AND cm.profile_id = ?
      WHERE c.id = ?
    `
    )
    .get(profileId, profileId, clubId);
  if (!row) return null;
  return formatWebClubSummary(row);
}

function listWebClubsForProfile(profileId) {
  const rows = db
    .prepare(
      `
      SELECT
        c.*,
        cm.role AS my_role,
        cm.reading_progress AS my_progress,
        cm.reading_status AS my_status,
        cm.share_progress AS my_share_progress,
        cm.last_seen_at AS my_last_seen_at,
        (SELECT COUNT(*) FROM club_members m2 WHERE m2.club_id = c.id) AS member_count,
        (
          SELECT COUNT(*) FROM club_messages msg
          WHERE msg.club_id = c.id
            AND msg.profile_id <> ?
            AND replace(replace(msg.created_at, 'T', ' '), 'Z', '') > replace(replace(cm.last_seen_at, 'T', ' '), 'Z', '')
        ) AS unread_count
      FROM clubs c
      JOIN club_members cm ON cm.club_id = c.id AND cm.profile_id = ?
      ORDER BY cm.joined_at ASC, c.created_at ASC
    `
    )
    .all(profileId, profileId);
  return rows.map(formatWebClubSummary);
}

function formatWebMember(row, callerId) {
  const isMe = row.profile_id === callerId;
  const share = Boolean(row.share_progress);
  const canSeePace = share || isMe;
  return {
    profile_id: row.profile_id,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    role: isClubLeaderRole(row.role) ? 'host' : 'member',
    reading_progress: canSeePace ? Number(row.reading_progress || 0) : null,
    reading_status: canSeePace ? (READING_STATUSES.has(row.reading_status) ? row.reading_status : 'unread') : null,
    share_progress: share,
    last_seen_at: row.last_seen_at,
    joined_at: row.joined_at,
    is_me: isMe
  };
}

function listWebMembers(clubId, callerId) {
  const rows = db
    .prepare(
      `
      SELECT cm.*, p.display_name, p.avatar_color
      FROM club_members cm
      JOIN club_profiles p ON p.id = cm.profile_id
      WHERE cm.club_id = ?
      ORDER BY CASE WHEN cm.role IN ('host', 'owner') THEN 0 ELSE 1 END, cm.joined_at ASC
    `
    )
    .all(clubId);
  return rows.map((row) => formatWebMember(row, callerId));
}

function getWebMemberView(clubId, profileId, callerId) {
  const row = db
    .prepare(
      `
      SELECT cm.*, p.display_name, p.avatar_color
      FROM club_members cm
      JOIN club_profiles p ON p.id = cm.profile_id
      WHERE cm.club_id = ? AND cm.profile_id = ?
    `
    )
    .get(clubId, profileId);
  return row ? formatWebMember(row, callerId) : null;
}

function formatWebThread(row, callerProgress) {
  const isGeneral = Boolean(row.is_general);
  const minPct = Number(row.min_progress_pct || 0);
  const locked = !isGeneral && minPct > Number(callerProgress || 0);
  const lastMsgLocked = Number(row.last_message_min_pct || 0) > Number(callerProgress || 0);
  const previewRaw = String(row.last_preview || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    id: row.id,
    club_id: row.club_id,
    title: row.title,
    min_progress_pct: minPct,
    is_general: isGeneral,
    created_by: row.created_by,
    created_at: row.created_at,
    message_count: Number(row.message_count || 0),
    last_message_at: row.last_message_at || null,
    last_preview: locked || lastMsgLocked ? '' : previewRaw,
    locked_for_me: locked
  };
}

const WEB_THREAD_SELECT = `
  SELECT
    t.*,
    (SELECT COUNT(*) FROM club_messages m WHERE m.thread_id = t.id) AS message_count,
    (SELECT m.created_at FROM club_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_at,
    (SELECT m.min_progress_pct FROM club_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_min_pct,
    (
      SELECT CASE WHEN m.body <> '' THEN m.body ELSE m.quote_text END
      FROM club_messages m
      WHERE m.thread_id = t.id
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT 1
    ) AS last_preview
  FROM club_threads t
`;

function listWebThreads(clubId, callerProgress) {
  const rows = db
    .prepare(
      `
      ${WEB_THREAD_SELECT}
      WHERE t.club_id = ?
      ORDER BY t.is_general DESC, t.min_progress_pct ASC, t.created_at ASC
    `
    )
    .all(clubId);
  return rows.map((row) => formatWebThread(row, callerProgress));
}

function getWebThreadView(clubId, threadId, callerProgress) {
  const row = db.prepare(`${WEB_THREAD_SELECT} WHERE t.id = ? AND t.club_id = ?`).get(threadId, clubId);
  return row ? formatWebThread(row, callerProgress) : null;
}

function listWebMessages(clubId, threadId, callerId, callerProgress, peek = false) {
  return db
    .prepare(
      `
      SELECT
        m.id,
        m.club_id,
        m.thread_id,
        COALESCE(NULLIF(m.profile_id, ''), m.author_id) AS profile_id,
        p.display_name AS author_name,
        p.avatar_color AS author_color,
        m.body,
        m.min_progress_pct,
        m.quote_text,
        m.quote_chapter,
        m.created_at
      FROM club_messages m
      JOIN club_profiles p ON p.id = COALESCE(NULLIF(m.profile_id, ''), m.author_id)
      WHERE m.club_id = ? AND m.thread_id = ?
      ORDER BY m.created_at ASC, m.rowid ASC
    `
    )
    .all(clubId, threadId)
    .map(({ min_progress_pct: msgMinPct, ...msg }) => {
      const hidden = !peek && Number(msgMinPct || 0) > Number(callerProgress || 0) && msg.profile_id !== callerId;
      return hidden ? { ...msg, body: '', quote_text: '', quote_chapter: '' } : msg;
    });
}

function getWebMessageView(messageId) {
  return db
    .prepare(
      `
      SELECT
        m.id,
        m.club_id,
        m.thread_id,
        COALESCE(NULLIF(m.profile_id, ''), m.author_id) AS profile_id,
        p.display_name AS author_name,
        p.avatar_color AS author_color,
        m.body,
        m.quote_text,
        m.quote_chapter,
        m.created_at
      FROM club_messages m
      JOIN club_profiles p ON p.id = COALESCE(NULLIF(m.profile_id, ''), m.author_id)
      WHERE m.id = ?
    `
    )
    .get(messageId);
}

function buildWebPoll(pollRow, callerId) {
  const options = db
    .prepare(
      `
      SELECT o.id, o.title, o.author, o.cover_url, o.source_name, o.spine_color,
        p.display_name AS nominated_by_name,
        (SELECT json_group_array(v.profile_id ORDER BY v.profile_id)
         FROM club_poll_votes v WHERE v.poll_id = o.poll_id AND v.option_id = o.id) AS voter_ids
      FROM club_poll_options o
      LEFT JOIN club_profiles p ON p.id = COALESCE(NULLIF(o.nominated_by, ''), NULLIF(o.proposed_by, ''))
      WHERE o.poll_id = ?
      ORDER BY o.created_at ASC, o.rowid ASC
    `
    )
    .all(pollRow.id)
    .map((o) => {
      const voterIds = JSON.parse(o.voter_ids);
      return {
        id: o.id,
        title: o.title,
        author: o.author,
        cover_url: sanitizeLocalCoverUrl(o.cover_url),
        nominated_by_name: o.nominated_by_name ?? undefined,
        source_name: o.source_name || undefined,
        spine_color: sanitizeColor(o.spine_color, '#7d1d1c'),
        vote_count: voterIds.length,
        voter_ids: voterIds,
        voted_by_me: voterIds.includes(callerId)
      };
    });

  const closed = isPollClosed(pollRow);
  return {
    id: pollRow.id,
    club_id: pollRow.club_id,
    title: pollRow.title,
    status: closed ? 'closed' : 'open',
    is_closed: closed,
    my_vote_option_id: options.find((o) => o.voted_by_me)?.id ?? null,
    created_at: toIsoTimestamp(pollRow.created_at),
    closes_at: pollRow.closes_at ? new Date(pollRow.closes_at).toISOString() : null,
    options
  };
}

function listWebPolls(clubId, callerId) {
  const polls = db
    .prepare(
      `
      SELECT * FROM club_polls
      WHERE club_id = ?
      ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, rowid DESC
    `
    )
    .all(clubId);
  return polls.map((p) => buildWebPoll(p, callerId));
}

function formatWebCopy(row, callerId) {
  const status = row.status === 'lent' ? 'lent' : 'available';
  const ownerId = row.profile_id || row.owner_id;
  const borrowerPid = row.borrower_profile_id || row.borrower_id || '';
  return {
    id: row.id,
    club_id: row.club_id,
    profile_id: ownerId,
    owner_name: row.owner_name,
    owner_color: row.owner_color,
    book_id: row.book_id || null,
    title: row.title,
    author: row.author,
    condition_note: row.condition_note,
    status,
    borrower_name: row.borrower_name || row.borrower_profile_name || '',
    created_at: row.created_at,
    is_mine: ownerId === callerId,
    is_borrowed_by_me: status === 'lent' && Boolean(borrowerPid && borrowerPid === callerId)
  };
}

function listWebCopies(clubId, callerId) {
  const rows = db
    .prepare(
      `
      SELECT cc.*, p.display_name AS owner_name, p.avatar_color AS owner_color,
        COALESCE(pb.display_name, '') AS borrower_profile_name
      FROM club_copies cc
      JOIN club_profiles p ON p.id = COALESCE(NULLIF(cc.profile_id, ''), cc.owner_id)
      LEFT JOIN club_profiles pb ON pb.id = COALESCE(NULLIF(cc.borrower_profile_id, ''), NULLIF(cc.borrower_id, ''))
      WHERE cc.club_id = ? AND cc.status <> 'unavailable'
      ORDER BY cc.created_at DESC, cc.rowid DESC
    `
    )
    .all(clubId);
  return rows.map((row) => formatWebCopy(row, callerId));
}

function getWebCopyView(copyId, callerId) {
  const row = db
    .prepare(
      `
      SELECT cc.*, p.display_name AS owner_name, p.avatar_color AS owner_color,
        COALESCE(pb.display_name, '') AS borrower_profile_name
      FROM club_copies cc
      JOIN club_profiles p ON p.id = COALESCE(NULLIF(cc.profile_id, ''), cc.owner_id)
      LEFT JOIN club_profiles pb ON pb.id = COALESCE(NULLIF(cc.borrower_profile_id, ''), NULLIF(cc.borrower_id, ''))
      WHERE cc.id = ?
    `
    )
    .get(copyId);
  return row ? formatWebCopy(row, callerId) : null;
}

function buildWebClubDetail(clubId, callerId) {
  const club = buildWebClubSummary(clubId, callerId);
  if (!club) return null;
  return {
    club,
    members: listWebMembers(clubId, callerId),
    threads: listWebThreads(clubId, club.my_progress),
    polls: listWebPolls(clubId, callerId),
    copies: listWebCopies(clubId, callerId)
  };
}

// ── Route Registration + Unified Per-App SSE Event Bus ──

export function registerClubRoutes(app, clubsAuthOrOptions = null, maybeOptions = {}) {
  let clubsAuth = null;
  let options = {};
  if (clubsAuthOrOptions && typeof clubsAuthOrOptions.requireProfile === 'function') {
    clubsAuth = clubsAuthOrOptions;
    options = maybeOptions || {};
  } else {
    options = clubsAuthOrOptions || {};
    clubsAuth = options.clubsAuth || null;
  }

  const serverMode = options.mode === 'clubs' ? 'clubs' : 'all';
  const allowedOrigins = options.allowedOrigins instanceof Set ? options.allowedOrigins : new Set();
  const rawTrustProxy = options.trustProxy ?? false;
  const trustProxyBool = Boolean(rawTrustProxy);
  const trustBlockList = buildTrustBlockList(rawTrustProxy);

  const maxWebSsePerProfile =
    Number.isInteger(options.maxSsePerProfile) && options.maxSsePerProfile > 0
      ? options.maxSsePerProfile
      : MAX_WEB_SSE_PER_PROFILE;
  const maxWebSseGlobal =
    Number.isInteger(options.maxSseGlobal) && options.maxSseGlobal > 0
      ? options.maxSseGlobal
      : MAX_WEB_SSE_GLOBAL;

  // Per-Fastify-instance SSE registries so tests / multiple apps stay isolated.
  const allStreams = new Set();
  const streamsByClub = new Map(); // clubId -> Set<entry>

  const hubStreamsAll = new Set();
  const hubStreamsByClub = new Map();
  const hubStreamsByProfile = new Map();
  const hubStreamsByIp = new Map();

  const webStreamsAll = new Set();
  const webStreamsByProfile = new Map(); // ordered oldest -> newest for per-profile eviction

  function removeStream(entry) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.heartbeat) {
      clearInterval(entry.heartbeat);
      entry.heartbeat = null;
    }
    allStreams.delete(entry);

    const clubSet = streamsByClub.get(entry.clubId);
    if (clubSet) {
      clubSet.delete(entry);
      if (clubSet.size === 0) streamsByClub.delete(entry.clubId);
    }

    if (entry.protocol === 'hub') {
      hubStreamsAll.delete(entry);
      const hc = hubStreamsByClub.get(entry.clubId);
      if (hc) {
        hc.delete(entry);
        if (hc.size === 0) hubStreamsByClub.delete(entry.clubId);
      }
      const hp = hubStreamsByProfile.get(entry.profileId);
      if (hp) {
        hp.delete(entry);
        if (hp.size === 0) hubStreamsByProfile.delete(entry.profileId);
      }
      const hi = hubStreamsByIp.get(entry.ipKey);
      if (hi) {
        hi.delete(entry);
        if (hi.size === 0) hubStreamsByIp.delete(entry.ipKey);
      }
    } else {
      webStreamsAll.delete(entry);
      const wp = webStreamsByProfile.get(entry.profileId);
      if (wp) {
        wp.delete(entry);
        if (wp.size === 0) webStreamsByProfile.delete(entry.profileId);
      }
    }

    entry.reqRaw.off('close', entry.onDisconnect);
    entry.reqRaw.off('aborted', entry.onDisconnect);
    entry.resRaw.off('close', entry.onDisconnect);
    entry.resRaw.off('error', entry.onDisconnect);
  }

  function closeStream(entry, { destroySocket = false } = {}) {
    removeStream(entry);
    try {
      if (!entry.resRaw.writableEnded) entry.resRaw.end();
    } catch {
      // Ignore already-closed stream.
    }
    if (destroySocket) {
      try {
        if (!entry.resRaw.destroyed) entry.resRaw.destroy();
      } catch {
        // Ignore already-destroyed response.
      }
      try {
        if (entry.reqRaw.socket && !entry.reqRaw.socket.destroyed) entry.reqRaw.socket.destroy();
      } catch {
        // Ignore already-destroyed socket.
      }
    }
  }

  function bufferedBytes(entry) {
    const resLen = entry.resRaw?.writableLength || 0;
    const sockLen = entry.resRaw?.socket?.writableLength || 0;
    return resLen + sockLen;
  }

  function isHubStreamSessionValid(entry) {
    if (entry.protocol !== 'hub') return true;
    if (typeof entry.sessionExp === 'number' && Math.floor(Date.now() / 1000) >= entry.sessionExp) {
      return false;
    }
    if (entry.sessionId && typeof clubsAuth?.isSessionActive === 'function') {
      return clubsAuth.isSessionActive(entry.sessionId, entry.profileId);
    }
    return true;
  }

  function safeWrite(entry, chunk) {
    if (entry.closed || entry.resRaw.destroyed || entry.resRaw.writableEnded) {
      closeStream(entry);
      return;
    }
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (entry.protocol === 'hub' && bufferedBytes(entry) + chunkBytes > MAX_SSE_BUFFERED_BYTES) {
      closeStream(entry, { destroySocket: true });
      return;
    }
    try {
      entry.resRaw.write(chunk);
      if (entry.protocol === 'hub' && bufferedBytes(entry) > MAX_SSE_BUFFERED_BYTES) {
        closeStream(entry, { destroySocket: true });
      }
    } catch {
      closeStream(entry, { destroySocket: entry.protocol === 'hub' });
    }
  }

  function eventFrame(clubId, type, extra = {}) {
    return `event: ${type}\ndata: ${JSON.stringify({ type, club_id: clubId, ...extra })}\n\n`;
  }

  function emitClubEvent(clubId, eventName, { hubPayload = {}, webExtra = {}, targetProfileId = null } = {}) {
    const subs = streamsByClub.get(clubId);
    if (!subs || subs.size === 0) return;
    let hubChunk = null;
    let webChunk = null;
    for (const entry of [...subs]) {
      if (targetProfileId && entry.profileId !== targetProfileId) continue;
      if (entry.protocol === 'hub') {
        if (!isHubStreamSessionValid(entry)) {
          closeStream(entry, { destroySocket: true });
          continue;
        }
        if (hubChunk === null) hubChunk = eventFrame(clubId, eventName, hubPayload);
        safeWrite(entry, hubChunk);
      } else {
        if (webChunk === null) webChunk = eventFrame(clubId, eventName, webExtra);
        safeWrite(entry, webChunk);
      }
    }
  }

  function emitPollUpdate(clubId, pollId) {
    const subs = streamsByClub.get(clubId);
    if (!subs || subs.size === 0) return;
    let hubChunk = null;
    let webChunk = null;
    for (const entry of [...subs]) {
      if (entry.protocol === 'hub') {
        if (!isHubStreamSessionValid(entry)) {
          closeStream(entry, { destroySocket: true });
          continue;
        }
        if (hubChunk === null) {
          hubChunk = eventFrame(clubId, 'poll_updated', { poll_id: pollId, ...hydrateHubPoll(pollId, clubId, null) });
        }
        safeWrite(entry, hubChunk);
      } else {
        if (webChunk === null) webChunk = eventFrame(clubId, 'poll_updated', { poll_id: pollId });
        safeWrite(entry, webChunk);
      }
    }
  }

  function emitSpoilerSafeMessage(clubId, threadMinProgressPct, fullMessage) {
    const subs = streamsByClub.get(clubId);
    if (!subs || subs.size === 0) return;
    const memberProgressStmt = db.prepare('SELECT progress_pct FROM club_members WHERE club_id = ? AND profile_id = ?');
    const webChunk = eventFrame(clubId, 'message_created', { thread_id: fullMessage.thread_id });
    for (const entry of [...subs]) {
      if (entry.protocol === 'hub') {
        if (!isHubStreamSessionValid(entry)) {
          closeStream(entry, { destroySocket: true });
          continue;
        }
        const current = memberProgressStmt.get(clubId, entry.profileId);
        if (!current) {
          closeStream(entry, { destroySocket: true });
          continue;
        }
        const view = formatHubMessageForViewer(fullMessage, threadMinProgressPct, entry.profileId, current.progress_pct);
        safeWrite(entry, eventFrame(clubId, 'message_created', view));
      } else {
        safeWrite(entry, webChunk);
      }
    }
  }

  function evictWebStream(entry) {
    try {
      if (!entry.resRaw.writableEnded && !entry.resRaw.destroyed) {
        entry.resRaw.write(eventFrame(entry.clubId, 'evicted'));
      }
    } catch {
      // Socket already closed.
    }
    closeStream(entry, { destroySocket: false });
  }

  function closeStreamsForMember(clubId, profileId) {
    const subs = streamsByClub.get(clubId);
    if (!subs) return;
    for (const entry of [...subs]) {
      if (entry.profileId === profileId) {
        closeStream(entry, { destroySocket: entry.protocol === 'hub' });
      }
    }
  }

  function closeStreamsForSession(sessionId) {
    if (!sessionId) return;
    for (const entry of [...hubStreamsAll]) {
      if (entry.sessionId === sessionId) closeStream(entry, { destroySocket: true });
    }
  }

  function closeStreamsForClub(clubId) {
    const subs = streamsByClub.get(clubId);
    if (!subs) return;
    for (const entry of [...subs]) {
      closeStream(entry, { destroySocket: entry.protocol === 'hub' });
    }
  }

  const unsubscribeSessionRevoked =
    typeof clubsAuth?.onSessionRevoked === 'function'
      ? clubsAuth.onSessionRevoked(({ sid }) => closeStreamsForSession(sid))
      : () => {};

  let closing = false;
  function closeAllStreams() {
    closing = true;
    for (const entry of [...allStreams]) {
      closeStream(entry, { destroySocket: entry.protocol === 'hub' });
    }
  }

  // preClose runs before Fastify waits on server.close(), preventing open SSE
  // keep-alive sockets from deadlocking graceful shutdown.
  app.addHook('preClose', async () => {
    closeAllStreams();
  });

  app.addHook('onClose', async () => {
    unsubscribeSessionRevoked();
    closeAllStreams();
  });

  // ── Identity Resolution (Hub vs Web) ──

  function isHubRequest(req) {
    if (serverMode === 'clubs') return true;
    if (clubsAuth && typeof clubsAuth.hasExplicitHubAuth === 'function' && clubsAuth.hasExplicitHubAuth(req)) {
      return true;
    }
    return false;
  }

  function checkHubRateLimit(req, bucket) {
    if (clubsAuth && typeof clubsAuth.checkRateLimit === 'function') {
      clubsAuth.checkRateLimit(req, bucket);
    }
  }

  function requireHubSession(req) {
    if (!clubsAuth) throw new UserError('Sign in to access Book Clubs.', 401);
    return clubsAuth.requireSession(req);
  }

  function requireHubProfile(req) {
    return requireHubSession(req).profile;
  }

  function resolveWebIdentity(req) {
    if (trustBlockList && proxyHeadersActive() && isTrustedProxyPeer(req, trustBlockList)) {
      const provider = singleHeader(req.headers['x-auth-provider']).trim().toLowerCase();
      const subject = cleanWebText(singleHeader(req.headers['x-auth-subject']), 255, 'Auth subject');
      if (PROXY_AUTH_PROVIDERS.has(provider) && subject) {
        let row = db
          .prepare('SELECT * FROM club_profiles WHERE auth_provider = ? AND auth_subject = ?')
          .get(provider, subject);
        if (!row) {
          const id = newId('prof');
          const name = cleanWebText(singleHeader(req.headers['x-auth-name']), 60, 'Display name') || 'Reader';
          const color = pickAvatarColor(`${provider}:${subject}`);
          const now = utcNow();
          db.prepare(
            `
            INSERT INTO club_profiles (id, provider, provider_sub, auth_provider, auth_subject, display_name, avatar_color, email, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)
          `
          ).run(id, provider, subject, provider, subject, name, color, now, now);
          row = db.prepare('SELECT * FROM club_profiles WHERE id = ?').get(id);
        }
        return { profile: row, proxyIdentityActive: true };
      }
    }

    const token = readCookie(req.headers.cookie, CLUB_COOKIE);
    const profileId = verifySignedProfileCookie(token);
    if (!profileId) return { profile: null, proxyIdentityActive: false };
    const row = db.prepare('SELECT * FROM club_profiles WHERE id = ?').get(profileId);
    // Proxy-bound OAuth/OIDC profiles must NEVER be authenticated via local cookies.
    if (!row || row.auth_provider !== 'local' || row.provider !== 'local') {
      return { profile: null, proxyIdentityActive: false };
    }
    return { profile: row, proxyIdentityActive: false };
  }

  function requireWebProfile(req) {
    const { profile } = resolveWebIdentity(req);
    if (!profile) {
      // Return 403 (never 401) so missing club profile is never conflated with Folio Basic-Auth sign-out.
      throw new UserError('Create a Book Club profile first.', 403, { code: 'CLUB_PROFILE_REQUIRED' });
    }
    return profile;
  }

  function checkWebMembership(clubId, profileId) {
    const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId);
    if (!club) throw new UserError('Book club not found.', 404);
    const member = db
      .prepare('SELECT * FROM club_members WHERE club_id = ? AND profile_id = ?')
      .get(clubId, profileId);
    if (!member) throw new UserError('You are not a member of this book club.', 403);
    return { club, member };
  }

  function requireWebMember(req, clubId) {
    const profile = requireWebProfile(req);
    const { club, member } = checkWebMembership(clubId, profile.id);
    return { profile, club, member };
  }

  function requireWebHost(req, clubId) {
    const ctx = requireWebMember(req, clubId);
    if (!isClubLeaderRole(ctx.member.role)) {
      throw new UserError('Only the club host can perform this action.', 403);
    }
    return ctx;
  }

  function authConfigFor(proxyIdentityActive) {
    const hubProviders = clubsAuth?.providers?.() ?? { local: true, google: false, apple: false };
    return {
      localEnabled: Boolean(hubProviders.local),
      googleEnabled: Boolean(hubProviders.google || String(process.env.FOLIO_GOOGLE_CLIENT_ID || '').trim()),
      appleEnabled: Boolean(hubProviders.apple || String(process.env.FOLIO_APPLE_CLIENT_ID || '').trim()),
      proxyIdentityActive: Boolean(proxyIdentityActive)
    };
  }

  // ── Profile Routes ──

  app.get('/api/clubs/profile', async (req) => {
    if (isHubRequest(req)) {
      return requireHubProfile(req);
    }
    const { profile, proxyIdentityActive } = resolveWebIdentity(req);
    return {
      profile: webPublicProfile(profile),
      authConfig: authConfigFor(proxyIdentityActive)
    };
  });

  app.put('/api/clubs/profile', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      const body = bodyOf(req);

      const updates = [];
      const values = [];
      let nextName = null;

      if (Object.hasOwn(body, 'display_name') || Object.hasOwn(body, 'displayName')) {
        const rawName = Object.hasOwn(body, 'display_name') ? body.display_name : body.displayName;
        nextName = clubsAuth.validateDisplayName(rawName);
        updates.push('display_name = ?');
        values.push(nextName);
      }

      if (Object.hasOwn(body, 'avatar_color') || Object.hasOwn(body, 'avatarColor')) {
        const rawColor = Object.hasOwn(body, 'avatar_color') ? body.avatar_color : body.avatarColor;
        updates.push('avatar_color = ?');
        values.push(clubsAuth.validateHexColor(rawColor));
      }

      let memberClubs = [];
      let borrowedClubs = [];
      let copyChanges = 0;

      if (updates.length > 0) {
        updates.push("updated_at = datetime('now')");
        values.push(profile.id);
        transaction(() => {
          const result = db.prepare(`UPDATE club_profiles SET ${updates.join(', ')} WHERE id = ?`).run(...values);
          if (result.changes === 0) {
            throw new UserError('Sign in to access Book Clubs.', 401);
          }
          if (nextName !== null) {
            borrowedClubs = db
              .prepare('SELECT DISTINCT club_id FROM club_copies WHERE borrower_profile_id = ? OR borrower_id = ?')
              .all(profile.id, profile.id)
              .map((r) => r.club_id);
            copyChanges = db
              .prepare('UPDATE club_copies SET borrower_name = ? WHERE borrower_profile_id = ? OR borrower_id = ?')
              .run(nextName, profile.id, profile.id).changes;
          }
          memberClubs = db
            .prepare('SELECT club_id FROM club_members WHERE profile_id = ?')
            .all(profile.id)
            .map((r) => r.club_id);
        });
      }

      const row = db
        .prepare(
          'SELECT id, provider, auth_provider, display_name, avatar_color, email, created_at, updated_at FROM club_profiles WHERE id = ?'
        )
        .get(profile.id);
      if (!row) {
        throw new UserError('Sign in to access Book Clubs.', 401);
      }

      for (const cid of memberClubs) {
        const m = hydrateHubMember(cid, profile.id);
        if (m) emitClubEvent(cid, 'member_updated', { hubPayload: m });
      }
      if (copyChanges > 0) {
        for (const cid of borrowedClubs) {
          emitClubEvent(cid, 'copy_updated', { hubPayload: { profile_id: profile.id } });
        }
      }
      return hubPublicProfile(row);
    }

    // Web profile create / update
    const body = bodyOf(req);
    const displayName = cleanWebText(body.display_name, 60, 'Display name');
    if (!displayName) throw new UserError('Display name is required.', 400);

    const { profile: existing, proxyIdentityActive } = resolveWebIdentity(req);
    if (!existing && clubsAuth && clubsAuth.localAuthEnabled === false) {
      throw new UserError('Local profiles are disabled on this server. Sign in with Apple or Google.', 403);
    }
    const avatarColor = sanitizeColor(body.avatar_color, existing?.avatar_color || pickAvatarColor(displayName));

    let profileId;
    let memberClubs = [];
    let borrowedClubs = [];
    let copyChanges = 0;

    if (existing) {
      profileId = existing.id;
      transaction(() => {
        db.prepare("UPDATE club_profiles SET display_name = ?, avatar_color = ?, updated_at = datetime('now') WHERE id = ?")
          .run(displayName, avatarColor, profileId);
        // Keep borrower display name in sync on copies borrowed by this member.
        borrowedClubs = db
          .prepare('SELECT DISTINCT club_id FROM club_copies WHERE borrower_profile_id = ? OR borrower_id = ?')
          .all(profileId, profileId)
          .map((r) => r.club_id);
        copyChanges = db
          .prepare('UPDATE club_copies SET borrower_name = ? WHERE borrower_profile_id = ? OR borrower_id = ?')
          .run(displayName, profileId, profileId).changes;
        memberClubs = db
          .prepare('SELECT club_id FROM club_members WHERE profile_id = ?')
          .all(profileId)
          .map((r) => r.club_id);
      });
    } else {
      profileId = newId('prof');
      const now = utcNow();
      db.prepare(
        `
        INSERT INTO club_profiles (id, provider, provider_sub, auth_provider, auth_subject, display_name, avatar_color, email, created_at, updated_at)
        VALUES (?, 'local', '', 'local', '', ?, ?, '', ?, ?)
      `
      ).run(profileId, displayName, avatarColor, now, now);
    }

    // Broadcast profile name/color updates to every club this member belongs to.
    for (const cid of memberClubs) {
      const m = hydrateHubMember(cid, profileId);
      emitClubEvent(cid, 'member_updated', { hubPayload: m || { profile_id: profileId } });
    }
    if (copyChanges > 0) {
      for (const cid of borrowedClubs) {
        emitClubEvent(cid, 'copy_updated', { hubPayload: { profile_id: profileId } });
      }
    }

    // Never mint a persistent local cookie for a reverse-proxy OAuth/OIDC session.
    if (!proxyIdentityActive) {
      setWebProfileCookie(req, reply, profileId, trustProxyBool);
    }
    const saved = db.prepare('SELECT * FROM club_profiles WHERE id = ?').get(profileId);
    return { profile: webPublicProfile(saved) };
  });

  // ── Clubs List / Create / Join ──

  app.get('/api/clubs', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      const limit = cleanLimit(req.query?.limit, 100, 1, 200);
      const clubs = db
        .prepare(
          `
          SELECT c.*
          FROM clubs c
          JOIN club_members m ON m.club_id = c.id
          WHERE m.profile_id = ?
          ORDER BY c.updated_at DESC, c.created_at DESC, c.rowid DESC
          LIMIT ?
        `
        )
        .all(profile.id, limit);
      return clubs.map((club) => hydrateHubClubRow(club, profile.id));
    }

    const { profile } = resolveWebIdentity(req);
    if (!profile) return { profile: null, clubs: [] };
    return {
      profile: webPublicProfile(profile),
      clubs: listWebClubsForProfile(profile.id)
    };
  });

  app.post('/api/clubs', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      const body = bodyOf(req);
      const name = cleanText(body.name, 100, 'Club name');
      if (!name) throw new UserError('Club name is required.', 400);
      const description = cleanText(body.description, 1000, 'Description', { multiline: true });
      const currentBookTitle = cleanText(pick(body, 'current_book_title', 'currentBookTitle'), 300, 'Current book title');
      const currentBookAuthor = cleanText(pick(body, 'current_book_author', 'currentBookAuthor'), 200, 'Current book author');
      const currentBookCoverUrl = cleanHubCoverUrl(pick(body, 'current_book_cover_url', 'currentBookCoverUrl'));
      const currentBookIsbn = cleanIsbn(pick(body, 'current_book_isbn', 'currentBookIsbn'));
      const paceLabel = cleanText(pick(body, 'pace_label', 'paceLabel'), 120, 'Pace label');

      const clubCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_members WHERE profile_id = ?')
        .get(profile.id).c;
      if (clubCount >= MAX_CLUBS_PER_PROFILE) {
        throw new UserError(`A profile can belong to at most ${MAX_CLUBS_PER_PROFILE} clubs.`, 400);
      }

      const clubId = newId('club');
      const pickJson = buildPickJsonFromHubFields({
        title: currentBookTitle,
        author: currentBookAuthor,
        coverUrl: currentBookCoverUrl,
        isbn: currentBookIsbn
      });
      const now = utcNow();

      for (let attempt = 0; ; attempt++) {
        const inviteCode = generateHubInviteCode();
        try {
          transaction(() => {
            db.prepare(
              `
              INSERT INTO clubs (
                id, name, description, accent_color, invite_code,
                current_book_title, current_book_author, current_book_cover_url, current_book_isbn,
                current_pick_json, pace_label, meeting_at, checkpoint_label, created_by
              ) VALUES (?, ?, ?, '#e2729b', ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
            `
            ).run(
              clubId,
              name,
              description,
              inviteCode,
              currentBookTitle,
              currentBookAuthor,
              currentBookCoverUrl,
              currentBookIsbn,
              pickJson,
              paceLabel,
              paceLabel,
              profile.id
            );
            db.prepare(
              `
              INSERT INTO club_members (
                club_id, profile_id, role, progress_pct, reading_progress, current_chapter,
                status, reading_status, share_progress, last_seen_at
              ) VALUES (?, ?, 'owner', 0, 0, '', 'reading', 'unread', 1, ?)
            `
            ).run(clubId, profile.id, now);
          });
          break;
        } catch (err) {
          if (isInviteCollision(err) && attempt < 7) continue;
          throw err;
        }
      }

      reply.code(201);
      return hydrateHubClub(clubId, profile.id);
    }

    // Web club create
    const profile = requireWebProfile(req);
    const body = bodyOf(req);
    const name = cleanWebText(body.name, 80, 'Club name');
    if (!name) throw new UserError('Club name is required.', 400);
    const accentColor = sanitizeColor(body.accent_color, '#e2729b');
    const meetingAt = cleanWebText(body.meeting_at, 80, 'Meeting schedule');
    const checkpointLabel = cleanWebText(body.checkpoint_label, 120, 'Checkpoint');
    const validatedPick = body.current_pick ? validateWebClubPickSync(body.current_pick) : null;

    const clubId = newId('club');
    const threadId = newId('thr');
    const fetchedCovers = [];

    try {
      let currentPick = null;
      if (validatedPick) {
        const resolved = await resolveClubCoverUrl(validatedPick.rawCoverUrl, clubId);
        if (resolved.newlyCached) fetchedCovers.push(resolved.url);
        currentPick = { ...validatedPick.pick, cover_url: resolved.url };
      }
      const now = utcNow();

      transaction(() => {
        if (!db.prepare('SELECT 1 FROM club_profiles WHERE id = ?').get(profile.id)) {
          throw new UserError('Create a Book Club profile first.', 403, { code: 'CLUB_PROFILE_REQUIRED' });
        }
        const inviteCode = generateWebInviteCode();
        db.prepare(
          `
          INSERT INTO clubs (
            id, name, description, accent_color, invite_code,
            current_book_title, current_book_author, current_book_cover_url, current_book_isbn,
            current_pick_json, pace_label, meeting_at, checkpoint_label, created_by, created_at, updated_at
          ) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          clubId,
          name,
          accentColor,
          inviteCode,
          currentPick?.title || '',
          currentPick?.author || '',
          currentPick?.cover_url || '',
          currentPick?.isbn || '',
          currentPick ? JSON.stringify(currentPick) : '',
          checkpointLabel,
          meetingAt,
          checkpointLabel,
          profile.id,
          now,
          now
        );

        db.prepare(
          `
          INSERT INTO club_members (
            club_id, profile_id, role, progress_pct, reading_progress, current_chapter,
            status, reading_status, share_progress, last_seen_at, joined_at, updated_at
          ) VALUES (?, ?, 'host', 0, 0, '', 'reading', 'unread', 1, ?, ?, ?)
        `
        ).run(clubId, profile.id, now, now, now);

        db.prepare(
          `
          INSERT INTO club_threads (id, club_id, title, kind, min_progress_pct, is_general, created_by, created_at, updated_at)
          VALUES (?, ?, 'General', 'general', 0, 1, ?, ?, ?)
        `
        ).run(threadId, clubId, profile.id, now, now);
      });
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    return reply.code(201).send(buildWebClubDetail(clubId, profile.id));
  });

  app.post('/api/clubs/join', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'join');
      const profile = requireHubProfile(req);
      const body = bodyOf(req);
      const rawCode = cleanText(pick(body, 'invite_code', 'inviteCode'), 64, 'Invite code');
      const stripped = normalizeInviteCode(rawCode);
      if (!stripped) throw new UserError('Invite code is required.', 400);
      if (stripped.length !== INVITE_LEN || !/^[A-Z2-9]+$/.test(stripped)) {
        throw new UserError('Invalid invite code.', 404);
      }

      const formatted = `${stripped.slice(0, 4)}-${stripped.slice(4)}`;
      const club = db
        .prepare('SELECT id FROM clubs WHERE invite_code = ? OR invite_code = ?')
        .get(formatted, stripped);
      if (!club) throw new UserError('Invalid invite code.', 404);

      const now = utcNow();
      const newlyJoined = transaction(() => {
        const existing = db
          .prepare('SELECT 1 FROM club_members WHERE club_id = ? AND profile_id = ?')
          .get(club.id, profile.id);
        if (existing) return false;
        const clubCount = db
          .prepare('SELECT COUNT(*) AS c FROM club_members WHERE profile_id = ?')
          .get(profile.id).c;
        if (clubCount >= MAX_CLUBS_PER_PROFILE) {
          throw new UserError(`A profile can belong to at most ${MAX_CLUBS_PER_PROFILE} clubs.`, 400);
        }
        const res = db
          .prepare(
            `
            INSERT OR IGNORE INTO club_members (
              club_id, profile_id, role, progress_pct, reading_progress, current_chapter,
              status, reading_status, share_progress, last_seen_at
            ) VALUES (?, ?, 'member', 0, 0, '', 'reading', 'unread', 1, ?)
          `
          )
          .run(club.id, profile.id, now);
        return res.changes > 0;
      });

      if (newlyJoined) {
        const joinedMember = hydrateHubMember(club.id, profile.id);
        emitClubEvent(club.id, 'member_updated', { hubPayload: joinedMember });
      }

      return hydrateHubClub(club.id, profile.id);
    }

    // Web join
    const profile = requireWebProfile(req);
    const body = bodyOf(req);
    const rawCode = cleanWebText(body.invite_code, 32, 'Invite code').toUpperCase();
    if (!rawCode) throw new UserError('Invite code is required.', 400);
    const stripped = normalizeInviteCode(rawCode);
    const formatted = stripped.length === INVITE_LEN ? `${stripped.slice(0, 4)}-${stripped.slice(4)}` : rawCode;

    const club = db
      .prepare('SELECT * FROM clubs WHERE invite_code = ? OR invite_code = ? OR UPPER(invite_code) = ?')
      .get(rawCode, formatted, stripped);
    if (!club) throw new UserError('No book club matched that invite code.', 404);

    let joinedNow = false;
    transaction(() => {
      const existing = db
        .prepare('SELECT 1 FROM club_members WHERE club_id = ? AND profile_id = ?')
        .get(club.id, profile.id);
      if (!existing) {
        const now = utcNow();
        db.prepare(
          `
          INSERT INTO club_members (
            club_id, profile_id, role, progress_pct, reading_progress, current_chapter,
            status, reading_status, share_progress, last_seen_at, joined_at, updated_at
          ) VALUES (?, ?, 'member', 0, 0, '', 'reading', 'unread', 1, ?, ?, ?)
        `
        ).run(club.id, profile.id, now, now, now);
        joinedNow = true;
      }
    });

    if (joinedNow) {
      const joinedMember = hydrateHubMember(club.id, profile.id);
      emitClubEvent(club.id, 'member_updated', { hubPayload: joinedMember || { profile_id: profile.id } });
    }
    return buildWebClubDetail(club.id, profile.id);
  });

  // ── Club Detail / Settings / Seen / Leave / Delete ──

  app.get('/api/clubs/:id', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      return {
        ...hydrateHubClub(req.params.id, profile.id),
        polls: listHubPolls(req.params.id, profile.id, MAX_POLLS_PER_CLUB)
      };
    }

    const { profile, club } = requireWebMember(req, req.params.id);
    return buildWebClubDetail(club.id, profile.id);
  });

  app.patch('/api/clubs/:id', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubOwner(req.params.id, profile.id);
      const body = bodyOf(req);
      const changes = {};

      if ('name' in body) {
        const name = cleanText(body.name, 100, 'Club name');
        if (!name) throw new UserError('Club name is required.', 400);
        changes.name = name;
      }
      if ('description' in body) {
        changes.description = cleanText(body.description, 1000, 'Description', { multiline: true });
      }
      if (hasKey(body, 'current_book_title', 'currentBookTitle')) {
        changes.current_book_title = cleanText(
          pick(body, 'current_book_title', 'currentBookTitle'),
          300,
          'Current book title'
        );
      }
      if (hasKey(body, 'current_book_author', 'currentBookAuthor')) {
        changes.current_book_author = cleanText(
          pick(body, 'current_book_author', 'currentBookAuthor'),
          200,
          'Current book author'
        );
      }
      if (hasKey(body, 'current_book_cover_url', 'currentBookCoverUrl')) {
        changes.current_book_cover_url = cleanHubCoverUrl(pick(body, 'current_book_cover_url', 'currentBookCoverUrl'));
      }
      if (hasKey(body, 'current_book_isbn', 'currentBookIsbn')) {
        changes.current_book_isbn = cleanIsbn(pick(body, 'current_book_isbn', 'currentBookIsbn'));
      }
      if (hasKey(body, 'pace_label', 'paceLabel')) {
        const pace = cleanText(pick(body, 'pace_label', 'paceLabel'), 120, 'Pace label');
        changes.pace_label = pace;
        changes.checkpoint_label = pace;
      }

      const rotateCode = pick(body, 'rotate_invite_code', 'rotateInviteCode') === true;

      const existing = db.prepare('SELECT * FROM clubs WHERE id = ?').get(req.params.id);
      if (!existing) throw new UserError('Club not found.', 404);

      const hasBookChange = Object.keys(changes).some((key) => key.startsWith('current_book_'));
      if (hasBookChange) {
        const nextTitle = 'current_book_title' in changes ? changes.current_book_title : existing.current_book_title;
        const nextAuthor = 'current_book_author' in changes ? changes.current_book_author : existing.current_book_author;
        const nextCover = 'current_book_cover_url' in changes ? changes.current_book_cover_url : existing.current_book_cover_url;
        const nextIsbn = 'current_book_isbn' in changes ? changes.current_book_isbn : existing.current_book_isbn;
        changes.current_pick_json = buildPickJsonFromHubFields({
          title: nextTitle,
          author: nextAuthor,
          coverUrl: nextCover,
          isbn: nextIsbn
        });
      }

      let changed = false;
      for (let attempt = 0; ; attempt++) {
        if (rotateCode) {
          let nextCode = generateHubInviteCode();
          if (nextCode === existing.invite_code) nextCode = generateHubInviteCode();
          changes.invite_code = nextCode;
        }

        const keys = Object.keys(changes);
        if (keys.length === 0) break;

        try {
          transaction(() => {
            const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
            db.prepare(`UPDATE clubs SET ${setClause} WHERE id = ?`).run(...keys.map((k) => changes[k]), req.params.id);
          });
          changed = true;
          break;
        } catch (err) {
          if (rotateCode && isInviteCollision(err) && attempt < 7) continue;
          throw err;
        }
      }

      const updated = hydrateHubClub(req.params.id, profile.id);
      if (changed) {
        const payload = broadcastHubClubPayload(updated);
        if (hasBookChange) {
          emitClubEvent(req.params.id, 'pick_updated', { hubPayload: payload });
        }
        emitClubEvent(req.params.id, 'club_updated', { hubPayload: payload });
      }
      return updated;
    }

    // Web club PATCH
    const { profile, club } = requireWebHost(req, req.params.id);
    const body = bodyOf(req);
    const changes = {};

    // Validate ALL synchronous fields before awaiting any cover fetch/disk write.
    if ('name' in body) {
      const name = cleanWebText(body.name, 80, 'Club name');
      if (!name) throw new UserError('Club name is required.', 400);
      changes.name = name;
    }
    if ('accent_color' in body) {
      changes.accent_color = sanitizeColor(body.accent_color, club.accent_color);
    }
    if ('meeting_at' in body) {
      changes.meeting_at = cleanWebText(body.meeting_at, 80, 'Meeting schedule');
    }
    if ('checkpoint_label' in body) {
      const cp = cleanWebText(body.checkpoint_label, 120, 'Checkpoint');
      changes.checkpoint_label = cp;
      changes.pace_label = cp;
    }
    if (body.rotate_invite === true) {
      changes.invite_code = generateWebInviteCode();
    }
    const hasPick = 'current_pick' in body;
    const validatedPick = hasPick ? validateWebClubPickSync(body.current_pick) : null;

    const fetchedCovers = [];
    let oldPick = null;
    let newPick = null;
    let mutated = false;

    try {
      if (hasPick) {
        if (validatedPick) {
          const resolved = await resolveClubCoverUrl(validatedPick.rawCoverUrl, club.id);
          if (resolved.newlyCached) fetchedCovers.push(resolved.url);
          newPick = { ...validatedPick.pick, cover_url: resolved.url };
          changes.current_pick_json = JSON.stringify(newPick);
          changes.current_book_title = newPick.title;
          changes.current_book_author = newPick.author || '';
          changes.current_book_cover_url = newPick.cover_url || '';
          changes.current_book_isbn = newPick.isbn || '';
        } else {
          newPick = null;
          changes.current_pick_json = '';
          changes.current_book_title = '';
          changes.current_book_author = '';
          changes.current_book_cover_url = '';
          changes.current_book_isbn = '';
        }
      }

      const keys = Object.keys(changes);
      if (keys.length > 0) {
        transaction(() => {
          // Re-verify club existence and host role inside the transaction after async cover I/O.
          const { club: freshClub, member: freshMember } = checkWebMembership(club.id, profile.id);
          if (!isClubLeaderRole(freshMember.role)) {
            throw new UserError('Only the club host can perform this action.', 403);
          }
          oldPick = parseStoredPickJson(freshClub.current_pick_json);
          const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
          db.prepare(`UPDATE clubs SET ${setClause} WHERE id = ?`).run(...keys.map((k) => changes[k]), freshClub.id);
          mutated = true;
        });
      }
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    if (mutated) {
      if (hasPick && oldPick?.cover_url && oldPick.cover_url !== newPick?.cover_url) {
        dropUnusedCover(oldPick.cover_url);
      }
      const hubPayload = broadcastHubClubPayload(hydrateHubClub(club.id, profile.id));
      if (hasPick) emitClubEvent(club.id, 'pick_updated', { hubPayload });
      emitClubEvent(club.id, 'club_updated', { hubPayload });
    }

    return buildWebClubSummary(club.id, profile.id);
  });

  app.post('/api/clubs/:id/seen', async (req) => {
    let profileId;
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      profileId = profile.id;
    } else {
      const { profile } = requireWebMember(req, req.params.id);
      profileId = profile.id;
    }
    db.prepare('UPDATE club_members SET last_seen_at = ? WHERE club_id = ? AND profile_id = ?').run(
      utcNow(),
      req.params.id,
      profileId
    );
    return { ok: true };
  });

  app.post('/api/clubs/:id/leave', async (req) => {
    const { profile, club, member } = requireWebMember(req, req.params.id);
    let deleted = false;
    let promoted = false;
    let removedCopies = 0;
    let removedVotes = 0;
    let affectedPollIds = [];
    let coversToCheck = [];

    transaction(() => {
      db.prepare('DELETE FROM club_members WHERE club_id = ? AND profile_id = ?').run(club.id, profile.id);
      removedCopies = db
        .prepare("DELETE FROM club_copies WHERE club_id = ? AND (profile_id = ? OR owner_id = ?) AND status = 'available'")
        .run(club.id, profile.id, profile.id).changes;

      const nowMs = Date.now();
      affectedPollIds = db
        .prepare(
          `
          SELECT DISTINCT v.poll_id, p.closes_at
          FROM club_poll_votes v
          JOIN club_polls p ON p.id = v.poll_id
          WHERE v.profile_id = ? AND p.club_id = ? AND p.status = 'open'
        `
        )
        .all(profile.id, club.id)
        .filter((r) => !r.closes_at || Date.parse(r.closes_at) > nowMs)
        .map((r) => r.poll_id);
      if (affectedPollIds.length > 0) {
        const delVote = db.prepare('DELETE FROM club_poll_votes WHERE profile_id = ? AND poll_id = ?');
        for (const pollId of affectedPollIds) {
          removedVotes += delVote.run(profile.id, pollId).changes;
        }
      }

      const remaining = db
        .prepare('SELECT profile_id, role FROM club_members WHERE club_id = ? ORDER BY joined_at ASC, rowid ASC')
        .all(club.id);
      if (remaining.length === 0) {
        coversToCheck = collectClubCoverUrls(club.id);
        db.prepare('DELETE FROM clubs WHERE id = ?').run(club.id);
        deleted = true;
      } else if (isClubLeaderRole(member.role) && !remaining.some((m) => isClubLeaderRole(m.role))) {
        db.prepare("UPDATE club_members SET role = 'host', updated_at = datetime('now') WHERE club_id = ? AND profile_id = ?")
          .run(club.id, remaining[0].profile_id);
        promoted = true;
      }
    });

    if (deleted) {
      closeStreamsForClub(club.id);
      for (const coverUrl of coversToCheck) dropUnusedCover(coverUrl);
    } else {
      closeStreamsForMember(club.id, profile.id);
      emitClubEvent(club.id, 'member_updated', { hubPayload: { club_id: club.id, profile_id: profile.id } });
      if (promoted) {
        emitClubEvent(club.id, 'club_updated', { hubPayload: broadcastHubClubPayload(hydrateHubClub(club.id, profile.id)) });
      }
      if (removedCopies > 0) emitClubEvent(club.id, 'copy_updated');
      if (removedVotes > 0) {
        for (const pollId of affectedPollIds) emitPollUpdate(club.id, pollId);
      }
    }
    return { ok: true, deleted };
  });

  app.delete('/api/clubs/:id/membership', async (req) => {
    checkHubRateLimit(req, 'write');
    const profile = isHubRequest(req) ? requireHubProfile(req) : requireWebProfile(req);
    requireHubMember(req.params.id, profile.id);

    let coversToCheck = [];
    const outcome = transaction(() => {
      const deleted = db
        .prepare('DELETE FROM club_members WHERE club_id = ? AND profile_id = ?')
        .run(req.params.id, profile.id);
      if (deleted.changes === 0) throw new UserError('Club not found.', 404);

      const remaining = db
        .prepare('SELECT COUNT(*) AS c FROM club_members WHERE club_id = ?')
        .get(req.params.id).c;
      if (remaining === 0) {
        coversToCheck = collectClubCoverUrls(req.params.id);
        db.prepare('DELETE FROM clubs WHERE id = ?').run(req.params.id);
        return { clubDeleted: true, promotedOwnerId: null, affectedCopyIds: [], affectedPollIds: [] };
      }

      const ownersRemaining = db
        .prepare("SELECT COUNT(*) AS c FROM club_members WHERE club_id = ? AND role IN ('owner', 'host')")
        .get(req.params.id).c;
      let promotedOwnerId = null;
      if (ownersRemaining === 0) {
        const oldest = db
          .prepare('SELECT profile_id FROM club_members WHERE club_id = ? ORDER BY joined_at ASC, rowid ASC LIMIT 1')
          .get(req.params.id);
        if (oldest) {
          db.prepare(
            "UPDATE club_members SET role = 'owner', updated_at = datetime('now') WHERE club_id = ? AND profile_id = ?"
          ).run(req.params.id, oldest.profile_id);
          promotedOwnerId = oldest.profile_id;
        }
      }

      // Release pending copy requests made by the departing member so copies are never wedged.
      const requestedCopies = db
        .prepare("SELECT id FROM club_copies WHERE club_id = ? AND borrower_id = ? AND status = 'requested'")
        .all(req.params.id, profile.id)
        .map((r) => r.id);
      if (requestedCopies.length > 0) {
        db.prepare(
          "UPDATE club_copies SET status = 'available', borrower_id = '', borrower_profile_id = '', borrower_name = '', due_date = '', updated_at = datetime('now') WHERE club_id = ? AND borrower_id = ? AND status = 'requested'"
        ).run(req.params.id, profile.id);
      }

      // Mark un-lent copies owned by the departing member unavailable (keep active 'lent' records intact).
      const ownedUnlentCopies = db
        .prepare(
          "SELECT id FROM club_copies WHERE club_id = ? AND owner_id = ? AND status IN ('available', 'requested')"
        )
        .all(req.params.id, profile.id)
        .map((r) => r.id);
      if (ownedUnlentCopies.length > 0) {
        db.prepare(
          "UPDATE club_copies SET status = 'unavailable', borrower_id = '', borrower_profile_id = '', borrower_name = '', due_date = '', updated_at = datetime('now') WHERE club_id = ? AND owner_id = ? AND status IN ('available', 'requested')"
        ).run(req.params.id, profile.id);
      }

      // Remove the departing member's votes from still-open, non-expired polls in this club.
      // Polls past closes_at keep immutable tallies until the owner promotes them.
      const nowMs = Date.now();
      const affectedPollIds = db
        .prepare(
          `
          SELECT DISTINCT v.poll_id, p.closes_at
          FROM club_poll_votes v
          JOIN club_polls p ON p.id = v.poll_id
          WHERE v.profile_id = ? AND p.club_id = ? AND p.status = 'open'
        `
        )
        .all(profile.id, req.params.id)
        .filter((r) => !r.closes_at || Date.parse(r.closes_at) > nowMs)
        .map((r) => r.poll_id);
      if (affectedPollIds.length > 0) {
        const deleteVote = db.prepare('DELETE FROM club_poll_votes WHERE profile_id = ? AND poll_id = ?');
        const touchPoll = db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?");
        for (const pollId of affectedPollIds) {
          deleteVote.run(profile.id, pollId);
          touchPoll.run(pollId);
        }
      }

      const affectedCopyIds = [...new Set([...requestedCopies, ...ownedUnlentCopies])];
      return { clubDeleted: false, promotedOwnerId, affectedCopyIds, affectedPollIds };
    });

    if (outcome.clubDeleted) {
      closeStreamsForClub(req.params.id);
      for (const coverUrl of coversToCheck) dropUnusedCover(coverUrl);
    } else {
      closeStreamsForMember(req.params.id, profile.id);
      emitClubEvent(req.params.id, 'member_updated', {
        hubPayload: {
          club_id: req.params.id,
          profile_id: profile.id,
          promoted_owner_id: outcome.promotedOwnerId
        }
      });
      for (const copyId of outcome.affectedCopyIds) {
        const copy = hydrateHubCopy(copyId, req.params.id);
        if (copy) emitClubEvent(req.params.id, 'copy_updated', { hubPayload: copy, webExtra: { copy_id: copyId } });
      }
      for (const pollId of outcome.affectedPollIds) {
        emitPollUpdate(req.params.id, pollId);
      }
    }

    return { ok: true, club_deleted: outcome.clubDeleted };
  });

  app.delete('/api/clubs/:id', async (req) => {
    let clubId;
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubOwner(req.params.id, profile.id);
      clubId = req.params.id;
    } else {
      const { club } = requireWebHost(req, req.params.id);
      clubId = club.id;
    }
    const coversToCheck = collectClubCoverUrls(clubId);
    db.prepare('DELETE FROM clubs WHERE id = ?').run(clubId);
    closeStreamsForClub(clubId);
    for (const coverUrl of coversToCheck) dropUnusedCover(coverUrl);
    return { ok: true };
  });

  // ── Reading Progress & Pacing Privacy ──

  app.put('/api/clubs/:id/progress', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);
      const changes = {};

      if (hasKey(body, 'progress_pct', 'progressPct')) {
        const pct = cleanStrictProgressPct(pick(body, 'progress_pct', 'progressPct'), 'progress_pct');
        changes.progress_pct = pct;
        changes.reading_progress = pct;
      }
      if (hasKey(body, 'current_chapter', 'currentChapter')) {
        changes.current_chapter = cleanText(pick(body, 'current_chapter', 'currentChapter'), 120, 'Current chapter');
      }
      if ('status' in body) {
        const status = cleanText(body.status, 20, 'Status');
        if (!HUB_MEMBER_STATUSES.has(status)) {
          throw new UserError('Status must be reading, finished, or paused.', 400);
        }
        changes.status = status;
        changes.reading_status = status === 'finished' ? 'finished' : status === 'reading' ? 'reading' : 'unread';
      }

      const keys = Object.keys(changes);
      if (keys.length === 0) {
        throw new UserError('Provide progress_pct, current_chapter, or status.', 400);
      }

      const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
      db.prepare(`UPDATE club_members SET ${setClause} WHERE club_id = ? AND profile_id = ?`).run(
        ...keys.map((k) => changes[k]),
        req.params.id,
        profile.id
      );

      const updated = hydrateHubMember(req.params.id, profile.id);
      emitClubEvent(req.params.id, 'member_updated', { hubPayload: updated });
      return updated;
    }

    // Web reading progress & opt-in privacy
    const { profile, club, member } = requireWebMember(req, req.params.id);
    const body = bodyOf(req);
    const changes = {};

    if ('reading_progress' in body) {
      const pct = clampedInt(body.reading_progress, 0, 100, 'Reading progress');
      changes.reading_progress = pct;
      changes.progress_pct = pct;
    }
    if ('reading_status' in body) {
      const status = cleanWebText(body.reading_status, 20, 'Reading status');
      if (!READING_STATUSES.has(status)) {
        throw new UserError('Reading status must be unread, reading, or finished.', 400);
      }
      changes.reading_status = status;
      changes.status = status === 'finished' ? 'finished' : status === 'reading' ? 'reading' : 'paused';
    }
    if ('share_progress' in body) {
      if (typeof body.share_progress !== 'boolean') {
        throw new UserError('share_progress must be a boolean.', 400);
      }
      changes.share_progress = body.share_progress ? 1 : 0;
    }

    const keys = Object.keys(changes);
    if (keys.length > 0) {
      const prevShare = Boolean(member.share_progress);
      const nextShare = 'share_progress' in changes ? Boolean(changes.share_progress) : prevShare;
      const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
      db.prepare(`UPDATE club_members SET ${setClause} WHERE club_id = ? AND profile_id = ?`).run(
        ...keys.map((k) => changes[k]),
        club.id,
        profile.id
      );
      const hubMember = hydrateHubMember(club.id, profile.id);
      if (prevShare || nextShare) {
        emitClubEvent(club.id, 'member_updated', { hubPayload: hubMember || { profile_id: profile.id } });
      } else {
        // Private-to-private progress update: notify ONLY the caller's own tabs so spoiler unlocks
        // sync live without leaking private activity timing to other clubmates.
        emitClubEvent(club.id, 'member_updated', {
          hubPayload: hubMember || { profile_id: profile.id },
          targetProfileId: profile.id
        });
      }
    }

    return getWebMemberView(club.id, profile.id, profile.id);
  });

  // ── Threads & Spoiler-Gated Messages ──

  app.get('/api/clubs/:id/threads', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      const member = requireHubMember(req.params.id, profile.id);
      const limit = cleanLimit(req.query?.limit, 200, 1, 200);
      const rows = db
        .prepare(
          `
          SELECT
            t.id,
            t.club_id,
            t.title,
            t.kind,
            t.min_progress_pct,
            t.created_by,
            t.created_at,
            t.updated_at,
            (SELECT COUNT(*) FROM club_messages m WHERE m.thread_id = t.id) AS message_count,
            (SELECT MAX(m.created_at) FROM club_messages m WHERE m.thread_id = t.id) AS last_message_at
          FROM club_threads t
          WHERE t.club_id = ?
          ORDER BY t.updated_at DESC, t.created_at DESC, t.rowid DESC
          LIMIT ?
        `
        )
        .all(req.params.id, limit);

      return rows.map((row) => ({
        id: row.id,
        club_id: row.club_id,
        title: row.title,
        kind: row.kind,
        min_progress_pct: row.min_progress_pct,
        created_by: row.created_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        message_count: row.message_count,
        last_message_at: row.last_message_at ?? null,
        locked: member.progress_pct < row.min_progress_pct
      }));
    }

    const { club, member } = requireWebMember(req, req.params.id);
    return listWebThreads(club.id, member.reading_progress);
  });

  app.post('/api/clubs/:id/threads', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      const member = requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);

      const title = cleanText(body.title, 140, 'Thread title');
      if (!title) throw new UserError('Thread title is required.', 400);

      const kind =
        'kind' in body && body.kind !== undefined && body.kind !== null && body.kind !== ''
          ? cleanText(body.kind, 32, 'Thread kind')
          : 'discussion';
      if (!THREAD_KINDS.has(kind)) {
        throw new UserError('Thread kind must be discussion, checkpoint, or general.', 400);
      }

      const minProgressPct = hasKey(body, 'min_progress_pct', 'minProgressPct')
        ? cleanStrictProgressPct(pick(body, 'min_progress_pct', 'minProgressPct'), 'min_progress_pct')
        : 0;

      const threadCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_threads WHERE club_id = ?')
        .get(req.params.id).c;
      if (threadCount >= MAX_THREADS_PER_CLUB) {
        throw new UserError(`A club can have at most ${MAX_THREADS_PER_CLUB} threads.`, 400);
      }

      const id = newId('thr');
      db.prepare(
        'INSERT INTO club_threads (id, club_id, title, kind, min_progress_pct, is_general, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, req.params.id, title, kind, minProgressPct, kind === 'general' ? 1 : 0, profile.id);

      const created = db.prepare('SELECT * FROM club_threads WHERE id = ?').get(id);
      const baseThread = {
        id: created.id,
        club_id: created.club_id,
        title: created.title,
        kind: created.kind,
        min_progress_pct: created.min_progress_pct,
        created_by: created.created_by,
        created_at: created.created_at,
        updated_at: created.updated_at,
        message_count: 0,
        last_message_at: null
      };

      emitClubEvent(req.params.id, 'thread_created', { hubPayload: baseThread, webExtra: { thread_id: id } });

      reply.code(201);
      return {
        ...baseThread,
        locked: member.progress_pct < created.min_progress_pct
      };
    }

    // Web thread create
    const { profile, club, member } = requireWebMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanWebText(body.title, 120, 'Thread title');
    if (!title) throw new UserError('Thread title is required.', 400);
    const minPct =
      body.min_progress_pct === undefined || body.min_progress_pct === null || body.min_progress_pct === ''
        ? 0
        : clampedInt(body.min_progress_pct, 0, 100, 'Minimum progress');

    const threadId = newId('thr');
    const now = utcNow();
    db.prepare(
      `
      INSERT INTO club_threads (id, club_id, title, kind, min_progress_pct, is_general, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
    `
    ).run(threadId, club.id, title, minPct > 0 ? 'checkpoint' : 'discussion', minPct, profile.id, now, now);

    const createdRow = db.prepare('SELECT * FROM club_threads WHERE id = ?').get(threadId);
    emitClubEvent(club.id, 'thread_created', {
      hubPayload: {
        id: createdRow.id,
        club_id: createdRow.club_id,
        title: createdRow.title,
        kind: createdRow.kind,
        min_progress_pct: createdRow.min_progress_pct,
        created_by: createdRow.created_by,
        created_at: createdRow.created_at,
        updated_at: createdRow.updated_at,
        message_count: 0,
        last_message_at: null
      },
      webExtra: { thread_id: threadId }
    });
    return reply.code(201).send(getWebThreadView(club.id, threadId, member.reading_progress));
  });

  app.get('/api/clubs/:id/threads/:threadId/messages', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      const member = requireHubMember(req.params.id, profile.id);

      const thread = db
        .prepare('SELECT id, club_id, min_progress_pct FROM club_threads WHERE id = ? AND club_id = ?')
        .get(req.params.threadId, req.params.id);
      if (!thread) throw new UserError('Thread not found.', 404);

      const limit = cleanLimit(req.query?.limit, 100, 1, 200);
      const rows = db
        .prepare(
          `
          SELECT * FROM (
            SELECT
              m.id,
              m.club_id,
              m.thread_id,
              COALESCE(NULLIF(m.author_id, ''), m.profile_id) AS author_id,
              p.display_name AS author_name,
              p.avatar_color AS author_avatar_color,
              m.body,
              m.min_progress_pct,
              m.quote_text,
              m.quote_chapter,
              m.created_at,
              m.rowid AS _rowid
            FROM club_messages m
            JOIN club_profiles p ON p.id = COALESCE(NULLIF(m.author_id, ''), m.profile_id)
            WHERE m.thread_id = ? AND m.club_id = ?
            ORDER BY m.created_at DESC, m.rowid DESC
            LIMIT ?
          )
          ORDER BY created_at ASC, _rowid ASC
        `
        )
        .all(thread.id, req.params.id, limit);

      return rows.map((msg) => formatHubMessageForViewer(msg, thread.min_progress_pct, profile.id, member.progress_pct));
    }

    const { profile, club, member } = requireWebMember(req, req.params.id);
    const thread = getWebThreadView(club.id, req.params.threadId, member.reading_progress);
    if (!thread) throw new UserError('Thread not found.', 404);
    const peek = String(req.query?.peek || '') === '1';
    if (thread.locked_for_me && !peek) {
      return {
        thread,
        messages: [],
        locked: true
      };
    }
    return {
      thread,
      messages: listWebMessages(club.id, thread.id, profile.id, member.reading_progress, peek),
      locked: false
    };
  });

  app.post('/api/clubs/:id/threads/:threadId/messages', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      const member = requireHubMember(req.params.id, profile.id);

      const thread = db
        .prepare('SELECT id, club_id, min_progress_pct FROM club_threads WHERE id = ? AND club_id = ?')
        .get(req.params.threadId, req.params.id);
      if (!thread) throw new UserError('Thread not found.', 404);

      const body = bodyOf(req);
      const msgBody = cleanText(body.body, 4000, 'Message body', { multiline: true });
      if (!msgBody) throw new UserError('Message body is required.', 400);

      const minProgressPct = hasKey(body, 'min_progress_pct', 'minProgressPct')
        ? cleanStrictProgressPct(pick(body, 'min_progress_pct', 'minProgressPct'), 'min_progress_pct')
        : 0;
      const quoteText = cleanText(pick(body, 'quote_text', 'quoteText'), 1000, 'Quote text', { multiline: true });
      const quoteChapter = cleanText(pick(body, 'quote_chapter', 'quoteChapter'), 120, 'Quote chapter');

      const msgCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_messages WHERE thread_id = ? AND club_id = ?')
        .get(thread.id, req.params.id).c;
      if (msgCount >= MAX_MESSAGES_PER_THREAD) {
        throw new UserError(`A thread can have at most ${MAX_MESSAGES_PER_THREAD} messages.`, 400);
      }

      const msgId = newId('msg');
      const now = utcNow();
      transaction(() => {
        db.prepare(
          `
          INSERT INTO club_messages (
            id, club_id, thread_id, author_id, profile_id, body, min_progress_pct, quote_text, quote_chapter, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(msgId, req.params.id, thread.id, profile.id, profile.id, msgBody, minProgressPct, quoteText, quoteChapter, now);
        db.prepare("UPDATE club_threads SET updated_at = datetime('now') WHERE id = ?").run(thread.id);
        db.prepare('UPDATE club_members SET last_seen_at = ? WHERE club_id = ? AND profile_id = ?').run(
          now,
          req.params.id,
          profile.id
        );
      });

      const fullMsg = db
        .prepare(
          `
          SELECT
            m.id,
            m.club_id,
            m.thread_id,
            m.author_id,
            p.display_name AS author_name,
            p.avatar_color AS author_avatar_color,
            m.body,
            m.min_progress_pct,
            m.quote_text,
            m.quote_chapter,
            m.created_at
          FROM club_messages m
          JOIN club_profiles p ON p.id = m.author_id
          WHERE m.id = ?
        `
        )
        .get(msgId);

      emitSpoilerSafeMessage(req.params.id, thread.min_progress_pct, fullMsg);

      reply.code(201);
      return formatHubMessageForViewer(fullMsg, thread.min_progress_pct, profile.id, member.progress_pct);
    }

    // Web post message
    const { profile, club } = requireWebMember(req, req.params.id);
    const thread = db
      .prepare('SELECT id, club_id, min_progress_pct FROM club_threads WHERE id = ? AND club_id = ?')
      .get(req.params.threadId, club.id);
    if (!thread) throw new UserError('Thread not found.', 404);

    const body = bodyOf(req);
    const msgBody = cleanWebText(body.body, 4000, 'Message');
    const quoteText = cleanWebText(body.quote_text, 1500, 'Quote');
    const quoteChapter = cleanWebText(body.quote_chapter, 160, 'Chapter');
    if (!msgBody && !quoteText) {
      throw new UserError('Write a message or attach a quote.', 400);
    }

    const messageId = newId('msg');
    const now = utcNow();
    transaction(() => {
      db.prepare(
        `
        INSERT INTO club_messages (
          id, club_id, thread_id, author_id, profile_id, body, min_progress_pct, quote_text, quote_chapter, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `
      ).run(messageId, club.id, thread.id, profile.id, profile.id, msgBody, quoteText, quoteChapter, now);

      db.prepare('UPDATE club_members SET last_seen_at = ? WHERE club_id = ? AND profile_id = ?').run(
        now,
        club.id,
        profile.id
      );
      db.prepare("UPDATE club_threads SET updated_at = datetime('now') WHERE id = ?").run(thread.id);
    });

    const fullMsg = db
      .prepare(
        `
        SELECT
          m.id,
          m.club_id,
          m.thread_id,
          m.author_id,
          p.display_name AS author_name,
          p.avatar_color AS author_avatar_color,
          m.body,
          m.min_progress_pct,
          m.quote_text,
          m.quote_chapter,
          m.created_at
        FROM club_messages m
        JOIN club_profiles p ON p.id = m.author_id
        WHERE m.id = ?
      `
      )
      .get(messageId);

    emitSpoilerSafeMessage(club.id, thread.min_progress_pct, fullMsg);
    return reply.code(201).send(getWebMessageView(messageId));
  });

  // ── Live SSE Event Stream ──

  app.get('/api/clubs/:id/events', async (req, reply) => {
    if (isHubRequest(req)) {
      // Reject browser navigations and unauthorized cross-site / same-site SSE requests
      // before membership lookup to prevent same-site XS-Leaks and SSE slot exhaustion.
      if (isForbiddenSseBrowserRequest(req, allowedOrigins, { trustProxy: trustProxyBool })) {
        throw new UserError('Folio refused this event stream request from another origin.', 403);
      }

      const { profile, session } = requireHubSession(req);
      requireHubMember(req.params.id, profile.id);
      if (closing) {
        throw new UserError('Server is shutting down.', 503);
      }

      const ipKey = failureKey(req.ip);
      const clubSet = hubStreamsByClub.get(req.params.id);
      const profileSet = hubStreamsByProfile.get(profile.id);
      const ipSet = hubStreamsByIp.get(ipKey);
      if (
        hubStreamsAll.size >= MAX_HUB_SSE_GLOBAL ||
        (clubSet && clubSet.size >= MAX_HUB_SSE_PER_CLUB) ||
        (profileSet && profileSet.size >= MAX_HUB_SSE_PER_PROFILE) ||
        (ipSet && ipSet.size >= MAX_HUB_SSE_PER_IP)
      ) {
        throw new UserError('Too many active event streams. Close an existing connection and try again.', 429, {
          retry_after: 30
        });
      }

      if (req.raw.destroyed || req.raw.aborted || reply.raw.destroyed) {
        reply.hijack();
        return;
      }

      const corsOrigin = matchedAllowedOrigin(req, allowedOrigins);
      const pendingSetCookie = reply.getHeader('set-cookie');
      reply.hijack();

      const headers = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'same-origin',
        ...(corsOrigin ? {} : { 'Cross-Origin-Resource-Policy': 'same-origin' }),
        ...clubCorsHeaders(corsOrigin)
      };
      if (pendingSetCookie !== undefined) {
        headers['Set-Cookie'] = pendingSetCookie;
      }
      reply.raw.writeHead(200, headers);
      reply.raw.flushHeaders?.();

      const entry = {
        protocol: 'hub',
        clubId: req.params.id,
        profileId: profile.id,
        sessionId: session?.sid || '',
        sessionExp: session?.exp,
        ipKey,
        reqRaw: req.raw,
        resRaw: reply.raw,
        closed: false,
        heartbeat: null,
        onDisconnect: null
      };
      entry.onDisconnect = () => removeStream(entry);

      allStreams.add(entry);
      if (!streamsByClub.has(entry.clubId)) streamsByClub.set(entry.clubId, new Set());
      streamsByClub.get(entry.clubId).add(entry);

      hubStreamsAll.add(entry);
      if (!hubStreamsByClub.has(entry.clubId)) hubStreamsByClub.set(entry.clubId, new Set());
      hubStreamsByClub.get(entry.clubId).add(entry);
      if (!hubStreamsByProfile.has(entry.profileId)) hubStreamsByProfile.set(entry.profileId, new Set());
      hubStreamsByProfile.get(entry.profileId).add(entry);
      if (!hubStreamsByIp.has(entry.ipKey)) hubStreamsByIp.set(entry.ipKey, new Set());
      hubStreamsByIp.get(entry.ipKey).add(entry);

      req.raw.on('close', entry.onDisconnect);
      req.raw.on('aborted', entry.onDisconnect);
      reply.raw.on('close', entry.onDisconnect);
      reply.raw.on('error', entry.onDisconnect);

      entry.heartbeat = setInterval(() => {
        if (!isHubStreamSessionValid(entry)) {
          closeStream(entry, { destroySocket: true });
          return;
        }
        safeWrite(entry, ': ping\n\n');
      }, SSE_HEARTBEAT_MS);
      entry.heartbeat.unref?.();

      safeWrite(entry, eventFrame(req.params.id, 'ready', { profile_id: profile.id }));
      return;
    }

    // Web SSE stream
    const { profile, club } = requireWebMember(req, req.params.id);

    // Check global SSE cap BEFORE hijacking the response — never evict another user's stream.
    const existingProfileStreams = webStreamsByProfile.get(profile.id);
    const willEvictOwn = Boolean(existingProfileStreams && existingProfileStreams.size >= maxWebSsePerProfile);
    if (!willEvictOwn && webStreamsAll.size >= maxWebSseGlobal) {
      throw new UserError('Live updates are temporarily busy.', 503);
    }

    const pendingSetCookie = reply.getHeader('set-cookie');
    reply.hijack();

    // Per-profile cap: explicitly notify the oldest evicted stream so EventSource closes cleanly.
    if (existingProfileStreams) {
      while (existingProfileStreams.size >= maxWebSsePerProfile) {
        const oldest = existingProfileStreams.values().next().value;
        if (!oldest) break;
        evictWebStream(oldest);
      }
    }

    const rawRes = reply.raw;
    const headers = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    };
    if (pendingSetCookie !== undefined) {
      headers['Set-Cookie'] = pendingSetCookie;
    }
    rawRes.writeHead(200, headers);
    rawRes.write(': connected\n\n');

    const entry = {
      protocol: 'web',
      clubId: club.id,
      profileId: profile.id,
      sessionId: '',
      sessionExp: undefined,
      ipKey: '',
      reqRaw: req.raw,
      resRaw: rawRes,
      closed: false,
      heartbeat: null,
      onDisconnect: null
    };
    entry.onDisconnect = () => removeStream(entry);

    allStreams.add(entry);
    if (!streamsByClub.has(entry.clubId)) streamsByClub.set(entry.clubId, new Set());
    streamsByClub.get(entry.clubId).add(entry);

    webStreamsAll.add(entry);
    if (!webStreamsByProfile.has(entry.profileId)) webStreamsByProfile.set(entry.profileId, new Set());
    webStreamsByProfile.get(entry.profileId).add(entry);

    entry.heartbeat = setInterval(() => {
      safeWrite(entry, ': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    entry.heartbeat.unref?.();

    req.raw.on('close', entry.onDisconnect);
    req.raw.on('aborted', entry.onDisconnect);
    rawRes.on('close', entry.onDisconnect);
    rawRes.on('error', entry.onDisconnect);
  });

  // ── Polls, Nominations, Voting, Closing & Promotion ──

  app.get('/api/clubs/:id/polls', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const limit = cleanLimit(req.query?.limit, 50, 1, 100);
      return listHubPolls(req.params.id, profile.id, limit);
    }

    const { profile, club } = requireWebMember(req, req.params.id);
    return listWebPolls(club.id, profile.id);
  });

  app.post('/api/clubs/:id/polls', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);

      const title = cleanText(body.title, 160, 'Poll title');
      if (!title) throw new UserError('Poll title is required.', 400);
      const closesAt = cleanIsoTimestamp(pick(body, 'closes_at', 'closesAt'), 'closes_at');

      const pollCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_polls WHERE club_id = ?')
        .get(req.params.id).c;
      if (pollCount >= MAX_POLLS_PER_CLUB) {
        throw new UserError(`A club can have at most ${MAX_POLLS_PER_CLUB} polls.`, 400);
      }

      let initialOptions = [];
      if ('options' in body && body.options !== undefined && body.options !== null) {
        if (!Array.isArray(body.options)) {
          throw new UserError('Poll options must be a list.', 400);
        }
        if (body.options.length > MAX_INITIAL_POLL_OPTIONS) {
          throw new UserError(`A new poll can start with at most ${MAX_INITIAL_POLL_OPTIONS} options.`, 400);
        }
        initialOptions = body.options.map(validateHubPollOption);
      }

      const pollId = newId('poll');
      transaction(() => {
        db.prepare(
          "INSERT INTO club_polls (id, club_id, title, status, created_by, closes_at) VALUES (?, ?, ?, 'open', ?, ?)"
        ).run(pollId, req.params.id, title, profile.id, closesAt);
        const insertOpt = db.prepare(
          `
          INSERT INTO club_poll_options (
            id, poll_id, club_id, title, author, cover_url, isbn, pitch,
            source_name, download_url, spine_color, proposed_by, nominated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
        `
        );
        for (const opt of initialOptions) {
          insertOpt.run(
            newId('opt'),
            pollId,
            req.params.id,
            opt.title,
            opt.author,
            opt.cover_url,
            opt.isbn,
            opt.pitch,
            opt.spine_color,
            profile.id,
            profile.id
          );
        }
      });

      const created = hydrateHubPoll(pollId, req.params.id, profile.id);
      emitPollUpdate(req.params.id, pollId);

      reply.code(201);
      return created;
    }

    // Web poll create
    const { profile, club } = requireWebMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanWebText(body.title, 160, 'Poll title');
    if (!title) throw new UserError('Poll title is required.', 400);

    // Validate ALL options synchronously before fetching or writing ANY covers.
    let validatedOptions = [];
    if (body.options !== undefined) {
      if (!Array.isArray(body.options)) throw new UserError('Poll options must be a list.', 400);
      if (body.options.length > MAX_POLL_OPTIONS) {
        throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
      }
      validatedOptions = body.options.map((rawOpt) => validateWebOptionSync(rawOpt, newId('opt')));
    }

    const pollId = newId('poll');
    const fetchedCovers = [];

    try {
      const resolvedOptions = [];
      for (const opt of validatedOptions) {
        const resolved = await resolveClubCoverUrl(opt.rawCoverUrl, opt.id);
        if (resolved.newlyCached) fetchedCovers.push(resolved.url);
        resolvedOptions.push({ ...opt, cover_url: resolved.url });
      }

      const now = utcNow();
      transaction(() => {
        checkWebMembership(club.id, profile.id);
        db.prepare(
          `
          INSERT INTO club_polls (id, club_id, title, status, created_by, closes_at, promoted_option_id, created_at, updated_at)
          VALUES (?, ?, ?, 'open', ?, '', '', ?, ?)
        `
        ).run(pollId, club.id, title, profile.id, now, now);

        const insertOpt = db.prepare(
          `
          INSERT INTO club_poll_options (
            id, poll_id, club_id, title, author, cover_url, isbn, pitch,
            source_name, download_url, spine_color, proposed_by, nominated_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)
        `
        );
        for (const opt of resolvedOptions) {
          insertOpt.run(
            opt.id,
            pollId,
            club.id,
            opt.title,
            opt.author,
            opt.cover_url,
            opt.source_name,
            opt.download_url,
            opt.spine_color,
            profile.id,
            profile.id,
            utcNow()
          );
        }
      });
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    const pollRow = db.prepare('SELECT * FROM club_polls WHERE id = ?').get(pollId);
    emitPollUpdate(club.id, pollId);
    return reply.code(201).send(buildWebPoll(pollRow, profile.id));
  });

  function requireOpenPoll(clubId, pollId, message = 'This poll is already closed.') {
    const poll = db.prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?').get(pollId, clubId);
    if (!poll) throw new UserError('Poll not found.', 404);
    if (isPollClosed(poll)) throw new UserError(message, 409);
    return poll;
  }

  app.post('/api/clubs/:id/polls/:pollId/options', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);
      const opt = validateHubPollOption(body);

      transaction(() => {
        const poll = requireOpenPoll(req.params.id, req.params.pollId, 'This poll is no longer open for options.');
        const existingCount = db
          .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ?')
          .get(poll.id).c;
        if (existingCount >= MAX_POLL_OPTIONS) {
          throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
        }
        db.prepare(
          `
          INSERT INTO club_poll_options (
            id, poll_id, club_id, title, author, cover_url, isbn, pitch,
            source_name, download_url, spine_color, proposed_by, nominated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
        `
        ).run(
          newId('opt'),
          poll.id,
          req.params.id,
          opt.title,
          opt.author,
          opt.cover_url,
          opt.isbn,
          opt.pitch,
          opt.spine_color,
          profile.id,
          profile.id
        );
        db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(poll.id);
      });

      const poll = hydrateHubPoll(req.params.pollId, req.params.id, profile.id);
      emitPollUpdate(req.params.id, req.params.pollId);

      reply.code(201);
      return poll;
    }

    // Web nominate option
    const { profile, club } = requireWebMember(req, req.params.id);
    const prePoll = requireOpenPoll(club.id, req.params.pollId);

    const preCount = db
      .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ?')
      .get(prePoll.id).c;
    if (preCount >= MAX_POLL_OPTIONS) {
      throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
    }

    // Validate all synchronous option fields BEFORE fetching any cover.
    const opt = validateWebOptionSync(bodyOf(req), newId('opt'));
    const fetchedCovers = [];
    let freshPoll;

    try {
      const resolved = await resolveClubCoverUrl(opt.rawCoverUrl, opt.id);
      if (resolved.newlyCached) fetchedCovers.push(resolved.url);
      const coverUrl = resolved.url;

      transaction(() => {
        checkWebMembership(club.id, profile.id);
        freshPoll = requireOpenPoll(club.id, prePoll.id);
        const countNow = db
          .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ?')
          .get(freshPoll.id).c;
        if (countNow >= MAX_POLL_OPTIONS) {
          throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
        }

        db.prepare(
          `
          INSERT INTO club_poll_options (
            id, poll_id, club_id, title, author, cover_url, isbn, pitch,
            source_name, download_url, spine_color, proposed_by, nominated_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)
        `
        ).run(
          opt.id,
          freshPoll.id,
          club.id,
          opt.title,
          opt.author,
          coverUrl,
          opt.source_name,
          opt.download_url,
          opt.spine_color,
          profile.id,
          profile.id,
          utcNow()
        );
        db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(freshPoll.id);
      });
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    emitPollUpdate(club.id, freshPoll.id);
    return reply.code(201).send(buildWebPoll(freshPoll, profile.id));
  });

  function clearHubPollVote(clubId, pollId, profileId) {
    const changed = transaction(() => {
      const poll = requireOpenPoll(clubId, pollId, 'This poll is no longer open for voting.');
      const deleted = db
        .prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
        .run(poll.id, profileId);
      if (deleted.changes > 0) {
        db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(poll.id);
        return true;
      }
      return false;
    });

    if (changed) emitPollUpdate(clubId, pollId);
    return hydrateHubPoll(pollId, clubId, profileId);
  }

  async function updateWebPollVote(req) {
    const { profile, club } = requireWebMember(req, req.params.id);
    const { poll, changed } = transaction(() => {
      const poll = requireOpenPoll(club.id, req.params.pollId);
      const optionId = req.method === 'DELETE' ? null : bodyOf(req).option_id;
      const clearing = optionId === null || optionId === '';
      if (!clearing) {
        if (typeof optionId !== 'string') throw new UserError('option_id must be a string or null.', 400);
        const option = db
          .prepare('SELECT id FROM club_poll_options WHERE id = ? AND poll_id = ?')
          .get(optionId, poll.id);
        if (!option) throw new UserError('Poll option not found.', 404);
      }

      const existing = db
        .prepare('SELECT option_id FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
        .get(poll.id, profile.id);
      if (clearing || existing?.option_id === optionId) {
        if (!existing) return { poll, changed: false };
        db.prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?').run(poll.id, profile.id);
      } else {
        db.prepare(
          `
          INSERT INTO club_poll_votes (poll_id, option_id, profile_id, created_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(poll_id, profile_id) DO UPDATE SET option_id = excluded.option_id, created_at = excluded.created_at
        `
        ).run(poll.id, optionId, profile.id, utcNow());
      }
      db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(poll.id);
      return { poll, changed: true };
    });

    if (changed) emitPollUpdate(club.id, poll.id);
    return buildWebPoll(poll, profile.id);
  }

  app.post('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);
      if (!hasKey(body, 'option_id', 'optionId')) {
        throw new UserError('option_id is required.', 400);
      }
      const rawOptionId = pick(body, 'option_id', 'optionId');
      if (rawOptionId === undefined) {
        throw new UserError('option_id is required.', 400);
      }
      if (rawOptionId === null || (typeof rawOptionId === 'string' && rawOptionId.trim() === '')) {
        return clearHubPollVote(req.params.id, req.params.pollId, profile.id);
      }

      const optionId = cleanText(rawOptionId, 100, 'option_id');
      if (!optionId) throw new UserError('option_id is required.', 400);

      transaction(() => {
        const poll = requireOpenPoll(req.params.id, req.params.pollId, 'This poll is no longer open for voting.');
        const option = db
          .prepare('SELECT id FROM club_poll_options WHERE id = ? AND poll_id = ?')
          .get(optionId, poll.id);
        if (!option) throw new UserError('Poll option not found.', 404);

        const existing = db
          .prepare('SELECT option_id FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
          .get(poll.id, profile.id);
        if (existing && existing.option_id === option.id) {
          db.prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?').run(poll.id, profile.id);
        } else {
          db.prepare(
            `
            INSERT INTO club_poll_votes (poll_id, option_id, profile_id)
            VALUES (?, ?, ?)
            ON CONFLICT(poll_id, profile_id) DO UPDATE SET
              option_id = excluded.option_id,
              created_at = datetime('now')
          `
          ).run(poll.id, option.id, profile.id);
        }
        db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(poll.id);
      });

      emitPollUpdate(req.params.id, req.params.pollId);
      return hydrateHubPoll(req.params.pollId, req.params.id, profile.id);
    }

    return updateWebPollVote(req);
  });

  app.delete('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      return clearHubPollVote(req.params.id, req.params.pollId, profile.id);
    }
    return updateWebPollVote(req);
  });

  app.post('/api/clubs/:id/polls/:pollId/close', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubOwner(req.params.id, profile.id);
      const { id: clubId, pollId } = req.params;
      transaction(() => {
        requireOpenPoll(clubId, pollId, 'This poll is already closed.');
        db.prepare("UPDATE club_polls SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND club_id = ?").run(
          pollId,
          clubId
        );
      });
      emitPollUpdate(clubId, pollId);
      return hydrateHubPoll(pollId, clubId, profile.id);
    }

    const { profile, club } = requireWebHost(req, req.params.id);
    const poll = transaction(() => {
      const open = requireOpenPoll(club.id, req.params.pollId);
      db.prepare("UPDATE club_polls SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND club_id = ?").run(
        open.id,
        club.id
      );
      return { ...open, status: 'closed' };
    });
    emitPollUpdate(club.id, poll.id);
    return buildWebPoll(poll, profile.id);
  });

  app.post('/api/clubs/:id/polls/:pollId/promote', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubOwner(req.params.id, profile.id);
      const body = optionalBodyOf(req);
      const explicitOptionId = cleanText(pick(body, 'option_id', 'optionId'), 100, 'option_id');

      let oldCoverUrl = '';
      let nextCoverUrl = '';
      transaction(() => {
        const poll = db
          .prepare('SELECT id, status FROM club_polls WHERE id = ? AND club_id = ?')
          .get(req.params.pollId, req.params.id);
        if (!poll) throw new UserError('Poll not found.', 404);
        if (poll.status === 'promoted') {
          throw new UserError('This poll has already been promoted.', 409);
        }

        let chosen;
        if (explicitOptionId) {
          chosen = db
            .prepare('SELECT * FROM club_poll_options WHERE id = ? AND poll_id = ?')
            .get(explicitOptionId, poll.id);
          if (!chosen) throw new UserError('Poll option not found.', 404);
        } else {
          chosen = db
            .prepare(
              `
              SELECT o.*, (SELECT COUNT(*) FROM club_poll_votes v WHERE v.option_id = o.id) AS vote_count
              FROM club_poll_options o
              WHERE o.poll_id = ?
              ORDER BY vote_count DESC, o.created_at ASC, o.rowid ASC
              LIMIT 1
            `
            )
            .get(poll.id);
          if (!chosen) throw new UserError('Add at least one option before promoting a poll.', 400);
        }

        const clubRow = db.prepare('SELECT current_pick_json, current_book_cover_url FROM clubs WHERE id = ?').get(req.params.id);
        oldCoverUrl = parseStoredPickJson(clubRow?.current_pick_json)?.cover_url || clubRow?.current_book_cover_url || '';
        nextCoverUrl = chosen.cover_url || '';
        const pickJson = buildPickJsonFromHubFields({
          title: chosen.title,
          author: chosen.author,
          coverUrl: chosen.cover_url,
          isbn: chosen.isbn
        });

        db.prepare(
          `
          UPDATE clubs
          SET current_book_title = ?,
              current_book_author = ?,
              current_book_cover_url = ?,
              current_book_isbn = ?,
              current_pick_json = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `
        ).run(chosen.title, chosen.author, chosen.cover_url, chosen.isbn, pickJson, req.params.id);

        db.prepare(
          `
          UPDATE club_polls
          SET status = 'promoted',
              promoted_option_id = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `
        ).run(chosen.id, poll.id);
      });

      if (oldCoverUrl && oldCoverUrl !== nextCoverUrl) {
        dropUnusedCover(oldCoverUrl);
      }

      const poll = hydrateHubPoll(req.params.pollId, req.params.id, profile.id);
      const club = hydrateHubClub(req.params.id, profile.id);
      const publicClub = broadcastHubClubPayload(club);

      emitPollUpdate(req.params.id, poll.id);
      emitClubEvent(req.params.id, 'pick_updated', { hubPayload: publicClub });
      emitClubEvent(req.params.id, 'club_updated', { hubPayload: publicClub });

      return { poll, club };
    }

    // Web promote
    const { profile, club } = requireWebHost(req, req.params.id);
    const poll = db
      .prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?')
      .get(req.params.pollId, club.id);
    if (!poll) throw new UserError('Poll not found.', 404);

    const body = optionalBodyOf(req);
    let winner;
    if (body.option_id !== undefined && body.option_id !== null && body.option_id !== '') {
      if (typeof body.option_id !== 'string') throw new UserError('option_id must be text.', 400);
      winner = db
        .prepare('SELECT * FROM club_poll_options WHERE id = ? AND poll_id = ?')
        .get(body.option_id, poll.id);
      if (!winner) throw new UserError('Poll option not found.', 404);
    } else {
      winner = db
        .prepare(
          `
          SELECT o.*, (SELECT COUNT(*) FROM club_poll_votes v WHERE v.option_id = o.id) AS vote_count
          FROM club_poll_options o
          WHERE o.poll_id = ?
          ORDER BY vote_count DESC, o.created_at ASC, o.rowid ASC
          LIMIT 1
        `
        )
        .get(poll.id);
      if (!winner) throw new UserError('Add at least one book option before picking a winner.', 400);
    }

    const oldPick = parseStoredPickJson(club.current_pick_json);
    const defaults = pickSpineColors(winner.title);
    const pickObj = {
      title: winner.title,
      author: winner.author || '',
      cover_url: sanitizeLocalCoverUrl(winner.cover_url),
      spine_color: sanitizeColor(winner.spine_color, defaults.spineColor),
      spine_dark: defaults.spineDark,
      ...(winner.isbn ? { isbn: winner.isbn } : {}),
      ...(winner.download_url ? { download_url: sanitizeDownloadUrl(winner.download_url) } : {}),
      ...(winner.source_name ? { source_name: winner.source_name } : {})
    };

    transaction(() => {
      db.prepare(
        `
        UPDATE clubs
        SET current_pick_json = ?,
            current_book_title = ?,
            current_book_author = ?,
            current_book_cover_url = ?,
            current_book_isbn = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `
      ).run(
        JSON.stringify(pickObj),
        pickObj.title,
        pickObj.author,
        pickObj.cover_url,
        winner.isbn || '',
        club.id
      );
      db.prepare("UPDATE club_polls SET status = 'closed', promoted_option_id = ?, updated_at = datetime('now') WHERE id = ?").run(
        winner.id,
        poll.id
      );
    });

    if (oldPick?.cover_url && oldPick.cover_url !== pickObj.cover_url) {
      dropUnusedCover(oldPick.cover_url);
    }

    const updatedPoll = db.prepare('SELECT * FROM club_polls WHERE id = ?').get(poll.id);
    const hubClubPayload = broadcastHubClubPayload(hydrateHubClub(club.id, profile.id));
    emitClubEvent(club.id, 'pick_updated', { hubPayload: hubClubPayload });
    emitClubEvent(club.id, 'club_updated', { hubPayload: hubClubPayload });
    emitPollUpdate(club.id, poll.id);
    return {
      club: buildWebClubSummary(club.id, profile.id),
      poll: buildWebPoll(updatedPoll, profile.id)
    };
  });

  // ── Shared Physical / Shareable Club Copies ──

  app.get('/api/clubs/:id/copies', async (req) => {
    if (isHubRequest(req)) {
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const limit = cleanLimit(req.query?.limit, 200, 1, 500);
      return db
        .prepare(
          `
          SELECT
            c.id,
            c.club_id,
            COALESCE(NULLIF(c.owner_id, ''), c.profile_id) AS owner_id,
            c.title,
            c.author,
            c.isbn,
            c.format,
            c.condition_note,
            c.status,
            c.borrower_id,
            c.due_date,
            c.notes,
            c.created_at,
            c.updated_at,
            po.display_name AS owner_name,
            COALESCE(pb.display_name, c.borrower_name, '') AS borrower_name
          FROM club_copies c
          JOIN club_profiles po ON po.id = COALESCE(NULLIF(c.owner_id, ''), c.profile_id)
          LEFT JOIN club_profiles pb ON pb.id = c.borrower_id AND c.borrower_id <> ''
          WHERE c.club_id = ?
          ORDER BY c.created_at DESC, c.rowid DESC
          LIMIT ?
        `
        )
        .all(req.params.id, limit);
    }

    const { profile, club } = requireWebMember(req, req.params.id);
    return listWebCopies(club.id, profile.id);
  });

  app.post('/api/clubs/:id/copies', async (req, reply) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);

      const copyCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_copies WHERE club_id = ?')
        .get(req.params.id).c;
      if (copyCount >= MAX_COPIES_PER_CLUB) {
        throw new UserError(`A club can have at most ${MAX_COPIES_PER_CLUB} shared copies.`, 400);
      }

      const title = cleanText(body.title, 300, 'Title');
      if (!title) throw new UserError('Title is required.', 400);
      const author = cleanText(body.author, 200, 'Author');
      const isbn = cleanIsbn(body.isbn);
      const format =
        'format' in body && body.format !== undefined && body.format !== null && body.format !== ''
          ? cleanText(body.format, 32, 'Format').toLowerCase()
          : 'hardcover';
      if (!COPY_FORMATS.has(format)) {
        throw new UserError('Format must be hardcover, paperback, audiobook, ebook, or other.', 400);
      }
      const conditionNote = cleanText(pick(body, 'condition_note', 'conditionNote'), 240, 'Condition note');
      const notes = cleanText(body.notes, 1000, 'Notes', { multiline: true });

      const copyId = newId('copy');
      db.prepare(
        `
        INSERT INTO club_copies (
          id, club_id, owner_id, profile_id, book_id, title, author, isbn, format,
          condition_note, status, borrower_id, borrower_profile_id, borrower_name, due_date, notes
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'available', '', '', '', '', ?)
      `
      ).run(copyId, req.params.id, profile.id, profile.id, title, author, isbn, format, conditionNote, notes);

      const created = hydrateHubCopy(copyId, req.params.id);
      emitClubEvent(req.params.id, 'copy_updated', { hubPayload: created, webExtra: { copy_id: copyId } });

      reply.code(201);
      return created;
    }

    // Web copy create
    const { profile, club } = requireWebMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanWebText(body.title, 300, 'Book title');
    if (!title) throw new UserError('Book title is required.', 400);
    const author = cleanWebText(body.author, 200, 'Author');
    const conditionNote = cleanWebText(body.condition_note, 400, 'Condition note');
    const bookId =
      body.book_id === undefined || body.book_id === null || body.book_id === ''
        ? null
        : cleanWebText(body.book_id, 64, 'Book ID');

    const copyId = newId('copy');
    const now = utcNow();
    db.prepare(
      `
      INSERT INTO club_copies (
        id, club_id, owner_id, profile_id, book_id, title, author, isbn, format,
        condition_note, status, borrower_id, borrower_profile_id, borrower_name, due_date, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 'hardcover', ?, 'available', '', '', '', '', '', ?, ?)
    `
    ).run(copyId, club.id, profile.id, profile.id, bookId, title, author, conditionNote, now, now);

    const hubCopy = hydrateHubCopy(copyId, club.id);
    emitClubEvent(club.id, 'copy_updated', { hubPayload: hubCopy || { id: copyId }, webExtra: { copy_id: copyId } });
    return reply.code(201).send(getWebCopyView(copyId, profile.id));
  });

  app.patch('/api/clubs/:id/copies/:copyId', async (req) => {
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      const profile = requireHubProfile(req);
      const member = requireHubMember(req.params.id, profile.id);
      const body = bodyOf(req);

      const changed = transaction(() => {
        const copy = db
          .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
          .get(req.params.copyId, req.params.id);
        if (!copy) throw new UserError('Copy not found.', 404);

        const copyOwnerId = copy.owner_id || copy.profile_id;
        const canManage = copyOwnerId === profile.id || isClubLeaderRole(member.role);
        const bodyKeys = Object.keys(body);
        const isClubOwnerSelfRequest =
          canManage &&
          copyOwnerId !== profile.id &&
          bodyKeys.length === 1 &&
          bodyKeys[0] === 'status' &&
          typeof body.status === 'string' &&
          cleanText(body.status, 32, 'Status').toLowerCase() === 'requested';

        const changes = {};

        if (canManage && !isClubOwnerSelfRequest) {
          if ('title' in body) {
            const title = cleanText(body.title, 300, 'Title');
            if (!title) throw new UserError('Title is required.', 400);
            changes.title = title;
          }
          if ('author' in body) {
            changes.author = cleanText(body.author, 200, 'Author');
          }
          if ('isbn' in body) {
            changes.isbn = cleanIsbn(body.isbn);
          }
          if ('format' in body) {
            const format = cleanText(body.format, 32, 'Format').toLowerCase();
            if (!COPY_FORMATS.has(format)) {
              throw new UserError('Format must be hardcover, paperback, audiobook, ebook, or other.', 400);
            }
            changes.format = format;
          }
          if (hasKey(body, 'condition_note', 'conditionNote')) {
            changes.condition_note = cleanText(pick(body, 'condition_note', 'conditionNote'), 240, 'Condition note');
          }
          if ('status' in body) {
            const status = cleanText(body.status, 32, 'Status').toLowerCase();
            if (!HUB_COPY_STATUSES.has(status)) {
              throw new UserError('Status must be available, requested, lent, or unavailable.', 400);
            }
            changes.status = status;
          }

          const hasBorrower = hasKey(body, 'borrower_id', 'borrowerId');
          const hasDueDate = hasKey(body, 'due_date', 'dueDate');

          if (hasBorrower) {
            const borrowerId = cleanText(pick(body, 'borrower_id', 'borrowerId'), 100, 'Borrower ID');
            if (borrowerId) {
              const borrowerMember = db
                .prepare('SELECT 1 FROM club_members WHERE club_id = ? AND profile_id = ?')
                .get(req.params.id, borrowerId);
              if (!borrowerMember) {
                throw new UserError('Borrower must be a member of this club.', 400);
              }
              const borrowerProf = db.prepare('SELECT display_name FROM club_profiles WHERE id = ?').get(borrowerId);
              changes.borrower_name = borrowerProf?.display_name || '';
            } else {
              changes.borrower_name = '';
            }
            changes.borrower_id = borrowerId;
            changes.borrower_profile_id = borrowerId;
          }
          if (hasDueDate) {
            changes.due_date = cleanCalendarDate(pick(body, 'due_date', 'dueDate'), 'due_date');
          }
          if ('notes' in body) {
            changes.notes = cleanText(body.notes, 1000, 'Notes', { multiline: true });
          }

          const effectiveStatus = 'status' in changes ? changes.status : copy.status;
          const effectiveBorrower = hasBorrower ? changes.borrower_id : copy.borrower_id;

          if (effectiveStatus === 'available' || effectiveStatus === 'unavailable') {
            if ((hasBorrower && changes.borrower_id !== '') || (hasDueDate && changes.due_date !== '')) {
              throw new UserError('Available or unavailable copies cannot have a borrower or due date.', 400);
            }
            if (copy.borrower_id !== '' || hasBorrower) {
              changes.borrower_id = '';
              changes.borrower_profile_id = '';
              changes.borrower_name = '';
            }
            if (copy.due_date !== '' || hasDueDate) changes.due_date = '';
          } else if (effectiveStatus === 'requested' || effectiveStatus === 'lent') {
            if (!effectiveBorrower) {
              throw new UserError('A borrower must be specified when marking a copy as requested or lent.', 400);
            }
          }
        } else {
          if (bodyKeys.length !== 1 || bodyKeys[0] !== 'status') {
            throw new UserError('Only the copy owner or a club owner can edit copy details.', 403);
          }
          const nextStatus = cleanText(body.status, 32, 'Status').toLowerCase();
          if (nextStatus === 'requested') {
            if (copy.status !== 'available') {
              throw new UserError('This copy is not available to request.', 403);
            }
            changes.status = 'requested';
            changes.borrower_id = profile.id;
            changes.borrower_profile_id = profile.id;
            changes.borrower_name = profile.display_name;
            changes.due_date = '';
          } else if (nextStatus === 'available') {
            if (copy.status !== 'requested' || copy.borrower_id !== profile.id) {
              throw new UserError('You can only cancel your own request for this copy.', 403);
            }
            changes.status = 'available';
            changes.borrower_id = '';
            changes.borrower_profile_id = '';
            changes.borrower_name = '';
            changes.due_date = '';
          } else {
            throw new UserError('You are not allowed to set this copy status.', 403);
          }
        }

        const keys = Object.keys(changes);
        if (keys.length === 0) return false;
        const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
        db.prepare(`UPDATE club_copies SET ${setClause} WHERE id = ? AND club_id = ?`).run(
          ...keys.map((k) => changes[k]),
          req.params.copyId,
          req.params.id
        );
        return true;
      });

      const updated = hydrateHubCopy(req.params.copyId, req.params.id);
      if (changed) {
        emitClubEvent(req.params.id, 'copy_updated', { hubPayload: updated, webExtra: { copy_id: req.params.copyId } });
      }
      return updated;
    }

    // Web copy PATCH
    const { profile, club, member } = requireWebMember(req, req.params.id);
    const copy = db
      .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
      .get(req.params.copyId, club.id);
    if (!copy) throw new UserError('Shared copy not found.', 404);

    const body = bodyOf(req);
    const copyOwnerId = copy.profile_id || copy.owner_id;
    const isOwner = copyOwnerId === profile.id;
    const isHost = isClubLeaderRole(member.role);
    const isOwnerOrHost = isOwner || isHost;
    const currentBorrowerPid = copy.borrower_profile_id || copy.borrower_id || '';
    // Authorize borrower return strictly by immutable borrower_profile_id (never mutable display_name).
    const isCurrentBorrower = copy.status === 'lent' && Boolean(currentBorrowerPid) && currentBorrowerPid === profile.id;

    const changes = {};

    if ('condition_note' in body) {
      if (!isOwnerOrHost) {
        throw new UserError('Only the owner or club host can edit condition notes.', 403);
      }
      changes.condition_note = cleanWebText(body.condition_note, 400, 'Condition note');
    }

    if ('status' in body) {
      const nextStatus = cleanWebText(body.status, 20, 'Status');
      if (nextStatus !== 'available' && nextStatus !== 'lent') {
        throw new UserError('Status must be available or lent.', 400);
      }
      if (nextStatus === 'lent') {
        if (copy.status === 'lent' && !isOwnerOrHost) {
          throw new UserError('This copy is already lent out.', 409);
        }
        changes.status = 'lent';
        const requestedBorrower = 'borrower_name' in body ? cleanWebText(body.borrower_name, 80, 'Borrower') : '';
        if (isOwnerOrHost && requestedBorrower) {
          changes.borrower_name = requestedBorrower;
          changes.borrower_profile_id = '';
          changes.borrower_id = '';
        } else {
          changes.borrower_name = profile.display_name;
          changes.borrower_profile_id = profile.id;
          changes.borrower_id = profile.id;
        }
      } else {
        // Returning a lent copy: allowed by owner, host, or current borrower (by profile_id).
        if (copy.status === 'lent' && !isOwnerOrHost && !isCurrentBorrower) {
          throw new UserError('Only the owner, host, or current borrower can mark this copy returned.', 403);
        }
        changes.status = 'available';
        changes.borrower_name = '';
        changes.borrower_profile_id = '';
        changes.borrower_id = '';
        changes.due_date = '';
      }
    } else if ('borrower_name' in body) {
      if (!isOwnerOrHost) {
        throw new UserError('Only the owner or club host can change borrower details.', 403);
      }
      const nextBorrower = cleanWebText(body.borrower_name, 80, 'Borrower');
      if (copy.status !== 'lent' && nextBorrower !== '') {
        throw new UserError('Mark this copy as lent before setting a borrower name.', 409);
      }
      changes.borrower_name = nextBorrower;
      if (nextBorrower !== copy.borrower_name) {
        changes.borrower_profile_id = '';
        changes.borrower_id = '';
      }
    }

    const keys = Object.keys(changes);
    if (keys.length > 0) {
      const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
      db.prepare(`UPDATE club_copies SET ${setClause} WHERE id = ?`).run(...keys.map((k) => changes[k]), copy.id);
      const hubCopy = hydrateHubCopy(copy.id, club.id);
      emitClubEvent(club.id, 'copy_updated', { hubPayload: hubCopy || { id: copy.id }, webExtra: { copy_id: copy.id } });
    }

    return getWebCopyView(copy.id, profile.id);
  });

  app.delete('/api/clubs/:id/copies/:copyId', async (req) => {
    let profile;
    let member;
    let clubId = req.params.id;
    if (isHubRequest(req)) {
      checkHubRateLimit(req, 'write');
      profile = requireHubProfile(req);
      member = requireHubMember(clubId, profile.id);
    } else {
      const ctx = requireWebMember(req, clubId);
      profile = ctx.profile;
      member = ctx.member;
    }

    const copy = db
      .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
      .get(req.params.copyId, clubId);
    if (!copy) throw new UserError('Shared copy not found.', 404);
    const copyOwnerId = copy.profile_id || copy.owner_id;
    if (copyOwnerId !== profile.id && !isClubLeaderRole(member.role)) {
      throw new UserError('Only the owner or club host can remove this copy.', 403);
    }
    db.prepare('DELETE FROM club_copies WHERE id = ?').run(copy.id);
    emitClubEvent(clubId, 'copy_updated', { hubPayload: { id: copy.id, deleted: true }, webExtra: { copy_id: copy.id } });
    return { ok: true };
  });
}
