// Built-in read-only OPDS 1.2 Atom XML catalog server (/opds).
// Lets KOReader, Kobo, Boox, PocketBook, Moon+ Reader, and other e-readers
// browse and download stored EPUBs and PDFs directly from Folio.

import { db, listBooks } from './db.mjs';
import { cleanIsbn, scoreQueryAgainstFields } from './fuzzy.mjs';

const NAV_TYPE = 'application/atom+xml;profile=opds-catalog;kind=navigation;charset=utf-8';
const ACQ_TYPE = 'application/atom+xml;profile=opds-catalog;kind=acquisition;charset=utf-8';
const OPENSEARCH_TYPE = 'application/opensearchdescription+xml;charset=utf-8';

function xmlEscape(value) {
  return String(value ?? '')
    .toWellFormed()
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function isoDate(value) {
  if (!value) return new Date().toISOString();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function coverMime(url) {
  const lower = String(url || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function bookMime(epubPath) {
  return String(epubPath || '').toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/epub+zip';
}

function feedWrap({ id, title, selfHref, kind, entries, updated }) {
  const selfType = kind === 'navigation' ? NAV_TYPE : ACQ_TYPE;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog">',
    `  <id>${xmlEscape(id)}</id>`,
    `  <title>${xmlEscape(title)}</title>`,
    `  <updated>${xmlEscape(updated || new Date().toISOString())}</updated>`,
    '  <author><name>Folio</name></author>',
    '  <link rel="start" href="/opds" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>',
    `  <link rel="self" href="${xmlEscape(selfHref)}" type="${xmlEscape(selfType.split(';charset')[0])}"/>`,
    '  <link rel="search" href="/opds/opensearch.xml" type="application/opensearchdescription+xml" title="Search Folio"/>',
    ...entries,
    '</feed>'
  ].join('\n');
}

function navEntry({ id, title, href, summary, kind = 'acquisition', updated }) {
  const type = kind === 'navigation'
    ? 'application/atom+xml;profile=opds-catalog;kind=navigation'
    : 'application/atom+xml;profile=opds-catalog;kind=acquisition';
  return [
    '  <entry>',
    `    <id>${xmlEscape(id)}</id>`,
    `    <title>${xmlEscape(title)}</title>`,
    `    <updated>${xmlEscape(updated || new Date().toISOString())}</updated>`,
    `    <content type="text">${xmlEscape(summary)}</content>`,
    `    <link rel="subsection" href="${xmlEscape(href)}" type="${type}"/>`,
    '  </entry>'
  ].join('\n');
}

function bookEntry(book) {
  const mime = bookMime(book.epub_path);
  const downloadHref = `/api/books/${encodeURIComponent(book.id)}/download`;
  const coverHref = book.cover_url || '';
  const coverType = coverMime(coverHref);
  const lines = [
    '  <entry>',
    `    <id>urn:folio:book:${xmlEscape(book.id)}</id>`,
    `    <title>${xmlEscape(book.title)}</title>`,
    `    <updated>${xmlEscape(isoDate(book.created_at))}</updated>`,
    `    <author><name>${xmlEscape(book.author || 'Unknown Author')}</name></author>`
  ];
  if (book.year) lines.push(`    <dc:issued>${xmlEscape(book.year)}</dc:issued>`);
  if (book.isbn) lines.push(`    <dc:identifier>urn:isbn:${xmlEscape(book.isbn)}</dc:identifier>`);
  if (book.shelf_name) lines.push(`    <category term="${xmlEscape(book.shelf_name)}" label="${xmlEscape(book.shelf_name)}"/>`);
  if (book.series) lines.push(`    <category term="${xmlEscape(book.series)}" label="${xmlEscape(book.series)}"/>`);
  if (book.tags) {
    for (const tag of book.tags.split(',').map((t) => t.trim()).filter(Boolean)) {
      lines.push(`    <category term="${xmlEscape(tag)}" label="${xmlEscape(tag)}"/>`);
    }
  }
  const summary = book.marginalia || [book.edition_label, book.shelf_name].filter(Boolean).join(' · ');
  if (summary) lines.push(`    <summary type="text">${xmlEscape(summary)}</summary>`);
  if (coverHref) {
    lines.push(`    <link rel="http://opds-spec.org/image" href="${xmlEscape(coverHref)}" type="${coverType}"/>`);
    lines.push(`    <link rel="http://opds-spec.org/image/thumbnail" href="${xmlEscape(coverHref)}" type="${coverType}"/>`);
  }
  lines.push(
    `    <link rel="http://opds-spec.org/acquisition" href="${xmlEscape(downloadHref)}" type="${mime}"${
      book.file_size_bytes ? ` length="${book.file_size_bytes}"` : ''
    }/>`
  );
  lines.push('  </entry>');
  return lines.join('\n');
}

function downloadableBooks() {
  return listBooks().filter((book) => Boolean(book.epub_path));
}

export function registerOpdsRoutes(app) {
  app.get('/opds/opensearch.xml', async (_req, reply) => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">',
      '  <ShortName>Folio</ShortName>',
      '  <Description>Search your Folio library</Description>',
      '  <Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="/opds/search?q={searchTerms}"/>',
      '</OpenSearchDescription>'
    ].join('\n');
    return reply.type(OPENSEARCH_TYPE).send(xml);
  });

  app.get('/opds', async (_req, reply) => {
    const files = downloadableBooks();
    const shelfCount = db.prepare('SELECT COUNT(*) AS c FROM shelves').get().c;
    const now = new Date().toISOString();
    const xml = feedWrap({
      id: 'urn:folio:opds:root',
      title: 'Folio Library',
      selfHref: '/opds',
      kind: 'navigation',
      updated: now,
      entries: [
        navEntry({
          id: 'urn:folio:opds:all',
          title: 'All Books',
          href: '/opds/all',
          summary: `${files.length} downloadable ${files.length === 1 ? 'book' : 'books'} in Folio.`,
          updated: now
        }),
        navEntry({
          id: 'urn:folio:opds:recent',
          title: 'Recently Added',
          href: '/opds/recent',
          summary: 'Newest books with files first.',
          updated: now
        }),
        navEntry({
          id: 'urn:folio:opds:shelves',
          title: 'By Shelf',
          href: '/opds/shelves',
          summary: `Browse across ${shelfCount} ${shelfCount === 1 ? 'shelf' : 'shelves'}.`,
          kind: 'navigation',
          updated: now
        })
      ]
    });
    return reply.type(NAV_TYPE).send(xml);
  });

  app.get('/opds/all', async (_req, reply) => {
    const files = downloadableBooks();
    const xml = feedWrap({
      id: 'urn:folio:opds:all',
      title: 'Folio — All Books',
      selfHref: '/opds/all',
      kind: 'acquisition',
      entries: files.map(bookEntry)
    });
    return reply.type(ACQ_TYPE).send(xml);
  });

  app.get('/opds/recent', async (_req, reply) => {
    const files = [...downloadableBooks()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const xml = feedWrap({
      id: 'urn:folio:opds:recent',
      title: 'Folio — Recently Added',
      selfHref: '/opds/recent',
      kind: 'acquisition',
      entries: files.map(bookEntry)
    });
    return reply.type(ACQ_TYPE).send(xml);
  });

  app.get('/opds/shelves', async (_req, reply) => {
    const shelves = db.prepare('SELECT id, name, room FROM shelves ORDER BY sort_order ASC, created_at ASC').all();
    const files = downloadableBooks();
    const counts = new Map();
    for (const b of files) counts.set(b.shelf_id, (counts.get(b.shelf_id) || 0) + 1);
    const xml = feedWrap({
      id: 'urn:folio:opds:shelves',
      title: 'Folio — Shelves',
      selfHref: '/opds/shelves',
      kind: 'navigation',
      entries: shelves.map((s) => {
        const n = counts.get(s.id) || 0;
        return navEntry({
          id: `urn:folio:opds:shelf:${encodeURIComponent(s.id)}`,
          title: s.name,
          href: `/opds/shelves/${encodeURIComponent(s.id)}`,
          summary: `${n} downloadable ${n === 1 ? 'book' : 'books'} on ${s.name}.`
        });
      })
    });
    return reply.type(NAV_TYPE).send(xml);
  });

  app.get('/opds/shelves/:id', async (req, reply) => {
    const shelf = db.prepare('SELECT id, name FROM shelves WHERE id = ?').get(req.params.id);
    if (!shelf) return reply.code(404).type('text/plain').send('Shelf not found');
    const files = downloadableBooks().filter((b) => b.shelf_id === shelf.id);
    const xml = feedWrap({
      id: `urn:folio:opds:shelf:${encodeURIComponent(shelf.id)}`,
      title: `Folio — ${shelf.name}`,
      selfHref: `/opds/shelves/${encodeURIComponent(shelf.id)}`,
      kind: 'acquisition',
      entries: files.map(bookEntry)
    });
    return reply.type(ACQ_TYPE).send(xml);
  });

  app.get('/opds/search', async (req, reply) => {
    const raw = String(req.query?.q || '')
      .trim()
      .slice(0, 200)
      .replace(/[\uD800-\uDBFF]$/, '')
      .toWellFormed();
    const cleanedQuery = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '').trim();
    const allFiles = downloadableBooks();
    const files = !cleanedQuery
      ? allFiles
      : allFiles
          .map((b, idx) => ({
            book: b,
            idx,
            score: scoreQueryAgainstFields(cleanedQuery, [
              { value: b.title, weight: 1.35 },
              { value: b.author, weight: 1.2 },
              { value: `${b.series} ${b.series_no}`.trim(), weight: 1.0 },
              { value: b.tags, weight: 0.95 },
              { value: b.isbn, weight: 1.15 },
              { value: cleanIsbn(b.isbn), weight: 1.15 },
              { value: b.shelf_name || '', weight: 0.7 },
              { value: b.marginalia || '', weight: 0.5 }
            ]).score
          }))
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .map(({ book }) => book);
    const xml = feedWrap({
      id: raw ? `urn:folio:opds:search:${encodeURIComponent(raw)}` : 'urn:folio:opds:search',
      title: raw ? `Folio — Search: ${raw}` : 'Folio — Search',
      selfHref: `/opds/search?q=${encodeURIComponent(raw)}`,
      kind: 'acquisition',
      entries: files.map(bookEntry)
    });
    return reply.type(ACQ_TYPE).send(xml);
  });
}
