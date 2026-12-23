// Goodreads & StoryGraph CSV import (RFC-4180 parser + column mapper).
// Shelving happens in one transaction, skipping books already in the library.

import { firstShelfId, getBook, insertBook, listBooks, transaction } from './db.mjs';
import { UserError } from './errors.mjs';
import { isbn13, sameAuthor, sameTitle } from './library.mjs';

const MAX_CSV_ROWS = 5000;
const DEFAULT_IMPORT_COVER = '/covers/gatsby.jpg';

/** RFC-4180 CSV parser handling quoted fields, doubled quotes, embedded newlines, and UTF-8 BOM. */
export function parseCsv(source) {
  const text = String(source || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_CSV_ROWS + 1) break;
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

/** Strips Goodreads's Excel-escaped ISBN syntax: ="9780141439518" -> 9780141439518. */
function cleanIsbn(raw) {
  const stripped = String(raw || '')
    .trim()
    .replace(/^="?/, '')
    .replace(/"$/, '')
    .replace(/[^0-9Xx]/g, '')
    .toUpperCase();
  return stripped.length === 10 || stripped.length === 13 ? stripped : '';
}

function cleanYear(raw) {
  const m = String(raw || '').match(/(?:^|\D)((?:1[5-9]|20|21)\d{2})(?:\D|$)/);
  return m ? m[1] : '';
}

/** Normalizes Goodreads ("2025/04/12") or StoryGraph ("2025-04-12" / "2025/04/12") dates to YYYY-MM-DD. */
function cleanIsoDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getUTCFullYear();
    if (y >= 1900 && y <= 2199) {
      return `${y}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-${String(parsed.getUTCDate()).padStart(2, '0')}`;
    }
  }
  return '';
}

function mapReadingStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'read' || s === 'finished') return 'finished';
  if (s === 'currently-reading' || s === 'currently reading' || s === 'reading') return 'reading';
  return 'unread';
}

function cleanReview(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);
}

function cleanTagList(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[,;]/)) {
    const tag = part.trim().replace(/\s+/g, ' ');
    const low = tag.toLowerCase();
    if (!tag || low === 'read' || low === 'to-read' || low === 'currently-reading' || seen.has(low)) continue;
    seen.add(low);
    out.push(tag.slice(0, 40));
    if (out.length >= 16) break;
  }
  return out.join(', ');
}

function parseTitleSeries(rawTitle) {
  const full = String(rawTitle || '').trim();
  // Goodreads often formats titles as "Dune (Dune, #1)"
  const match = full.match(/^(.*?)\s*\(([^()]+?),\s*#?(\d+(?:\.\d+)?)\)\s*$/);
  if (!match || !match[1].trim()) return { title: full.slice(0, 300), series: '', seriesNo: '' };
  return {
    title: match[1].trim().slice(0, 300),
    series: match[2].trim().slice(0, 120),
    seriesNo: match[3].trim().slice(0, 10)
  };
}

/**
 * Parses a Goodreads, StoryGraph, or generic book CSV and shelves every book
 * that is not already in the library.
 */
export function importBooksCsv(csvText, { shelfId } = {}) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw new UserError('That CSV has no book rows to import.', 400);
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => {
    for (const name of names) {
      const idx = headers.indexOf(name);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const titleCol = col('title');
  if (titleCol < 0) {
    throw new UserError('That CSV does not have a "Title" column. Export your library from Goodreads or StoryGraph.', 400);
  }

  const isGoodreads = headers.includes('exclusive shelf') || headers.includes('isbn13') || headers.includes('book id');
  const isStoryGraph = headers.includes('read status') || headers.includes('isbn/uid') || headers.includes('authors');
  const format = isGoodreads ? 'Goodreads' : isStoryGraph ? 'StoryGraph' : 'CSV';

  const authorCol = col('author', 'authors', 'author l-f');
  const isbn13Col = col('isbn13');
  const isbnCol = col('isbn', 'isbn/uid');
  const pagesCol = col('number of pages', 'pages');
  const origYearCol = col('original publication year');
  const pubYearCol = col('year published', 'year', 'publication year');
  const statusCol = col('exclusive shelf', 'read status', 'status');
  const dateReadCol = col('date read', 'last date read', 'finished at');
  const reviewCol = col('my review', 'review', 'notes', 'marginalia');
  const tagsCol = col('bookshelves', 'tags', 'moods');
  const editionCol = col('binding', 'format', 'edition');

  const targetShelf = shelfId || firstShelfId();
  const existing = listBooks();
  const createdIds = [];
  let skipped = 0;

  const isDuplicate = (candidate) => {
    const candIsbn = isbn13(candidate.isbn);
    return existing.some((book) => {
      if (candIsbn && book.isbn && candIsbn === isbn13(book.isbn)) return true;
      return sameTitle(candidate.title, book.title) && sameAuthor(candidate.author, book.author);
    });
  };

  transaction(() => {
    for (const row of rows.slice(1, MAX_CSV_ROWS + 1)) {
      const rawTitle = (row[titleCol] || '').trim();
      if (!rawTitle) continue;
      const { title, series, seriesNo } = parseTitleSeries(rawTitle);
      const author = ((authorCol >= 0 ? row[authorCol] : '') || '').trim().slice(0, 200) || 'Unknown Author';
      const isbn = cleanIsbn(isbn13Col >= 0 ? row[isbn13Col] : '') || cleanIsbn(isbnCol >= 0 ? row[isbnCol] : '');

      if (isDuplicate({ title, author, isbn })) {
        skipped++;
        continue;
      }

      const rawPages = Number.parseInt(String(pagesCol >= 0 ? row[pagesCol] : '').replace(/[^\d]/g, ''), 10);
      const pages = Number.isFinite(rawPages) && rawPages >= 1 && rawPages <= 20000 ? rawPages : 300;
      const year =
        cleanYear(origYearCol >= 0 ? row[origYearCol] : '') || cleanYear(pubYearCol >= 0 ? row[pubYearCol] : '');
      const reading_status = mapReadingStatus(statusCol >= 0 ? row[statusCol] : '');
      const finished_at = reading_status === 'finished' ? cleanIsoDate(dateReadCol >= 0 ? row[dateReadCol] : '') : '';
      const marginalia = cleanReview(reviewCol >= 0 ? row[reviewCol] : '');
      const tags = cleanTagList(tagsCol >= 0 ? row[tagsCol] : '');
      const edition_label = ((editionCol >= 0 ? row[editionCol] : '') || 'Hardcover').trim().slice(0, 80) || 'Hardcover';

      const id = insertBook({
        title,
        author,
        year,
        isbn,
        pages,
        shelf_id: targetShelf,
        cover_url: DEFAULT_IMPORT_COVER,
        source_name: `${format} Import`,
        marginalia,
        edition_label,
        series,
        series_no: seriesNo,
        tags,
        reading_status,
        finished_at,
        reading_progress: reading_status === 'finished' ? 100 : 0
      });
      createdIds.push(id);
      existing.push({ id, title, author, isbn });
    }
  });

  return {
    format,
    imported: createdIds.length,
    skipped,
    total: createdIds.length + skipped,
    books: createdIds.slice(0, 20).map((id) => getBook(id))
  };
}
