// Book Clubs API, additive DB migrations, Kindle configuration reporting,
// cover/download URL sanitization, CSRF/auth coverage, SSE streaming, and SW rules.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { mockUpstream, opdsFeed, removeDir, tinyJpeg, useTempDataDir, waitFor } from './helpers.mjs';

const dataDir = useTempDataDir();
const scratchDirs = [dataDir];

const { buildApp } = await import('../server/app.mjs');
const { COVER_CACHE_DIR, db, closeDb, getOrCreateClubCookieSecret, getSettingsMap, setSettingsMap } = await import('../server/db.mjs');
const { clearSearchCache } = await import('../server/directories.mjs');
const { UserError } = await import('../server/errors.mjs');
const { dropUnusedCover } = await import('../server/library.mjs');
const { isKindleConfigured } = await import('../server/kindle.mjs');
const { registerClubRoutes, sanitizeColor, sanitizeCoverUrl, sanitizeDownloadUrl } = await import('../server/clubs.mjs');
const { parseTrustProxy } = await import('../server/auth.mjs');

let app;

function totalVotes(poll) {
  return poll.options.reduce((sum, option) => sum + option.vote_count, 0);
}

function extractCookie(res, name = 'folio_club_profile') {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  for (const header of list) {
    const pair = header.split(';')[0].trim();
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

function reqJson(target, method, url, payload, headers = {}) {
  return target.inject({
    method,
    url,
    payload,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

async function createProfile(target, displayName, avatarColor) {
  const res = await reqJson(target, 'PUT', '/api/clubs/profile', {
    display_name: displayName,
    ...(avatarColor ? { avatar_color: avatarColor } : {})
  });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = extractCookie(res, 'folio_club_profile');
  assert.ok(cookie.startsWith('folio_club_profile='), 'sets signed profile cookie');
  return { profile: res.json().profile, cookie, headers: { cookie }, rawSetCookie: res.headers['set-cookie'] };
}

before(async () => {
  app = await buildApp({ logLevel: 'silent' });
});

after(async () => {
  await app.close();
  closeDb();
  for (const dir of scratchDirs) removeDir(dir);
});

describe('additive DB migrations and internal club cookie secret', () => {
  test('opens a pre-existing folio.db cleanly, adds club_* tables, and migrates club_copies.borrower_profile_id', () => {
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-legacy-clubs-'));
    scratchDirs.push(oldDir);
    const oldDb = new DatabaseSync(path.join(oldDir, 'folio.db'));
    oldDb.exec(`
      CREATE TABLE shelves (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, room TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#e2729b', sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE books (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL,
        year TEXT NOT NULL DEFAULT '', isbn TEXT NOT NULL DEFAULT '', pages INTEGER NOT NULL DEFAULT 300,
        shelf_id TEXT REFERENCES shelves(id) ON DELETE SET NULL, slot_index INTEGER NOT NULL DEFAULT 0,
        cover_url TEXT NOT NULL DEFAULT '/covers/montecristo.jpg',
        spine_color TEXT NOT NULL DEFAULT '#7d1d1c', spine_dark TEXT NOT NULL DEFAULT '#430d0c',
        epub_path TEXT NOT NULL DEFAULT '', file_size_bytes INTEGER NOT NULL DEFAULT 0,
        source_name TEXT NOT NULL DEFAULT 'Personal Library', marginalia TEXT NOT NULL DEFAULT '',
        kindle_status TEXT NOT NULL DEFAULT 'none', reading_progress INTEGER NOT NULL DEFAULT 0,
        edition_label TEXT NOT NULL DEFAULT 'Hardcover', catalog_no TEXT NOT NULL DEFAULT 'No. 0001',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE directories (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
        api_key TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '', password TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1, built_in INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE queue_jobs (
        id TEXT PRIMARY KEY, book_id TEXT, title TEXT NOT NULL, author TEXT NOT NULL, source_name TEXT NOT NULL,
        download_url TEXT NOT NULL DEFAULT '', format TEXT NOT NULL DEFAULT 'EPUB3',
        status TEXT NOT NULL DEFAULT 'queued', progress INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
        auto_kindle INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Pre-existing club_copies table lacking borrower_profile_id
      CREATE TABLE club_profiles (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar_color TEXT NOT NULL DEFAULT '#e2729b',
        auth_provider TEXT NOT NULL DEFAULT 'local', auth_subject TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE clubs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, accent_color TEXT NOT NULL DEFAULT '#e2729b',
        invite_code TEXT NOT NULL UNIQUE, current_pick_json TEXT NOT NULL DEFAULT '',
        meeting_at TEXT NOT NULL DEFAULT '', checkpoint_label TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE club_copies (
        id TEXT PRIMARY KEY, club_id TEXT NOT NULL, profile_id TEXT NOT NULL, book_id TEXT,
        title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', condition_note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'available', borrower_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO shelves (id, name, room, sort_order) VALUES ('s1', 'Desk', 'Study', 1);
      INSERT INTO books (id, title, author, shelf_id, slot_index) VALUES ('b1', 'Old Classic', 'Author', 's1', 0);
      INSERT INTO directories (id, name, kind, url, enabled, built_in) VALUES ('standard-ebooks', 'Standard Ebooks', 'standard_ebooks', 'https://standardebooks.org/ebooks', 1, 1);
    `);
    oldDb.close();

    const dbModule = new URL('../server/db.mjs', import.meta.url).href;
    const script = `
      const m = await import(${JSON.stringify(dbModule)});
      const tables = m.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'club%' ORDER BY name").all().map(r => r.name);
      const copyCols = m.db.prepare("PRAGMA table_info(club_copies)").all().map(r => r.name);
      const books = m.db.prepare("SELECT id, title FROM books").all();
      const secret = m.getOrCreateClubCookieSecret();
      const again = m.getOrCreateClubCookieSecret();
      const settings = m.getSettingsMap();
      console.log(JSON.stringify({ tables, hasBorrowerProfileId: copyCols.includes('borrower_profile_id'), books, secretLen: secret.length, sameSecret: secret === again, hasUnderscore: Object.keys(settings).some(k => k.startsWith('_')) }));
      m.closeDb();
    `;
    const run = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
      env: { ...process.env, DATA_DIR: oldDir },
      encoding: 'utf8'
    });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.tables, [
      'club_consumed_tokens',
      'club_copies',
      'club_members',
      'club_messages',
      'club_poll_options',
      'club_poll_votes',
      'club_polls',
      'club_profiles',
      'club_sessions',
      'club_threads',
      'clubs'
    ]);
    assert.equal(out.hasBorrowerProfileId, true);
    assert.deepEqual(out.books, [{ id: 'b1', title: 'Old Classic' }]);
    assert.equal(out.secretLen, 64);
    assert.equal(out.sameSecret, true);
    assert.equal(out.hasUnderscore, false);
  });

  test('_clubCookieSecret is never exposed in GET /api/settings and cannot be overwritten via PUT /api/settings', async () => {
    const secret = getOrCreateClubCookieSecret();
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(getSettingsMap()._clubCookieSecret, undefined);

    const getRes = await app.inject({ method: 'GET', url: '/api/settings' });
    assert.equal(getRes.statusCode, 200);
    assert.equal(Object.keys(getRes.json()).some((k) => k.startsWith('_')), false);
    assert.equal(JSON.stringify(getRes.json()).includes(secret), false);

    // Attempting to write _-prefixed keys via PUT /api/settings or setSettingsMap is ignored
    const putRes = await reqJson(app, 'PUT', '/api/settings', {
      _clubCookieSecret: '0'.repeat(64),
      _arbitraryInternal: 'injected',
      smtpPort: 587
    });
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.json()._clubCookieSecret, undefined);
    assert.equal(putRes.json()._arbitraryInternal, undefined);
    setSettingsMap({ _clubCookieSecret: '1'.repeat(64) });
    assert.equal(getOrCreateClubCookieSecret(), secret);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = '_arbitraryInternal'").get(), undefined);
  });
});

describe('isKindleConfigured() and /api/health', () => {
  test('unit checks for SMTP, CWA env, CWA setting, and unconfigured states', () => {
    const prevCwa = process.env.CWA_INGEST_DIR;
    delete process.env.CWA_INGEST_DIR;
    try {
      assert.equal(isKindleConfigured({ smtpHost: '', kindleEmail: '', cwaIngestDir: '' }), false);
      assert.equal(isKindleConfigured({ smtpHost: 'smtp.example.org', kindleEmail: '', cwaIngestDir: '' }), false);
      assert.equal(isKindleConfigured({ smtpHost: '', kindleEmail: 'me@kindle.com', cwaIngestDir: '' }), false);
      assert.equal(isKindleConfigured({ smtpHost: '  ', kindleEmail: '  ', cwaIngestDir: '  ' }), false);
      assert.equal(isKindleConfigured({ smtpHost: 'smtp.example.org', kindleEmail: 'me@kindle.com', cwaIngestDir: '' }), true);
      assert.equal(isKindleConfigured({ smtpHost: '', kindleEmail: '', cwaIngestDir: '/cwa/ingest' }), true);

      process.env.CWA_INGEST_DIR = '/env/cwa-ingest';
      assert.equal(isKindleConfigured({ smtpHost: '', kindleEmail: '', cwaIngestDir: '' }), true);
    } finally {
      if (prevCwa === undefined) delete process.env.CWA_INGEST_DIR;
      else process.env.CWA_INGEST_DIR = prevCwa;
    }
  });

  test('/api/health reports kindleConfigured alongside smtpConfigured', async () => {
    const prevCwa = process.env.CWA_INGEST_DIR;
    delete process.env.CWA_INGEST_DIR;
    try {
      const beforeHealth = (await app.inject({ method: 'GET', url: '/api/health' })).json();
      assert.equal(beforeHealth.smtpConfigured, false);
      assert.equal(beforeHealth.kindleConfigured, false);

      // CWA via env activates kindleConfigured even when smtpConfigured is false
      process.env.CWA_INGEST_DIR = path.join(dataDir, 'cwa-ingest');
      const cwaHealth = (await app.inject({ method: 'GET', url: '/api/health' })).json();
      assert.equal(cwaHealth.smtpConfigured, false);
      assert.equal(cwaHealth.kindleConfigured, true);
      delete process.env.CWA_INGEST_DIR;

      // SMTP + Kindle email activates both
      await reqJson(app, 'PUT', '/api/settings', { smtpHost: 'smtp.example.org', kindleEmail: 'reader@kindle.com' });
      const smtpHealth = (await app.inject({ method: 'GET', url: '/api/health' })).json();
      assert.equal(smtpHealth.smtpConfigured, true);
      assert.equal(smtpHealth.kindleConfigured, true);
    } finally {
      await reqJson(app, 'PUT', '/api/settings', { smtpHost: '', kindleEmail: '' });
      if (prevCwa === undefined) delete process.env.CWA_INGEST_DIR;
      else process.env.CWA_INGEST_DIR = prevCwa;
    }
  });
});

describe('URL vetting, cover caching, dropUnusedCover, and download_url hardening', () => {
  test('sanitizeCoverUrl blocks unvetted /api/search/cover URLs and unsafe schemes while allowing local covers', () => {
    assert.equal(sanitizeCoverUrl(''), '');
    assert.equal(sanitizeCoverUrl('/covers/montecristo.jpg'), '/covers/montecristo.jpg');
    assert.equal(sanitizeCoverUrl('/data/covers/bk-abc123-0123456789.png'), '/data/covers/bk-abc123-0123456789.png');

    const blocked = [
      // Unvetted search cover URL (never offered by any search) must be blocked!
      '/api/search/cover?url=https%3A%2F%2Fevil.test%2Fbeacon.jpg',
      '/api/search/cover?url=https%3A%2F%2Fstandardebooks.org%2Fimages%2Funvetted.jpg',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'https://evil.test/x.png',
      'http://evil.test/tracker.gif',
      '//evil.test/x.png',
      '/covers/../secret.jpg',
      '/covers/%2e%2e/secret.jpg',
      '/data/covers/..',
      '/data/covers/sub/file.jpg',
      '/covers/bad.svg',
      '/covers/a.jpg\r\nX-Inject: 1',
      '/api/search/cover?url=javascript%3Aalert(1)',
      '/api/search/cover?url=data%3Aimage%2Fpng%3Bbase64%2CAA==',
      '/api/search/cover?url=https%3A%2F%2Fexample.org%2Fa.jpg&extra=1',
      '/api/search/cover?url=https%3A%2F%2Fuser%3Apass%40example.org%2Fa.jpg',
      '/etc/passwd',
      null,
      123
    ];
    for (const input of blocked) {
      assert.equal(sanitizeCoverUrl(input), '', `must block: ${String(input)}`);
    }
  });

  test('sanitizeDownloadUrl blocks backslashes, credentials, localhost, private/reserved IPs, and unconfigured internal hosts while allowing configured OPDS origins', async () => {
    assert.equal(sanitizeDownloadUrl('https://standardebooks.org/ebooks/book.epub'), 'https://standardebooks.org/ebooks/book.epub');
    assert.equal(sanitizeDownloadUrl('https://STANDARDEBOOKS.ORG/ebooks/book.epub'), 'https://standardebooks.org/ebooks/book.epub');
    assert.equal(sanitizeDownloadUrl('http://public.example.org/books/a.epub'), 'http://public.example.org/books/a.epub');
    assert.equal(sanitizeDownloadUrl('shelfmark://book/42'), 'shelfmark://book/42');
    assert.equal(sanitizeDownloadUrl('readarr://item/99'), 'readarr://item/99');

    for (const bad of [
      'https://standardebooks.org\\@evil.test/book.epub',
      'https://standardebooks.org/ebooks\\book.epub',
      'shelfmark://book\\evil',
      'https://user:pass@standardebooks.org/book.epub',
      'https://user@standardebooks.org/book.epub',
      'https://@standardebooks.org/book.epub',
      'shelfmark://user@host/book',
      'http://localhost/book.epub',
      'http://localhost:8080/book.epub',
      'https://sub.localhost/book.epub',
      'http://nas.local/book.epub',
      'http://metadata/computeMetadata/v1/',
      'http://redis:6379/book.epub',
      'http://calibre.lan:8083/book.epub',
      'http://books.home.arpa/book.epub',
      'http://127.0.0.1:8083/book.epub',
      'http://0x7f000001/book.epub',
      'http://10.0.0.5/book.epub',
      'http://172.16.0.2/book.epub',
      'http://192.168.1.20/book.epub',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]:8080/book.epub',
      'http://[::ffff:127.0.0.1]/book.epub',
      'http://[fc00::1]/book.epub',
      'javascript:alert(1)',
      'file:///etc/passwd',
      `https://example.org/${'a'.repeat(1100)}`,
      'https://example.org/a\r\nb'
    ]) {
      assert.equal(sanitizeDownloadUrl(bad), '', `must block download_url: ${bad}`);
    }

    // Configured Docker/LAN OPDS origin is allowed strictly on its exact origin (scheme+host+port)
    const dirRes = await reqJson(app, 'POST', '/api/directories', {
      name: 'Docker CWA',
      kind: 'opds',
      url: 'http://calibre-web-automated:8083/opds'
    });
    assert.equal(dirRes.statusCode, 200, dirRes.body);
    try {
      assert.equal(
        sanitizeDownloadUrl('http://calibre-web-automated:8083/opds/download/1.epub'),
        'http://calibre-web-automated:8083/opds/download/1.epub'
      );
      assert.equal(
        sanitizeDownloadUrl('http://calibre-web-automated:9999/opds/download/1.epub'),
        '',
        'different port on configured host is still blocked'
      );
    } finally {
      await app.inject({ method: 'DELETE', url: `/api/directories/${dirRes.json().id}` });
    }

    assert.equal(sanitizeColor('#E2729B'), '#e2729b');
    assert.equal(sanitizeColor('red', '#112233'), '#112233');
    assert.equal(sanitizeColor('#123456;background:url(x)', '#112233'), '#112233');
  });

  test('vetted /api/search/cover URLs are cached to /data/covers/, cleaned up on validation failure/TOCTOU, and protected by dropUnusedCover()', async () => {
    const jpeg = tinyJpeg();
    let releaseSlowCover = null;
    let slowCoverStarted = null;
    const upstream = await mockUpstream(async (req, res, url) => {
      if (url.pathname === '/opds') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' });
        return res.end(opdsFeed([
          { id: 'c1', title: 'Vetted Book', epub: '/book.epub', cover: '/cover.jpg' },
          { id: 'c2', title: 'Slow Book', epub: '/slow.epub', cover: '/slow-cover.jpg' }
        ]));
      }
      if (url.pathname === '/cover.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(jpeg);
      }
      if (url.pathname === '/slow-cover.jpg') {
        slowCoverStarted?.();
        if (releaseSlowCover) await new Promise((resolve) => { releaseSlowCover = resolve; });
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(jpeg);
      }
      res.writeHead(404);
      res.end('not found');
    });

    let dirId;
    try {
      const dirRes = await reqJson(app, 'POST', '/api/directories', {
        name: 'Club Test OPDS',
        kind: 'opds',
        url: `${upstream.origin}/opds`
      });
      assert.equal(dirRes.statusCode, 200, dirRes.body);
      dirId = dirRes.json().id;

      // Search offers upstream cover URL -> registers it in coverSource()
      const searchRes = await app.inject({ method: 'GET', url: `/api/search?q=&source=${dirId}` });
      assert.equal(searchRes.statusCode, 200);
      const offeredRaw = searchRes.json().results.find((r) => r.title === 'Vetted Book').coverUrl;
      const slowRaw = searchRes.json().results.find((r) => r.title === 'Slow Book').coverUrl;
      const proxiedCover = `/api/search/cover?url=${encodeURIComponent(offeredRaw)}`;
      const slowProxiedCover = `/api/search/cover?url=${encodeURIComponent(slowRaw)}`;
      assert.equal(sanitizeCoverUrl(proxiedCover), proxiedCover);

      const host = await createProfile(app, 'Cover Host');
      const coversBefore = fs.readdirSync(COVER_CACHE_DIR).sort();

      // 0. Validation failures MUST NOT orphan any cover files on disk (R2A-4)
      const badCreate = await reqJson(app, 'POST', '/api/clubs', {
        name: 'Bad Pick Club',
        current_pick: { title: 'X', cover_url: proxiedCover, isbn: { nested: true } }
      }, host.headers);
      assert.equal(badCreate.statusCode, 400);
      assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR).sort(), coversBefore, 'no orphan cover on invalid create pick');

      // 1. Unvetted /api/search/cover URL is rejected (stored as '')
      const unvettedClub = await reqJson(app, 'POST', '/api/clubs', {
        name: 'Cover Vet Club',
        current_pick: {
          title: 'Sneaky',
          author: 'Nobody',
          cover_url: '/api/search/cover?url=https%3A%2F%2Fevil.test%2Fbeacon.jpg'
        }
      }, host.headers);
      assert.equal(unvettedClub.statusCode, 201);
      const clubId = unvettedClub.json().club.id;
      assert.equal(unvettedClub.json().club.current_pick.cover_url, '');

      // Validation failure on PATCH or POST /polls with mixed valid/invalid options leaves ZERO orphaned covers
      const badPatch = await reqJson(app, 'PATCH', `/api/clubs/${clubId}`, {
        current_pick: { title: 'Good', cover_url: proxiedCover },
        meeting_at: { invalid: true }
      }, host.headers);
      assert.equal(badPatch.statusCode, 400);
      assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR).sort(), coversBefore, 'no orphan cover on invalid PATCH');

      const badPoll = await reqJson(app, 'POST', `/api/clubs/${clubId}/polls`, {
        title: 'Bad Batch Poll',
        options: [
          { title: 'Valid First', cover_url: proxiedCover },
          { title: '' }
        ]
      }, host.headers);
      assert.equal(badPoll.statusCode, 400);
      assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR).sort(), coversBefore, 'no orphan covers on invalid poll option batch');

      // 2. Vetted /api/search/cover URL is fetched & stored ONLY as /data/covers/<file>
      const patched = await reqJson(app, 'PATCH', `/api/clubs/${clubId}`, {
        current_pick: {
          title: 'Vetted Book',
          author: 'Test Author',
          cover_url: proxiedCover
        }
      }, host.headers);
      assert.equal(patched.statusCode, 200);
      const pickCover = patched.json().current_pick.cover_url;
      assert.match(pickCover, /^\/data\/covers\/club-[a-z0-9_-]+-[0-9a-f]{10}\.jpg$/);
      assert.equal(pickCover.startsWith('/api/search/cover'), false);

      // 3. Poll option with vetted cover also persists locally under /data/covers/
      const pollRes = await reqJson(app, 'POST', `/api/clubs/${clubId}/polls`, {
        title: 'Next Cover Pick',
        options: [{ title: 'Vetted Nominee', cover_url: proxiedCover }]
      }, host.headers);
      assert.equal(pollRes.statusCode, 201);
      const pollId = pollRes.json().id;
      const optCover = pollRes.json().options[0].cover_url;
      assert.match(optCover, /^\/data\/covers\/opt-[a-z0-9_-]+-[0-9a-f]{10}\.jpg$/);

      // Async TOCTOU guard: closing poll mid-fetch rejects nomination with 409 and removes fetched cover!
      const coversBeforeToctou = fs.readdirSync(COVER_CACHE_DIR).sort();
      let startedResolve;
      const startedPromise = new Promise((resolve) => { startedResolve = resolve; });
      slowCoverStarted = startedResolve;
      releaseSlowCover = () => {};
      const slowNomination = reqJson(app, 'POST', `/api/clubs/${clubId}/polls/${pollId}/options`, {
        title: 'Late Concurrent Nominee',
        cover_url: slowProxiedCover
      }, host.headers);
      await startedPromise;
      // Close poll via promote while slow cover fetch is in flight
      const closedMidFlight = await reqJson(app, 'POST', `/api/clubs/${clubId}/polls/${pollId}/promote`, {}, host.headers);
      assert.equal(closedMidFlight.statusCode, 200);
      // Release the slow cover response -> transaction re-checks poll.status and rejects with 409!
      releaseSlowCover();
      releaseSlowCover = null;
      const slowRes = await slowNomination;
      assert.equal(slowRes.statusCode, 409, 'poll closed mid-fetch rejects nomination cleanly');
      // After promote, old pickCover was dropped and optCover is kept as both current_pick & option; no extra file leaked!
      const coversAfterToctou = fs.readdirSync(COVER_CACHE_DIR).sort();
      assert.equal(coversAfterToctou.length <= coversBeforeToctou.length, true, 'mid-flight rejected cover was cleaned up');
      assert.ok(coversAfterToctou.includes(path.basename(optCover)), 'promoted option cover kept');

      // Clearing search cache does NOT break stored club covers (they live on disk!)
      clearSearchCache();
      assert.equal((await app.inject({ method: 'GET', url: optCover })).statusCode, 200);

      // 4. dropUnusedCover() MUST NOT delete covers still referenced by clubs or club_poll_options
      dropUnusedCover(optCover);
      assert.ok(fs.existsSync(path.join(COVER_CACHE_DIR, path.basename(optCover))), 'poll/pick cover preserved');

      // 5. Deleting the club removes the unused cached covers cleanly
      await app.inject({ method: 'DELETE', url: `/api/clubs/${clubId}`, headers: host.headers });
      assert.equal(fs.existsSync(path.join(COVER_CACHE_DIR, path.basename(optCover))), false, 'unused cover cleaned up');
    } finally {
      if (dirId) await app.inject({ method: 'DELETE', url: `/api/directories/${dirId}` });
      await upstream.close();
    }
  });
});

describe('profiles, signed cookies, 403 missing-profile status, and reverse-proxy identity', () => {
  test('profile CRUD, cookie signing, tamper rejection, 403 on missing profile (never 401), and Secure flag over HTTPS', async () => {
    const empty = await app.inject({ method: 'GET', url: '/api/clubs/profile' });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), {
      profile: null,
      authConfig: { localEnabled: true, googleEnabled: false, appleEnabled: false, proxyIdentityActive: false }
    });

    // Missing profile returns 403 (with code: CLUB_PROFILE_REQUIRED), NEVER 401 (so SW never forgets library!)
    const unprofiledCreate = await reqJson(app, 'POST', '/api/clubs', { name: 'No Profile' });
    assert.equal(unprofiledCreate.statusCode, 403);
    assert.equal(unprofiledCreate.json().code, 'CLUB_PROFILE_REQUIRED');
    const unprofiledClub = await app.inject({ method: 'GET', url: '/api/clubs/club-missing' });
    assert.equal(unprofiledClub.statusCode, 403);
    assert.equal(unprofiledClub.json().code, 'CLUB_PROFILE_REQUIRED');

    assert.equal((await reqJson(app, 'PUT', '/api/clubs/profile', { display_name: '   ' })).statusCode, 400);

    const created = await createProfile(app, '  Alice  ', '#7da3eb');
    assert.equal(created.profile.display_name, 'Alice');
    assert.equal(created.profile.avatar_color, '#7da3eb');
    assert.equal(created.profile.auth_provider, 'local');
    assert.match(String(created.rawSetCookie), /HttpOnly/);
    assert.match(String(created.rawSetCookie), /SameSite=Lax/);
    assert.match(String(created.rawSetCookie), /Max-Age=31536000/);

    // Valid cookie loads profile
    const loaded = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: created.headers });
    assert.equal(loaded.json().profile.id, created.profile.id);
    assert.equal(loaded.json().profile.display_name, 'Alice');

    // Update keeps same profile ID
    const updated = await reqJson(app, 'PUT', '/api/clubs/profile', { display_name: 'Alice R.', avatar_color: '#d8ac62' }, created.headers);
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().profile.id, created.profile.id);
    assert.equal(updated.json().profile.display_name, 'Alice R.');
    assert.equal(updated.json().profile.avatar_color, '#d8ac62');

    // HTTPS proxy header adds Secure attribute
    const httpsRes = await reqJson(app, 'PUT', '/api/clubs/profile', { display_name: 'Alice R.' }, {
      ...created.headers,
      'x-forwarded-proto': 'https'
    });
    assert.match(String(httpsRes.headers['set-cookie']), /; Secure$/);

    // Tampered / forged cookies are rejected cleanly (profile: null; protected club route -> 403)
    const [idPart, sigPart] = created.cookie.replace('folio_club_profile=', '').split('.');
    const flipped = sigPart.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    for (const badCookie of [
      `folio_club_profile=${idPart}.${flipped}`,
      `folio_club_profile=prof-deadbeef00.${sigPart}`,
      `folio_club_profile=${idPart}.nothex`,
      `folio_club_profile=${idPart}`,
      'folio_club_profile='
    ]) {
      const check = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: { cookie: badCookie } });
      assert.equal(check.json().profile, null, `tampered cookie rejected: ${badCookie}`);
      const denyCreate = await reqJson(app, 'POST', '/api/clubs', { name: 'Should Fail' }, { cookie: badCookie });
      assert.equal(denyCreate.statusCode, 403);
      assert.equal(denyCreate.json().code, 'CLUB_PROFILE_REQUIRED');
    }
  });

  test('trusted reverse-proxy OAuth headers bind cleanly, never mint local cookies, and reject cookie replay of OAuth profiles', async () => {
    const prevAuthHdr = process.env.FOLIO_CLUB_AUTH_HEADERS;
    const prevGoogle = process.env.FOLIO_GOOGLE_CLIENT_ID;
    const prevApple = process.env.FOLIO_APPLE_CLIENT_ID;
    try {
      // With default app (no trustProxy), spoofed headers are ignored even if FOLIO_CLUB_AUTH_HEADERS=true
      process.env.FOLIO_CLUB_AUTH_HEADERS = 'true';
      process.env.FOLIO_GOOGLE_CLIENT_ID = 'google-client-123';
      process.env.FOLIO_APPLE_CLIENT_ID = 'apple-client-456';
      const ignored = await app.inject({
        method: 'GET',
        url: '/api/clubs/profile',
        headers: { 'x-auth-provider': 'google', 'x-auth-subject': 'sub-999', 'x-auth-name': 'Spoofer' }
      });
      assert.equal(ignored.json().profile, null);
      assert.deepEqual(ignored.json().authConfig, {
        localEnabled: true,
        googleEnabled: true,
        appleEnabled: true,
        proxyIdentityActive: false
      });

      // With trustProxy configured, ONLY requests from the trusted proxy IP are accepted
      const proxyApp = await buildApp({ logLevel: 'silent', trustProxy: parseTrustProxy('172.18.0.2') });
      try {
        // Untrusted peer IP is rejected
        const untrusted = await proxyApp.inject({
          method: 'GET',
          url: '/api/clubs/profile',
          remoteAddress: '192.168.1.99',
          headers: { 'x-auth-provider': 'google', 'x-auth-subject': 'sub-1', 'x-auth-name': 'Evil' }
        });
        assert.equal(untrusted.json().profile, null);
        assert.equal(untrusted.json().authConfig.proxyIdentityActive, false);

        // Trusted proxy IP binds (google, sub-1) cleanly
        const trusted1 = await proxyApp.inject({
          method: 'GET',
          url: '/api/clubs/profile',
          remoteAddress: '172.18.0.2',
          headers: { 'x-auth-provider': 'google', 'x-auth-subject': 'sub-1', 'x-auth-name': 'Grace Hopper' }
        });
        assert.equal(trusted1.statusCode, 200);
        const body1 = trusted1.json();
        assert.equal(body1.profile.display_name, 'Grace Hopper');
        assert.equal(body1.profile.auth_provider, 'google');
        assert.equal(body1.authConfig.proxyIdentityActive, true);

        // Updating display name while proxyIdentityActive MUST NOT mint a local folio_club_profile cookie!
        const proxyUpdate = await proxyApp.inject({
          method: 'PUT',
          url: '/api/clubs/profile',
          remoteAddress: '172.18.0.2',
          payload: { display_name: 'Rear Adm. Grace', avatar_color: '#7da3eb' },
          headers: {
            'content-type': 'application/json',
            'x-auth-provider': 'google',
            'x-auth-subject': 'sub-1'
          }
        });
        assert.equal(proxyUpdate.statusCode, 200);
        assert.equal(proxyUpdate.json().profile.id, body1.profile.id);
        assert.equal(proxyUpdate.json().profile.display_name, 'Rear Adm. Grace');
        assert.equal(extractCookie(proxyUpdate, 'folio_club_profile'), '', 'no local cookie issued under proxy OAuth');

        // Even a validly signed local cookie referencing that google profile ID is rejected when proxy headers are absent!
        const secret = String(process.env.FOLIO_CLUB_SECRET || '').trim() || getOrCreateClubCookieSecret();
        const sig = crypto.createHmac('sha256', secret).update(`folio-club-profile:${body1.profile.id}`).digest('hex');
        const replayedCookie = `folio_club_profile=${body1.profile.id}.${sig}`;
        const replayCheck = await proxyApp.inject({
          method: 'GET',
          url: '/api/clubs/profile',
          remoteAddress: '192.168.1.99',
          headers: { cookie: replayedCookie }
        });
        assert.equal(replayCheck.json().profile, null, 'cookie auth rejects non-local OAuth profile');
      } finally {
        await proxyApp.close();
      }
    } finally {
      if (prevAuthHdr === undefined) delete process.env.FOLIO_CLUB_AUTH_HEADERS;
      else process.env.FOLIO_CLUB_AUTH_HEADERS = prevAuthHdr;
      if (prevGoogle === undefined) delete process.env.FOLIO_GOOGLE_CLIENT_ID;
      else process.env.FOLIO_GOOGLE_CLIENT_ID = prevGoogle;
      if (prevApple === undefined) delete process.env.FOLIO_APPLE_CLIENT_ID;
      else process.env.FOLIO_APPLE_CLIENT_ID = prevApple;
    }
  });
});

describe('clubs lifecycle, privacy, spoiler redaction, polls, copies, leave cleanup, and IDOR isolation', () => {
  test('full end-to-end Book Club workflow, server-side spoiler redaction, borrower_profile_id auth, leave cleanup, and IDOR isolation', async () => {
    const alice = await createProfile(app, 'Alice', '#e2729b');
    const bob = await createProfile(app, 'Bob', '#7da3eb');
    const carol = await createProfile(app, 'Carol', '#7fa886');
    const eve = await createProfile(app, 'Eve (Outsider)', '#c86464');

    // 1. Create Club A (Alice is host) & Club B (Eve is host)
    const createA = await reqJson(app, 'POST', '/api/clubs', {
      name: 'Midnight Readers',
      accent_color: '#d8ac62',
      current_pick: {
        title: 'Piranesi',
        author: 'Susanna Clarke',
        cover_url: 'https://evil.test/tracker.png',
        spine_color: '#114b70'
      },
      meeting_at: 'First Friday 8pm',
      checkpoint_label: 'Through Part III'
    }, alice.headers);
    assert.equal(createA.statusCode, 201, createA.body);
    const detailA = createA.json();
    const clubA = detailA.club;
    assert.equal(clubA.name, 'Midnight Readers');
    assert.equal(clubA.accent_color, '#d8ac62');
    assert.match(clubA.invite_code, /^[A-Z0-9]{8}$/);
    assert.equal(clubA.role, 'host');
    assert.equal(clubA.member_count, 1);
    assert.equal(clubA.current_pick.title, 'Piranesi');
    assert.equal(clubA.current_pick.cover_url, '', 'external cover URL is sanitized on club pick');
    assert.equal(detailA.threads.length, 1);
    assert.equal(detailA.threads[0].title, 'General');
    assert.equal(detailA.threads[0].is_general, true);
    assert.equal(detailA.threads[0].locked_for_me, false);

    const createB = await reqJson(app, 'POST', '/api/clubs', { name: 'Secret Society' }, eve.headers);
    assert.equal(createB.statusCode, 201);
    const detailB = createB.json();
    const clubB = detailB.club;
    const generalB = detailB.threads[0];

    // 2. Join Club A with case-insensitive trimmed invite code (idempotent)
    const joinBob = await reqJson(app, 'POST', '/api/clubs/join', {
      invite_code: `  ${clubA.invite_code.toLowerCase()}  `
    }, bob.headers);
    assert.equal(joinBob.statusCode, 200, joinBob.body);
    assert.equal(joinBob.json().club.role, 'member');
    assert.equal(joinBob.json().club.member_count, 2);

    const joinBobAgain = await reqJson(app, 'POST', '/api/clubs/join', { invite_code: clubA.invite_code }, bob.headers);
    assert.equal(joinBobAgain.statusCode, 200);
    assert.equal(joinBobAgain.json().club.member_count, 2);

    const joinCarol = await reqJson(app, 'POST', '/api/clubs/join', { invite_code: clubA.invite_code }, carol.headers);
    assert.equal(joinCarol.statusCode, 200);
    assert.equal(joinCarol.json().club.member_count, 3);

    assert.equal((await reqJson(app, 'POST', '/api/clubs/join', { invite_code: 'NOPE1234' }, eve.headers)).statusCode, 404);

    // GET /api/clubs only lists clubs caller belongs to
    const aliceClubs = (await app.inject({ method: 'GET', url: '/api/clubs', headers: alice.headers })).json();
    assert.deepEqual(aliceClubs.clubs.map((c) => c.id), [clubA.id]);
    const eveClubs = (await app.inject({ method: 'GET', url: '/api/clubs', headers: eve.headers })).json();
    assert.deepEqual(eveClubs.clubs.map((c) => c.id), [clubB.id]);

    // 3. Host-only club settings & invite rotation
    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}`, { name: 'Hijacked' }, bob.headers)).statusCode, 403);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}`, headers: bob.headers })).statusCode, 403);

    const oldInvite = clubA.invite_code;
    const patchedA = await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}`, {
      name: 'Midnight Folio',
      rotate_invite: true
    }, alice.headers);
    assert.equal(patchedA.statusCode, 200);
    assert.equal(patchedA.json().name, 'Midnight Folio');
    assert.notEqual(patchedA.json().invite_code, oldInvite);

    // 4. Opt-in pacing privacy
    const bobProg = await reqJson(app, 'PUT', `/api/clubs/${clubA.id}/progress`, {
      reading_progress: 130, // clamped to 100
      reading_status: 'finished',
      share_progress: false
    }, bob.headers);
    assert.equal(bobProg.statusCode, 200);
    assert.equal(bobProg.json().reading_progress, 100);
    assert.equal(bobProg.json().reading_status, 'finished');
    assert.equal(bobProg.json().share_progress, false);
    assert.equal(bobProg.json().is_me, true);

    const bobView = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}`, headers: bob.headers })).json();
    const bobAsSelf = bobView.members.find((m) => m.profile_id === bob.profile.id);
    assert.equal(bobAsSelf.reading_progress, 100);
    assert.equal(bobAsSelf.reading_status, 'finished');
    assert.equal(bobAsSelf.share_progress, false);

    const aliceView = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}`, headers: alice.headers })).json();
    const bobAsAlice = aliceView.members.find((m) => m.profile_id === bob.profile.id);
    assert.equal(bobAsAlice.reading_progress, null);
    assert.equal(bobAsAlice.reading_status, null);
    assert.equal(bobAsAlice.share_progress, false);

    // 5. Server-side spoiler redaction (last_preview + messages + ?peek=1) & unread counts
    const spoilerRes = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/threads`, {
      title: 'Part IV & Ending',
      min_progress_pct: 75
    }, alice.headers);
    assert.equal(spoilerRes.statusCode, 201);
    const spoilerThread = spoilerRes.json();
    assert.equal(spoilerThread.min_progress_pct, 75);
    assert.equal(spoilerThread.locked_for_me, true);

    // Bob (at 100%) posts a spoiler message while Alice is still at 0%
    const bobMsg = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`, {
      body: 'The Other is actually Ketterley!',
      quote_text: 'The Beauty of the House is immeasurable.',
      quote_chapter: 'Entry 1'
    }, bob.headers);
    assert.equal(bobMsg.statusCode, 201);
    assert.equal(bobMsg.json().author_name, 'Bob');

    // Empty message without quote -> 400
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`, { body: '   ' }, bob.headers)).statusCode, 400);

    // For Alice (0% < 75%): last_preview is REDACTED to '' and GET messages omits messages with locked: true
    const aliceLockedThreads = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads`, headers: alice.headers })).json();
    const aliceLockedSummary = aliceLockedThreads.find((t) => t.id === spoilerThread.id);
    assert.equal(aliceLockedSummary.locked_for_me, true);
    assert.equal(aliceLockedSummary.message_count, 1);
    assert.equal(aliceLockedSummary.last_preview, '', 'locked thread never leaks spoiler preview');

    const aliceLockedMsgs = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`, headers: alice.headers })).json();
    assert.equal(aliceLockedMsgs.locked, true);
    assert.deepEqual(aliceLockedMsgs.messages, [], 'locked thread withholds messages unless peek=1');

    // Explicit opt-in peek=1 reveals messages
    const alicePeekMsgs = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages?peek=1`, headers: alice.headers })).json();
    assert.equal(alicePeekMsgs.locked, false);
    assert.equal(alicePeekMsgs.messages.length, 1);
    assert.equal(alicePeekMsgs.messages[0].body, 'The Other is actually Ketterley!');

    // For Bob (100% >= 75%, even with share_progress: false): unlocked with full preview
    const bobThreads = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads`, headers: bob.headers })).json();
    assert.equal(bobThreads.find((t) => t.id === spoilerThread.id).locked_for_me, false);
    assert.equal(bobThreads.find((t) => t.id === spoilerThread.id).last_preview, 'The Other is actually Ketterley!');

    // Alice updates progress to 80% -> thread unlocks and preview + messages return normally
    await reqJson(app, 'PUT', `/api/clubs/${clubA.id}/progress`, { reading_progress: 80, reading_status: 'reading' }, alice.headers);
    const aliceUnlockedThreads = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads`, headers: alice.headers })).json();
    assert.equal(aliceUnlockedThreads.find((t) => t.id === spoilerThread.id).locked_for_me, false);
    assert.equal(aliceUnlockedThreads.find((t) => t.id === spoilerThread.id).last_preview, 'The Other is actually Ketterley!');
    const aliceUnlockedMsgs = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`, headers: alice.headers })).json();
    assert.equal(aliceUnlockedMsgs.locked, false);
    assert.equal(aliceUnlockedMsgs.messages.length, 1);

    // Unread counts & /seen
    const aliceListAfterMsg = (await app.inject({ method: 'GET', url: '/api/clubs', headers: alice.headers })).json();
    assert.equal(aliceListAfterMsg.clubs[0].unread_count, 1);
    const bobListAfterMsg = (await app.inject({ method: 'GET', url: '/api/clubs', headers: bob.headers })).json();
    assert.equal(bobListAfterMsg.clubs[0].unread_count, 0);

    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/seen`, {}, alice.headers)).statusCode, 200);
    const aliceListSeen = (await app.inject({ method: 'GET', url: '/api/clubs', headers: alice.headers })).json();
    assert.equal(aliceListSeen.clubs[0].unread_count, 0);

    // 6. Polls: create, nominate, vote, switch vote, clear vote, host-only promote
    const pollRes = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls`, {
      title: 'February Read',
      options: [
        {
          title: 'Dune',
          author: 'Frank Herbert',
          cover_url: '/covers/montecristo.jpg',
          download_url: 'https://standardebooks.org/ebooks/dune.epub',
          spine_color: '#6d371c'
        }
      ]
    }, alice.headers);
    assert.equal(pollRes.statusCode, 201, pollRes.body);
    const pollA = pollRes.json();
    assert.equal(pollA.options.length, 1);
    const optDune = pollA.options[0];
    assert.equal(optDune.cover_url, '/covers/montecristo.jpg');
    assert.equal(optDune.nominated_by_name, alice.profile.display_name);
    assert.equal(optDune.spine_color, '#6d371c');
    assert.equal('download_url' in optDune, false);

    const nomRes = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/options`, {
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      cover_url: 'javascript:alert(1)',
      source_name: 'Standard Ebooks'
    }, bob.headers);
    assert.equal(nomRes.statusCode, 201);
    assert.equal(nomRes.json().options.length, 2);
    const optLeguin = nomRes.json().options[1];
    assert.equal(optLeguin.cover_url, '');
    assert.equal(optLeguin.nominated_by_name, bob.profile.display_name);
    assert.equal(optLeguin.source_name, 'Standard Ebooks');
    assert.equal(db.prepare('SELECT nominated_by FROM club_poll_options WHERE id = ?').get(optLeguin.id).nominated_by, bob.profile.id);
    assert.equal(optLeguin.voted_by_me, false);
    assert.deepEqual(optLeguin.voter_ids, []);

    const v1 = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: optDune.id }, alice.headers);
    assert.equal(v1.statusCode, 200);
    assert.equal(v1.json().my_vote_option_id, optDune.id);
    assert.equal(totalVotes(v1.json()), 1);

    const v2 = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: optLeguin.id }, alice.headers);
    assert.equal(v2.json().my_vote_option_id, optLeguin.id);
    assert.equal(totalVotes(v2.json()), 1);
    assert.equal(v2.json().options.find((o) => o.id === optDune.id).vote_count, 0);
    assert.equal(v2.json().options.find((o) => o.id === optLeguin.id).vote_count, 1);

    await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: optLeguin.id }, bob.headers);
    const clearedVote = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: null }, bob.headers);
    assert.equal(clearedVote.json().my_vote_option_id, null);
    assert.equal(totalVotes(clearedVote.json()), 1);
    await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: optLeguin.id }, bob.headers);

    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/promote`, {}, bob.headers)).statusCode, 403);

    const promoted = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/promote`, {}, alice.headers);
    assert.equal(promoted.statusCode, 200);
    assert.equal(promoted.json().club.current_pick.title, 'The Left Hand of Darkness');
    assert.equal(promoted.json().poll.status, 'closed');

    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, { option_id: optDune.id }, carol.headers)).statusCode, 409);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollA.id}/options`, { title: 'Late Entry' }, carol.headers)).statusCode, 409);

    // 7. Club Copies & immutable borrower_profile_id authorization (resists display_name spoofing & renames)
    const copyRes = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/copies`, {
      title: 'Piranesi',
      author: 'Susanna Clarke',
      condition_note: 'Hardcover with deckle edges'
    }, bob.headers);
    assert.equal(copyRes.statusCode, 201);
    const copyA = copyRes.json();
    assert.equal(copyA.status, 'available');
    assert.equal(copyA.owner_name, 'Bob');
    assert.equal(copyA.is_mine, true);
    assert.equal(copyA.is_borrowed_by_me, false);

    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { condition_note: 'Vandalized' }, carol.headers)).statusCode, 403);
    // Setting a non-empty borrower_name on an available copy without status='lent' returns 409 (R2A-12)
    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { borrower_name: 'Ghost' }, bob.headers)).statusCode, 409);

    // Carol borrows available copy (spoofed borrower_name is ignored)
    const borrowed = await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, {
      status: 'lent',
      borrower_name: 'Framed Person'
    }, carol.headers);
    assert.equal(borrowed.statusCode, 200);
    assert.equal(borrowed.json().status, 'lent');
    assert.equal(borrowed.json().borrower_name, 'Carol');
    assert.equal(borrowed.json().is_borrowed_by_me, true);

    // Dave joins and tries to impersonate Carol by renaming himself to "Carol"
    const dave = await createProfile(app, 'Dave');
    await reqJson(app, 'POST', '/api/clubs/join', { invite_code: patchedA.json().invite_code }, dave.headers);
    await reqJson(app, 'PUT', '/api/clubs/profile', { display_name: 'Carol' }, dave.headers);

    const daveCopies = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/copies`, headers: dave.headers })).json();
    assert.equal(daveCopies.find((c) => c.id === copyA.id).is_borrowed_by_me, false, 'impersonator is NOT borrower');
    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { status: 'lent' }, dave.headers)).statusCode, 409);
    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { status: 'available' }, dave.headers)).statusCode, 403, 'display_name spoof cannot return another member copy');
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}/copies/${copyA.id}`, headers: dave.headers })).statusCode, 403);

    // Real Carol renames herself to "Caroline" -> still authorized via borrower_profile_id!
    await reqJson(app, 'PUT', '/api/clubs/profile', { display_name: 'Caroline' }, carol.headers);
    const carolCopies = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/copies`, headers: carol.headers })).json();
    assert.equal(carolCopies.find((c) => c.id === copyA.id).borrower_name, 'Caroline');
    assert.equal(carolCopies.find((c) => c.id === copyA.id).is_borrowed_by_me, true);

    const returned = await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { status: 'available' }, carol.headers);
    assert.equal(returned.statusCode, 200);
    assert.equal(returned.json().status, 'available');
    assert.equal(returned.json().borrower_name, '');
    assert.equal(returned.json().is_borrowed_by_me, false);

    // Owner (Bob) can edit condition_note and lend with custom borrower_name
    const bobEdited = await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, {
      condition_note: 'Slight dog-ear on p. 12',
      status: 'lent',
      borrower_name: 'Local Friend'
    }, bob.headers);
    assert.equal(bobEdited.statusCode, 200);
    assert.equal(bobEdited.json().condition_note, 'Slight dog-ear on p. 12');
    assert.equal(bobEdited.json().borrower_name, 'Local Friend');

    // 8. Cross-club IDOR isolation on EVERY route
    const pollBRes = await reqJson(app, 'POST', `/api/clubs/${clubB.id}/polls`, {
      title: 'Secret Poll',
      options: [{ title: 'Secret Book' }]
    }, eve.headers);
    const pollB = pollBRes.json();
    const optB = pollB.options[0];
    const copyB = (await reqJson(app, 'POST', `/api/clubs/${clubB.id}/copies`, { title: 'Secret Copy' }, eve.headers)).json();
    const openPollA = (await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls`, {
      title: 'March Read',
      options: [{ title: 'Babel' }]
    }, alice.headers)).json();

    // Dave shares an available copy AND a lent copy, plus votes on openPollA -> test leave cleanup!
    const daveAvailCopy = (await reqJson(app, 'POST', `/api/clubs/${clubA.id}/copies`, { title: 'Dave Available Book' }, dave.headers)).json();
    const daveLentCopy = (await reqJson(app, 'POST', `/api/clubs/${clubA.id}/copies`, { title: 'Dave Lent Book' }, dave.headers)).json();
    await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${daveLentCopy.id}`, { status: 'lent' }, carol.headers);
    await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/vote`, { option_id: openPollA.options[0].id }, dave.headers);

    // Eve (not in Club A) gets 403 on every Club A route
    for (const [method, url, payload] of [
      ['GET', `/api/clubs/${clubA.id}`],
      ['PATCH', `/api/clubs/${clubA.id}`, { name: 'X' }],
      ['POST', `/api/clubs/${clubA.id}/seen`, {}],
      ['POST', `/api/clubs/${clubA.id}/leave`, {}],
      ['DELETE', `/api/clubs/${clubA.id}`],
      ['PUT', `/api/clubs/${clubA.id}/progress`, { reading_progress: 50 }],
      ['GET', `/api/clubs/${clubA.id}/threads`],
      ['POST', `/api/clubs/${clubA.id}/threads`, { title: 'Intrude' }],
      ['GET', `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`],
      ['POST', `/api/clubs/${clubA.id}/threads/${spoilerThread.id}/messages`, { body: 'Hi' }],
      ['GET', `/api/clubs/${clubA.id}/events`],
      ['GET', `/api/clubs/${clubA.id}/polls`],
      ['POST', `/api/clubs/${clubA.id}/polls`, { title: 'Intrude' }],
      ['POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/options`, { title: 'Intrude' }],
      ['POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/vote`, { option_id: openPollA.options[0].id }],
      ['DELETE', `/api/clubs/${clubA.id}/polls/${openPollA.id}/vote`],
      ['POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/close`, {}],
      ['POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/promote`, {}],
      ['GET', `/api/clubs/${clubA.id}/copies`],
      ['POST', `/api/clubs/${clubA.id}/copies`, { title: 'Intrude' }],
      ['PATCH', `/api/clubs/${clubA.id}/copies/${copyA.id}`, { status: 'available' }],
      ['DELETE', `/api/clubs/${clubA.id}/copies/${copyA.id}`]
    ]) {
      const res = payload
        ? await reqJson(app, method, url, payload, eve.headers)
        : await app.inject({ method, url, headers: eve.headers });
      assert.equal(res.statusCode, 403, `Eve blocked from ${method} ${url}`);
    }

    // Alice (member of Club A) CANNOT access Club B's thread/poll/option/copy via Club A's URL (404!)
    assert.equal((await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/threads/${generalB.id}/messages`, headers: alice.headers })).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/threads/${generalB.id}/messages`, { body: 'Cross' }, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollB.id}/options`, { title: 'Cross' }, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollB.id}/vote`, { option_id: optB.id }, alice.headers)).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/vote`, headers: alice.headers })).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollB.id}/close`, {}, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/vote`, { option_id: optB.id }, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${openPollA.id}/promote`, { option_id: optB.id }, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'POST', `/api/clubs/${clubA.id}/polls/${pollB.id}/promote`, {}, alice.headers)).statusCode, 404);
    assert.equal((await reqJson(app, 'PATCH', `/api/clubs/${clubA.id}/copies/${copyB.id}`, { status: 'available' }, alice.headers)).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}/copies/${copyB.id}`, headers: alice.headers })).statusCode, 404);

    // 9. Departing member cleanup: Dave leaves -> Dave's available copy & open-poll vote are removed; lent copy stays
    const daveLeaves = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/leave`, {}, dave.headers);
    assert.equal(daveLeaves.statusCode, 200);
    assert.deepEqual(daveLeaves.json(), { ok: true, deleted: false });

    const copiesAfterDave = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/copies`, headers: alice.headers })).json();
    assert.equal(copiesAfterDave.some((c) => c.id === daveAvailCopy.id), false, 'departed member available copy deleted');
    assert.equal(copiesAfterDave.some((c) => c.id === daveLentCopy.id), true, 'departed member lent copy preserved until returned');
    const pollsAfterDave = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}/polls`, headers: alice.headers })).json();
    assert.equal(totalVotes(pollsAfterDave.find((p) => p.id === openPollA.id)), 0, 'departed member open-poll vote removed');

    // Host Alice deletes Bob's copy cleanly
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}/copies/${copyA.id}`, headers: alice.headers })).statusCode, 200);

    // 10. Leaving & Host Succession + Last-member auto-delete (closed poll votes preserved)
    const aliceLeaves = await reqJson(app, 'POST', `/api/clubs/${clubA.id}/leave`, {}, alice.headers);
    assert.equal(aliceLeaves.statusCode, 200);
    assert.deepEqual(aliceLeaves.json(), { ok: true, deleted: false });

    const bobAfterSuccession = (await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}`, headers: bob.headers })).json();
    assert.equal(bobAfterSuccession.club.role, 'host');
    // Closed poll retains Alice's historical vote
    assert.equal(totalVotes(bobAfterSuccession.polls.find((p) => p.id === pollA.id)), 2);
    assert.equal((await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}`, headers: alice.headers })).statusCode, 403);

    const bobDeletes = await app.inject({ method: 'DELETE', url: `/api/clubs/${clubA.id}`, headers: bob.headers });
    assert.equal(bobDeletes.statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/api/clubs/${clubA.id}`, headers: bob.headers })).statusCode, 404);

    const eveLeaves = await reqJson(app, 'POST', `/api/clubs/${clubB.id}/leave`, {}, eve.headers);
    assert.equal(eveLeaves.statusCode, 200);
    assert.deepEqual(eveLeaves.json(), { ok: true, deleted: true });
    assert.equal((await app.inject({ method: 'GET', url: `/api/clubs/${clubB.id}`, headers: eve.headers })).statusCode, 404);
  });

  test('the Web poll leader must have votes and a unique lead', async (t) => {
    // Load the actual TSX helper without opening a port or watching files.
    const { createServer } = await import('vite');
    const vite = await createServer({
      configFile: false,
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true }
    });
    t.after(() => vite.close());
    const { leadingOptionOf } = await vite.ssrLoadModule('/src/views/ClubView.tsx');
    const leader = (...counts) => {
      const options = counts.map((vote_count, id) => ({ id, vote_count }));
      return leadingOptionOf({ options });
    };

    assert.equal(leader(), null);
    assert.equal(leader(0), null);
    assert.equal(leader(0, 0), null);
    assert.equal(leader(2, 1, 2), null);
    assert.equal(leader(1, 1, 1), null);
    assert.equal(leader(1).id, 0);
    assert.equal(leader(1, 1, 2).id, 2);
    assert.equal(leader(3, 1, 1).id, 0);
  });

  test('club detail, create, vote, repeated DELETE and close preserve poll fields and option metadata', async () => {
    const host = await createProfile(app, 'Contract Host');
    const member = await createProfile(app, 'Contract Voter');
    const club = (await app.inject({
      method: 'POST', url: '/api/clubs', headers: host.headers, payload: { name: 'Contract Club' }
    })).json().club;
    const url = `/api/clubs/${club.id}`;
    const request = async (user, method, path, payload, status = 200) => {
      const res = await app.inject({ method, url: url + path, headers: user.headers, payload });
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    };
    const joined = await app.inject({
      method: 'POST', url: '/api/clubs/join', headers: member.headers, payload: { invite_code: club.invite_code }
    });
    assert.equal(joined.statusCode, 200);
    const title = "Next month's club pick?";
    const book = {
      title: 'Jane Eyre', author: 'Charlotte Brontë', cover_url: '/covers/janeeyre.jpg',
      source_name: 'Standard Ebooks', spine_color: '#114b70'
    };
    const created = await request(host, 'POST', '/polls', { title, options: [book] }, 201);
    const optionId = created.options[0].id;
    const path = `/polls/${created.id}`;
    assert.equal(new Date(created.created_at).toISOString(), created.created_at);
    const empty = {
      id: created.id,
      club_id: club.id,
      title,
      status: 'open',
      is_closed: false,
      my_vote_option_id: null,
      created_at: created.created_at,
      closes_at: null,
      options: [{
        id: optionId, ...book, nominated_by_name: host.profile.display_name,
        vote_count: 0, voter_ids: [], voted_by_me: false
      }]
    };
    assert.deepEqual(created, empty);

    const vote = { option_id: optionId };
    const hostVote = {
      ...empty,
      my_vote_option_id: optionId,
      options: [{ ...empty.options[0], vote_count: 1, voter_ids: [host.profile.id], voted_by_me: true }]
    };
    assert.deepEqual(await request(host, 'POST', path + '/vote', vote), hostVote);
    const both = {
      ...hostVote,
      options: [{ ...hostVote.options[0], vote_count: 2, voter_ids: [host.profile.id, member.profile.id].sort() }]
    };
    assert.deepEqual(await request(member, 'POST', path + '/vote', vote), both);
    assert.deepEqual((await request(host, 'GET', '')).polls, [both]);

    const memberView = { ...empty, options: [{ ...hostVote.options[0], voted_by_me: false }] };
    assert.deepEqual(await request(member, 'DELETE', path + '/vote'), memberView);
    assert.deepEqual(await request(member, 'DELETE', path + '/vote'), memberView);
    assert.deepEqual((await request(member, 'GET', '')).polls, [memberView]);
    await request(member, 'POST', path + '/close', {}, 403);
    await request(host, 'POST', '/polls/missing/close', {}, 404);
    const closed = { ...hostVote, status: 'closed', is_closed: true };
    assert.deepEqual(await request(host, 'POST', path + '/close', {}), closed);
    assert.deepEqual((await request(host, 'GET', '')).polls, [closed]);
    await request(host, 'POST', path + '/vote', vote, 409);
    await request(member, 'DELETE', path + '/vote', undefined, 409);
  });

  test('poll vote toggle-off, switching, null/empty unvote, DELETE /vote idempotency, closed-poll 409, and access checks', async () => {
    const host = await createProfile(app, 'Poll Host', '#e2729b');
    const member = await createProfile(app, 'Poll Member', '#7da3eb');
    const outsider = await createProfile(app, 'Poll Outsider', '#c86464');

    const club1 = (await reqJson(app, 'POST', '/api/clubs', { name: 'Poll Toggle Club' }, host.headers)).json().club;
    const club2 = (await reqJson(app, 'POST', '/api/clubs', { name: 'Other Poll Club' }, outsider.headers)).json().club;
    await reqJson(app, 'POST', '/api/clubs/join', { invite_code: club1.invite_code }, member.headers);

    try {
      const poll = (await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls`, {
        title: 'Spring Pick',
        options: [
          { title: 'Solaris', author: 'Stanislaw Lem' },
          { title: 'Roadside Picnic', author: 'Arkady & Boris Strugatsky' }
        ]
      }, host.headers)).json();
      const [optA, optB] = poll.options;

      const otherPoll = (await reqJson(app, 'POST', `/api/clubs/${club2.id}/polls`, {
        title: 'Outsider Pick',
        options: [{ title: 'Hidden Book' }]
      }, outsider.headers)).json();

      // 1. Vote for optA, then POST same optA again -> toggles vote OFF cleanly
      const voteA = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      assert.equal(voteA.statusCode, 200);
      assert.equal(voteA.json().my_vote_option_id, optA.id);
      assert.equal(voteA.json().options.find((o) => o.id === optA.id).vote_count, 1);
      assert.equal(totalVotes(voteA.json()), 1);

      const toggleOff = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      assert.equal(toggleOff.statusCode, 200);
      assert.equal(toggleOff.json().my_vote_option_id, null);
      assert.equal(toggleOff.json().options.find((o) => o.id === optA.id).vote_count, 0);
      assert.equal(toggleOff.json().options.find((o) => o.id === optB.id).vote_count, 0);
      assert.equal(totalVotes(toggleOff.json()), 0);

      // 2. Re-vote optA, then switch cleanly to optB
      const revoteA = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      assert.equal(revoteA.statusCode, 200);
      assert.equal(revoteA.json().my_vote_option_id, optA.id);
      assert.equal(totalVotes(revoteA.json()), 1);

      const switchB = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optB.id }, host.headers);
      assert.equal(switchB.statusCode, 200);
      assert.equal(switchB.json().my_vote_option_id, optB.id);
      assert.equal(switchB.json().options.find((o) => o.id === optA.id).vote_count, 0);
      assert.equal(switchB.json().options.find((o) => o.id === optB.id).vote_count, 1);
      assert.equal(totalVotes(switchB.json()), 1);

      // 3. Explicit unvote via POST { option_id: null } and POST { option_id: '' }
      const unvoteNull = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: null }, host.headers);
      assert.equal(unvoteNull.statusCode, 200);
      assert.equal(unvoteNull.json().my_vote_option_id, null);
      assert.equal(unvoteNull.json().options.find((o) => o.id === optB.id).vote_count, 0);
      assert.equal(totalVotes(unvoteNull.json()), 0);

      await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      const unvoteEmpty = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: '' }, host.headers);
      assert.equal(unvoteEmpty.statusCode, 200);
      assert.equal(unvoteEmpty.json().my_vote_option_id, null);
      assert.equal(unvoteEmpty.json().options.find((o) => o.id === optA.id).vote_count, 0);
      assert.equal(totalVotes(unvoteEmpty.json()), 0);

      // 4. DELETE /api/clubs/:id/polls/:pollId/vote removes only caller's vote and is idempotent
      await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optB.id }, member.headers);

      const delHost = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`,
        headers: host.headers
      });
      assert.equal(delHost.statusCode, 200);
      assert.equal(delHost.json().my_vote_option_id, null);
      assert.equal(delHost.json().options.find((o) => o.id === optA.id).vote_count, 0);
      assert.equal(delHost.json().options.find((o) => o.id === optB.id).vote_count, 1);
      assert.equal(totalVotes(delHost.json()), 1);

      // Idempotent DELETE when caller has no vote
      const delHostAgain = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`,
        headers: host.headers
      });
      assert.equal(delHostAgain.statusCode, 200);
      assert.equal(delHostAgain.json().my_vote_option_id, null);
      assert.equal(delHostAgain.json().options.find((o) => o.id === optB.id).vote_count, 1);
      assert.equal(totalVotes(delHostAgain.json()), 1);

      const delMember = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`,
        headers: member.headers
      });
      assert.equal(delMember.statusCode, 200);
      assert.equal(delMember.json().my_vote_option_id, null);
      assert.equal(delMember.json().options.find((o) => o.id === optB.id).vote_count, 0);
      assert.equal(totalVotes(delMember.json()), 0);

      // 5. Auth & IDOR checks on DELETE /vote (unprofiled -> 403, non-member -> 403, cross-club / missing poll -> 404)
      const delUnprofiled = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`
      });
      assert.equal(delUnprofiled.statusCode, 403);
      assert.equal(delUnprofiled.json().code, 'CLUB_PROFILE_REQUIRED');

      const delOutsider = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`,
        headers: outsider.headers
      });
      assert.equal(delOutsider.statusCode, 403);

      const delCrossClub = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${otherPoll.id}/vote`,
        headers: host.headers
      });
      assert.equal(delCrossClub.statusCode, 404);

      const delMissingPoll = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/poll-missing/vote`,
        headers: host.headers
      });
      assert.equal(delMissingPoll.statusCode, 404);

      // 6. Closed poll rejects POST vote/toggle/unvote and DELETE /vote with 409
      await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      const promoted = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/promote`, {}, host.headers);
      assert.equal(promoted.statusCode, 200);
      assert.equal(promoted.json().poll.status, 'closed');

      const closedToggle = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: optA.id }, host.headers);
      assert.equal(closedToggle.statusCode, 409);
      const closedNull = await reqJson(app, 'POST', `/api/clubs/${club1.id}/polls/${poll.id}/vote`, { option_id: null }, host.headers);
      assert.equal(closedNull.statusCode, 409);
      const closedDelete = await app.inject({
        method: 'DELETE',
        url: `/api/clubs/${club1.id}/polls/${poll.id}/vote`,
        headers: host.headers
      });
      assert.equal(closedDelete.statusCode, 409);
    } finally {
      await app.inject({ method: 'DELETE', url: `/api/clubs/${club1.id}`, headers: host.headers });
      await app.inject({ method: 'DELETE', url: `/api/clubs/${club2.id}`, headers: outsider.headers });
    }
  });
});

describe('SSE live stream hardening, auth/CSRF coverage, and service worker exclusion', () => {
  function events(stream, type, clubId) {
    return stream.data.split('\n\n').slice(0, -1)
      .filter((frame) => frame.startsWith(`event: ${type}\n`))
      .map((frame) => {
        const data = JSON.parse(frame.split('\ndata: ')[1]);
        assert.equal(data.type, type);
        assert.equal(data.club_id, clubId);
        return data;
      });
  }

  function openSse(port, clubId, cookie) {
    return new Promise((resolve, reject) => {
      const state = { data: '', ended: false, req: null };
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/clubs/${clubId}/events`,
          headers: { cookie }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers['content-type']), /text\/event-stream/);
          assert.equal(res.headers['cache-control'], 'no-cache, no-transform');
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            state.data += chunk;
            if (state.data.includes(': connected')) resolve(state);
          });
          res.on('end', () => {
            state.ended = true;
          });
          res.on('close', () => {
            state.ended = true;
          });
        }
      );
      state.req = req;
      req.on('error', (err) => {
        state.ended = true;
        if (!state.data.includes(': connected')) reject(err);
      });
    });
  }

  test('SSE handles self-only private-pace sync, profile rename broadcasts, leave disconnect, evicted event on per-profile cap, 503 on global cap, and clean shutdown', async () => {
    const liveApp = await buildApp({ logLevel: 'silent' });
    const address = await liveApp.listen({ port: 0, host: '127.0.0.1' });
    const { port } = new URL(address);
    const streams = [];
    try {
      const host = await createProfile(liveApp, 'SSE Host');
      const member = await createProfile(liveApp, 'SSE Member');
      const club = (await reqJson(liveApp, 'POST', '/api/clubs', { name: 'Live Stream Club' }, host.headers)).json();
      const clubId = club.club.id;
      const threadId = club.threads[0].id;
      await reqJson(liveApp, 'POST', '/api/clubs/join', { invite_code: club.club.invite_code }, member.headers);
      // Host shares a copy and member borrows it so rename also triggers 'copy'
      const copy = (await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/copies`, { title: 'SSE Copy' }, host.headers)).json();
      await reqJson(liveApp, 'PATCH', `/api/clubs/${clubId}/copies/${copy.id}`, { status: 'lent' }, member.headers);

      const hostStream = await openSse(port, clubId, host.cookie);
      const memberStream = await openSse(port, clubId, member.cookie);
      streams.push(hostStream, memberStream);

      // 1. Private pacing (false -> false) only updates the caller's own stream.
      await reqJson(liveApp, 'PUT', `/api/clubs/${clubId}/progress`, { share_progress: false, reading_progress: 10 }, member.headers);
      const memberUpdates = (stream) => events(stream, 'member_updated', clubId).length;
      await waitFor(() => memberUpdates(hostStream) && memberUpdates(memberStream), 3000, 'initial hide progress event');
      const hostCountAfterHide = memberUpdates(hostStream);
      const memberCountAfterHide = memberUpdates(memberStream);

      await reqJson(liveApp, 'PUT', `/api/clubs/${clubId}/progress`, { reading_progress: 55, reading_status: 'reading' }, member.headers);
      await waitFor(() => memberUpdates(memberStream) > memberCountAfterHide, 3000, 'caller receives self-only private progress event');
      // Send a message right after as a causal fence so we know the progress update finished processing
      await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/threads/${threadId}/messages`, { body: 'Fence' }, host.headers);
      await waitFor(() => events(hostStream, 'message_created', clubId).length, 3000, 'fence message event');
      const hostCountAfterPrivateUpdate = memberUpdates(hostStream);
      assert.equal(hostCountAfterPrivateUpdate, hostCountAfterHide, 'clubmate receives zero SSE progress events for private-to-private update');

      // 2. Profile rename/color updates members and borrowed copies.
      const hostMembersBefore = memberUpdates(hostStream);
      const hostCopiesBefore = events(hostStream, 'copy_updated', clubId).length;
      await reqJson(liveApp, 'PUT', '/api/clubs/profile', { display_name: 'SSE Member Renamed', avatar_color: '#7fa886' }, member.headers);
      await waitFor(
        () =>
          memberUpdates(hostStream) > hostMembersBefore &&
          events(hostStream, 'copy_updated', clubId).length > hostCopiesBefore,
        3000,
        'profile rename broadcasts member and copy SSE events'
      );

      // 3. Departing member's open SSE stream is terminated immediately on leave
      await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/leave`, {}, member.headers);
      await waitFor(() => memberStream.ended, 3000, 'departing member SSE closed on leave');
      const dataAtLeave = memberStream.data;
      await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/threads/${threadId}/messages`, { body: 'After leave secret' }, host.headers);
      await waitFor(() => events(hostStream, 'message_created', clubId).length >= 2, 3000, 'host receives post-leave message');
      assert.equal(memberStream.data, dataAtLeave, 'ex-member receives no events after leaving');

      // 4. Per-profile SSE cap (8): 9th stream sends explicit `event: evicted` before closing oldest (R2A-3)
      const capStreams = [hostStream];
      for (let i = 0; i < 8; i++) {
        const s = await openSse(port, clubId, host.cookie);
        capStreams.push(s);
        streams.push(s);
      }
      await waitFor(() => capStreams[0].ended, 3000, 'oldest SSE stream evicted at per-profile cap (8)');
      assert.equal(events(capStreams[0], 'evicted', clubId).length, 1, 'evicted stream receives explicit evicted event');
      assert.equal(capStreams[capStreams.length - 1].ended, false, 'newest SSE stream stays open');

      // 5. Closing server with active SSE streams shuts down cleanly without hanging
      await liveApp.close();
    } finally {
      for (const s of streams) s.req?.destroy();
      await liveApp.close().catch(() => {});
    }
  });

  test('SSE broadcasts poll_updated on vote, toggle-off, DELETE and close, skipping no-op unvotes', async () => {
    const liveApp = await buildApp({ logLevel: 'silent' });
    const address = await liveApp.listen({ port: 0, host: '127.0.0.1' });
    const { port } = new URL(address);
    const streams = [];
    let clubId = '';
    let host;
    try {
      host = await createProfile(liveApp, 'Poll SSE Host');
      const member = await createProfile(liveApp, 'Poll SSE Member');
      const club = (await reqJson(liveApp, 'POST', '/api/clubs', { name: 'Poll SSE Club' }, host.headers)).json();
      clubId = club.club.id;
      await reqJson(liveApp, 'POST', '/api/clubs/join', { invite_code: club.club.invite_code }, member.headers);

      const poll = (await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/polls`, {
        title: 'SSE Vote Poll',
        options: [{ title: 'Ficciones', author: 'Jorge Luis Borges' }]
      }, host.headers)).json();
      const optId = poll.options[0].id;

      const hostStream = await openSse(port, clubId, host.cookie);
      streams.push(hostStream);

      const countPollEvents = () =>
        events(hostStream, 'poll_updated', clubId).filter((event) => event.poll_id === poll.id).length;

      // Vote on option
      const v1 = await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/polls/${poll.id}/vote`, { option_id: optId }, member.headers);
      assert.equal(v1.statusCode, 200);
      await waitFor(() => countPollEvents() >= 1, 3000, 'SSE poll event on initial vote');

      // Toggle vote OFF via POST same option_id
      const v2 = await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/polls/${poll.id}/vote`, { option_id: optId }, member.headers);
      assert.equal(v2.statusCode, 200);
      assert.equal(v2.json().my_vote_option_id, null);
      await waitFor(() => countPollEvents() >= 2, 3000, 'SSE poll event on toggle-off POST');

      // Vote again, then unvote via DELETE /vote
      const v3 = await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/polls/${poll.id}/vote`, { option_id: optId }, member.headers);
      assert.equal(v3.statusCode, 200);
      await waitFor(() => countPollEvents() >= 3, 3000, 'SSE poll event on re-vote');

      const del = await liveApp.inject({
        method: 'DELETE',
        url: `/api/clubs/${clubId}/polls/${poll.id}/vote`,
        headers: member.headers
      });
      assert.equal(del.statusCode, 200);
      assert.equal(del.json().my_vote_option_id, null);
      await waitFor(() => countPollEvents() >= 4, 3000, 'SSE poll event on DELETE /vote');
      const noop = await liveApp.inject({
        method: 'DELETE', url: `/api/clubs/${clubId}/polls/${poll.id}/vote`, headers: member.headers
      });
      assert.equal(noop.statusCode, 200);
      assert.deepEqual(noop.json(), del.json());
      await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/polls/${poll.id}/close`, {}, host.headers);
      await reqJson(liveApp, 'POST', `/api/clubs/${clubId}/threads`, { title: 'After closing' }, host.headers);
      await waitFor(() => events(hostStream, 'thread_created', clubId).length, 3000, 'thread creation after close');
      assert.equal(countPollEvents(), 5);
      await reqJson(liveApp, 'PATCH', `/api/clubs/${clubId}`, { current_pick: { title: 'Ficciones' } }, host.headers);
      await waitFor(() => events(hostStream, 'club_updated', clubId).length, 3000, 'club update after pick');
      assert.equal(events(hostStream, 'pick_updated', clubId).length, 1);
    } finally {
      for (const s of streams) s.req?.destroy();
      if (clubId && host) {
        await liveApp.inject({ method: 'DELETE', url: `/api/clubs/${clubId}`, headers: host.headers }).catch(() => {});
      }
      await liveApp.close().catch(() => {});
    }
  });

  test('SSE global cap returns 503 before hijack and never evicts another user stream (R2A-3)', async () => {
    const capApp = Fastify({ logger: false });
    capApp.setErrorHandler((err, _req, reply) => {
      if (err instanceof UserError) return reply.code(err.statusCode).send({ error: err.message, ...err.details });
      return reply.code(500).send({ error: 'Internal error' });
    });
    registerClubRoutes(capApp, { maxSseGlobal: 2, maxSsePerProfile: 8 });
    const address = await capApp.listen({ port: 0, host: '127.0.0.1' });
    const { port } = new URL(address);
    const streams = [];
    try {
      const userA = await createProfile(capApp, 'Global Cap A');
      const userB = await createProfile(capApp, 'Global Cap B');
      const club = (await reqJson(capApp, 'POST', '/api/clubs', { name: 'Global Cap Club' }, userA.headers)).json();
      const clubId = club.club.id;
      await reqJson(capApp, 'POST', '/api/clubs/join', { invite_code: club.club.invite_code }, userB.headers);

      // User A fills the global cap of 2
      const s1 = await openSse(port, clubId, userA.cookie);
      const s2 = await openSse(port, clubId, userA.cookie);
      streams.push(s1, s2);

      // User B attempting to connect gets 503 Service Unavailable and User A's streams remain untouched!
      const blockedRes = await capApp.inject({
        method: 'GET',
        url: `/api/clubs/${clubId}/events`,
        headers: userB.headers
      });
      assert.equal(blockedRes.statusCode, 503);
      assert.match(blockedRes.json().error, /temporarily busy/i);
      assert.equal(s1.ended, false, 'other user stream 1 was NOT evicted');
      assert.equal(s2.ended, false, 'other user stream 2 was NOT evicted');
    } finally {
      for (const s of streams) s.req?.destroy();
      await capApp.close().catch(() => {});
    }
  });

  test('FOLIO_PASSWORD and cross-site write protection cover /api/clubs/* routes', async () => {
    const authedApp = await buildApp({
      logLevel: 'silent',
      auth: { username: 'folio', password: 'super-secret-password' }
    });
    try {
      // Unauthenticated requests to /api/clubs/* are blocked with 401 + WWW-Authenticate
      for (const url of ['/api/clubs/profile', '/api/clubs']) {
        const res = await authedApp.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 401);
        assert.match(String(res.headers['www-authenticate']), /^Basic /);
      }
      assert.equal((await reqJson(authedApp, 'PUT', '/api/clubs/profile', { display_name: 'Anon' })).statusCode, 401);

      // Authenticated with Basic Auth succeeds AND preserves both folio_session and folio_club_profile cookies
      const authHeader = `Basic ${Buffer.from('folio:super-secret-password').toString('base64')}`;
      const ok = await reqJson(authedApp, 'PUT', '/api/clubs/profile', { display_name: 'Authed' }, { authorization: authHeader });
      assert.equal(ok.statusCode, 200);
      assert.ok(extractCookie(ok, 'folio_session').startsWith('folio_session='));
      assert.ok(extractCookie(ok, 'folio_club_profile').startsWith('folio_club_profile='));

      // Cross-site write to /api/clubs/* is blocked with 403 even with valid credentials
      const csrf = await reqJson(authedApp, 'PUT', '/api/clubs/profile', { display_name: 'Evil' }, {
        authorization: authHeader,
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example'
      });
      assert.equal(csrf.statusCode, 403);
    } finally {
      await authedApp.close();
    }
  });

  test('service worker excludes /api/clubs/* from LIBRARY_PATHS and excludes /api/clubs/:id/events from isObservedApi', () => {
    const swPath = path.join(import.meta.dirname, '..', 'sw', 'service-worker.js');
    const source = fs.readFileSync(swPath, 'utf8');

    const libMatch = source.match(/const\s+LIBRARY_PATHS\s*=\s*(\[[^\]]+\])/);
    assert.ok(libMatch, 'LIBRARY_PATHS constant exists');
    assert.equal(libMatch[1].includes('/api/clubs'), false);
    assert.match(libMatch[1], /\/api\/books/);
    assert.match(libMatch[1], /\/api\/shelves/);

    const fnMatch = source.match(/function isObservedApi\(request, url\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'isObservedApi function exists');
    const isObservedApi = new Function(`return (${fnMatch[0]});`)();

    const makeReq = (method, accept = 'application/json') => ({
      method,
      keepalive: false,
      headers: new Headers({ accept })
    });

    assert.equal(
      isObservedApi(makeReq('GET', 'text/event-stream'), new URL('https://folio.local/api/clubs/club-123/events')),
      false,
      'SSE events stream is never intercepted by service worker'
    );
    assert.equal(
      isObservedApi(makeReq('GET', '*/*'), new URL('https://folio.local/api/clubs/club-123/events')),
      false,
      'SSE events path is excluded regardless of Accept header'
    );
    assert.equal(
      isObservedApi(makeReq('GET'), new URL('https://folio.local/api/clubs')),
      true,
      'normal JSON club routes remain network-only observed API calls'
    );
  });
});
