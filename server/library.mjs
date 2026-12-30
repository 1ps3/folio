// A shelved book's own files: finding the book that a newly arrived file
// belongs to, giving a book its file, and keeping its cover picture.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { COVER_CACHE_DIR, EPUB_DIR, db, resolveBookFile } from './db.mjs';
import { readEpubCover, readEpubInfo } from './epub.mjs';
import { UserError } from './errors.mjs';

/** Shown for a book that was added by hand without a cover. */
export const DEFAULT_COVER = '/covers/gatsby.jpg';
/** Shown for an uploaded file that carries no cover of its own. */
export const DEFAULT_UPLOAD_COVER = '/covers/dalloway.jpg';
/** The largest cover picture Folio fetches or accepts. */
export const MAX_COVER_BYTES = 8 * 1024 * 1024;
/** Valid local cover URLs (rejects '.', '..', dotfiles, and non-image extensions). */
export const LOCAL_COVER = /^\/(covers|data\/covers)\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:jpg|jpeg|png|webp|gif)$/i;

/** Deletes a file if it is there. A file another program still holds open (antivirus, indexer) is left behind quietly. */
export function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore transient EBUSY/EPERM errors on Windows when a file is held open.
  }
}

// The two stock pictures stand in for "no cover yet", except on the sample
// books whose own jackets they are.
const STAND_IN_COVERS = new Map([
  [DEFAULT_COVER, 'bk-gatsby'],
  [DEFAULT_UPLOAD_COVER, 'bk-dalloway']
]);

/** True when the book only shows a stock picture, so real artwork may replace it. */
export function hasStandInCover(book) {
  const owner = STAND_IN_COVERS.get(book.cover_url);
  return owner !== undefined && owner !== book.id;
}

// ── Is this the same book? ──

// What Folio itself writes when nobody named the author.
const AUTHOR_PLACEHOLDERS = new Set(['', 'unknown', 'unknown author', 'uploaded edition', 'local file']);

/** The words of a title or a name: lower case, no accents, no punctuation. */
function words(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** "The Count of Monte Cristo" and "Count of Monte Cristo, The" both read "count of monte cristo". */
function titleKey(title) {
  const list = words(title);
  if (list.length > 1 && /^(the|a|an)$/.test(list[0])) list.shift();
  else if (list.length > 1 && /,\s*(the|a|an)\s*$/i.test(String(title))) list.pop();
  return list.join(' ');
}

/** Old books carry a second title: "Frankenstein; or, The Modern Prometheus" is also just "Frankenstein". */
export function titleKeys(title) {
  const full = titleKey(title);
  const short = titleKey(String(title ?? '').split(/\s*[;:,]\s*or,?\s+/i)[0]);
  return full && short && short !== full ? [full, short] : [full];
}

export function sameTitle(a, b) {
  const keysOfB = titleKeys(b);
  return titleKeys(a).some((key) => key !== '' && keysOfB.includes(key));
}

function authorIsKnown(author) {
  return !AUTHOR_PLACEHOLDERS.has(words(author).join(' '));
}

/** Precomputes normalized words, bitmask, and O(1) lookup sets for an author name. */
export function compileAuthor(author) {
  const list = words(author);
  const set = new Set(list);
  const firstLetters = new Set();
  const initials = new Set();
  let mask = 0;
  for (const w of list) {
    const ch = w[0];
    firstLetters.add(ch);
    const code = ch.charCodeAt(0);
    mask |= 1 << (code >= 97 && code <= 122 ? code - 97 : 26);
    if (w.length === 1) initials.add(w);
  }
  const uniqueWords = [...set].sort((x, y) => y.length - x.length);
  return { words: list, uniqueWords, exact: list.join(' '), set, firstLetters, initials, mask };
}

/** O(W) comparison of two compiled author names with the same semantics as sameAuthor(). */
export function sameCompiledAuthor(a, b) {
  const [fewer, more] = a.words.length <= b.words.length ? [a, b] : [b, a];
  if (fewer.words.length === 0) return false;
  if ((fewer.mask & more.mask) !== fewer.mask) return false;
  for (const word of fewer.uniqueWords) {
    if (more.set.has(word)) continue;
    if (word.length === 1 && more.firstLetters.has(word)) continue;
    if (more.initials.has(word[0])) continue;
    return false;
  }
  return true;
}

/**
 * "Austen, Jane", "Jane Austen" and "J. Austen" are one writer: every word of
 * the shorter name appears in the longer one, an initial standing for any word
 * that starts with it.
 */
export function sameAuthor(a, b) {
  return sameCompiledAuthor(compileAuthor(a), compileAuthor(b));
}

/** The 13-digit form of an ISBN, so that the 10- and 13-digit spellings of one edition compare equal. '' when it is neither. */
export function isbn13(value) {
  const raw = String(value ?? '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (/^\d{13}$/.test(raw)) return raw;
  if (!/^\d{9}[\dX]$/.test(raw)) return '';
  const core = `978${raw.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
  return core + String((10 - (sum % 10)) % 10);
}

/**
 * The shelved book that a newly arrived file belongs to: one that has no file
 * yet and is the same edition (ISBN) or the same title by the same author.
 * Books are tried in shelf order. When either side names no author the title
 * alone decides, but only if it points at exactly one book. Returns the book's
 * row, or null to shelve the arrival as a new book.
 */
export function findFilelessTwin({ title, author = '', isbn = '' }) {
  const rows = db.prepare(`
    SELECT b.* FROM books b
    LEFT JOIN shelves s ON s.id = b.shelf_id
    ORDER BY (s.id IS NULL), s.sort_order, s.created_at, b.slot_index, b.created_at
  `).all();
  const hasNoFile = (row) => resolveBookFile(row) === null;

  const wantedIsbn = isbn13(isbn);
  if (wantedIsbn) {
    const sameEdition = rows.find((row) => isbn13(row.isbn) === wantedIsbn && hasNoFile(row));
    if (sameEdition) return sameEdition;
  }

  const candidates = rows.filter((row) => sameTitle(row.title, title) && hasNoFile(row));
  const bothNamed = (row) => authorIsKnown(row.author) && authorIsKnown(author);
  const byTheSameAuthor = candidates.find((row) => bothNamed(row) && sameAuthor(row.author, author));
  if (byTheSameAuthor) return byTheSameAuthor;

  const titleOnly = candidates.filter((row) => !bothNamed(row));
  return titleOnly.length === 1 ? titleOnly[0] : null;
}

/**
 * A shelved book that already has a file and that this arrival would double, or
 * null. It only leads to a question, so a missing author does not rule one out.
 */
export function findShelvedCopy({ title, author = '', isbn = '' }) {
  const wantedIsbn = isbn13(isbn);
  const rows = db.prepare('SELECT * FROM books ORDER BY created_at').all();
  return (
    rows.find((row) => {
      const sameEdition = wantedIsbn !== '' && isbn13(row.isbn) === wantedIsbn;
      const bothNamed = authorIsKnown(row.author) && authorIsKnown(author);
      const sameWork = sameTitle(row.title, title) && (!bothNamed || sameAuthor(row.author, author));
      return (sameEdition || sameWork) && resolveBookFile(row) !== null;
    }) ?? null
  );
}

// ── To be read ──

/** The rows of the TBR list that are this book: the same link, the same edition, or the same title and writer. */
export function findOnTbr({ title, author = '', isbn = '', downloadUrl = '' }) {
  const wantedIsbn = isbn13(isbn);
  return db.prepare('SELECT * FROM tbr').all().filter((row) => {
    if (downloadUrl && row.download_url === downloadUrl) return true;
    if (wantedIsbn && isbn13(row.isbn) === wantedIsbn) return true;
    const bothNamed = authorIsKnown(row.author) && authorIsKnown(author);
    return sameTitle(row.title, title) && (!bothNamed || sameAuthor(row.author, author));
  });
}

export function removeFromTbr(row) {
  db.prepare('DELETE FROM tbr WHERE id = ?').run(row.id);
  dropUnusedCover(row.cover_url);
}

/** A book whose file has arrived is no longer waiting to be fetched. */
export function dropFromTbr(book) {
  for (const row of findOnTbr(book)) removeFromTbr(row);
}

/**
 * Adds what a new copy knows to a book that is already shelved, without
 * overwriting anything the owner has there: a blank year, ISBN or series is filled in,
 * and a stand-in cover gives way to real artwork. Returns true when coverUrl
 * became the book's cover.
 */
export function enrichShelvedBook(book, { year = '', isbn = '', coverUrl = '', series = '', seriesNo = '' } = {}) {
  const changes = {};
  if (!book.year && year) changes.year = year;
  if (!book.isbn && isbn) changes.isbn = isbn;
  if (!book.series && series) Object.assign(changes, { series, series_no: seriesNo });
  if (coverUrl && coverUrl !== book.cover_url && hasStandInCover(book)) changes.cover_url = coverUrl;

  const keys = Object.keys(changes);
  if (keys.length > 0) {
    db.prepare(`UPDATE books SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => changes[k]), book.id);
  }
  return 'cover_url' in changes;
}

// ── A book's file ──

/**
 * What an EPUB says about itself, for filling in what nobody typed:
 * { title, author, year, isbn, series, seriesNo, cover } with '' or null for anything missing.
 * A file the reader cannot make sense of is still a file the owner chose to
 * shelve, so trouble here is not an error: the answer is null.
 */
export async function epubDetails(filePath) {
  const line = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  try {
    const info = await readEpubInfo(filePath);
    const cover = info.hasCover ? await readEpubCover(filePath).catch(() => null) : null;
    return {
      title: line(info.title, 300),
      author: line(info.author, 200),
      year: /^\d{4}$/.test(info.year) ? info.year : '',
      isbn: line(info.isbn, 20).replace(/[^0-9Xx-]/g, ''),
      series: line(info.series, 120),
      seriesNo: line(info.seriesNo, 10),
      cover: cover && cover.data.length <= MAX_COVER_BYTES ? cover.data : null
    };
  } catch {
    return null;
  }
}

/**
 * Makes sourcePath, already checked to be an EPUB or a PDF, the stored file of
 * a shelved book, in place of the one it had. The new file has not been sent
 * anywhere yet, so the book is "ready" again. Returns the stored path.
 */
export function storeBookFile(book, sourcePath, kind, sourceName) {
  const previous = resolveBookFile(book);
  const finalPath = path.join(EPUB_DIR, `${book.id}.${kind}`);
  try {
    fs.renameSync(sourcePath, finalPath);
  } catch (err) {
    // Windows refuses to replace a file that is being read right now (a download, a preview).
    if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
      throw new UserError('The current file is in use. Try again in a moment.', 409);
    }
    throw err;
  }

  try {
    db.prepare("UPDATE books SET epub_path = ?, file_size_bytes = ?, kindle_status = 'ready', source_name = ?, read_chapter = 0, read_block = 0 WHERE id = ?")
      .run(path.basename(finalPath), fs.statSync(finalPath).size, sourceName || book.source_name, book.id);
  } catch (err) {
    // Unless it took the place of the old file, do not leave a file that no book points to.
    if (!previous || !isSameFile(previous, finalPath)) removeQuietly(finalPath);
    throw err;
  }
  // An EPUB that replaces a PDF (or the reverse) has another name; the old file goes.
  if (previous && !isSameFile(previous, finalPath)) removeQuietly(previous);
  return finalPath;
}

/** Windows file names ignore case, so "A.epub" and "a.epub" are one file. */
function isSameFile(a, b) {
  return path.basename(a).toLowerCase() === path.basename(b).toLowerCase();
}

// ── Cover pictures ──

/** '.jpg', '.png', '.webp' or '.gif' for bytes that begin like that kind of picture, otherwise ''. */
export function imageExtension(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  if (buf.length >= 6 && (buf.toString('latin1', 0, 6) === 'GIF87a' || buf.toString('latin1', 0, 6) === 'GIF89a')) return '.gif';
  return '';
}

/**
 * Keeps picture bytes as a cover for a book and returns the cover's local
 * address, or '' when the bytes are not a usable picture. The file name carries
 * a fingerprint of the picture, so a changed cover has a new address and no
 * browser goes on showing the old one.
 */
export function storeCoverImage(bookId, body) {
  const ext = imageExtension(body);
  // Anything this small is a 1x1 "no cover" placeholder, not artwork.
  if (!ext || body.length < 256) return '';
  const fingerprint = crypto.createHash('sha256').update(body).digest('hex').slice(0, 10);
  const name = `${bookId}-${fingerprint}${ext}`;
  fs.writeFileSync(path.join(COVER_CACHE_DIR, name), body);
  return `/data/covers/${name}`;
}

/** Deletes a stored cover that no book, TBR entry, or Book Club shows any more. The bundled sample covers are never touched. */
export function dropUnusedCover(coverUrl) {
  const match = /^\/data\/covers\/([A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:jpg|jpeg|png|webp|gif))$/i.exec(String(coverUrl || ''));
  if (!match) return;
  const target = match[0];
  if (db.prepare('SELECT 1 FROM books WHERE LOWER(cover_url) = LOWER(?) LIMIT 1').get(target)) return;
  if (db.prepare('SELECT 1 FROM tbr WHERE LOWER(cover_url) = LOWER(?) LIMIT 1').get(target)) return;
  if (db.prepare('SELECT 1 FROM club_poll_options WHERE LOWER(cover_url) = LOWER(?) LIMIT 1').get(target)) return;
  if (db.prepare('SELECT 1 FROM clubs WHERE LOWER(current_book_cover_url) = LOWER(?) LIMIT 1').get(target)) return;
  const targetLower = target.toLowerCase();
  const clubPicks = db.prepare("SELECT current_pick_json FROM clubs WHERE current_pick_json <> ''").all();
  for (const row of clubPicks) {
    try {
      const pick = JSON.parse(row.current_pick_json);
      if (typeof pick?.cover_url === 'string' && pick.cover_url.toLowerCase() === targetLower) return;
    } catch {
      // Ignore malformed JSON.
    }
  }
  removeQuietly(path.join(COVER_CACHE_DIR, match[1]));
}
