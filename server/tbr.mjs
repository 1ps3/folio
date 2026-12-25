// The TBR ("to be read") list: books saved from a search without downloading
// them. An entry keeps what the search result knew, so the book can be fetched
// later. It leaves the list by itself once Folio holds a file for that book.

import { cacheCover, coverFetchOptionsFor, parseRequest } from './acquire.mjs';
import { db, getSettingsMap, newId } from './db.mjs';
import { UserError } from './errors.mjs';
import { dropUnusedCover, findOnTbr, removeFromTbr } from './library.mjs';

const MAX_ENTRIES = 1000;

/** In the shape of a search result, so the page can show and fetch it like one. */
function publicEntry(row) {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    year: row.year,
    isbn: row.isbn,
    pages: row.pages,
    coverUrl: row.cover_url,
    downloadUrl: row.download_url,
    format: row.format,
    sourceId: row.source_id,
    sourceName: row.source_name,
    spineColor: row.spine_color,
    spineDark: row.spine_dark,
    created_at: row.created_at
  };
}

export function listTbr() {
  return db.prepare('SELECT * FROM tbr ORDER BY created_at DESC, rowid DESC').all().map(publicEntry);
}

/** Saves a search result. Saving a book that is already on the list answers with the entry it has. */
export async function addToTbr(raw) {
  const item = parseRequest(raw, getSettingsMap());
  const known = findOnTbr(item)[0];
  if (known) return publicEntry(known);
  if (db.prepare('SELECT COUNT(*) AS c FROM tbr').get().c >= MAX_ENTRIES) {
    throw new UserError(`The TBR list is full (${MAX_ENTRIES} books). Remove a few first.`, 409);
  }

  const id = newId('tbr');
  db.prepare(`
    INSERT INTO tbr (id, title, author, year, isbn, pages, download_url, format, source_id, source_name, spine_color, spine_dark)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, item.title, item.author, item.year, item.isbn, item.pages, item.downloadUrl, item.format,
    item.sourceId, item.sourceName, item.spineColor, item.spineDark);

  // Kept here, because a catalog only hands out artwork for a recent search.
  const cover = await cacheCover(item.coverUrl, id, coverFetchOptionsFor(item));
  if (cover && !db.prepare('UPDATE tbr SET cover_url = ? WHERE id = ?').run(cover, id).changes) {
    dropUnusedCover(cover); // taken off the list while the cover was arriving
  }
  const saved = db.prepare('SELECT * FROM tbr WHERE id = ?').get(id);
  if (!saved) throw new UserError('That book was taken off the list again.', 409);
  return publicEntry(saved);
}

export function deleteFromTbr(id) {
  const row = db.prepare('SELECT * FROM tbr WHERE id = ?').get(id);
  if (!row) throw new UserError('That book is not on the TBR list.', 404);
  removeFromTbr(row);
}
