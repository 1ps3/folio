// Tests for reading state, lending fields, built-in OPDS 1.2 server, and Goodreads/StoryGraph CSV import.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { multipart, removeDir, tinyEpub, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const { buildApp } = await import('../server/app.mjs');
const { closeDb, db, transaction } = await import('../server/db.mjs');

let app;
let authedApp;

const json = (method, url, payload, target = app) =>
  target.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });

before(async () => {
  app = await buildApp({ logLevel: 'silent' });
  authedApp = await buildApp({ logLevel: 'silent', auth: { username: 'reader', password: 'secret-password' } });
});

after(async () => {
  await authedApp.close();
  await app.close();
  closeDb();
  removeDir(dataDir);
});

describe('reading status and lending', () => {
  test('creates and updates reading_status, finished_at, lent_to, and lent_at', async () => {
    const created = await json('POST', '/api/books', {
      title: 'Piranesi',
      author: 'Susanna Clarke',
      pages: 272,
      reading_status: 'reading'
    });
    assert.equal(created.statusCode, 200);
    const book = created.json();
    assert.equal(book.reading_status, 'reading');
    assert.equal(book.lent_to, '');

    // Reject unknown reading_status
    const bad = await json('PATCH', `/api/books/${book.id}`, { reading_status: 'abandoned' });
    assert.equal(bad.statusCode, 400);

    // Lend out
    const lent = await json('PATCH', `/api/books/${book.id}`, {
      lent_to: 'Sam',
      lent_at: '2026-12-14'
    });
    assert.equal(lent.statusCode, 200);
    assert.equal(lent.json().lent_to, 'Sam');
    assert.equal(lent.json().lent_at, '2026-12-14');

    // Return and mark finished
    const finished = await json('PATCH', `/api/books/${book.id}`, {
      reading_status: 'finished',
      finished_at: '2026-12-20',
      lent_to: '',
      lent_at: ''
    });
    assert.equal(finished.statusCode, 200);
    assert.equal(finished.json().reading_status, 'finished');
    assert.equal(finished.json().finished_at, '2026-12-20');
    assert.equal(finished.json().lent_to, '');
    assert.equal(finished.json().lent_at, '');
  });
});

describe('built-in OPDS 1.2 server', () => {
  test('serves navigation root, opensearch, shelves, search, and acquisition feeds for downloadable books', async () => {
    // Upload an EPUB so at least one downloadable book exists
    const upload = multipart([
      { name: 'title', value: 'The Left Hand of Darkness' },
      { name: 'author', value: 'Ursula K. Le Guin' },
      { name: 'shelf_id', value: 'study-wall-a' },
      { name: 'file', filename: 'left-hand.epub', content: tinyEpub(), type: 'application/epub+zip' }
    ]);
    const upRes = await app.inject({ method: 'POST', url: '/api/books/upload', payload: upload.payload, headers: upload.headers });
    assert.equal(upRes.statusCode, 200);
    const uploaded = upRes.json();

    const root = await app.inject({ method: 'GET', url: '/opds' });
    assert.equal(root.statusCode, 200);
    assert.match(root.headers['content-type'], /application\/atom\+xml/);
    assert.match(root.body, /href="\/opds\/all"/);
    assert.match(root.body, /href="\/opds\/shelves"/);

    const openSearch = await app.inject({ method: 'GET', url: '/opds/opensearch.xml' });
    assert.equal(openSearch.statusCode, 200);
    assert.match(openSearch.headers['content-type'], /opensearchdescription\+xml/);
    assert.match(openSearch.body, /\/opds\/search\?q=\{searchTerms\}/);

    const all = await app.inject({ method: 'GET', url: '/opds/all' });
    assert.equal(all.statusCode, 200);
    assert.match(all.body, /The Left Hand of Darkness/);
    assert.match(all.body, new RegExp(`/api/books/${uploaded.id}/download`));
    assert.match(all.body, /application\/epub\+zip/);

    const shelves = await app.inject({ method: 'GET', url: '/opds/shelves' });
    assert.equal(shelves.statusCode, 200);
    assert.match(shelves.body, /\/opds\/shelves\/study-wall-a/);

    const shelfFeed = await app.inject({ method: 'GET', url: '/opds/shelves/study-wall-a' });
    assert.equal(shelfFeed.statusCode, 200);
    assert.match(shelfFeed.body, /The Left Hand of Darkness/);

    const search = await app.inject({ method: 'GET', url: '/opds/search?q=Le+Guin' });
    assert.equal(search.statusCode, 200);
    assert.match(search.body, /The Left Hand of Darkness/);
    assert.match(search.body, /<id>urn:folio:opds:search:Le%20Guin<\/id>/);

    // Emoji straddling the 200 UTF-16 code-unit cut does not crash with URIError
    const emojiQuery = `${'a'.repeat(199)}📚`;
    const emojiSearch = await app.inject({ method: 'GET', url: `/opds/search?q=${encodeURIComponent(emojiQuery)}` });
    assert.equal(emojiSearch.statusCode, 200);

    // Illegal XML 1.0 control characters in stored book fields and search queries are stripped from OPDS XML
    db.prepare('UPDATE books SET marginalia = ? WHERE id = ?').run('Good\x01\x07note\x0B\x0Chere\x1F\nline2', uploaded.id);
    const cleanedAll = await app.inject({ method: 'GET', url: '/opds/all' });
    assert.equal(cleanedAll.statusCode, 200);
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(cleanedAll.body), false);
    assert.match(cleanedAll.body, /Goodnotehere\nline2/);

    // Embedded NUL in query string is also stripped without breaking XML (compatible with Node 22.13 node:sqlite)
    const nulSearch = await app.inject({ method: 'GET', url: '/opds/search?q=Good%00note%0Bhere' });
    assert.equal(nulSearch.statusCode, 200);
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(nulSearch.body), false);
    assert.match(nulSearch.body, /Goodnotehere/);

    const emptySearch = await app.inject({ method: 'GET', url: '/opds/search?q=xyznonexistent' });
    assert.equal(emptySearch.statusCode, 200);
    assert.doesNotMatch(emptySearch.body, /<entry>/);

    const missingShelf = await app.inject({ method: 'GET', url: '/opds/shelves/does-not-exist' });
    assert.equal(missingShelf.statusCode, 404);
  });

  test('protects /opds with HTTP Basic Auth when FOLIO_PASSWORD is set', async () => {
    const denied = await authedApp.inject({ method: 'GET', url: '/opds' });
    assert.equal(denied.statusCode, 401);

    const creds = Buffer.from('reader:secret-password').toString('base64');
    const allowed = await authedApp.inject({
      method: 'GET',
      url: '/opds',
      headers: { authorization: `Basic ${creds}` }
    });
    assert.equal(allowed.statusCode, 200);
    assert.match(allowed.body, /Folio Library/);
  });
});

describe('Goodreads and StoryGraph CSV import', () => {
  test('imports Goodreads CSV via multipart, parses series/dates/status, and skips duplicates', async () => {
    const csv = [
      'Book Id,Title,Author,ISBN,ISBN13,Number of Pages,Year Published,Original Publication Year,Date Read,Bookshelves,Exclusive Shelf,My Review,Binding',
      '1,"Dune (Dune, #1)",Frank Herbert,="0441172717",="9780441172719",688,1990,1965,2026/02/14,"sci-fi, classics",read,"A desert masterpiece.<br/>Unforgettable.",Paperback',
      '2,"The Dispossessed",Ursula K. Le Guin,="",="9780061054884",387,1994,1974,,"sci-fi, currently-reading",currently-reading,,Hardcover',
      '3,"Dune (Dune, #1)",Frank Herbert,="0441172717",="9780441172719",688,1990,1965,2026/02/14,"sci-fi",read,,Paperback'
    ].join('\n');

    const form = multipart([
      { name: 'shelf_id', value: 'living-oak' },
      { name: 'file', filename: 'goodreads_library_export.csv', content: Buffer.from(csv, 'utf8'), type: 'text/csv' }
    ]);
    const res = await app.inject({ method: 'POST', url: '/api/books/import-csv', payload: form.payload, headers: form.headers });
    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.format, 'Goodreads');
    assert.equal(data.imported, 2);
    assert.equal(data.skipped, 1);

    const dune = data.books.find((b) => b.title === 'Dune');
    assert.ok(dune);
    assert.equal(dune.series, 'Dune');
    assert.equal(dune.series_no, '1');
    assert.equal(dune.isbn, '9780441172719');
    assert.equal(dune.pages, 688);
    assert.equal(dune.year, '1965');
    assert.equal(dune.reading_status, 'finished');
    assert.equal(dune.finished_at, '2026-02-14');
    assert.equal(dune.shelf_id, 'living-oak');
    assert.equal(dune.marginalia, 'A desert masterpiece.\nUnforgettable.');

    const disp = data.books.find((b) => b.title === 'The Dispossessed');
    assert.ok(disp);
    assert.equal(disp.reading_status, 'reading');
    assert.equal(disp.tags, 'sci-fi');

    // Re-importing the same CSV skips all rows
    const retry = await json('POST', '/api/books/import-csv', { csv, shelf_id: 'living-oak' });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().imported, 0);
    assert.equal(retry.json().skipped, 3);
  });

  test('imports StoryGraph CSV via JSON body', async () => {
    const csv = [
      'Title,Authors,Format,ISBN/UID,Read Status,Last Date Read,Review,Tags',
      '"Invisible Cities","Italo Calvino",Hardcover,9780156453806,read,2026-05-03,"Dreamlike architecture.","speculative, short"',
      '"The Rings of Saturn","W.G. Sebald",Paperback,9780811214131,to-read,,"",essays'
    ].join('\n');

    const res = await json('POST', '/api/books/import-csv', { csv, shelf_id: 'bedside' });
    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.format, 'StoryGraph');
    assert.equal(data.imported, 2);
    assert.equal(data.skipped, 0);
    const calvino = data.books.find((b) => b.title === 'Invisible Cities');
    assert.equal(calvino.reading_status, 'finished');
    assert.equal(calvino.finished_at, '2026-05-03');
    assert.equal(calvino.shelf_id, 'bedside');
  });

  test('handles mid-field quotes without swallowing rows and preserves fuzzy deduplication', async () => {
    const csv = [
      'Title,Author,Pages,Review',
      'The 12" Vinyl Guide,John Smith,200,"Line one.<br/>Line two."',
      '"Frankenstein; or, The Modern Prometheus",Mary Shelley,280,',
      'Frankenstein,M. Shelley,280,',
      'After Quote Book,Jane Doe,310,'
    ].join('\n');
    const res = await json('POST', '/api/books/import-csv', { csv, shelf_id: 'study-wall-a' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().imported, 3);
    assert.equal(res.json().skipped, 1);
    const vinyl = res.json().books.find((b) => b.title.includes('Vinyl'));
    assert.equal(vinyl.title, 'The 12" Vinyl Guide');
    assert.equal(vinyl.marginalia, 'Line one.\nLine two.');
    assert.ok(res.json().books.some((b) => b.title === 'After Quote Book'));
  });

  test('resists CSV ReDoS, column flooding, and single-title bucket amplification', async () => {
    const start = Date.now();
    const evilReview = '<'.repeat(80000);
    const evilTitle = `A${' '.repeat(40000)}B`;
    const evilCols = `Title,Author,Review${','.repeat(10000)}\n"${evilTitle}",Author A,"${evilReview}"${','.repeat(10000)}`;
    const r1 = await json('POST', '/api/books/import-csv', { csv: evilCols, shelf_id: 'study-wall-a' });
    assert.equal(r1.statusCode, 200, r1.body);
    assert.equal(r1.json().imported, 1);

    // Same title across 400 distinct long-word authors (formerly O(N^2 * W^2))
    const rows = ['Title,Author'];
    const sharedPrefix = Array.from({ length: 20 }, (_, j) => `word${j}`).join(' ');
    for (let i = 0; i < 400; i++) {
      rows.push(`"Shared Bucket Title","${sharedPrefix} unique${i}"`);
    }
    const r2 = await json('POST', '/api/books/import-csv', { csv: rows.join('\n'), shelf_id: 'study-wall-a' });
    assert.equal(r2.statusCode, 200, r2.body);
    assert.equal(r2.json().imported, 400);
    assert.ok(Date.now() - start < 2500, 'pathological CSV inputs stay fast');
    db.prepare("DELETE FROM books WHERE title = 'Shared Bucket Title' OR author = 'Author A'").run();

    // Quoted embedded newline past column 200 does not split into a phantom book row.
    const wideHeader = `Title,Author${',Extra'.repeat(205)}`;
    const wideRow = `"Only One Book","Single Author"${',x'.repeat(204)},"line1\nPhantom Title,Ghost"`;
    const r3 = await json('POST', '/api/books/import-csv', { csv: `${wideHeader}\n${wideRow}`, shelf_id: 'study-wall-a' });
    assert.equal(r3.statusCode, 200, r3.body);
    assert.equal(r3.json().imported, 1);
    assert.equal(r3.json().books[0].title, 'Only One Book');
    db.prepare("DELETE FROM books WHERE title = 'Only One Book'").run();

    // Fuzzy author matching stays 100% exact past 260 same-initial-pair authors AND for >6-word names vs all-initials.
    const many = ['Title,Author'];
    for (let i = 0; i < 260; i++) many.push(`"Anthology","John${i} Watts"`);
    many.push('"Anthology","Jane Walker"');
    many.push('"Anthology","J. Walker"');
    many.push('"Anthology","Jane W."');
    many.push('"Long Name Book","Alpha Beta Gamma Delta Epsilon Zeta Eta"');
    many.push('"Long Name Book","A. B. G. D. E. Z. E."');
    const r4 = await json('POST', '/api/books/import-csv', { csv: many.join('\n'), shelf_id: 'study-wall-a' });
    assert.equal(r4.statusCode, 200, r4.body);
    assert.equal(r4.json().imported, 262);
    assert.equal(r4.json().skipped, 3);
    db.prepare("DELETE FROM books WHERE title IN ('Anthology', 'Long Name Book')").run();
  });

  test('transaction() preserves original error if SQLite already ended the transaction', () => {
    const sentinel = new Error('original sqlite failure');
    assert.throws(
      () => {
        transaction(() => {
          db.exec('ROLLBACK'); // simulate implicit SQLite abort
          throw sentinel;
        });
      },
      (err) => err === sentinel
    );
    // Subsequent transactions still work cleanly without txDepth desync.
    assert.equal(transaction(() => 42), 42);
  });
});
