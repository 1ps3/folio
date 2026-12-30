import { roomRoutes } from './room.mjs';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import {
  COVER_CACHE_DIR,
  CWA_INGEST_DIR,
  EPUB_DIR,
  ROOT_DIR,
  SETTING_KEYS,
  db,
  effectiveCwaIngestDir,
  getBook,
  getBookRow,
  getSettingsMap,
  insertBook,
  initPersonalLibrary,
  internalSecret,
  listBooks,
  moveBookToPosition,
  newId,
  nextSlotIndex,
  normalizeSlots,
  resolveBookFile,
  setSettingsMap,
  shelfExists,
  transaction
} from './db.mjs';
import {
  USER_DIRECTORY_KINDS,
  clearSearchCache,
  describeWork,
  lookupIsbn,
  originOf,
  searchDirectory,
  testDirectoryConnection,
  validateDirectoryLocation,
  validateServerDirPath
} from './directories.mjs';
import { cacheCover, enqueueAcquisition, fetchOfferedCover, removeStaleDownloads, sniffBookFile } from './acquire.mjs';
import {
  clubCorsHeaders,
  matchedAllowedOrigin,
  parseAllowedOrigins,
  parseClubsEnabled,
  parseMode,
  parseTrustProxy,
  registerSecurity
} from './auth.mjs';
import { createClubsAuth } from './clubs-auth.mjs';
import { registerClubRoutes } from './clubs.mjs';
import { readEpubChapter, readEpubInfo } from './epub.mjs';
import { UserError, errorMessage } from './errors.mjs';
import { extractDigScope, scoreSearchResult, suggestDigCorrection } from './fuzzy.mjs';
import { deliverBookToKindle, isKindleConfigured, safeFileBase, sendKindleTest } from './kindle.mjs';
import { classifyAddress } from './net.mjs';
import {
  DEFAULT_COVER,
  DEFAULT_UPLOAD_COVER,
  LOCAL_COVER,
  MAX_COVER_BYTES,
  dropFromTbr,
  dropUnusedCover,
  enrichShelvedBook,
  epubDetails,
  findFilelessTwin,
  findShelvedCopy,
  hasStandInCover,
  removeQuietly,
  storeBookFile,
  storeCoverImage
} from './library.mjs';
import { clearPeekCache, peekAtBook } from './peek.mjs';
import { addToTbr, deleteFromTbr, listTbr } from './tbr.mjs';
import { registerOpdsRoutes } from './opds.mjs';
import { importBooksCsv } from './import.mjs';

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_CSV_BYTES = 10 * 1024 * 1024;
const SECRET_MASK = '••••••••';
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ILLEGAL_TEXT_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;
const SIMPLE_EMAIL = /^[^\s@,;<>()\\"\x00-\x1f\x7f]+@[^\s@,;<>()\\"\x00-\x1f\x7f]+\.[^\s@,;<>()\\"\x00-\x1f\x7f]+$/;
const DOWNLOAD_CSP = "script-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const KINDLE_STATUSES = ['none', 'ready', 'sent'];
const READING_STATUSES = ['unread', 'reading', 'finished'];

// ── Input helpers ──

function bodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new UserError('Send a JSON object.', 400);
  }
  return body;
}

/** A trimmed string no longer than max. Throws when the value is not text at all. */
function text(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new UserError(`${label} must be text.`, 400);
  }
  return String(value).replace(ILLEGAL_TEXT_CHARS, '').toWellFormed().trim().slice(0, max).toWellFormed();
}

function wholeNumber(value, min, max, label) {
  const n = Number(value);
  if (typeof value === 'boolean' || value === '' || value === null || !Number.isFinite(n)) {
    throw new UserError(`${label} must be a number.`, 400);
  }
  return Math.min(max, Math.max(min, Math.round(n)));
}

function hexColor(value, label) {
  if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
    throw new UserError(`${label} must be a colour like #7d1d1c.`, 400);
  }
  return value.toLowerCase();
}

/** '' for no cover, a local cover path, or an http(s) URL to be cached. Throws on anything else. */
function coverReference(value) {
  const ref = text(value, 2000, 'Cover');
  if (!ref) return '';
  if (LOCAL_COVER.test(ref) || /^https?:\/\/\S+$/i.test(ref)) return ref;
  throw new UserError('Cover must be an http(s) image URL.', 400);
}

/** "Sci-Fi, holiday,  sci-fi" becomes "Sci-Fi, holiday". */
function cleanTags(value) {
  const tags = new Map();
  for (const part of text(value, 2000, 'Tags').split(/[,;\n]/)) {
    const tag = part.replace(/^[\s#]+/, '').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()].slice(0, 20).join(', ');
}

function existingShelf(value) {
  if (typeof value !== 'string' || !shelfExists(value)) throw new UserError('That shelf does not exist.', 400);
  return value;
}

function isBlank(value) {
  return value === undefined || value === null || value === '';
}

// ── Output helpers ──

function publicDirectory(row) {
  return row && { ...row, api_key: row.api_key ? SECRET_MASK : '', password: row.password ? SECRET_MASK : '' };
}

function publicSettings() {
  const settings = getSettingsMap();
  return {
    ...settings,
    cwaIngestDir: effectiveCwaIngestDir(settings),
    smtpPass: settings.smtpPass ? SECRET_MASK : ''
  };
}

/**
 * Content-Disposition with a plain-ASCII name for old clients (accents are
 * folded: "Čapek" becomes "Capek") and the real name for modern browsers.
 */
function dispositionHeader(fileName, disposition = 'attachment') {
  const rawExt = path.extname(fileName);
  const ext = /^\.[a-z0-9]{1,10}$/i.test(rawExt) ? rawExt : '';
  const baseName = fileName.slice(0, fileName.length - rawExt.length);
  const asciiBase = baseName
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/["\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const safeName = `${baseName.replace(/[\r\n\0]/g, '').replace(/[\uD800-\uDBFF]$/, '').toWellFormed() || 'book'}${ext}`;
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${asciiBase || 'book'}${ext}"; filename*=UTF-8''${encoded}`;
}

/**
 * A title for an upload that came without one: "field_guide-to_moss.pdf" reads
 * as "field guide to moss", while "Jane Austen - Emma.epub" keeps its dash.
 */
function titleFromFileName(fileName) {
  return fileName
    .replace(/\.(epub|pdf)$/i, '')
    .replace(/(?<=[^\s_-])[_-]+(?=[^\s_-])/g, ' ')
    .replace(/[\s_]+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '')
    .slice(0, 300);
}

/** Streams the one file of a multipart request to destPath and gathers the text fields sent with it. */
async function receiveBookFile(req, destPath) {
  const fields = {};
  let originalName = '';
  let received = false;
  // Read every part, so text fields count wherever they sit relative to the file.
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      if (received) {
        part.file.resume();
        continue;
      }
      received = true;
      originalName = path.win32.basename(part.filename || '');
      await pipeline(part.file, fs.createWriteStream(destPath));
      if (part.file.truncated) {
        throw new UserError('That file is larger than the 100 MB upload limit.', 413);
      }
    } else if (typeof part.value === 'string') {
      fields[part.fieldname] = part.value;
    }
  }
  if (!received) throw new UserError('Choose an .epub or .pdf file to upload.', 400);
  return { fields, originalName };
}

/** The stored EPUB of a book, for the in-app preview. Throws when there is nothing to preview. */
function previewFile(bookId) {
  const book = getBookRow(bookId);
  if (!book) throw new UserError('Book not found', 404);
  const file = resolveBookFile(book);
  if (!file) throw new UserError('Folio holds no file for this book yet.', 404);
  if (path.extname(file).toLowerCase() !== '.epub') {
    throw new UserError('Only an EPUB can be previewed here. Open the PDF instead.', 415);
  }
  return file;
}

export { parseClubsEnabled, parseMode };

/**
 * Builds the Fastify app.
 *
 * options:
 *   distDir         folder holding the built front end (default: dist/ next to server/)
 *   mode            'all' (default) or 'clubs' (dedicated Book Clubs Hub)
 *   clubsEnabled    whether /api/clubs/* is enabled (default true; required true in 'clubs' mode)
 *   clubsAuth       options object for createClubsAuth(), or an already-created clubsAuth instance
 *   auth            { username, password }; an empty password leaves sign-in off (always off in 'clubs' mode)
 *   allowedOrigins  a Set (or comma-separated string/array) of extra origins allowed for writes & club CORS
 *   trustProxy      addresses or ranges of the reverse proxies whose X-Forwarded-For is believed, or false
 *   logLevel        pino level, or 'silent'
 */
export async function buildApp(options = {}) {
  const mode = parseMode(options.mode ?? process.env.FOLIO_MODE);
  const clubsEnabled = parseClubsEnabled(options.clubsEnabled ?? process.env.FOLIO_CLUBS_ENABLED, mode);

  const distDir = options.distDir ?? path.join(ROOT_DIR, 'dist');
  const auth = options.auth ?? {
    username: process.env.FOLIO_USER || 'folio',
    password: process.env.FOLIO_PASSWORD || ''
  };
  const allowedOrigins =
    options.allowedOrigins instanceof Set
      ? options.allowedOrigins
      : Array.isArray(options.allowedOrigins)
        ? parseAllowedOrigins(options.allowedOrigins.join(','))
        : parseAllowedOrigins(options.allowedOrigins ?? process.env.FOLIO_ALLOWED_ORIGINS);
  const trustProxy =
    options.trustProxy !== undefined ? options.trustProxy : parseTrustProxy(process.env.FOLIO_TRUST_PROXY);
  const logLevel = options.logLevel ?? (process.env.LOG_LEVEL || 'warn');

  const resolvedClubsAuth = clubsEnabled
    ? typeof options.clubsAuth?.registerClubAuthRoutes === 'function'
      ? options.clubsAuth
      : createClubsAuth({ trustProxy: Boolean(trustProxy), ...(options.clubsAuth || {}) })
    : null;

  // With a proxy named, `req.ip` is the visitor's own address as that proxy
  // reports it. The sign-in lockout counts by it (auth.mjs).
  const app = Fastify({ logger: logLevel === 'silent' ? false : { level: logLevel }, trustProxy });
  const personalPassword = mode === 'clubs' ? '' : auth.password || '';
  const { authEnabled, hasSignedSession } = registerSecurity(app, {
    username: auth.username || 'folio',
    password: personalPassword,
    sessionSecret: personalPassword ? internalSecret('session') : '',
    allowedOrigins,
    trustProxy: Boolean(trustProxy),
    clubsEnabled
  });
  app.decorate('authEnabled', authEnabled);
  app.decorate('mode', mode);
  app.decorate('clubsEnabled', clubsEnabled);
  app.decorate(
    'clubAuthProviders',
    resolvedClubsAuth ? resolvedClubsAuth.providers() : { local: false, apple: false, google: false }
  );

  // A JSON content type on a request that has no body (older builds of the
  // front end sent that on every DELETE) is a request without a body, not an error.
  app.addHook('onRequest', async (req) => {
    // A room replacement always expects JSON, even on a lengthless stream.
    if (req.method === 'PUT' && req.routeOptions.url === '/api/room') return;
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return;
    const length = req.headers['content-length'];
    if (req.headers['transfer-encoding'] === undefined && (length === undefined || length === '0')) {
      delete req.headers['content-type'];
    }
  });

  if (clubsEnabled) {
    app.addHook('onRequest', async (req, reply) => {
      const pathname = req.url.split('?')[0];
      if (pathname !== '/api/clubs' && !pathname.startsWith('/api/clubs/')) return undefined;
      const origin = matchedAllowedOrigin(req, allowedOrigins);
      if (!origin) return undefined;
      if (req.method === 'OPTIONS') {
        for (const [k, v] of Object.entries(clubCorsHeaders(origin))) {
          reply.header(k, v);
        }
        reply.code(204).send();
        return reply;
      }
      return undefined;
    });

    app.addHook('onSend', async (req, reply, payload) => {
      const pathname = req.url.split('?')[0];
      if (pathname !== '/api/clubs' && !pathname.startsWith('/api/clubs/')) return payload;
      const origin = matchedAllowedOrigin(req, allowedOrigins);
      if (!origin) return payload;
      for (const [k, v] of Object.entries(clubCorsHeaders(origin))) {
        if (k === 'Vary') {
          const existing = reply.getHeader('vary');
          if (!existing) {
            reply.header('Vary', 'Origin');
          } else if (
            !String(existing)
              .toLowerCase()
              .split(',')
              .map((s) => s.trim())
              .includes('origin')
          ) {
            reply.header('Vary', `${existing}, Origin`);
          }
        } else {
          reply.header(k, v);
        }
      }
      return payload;
    });
  }

  const hasFrontEnd = fs.existsSync(path.join(distDir, 'index.html'));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof UserError) {
      if (err.statusCode === 429 && err.details?.retry_after) {
        reply.header('Retry-After', String(err.details.retry_after));
      }
      return reply.code(err.statusCode).send({ error: err.message, ...err.details });
    }
    if (err?.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: 'That file is larger than the 100 MB upload limit.' });
    }
    const status = Number(err?.statusCode);
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: errorMessage(err) });
    }
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ error: 'Something went wrong on the Folio server.' });
  });

  function notFoundHandler(req, reply) {
    const pathname = req.url.split('?')[0];
    if (pathname.startsWith('/api/')) {
      return reply.code(404).send({ error: 'API route not found' });
    }
    if (pathname.startsWith('/opds')) {
      return reply.code(404).type('text/plain').send('OPDS feed not found');
    }
    // Only page navigations fall back to the app shell. A missing script or
    // image stays a 404 instead of answering with HTML.
    const isPage = req.method === 'GET' && !path.extname(pathname) && !pathname.startsWith('/data/');
    if (!isPage) return reply.code(404).type('text/plain').send('Not found');
    if (!hasFrontEnd) {
      return reply.code(503).type('text/plain').send('Folio has not been built yet. Run "npm run build" first.');
    }
    return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
  }

  async function registerFrontEndStatic() {
    if (!hasFrontEnd) return;
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
      setHeaders(reply, filePath) {
        // Vite fingerprints everything under /assets, so those never change.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.html') || filePath.endsWith(`${path.sep}sw.js`)) {
          reply.header('Cache-Control', 'no-cache');
        }
      }
    });
  }

  // ── Health ──
  app.get('/api/health', async (req) => {
    if (mode === 'all' && app.authEnabled && !hasSignedSession(req)) return { ok: true };
    const authProviders = resolvedClubsAuth
      ? resolvedClubsAuth.providers()
      : { local: false, apple: false, google: false };
    if (mode === 'clubs') {
      return {
        ok: true,
        mode,
        clubsEnabled: true,
        authProviders
      };
    }
    const settings = getSettingsMap();
    return {
      ok: true,
      mode,
      clubsEnabled,
      authProviders,
      books: db.prepare('SELECT COUNT(*) as c FROM books').get().c,
      activeDirectories: db.prepare('SELECT COUNT(*) as c FROM directories WHERE enabled = 1').get().c,
      smtpConfigured: Boolean(settings.smtpHost && settings.kindleEmail),
      kindleConfigured: isKindleConfigured(settings)
    };
  });

  if (mode === 'clubs') {
    await registerFrontEndStatic();
    resolvedClubsAuth.registerClubAuthRoutes(app, { includeProfileRoutes: false });
    registerClubRoutes(app, resolvedClubsAuth, { allowedOrigins, trustProxy, mode });
    app.setNotFoundHandler(notFoundHandler);
    return app;
  }

  initPersonalLibrary();
  removeStaleDownloads();

  await app.register(multipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, fieldSize: 20 * 1024 }
  });

  await app.register(fastifyStatic, {
    root: COVER_CACHE_DIR,
    prefix: '/data/covers/',
    decorateReply: false,
    allowedPath(pathName, root) {
      if (!/^\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:jpg|jpeg|png|webp|gif)$/i.test(pathName)) return false;
      try {
        const stat = fs.lstatSync(path.join(root, pathName.slice(1)));
        return !stat.isSymbolicLink() && stat.isFile();
      } catch {
        return false;
      }
    },
    setHeaders(reply) {
      // With sign-in enabled, keep private covers out of the browser's HTTP cache so
      // SW forgetLibrary() completely removes them on sign-out.
      reply.header('Cache-Control', authEnabled ? 'private, no-store' : 'private, max-age=86400');
    }
  });

  await registerFrontEndStatic();

  // ── Book Clubs Hub ──
  if (clubsEnabled && resolvedClubsAuth) {
    resolvedClubsAuth.registerClubAuthRoutes(app, { includeProfileRoutes: false });
    registerClubRoutes(app, resolvedClubsAuth, { allowedOrigins, trustProxy, mode });
  }

  // ── OPDS 1.2 Catalog Server ──
  registerOpdsRoutes(app);

  await app.register(roomRoutes);

  // ── Shelves ──
  app.get('/api/shelves', async () => {
    return db.prepare(`
      SELECT s.*, (SELECT COUNT(*) FROM books b WHERE b.shelf_id = s.id) as book_count
      FROM shelves s
      ORDER BY s.sort_order ASC, s.created_at ASC
    `).all();
  });

  app.post('/api/shelves', async (req) => {
    const body = bodyOf(req);
    const name = text(body.name, 80, 'Shelf name');
    if (!name) throw new UserError('Shelf name is required', 400);
    const room = text(body.room, 80, 'Room') || name;
    const color = isBlank(body.color) ? '#e2729b' : hexColor(body.color, 'Shelf colour');
    const id = newId('shelf', 4);
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM shelves').get().m;
    db.prepare('INSERT INTO shelves (id, name, room, color, sort_order) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, room, color, maxOrder + 1);
    return db.prepare('SELECT *, 0 as book_count FROM shelves WHERE id = ?').get(id);
  });

  // Only an empty shelf can go, and never the last one: every book sits on a
  // shelf, and the Library view has nowhere to show a book that does not.
  app.delete('/api/shelves/:id', async (req) => {
    if (!shelfExists(req.params.id)) throw new UserError('Shelf not found', 404);
    const held = db.prepare('SELECT COUNT(*) AS c FROM books WHERE shelf_id = ?').get(req.params.id).c;
    if (held > 0) {
      throw new UserError(`Move or remove the ${held} ${held === 1 ? 'book' : 'books'} on this shelf first.`, 409);
    }
    if (db.prepare('SELECT COUNT(*) AS c FROM shelves').get().c <= 1) {
      throw new UserError('Folio needs at least one shelf. Add another before removing this one.', 409);
    }
    db.prepare('DELETE FROM shelves WHERE id = ?').run(req.params.id);
    return { ok: true };
  });

  // ── Books ──
  app.get('/api/books', async () => listBooks());

  app.post('/api/books', async (req) => {
    const b = bodyOf(req);
    const title = text(b.title, 300, 'Title');
    if (!title) throw new UserError('Title is required', 400);
    const author = text(b.author, 200, 'Author');
    const year = text(b.year, 12, 'Year');
    const isbn = text(b.isbn, 20, 'ISBN').replace(/[^0-9Xx-]/g, '');
    const pages = isBlank(b.pages) ? 300 : wholeNumber(b.pages, 1, 20000, 'Pages');
    const shelfId = isBlank(b.shelf_id) ? undefined : existingShelf(b.shelf_id);
    const spineColor = isBlank(b.spine_color) ? '' : hexColor(b.spine_color, 'Spine colour');
    const spineDark = isBlank(b.spine_dark) ? '' : hexColor(b.spine_dark, 'Spine colour');
    const sourceName = text(b.source_name, 80, 'Source');
    const marginalia = text(b.marginalia, 4000, 'Marginalia');
    const readingProgress = isBlank(b.reading_progress) ? 0 : wholeNumber(b.reading_progress, 0, 100, 'Reading progress');
    const readingStatus = isBlank(b.reading_status) ? 'unread' : text(b.reading_status, 20, 'Reading status');
    if (!READING_STATUSES.includes(readingStatus)) {
      throw new UserError('Reading status must be unread, reading, or finished.', 400);
    }
    const finishedAt = text(b.finished_at, 20, 'Finished date');
    const lentTo = text(b.lent_to, 80, 'Lent to');
    const lentAt = text(b.lent_at, 20, 'Lent date');
    const editionLabel = text(b.edition_label, 80, 'Edition');
    const series = text(b.series, 120, 'Series');
    const seriesNo = text(b.series_no, 10, 'Number in the series');
    const tags = cleanTags(b.tags);
    const cover = coverReference(b.cover_url);

    const id = newId('bk');
    // A portable shelf must never inherit access to configured private catalog hosts.
    const coverPolicy = b.shelf_import === true ? { allowPrivateHost: () => false, maxRedirects: 0 } : {};
    const localCover = cover ? await cacheCover(cover, id, coverPolicy) : '';
    try {
      if (shelfId !== undefined) existingShelf(shelfId);
      insertBook({
        id,
        title,
        author,
        year,
        isbn,
        pages,
        shelf_id: shelfId,
        cover_url: localCover || DEFAULT_COVER,
        spine_color: spineColor,
        spine_dark: spineDark,
        source_name: sourceName,
        marginalia,
        reading_progress: readingProgress,
        reading_status: readingStatus,
        finished_at: finishedAt,
        lent_to: lentTo,
        lent_at: lentAt,
        edition_label: editionLabel,
        series,
        series_no: seriesNo,
        tags
      });
    } catch (err) {
      if (localCover && localCover !== cover) dropUnusedCover(localCover);
      throw err;
    }
    return getBook(id);
  });

  app.post('/api/books/import-csv', { bodyLimit: MAX_CSV_BYTES + 1024 * 1024 }, async (req) => {
    let csvText = '';
    let shelfId;
    if (req.isMultipart()) {
      const fields = {};
      let received = false;
      for await (const part of req.parts({ limits: { fileSize: MAX_CSV_BYTES, files: 1, fields: 6 } })) {
        if (part.type === 'file') {
          if (received) {
            part.file.resume();
            continue;
          }
          received = true;
          const chunks = [];
          for await (const chunk of part.file) chunks.push(chunk);
          if (part.file.truncated) {
            throw new UserError('That CSV file is larger than the 10 MB limit.', 413);
          }
          csvText = Buffer.concat(chunks).toString('utf8');
        } else if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
      }
      if (!received) throw new UserError('Choose a Goodreads or StoryGraph .csv file to import.', 400);
      shelfId = isBlank(fields.shelf_id) ? undefined : existingShelf(fields.shelf_id);
    } else {
      const body = bodyOf(req);
      csvText = text(body.csv, MAX_CSV_BYTES, 'CSV');
      shelfId = isBlank(body.shelf_id) ? undefined : existingShelf(body.shelf_id);
    }
    return importBooksCsv(csvText, { shelfId });
  });

  app.patch('/api/books/:id', async (req) => {
    const existing = getBookRow(req.params.id);
    if (!existing) throw new UserError('Book not found', 404);
    const p = bodyOf(req);
    const changes = {};

    if ('title' in p) {
      changes.title = text(p.title, 300, 'Title');
      if (!changes.title) throw new UserError('Title is required', 400);
    }
    if ('author' in p) changes.author = text(p.author, 200, 'Author') || 'Unknown Author';
    if ('year' in p) changes.year = text(p.year, 12, 'Year');
    if ('isbn' in p) changes.isbn = text(p.isbn, 20, 'ISBN').replace(/[^0-9Xx-]/g, '');
    if ('pages' in p) changes.pages = wholeNumber(p.pages, 1, 20000, 'Pages');
    if ('spine_color' in p) changes.spine_color = hexColor(p.spine_color, 'Spine colour');
    if ('spine_dark' in p) changes.spine_dark = hexColor(p.spine_dark, 'Spine colour');
    if ('marginalia' in p) changes.marginalia = text(p.marginalia, 4000, 'Marginalia');
    if ('edition_label' in p) changes.edition_label = text(p.edition_label, 80, 'Edition') || 'Hardcover';
    if ('series' in p) changes.series = text(p.series, 120, 'Series');
    if ('series_no' in p) changes.series_no = text(p.series_no, 10, 'Number in the series');
    if ('tags' in p) changes.tags = cleanTags(p.tags);
    if ('reading_progress' in p) changes.reading_progress = wholeNumber(p.reading_progress, 0, 100, 'Reading progress');
    if ('reading_status' in p) {
      if (!READING_STATUSES.includes(p.reading_status)) {
        throw new UserError('Reading status must be unread, reading, or finished.', 400);
      }
      changes.reading_status = p.reading_status;
    }
    if ('finished_at' in p) changes.finished_at = text(p.finished_at, 20, 'Finished date');
    if ('lent_to' in p) changes.lent_to = text(p.lent_to, 80, 'Lent to');
    if ('lent_at' in p) changes.lent_at = text(p.lent_at, 20, 'Lent date');
    if ('kindle_status' in p) {
      if (!KINDLE_STATUSES.includes(p.kindle_status)) throw new UserError('Unknown Kindle status.', 400);
      changes.kindle_status = p.kindle_status;
    }
    const movesShelf = 'shelf_id' in p;
    const newShelf = movesShelf ? existingShelf(p.shelf_id) : existing.shelf_id;
    const position = 'slot_index' in p ? wholeNumber(p.slot_index, 0, 100000, 'Slot') : null;
    const hasCoverField = 'cover_url' in p;
    const cover = hasCoverField ? coverReference(p.cover_url) : '';
    const fetchedCover = hasCoverField && cover ? await cacheCover(cover, existing.id) : '';

    let current;
    try {
      transaction(() => {
        current = getBookRow(req.params.id);
        if (!current) throw new UserError('Book not found', 404);
        if (movesShelf) existingShelf(newShelf);
        if (hasCoverField) {
          // Blank resets to the stock cover. An image that cannot be fetched leaves the current cover alone.
          changes.cover_url = cover ? fetchedCover || current.cover_url : DEFAULT_COVER;
        }
        const keys = Object.keys(changes);
        if (keys.length > 0) {
          db.prepare(`UPDATE books SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
            .run(...keys.map((k) => changes[k]), current.id);
        }
        if (movesShelf && newShelf !== current.shelf_id) {
          // A book that changes shelf goes to the end of its new shelf.
          db.prepare('UPDATE books SET shelf_id = ?, slot_index = ? WHERE id = ?')
            .run(newShelf, nextSlotIndex(newShelf), current.id);
          normalizeSlots(current.shelf_id);
        }
        if (position !== null) moveBookToPosition(current.id, position);
      });
    } catch (err) {
      if (fetchedCover && fetchedCover !== cover) dropUnusedCover(fetchedCover);
      throw err;
    }

    if ('cover_url' in changes && changes.cover_url !== current.cover_url) dropUnusedCover(current.cover_url);
    return getBook(current.id);
  });

  // Move a book along its shelf: { delta: -1 | 1 } or { position: n }.
  app.post('/api/books/:id/reorder', async (req) => {
    const existing = getBookRow(req.params.id);
    if (!existing) throw new UserError('Book not found', 404);
    const body = bodyOf(req);
    let position;
    if ('position' in body) {
      position = wholeNumber(body.position, 0, 100000, 'Position');
    } else if ('delta' in body) {
      const delta = wholeNumber(body.delta, -100000, 100000, 'Delta');
      const order = transaction(() => normalizeSlots(existing.shelf_id));
      position = order.indexOf(existing.id) + delta;
    } else {
      throw new UserError('Send either delta or position.', 400);
    }
    moveBookToPosition(existing.id, position);
    return getBook(existing.id);
  });

  app.delete('/api/books/:id', async (req) => {
    const existing = getBookRow(req.params.id);
    if (!existing) throw new UserError('Book not found', 404);
    const file = resolveBookFile(existing);
    transaction(() => {
      db.prepare('DELETE FROM books WHERE id = ?').run(existing.id);
      normalizeSlots(existing.shelf_id);
    });
    if (file) removeQuietly(file);
    dropUnusedCover(existing.cover_url);
    return { ok: true };
  });

  // Upload an EPUB or PDF straight from a phone or desktop
  app.post('/api/books/upload', async (req) => {
    if (!req.isMultipart()) throw new UserError('Send the file as multipart form data.', 400);
    const id = newId('bk');
    const partPath = path.join(EPUB_DIR, `${id}.part`);
    let coverUrl = '';
    let shelved = false;

    try {
      const { fields, originalName } = await receiveBookFile(req, partPath);
      const kind = sniffBookFile(partPath);
      if (kind !== 'epub' && kind !== 'pdf') {
        throw new UserError('That file is not an EPUB or a PDF.', 415);
      }
      const shelfId = isBlank(fields.shelf_id) ? undefined : existingShelf(fields.shelf_id);

      // What the book says about itself fills in whatever the form left blank.
      const inside = kind === 'epub' ? await epubDetails(partPath) : null;
      const title = text(fields.title, 300, 'Title') || inside?.title || titleFromFileName(originalName) || 'Untitled upload';
      const author = text(fields.author, 200, 'Author') || inside?.author || '';
      const sourceName = kind === 'pdf' ? 'Uploaded PDF' : 'Uploaded EPUB';

      // The same book, shelved earlier without a file (added by ISBN, say),
      // gets this file. No second copy is shelved.
      const twin = findFilelessTwin({ title, author, isbn: inside?.isbn });
      // The file's own cover is kept unless that book already has real artwork.
      if (inside?.cover && (!twin || hasStandInCover(twin))) coverUrl = storeCoverImage(twin?.id ?? id, inside.cover);
      if (twin) {
        storeBookFile(twin, partPath, kind, sourceName);
        shelved = true;
        enrichShelvedBook(twin, { year: inside?.year, isbn: inside?.isbn, series: inside?.series, seriesNo: inside?.seriesNo, coverUrl });
        dropFromTbr(twin);
        return { ...getBook(twin.id), filled_existing: true };
      }

      // The page asks first when this would be a second copy of a book that has its file.
      const copy = fields.on_duplicate === 'ask' ? findShelvedCopy({ title, author, isbn: inside?.isbn }) : null;
      if (copy) {
        throw new UserError(`“${copy.title}” is already in your library.`, 409, {
          duplicate: { id: copy.id, title: copy.title }
        });
      }

      if (shelfId !== undefined) existingShelf(shelfId);
      const finalPath = path.join(EPUB_DIR, `${id}.${kind}`);
      fs.renameSync(partPath, finalPath);
      insertBook({
        id,
        title,
        author: author || 'Uploaded Edition',
        year: inside?.year,
        isbn: inside?.isbn,
        pages: 320,
        shelf_id: shelfId,
        cover_url: coverUrl || DEFAULT_UPLOAD_COVER,
        epub_path: path.basename(finalPath),
        file_size_bytes: fs.statSync(finalPath).size,
        source_name: sourceName,
        kindle_status: 'ready',
        edition_label: kind === 'pdf' ? 'Digital PDF' : 'Digital EPUB',
        series: inside?.series,
        series_no: inside?.seriesNo
      });
      shelved = true;
      dropFromTbr({ title, author, isbn: inside?.isbn });
      return getBook(id);
    } catch (err) {
      removeQuietly(partPath);
      if (!shelved) {
        removeQuietly(path.join(EPUB_DIR, `${id}.epub`));
        removeQuietly(path.join(EPUB_DIR, `${id}.pdf`));
        dropUnusedCover(coverUrl);
      }
      throw err;
    }
  });

  // Give a shelved book its file, or replace the one it has.
  app.post('/api/books/:id/file', async (req) => {
    if (!getBookRow(req.params.id)) throw new UserError('Book not found', 404);
    if (!req.isMultipart()) throw new UserError('Send the file as multipart form data.', 400);
    const partPath = path.join(EPUB_DIR, `${newId('up')}.part`);
    let coverUrl = '';

    try {
      await receiveBookFile(req, partPath);
      const kind = sniffBookFile(partPath);
      if (kind !== 'epub' && kind !== 'pdf') {
        throw new UserError('That file is not an EPUB or a PDF.', 415);
      }
      const inside = kind === 'epub' ? await epubDetails(partPath) : null;

      // Looked up again here: the book may have been removed while the file was arriving.
      const book = getBookRow(req.params.id);
      if (!book) throw new UserError('Book not found', 404);
      if (inside?.cover && hasStandInCover(book)) coverUrl = storeCoverImage(book.id, inside.cover);
      storeBookFile(book, partPath, kind, kind === 'pdf' ? 'Uploaded PDF' : 'Uploaded EPUB');
      enrichShelvedBook(book, { year: inside?.year, isbn: inside?.isbn, series: inside?.series, seriesNo: inside?.seriesNo, coverUrl });
      dropFromTbr(book);
      return getBook(book.id);
    } catch (err) {
      removeQuietly(partPath);
      dropUnusedCover(coverUrl);
      throw err;
    }
  });

  // A new cover picture for a book, sent as a file.
  app.post('/api/books/:id/cover', async (req) => {
    const existing = getBookRow(req.params.id);
    if (!existing) throw new UserError('Book not found', 404);
    if (!req.isMultipart()) throw new UserError('Send the picture as multipart form data.', 400);

    const part = await req.file({ limits: { fileSize: MAX_COVER_BYTES, files: 1 } });
    if (!part) throw new UserError('Choose a picture to upload.', 400);
    let body;
    try {
      body = await part.toBuffer();
    } catch (err) {
      if (err?.code === 'FST_REQ_FILE_TOO_LARGE') throw new UserError('That picture is larger than 8 MB.', 413);
      throw err;
    }
    // Judged by its first bytes. An SVG, which can carry scripts, is not accepted.
    const coverUrl = storeCoverImage(existing.id, body);
    if (!coverUrl) throw new UserError('That file is not a JPEG, PNG, WebP or GIF picture.', 415);

    const changed = db.prepare('UPDATE books SET cover_url = ? WHERE id = ?').run(coverUrl, existing.id).changes;
    if (!changed) {
      // The book was removed while the picture was arriving.
      dropUnusedCover(coverUrl);
      throw new UserError('Book not found', 404);
    }
    if (coverUrl !== existing.cover_url) dropUnusedCover(existing.cover_url);
    return getBook(existing.id);
  });

  // ── Reading: an EPUB's details and chapters as plain text ──
  // The book's own HTML, styles and scripts never reach the browser.
  app.get('/api/books/:id/preview', async (req) => {
    const info = await readEpubInfo(previewFile(req.params.id));
    const { read_chapter: chapter, read_block: block } = getBookRow(req.params.id) ?? {};
    return { ...info, place: { chapter: chapter ?? 0, block: block ?? 0 } };
  });

  // Where the reader was left, so that any device opens the book at the same page.
  app.put('/api/books/:id/place', async (req) => {
    const body = bodyOf(req);
    const changed = db.prepare('UPDATE books SET read_chapter = ?, read_block = ? WHERE id = ?').run(
      wholeNumber(body.chapter, 0, 100000, 'Chapter'),
      wholeNumber(body.block, 0, 100000, 'Paragraph'),
      req.params.id
    ).changes;
    if (!changed) throw new UserError('Book not found', 404);
    return { ok: true };
  });

  app.get('/api/books/:id/preview/:index', async (req) => {
    const file = previewFile(req.params.id);
    if (!/^\d{1,6}$/.test(req.params.index)) throw new UserError('That chapter does not exist.', 404);
    return readEpubChapter(file, Number(req.params.index));
  });

  app.get('/api/books/:id/download', async (req, reply) => {
    const book = getBookRow(req.params.id);
    const file = resolveBookFile(book);
    if (!file) throw new UserError('No local EPUB stored for this book yet', 404);
    const ext = path.extname(file).toLowerCase();
    // ?inline=1 opens a PDF in the browser's own reader. An EPUB is always a download.
    const inline = ext === '.pdf' && req.query?.inline === '1';
    reply.header('Content-Security-Policy', DOWNLOAD_CSP);
    reply.header('Content-Disposition', dispositionHeader(`${safeFileBase(book.title)}${ext}`, inline ? 'inline' : 'attachment'));
    reply.header('Content-Type', ext === '.pdf' ? 'application/pdf' : 'application/epub+zip');
    reply.header('Content-Length', fs.statSync(file).size);
    return reply.send(fs.createReadStream(file));
  });

  app.post('/api/books/:id/send-kindle', async (req) => {
    const book = getBookRow(req.params.id);
    if (!book) throw new UserError('Book not found', 404);
    const result = await deliverBookToKindle(book);
    db.prepare("UPDATE books SET kindle_status = 'sent' WHERE id = ?").run(book.id);
    return { ok: true, ...result };
  });

  // ── ISBN lookup ──
  app.get('/api/isbn/:isbn', async (req) => {
    const found = await lookupIsbn(req.params.isbn);
    if (!found) throw new UserError('No book matched that ISBN on OpenLibrary', 404);
    return found;
  });

  // ── Directories (built-in + custom OPDS / folders / Shelfmark / Readarr) ──
  app.get('/api/directories', async () => {
    return db.prepare('SELECT * FROM directories ORDER BY built_in DESC, created_at ASC').all().map(publicDirectory);
  });

  app.post('/api/directories', async (req) => {
    const body = bodyOf(req);
    const name = text(body.name, 80, 'Directory name');
    const kind = text(body.kind, 40, 'Directory kind');
    if (!name || !kind) throw new UserError('Directory name and kind are required', 400);
    if (!USER_DIRECTORY_KINDS.includes(kind)) throw new UserError('That kind of directory cannot be added.', 400);
    const url = validateDirectoryLocation(kind, body.url);
    const apiKey = text(body.api_key, 500, 'API key');
    if (/[^\x20-\x7e]/.test(apiKey)) throw new UserError('API key contains unsupported characters.', 400);

    const id = newId('dir', 4);
    db.prepare(`
      INSERT INTO directories (id, name, kind, url, api_key, username, password, enabled, built_in, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
    `).run(
      id,
      name,
      kind,
      url,
      apiKey,
      text(body.username, 200, 'Username'),
      isBlank(body.password) ? '' : String(body.password).slice(0, 500),
      text(body.description, 300, 'Description')
    );
    clearSearchCache();
    clearPeekCache();
    return publicDirectory(db.prepare('SELECT * FROM directories WHERE id = ?').get(id));
  });

  app.patch('/api/directories/:id', async (req) => {
    const existing = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
    if (!existing) throw new UserError('Directory not found', 404);
    const p = bodyOf(req);
    const changes = {};

    if ('enabled' in p) changes.enabled = p.enabled && p.enabled !== '0' && p.enabled !== 'false' ? 1 : 0;

    // Built-in sources can be paused, nothing more.
    if (!existing.built_in) {
      if ('name' in p) {
        changes.name = text(p.name, 80, 'Directory name');
        if (!changes.name) throw new UserError('Directory name is required', 400);
      }
      if ('url' in p) changes.url = validateDirectoryLocation(existing.kind, p.url);
      if ('username' in p) changes.username = text(p.username, 200, 'Username');
      if ('description' in p) changes.description = text(p.description, 300, 'Description');
      // The masked placeholder means "unchanged".
      if ('api_key' in p && p.api_key !== SECRET_MASK) {
        const apiKey = text(p.api_key, 500, 'API key');
        if (/[^\x20-\x7e]/.test(apiKey)) throw new UserError('API key contains unsupported characters.', 400);
        changes.api_key = apiKey;
      }
      if ('password' in p && p.password !== SECRET_MASK) {
        changes.password = isBlank(p.password) ? '' : String(p.password).slice(0, 500);
      }
      // Changing a directory's origin clears stored secrets unless fresh ones were supplied,
      // so masked credentials cannot be redirected to a different host/port.
      if ('url' in changes && existing.kind !== 'local_folder' && originOf(changes.url) !== originOf(existing.url)) {
        if (!('api_key' in changes)) changes.api_key = '';
        if (!('password' in changes)) changes.password = '';
      }
    }

    const keys = Object.keys(changes);
    if (keys.length > 0) {
      db.prepare(`UPDATE directories SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map((k) => changes[k]), existing.id);
      clearSearchCache();
      clearPeekCache();
    }
    return publicDirectory(db.prepare('SELECT * FROM directories WHERE id = ?').get(existing.id));
  });

  app.delete('/api/directories/:id', async (req) => {
    const existing = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
    if (!existing) throw new UserError('Directory not found', 404);
    if (existing.built_in) throw new UserError('Disable built-in directories instead of deleting them', 400);
    db.prepare('DELETE FROM directories WHERE id = ?').run(existing.id);
    clearSearchCache();
    clearPeekCache();
    return { ok: true };
  });

  app.post('/api/directories/:id/test', async (req) => {
    const dir = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
    if (!dir) throw new UserError('Directory not found', 404);
    return testDirectoryConnection(dir);
  });

  // ── Unified multi-directory search ──
  app.get('/api/search', async (req) => {
    const { scope, query } = extractDigScope(req.query?.q, req.query?.scope);
    const sourceFilter = String(req.query?.source ?? 'all');

    const dirs =
      sourceFilter === 'all'
        ? db.prepare('SELECT * FROM directories WHERE enabled = 1 ORDER BY built_in DESC, created_at ASC').all()
        : db.prepare('SELECT * FROM directories WHERE id = ? AND enabled = 1').all(sourceFilter);

    const settled = await Promise.all(
      dirs.map(async (dir) => {
        try {
          const items = await searchDirectory(dir, query, { scope });
          return { sourceId: dir.id, sourceName: dir.name, ok: true, error: null, items };
        } catch (err) {
          return {
            sourceId: dir.id,
            sourceName: dir.name,
            ok: false,
            error: errorMessage(err).slice(0, 160),
            items: []
          };
        }
      })
    );

    // When browsing without a query, deal sources out in turn so no single catalog fills the first screen.
    // When searching, rank by fuzzy match relevance while keeping gentle source-rank diversity.
    let results;
    if (!query) {
      results = [];
      const longest = Math.max(0, ...settled.map((s) => s.items.length));
      for (let i = 0; i < longest; i++) {
        for (const source of settled) {
          if (i < source.items.length) results.push(source.items[i]);
        }
      }
    } else {
      const scored = [];
      settled.forEach((source, sourceIdx) => {
        source.items.forEach((item, rankInSource) => {
          const match = scoreSearchResult(item, query, scope);
          // Combine fuzzy relevance with a small per-source position penalty so equally strong hits interleave.
          const combined = match.score + (match.exact ? 12 : 0) - rankInSource * 1.5;
          scored.push({ item, combined, rankInSource, sourceIdx });
        });
      });
      scored.sort((a, b) => b.combined - a.combined || a.rankInSource - b.rankInSource || a.sourceIdx - b.sourceIdx);
      results = scored.map(({ item }) => item);
    }

    const sources = settled.map(({ sourceId, sourceName, ok, error, items }) => ({
      sourceId,
      sourceName,
      ok,
      count: items.length,
      error
    }));

    const suggestion = suggestDigCorrection(query, results, scope);

    return { query, scope, results, sources, suggestion };
  });

  // Artwork for a search result, fetched here so the page never has to ask the
  // catalog itself. Only links that a search handed out are fetched.
  app.get('/api/search/cover', async (req, reply) => {
    const image = await fetchOfferedCover(typeof req.query?.url === 'string' ? req.query.url : '');
    reply.header('Content-Type', image.type);
    reply.header('Cache-Control', authEnabled ? 'private, no-store' : 'private, max-age=86400');
    return reply.send(image.body);
  });

  // The first pages of a search result, before anyone decides to fetch it.
  app.post('/api/search/peek', async (req) => peekAtBook(req.body));

  // What a book is about, for a result whose catalog sent no description along.
  app.get('/api/search/about', async (req) => ({
    description: await describeWork(typeof req.query?.work === 'string' ? req.query.work : '')
  }));

  // ── To be read ──
  app.get('/api/tbr', async () => listTbr());

  app.post('/api/tbr', async (req) => addToTbr(req.body));

  app.delete('/api/tbr/:id', async (req) => {
    deleteFromTbr(req.params.id);
    return { ok: true };
  });

  // ── Acquisition queue ──
  app.get('/api/queue', async () => {
    return db.prepare('SELECT * FROM queue_jobs ORDER BY created_at DESC, rowid DESC LIMIT 40').all();
  });

  app.post('/api/acquire', async (req) => enqueueAcquisition(req.body));

  // ── Settings ──
  app.get('/api/settings', async () => publicSettings());

  app.put('/api/settings', async (req) => {
    const body = bodyOf(req);
    const patch = {};

    // Internal keys (prefixed with `_` or `internal.`) are never writable via /api/settings.
    for (const key of SETTING_KEYS) {
      if (key.startsWith('_') || !(key in body)) continue;
      const value = body[key];
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        throw new UserError(`${key} must be text.`, 400);
      }
      patch[key] = key === 'smtpPass' ? String(value) : String(value).trim();
    }

    const currentSettings = getSettingsMap();
    if (patch.smtpPass === SECRET_MASK) delete patch.smtpPass;
    if (patch.kindleEmail && (patch.kindleEmail.length > 254 || !SIMPLE_EMAIL.test(patch.kindleEmail))) {
      throw new UserError('That Kindle address does not look like an email address.', 400);
    }
    if (patch.smtpFrom && (patch.smtpFrom.length > 254 || !SIMPLE_EMAIL.test(patch.smtpFrom))) {
      throw new UserError('That sender address does not look like an email address.', 400);
    }
    if ('smtpUser' in patch && (patch.smtpUser.length > 254 || /[\r\n\0]/.test(patch.smtpUser))) {
      throw new UserError('SMTP username is invalid.', 400);
    }
    if ('smtpPass' in patch && (patch.smtpPass.length > 500 || /[\r\n\0]/.test(patch.smtpPass))) {
      throw new UserError('SMTP password is invalid.', 400);
    }
    if ('smtpHost' in patch && patch.smtpHost) {
      if (patch.smtpHost.length > 253 || /[\s/@\x00-\x1f\x7f]/.test(patch.smtpHost)) {
        throw new UserError('SMTP host should be a server name such as smtp.gmail.com.', 400);
      }
      const bareSmtp = patch.smtpHost.replace(/^\[|\]$/g, '');
      if (net.isIP(bareSmtp) && classifyAddress(bareSmtp) === 'blocked') {
        throw new UserError('That address is reserved and cannot be used as an SMTP host.', 400);
      }
    }
    const smtpHostChanged =
      'smtpHost' in patch && patch.smtpHost.toLowerCase() !== currentSettings.smtpHost.toLowerCase();
    const clearSmtpEnv =
      (smtpHostChanged && !('smtpPass' in patch)) ||
      ('smtpPass' in patch && patch.smtpPass === '');
    if (smtpHostChanged && !('smtpPass' in patch)) {
      patch.smtpPass = '';
    }
    if ('smtpPort' in patch) {
      const port = patch.smtpPort === '' ? 587 : Number(patch.smtpPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new UserError('SMTP port must be a number between 1 and 65535.', 400);
      }
      patch.smtpPort = String(port);
    }
    if ('autoSendKindle' in patch) {
      patch.autoSendKindle = patch.autoSendKindle === 'true' ? 'true' : 'false';
    }
    if ('cwaIngestDir' in patch && patch.cwaIngestDir) {
      const resolvedIngest = validateServerDirPath(patch.cwaIngestDir, 'cwa_ingest');
      // Saving the default back stores nothing, so the folder keeps following CWA_INGEST_DIR.
      patch.cwaIngestDir = resolvedIngest === CWA_INGEST_DIR ? '' : resolvedIngest;
    }

    const nextSmtpHost = ('smtpHost' in patch ? patch.smtpHost : currentSettings.smtpHost).trim();
    const nextSmtpPass = 'smtpPass' in patch ? patch.smtpPass : currentSettings.smtpPass;
    transaction(() => {
      setSettingsMap(patch);
      if (clearSmtpEnv || (Boolean(nextSmtpPass) && !nextSmtpHost)) {
        db.prepare(
          "INSERT INTO settings (key, value) VALUES ('internal.smtpPassCleared', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
        ).run();
      } else if ('smtpPass' in patch && patch.smtpPass !== '' && nextSmtpHost) {
        db.prepare("DELETE FROM settings WHERE key = 'internal.smtpPassCleared'").run();
      }
    });
    return publicSettings();
  });

  app.post('/api/settings/test-kindle', async () => ({ ok: true, ...(await sendKindleTest()) }));

  app.setNotFoundHandler(notFoundHandler);

  return app;
}
