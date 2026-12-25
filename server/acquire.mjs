// The acquisition queue: download or copy a book file, check that it really is
// a book, cache its cover, shelve it, and hand it to the Kindle pipeline.

import fs from 'node:fs';
import path from 'node:path';
import { EPUB_DIR, db, getBookRow, getSettingsMap, insertBook, newId, shelfExists } from './db.mjs';
import { coverSource, directoryFetchOptions, findDirectory, privateHostPolicy, resolveLocalFile } from './directories.mjs';
import { UserError, errorMessage } from './errors.mjs';
import { copyToCwaIngest, deliverBookToKindle, usesCwa } from './kindle.mjs';
import {
  DEFAULT_COVER,
  LOCAL_COVER,
  MAX_COVER_BYTES,
  dropFromTbr,
  dropUnusedCover,
  enrichShelvedBook,
  epubDetails,
  findFilelessTwin,
  imageExtension,
  removeQuietly,
  storeBookFile,
  storeCoverImage
} from './library.mjs';
import { downloadToFile, fetchBuffer, parseHttpUrl } from './net.mjs';

const MAX_BOOK_BYTES = 200 * 1024 * 1024;
const MAX_SEARCH_COVER_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_INTERSTITIAL_BYTES = 512 * 1024;
const MAX_CONCURRENT_JOBS = 2;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

// ── File checks ──

/** 'epub' | 'pdf' | 'html' | 'unknown', judged by the file's first bytes rather than its name. */
export function sniffBookFile(filePath) {
  const head = Buffer.alloc(1024);
  let length = 0;
  const fd = fs.openSync(filePath, 'r');
  try {
    length = fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const bytes = head.subarray(0, length);
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'epub';
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (text.startsWith('<!doctype') || text.startsWith('<html') || text.startsWith('<?xml') || text.includes('<html')) return 'html';
  return 'unknown';
}

/** Linear-time extraction of `url=...` from a `<meta http-equiv="refresh" content="...">` attribute. */
function extractRefreshUrl(content) {
  const text = String(content || '');
  const lower = text.toLowerCase();
  let pos = 0;
  while ((pos = lower.indexOf('url', pos)) >= 0) {
    if (pos > 0 && /[a-z0-9_-]/.test(lower[pos - 1])) {
      pos += 3;
      continue;
    }
    let i = pos + 3;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== '=') {
      pos = i;
      continue;
    }
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    const quote = text[i] === '"' || text[i] === "'" ? text[i++] : '';
    while (i < text.length && /\s/.test(text[i])) i++;
    let end = i;
    while (end < text.length && text[end] !== quote && text[end] !== '"' && text[end] !== "'" && !/\s/.test(text[end])) {
      end++;
    }
    if (end > i) return text.slice(i, end);
    pos = i;
  }
  return '';
}

/**
 * Some catalogs answer a download link with a small "your download has started"
 * page that forwards to the real file. Returns that same-site target, if any.
 */
export function findInterstitialTarget(html, pageUrl) {
  const snippet = String(html || '').slice(0, MAX_INTERSTITIAL_BYTES);
  let target = '';
  // Scan <meta ...> tags without crossing '<' so malformed input stays strictly O(N).
  for (const [tag] of snippet.matchAll(/<meta\b[^<>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*(?:"refresh"|'refresh'|refresh(?=[\s/>]|$))/i.test(tag)) continue;
    const content = tag.match(/\bcontent\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\bcontent\s*=\s*'([^']*)'/i)?.[1];
    target = extractRefreshUrl(content);
    if (target) break;
  }
  if (!target) return '';
  try {
    const page = new URL(pageUrl);
    const next = new URL(target.replaceAll('&amp;', '&'), page);
    return next.protocol === page.protocol && next.host === page.host ? next.toString() : '';
  } catch {
    return '';
  }
}

/**
 * Downloads a book to destPath and returns its kind ('epub' or 'pdf').
 * A web page in place of the file fails with a clear message.
 */
async function fetchBookFile(url, destPath, fetchOptions, onProgress) {
  const options = { ...fetchOptions, maxBytes: MAX_BOOK_BYTES, onProgress };
  let download = await downloadToFile(url, destPath, options);
  let kind = sniffBookFile(destPath);

  if (kind === 'html' && download.bytes <= MAX_INTERSTITIAL_BYTES) {
    const next = findInterstitialTarget(fs.readFileSync(destPath, 'utf8'), download.url);
    if (next) {
      download = await downloadToFile(next, destPath, options);
      kind = sniffBookFile(destPath);
    }
  }

  if (kind !== 'epub' && kind !== 'pdf') {
    removeQuietly(destPath);
    throw new UserError(
      kind === 'html'
        ? 'The source sent a web page instead of a book file. It may need a sign-in or a manual download.'
        : 'The downloaded file is not an EPUB or a PDF.',
      502
    );
  }
  return kind;
}

/**
 * Stores a cover image under the cover cache and returns its local URL.
 * Returns '' when there is no usable image, so the caller can fall back.
 */
export async function cacheCover(coverUrl, bookId, fetchOptions = {}) {
  const ref = String(coverUrl || '').trim();
  if (!ref) return '';
  if (LOCAL_COVER.test(ref)) return ref;
  if (!/^https?:\/\//i.test(ref)) return '';
  try {
    const { body } = await fetchBuffer(ref, {
      allowPrivateHost: privateHostPolicy(),
      ...fetchOptions,
      headers: { Accept: 'image/*' },
      maxBytes: MAX_COVER_BYTES,
      timeoutMs: 6000
    });
    return storeCoverImage(bookId, body);
  } catch {
    return '';
  }
}

/**
 * Fetches a search result's artwork on the page's behalf. Some catalogs refuse
 * an image that another site's page asks for, and a private catalog wants its
 * password, which only the server holds. Only a link that a search handed out
 * is fetched, and only an image is passed on. Resolves to { body, type }.
 */
export async function fetchOfferedCover(coverUrl) {
  const sourceId = coverSource(coverUrl);
  if (sourceId === undefined) throw new UserError('That cover is not part of a recent search.', 404);

  let body;
  try {
    ({ body } = await fetchBuffer(coverUrl, {
      ...coverFetchOptionsFor({ sourceId, coverUrl }),
      headers: { Accept: 'image/*' },
      maxBytes: MAX_SEARCH_COVER_BYTES,
      timeoutMs: 8000
    }));
  } catch (err) {
    throw new UserError(`The cover could not be fetched: ${errorMessage(err)}`, 502);
  }
  const ext = imageExtension(body);
  // As in cacheCover, anything tiny is a "no cover" placeholder.
  if (!ext || body.length < 256) throw new UserError('The catalog has no usable image for that cover.', 502);
  return { body, type: IMAGE_TYPES[ext] };
}

// ── Request validation ──

function text(value, max) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function schemeOf(downloadUrl) {
  if (!downloadUrl) return 'none';
  const scheme = downloadUrl.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (scheme === 'http' || scheme === 'https') return 'http';
  if (scheme === 'local') return 'local';
  // Search results from these two are catalog records: Folio shelves the
  // metadata and leaves the download to those apps.
  if (scheme === 'shelfmark' || scheme === 'readarr') return 'handoff';
  return 'unsupported';
}

export function parseRequest(raw, settings) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Send the search result as a JSON object.', 400);
  }
  const title = text(raw.title, 300);
  if (!title) throw new UserError('Book title is required', 400);

  const downloadUrl = typeof raw.downloadUrl === 'string' ? raw.downloadUrl.trim() : '';
  if (downloadUrl.length > 2000) throw new UserError('That download link is too long.', 400);
  const scheme = schemeOf(downloadUrl);
  if (scheme === 'unsupported') throw new UserError('That download link is not one Folio can fetch.', 400);
  if (scheme === 'http') parseHttpUrl(downloadUrl);

  let shelfId;
  if (raw.shelfId !== undefined && raw.shelfId !== null && raw.shelfId !== '') {
    if (typeof raw.shelfId !== 'string' || !shelfExists(raw.shelfId)) throw new UserError('That shelf does not exist.', 400);
    shelfId = raw.shelfId;
  }

  const pages = Math.round(Number(raw.pages));
  return {
    title,
    author: text(raw.author, 200) || 'Unknown Author',
    year: text(raw.year, 12),
    isbn: text(raw.isbn, 20).replace(/[^0-9Xx-]/g, ''),
    pages: Number.isFinite(pages) && pages > 0 ? Math.min(pages, 20000) : 320,
    coverUrl: typeof raw.coverUrl === 'string' ? raw.coverUrl.trim().slice(0, 2000) : '',
    downloadUrl,
    scheme,
    format: text(raw.format, 20) || 'EPUB3',
    sourceId: text(raw.sourceId, 80),
    sourceName: text(raw.sourceName, 80) || 'Public Directory',
    spineColor: typeof raw.spineColor === 'string' && HEX_COLOR.test(raw.spineColor) ? raw.spineColor : '',
    spineDark: typeof raw.spineDark === 'string' && HEX_COLOR.test(raw.spineDark) ? raw.spineDark : '',
    shelfId,
    autoKindle: typeof raw.autoKindle === 'boolean' ? raw.autoKindle : settings.autoSendKindle === 'true'
  };
}

// ── Queue ──

const waiting = [];
let running = 0;

function setJob(jobId, status, progress, error = '') {
  db.prepare("UPDATE queue_jobs SET status = ?, progress = ?, error = ?, updated_at = datetime('now') WHERE id = ?")
    .run(status, progress, error, jobId);
}

// The download takes the bar from the first of these to the second; checking and shelving the book do the rest.
const DOWNLOAD_STARTS = 15;
const DOWNLOAD_ENDS = 75;
const PROGRESS_EVERY_MS = 250;

/** Writes a download's progress to its job, but not for every few bytes that arrive. */
function progressReporter(jobId) {
  let written = DOWNLOAD_STARTS;
  let writtenAt = 0;
  return (bytes, total) => {
    const progress = DOWNLOAD_STARTS + Math.floor((DOWNLOAD_ENDS - DOWNLOAD_STARTS) * Math.min(1, bytes / total));
    if (progress <= written || Date.now() - writtenAt < PROGRESS_EVERY_MS) return;
    written = progress;
    writtenAt = Date.now();
    setJob(jobId, 'downloading', progress);
  };
}

function pump() {
  while (running < MAX_CONCURRENT_JOBS && waiting.length > 0) {
    const next = waiting.shift();
    running += 1;
    runJob(next)
      // runJob reports its own failures; this only keeps a bug in that
      // reporting from becoming an unhandled rejection that stops the server.
      .catch((err) => console.error(`[folio] queue job ${next.jobId} ended abnormally:`, err))
      .finally(() => {
        running -= 1;
        pump();
      });
  }
}

/** Resolves once every queued job has finished. Used on shutdown and by the tests. */
export async function whenQueueIdle() {
  while (running > 0 || waiting.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A link from one of the user's own catalogs is fetched as that catalog, while it is switched on. */
export function fetchOptionsFor(item) {
  const dir = findDirectory(item.sourceId);
  if (dir && dir.enabled && !dir.built_in && dir.kind === 'opds') return directoryFetchOptions(dir);
  return { allowPrivateHost: privateHostPolicy() };
}

/**
 * Cover images may also come from Shelfmark or Readarr, which host previews
 * behind their API key — but only for the exact offered URL (re-checked on
 * every redirect hop), preventing authenticated blind SSRF or redirect pivots.
 */
export function coverFetchOptionsFor(item) {
  const dir = findDirectory(item.sourceId);
  if (!dir || !dir.enabled || dir.built_in) return { allowPrivateHost: privateHostPolicy() };
  if (dir.kind === 'opds') return directoryFetchOptions(dir);
  if (dir.kind === 'shelfmark' || dir.kind === 'readarr') {
    if (item.coverUrl && coverSource(item.coverUrl) === item.sourceId) {
      const dirOpts = directoryFetchOptions(dir);
      const isApprovedHop = (url) => Boolean(url) && (url.href === item.coverUrl || coverSource(url.href) === item.sourceId);
      return {
        ...dirOpts,
        allowPrivateHost: (hostname, url) => isApprovedHop(url) && dirOpts.allowPrivateHost(hostname, url),
        authHeaders: (url) => (isApprovedHop(url) ? dirOpts.authHeaders(url) : {})
      };
    }
    return { allowPrivateHost: () => false };
  }
  return { allowPrivateHost: privateHostPolicy() };
}

async function runJob({ jobId, bookId, item }) {
  const partPath = path.join(EPUB_DIR, `${bookId}.part`);
  let filePath = '';
  let kind = '';
  let cover = '';
  let ownCover = null;
  let fallbackCover = null;
  let shelved = false;
  try {
    setJob(jobId, 'downloading', DOWNLOAD_STARTS);

    if (item.scheme === 'local') {
      const source = resolveLocalFile(item.downloadUrl);
      await fs.promises.copyFile(source, partPath);
      // Judged by its contents like any download: a renamed file is not a book.
      kind = sniffBookFile(partPath);
      if (kind !== 'epub' && kind !== 'pdf') throw new UserError('That file is not an EPUB or a PDF.', 415);
      // A file from a folder arrives with nothing but its name. What the book
      // says about itself is better than a title guessed from that.
      const inside = kind === 'epub' ? await epubDetails(partPath) : null;
      if (inside) {
        item = {
          ...item,
          title: inside.title || item.title,
          author: inside.author || item.author,
          year: inside.year || item.year,
          isbn: inside.isbn || item.isbn,
          series: inside.series,
          seriesNo: inside.seriesNo
        };
        ownCover = inside.cover;
        db.prepare('UPDATE queue_jobs SET title = ?, author = ? WHERE id = ?').run(item.title, item.author, jobId);
      }
    } else if (item.scheme === 'http') {
      kind = await fetchBookFile(item.downloadUrl, partPath, fetchOptionsFor(item), progressReporter(jobId));
      // Catalogs seldom say which series a book belongs to, and may omit the
      // year, ISBN or cover; the book itself may fill those in.
      const inside = kind === 'epub' ? await epubDetails(partPath) : null;
      if (inside) {
        item = {
          ...item,
          year: item.year || inside.year,
          isbn: item.isbn || inside.isbn,
          series: inside.series,
          seriesNo: inside.seriesNo
        };
        fallbackCover = inside.cover;
      }
    }
    if (kind) {
      filePath = path.join(EPUB_DIR, `${bookId}.${kind}`);
      fs.renameSync(partPath, filePath);
    }

    setJob(jobId, 'processing', 76);
    cover = ownCover
      ? storeCoverImage(bookId, ownCover)
      : (await cacheCover(item.coverUrl, bookId, coverFetchOptionsFor(item))) ||
        (fallbackCover ? storeCoverImage(bookId, fallbackCover) : '');

    // Nothing waits between here and the shelving, so two downloads of one
    // title cannot both fill in the same shelved book.
    const twin = findFilelessTwin(item);
    const shelvedId = twin ? twin.id : bookId;
    if (twin) {
      // The book is already on a shelf without a file (added by ISBN, or as a
      // catalog record). It gets this file; no second copy is shelved.
      if (filePath) filePath = storeBookFile(twin, filePath, kind, item.sourceName);
      shelved = true;
      const coverTaken = enrichShelvedBook(twin, {
        year: item.year,
        isbn: item.isbn,
        coverUrl: cover,
        series: item.series,
        seriesNo: item.seriesNo
      });
      if (!coverTaken) dropUnusedCover(cover);
      db.prepare('UPDATE queue_jobs SET book_id = ? WHERE id = ?').run(twin.id, jobId);
    } else {
      insertBook({
        id: bookId,
        title: item.title,
        author: item.author,
        year: item.year,
        isbn: item.isbn,
        pages: item.pages,
        // The shelf was checked when the job was queued; it may have been removed since.
        shelf_id: shelfExists(item.shelfId) ? item.shelfId : undefined,
        cover_url: cover || DEFAULT_COVER,
        spine_color: item.spineColor,
        spine_dark: item.spineDark,
        epub_path: filePath ? path.basename(filePath) : '',
        file_size_bytes: filePath ? fs.statSync(filePath).size : 0,
        source_name: item.sourceName,
        kindle_status: filePath ? 'ready' : 'none',
        edition_label: item.year ? `${item.year} · Digital` : kind === 'pdf' ? 'Digital PDF' : 'Digital EPUB',
        series: item.series,
        series_no: item.seriesNo
      });
      shelved = true;
    }

    if (!filePath) {
      setJob(jobId, 'cataloged', 100);
      return;
    }
    dropFromTbr(item);

    if (item.autoKindle) {
      try {
        await deliverBookToKindle(getBookRow(shelvedId));
        db.prepare("UPDATE books SET kindle_status = 'sent' WHERE id = ?").run(shelvedId);
        setJob(jobId, 'sent_to_kindle', 100);
      } catch (err) {
        // The book is safely on the shelf; only the delivery needs another try.
        setJob(jobId, 'ready', 100, `Saved, but Kindle delivery failed: ${errorMessage(err)}`);
      }
      return;
    }

    if (usesCwa(getSettingsMap())) {
      try {
        copyToCwaIngest(filePath, `${item.title} - ${item.author}`);
      } catch {
        // The ingest copy is a convenience; the book is already saved.
      }
    }
    setJob(jobId, 'ready', 100);
  } catch (err) {
    removeQuietly(partPath);
    if (!shelved) {
      if (filePath) removeQuietly(filePath);
      try {
        dropUnusedCover(cover);
      } catch {
        // A stray cover file is not worth hiding the real error for.
      }
    }
    setJob(jobId, 'failed', 0, errorMessage(err).slice(0, 300));
  }
}

/** Validates a search result, records a queue job for it and starts work. Returns the job row. */
export function enqueueAcquisition(raw) {
  const item = parseRequest(raw, getSettingsMap());

  if (item.downloadUrl) {
    const active = db
      .prepare("SELECT * FROM queue_jobs WHERE download_url = ? AND status IN ('queued', 'downloading', 'processing') LIMIT 1")
      .get(item.downloadUrl);
    if (active) return active;
  }

  const jobId = newId('job');
  const bookId = newId('bk');
  db.prepare(`
    INSERT INTO queue_jobs (id, book_id, title, author, source_name, download_url, format, status, progress, auto_kindle)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)
  `).run(jobId, bookId, item.title, item.author, item.sourceName, item.downloadUrl, item.format, item.autoKindle ? 1 : 0);

  waiting.push({ jobId, bookId, item });
  pump();
  return db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(jobId);
}

/** Removes half-written downloads left behind by a crash or restart. */
export function removeStaleDownloads() {
  for (const name of fs.readdirSync(EPUB_DIR)) {
    if (name.endsWith('.part')) removeQuietly(path.join(EPUB_DIR, name));
  }
}
