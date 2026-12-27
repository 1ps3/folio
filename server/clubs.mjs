// Book Clubs API: lightweight identity (signed HttpOnly cookie + optional trusted
// reverse-proxy OAuth/OIDC headers), club management, opt-in reading pace privacy,
// spoiler-gated discussion threads, Server-Sent Events live updates, book polls,
// and shared physical lending copies.

import crypto from 'node:crypto';
import net from 'node:net';
import { fetchOfferedCover } from './acquire.mjs';
import { db, getOrCreateClubCookieSecret, newId, pickSpineColors, transaction } from './db.mjs';
import { allowedPrivateOrigins, coverSource } from './directories.mjs';
import { UserError } from './errors.mjs';
import { LOCAL_COVER, dropUnusedCover, storeCoverImage } from './library.mjs';
import { classifyAddress } from './net.mjs';

const CLUB_COOKIE = 'folio_club_profile';
const CLUB_COOKIE_MAX_AGE = 31536000; // 1 year
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ILLEGAL_TEXT_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;
const CONTROL_OR_SPACE = /[\x00-\x1f\x7f\s]/;
const READING_STATUSES = new Set(['unread', 'reading', 'finished']);
const PROXY_AUTH_PROVIDERS = new Set(['google', 'apple', 'oidc']);
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const AVATAR_PALETTE = ['#e2729b', '#d8ac62', '#7da3eb', '#7fa886', '#c87d5b', '#a884d4', '#5fa8a8', '#c86464'];
const MAX_POLL_OPTIONS = 30;
const HEARTBEAT_MS = 25_000;
const MAX_SSE_PER_PROFILE = 8;
const MAX_SSE_GLOBAL = 200;

let lastTimestampMs = 0;

/** Strictly monotonic ISO-8601 UTC timestamp so rapid sequential events order cleanly. */
function utcNow() {
  const ms = Math.max(Date.now(), lastTimestampMs + 1);
  lastTimestampMs = ms;
  return new Date(ms).toISOString();
}

// ── Sanitization & Validation Helpers ──

/** Strict local-only cover sanitizer used for persisted club records (/covers/... or /data/covers/...). */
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
 * club picks and poll nominations only ever store local /covers/ or /data/covers/ paths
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

function cleanText(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new UserError(`${label} must be text.`, 400);
  }
  return String(value).replace(ILLEGAL_TEXT_CHARS, '').toWellFormed().trim().slice(0, max).toWellFormed();
}

function clampedInt(value, min, max, label) {
  const n = Number(value);
  if (typeof value === 'boolean' || value === '' || value === null || !Number.isFinite(n)) {
    throw new UserError(`${label} must be a number.`, 400);
  }
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Validates all synchronous pick fields BEFORE any network/disk cover caching occurs. */
function validateClubPickSync(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Current pick must be a book object.', 400);
  }
  const title = cleanText(raw.title, 300, 'Pick title');
  if (!title) throw new UserError('Pick title is required.', 400);
  const author = cleanText(raw.author, 200, 'Pick author');
  const defaults = pickSpineColors(title);
  const pick = {
    title,
    author,
    cover_url: '',
    spine_color: sanitizeColor(raw.spine_color, defaults.spineColor),
    spine_dark: sanitizeColor(raw.spine_dark, defaults.spineDark)
  };
  if (raw.isbn !== undefined && raw.isbn !== null && raw.isbn !== '') {
    pick.isbn = cleanText(raw.isbn, 20, 'ISBN').replace(/[^0-9Xx-]/g, '');
  }
  if (raw.year !== undefined && raw.year !== null && raw.year !== '') {
    pick.year = cleanText(raw.year, 12, 'Year');
  }
  if (raw.pages !== undefined && raw.pages !== null && raw.pages !== '') {
    const p = Number(raw.pages);
    if (Number.isFinite(p) && p > 0) pick.pages = Math.min(20000, Math.max(1, Math.round(p)));
  }
  const downloadUrl = sanitizeDownloadUrl(raw.download_url);
  if (downloadUrl) pick.download_url = downloadUrl;
  const sourceName = cleanText(raw.source_name, 80, 'Source');
  if (sourceName) pick.source_name = sourceName;
  if (raw.book_id !== undefined) {
    pick.book_id = raw.book_id === null || raw.book_id === '' ? null : cleanText(raw.book_id, 64, 'Book ID');
  }
  return { pick, rawCoverUrl: raw.cover_url };
}

/** Validates all synchronous poll option fields BEFORE any network/disk cover caching occurs. */
function validateOptionSync(raw, optId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Poll option must be a JSON object.', 400);
  }
  const title = cleanText(raw.title, 300, 'Book title');
  if (!title) throw new UserError('Book title is required.', 400);
  const defaults = pickSpineColors(title);
  return {
    id: optId,
    title,
    author: cleanText(raw.author, 200, 'Author'),
    rawCoverUrl: raw.cover_url,
    cover_url: '',
    source_name: cleanText(raw.source_name, 80, 'Source'),
    download_url: sanitizeDownloadUrl(raw.download_url),
    spine_color: sanitizeColor(raw.spine_color, defaults.spineColor)
  };
}

function parseClubPick(jsonStr) {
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

function pickAvatarColor(seed = '') {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function generateInviteCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(8);
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
    }
    const taken = db.prepare('SELECT 1 FROM clubs WHERE invite_code = ?').get(code);
    if (!taken) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function collectClubCoverUrls(clubId) {
  const urls = [];
  const clubRow = db.prepare('SELECT current_pick_json FROM clubs WHERE id = ?').get(clubId);
  const pick = parseClubPick(clubRow?.current_pick_json);
  if (pick?.cover_url) urls.push(pick.cover_url);
  const optRows = db.prepare(`
    SELECT o.cover_url
    FROM club_poll_options o
    JOIN club_polls p ON p.id = o.poll_id
    WHERE p.club_id = ? AND o.cover_url <> ''
  `).all(clubId);
  for (const row of optRows) {
    if (row.cover_url) urls.push(row.cover_url);
  }
  return urls;
}

// ── Cookie & Reverse-Proxy Identity ──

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

function setProfileCookie(req, reply, profileId, trustProxy) {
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

function publicProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    auth_provider: row.auth_provider,
    created_at: row.created_at
  };
}

function authConfigFor(proxyIdentityActive) {
  return {
    localEnabled: true,
    googleEnabled: Boolean(String(process.env.FOLIO_GOOGLE_CLIENT_ID || '').trim()),
    appleEnabled: Boolean(String(process.env.FOLIO_APPLE_CLIENT_ID || '').trim()),
    proxyIdentityActive: Boolean(proxyIdentityActive)
  };
}

// ── Domain Query Builders ──

function buildClubSummary(clubId, profileId) {
  const row = db.prepare(`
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
  `).get(profileId, profileId, clubId);
  if (!row) return null;
  return formatClubSummary(row);
}

function listClubsForProfile(profileId) {
  const rows = db.prepare(`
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
  `).all(profileId, profileId);
  return rows.map(formatClubSummary);
}

function formatClubSummary(row) {
  return {
    id: row.id,
    name: row.name,
    accent_color: row.accent_color,
    invite_code: row.invite_code,
    current_pick: parseClubPick(row.current_pick_json),
    meeting_at: row.meeting_at,
    checkpoint_label: row.checkpoint_label,
    created_by: row.created_by,
    created_at: row.created_at,
    role: row.my_role === 'host' ? 'host' : 'member',
    member_count: Number(row.member_count || 0),
    unread_count: Number(row.unread_count || 0),
    my_progress: Number(row.my_progress || 0),
    my_status: READING_STATUSES.has(row.my_status) ? row.my_status : 'unread',
    share_progress: Boolean(row.my_share_progress)
  };
}

function formatMember(row, callerId) {
  const isMe = row.profile_id === callerId;
  const share = Boolean(row.share_progress);
  const canSeePace = share || isMe;
  return {
    profile_id: row.profile_id,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    role: row.role === 'host' ? 'host' : 'member',
    reading_progress: canSeePace ? Number(row.reading_progress || 0) : null,
    reading_status: canSeePace ? (READING_STATUSES.has(row.reading_status) ? row.reading_status : 'unread') : null,
    share_progress: share,
    last_seen_at: row.last_seen_at,
    joined_at: row.joined_at,
    is_me: isMe
  };
}

function listMembers(clubId, callerId) {
  const rows = db.prepare(`
    SELECT cm.*, p.display_name, p.avatar_color
    FROM club_members cm
    JOIN club_profiles p ON p.id = cm.profile_id
    WHERE cm.club_id = ?
    ORDER BY CASE WHEN cm.role = 'host' THEN 0 ELSE 1 END, cm.joined_at ASC
  `).all(clubId);
  return rows.map((row) => formatMember(row, callerId));
}

function getMemberView(clubId, profileId, callerId) {
  const row = db.prepare(`
    SELECT cm.*, p.display_name, p.avatar_color
    FROM club_members cm
    JOIN club_profiles p ON p.id = cm.profile_id
    WHERE cm.club_id = ? AND cm.profile_id = ?
  `).get(clubId, profileId);
  return row ? formatMember(row, callerId) : null;
}

function formatThread(row, callerProgress) {
  const isGeneral = Boolean(row.is_general);
  const minPct = Number(row.min_progress_pct || 0);
  const locked = !isGeneral && minPct > Number(callerProgress || 0);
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
    last_preview: locked ? '' : previewRaw,
    locked_for_me: locked
  };
}

const THREAD_SELECT = `
  SELECT
    t.*,
    (SELECT COUNT(*) FROM club_messages m WHERE m.thread_id = t.id) AS message_count,
    (SELECT m.created_at FROM club_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_at,
    (
      SELECT CASE WHEN m.body <> '' THEN m.body ELSE m.quote_text END
      FROM club_messages m
      WHERE m.thread_id = t.id
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT 1
    ) AS last_preview
  FROM club_threads t
`;

function listThreads(clubId, callerProgress) {
  const rows = db.prepare(`
    ${THREAD_SELECT}
    WHERE t.club_id = ?
    ORDER BY t.is_general DESC, t.min_progress_pct ASC, t.created_at ASC
  `).all(clubId);
  return rows.map((row) => formatThread(row, callerProgress));
}

function getThreadView(clubId, threadId, callerProgress) {
  const row = db.prepare(`${THREAD_SELECT} WHERE t.id = ? AND t.club_id = ?`).get(threadId, clubId);
  return row ? formatThread(row, callerProgress) : null;
}

function listMessages(clubId, threadId) {
  return db.prepare(`
    SELECT
      m.id,
      m.club_id,
      m.thread_id,
      m.profile_id,
      p.display_name AS author_name,
      p.avatar_color AS author_color,
      m.body,
      m.quote_text,
      m.quote_chapter,
      m.created_at
    FROM club_messages m
    JOIN club_profiles p ON p.id = m.profile_id
    WHERE m.club_id = ? AND m.thread_id = ?
    ORDER BY m.created_at ASC, m.rowid ASC
  `).all(clubId, threadId);
}

function getMessageView(messageId) {
  return db.prepare(`
    SELECT
      m.id,
      m.club_id,
      m.thread_id,
      m.profile_id,
      p.display_name AS author_name,
      p.avatar_color AS author_color,
      m.body,
      m.quote_text,
      m.quote_chapter,
      m.created_at
    FROM club_messages m
    JOIN club_profiles p ON p.id = m.profile_id
    WHERE m.id = ?
  `).get(messageId);
}

function buildPoll(pollRow, callerId) {
  const options = db.prepare(`
    SELECT
      o.*,
      COALESCE(p.display_name, 'Member') AS nominated_by_name,
      (SELECT COUNT(*) FROM club_poll_votes v WHERE v.option_id = o.id) AS vote_count
    FROM club_poll_options o
    LEFT JOIN club_profiles p ON p.id = o.nominated_by
    WHERE o.poll_id = ?
    ORDER BY o.created_at ASC, o.rowid ASC
  `).all(pollRow.id).map((o) => ({
    id: o.id,
    poll_id: o.poll_id,
    title: o.title,
    author: o.author,
    cover_url: sanitizeLocalCoverUrl(o.cover_url),
    source_name: o.source_name,
    download_url: sanitizeDownloadUrl(o.download_url),
    spine_color: sanitizeColor(o.spine_color, '#7d1d1c'),
    nominated_by: o.nominated_by,
    nominated_by_name: o.nominated_by_name,
    vote_count: Number(o.vote_count || 0),
    created_at: o.created_at
  }));

  const myVote = db.prepare('SELECT option_id FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?').get(pollRow.id, callerId);
  const totalVotes = options.reduce((sum, opt) => sum + opt.vote_count, 0);

  return {
    id: pollRow.id,
    club_id: pollRow.club_id,
    title: pollRow.title,
    status: pollRow.status === 'closed' ? 'closed' : 'open',
    created_by: pollRow.created_by,
    created_at: pollRow.created_at,
    my_vote_option_id: myVote?.option_id ?? null,
    total_votes: totalVotes,
    options
  };
}

function listPolls(clubId, callerId) {
  const polls = db.prepare(`
    SELECT * FROM club_polls
    WHERE club_id = ?
    ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, rowid DESC
  `).all(clubId);
  return polls.map((p) => buildPoll(p, callerId));
}

function formatCopy(row, callerId) {
  const status = row.status === 'lent' ? 'lent' : 'available';
  return {
    id: row.id,
    club_id: row.club_id,
    profile_id: row.profile_id,
    owner_name: row.owner_name,
    owner_color: row.owner_color,
    book_id: row.book_id || null,
    title: row.title,
    author: row.author,
    condition_note: row.condition_note,
    status,
    borrower_name: row.borrower_name,
    created_at: row.created_at,
    is_mine: row.profile_id === callerId,
    is_borrowed_by_me: status === 'lent' && Boolean(row.borrower_profile_id && row.borrower_profile_id === callerId)
  };
}

function listCopies(clubId, callerId) {
  const rows = db.prepare(`
    SELECT cc.*, p.display_name AS owner_name, p.avatar_color AS owner_color
    FROM club_copies cc
    JOIN club_profiles p ON p.id = cc.profile_id
    WHERE cc.club_id = ?
    ORDER BY cc.created_at DESC, cc.rowid DESC
  `).all(clubId);
  return rows.map((row) => formatCopy(row, callerId));
}

function getCopyView(copyId, callerId) {
  const row = db.prepare(`
    SELECT cc.*, p.display_name AS owner_name, p.avatar_color AS owner_color
    FROM club_copies cc
    JOIN club_profiles p ON p.id = cc.profile_id
    WHERE cc.id = ?
  `).get(copyId);
  return row ? formatCopy(row, callerId) : null;
}

function buildClubDetail(clubId, callerId) {
  const club = buildClubSummary(clubId, callerId);
  if (!club) return null;
  return {
    club,
    members: listMembers(clubId, callerId),
    threads: listThreads(clubId, club.my_progress),
    polls: listPolls(clubId, callerId),
    copies: listCopies(clubId, callerId)
  };
}

// ── Route Registration ──

export function registerClubRoutes(app, options = {}) {
  const trustProxy = options.trustProxy || false;
  const trustBlockList = buildTrustBlockList(trustProxy);
  const maxSsePerProfile = Number.isInteger(options.maxSsePerProfile) && options.maxSsePerProfile > 0
    ? options.maxSsePerProfile
    : MAX_SSE_PER_PROFILE;
  const maxSseGlobal = Number.isInteger(options.maxSseGlobal) && options.maxSseGlobal > 0
    ? options.maxSseGlobal
    : MAX_SSE_GLOBAL;

  /** Map<clubId, Set<Client>> scoped to this Fastify instance. */
  const sseRooms = new Map();
  /** Map<profileId, Set<Client>> ordered oldest -> newest for per-profile caps. */
  const sseByProfile = new Map();
  /** Set<Client> ordered oldest -> newest for global cap. */
  const sseAll = new Set();

  function writeSseFrame(client, frame) {
    try {
      if (client.res.writableEnded || client.res.destroyed) {
        client.cleanup();
      } else {
        client.res.write(frame);
      }
    } catch {
      client.cleanup();
    }
  }

  function emitClubEvent(clubId, type, extra = {}) {
    const clients = sseRooms.get(clubId);
    if (!clients || clients.size === 0) return;
    const frame = `event: update\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
    for (const client of [...clients]) {
      writeSseFrame(client, frame);
    }
  }

  /** Delivers an SSE update strictly to sockets owned by `profileId` in `clubId`. */
  function emitMemberEvent(clubId, profileId, type, extra = {}) {
    const clients = sseRooms.get(clubId);
    if (!clients || clients.size === 0) return;
    const frame = `event: update\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
    for (const client of [...clients]) {
      if (client.profileId === profileId) {
        writeSseFrame(client, frame);
      }
    }
  }

  /** Sends an explicit `evicted` event before closing so browsers stop auto-reconnecting. */
  function evictStream(client) {
    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.write('event: evicted\ndata: {}\n\n');
      }
    } catch {
      // Socket already closed.
    }
    client.cleanup(true);
  }

  function closeMemberStreams(clubId, profileId) {
    const clients = sseRooms.get(clubId);
    if (!clients) return;
    for (const client of [...clients]) {
      if (client.profileId === profileId) {
        client.cleanup(true);
      }
    }
  }

  function closeClubStreams(clubId) {
    const clients = sseRooms.get(clubId);
    if (!clients) return;
    for (const client of [...clients]) {
      client.cleanup(true);
    }
    sseRooms.delete(clubId);
  }

  const closeAllStreams = async () => {
    for (const clubId of [...sseRooms.keys()]) {
      closeClubStreams(clubId);
    }
  };
  app.addHook('preClose', closeAllStreams);
  app.addHook('onClose', closeAllStreams);

  function resolveIdentity(req) {
    if (trustBlockList && proxyHeadersActive() && isTrustedProxyPeer(req, trustBlockList)) {
      const provider = singleHeader(req.headers['x-auth-provider']).trim().toLowerCase();
      const subject = cleanText(singleHeader(req.headers['x-auth-subject']), 255, 'Auth subject');
      if (PROXY_AUTH_PROVIDERS.has(provider) && subject) {
        let row = db
          .prepare('SELECT * FROM club_profiles WHERE auth_provider = ? AND auth_subject = ?')
          .get(provider, subject);
        if (!row) {
          const id = newId('prof');
          const name = cleanText(singleHeader(req.headers['x-auth-name']), 60, 'Display name') || 'Reader';
          const color = pickAvatarColor(`${provider}:${subject}`);
          const now = utcNow();
          db.prepare(`
            INSERT INTO club_profiles (id, display_name, avatar_color, auth_provider, auth_subject, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(id, name, color, provider, subject, now);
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
    if (!row || row.auth_provider !== 'local') {
      return { profile: null, proxyIdentityActive: false };
    }
    return { profile: row, proxyIdentityActive: false };
  }

  function requireProfile(req) {
    const { profile } = resolveIdentity(req);
    if (!profile) {
      // Return 403 (never 401) so missing club profile is never conflated with Folio Basic-Auth sign-out.
      throw new UserError('Create a Book Club profile first.', 403, { code: 'CLUB_PROFILE_REQUIRED' });
    }
    return profile;
  }

  function checkMembership(clubId, profileId) {
    const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId);
    if (!club) throw new UserError('Book club not found.', 404);
    const member = db
      .prepare('SELECT * FROM club_members WHERE club_id = ? AND profile_id = ?')
      .get(clubId, profileId);
    if (!member) throw new UserError('You are not a member of this book club.', 403);
    return { club, member };
  }

  function requireMember(req, clubId) {
    const profile = requireProfile(req);
    const { club, member } = checkMembership(clubId, profile.id);
    return { profile, club, member };
  }

  function requireHost(req, clubId) {
    const ctx = requireMember(req, clubId);
    if (ctx.member.role !== 'host') {
      throw new UserError('Only the club host can perform this action.', 403);
    }
    return ctx;
  }

  // ── Profile ──

  app.get('/api/clubs/profile', async (req) => {
    const { profile, proxyIdentityActive } = resolveIdentity(req);
    return {
      profile: publicProfile(profile),
      authConfig: authConfigFor(proxyIdentityActive)
    };
  });

  app.put('/api/clubs/profile', async (req, reply) => {
    const body = bodyOf(req);
    const displayName = cleanText(body.display_name, 60, 'Display name');
    if (!displayName) throw new UserError('Display name is required.', 400);

    const { profile: existing, proxyIdentityActive } = resolveIdentity(req);
    const avatarColor = sanitizeColor(body.avatar_color, existing?.avatar_color || pickAvatarColor(displayName));

    let profileId;
    let memberClubs = [];
    let borrowedClubs = [];
    let copyChanges = 0;

    if (existing) {
      profileId = existing.id;
      transaction(() => {
        db.prepare('UPDATE club_profiles SET display_name = ?, avatar_color = ? WHERE id = ?')
          .run(displayName, avatarColor, profileId);
        // Keep borrower display name in sync on copies borrowed by this member.
        borrowedClubs = db
          .prepare('SELECT DISTINCT club_id FROM club_copies WHERE borrower_profile_id = ?')
          .all(profileId)
          .map((r) => r.club_id);
        copyChanges = db.prepare('UPDATE club_copies SET borrower_name = ? WHERE borrower_profile_id = ?')
          .run(displayName, profileId).changes;
        memberClubs = db
          .prepare('SELECT club_id FROM club_members WHERE profile_id = ?')
          .all(profileId)
          .map((r) => r.club_id);
      });
    } else {
      profileId = newId('prof');
      db.prepare(`
        INSERT INTO club_profiles (id, display_name, avatar_color, auth_provider, auth_subject, created_at)
        VALUES (?, ?, ?, 'local', '', ?)
      `).run(profileId, displayName, avatarColor, utcNow());
    }

    // Broadcast profile name/color updates to every club this member belongs to.
    for (const cid of memberClubs) {
      emitClubEvent(cid, 'member');
    }
    if (copyChanges > 0) {
      for (const cid of borrowedClubs) {
        emitClubEvent(cid, 'copy');
      }
    }

    // Never mint a persistent local cookie for a reverse-proxy OAuth/OIDC session.
    if (!proxyIdentityActive) {
      setProfileCookie(req, reply, profileId, Boolean(trustProxy));
    }
    const saved = db.prepare('SELECT * FROM club_profiles WHERE id = ?').get(profileId);
    return { profile: publicProfile(saved) };
  });

  // ── Clubs List / Create / Join ──

  app.get('/api/clubs', async (req) => {
    const { profile } = resolveIdentity(req);
    if (!profile) return { profile: null, clubs: [] };
    return {
      profile: publicProfile(profile),
      clubs: listClubsForProfile(profile.id)
    };
  });

  app.post('/api/clubs', async (req, reply) => {
    const profile = requireProfile(req);
    const body = bodyOf(req);
    const name = cleanText(body.name, 80, 'Club name');
    if (!name) throw new UserError('Club name is required.', 400);
    const accentColor = sanitizeColor(body.accent_color, '#e2729b');
    const meetingAt = cleanText(body.meeting_at, 80, 'Meeting schedule');
    const checkpointLabel = cleanText(body.checkpoint_label, 120, 'Checkpoint');
    const validatedPick = body.current_pick ? validateClubPickSync(body.current_pick) : null;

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
        const inviteCode = generateInviteCode();
        db.prepare(`
          INSERT INTO clubs (id, name, accent_color, invite_code, current_pick_json, meeting_at, checkpoint_label, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          clubId,
          name,
          accentColor,
          inviteCode,
          currentPick ? JSON.stringify(currentPick) : '',
          meetingAt,
          checkpointLabel,
          profile.id,
          now
        );

        db.prepare(`
          INSERT INTO club_members (club_id, profile_id, role, reading_progress, reading_status, share_progress, last_seen_at, joined_at)
          VALUES (?, ?, 'host', 0, 'unread', 1, ?, ?)
        `).run(clubId, profile.id, now, now);

        db.prepare(`
          INSERT INTO club_threads (id, club_id, title, min_progress_pct, is_general, created_by, created_at)
          VALUES (?, ?, 'General', 0, 1, ?, ?)
        `).run(threadId, clubId, profile.id, now);
      });
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    return reply.code(201).send(buildClubDetail(clubId, profile.id));
  });

  app.post('/api/clubs/join', async (req) => {
    const profile = requireProfile(req);
    const body = bodyOf(req);
    const code = cleanText(body.invite_code, 32, 'Invite code').toUpperCase();
    if (!code) throw new UserError('Invite code is required.', 400);

    const club = db.prepare('SELECT * FROM clubs WHERE UPPER(invite_code) = ?').get(code);
    if (!club) throw new UserError('No book club matched that invite code.', 404);

    let joinedNow = false;
    transaction(() => {
      const existing = db
        .prepare('SELECT 1 FROM club_members WHERE club_id = ? AND profile_id = ?')
        .get(club.id, profile.id);
      if (!existing) {
        const now = utcNow();
        db.prepare(`
          INSERT INTO club_members (club_id, profile_id, role, reading_progress, reading_status, share_progress, last_seen_at, joined_at)
          VALUES (?, ?, 'member', 0, 'unread', 1, ?, ?)
        `).run(club.id, profile.id, now, now);
        joinedNow = true;
      }
    });

    if (joinedNow) emitClubEvent(club.id, 'member');
    return buildClubDetail(club.id, profile.id);
  });

  // ── Club Detail / Settings / Seen / Leave / Delete ──

  app.get('/api/clubs/:id', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    return buildClubDetail(club.id, profile.id);
  });

  app.patch('/api/clubs/:id', async (req) => {
    const { profile, club } = requireHost(req, req.params.id);
    const body = bodyOf(req);
    const changes = {};

    // Validate ALL synchronous fields before awaiting any cover fetch/disk write.
    if ('name' in body) {
      const name = cleanText(body.name, 80, 'Club name');
      if (!name) throw new UserError('Club name is required.', 400);
      changes.name = name;
    }
    if ('accent_color' in body) {
      changes.accent_color = sanitizeColor(body.accent_color, club.accent_color);
    }
    if ('meeting_at' in body) {
      changes.meeting_at = cleanText(body.meeting_at, 80, 'Meeting schedule');
    }
    if ('checkpoint_label' in body) {
      changes.checkpoint_label = cleanText(body.checkpoint_label, 120, 'Checkpoint');
    }
    if (body.rotate_invite === true) {
      changes.invite_code = generateInviteCode();
    }
    const hasPick = 'current_pick' in body;
    const validatedPick = hasPick ? validateClubPickSync(body.current_pick) : null;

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
        } else {
          newPick = null;
          changes.current_pick_json = '';
        }
      }

      const keys = Object.keys(changes);
      if (keys.length > 0) {
        transaction(() => {
          // Re-verify club existence and host role inside the transaction after async cover I/O.
          const { club: freshClub, member: freshMember } = checkMembership(club.id, profile.id);
          if (freshMember.role !== 'host') {
            throw new UserError('Only the club host can perform this action.', 403);
          }
          oldPick = parseClubPick(freshClub.current_pick_json);
          db.prepare(`UPDATE clubs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
            .run(...keys.map((k) => changes[k]), freshClub.id);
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
      emitClubEvent(club.id, 'club');
    }

    return buildClubSummary(club.id, profile.id);
  });

  app.post('/api/clubs/:id/seen', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    db.prepare('UPDATE club_members SET last_seen_at = ? WHERE club_id = ? AND profile_id = ?')
      .run(utcNow(), club.id, profile.id);
    return { ok: true };
  });

  app.post('/api/clubs/:id/leave', async (req) => {
    const { profile, club, member } = requireMember(req, req.params.id);
    let deleted = false;
    let promoted = false;
    let removedCopies = 0;
    let removedVotes = 0;
    let coversToCheck = [];

    transaction(() => {
      db.prepare('DELETE FROM club_members WHERE club_id = ? AND profile_id = ?').run(club.id, profile.id);
      removedCopies = db
        .prepare("DELETE FROM club_copies WHERE club_id = ? AND profile_id = ? AND status = 'available'")
        .run(club.id, profile.id).changes;
      removedVotes = db
        .prepare(`
          DELETE FROM club_poll_votes
          WHERE profile_id = ?
            AND poll_id IN (SELECT id FROM club_polls WHERE club_id = ? AND status = 'open')
        `)
        .run(profile.id, club.id).changes;

      const remaining = db
        .prepare('SELECT profile_id, role FROM club_members WHERE club_id = ? ORDER BY joined_at ASC, rowid ASC')
        .all(club.id);
      if (remaining.length === 0) {
        coversToCheck = collectClubCoverUrls(club.id);
        db.prepare('DELETE FROM clubs WHERE id = ?').run(club.id);
        deleted = true;
      } else if (member.role === 'host' && !remaining.some((m) => m.role === 'host')) {
        db.prepare("UPDATE club_members SET role = 'host' WHERE club_id = ? AND profile_id = ?")
          .run(club.id, remaining[0].profile_id);
        promoted = true;
      }
    });

    if (deleted) {
      closeClubStreams(club.id);
      for (const coverUrl of coversToCheck) dropUnusedCover(coverUrl);
    } else {
      closeMemberStreams(club.id, profile.id);
      emitClubEvent(club.id, 'member');
      if (promoted) emitClubEvent(club.id, 'club');
      if (removedCopies > 0) emitClubEvent(club.id, 'copy');
      if (removedVotes > 0) emitClubEvent(club.id, 'poll');
    }
    return { ok: true, deleted };
  });

  app.delete('/api/clubs/:id', async (req) => {
    const { club } = requireHost(req, req.params.id);
    const coversToCheck = collectClubCoverUrls(club.id);
    db.prepare('DELETE FROM clubs WHERE id = ?').run(club.id);
    closeClubStreams(club.id);
    for (const coverUrl of coversToCheck) dropUnusedCover(coverUrl);
    return { ok: true };
  });

  // ── Member Progress & Pacing Privacy ──

  app.put('/api/clubs/:id/progress', async (req) => {
    const { profile, club, member } = requireMember(req, req.params.id);
    const body = bodyOf(req);
    const changes = {};

    if ('reading_progress' in body) {
      changes.reading_progress = clampedInt(body.reading_progress, 0, 100, 'Reading progress');
    }
    if ('reading_status' in body) {
      const status = cleanText(body.reading_status, 20, 'Reading status');
      if (!READING_STATUSES.has(status)) {
        throw new UserError('Reading status must be unread, reading, or finished.', 400);
      }
      changes.reading_status = status;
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
      db.prepare(`UPDATE club_members SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE club_id = ? AND profile_id = ?`)
        .run(...keys.map((k) => changes[k]), club.id, profile.id);
      if (prevShare || nextShare) {
        emitClubEvent(club.id, 'progress');
      } else {
        // Private-to-private progress update: notify ONLY the caller's own tabs so spoiler unlocks
        // sync live without leaking private activity timing to other clubmates.
        emitMemberEvent(club.id, profile.id, 'progress');
      }
    }

    return getMemberView(club.id, profile.id, profile.id);
  });

  // ── Threads & Messages ──

  app.get('/api/clubs/:id/threads', async (req) => {
    const { club, member } = requireMember(req, req.params.id);
    return listThreads(club.id, member.reading_progress);
  });

  app.post('/api/clubs/:id/threads', async (req, reply) => {
    const { profile, club, member } = requireMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanText(body.title, 120, 'Thread title');
    if (!title) throw new UserError('Thread title is required.', 400);
    const minPct =
      body.min_progress_pct === undefined || body.min_progress_pct === null || body.min_progress_pct === ''
        ? 0
        : clampedInt(body.min_progress_pct, 0, 100, 'Minimum progress');

    const threadId = newId('thr');
    db.prepare(`
      INSERT INTO club_threads (id, club_id, title, min_progress_pct, is_general, created_by, created_at)
      VALUES (?, ?, ?, ?, 0, ?, ?)
    `).run(threadId, club.id, title, minPct, profile.id, utcNow());

    emitClubEvent(club.id, 'thread', { thread_id: threadId });
    return reply.code(201).send(getThreadView(club.id, threadId, member.reading_progress));
  });

  app.get('/api/clubs/:id/threads/:threadId/messages', async (req) => {
    const { club, member } = requireMember(req, req.params.id);
    const thread = getThreadView(club.id, req.params.threadId, member.reading_progress);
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
      messages: listMessages(club.id, thread.id),
      locked: false
    };
  });

  app.post('/api/clubs/:id/threads/:threadId/messages', async (req, reply) => {
    const { profile, club } = requireMember(req, req.params.id);
    const thread = db
      .prepare('SELECT id, club_id FROM club_threads WHERE id = ? AND club_id = ?')
      .get(req.params.threadId, club.id);
    if (!thread) throw new UserError('Thread not found.', 404);

    const body = bodyOf(req);
    const msgBody = cleanText(body.body, 4000, 'Message');
    const quoteText = cleanText(body.quote_text, 1500, 'Quote');
    const quoteChapter = cleanText(body.quote_chapter, 160, 'Chapter');
    if (!msgBody && !quoteText) {
      throw new UserError('Write a message or attach a quote.', 400);
    }

    const messageId = newId('msg');
    const now = utcNow();
    transaction(() => {
      db.prepare(`
        INSERT INTO club_messages (id, club_id, thread_id, profile_id, body, quote_text, quote_chapter, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(messageId, club.id, thread.id, profile.id, msgBody, quoteText, quoteChapter, now);

      db.prepare('UPDATE club_members SET last_seen_at = ? WHERE club_id = ? AND profile_id = ?')
        .run(now, club.id, profile.id);
    });

    emitClubEvent(club.id, 'message', { thread_id: thread.id });
    return reply.code(201).send(getMessageView(messageId));
  });

  // ── Live SSE Updates ──

  app.get('/api/clubs/:id/events', async (req, reply) => {
    const { profile, club } = requireMember(req, req.params.id);

    // Check global SSE cap BEFORE hijacking the response — never evict another user's stream.
    const existingProfileStreams = sseByProfile.get(profile.id);
    const willEvictOwn = Boolean(existingProfileStreams && existingProfileStreams.size >= maxSsePerProfile);
    if (!willEvictOwn && sseAll.size >= maxSseGlobal) {
      throw new UserError('Live updates are temporarily busy.', 503);
    }

    reply.hijack();

    // Per-profile cap: explicitly notify the oldest evicted stream so EventSource closes cleanly.
    if (existingProfileStreams) {
      while (existingProfileStreams.size >= maxSsePerProfile) {
        const oldest = existingProfileStreams.values().next().value;
        if (!oldest) break;
        evictStream(oldest);
      }
    }

    const rawRes = reply.raw;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    });
    rawRes.write(': connected\n\n');

    let closed = false;
    let room = sseRooms.get(club.id);
    if (!room) {
      room = new Set();
      sseRooms.set(club.id, room);
    }
    let profSet = sseByProfile.get(profile.id);
    if (!profSet) {
      profSet = new Set();
      sseByProfile.set(profile.id, profSet);
    }

    const client = { clubId: club.id, profileId: profile.id, res: rawRes, cleanup: null };
    const heartbeat = setInterval(() => {
      try {
        if (rawRes.writableEnded || rawRes.destroyed) client.cleanup();
        else rawRes.write(': ping\n\n');
      } catch {
        client.cleanup();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    const cleanup = (endResponse = false) => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      room.delete(client);
      if (room.size === 0) sseRooms.delete(club.id);
      profSet.delete(client);
      if (profSet.size === 0) sseByProfile.delete(profile.id);
      sseAll.delete(client);
      if (endResponse && !rawRes.writableEnded && !rawRes.destroyed) {
        try {
          rawRes.end();
        } catch {
          // Socket already closed.
        }
      }
    };
    client.cleanup = cleanup;
    room.add(client);
    profSet.add(client);
    sseAll.add(client);

    req.raw.on('close', () => cleanup(false));
    rawRes.on('close', () => cleanup(false));
    rawRes.on('error', () => cleanup(false));
  });

  // ── Polls ──

  app.get('/api/clubs/:id/polls', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    return listPolls(club.id, profile.id);
  });

  app.post('/api/clubs/:id/polls', async (req, reply) => {
    const { profile, club } = requireMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanText(body.title, 160, 'Poll title');
    if (!title) throw new UserError('Poll title is required.', 400);

    // Validate ALL options synchronously before fetching or writing ANY covers.
    let validatedOptions = [];
    if (body.options !== undefined) {
      if (!Array.isArray(body.options)) throw new UserError('Poll options must be a list.', 400);
      if (body.options.length > MAX_POLL_OPTIONS) {
        throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
      }
      validatedOptions = body.options.map((rawOpt) => validateOptionSync(rawOpt, newId('opt')));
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
        // Re-verify club existence and membership after async cover fetches.
        checkMembership(club.id, profile.id);
        db.prepare(`
          INSERT INTO club_polls (id, club_id, title, status, created_by, created_at)
          VALUES (?, ?, ?, 'open', ?, ?)
        `).run(pollId, club.id, title, profile.id, now);

        const insertOpt = db.prepare(`
          INSERT INTO club_poll_options (id, poll_id, title, author, cover_url, source_name, download_url, spine_color, nominated_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const opt of resolvedOptions) {
          insertOpt.run(
            opt.id,
            pollId,
            opt.title,
            opt.author,
            opt.cover_url,
            opt.source_name,
            opt.download_url,
            opt.spine_color,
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
    emitClubEvent(club.id, 'poll', { poll_id: pollId });
    return reply.code(201).send(buildPoll(pollRow, profile.id));
  });

  app.post('/api/clubs/:id/polls/:pollId/options', async (req, reply) => {
    const { profile, club } = requireMember(req, req.params.id);
    const prePoll = db
      .prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?')
      .get(req.params.pollId, club.id);
    if (!prePoll) throw new UserError('Poll not found.', 404);
    if (prePoll.status !== 'open') throw new UserError('This poll is already closed.', 409);

    const preCount = db
      .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ?')
      .get(prePoll.id).c;
    if (preCount >= MAX_POLL_OPTIONS) {
      throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
    }

    // Validate all synchronous option fields BEFORE fetching any cover.
    const opt = validateOptionSync(bodyOf(req), newId('opt'));
    const fetchedCovers = [];
    let freshPoll;

    try {
      const resolved = await resolveClubCoverUrl(opt.rawCoverUrl, opt.id);
      if (resolved.newlyCached) fetchedCovers.push(resolved.url);
      const coverUrl = resolved.url;

      transaction(() => {
        // Re-verify membership, poll openness, and MAX_POLL_OPTIONS inside the transaction after async I/O.
        checkMembership(club.id, profile.id);
        freshPoll = db
          .prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?')
          .get(prePoll.id, club.id);
        if (!freshPoll) throw new UserError('Poll not found.', 404);
        if (freshPoll.status !== 'open') throw new UserError('This poll is already closed.', 409);
        const countNow = db
          .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ?')
          .get(freshPoll.id).c;
        if (countNow >= MAX_POLL_OPTIONS) {
          throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
        }

        db.prepare(`
          INSERT INTO club_poll_options (id, poll_id, title, author, cover_url, source_name, download_url, spine_color, nominated_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          opt.id,
          freshPoll.id,
          opt.title,
          opt.author,
          coverUrl,
          opt.source_name,
          opt.download_url,
          opt.spine_color,
          profile.id,
          utcNow()
        );
      });
    } catch (err) {
      for (const c of fetchedCovers) dropUnusedCover(c);
      throw err;
    }

    emitClubEvent(club.id, 'poll', { poll_id: freshPoll.id });
    return reply.code(201).send(buildPoll(freshPoll, profile.id));
  });

  app.post('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    const poll = db
      .prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?')
      .get(req.params.pollId, club.id);
    if (!poll) throw new UserError('Poll not found.', 404);
    if (poll.status !== 'open') throw new UserError('This poll is already closed.', 409);

    const body = bodyOf(req);
    const optionId = body.option_id;
    if (optionId === null || optionId === '') {
      db.prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
        .run(poll.id, profile.id);
    } else {
      if (typeof optionId !== 'string') throw new UserError('option_id must be a string or null.', 400);
      transaction(() => {
        const freshPoll = db
          .prepare('SELECT status FROM club_polls WHERE id = ? AND club_id = ?')
          .get(poll.id, club.id);
        if (!freshPoll) throw new UserError('Poll not found.', 404);
        if (freshPoll.status !== 'open') throw new UserError('This poll is already closed.', 409);

        const option = db
          .prepare('SELECT id FROM club_poll_options WHERE id = ? AND poll_id = ?')
          .get(optionId, poll.id);
        if (!option) throw new UserError('Poll option not found.', 404);

        const existing = db
          .prepare('SELECT option_id FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
          .get(poll.id, profile.id);
        if (existing?.option_id === option.id) {
          db.prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
            .run(poll.id, profile.id);
        } else {
          db.prepare(`
            INSERT INTO club_poll_votes (poll_id, option_id, profile_id, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(poll_id, profile_id) DO UPDATE SET option_id = excluded.option_id, created_at = excluded.created_at
          `).run(poll.id, option.id, profile.id, utcNow());
        }
      });
    }

    emitClubEvent(club.id, 'poll', { poll_id: poll.id });
    return buildPoll(poll, profile.id);
  });

  app.delete('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    const poll = db
      .prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?')
      .get(req.params.pollId, club.id);
    if (!poll) throw new UserError('Poll not found.', 404);
    if (poll.status !== 'open') throw new UserError('This poll is already closed.', 409);

    db.prepare('DELETE FROM club_poll_votes WHERE poll_id = ? AND profile_id = ?')
      .run(poll.id, profile.id);

    emitClubEvent(club.id, 'poll', { poll_id: poll.id });
    return buildPoll(poll, profile.id);
  });

  app.post('/api/clubs/:id/polls/:pollId/promote', async (req) => {
    const { profile, club } = requireHost(req, req.params.id);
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
      winner = db.prepare(`
        SELECT o.*, (SELECT COUNT(*) FROM club_poll_votes v WHERE v.option_id = o.id) AS vote_count
        FROM club_poll_options o
        WHERE o.poll_id = ?
        ORDER BY vote_count DESC, o.created_at ASC, o.rowid ASC
        LIMIT 1
      `).get(poll.id);
      if (!winner) throw new UserError('Add at least one book option before picking a winner.', 400);
    }

    const oldPick = parseClubPick(club.current_pick_json);
    const defaults = pickSpineColors(winner.title);
    const pick = {
      title: winner.title,
      author: winner.author || '',
      cover_url: sanitizeLocalCoverUrl(winner.cover_url),
      spine_color: sanitizeColor(winner.spine_color, defaults.spineColor),
      spine_dark: defaults.spineDark,
      ...(winner.download_url ? { download_url: sanitizeDownloadUrl(winner.download_url) } : {}),
      ...(winner.source_name ? { source_name: winner.source_name } : {})
    };

    transaction(() => {
      db.prepare('UPDATE clubs SET current_pick_json = ? WHERE id = ?').run(JSON.stringify(pick), club.id);
      db.prepare("UPDATE club_polls SET status = 'closed' WHERE id = ?").run(poll.id);
    });

    if (oldPick?.cover_url && oldPick.cover_url !== pick.cover_url) {
      dropUnusedCover(oldPick.cover_url);
    }

    const updatedPoll = db.prepare('SELECT * FROM club_polls WHERE id = ?').get(poll.id);
    emitClubEvent(club.id, 'club');
    emitClubEvent(club.id, 'poll', { poll_id: poll.id });
    return {
      club: buildClubSummary(club.id, profile.id),
      poll: buildPoll(updatedPoll, profile.id)
    };
  });

  // ── Shared Lending Copies ──

  app.get('/api/clubs/:id/copies', async (req) => {
    const { profile, club } = requireMember(req, req.params.id);
    return listCopies(club.id, profile.id);
  });

  app.post('/api/clubs/:id/copies', async (req, reply) => {
    const { profile, club } = requireMember(req, req.params.id);
    const body = bodyOf(req);
    const title = cleanText(body.title, 300, 'Book title');
    if (!title) throw new UserError('Book title is required.', 400);
    const author = cleanText(body.author, 200, 'Author');
    const conditionNote = cleanText(body.condition_note, 400, 'Condition note');
    const bookId =
      body.book_id === undefined || body.book_id === null || body.book_id === ''
        ? null
        : cleanText(body.book_id, 64, 'Book ID');

    const copyId = newId('copy');
    db.prepare(`
      INSERT INTO club_copies (id, club_id, profile_id, book_id, title, author, condition_note, status, borrower_name, borrower_profile_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'available', '', '', ?)
    `).run(copyId, club.id, profile.id, bookId, title, author, conditionNote, utcNow());

    emitClubEvent(club.id, 'copy', { copy_id: copyId });
    return reply.code(201).send(getCopyView(copyId, profile.id));
  });

  app.patch('/api/clubs/:id/copies/:copyId', async (req) => {
    const { profile, club, member } = requireMember(req, req.params.id);
    const copy = db
      .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
      .get(req.params.copyId, club.id);
    if (!copy) throw new UserError('Shared copy not found.', 404);

    const body = bodyOf(req);
    const isOwner = copy.profile_id === profile.id;
    const isHost = member.role === 'host';
    const isOwnerOrHost = isOwner || isHost;
    // Authorize borrower return strictly by immutable borrower_profile_id (never mutable display_name).
    const isCurrentBorrower =
      copy.status === 'lent' &&
      Boolean(copy.borrower_profile_id) &&
      copy.borrower_profile_id === profile.id;

    const changes = {};

    if ('condition_note' in body) {
      if (!isOwnerOrHost) {
        throw new UserError('Only the owner or club host can edit condition notes.', 403);
      }
      changes.condition_note = cleanText(body.condition_note, 400, 'Condition note');
    }

    if ('status' in body) {
      const nextStatus = cleanText(body.status, 20, 'Status');
      if (nextStatus !== 'available' && nextStatus !== 'lent') {
        throw new UserError('Status must be available or lent.', 400);
      }
      if (nextStatus === 'lent') {
        if (copy.status === 'lent' && !isOwnerOrHost) {
          throw new UserError('This copy is already lent out.', 409);
        }
        changes.status = 'lent';
        const requestedBorrower = 'borrower_name' in body ? cleanText(body.borrower_name, 80, 'Borrower') : '';
        if (isOwnerOrHost && requestedBorrower) {
          changes.borrower_name = requestedBorrower;
          changes.borrower_profile_id = '';
        } else {
          changes.borrower_name = profile.display_name;
          changes.borrower_profile_id = profile.id;
        }
      } else {
        // Returning a lent copy: allowed by owner, host, or current borrower (by profile_id).
        if (copy.status === 'lent' && !isOwnerOrHost && !isCurrentBorrower) {
          throw new UserError('Only the owner, host, or current borrower can mark this copy returned.', 403);
        }
        changes.status = 'available';
        changes.borrower_name = '';
        changes.borrower_profile_id = '';
      }
    } else if ('borrower_name' in body) {
      if (!isOwnerOrHost) {
        throw new UserError('Only the owner or club host can change borrower details.', 403);
      }
      const nextBorrower = cleanText(body.borrower_name, 80, 'Borrower');
      if (copy.status !== 'lent' && nextBorrower !== '') {
        throw new UserError('Mark this copy as lent before setting a borrower name.', 409);
      }
      changes.borrower_name = nextBorrower;
      if (nextBorrower !== copy.borrower_name) {
        changes.borrower_profile_id = '';
      }
    }

    const keys = Object.keys(changes);
    if (keys.length > 0) {
      db.prepare(`UPDATE club_copies SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map((k) => changes[k]), copy.id);
      emitClubEvent(club.id, 'copy', { copy_id: copy.id });
    }

    return getCopyView(copy.id, profile.id);
  });

  app.delete('/api/clubs/:id/copies/:copyId', async (req) => {
    const { profile, club, member } = requireMember(req, req.params.id);
    const copy = db
      .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
      .get(req.params.copyId, club.id);
    if (!copy) throw new UserError('Shared copy not found.', 404);
    if (copy.profile_id !== profile.id && member.role !== 'host') {
      throw new UserError('Only the owner or club host can remove this copy.', 403);
    }
    db.prepare('DELETE FROM club_copies WHERE id = ?').run(copy.id);
    emitClubEvent(club.id, 'copy', { copy_id: copy.id });
    return { ok: true };
  });
}
