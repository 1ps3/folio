// Goodreads & StoryGraph CSV import (RFC-4180 parser + column mapper).
// Shelving happens in one transaction, skipping books already in the library.

import { firstShelfId, getBook, insertBook, listBooks, maxCatalogNo, nextSlotIndex, transaction } from './db.mjs';
import { UserError } from './errors.mjs';
import { compileAuthor, isbn13, sameCompiledAuthor, titleKeys } from './library.mjs';

const MAX_CSV_ROWS = 5000;
const MAX_CSV_COLS = 200;
const MAX_CELL_CHARS = 65536;
const DEFAULT_IMPORT_COVER = '/covers/gatsby.jpg';

/** RFC-4180 CSV parser handling quoted fields, doubled quotes, embedded newlines, and UTF-8 BOM. */
export function parseCsv(source) {
  const text = String(source || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  let skipCol = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          if (!skipCol && field.length < MAX_CELL_CHARS) field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (!skipCol && field.length < MAX_CELL_CHARS) {
        field += ch;
      }
    } else if (ch === '"' && atFieldStart) {
      // Keep tracking CSV quotes even in ignored excess columns so embedded newlines never split rows.
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === ',') {
      if (!skipCol) {
        row.push(field);
        if (row.length >= MAX_CSV_COLS) skipCol = true;
      }
      field = '';
      atFieldStart = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (!skipCol) row.push(field);
      field = '';
      skipCol = false;
      atFieldStart = true;
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_CSV_ROWS + 1) break;
    } else {
      atFieldStart = false;
      if (!skipCol && field.length < MAX_CELL_CHARS) field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    if (!skipCol) row.push(field);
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
    .slice(0, 64000)
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^<>]+>/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 4000);
}

function cleanTagList(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').slice(0, 4000).split(/[,;]/)) {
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
  const full = String(rawTitle || '').trim().slice(0, 600);
  // Goodreads often formats titles as "Dune (Dune, #1)". Parse linearly from the last '('.
  if (!full.endsWith(')')) return { title: full.slice(0, 300), series: '', seriesNo: '' };
  const open = full.lastIndexOf('(');
  if (open <= 0) return { title: full.slice(0, 300), series: '', seriesNo: '' };
  const inside = full.slice(open + 1, -1);
  const match = /^([^()]+?),\s*#?(\d+(?:\.\d+)?)$/.exec(inside);
  const title = full.slice(0, open).trim();
  if (!match || !title) return { title: full.slice(0, 300), series: '', seriesNo: '' };
  return {
    title: title.slice(0, 300),
    series: match[1].trim().slice(0, 120),
    seriesNo: match[2].trim().slice(0, 10)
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

  const isbnSet = new Set();
  const byTitleKey = new Map();
  const pushMap = (map, k, v) => {
    let list = map.get(k);
    if (!list) {
      list = [];
      map.set(k, list);
    }
    list.push(v);
  };
  // Exact zero-drop fuzzy author index (equivalent to sameAuthor() across all names, any length):
  //   * Case A (existing is shorter/equal): each existing author picks one rarest anchor token so
  //     querying Q's words, initials, and first letters is guaranteed to hit every matching E.
  //   * Case B (query is shorter/equal): querying Q's single rarest token against full inverted
  //     postings is guaranteed to hit every matching E while staying O(N*W) even on adversarial rows.
  const indexBook = ({ title, author, isbn }, compiled = compileAuthor(author)) => {
    const normIsbn = isbn13(isbn);
    if (normIsbn) isbnSet.add(normIsbn);
    for (const key of titleKeys(title)) {
      if (!key) continue;
      let bucket = byTitleKey.get(key);
      if (!bucket) {
        bucket = {
          exact: new Set(),
          anchorWord: new Map(),
          anchorWordFirst: new Map(),
          anchorInit: new Map(),
          allByWord: new Map(),
          allByInit: new Map(),
          allByFirst: new Map()
        };
        byTitleKey.set(key, bucket);
      }
      if (compiled.exact) bucket.exact.add(compiled.exact);
      if (compiled.words.length === 0) continue;

      // Pick the lowest-cost anchor token for Case A: prefer full words not sharing an initial
      // with this author, then lowest global frequency (unique words have 0 -> anchorWord stays O(1)),
      // then smallest first-letter bucket for initial-based probes.
      let anchor = '';
      let bestInitPen = 2;
      let bestGlobalHits = Infinity;
      let bestFirstHits = Infinity;
      for (const w of compiled.uniqueWords) {
        if (w.length <= 1) continue;
        const initPen = compiled.initials.has(w[0]) ? 1 : 0;
        const globalHits = bucket.allByWord.get(w)?.length ?? 0;
        const firstHits = bucket.anchorWordFirst.get(w[0])?.length ?? 0;
        if (
          initPen < bestInitPen ||
          (initPen === bestInitPen &&
            (globalHits < bestGlobalHits || (globalHits === bestGlobalHits && firstHits < bestFirstHits)))
        ) {
          bestInitPen = initPen;
          bestGlobalHits = globalHits;
          bestFirstHits = firstHits;
          anchor = w;
        }
      }
      if (anchor) {
        pushMap(bucket.anchorWord, anchor, compiled);
        pushMap(bucket.anchorWordFirst, anchor[0], compiled);
      } else {
        let bestInit = compiled.uniqueWords[0];
        let bestInitHits = Infinity;
        for (const ch of compiled.initials) {
          const hits = bucket.anchorInit.get(ch)?.length ?? 0;
          if (hits < bestInitHits) {
            bestInitHits = hits;
            bestInit = ch;
          }
        }
        pushMap(bucket.anchorInit, bestInit, compiled);
      }

      // Full postings for Case B (rarest-token probe on query).
      for (const w of compiled.uniqueWords) {
        if (w.length > 1) pushMap(bucket.allByWord, w, compiled);
      }
      for (const ch of compiled.initials) pushMap(bucket.allByInit, ch, compiled);
      for (const ch of compiled.firstLetters) pushMap(bucket.allByFirst, ch, compiled);
    }
  };
  for (const book of existing) indexBook(book);

  const isDuplicate = ({ title, isbn }, compiled) => {
    const candIsbn = isbn13(isbn);
    if (candIsbn && isbnSet.has(candIsbn)) return true;
    for (const key of titleKeys(title)) {
      if (!key) continue;
      const bucket = byTitleKey.get(key);
      if (!bucket) continue;
      if (compiled.exact && bucket.exact.has(compiled.exact)) return true;
      if (compiled.words.length === 0) continue;

      // Case A: any existing author E with E.words.length <= compiled.words.length.
      for (const w of compiled.uniqueWords) {
        if (w.length <= 1) continue;
        const list = bucket.anchorWord.get(w);
        if (list) {
          for (const existingAuthor of list) {
            if (sameCompiledAuthor(compiled, existingAuthor)) return true;
          }
        }
      }
      for (const init of compiled.initials) {
        const list = bucket.anchorWordFirst.get(init);
        if (list) {
          for (const existingAuthor of list) {
            if (sameCompiledAuthor(compiled, existingAuthor)) return true;
          }
        }
      }
      for (const ch of compiled.firstLetters) {
        const list = bucket.anchorInit.get(ch);
        if (list) {
          for (const existingAuthor of list) {
            if (sameCompiledAuthor(compiled, existingAuthor)) return true;
          }
        }
      }

      // Case B: any existing author E with compiled.words.length <= E.words.length
      // (probe only the single rarest token of compiled — 100% exact).
      let rarest = compiled.uniqueWords[0];
      let rarestCount = Infinity;
      for (const w of compiled.uniqueWords) {
        const count =
          w.length > 1
            ? (bucket.allByWord.get(w)?.length ?? 0) + (bucket.allByInit.get(w[0])?.length ?? 0)
            : (bucket.allByFirst.get(w)?.length ?? 0);
        if (count < rarestCount) {
          rarestCount = count;
          rarest = w;
          if (count === 0) break;
        }
      }
      if (rarestCount > 0) {
        if (rarest.length > 1) {
          const byWord = bucket.allByWord.get(rarest);
          if (byWord) {
            for (const existingAuthor of byWord) {
              if (sameCompiledAuthor(compiled, existingAuthor)) return true;
            }
          }
          const byInit = bucket.allByInit.get(rarest[0]);
          if (byInit) {
            for (const existingAuthor of byInit) {
              if (sameCompiledAuthor(compiled, existingAuthor)) return true;
            }
          }
        } else {
          const byFirst = bucket.allByFirst.get(rarest);
          if (byFirst) {
            for (const existingAuthor of byFirst) {
              if (sameCompiledAuthor(compiled, existingAuthor)) return true;
            }
          }
        }
      }
    }
    return false;
  };

  transaction(() => {
    let slot = nextSlotIndex(targetShelf);
    let catalogNo = maxCatalogNo();
    for (const row of rows.slice(1, MAX_CSV_ROWS + 1)) {
      const rawTitle = (row[titleCol] || '').trim();
      if (!rawTitle) continue;
      const { title, series, seriesNo } = parseTitleSeries(rawTitle);
      const author = ((authorCol >= 0 ? row[authorCol] : '') || '').trim().slice(0, 200) || 'Unknown Author';
      const isbn = cleanIsbn(isbn13Col >= 0 ? row[isbn13Col] : '') || cleanIsbn(isbnCol >= 0 ? row[isbnCol] : '');
      const compiledAuthor = compileAuthor(author);

      if (isDuplicate({ title, isbn }, compiledAuthor)) {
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
        slot_index: slot++,
        catalog_no: `No. ${String(++catalogNo).padStart(4, '0')}`,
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
      indexBook({ title, author, isbn }, compiledAuthor);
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
