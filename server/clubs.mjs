// Book Clubs Hub REST API + per-club spoiler-safe SSE event bus.
//
// Security invariants:
//   * Every /api/clubs/:id* route enforces membership via requireMember() and
//     returns 404 (never 403) to non-members — zero cross-club IDOR and zero
//     club-existence oracle.
//   * Owner-only mutations check member.role === 'owner' after membership (403).
//   * All nested resources (:threadId, :pollId, :copyId, option_id) are scoped
//     with AND club_id = ? (and poll_id = ?) so cross-club IDs return 404.
//   * Spoiler gating is enforced server-side on both REST reads and SSE pushes:
//     behind readers receive redacted empty body/quote fields unless they are
//     the message author.
//   * All SQL queries are parameterized; cover URLs reject non-http(s)/non-local
//     schemes such as javascript: and data:.

import crypto from 'node:crypto';
import { clubCorsHeaders, failureKey, matchedAllowedOrigin, originMatchesRequest } from './auth.mjs';
import { db, newId, transaction } from './db.mjs';
import { UserError } from './errors.mjs';
import { LOCAL_COVER } from './library.mjs';

const ILLEGAL_TEXT_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (power of 2 -> unbiased)
const INVITE_LEN = 8;

const MEMBER_STATUSES = new Set(['reading', 'finished', 'paused']);
const THREAD_KINDS = new Set(['discussion', 'checkpoint', 'general']);
const COPY_FORMATS = new Set(['hardcover', 'paperback', 'audiobook', 'ebook', 'other']);
const COPY_STATUSES = new Set(['available', 'requested', 'lent', 'unavailable']);

const MAX_CLUBS_PER_PROFILE = 50;
const MAX_THREADS_PER_CLUB = 200;
const MAX_MESSAGES_PER_THREAD = 10_000;
const MAX_POLLS_PER_CLUB = 200;
const MAX_INITIAL_POLL_OPTIONS = 20;
const MAX_POLL_OPTIONS = 30;
const MAX_COPIES_PER_CLUB = 500;
const MAX_SSE_PER_PROFILE = 10;
const MAX_SSE_PER_IP = 20;
const MAX_SSE_PER_CLUB = 100;
const MAX_SSE_GLOBAL = 500;
const MAX_SSE_BUFFERED_BYTES = 256 * 1024;
const SSE_HEARTBEAT_MS = 25_000;

// ── Input helpers ──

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

function cleanProgressPct(value, label = 'Progress') {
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

function cleanCoverUrl(value) {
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

function generateInviteCode() {
  const bytes = crypto.randomBytes(INVITE_LEN);
  let out = '';
  for (let i = 0; i < INVITE_LEN; i++) {
    out += INVITE_ALPHABET[bytes[i] & 31];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function normalizeInviteCode(raw) {
  return String(raw ?? '').replace(/[\s-]+/g, '').toUpperCase();
}

function isInviteCollision(err) {
  const msg = String(err?.message || '');
  return err?.errcode === 2067 || /UNIQUE constraint failed:\s*clubs\.invite_code/i.test(msg);
}

function validatePollOption(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Each poll option must be a JSON object.', 400);
  }
  const title = cleanText(raw.title, 300, 'Option title');
  if (!title) throw new UserError('Option title is required.', 400);
  return {
    title,
    author: cleanText(raw.author, 200, 'Option author'),
    cover_url: cleanCoverUrl(pick(raw, 'cover_url', 'coverUrl')),
    isbn: cleanIsbn(raw.isbn),
    pitch: cleanText(raw.pitch, 500, 'Pitch', { multiline: true })
  };
}

// ── Membership & hydration helpers ──

function requireMember(clubId, profileId) {
  const member = db
    .prepare(
      'SELECT club_id, profile_id, role, progress_pct, current_chapter, status, joined_at, updated_at FROM club_members WHERE club_id = ? AND profile_id = ?'
    )
    .get(clubId, profileId);
  if (!member) throw new UserError('Club not found.', 404);
  return member;
}

function requireOwner(clubId, profileId) {
  const member = requireMember(clubId, profileId);
  if (member.role !== 'owner') {
    throw new UserError('Only a club owner can perform this action.', 403);
  }
  return member;
}

function listClubMembers(clubId) {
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
      ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, m.rowid ASC
    `
    )
    .all(clubId);
}

function hydrateMember(clubId, profileId) {
  return db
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
}

function buildCurrentPick(club) {
  if (!club.current_book_title) return null;
  return {
    id: `pick-${club.id}`,
    title: club.current_book_title,
    author: club.current_book_author || '',
    cover_url: club.current_book_cover_url || '',
    isbn: club.current_book_isbn || '',
    checkpoint_label: club.pace_label || ''
  };
}

function hydrateClubRow(club, profileId) {
  const members = listClubMembers(club.id);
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
    current_pick: buildCurrentPick(club),
    created_by: club.created_by,
    created_at: club.created_at,
    updated_at: club.updated_at,
    member_count: members.length,
    my_role: me?.role ?? 'member',
    my_progress_pct: me?.progress_pct ?? 0,
    members
  };
}

function hydrateClub(clubId, profileId) {
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId);
  if (!club) throw new UserError('Club not found.', 404);
  return hydrateClubRow(club, profileId);
}

function broadcastClubPayload(club) {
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
    current_pick: buildCurrentPick(club),
    created_by: club.created_by,
    created_at: club.created_at,
    updated_at: club.updated_at,
    member_count: club.member_count
  };
}

function formatMessageForViewer(msg, threadMinProgressPct, viewerProfileId, viewerProgressPct) {
  const effectiveMin = Math.max(Number(threadMinProgressPct) || 0, Number(msg.min_progress_pct) || 0);
  const spoilerHidden = viewerProgressPct < effectiveMin && msg.author_id !== viewerProfileId;
  return {
    id: msg.id,
    club_id: msg.club_id,
    thread_id: msg.thread_id,
    author_id: msg.author_id,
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

function hydratePollRow(poll, viewerProfileId) {
  const options = db
    .prepare(
      `
      SELECT o.id, o.title, o.author, o.cover_url,
        (SELECT json_group_array(v.profile_id ORDER BY v.profile_id)
         FROM club_poll_votes v WHERE v.poll_id = o.poll_id AND v.option_id = o.id) AS voter_ids
      FROM club_poll_options o
      WHERE o.poll_id = ? AND o.club_id = ?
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
  // SQLite datetime('now') stores UTC without an explicit offset.
  const createdAt = poll.created_at.includes('T') ? poll.created_at : poll.created_at + 'Z';
  return {
    id: poll.id,
    club_id: poll.club_id,
    title: poll.title,
    status: closed ? 'closed' : 'open',
    is_closed: closed,
    my_vote_option_id: options.find((o) => o.voted_by_me)?.id ?? null,
    created_at: new Date(createdAt).toISOString(),
    closes_at: poll.closes_at ? new Date(poll.closes_at).toISOString() : null,
    options
  };
}

function listPolls(clubId, profileId, limit) {
  const polls = db
    .prepare('SELECT * FROM club_polls WHERE club_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(clubId, limit);
  return polls.map((poll) => hydratePollRow(poll, profileId));
}

function hydratePoll(pollId, clubId, viewerProfileId) {
  const poll = db.prepare('SELECT * FROM club_polls WHERE id = ? AND club_id = ?').get(pollId, clubId);
  if (!poll) throw new UserError('Poll not found.', 404);
  return hydratePollRow(poll, viewerProfileId);
}

function hydrateCopy(copyId, clubId) {
  return db
    .prepare(
      `
      SELECT
        c.*,
        po.display_name AS owner_name,
        COALESCE(pb.display_name, '') AS borrower_name
      FROM club_copies c
      JOIN club_profiles po ON po.id = c.owner_id
      LEFT JOIN club_profiles pb ON pb.id = c.borrower_id AND c.borrower_id <> ''
      WHERE c.id = ? AND c.club_id = ?
    `
    )
    .get(copyId, clubId);
}

// ── Route registration + per-app SSE bus ──

export function registerClubRoutes(app, clubsAuth, options = {}) {
  const allowedOrigins = options.allowedOrigins instanceof Set ? options.allowedOrigins : new Set();
  const trustProxy = Boolean(options.trustProxy);

  // Per-Fastify-instance SSE registries so tests / multiple apps stay isolated.
  const allStreams = new Set();
  const streamsByClub = new Map(); // clubId -> Set<entry>
  const streamsByProfile = new Map(); // profileId -> Set<entry>
  const streamsByIp = new Map(); // failureKey(ip) -> Set<entry>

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

    const profileSet = streamsByProfile.get(entry.profileId);
    if (profileSet) {
      profileSet.delete(entry);
      if (profileSet.size === 0) streamsByProfile.delete(entry.profileId);
    }

    const ipSet = streamsByIp.get(entry.ipKey);
    if (ipSet) {
      ipSet.delete(entry);
      if (ipSet.size === 0) streamsByIp.delete(entry.ipKey);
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

  function isStreamSessionValid(entry) {
    if (typeof entry.sessionExp === 'number' && Math.floor(Date.now() / 1000) >= entry.sessionExp) {
      return false;
    }
    if (entry.sessionId && typeof clubsAuth.isSessionActive === 'function') {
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
    if (bufferedBytes(entry) + chunkBytes > MAX_SSE_BUFFERED_BYTES) {
      closeStream(entry, { destroySocket: true });
      return;
    }
    try {
      entry.resRaw.write(chunk);
      if (bufferedBytes(entry) > MAX_SSE_BUFFERED_BYTES) {
        closeStream(entry, { destroySocket: true });
      }
    } catch {
      closeStream(entry, { destroySocket: true });
    }
  }

  function eventFrame(clubId, type, extra = {}) {
    return `event: ${type}\ndata: ${JSON.stringify({ type, club_id: clubId, ...extra })}\n\n`;
  }

  function emitClubEvent(clubId, eventName, payload) {
    const subs = streamsByClub.get(clubId);
    if (!subs || subs.size === 0) return;
    const chunk = eventFrame(clubId, eventName, payload);
    for (const entry of [...subs]) {
      if (!isStreamSessionValid(entry)) {
        closeStream(entry, { destroySocket: true });
        continue;
      }
      safeWrite(entry, chunk);
    }
  }

  function emitPollUpdate(clubId, pollId) {
    if (!streamsByClub.has(clubId)) return;
    emitClubEvent(clubId, 'poll_updated', { poll_id: pollId, ...hydratePoll(pollId, clubId, null) });
  }

  function emitSpoilerSafeMessage(clubId, threadMinProgressPct, fullMessage) {
    const subs = streamsByClub.get(clubId);
    if (!subs || subs.size === 0) return;
    const memberProgressStmt = db.prepare('SELECT progress_pct FROM club_members WHERE club_id = ? AND profile_id = ?');
    for (const entry of [...subs]) {
      if (!isStreamSessionValid(entry)) {
        closeStream(entry, { destroySocket: true });
        continue;
      }
      const current = memberProgressStmt.get(clubId, entry.profileId);
      if (!current) {
        closeStream(entry, { destroySocket: true });
        continue;
      }
      const view = formatMessageForViewer(fullMessage, threadMinProgressPct, entry.profileId, current.progress_pct);
      safeWrite(entry, eventFrame(clubId, 'message_created', view));
    }
  }

  function closeStreamsForMember(clubId, profileId) {
    const subs = streamsByClub.get(clubId);
    if (!subs) return;
    for (const entry of [...subs]) {
      if (entry.profileId === profileId) closeStream(entry, { destroySocket: true });
    }
  }

  function closeStreamsForSession(sessionId) {
    if (!sessionId) return;
    for (const entry of [...allStreams]) {
      if (entry.sessionId === sessionId) closeStream(entry, { destroySocket: true });
    }
  }

  function closeStreamsForClub(clubId) {
    const subs = streamsByClub.get(clubId);
    if (!subs) return;
    for (const entry of [...subs]) {
      closeStream(entry, { destroySocket: true });
    }
  }

  const unsubscribeSessionRevoked =
    typeof clubsAuth.onSessionRevoked === 'function'
      ? clubsAuth.onSessionRevoked(({ sid }) => closeStreamsForSession(sid))
      : () => {};

  let closing = false;
  function closeAllStreams() {
    closing = true;
    for (const entry of [...allStreams]) {
      closeStream(entry, { destroySocket: true });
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

  // ── Clubs CRUD & membership ──

  app.get('/api/clubs', async (req) => {
    const profile = clubsAuth.requireProfile(req);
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
    return clubs.map((club) => hydrateClubRow(club, profile.id));
  });

  app.get('/api/clubs/:id', async (req) => {
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    return {
      ...hydrateClub(req.params.id, profile.id),
      polls: listPolls(req.params.id, profile.id, MAX_POLLS_PER_CLUB)
    };
  });

  app.post('/api/clubs', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    const body = bodyOf(req);
    const name = cleanText(body.name, 100, 'Club name');
    if (!name) throw new UserError('Club name is required.', 400);
    const description = cleanText(body.description, 1000, 'Description', { multiline: true });
    const currentBookTitle = cleanText(pick(body, 'current_book_title', 'currentBookTitle'), 300, 'Current book title');
    const currentBookAuthor = cleanText(pick(body, 'current_book_author', 'currentBookAuthor'), 200, 'Current book author');
    const currentBookCoverUrl = cleanCoverUrl(pick(body, 'current_book_cover_url', 'currentBookCoverUrl'));
    const currentBookIsbn = cleanIsbn(pick(body, 'current_book_isbn', 'currentBookIsbn'));
    const paceLabel = cleanText(pick(body, 'pace_label', 'paceLabel'), 120, 'Pace label');

    const clubCount = db
      .prepare('SELECT COUNT(*) AS c FROM club_members WHERE profile_id = ?')
      .get(profile.id).c;
    if (clubCount >= MAX_CLUBS_PER_PROFILE) {
      throw new UserError(`A profile can belong to at most ${MAX_CLUBS_PER_PROFILE} clubs.`, 400);
    }

    const clubId = newId('club');
    for (let attempt = 0; ; attempt++) {
      const inviteCode = generateInviteCode();
      try {
        transaction(() => {
          db.prepare(
            `
            INSERT INTO clubs (
              id, name, description, invite_code,
              current_book_title, current_book_author, current_book_cover_url, current_book_isbn,
              pace_label, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            paceLabel,
            profile.id
          );
          db.prepare(
            "INSERT INTO club_members (club_id, profile_id, role, progress_pct, current_chapter, status) VALUES (?, ?, 'owner', 0, '', 'reading')"
          ).run(clubId, profile.id);
        });
        break;
      } catch (err) {
        if (isInviteCollision(err) && attempt < 7) continue;
        throw err;
      }
    }

    reply.code(201);
    return hydrateClub(clubId, profile.id);
  });

  app.post('/api/clubs/join', async (req) => {
    clubsAuth.checkRateLimit(req, 'join');
    const profile = clubsAuth.requireProfile(req);
    const body = bodyOf(req);
    const rawCode = cleanText(pick(body, 'invite_code', 'inviteCode'), 64, 'Invite code');
    const stripped = normalizeInviteCode(rawCode);
    if (!stripped) throw new UserError('Invite code is required.', 400);
    if (stripped.length !== INVITE_LEN || !/^[A-Z2-9]+$/.test(stripped)) {
      throw new UserError('Invalid invite code.', 404);
    }

    const formatted = `${stripped.slice(0, 4)}-${stripped.slice(4)}`;
    // Direct UNIQUE index lookup on canonical XXXX-XXXX code (never full-table SCAN).
    const club = db.prepare('SELECT id FROM clubs WHERE invite_code = ?').get(formatted);
    if (!club) throw new UserError('Invalid invite code.', 404);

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
          "INSERT OR IGNORE INTO club_members (club_id, profile_id, role, progress_pct, current_chapter, status) VALUES (?, ?, 'member', 0, '', 'reading')"
        )
        .run(club.id, profile.id);
      return res.changes > 0;
    });

    if (newlyJoined) {
      const joinedMember = hydrateMember(club.id, profile.id);
      emitClubEvent(club.id, 'member_updated', joinedMember);
    }

    return hydrateClub(club.id, profile.id);
  });

  app.patch('/api/clubs/:id', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireOwner(req.params.id, profile.id);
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
      changes.current_book_cover_url = cleanCoverUrl(pick(body, 'current_book_cover_url', 'currentBookCoverUrl'));
    }
    if (hasKey(body, 'current_book_isbn', 'currentBookIsbn')) {
      changes.current_book_isbn = cleanIsbn(pick(body, 'current_book_isbn', 'currentBookIsbn'));
    }
    if (hasKey(body, 'pace_label', 'paceLabel')) {
      changes.pace_label = cleanText(pick(body, 'pace_label', 'paceLabel'), 120, 'Pace label');
    }

    const rotateCode = pick(body, 'rotate_invite_code', 'rotateInviteCode') === true;

    const existing = db.prepare('SELECT invite_code FROM clubs WHERE id = ?').get(req.params.id);
    if (!existing) throw new UserError('Club not found.', 404);

    let changed = false;
    for (let attempt = 0; ; attempt++) {
      if (rotateCode) {
        let nextCode = generateInviteCode();
        if (nextCode === existing.invite_code) nextCode = generateInviteCode();
        changes.invite_code = nextCode;
      }

      const keys = Object.keys(changes);
      if (keys.length === 0) break;

      try {
        transaction(() => {
          const setClause = [...keys.map((k) => `${k} = ?`), "updated_at = datetime('now')"].join(', ');
          db.prepare(`UPDATE clubs SET ${setClause} WHERE id = ?`).run(
            ...keys.map((k) => changes[k]),
            req.params.id
          );
        });
        changed = true;
        break;
      } catch (err) {
        if (rotateCode && isInviteCollision(err) && attempt < 7) continue;
        throw err;
      }
    }

    const updated = hydrateClub(req.params.id, profile.id);
    if (changed) {
      const payload = broadcastClubPayload(updated);
      if (Object.keys(changes).some((key) => key.startsWith('current_book_'))) {
        emitClubEvent(req.params.id, 'pick_updated', payload);
      }
      emitClubEvent(req.params.id, 'club_updated', payload);
    }
    return updated;
  });

  app.delete('/api/clubs/:id/membership', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);

    const outcome = transaction(() => {
      const deleted = db
        .prepare('DELETE FROM club_members WHERE club_id = ? AND profile_id = ?')
        .run(req.params.id, profile.id);
      if (deleted.changes === 0) throw new UserError('Club not found.', 404);

      const remaining = db
        .prepare('SELECT COUNT(*) AS c FROM club_members WHERE club_id = ?')
        .get(req.params.id).c;
      if (remaining === 0) {
        db.prepare('DELETE FROM clubs WHERE id = ?').run(req.params.id);
        return { clubDeleted: true, promotedOwnerId: null, affectedCopyIds: [], affectedPollIds: [] };
      }

      const ownersRemaining = db
        .prepare("SELECT COUNT(*) AS c FROM club_members WHERE club_id = ? AND role = 'owner'")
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
          "UPDATE club_copies SET status = 'available', borrower_id = '', due_date = '', updated_at = datetime('now') WHERE club_id = ? AND borrower_id = ? AND status = 'requested'"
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
          "UPDATE club_copies SET status = 'unavailable', borrower_id = '', due_date = '', updated_at = datetime('now') WHERE club_id = ? AND owner_id = ? AND status IN ('available', 'requested')"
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
    } else {
      closeStreamsForMember(req.params.id, profile.id);
      emitClubEvent(req.params.id, 'member_updated', {
        club_id: req.params.id,
        profile_id: profile.id,
        promoted_owner_id: outcome.promotedOwnerId
      });
      for (const copyId of outcome.affectedCopyIds) {
        const copy = hydrateCopy(copyId, req.params.id);
        if (copy) emitClubEvent(req.params.id, 'copy_updated', copy);
      }
      for (const pollId of outcome.affectedPollIds) {
        emitPollUpdate(req.params.id, pollId);
      }
    }

    return { ok: true, club_deleted: outcome.clubDeleted };
  });

  // ── Reading progress ──

  app.put('/api/clubs/:id/progress', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    const body = bodyOf(req);
    const changes = {};

    if (hasKey(body, 'progress_pct', 'progressPct')) {
      changes.progress_pct = cleanProgressPct(pick(body, 'progress_pct', 'progressPct'), 'progress_pct');
    }
    if (hasKey(body, 'current_chapter', 'currentChapter')) {
      changes.current_chapter = cleanText(pick(body, 'current_chapter', 'currentChapter'), 120, 'Current chapter');
    }
    if ('status' in body) {
      const status = cleanText(body.status, 20, 'Status');
      if (!MEMBER_STATUSES.has(status)) {
        throw new UserError('Status must be reading, finished, or paused.', 400);
      }
      changes.status = status;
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

    const updated = hydrateMember(req.params.id, profile.id);
    emitClubEvent(req.params.id, 'member_updated', updated);
    return updated;
  });

  // ── Threads & spoiler-gated messages ──

  app.get('/api/clubs/:id/threads', async (req) => {
    const profile = clubsAuth.requireProfile(req);
    const member = requireMember(req.params.id, profile.id);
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
  });

  app.post('/api/clubs/:id/threads', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    const member = requireMember(req.params.id, profile.id);
    const body = bodyOf(req);

    const title = cleanText(body.title, 140, 'Thread title');
    if (!title) throw new UserError('Thread title is required.', 400);

    const kind = 'kind' in body && body.kind !== undefined && body.kind !== null && body.kind !== ''
      ? cleanText(body.kind, 32, 'Thread kind')
      : 'discussion';
    if (!THREAD_KINDS.has(kind)) {
      throw new UserError('Thread kind must be discussion, checkpoint, or general.', 400);
    }

    const minProgressPct = hasKey(body, 'min_progress_pct', 'minProgressPct')
      ? cleanProgressPct(pick(body, 'min_progress_pct', 'minProgressPct'), 'min_progress_pct')
      : 0;

    const threadCount = db
      .prepare('SELECT COUNT(*) AS c FROM club_threads WHERE club_id = ?')
      .get(req.params.id).c;
    if (threadCount >= MAX_THREADS_PER_CLUB) {
      throw new UserError(`A club can have at most ${MAX_THREADS_PER_CLUB} threads.`, 400);
    }

    const id = newId('thr');
    db.prepare(
      'INSERT INTO club_threads (id, club_id, title, kind, min_progress_pct, created_by) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, req.params.id, title, kind, minProgressPct, profile.id);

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

    emitClubEvent(req.params.id, 'thread_created', baseThread);

    reply.code(201);
    return {
      ...baseThread,
      locked: member.progress_pct < created.min_progress_pct
    };
  });

  app.get('/api/clubs/:id/threads/:threadId/messages', async (req) => {
    const profile = clubsAuth.requireProfile(req);
    const member = requireMember(req.params.id, profile.id);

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
            m.author_id,
            p.display_name AS author_name,
            p.avatar_color AS author_avatar_color,
            m.body,
            m.min_progress_pct,
            m.quote_text,
            m.quote_chapter,
            m.created_at,
            m.rowid AS _rowid
          FROM club_messages m
          JOIN club_profiles p ON p.id = m.author_id
          WHERE m.thread_id = ? AND m.club_id = ?
          ORDER BY m.created_at DESC, m.rowid DESC
          LIMIT ?
        )
        ORDER BY created_at ASC, _rowid ASC
      `
      )
      .all(thread.id, req.params.id, limit);

    return rows.map((msg) => formatMessageForViewer(msg, thread.min_progress_pct, profile.id, member.progress_pct));
  });

  app.post('/api/clubs/:id/threads/:threadId/messages', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    const member = requireMember(req.params.id, profile.id);

    const thread = db
      .prepare('SELECT id, club_id, min_progress_pct FROM club_threads WHERE id = ? AND club_id = ?')
      .get(req.params.threadId, req.params.id);
    if (!thread) throw new UserError('Thread not found.', 404);

    const body = bodyOf(req);
    const msgBody = cleanText(body.body, 4000, 'Message body', { multiline: true });
    if (!msgBody) throw new UserError('Message body is required.', 400);

    const minProgressPct = hasKey(body, 'min_progress_pct', 'minProgressPct')
      ? cleanProgressPct(pick(body, 'min_progress_pct', 'minProgressPct'), 'min_progress_pct')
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
    transaction(() => {
      db.prepare(
        `
        INSERT INTO club_messages (
          id, club_id, thread_id, author_id, body, min_progress_pct, quote_text, quote_chapter
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(msgId, req.params.id, thread.id, profile.id, msgBody, minProgressPct, quoteText, quoteChapter);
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
      .get(msgId);

    emitSpoilerSafeMessage(req.params.id, thread.min_progress_pct, fullMsg);

    reply.code(201);
    return formatMessageForViewer(fullMsg, thread.min_progress_pct, profile.id, member.progress_pct);
  });

  // ── Live SSE event stream ──

  app.get('/api/clubs/:id/events', async (req, reply) => {
    // Reject browser navigations and unauthorized cross-site / same-site SSE requests
    // before membership lookup to prevent same-site XS-Leaks and SSE slot exhaustion.
    if (isForbiddenSseBrowserRequest(req, allowedOrigins, { trustProxy })) {
      throw new UserError('Folio refused this event stream request from another origin.', 403);
    }

    const { profile, session } =
      typeof clubsAuth.requireSession === 'function'
        ? clubsAuth.requireSession(req)
        : { profile: clubsAuth.requireProfile(req), session: null };
    requireMember(req.params.id, profile.id);
    if (closing) {
      throw new UserError('Server is shutting down.', 503);
    }

    const ipKey = failureKey(req.ip);
    const clubSet = streamsByClub.get(req.params.id);
    const profileSet = streamsByProfile.get(profile.id);
    const ipSet = streamsByIp.get(ipKey);
    if (
      allStreams.size >= MAX_SSE_GLOBAL ||
      (clubSet && clubSet.size >= MAX_SSE_PER_CLUB) ||
      (profileSet && profileSet.size >= MAX_SSE_PER_PROFILE) ||
      (ipSet && ipSet.size >= MAX_SSE_PER_IP)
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
    if (!streamsByProfile.has(entry.profileId)) streamsByProfile.set(entry.profileId, new Set());
    streamsByProfile.get(entry.profileId).add(entry);
    if (!streamsByIp.has(entry.ipKey)) streamsByIp.set(entry.ipKey, new Set());
    streamsByIp.get(entry.ipKey).add(entry);

    req.raw.on('close', entry.onDisconnect);
    req.raw.on('aborted', entry.onDisconnect);
    reply.raw.on('close', entry.onDisconnect);
    reply.raw.on('error', entry.onDisconnect);

    entry.heartbeat = setInterval(() => {
      if (!isStreamSessionValid(entry)) {
        closeStream(entry, { destroySocket: true });
        return;
      }
      safeWrite(entry, ': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    entry.heartbeat.unref();

    safeWrite(entry, eventFrame(req.params.id, 'ready', { profile_id: profile.id }));
  });

  // ── Polls, nominations, voting & promotion ──

  app.get('/api/clubs/:id/polls', async (req) => {
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    const limit = cleanLimit(req.query?.limit, 50, 1, 100);
    return listPolls(req.params.id, profile.id, limit);
  });

  app.post('/api/clubs/:id/polls', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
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
      initialOptions = body.options.map(validatePollOption);
    }

    const pollId = newId('poll');
    transaction(() => {
      db.prepare(
        "INSERT INTO club_polls (id, club_id, title, status, created_by, closes_at) VALUES (?, ?, ?, 'open', ?, ?)"
      ).run(pollId, req.params.id, title, profile.id, closesAt);
      const insertOpt = db.prepare(
        `
        INSERT INTO club_poll_options (
          id, poll_id, club_id, title, author, cover_url, isbn, pitch, proposed_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          profile.id
        );
      }
    });

    const created = hydratePoll(pollId, req.params.id, profile.id);
    emitPollUpdate(req.params.id, pollId);

    reply.code(201);
    return created;
  });

  app.post('/api/clubs/:id/polls/:pollId/options', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    const body = bodyOf(req);
    const opt = validatePollOption(body);

    transaction(() => {
      const poll = db
        .prepare('SELECT id, status, closes_at FROM club_polls WHERE id = ? AND club_id = ?')
        .get(req.params.pollId, req.params.id);
      if (!poll) throw new UserError('Poll not found.', 404);
      if (isPollClosed(poll)) {
        throw new UserError('This poll is no longer open for options.', 409);
      }
      const existingCount = db
        .prepare('SELECT COUNT(*) AS c FROM club_poll_options WHERE poll_id = ? AND club_id = ?')
        .get(poll.id, req.params.id).c;
      if (existingCount >= MAX_POLL_OPTIONS) {
        throw new UserError(`A poll can have at most ${MAX_POLL_OPTIONS} options.`, 400);
      }
      db.prepare(
        `
        INSERT INTO club_poll_options (
          id, poll_id, club_id, title, author, cover_url, isbn, pitch, proposed_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        profile.id
      );
      db.prepare("UPDATE club_polls SET updated_at = datetime('now') WHERE id = ?").run(poll.id);
    });

    const poll = hydratePoll(req.params.pollId, req.params.id, profile.id);
    emitPollUpdate(req.params.id, req.params.pollId);

    reply.code(201);
    return poll;
  });

  function clearPollVote(clubId, pollId, profileId) {
    const changed = transaction(() => {
      const poll = db
        .prepare('SELECT id, status, closes_at FROM club_polls WHERE id = ? AND club_id = ?')
        .get(pollId, clubId);
      if (!poll) throw new UserError('Poll not found.', 404);
      if (isPollClosed(poll)) {
        throw new UserError('This poll is no longer open for voting.', 409);
      }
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
    return hydratePoll(pollId, clubId, profileId);
  }

  app.post('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    const body = bodyOf(req);
    if (!hasKey(body, 'option_id', 'optionId')) {
      throw new UserError('option_id is required.', 400);
    }
    const rawOptionId = pick(body, 'option_id', 'optionId');
    if (rawOptionId === undefined) {
      throw new UserError('option_id is required.', 400);
    }
    if (rawOptionId === null || (typeof rawOptionId === 'string' && rawOptionId.trim() === '')) {
      return clearPollVote(req.params.id, req.params.pollId, profile.id);
    }

    const optionId = cleanText(rawOptionId, 100, 'option_id');
    if (!optionId) throw new UserError('option_id is required.', 400);

    transaction(() => {
      const poll = db
        .prepare('SELECT id, status, closes_at FROM club_polls WHERE id = ? AND club_id = ?')
        .get(req.params.pollId, req.params.id);
      if (!poll) throw new UserError('Poll not found.', 404);
      if (isPollClosed(poll)) {
        throw new UserError('This poll is no longer open for voting.', 409);
      }
      const option = db
        .prepare('SELECT id FROM club_poll_options WHERE id = ? AND poll_id = ? AND club_id = ?')
        .get(optionId, poll.id, req.params.id);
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
    return hydratePoll(req.params.pollId, req.params.id, profile.id);
  });

  app.delete('/api/clubs/:id/polls/:pollId/vote', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    return clearPollVote(req.params.id, req.params.pollId, profile.id);
  });

  app.post('/api/clubs/:id/polls/:pollId/close', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireOwner(req.params.id, profile.id);
    const { id: clubId, pollId } = req.params;
    transaction(() => {
      const poll = db.prepare('SELECT status, closes_at FROM club_polls WHERE id = ? AND club_id = ?').get(pollId, clubId);
      if (!poll) throw new UserError('Poll not found.', 404);
      if (isPollClosed(poll)) throw new UserError('This poll is already closed.', 409);
      db.prepare("UPDATE club_polls SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND club_id = ?")
        .run(pollId, clubId);
    });
    emitPollUpdate(clubId, pollId);
    return hydratePoll(pollId, clubId, profile.id);
  });

  app.post('/api/clubs/:id/polls/:pollId/promote', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireOwner(req.params.id, profile.id);
    const body = optionalBodyOf(req);
    const explicitOptionId = cleanText(pick(body, 'option_id', 'optionId'), 100, 'option_id');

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
          .prepare('SELECT * FROM club_poll_options WHERE id = ? AND poll_id = ? AND club_id = ?')
          .get(explicitOptionId, poll.id, req.params.id);
        if (!chosen) throw new UserError('Poll option not found.', 404);
      } else {
        chosen = db
          .prepare(
            `
            SELECT o.*, (SELECT COUNT(*) FROM club_poll_votes v WHERE v.option_id = o.id) AS vote_count
            FROM club_poll_options o
            WHERE o.poll_id = ? AND o.club_id = ?
            ORDER BY vote_count DESC, o.created_at ASC, o.rowid ASC
            LIMIT 1
          `
          )
          .get(poll.id, req.params.id);
        if (!chosen) throw new UserError('Add at least one option before promoting a poll.', 400);
      }

      db.prepare(
        `
        UPDATE clubs
        SET current_book_title = ?,
            current_book_author = ?,
            current_book_cover_url = ?,
            current_book_isbn = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `
      ).run(chosen.title, chosen.author, chosen.cover_url, chosen.isbn, req.params.id);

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

    const poll = hydratePoll(req.params.pollId, req.params.id, profile.id);
    const club = hydrateClub(req.params.id, profile.id);
    const publicClub = broadcastClubPayload(club);

    emitPollUpdate(req.params.id, poll.id);
    emitClubEvent(req.params.id, 'pick_updated', publicClub);
    emitClubEvent(req.params.id, 'club_updated', publicClub);

    return { poll, club };
  });

  // ── Physical / shareable club copies lending ──

  app.get('/api/clubs/:id/copies', async (req) => {
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
    const limit = cleanLimit(req.query?.limit, 200, 1, 500);
    return db
      .prepare(
        `
        SELECT
          c.*,
          po.display_name AS owner_name,
          COALESCE(pb.display_name, '') AS borrower_name
        FROM club_copies c
        JOIN club_profiles po ON po.id = c.owner_id
        LEFT JOIN club_profiles pb ON pb.id = c.borrower_id AND c.borrower_id <> ''
        WHERE c.club_id = ?
        ORDER BY c.created_at DESC, c.rowid DESC
        LIMIT ?
      `
      )
      .all(req.params.id, limit);
  });

  app.post('/api/clubs/:id/copies', async (req, reply) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    requireMember(req.params.id, profile.id);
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
        id, club_id, owner_id, title, author, isbn, format, condition_note, status, borrower_id, due_date, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', '', '', ?)
    `
    ).run(copyId, req.params.id, profile.id, title, author, isbn, format, conditionNote, notes);

    const created = hydrateCopy(copyId, req.params.id);
    emitClubEvent(req.params.id, 'copy_updated', created);

    reply.code(201);
    return created;
  });

  app.patch('/api/clubs/:id/copies/:copyId', async (req) => {
    clubsAuth.checkRateLimit(req, 'write');
    const profile = clubsAuth.requireProfile(req);
    const member = requireMember(req.params.id, profile.id);
    const body = bodyOf(req);

    const changed = transaction(() => {
      const copy = db
        .prepare('SELECT * FROM club_copies WHERE id = ? AND club_id = ?')
        .get(req.params.copyId, req.params.id);
      if (!copy) throw new UserError('Copy not found.', 404);

      const canManage = copy.owner_id === profile.id || member.role === 'owner';
      const bodyKeys = Object.keys(body);
      const isClubOwnerSelfRequest =
        canManage &&
        copy.owner_id !== profile.id &&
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
          if (!COPY_STATUSES.has(status)) {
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
          }
          changes.borrower_id = borrowerId;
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
          if (copy.borrower_id !== '' || hasBorrower) changes.borrower_id = '';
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
          changes.due_date = '';
        } else if (nextStatus === 'available') {
          if (copy.status !== 'requested' || copy.borrower_id !== profile.id) {
            throw new UserError('You can only cancel your own request for this copy.', 403);
          }
          changes.status = 'available';
          changes.borrower_id = '';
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

    const updated = hydrateCopy(req.params.copyId, req.params.id);
    if (changed) {
      emitClubEvent(req.params.id, 'copy_updated', updated);
    }
    return updated;
  });
}
