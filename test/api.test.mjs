// The REST API, driven in-process against a throwaway data folder.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { mockUpstream, multipart, opdsFeed, removeDir, tinyEpub, tinyJpeg, tinyPdf, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const distDir = path.join(dataDir, 'dist');
fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>folio test shell</title>');
fs.writeFileSync(path.join(distDir, 'assets', 'app-abc123.js'), 'console.log("app")');

const { buildApp } = await import('../server/app.mjs');
const { db, closeDb, EPUB_DIR, CWA_INGEST_DIR } = await import('../server/db.mjs');

const MASK = '••••••••';
let app;

const json = (method, url, payload) => app.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });
const get = (url) => app.inject({ method: 'GET', url });

before(async () => {
  app = await buildApp({ logLevel: 'silent', distDir });
});

after(async () => {
  await app.close();
  closeDb();
  removeDir(dataDir);
});

describe('health and static files', () => {
  test('health reports counts and no server paths', async () => {
    const res = await get('/api/health');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true, books: 8, activeDirectories: 4, smtpConfigured: false });
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  test('page routes get the app shell; missing files stay missing', async () => {
    const shell = await get('/library');
    assert.equal(shell.statusCode, 200);
    assert.match(shell.body, /folio test shell/);
    assert.equal(shell.headers['cache-control'], 'no-cache');

    const asset = await get('/assets/app-abc123.js');
    assert.equal(asset.statusCode, 200);
    assert.match(asset.headers['cache-control'], /immutable/);

    assert.equal((await get('/assets/old-build.js')).statusCode, 404);
    assert.equal((await get('/covers/nope.jpg')).statusCode, 404);
    assert.equal((await get('/data/covers/nope.jpg')).statusCode, 404);

    const api = await get('/api/nope');
    assert.equal(api.statusCode, 404);
    assert.deepEqual(api.json(), { error: 'API route not found' });
    assert.equal((await app.inject({ method: 'POST', url: '/library' })).statusCode, 404);
  });
});

describe('shelves', () => {
  test('lists the seeded shelves with counts', async () => {
    const shelves = (await get('/api/shelves')).json();
    assert.deepEqual(shelves.map((s) => [s.id, s.book_count]), [['study-wall-a', 4], ['living-oak', 3], ['bedside', 1]]);
  });

  test('validates new shelves', async () => {
    assert.equal((await json('POST', '/api/shelves', {})).statusCode, 400);
    assert.equal((await json('POST', '/api/shelves', { name: '   ' })).statusCode, 400);
    assert.equal((await json('POST', '/api/shelves', { name: 'Attic', color: 'red;background:url(x)' })).statusCode, 400);
    assert.equal((await json('POST', '/api/shelves', ['Attic'])).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/shelves', payload: 'name=Attic', headers: { 'content-type': 'text/plain' } })).statusCode, 400);

    const made = await json('POST', '/api/shelves', { name: '  Attic  ' });
    assert.equal(made.statusCode, 200);
    assert.equal(made.json().name, 'Attic');
    assert.equal(made.json().room, 'Attic');
    assert.equal(made.json().color, '#e2729b');
    assert.equal(made.json().book_count, 0);
  });

  test('only an empty shelf can be removed', async () => {
    const full = await app.inject({ method: 'DELETE', url: '/api/shelves/bedside' });
    assert.equal(full.statusCode, 409);
    assert.match(full.json().error, /Move or remove the 1 book on this shelf first/);
    assert.equal((await get('/api/books')).json().filter((b) => b.shelf_id === 'bedside').length, 1, 'its book is untouched');

    const attic = (await get('/api/shelves')).json().find((s) => s.name === 'Attic');
    assert.deepEqual((await app.inject({ method: 'DELETE', url: `/api/shelves/${attic.id}` })).json(), { ok: true });
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/shelves/${attic.id}` })).statusCode, 404);
  });
});

describe('books', () => {
  test('lists shelf by shelf, in slot order', async () => {
    const books = (await get('/api/books')).json();
    assert.equal(books.length, 8);
    assert.deepEqual(
      books.map((b) => `${b.shelf_id}#${b.slot_index}`),
      ['study-wall-a#0', 'study-wall-a#1', 'study-wall-a#2', 'study-wall-a#3', 'living-oak#0', 'living-oak#1', 'living-oak#2', 'bedside#0']
    );
    assert.equal(books[0].shelf_name, 'Study · Wall A');
    assert.ok(books.every((b) => b.epub_path === ''), 'the sample books have no file');
  });

  test('rejects bad input with a readable message', async () => {
    const cases = [
      [{}, /Title is required/],
      [{ title: 'X', shelf_id: 'no-such-shelf' }, /shelf does not exist/],
      [{ title: 'X', pages: 'many' }, /Pages must be a number/],
      [{ title: 'X', spine_color: 'javascript:1' }, /colour/],
      [{ title: 'X', cover_url: 'javascript:alert(1)' }, /Cover must be/],
      [{ title: { nested: true } }, /Title must be text/]
    ];
    for (const [payload, message] of cases) {
      const res = await json('POST', '/api/books', payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.match(res.json().error, message);
    }
    assert.equal((await get('/api/books')).json().length, 8, 'nothing was created');
  });

  test('creates a book and ignores fields only the server may set', async () => {
    const res = await json('POST', '/api/books', {
      title: '  Middlemarch ',
      author: 'George Eliot',
      year: 1871,
      pages: 880,
      shelf_id: 'bedside',
      marginalia: 'A study of provincial life.',
      epub_path: 'C:\\Windows\\win.ini',
      file_size_bytes: 999,
      kindle_status: 'sent',
      catalog_no: 'No. 0001'
    });
    assert.equal(res.statusCode, 200);
    const book = res.json();
    assert.equal(book.title, 'Middlemarch');
    assert.equal(book.year, '1871');
    assert.equal(book.shelf_id, 'bedside');
    assert.equal(book.slot_index, 1, 'appended after the book already there');
    assert.equal(book.epub_path, '');
    assert.equal(book.file_size_bytes, 0);
    assert.equal(book.kindle_status, 'none');
    assert.equal(book.catalog_no, 'No. 0105', 'one past the highest number in use');
    assert.equal(book.cover_url, '/covers/gatsby.jpg');
    assert.match(book.spine_color, /^#[0-9a-f]{6}$/);

    const download = await get(`/api/books/${book.id}/download`);
    assert.equal(download.statusCode, 404);
  });

  test('updates fields, clamps numbers, refuses nonsense', async () => {
    const id = 'bk-gatsby';
    const ok = await json('PATCH', `/api/books/${id}`, { marginalia: '  Green light.  ', reading_progress: 250, edition_label: '' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().marginalia, 'Green light.');
    assert.equal(ok.json().reading_progress, 100);
    assert.equal(ok.json().edition_label, 'Hardcover');

    assert.equal((await json('PATCH', `/api/books/${id}`, { title: '' })).statusCode, 400);
    assert.equal((await json('PATCH', `/api/books/${id}`, { reading_progress: 'lots' })).statusCode, 400);
    assert.equal((await json('PATCH', `/api/books/${id}`, { kindle_status: 'teleported' })).statusCode, 400);
    assert.equal((await json('PATCH', `/api/books/${id}`, { shelf_id: '' })).statusCode, 400, 'a book always sits on a shelf');
    assert.equal((await json('PATCH', '/api/books/bk-nope', { title: 'X' })).statusCode, 404);
    assert.equal((await json('PATCH', `/api/books/${id}`, { epub_path: 'x.epub', catalog_no: 'No. 9999' })).json().catalog_no, 'No. 0014', 'unknown fields are ignored');
  });

  test('moving to another shelf appends there and closes the gap', async () => {
    const moved = await json('PATCH', '/api/books/bk-montecristo', { shelf_id: 'living-oak' });
    assert.equal(moved.json().shelf_id, 'living-oak');
    assert.equal(moved.json().slot_index, 3);
    const study = (await get('/api/books')).json().filter((b) => b.shelf_id === 'study-wall-a');
    assert.deepEqual(study.map((b) => [b.id, b.slot_index]), [['bk-gatsby', 0], ['bk-dalloway', 1], ['bk-wuthering', 2]]);
  });

  test('reorders within a shelf in one step', async () => {
    const order = async () => (await get('/api/books')).json().filter((b) => b.shelf_id === 'study-wall-a').map((b) => b.id);
    assert.deepEqual(await order(), ['bk-gatsby', 'bk-dalloway', 'bk-wuthering']);

    await json('POST', '/api/books/bk-gatsby/reorder', { delta: 1 });
    assert.deepEqual(await order(), ['bk-dalloway', 'bk-gatsby', 'bk-wuthering']);

    await json('POST', '/api/books/bk-wuthering/reorder', { position: 0 });
    assert.deepEqual(await order(), ['bk-wuthering', 'bk-dalloway', 'bk-gatsby']);

    await json('POST', '/api/books/bk-wuthering/reorder', { delta: -5 });
    assert.deepEqual(await order(), ['bk-wuthering', 'bk-dalloway', 'bk-gatsby'], 'already first: stays put');

    await json('POST', '/api/books/bk-wuthering/reorder', { delta: 99 });
    assert.deepEqual(await order(), ['bk-dalloway', 'bk-gatsby', 'bk-wuthering'], 'clamped to the end');

    assert.equal((await json('POST', '/api/books/bk-gatsby/reorder', {})).statusCode, 400);
    assert.equal((await json('POST', '/api/books/bk-nope/reorder', { delta: 1 })).statusCode, 404);

    // The older way (PATCH slot_index) lands on the same code path.
    await json('PATCH', '/api/books/bk-gatsby', { slot_index: 0 });
    assert.deepEqual(await order(), ['bk-gatsby', 'bk-dalloway', 'bk-wuthering']);
  });

  test('sending a book with no file to the Kindle says so instead of pretending', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/books/bk-pride/send-kindle' });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /no EPUB on file/);
    const pride = (await get('/api/books')).json().find((b) => b.id === 'bk-pride');
    assert.equal(pride.kindle_status, 'ready', 'status is unchanged');
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/bk-nope/send-kindle' })).statusCode, 404);
  });

  test('deleting a book closes the gap on its shelf', async () => {
    assert.deepEqual((await app.inject({ method: 'DELETE', url: '/api/books/bk-dalloway' })).json(), { ok: true });
    const study = (await get('/api/books')).json().filter((b) => b.shelf_id === 'study-wall-a');
    assert.deepEqual(study.map((b) => [b.id, b.slot_index]), [['bk-gatsby', 0], ['bk-wuthering', 1]]);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/books/bk-dalloway' })).statusCode, 404);
  });

  test('a JSON content type with no body is tolerated on DELETE', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/books/bk-nope', headers: { 'content-type': 'application/json' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'Book not found' });
  });
});

describe('uploads and downloads', () => {
  const epub = tinyEpub();
  let uploaded;

  test('stores an EPUB, reading text fields wherever they sit in the form', async () => {
    const form = multipart([
      { name: 'file', filename: 'ignored_name-here.epub', content: epub, type: 'application/epub+zip' },
      { name: 'title', value: 'Čapek — R.U.R.' },
      { name: 'author', value: 'Karel Čapek' },
      { name: 'shelf_id', value: 'bedside' }
    ]);
    const res = await app.inject({ method: 'POST', url: '/api/books/upload', ...form });
    assert.equal(res.statusCode, 200, res.body);
    uploaded = res.json();
    assert.equal(uploaded.title, 'Čapek — R.U.R.');
    assert.equal(uploaded.author, 'Karel Čapek');
    assert.equal(uploaded.shelf_id, 'bedside');
    assert.equal(uploaded.slot_index, 2);
    assert.equal(uploaded.epub_path, `${uploaded.id}.epub`);
    assert.equal(uploaded.file_size_bytes, epub.length);
    assert.equal(uploaded.kindle_status, 'ready');
    assert.equal(uploaded.edition_label, 'Digital EPUB');
    assert.equal(uploaded.year, '', 'no invented publication year');
    assert.ok(fs.existsSync(path.join(EPUB_DIR, uploaded.epub_path)));
  });

  test('downloads it back with the right type and a safe file name', async () => {
    const res = await get(`/api/books/${uploaded.id}/download`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/epub+zip');
    assert.equal(Number(res.headers['content-length']), epub.length);
    assert.equal(
      res.headers['content-disposition'],
      `attachment; filename="Capek R.U.R.epub"; filename*=UTF-8''%C4%8Capek%20R.U.R.epub`,
      'an ASCII-only header: a plain name for old clients, the real one for the rest'
    );
    assert.ok(res.rawPayload.equals(epub));
  });

  test('a title with no Latin letters still downloads under a usable name', async () => {
    const form = multipart([
      { name: 'title', value: '吾輩は猫である' },
      { name: 'file', filename: 'neko.epub', content: epub }
    ]);
    const book = (await app.inject({ method: 'POST', url: '/api/books/upload', ...form })).json();
    const res = await get(`/api/books/${book.id}/download`);
    assert.match(res.headers['content-disposition'], /^attachment; filename="book\.epub"; filename\*=UTF-8''%E5%90%BE/);
    assert.deepEqual((await app.inject({ method: 'DELETE', url: `/api/books/${book.id}` })).json(), { ok: true });
  });

  test('a PDF is labelled as a PDF and falls back to the file name for a title', async () => {
    const form = multipart([{ name: 'file', filename: 'C:\\fakepath\\field_guide-to_moss.pdf', content: tinyPdf(), type: 'application/pdf' }]);
    const res = await app.inject({ method: 'POST', url: '/api/books/upload', ...form });
    assert.equal(res.statusCode, 200, res.body);
    const book = res.json();
    assert.equal(book.title, 'field guide to moss');
    assert.equal(book.author, 'Uploaded Edition');
    assert.equal(book.edition_label, 'Digital PDF');
    assert.equal(book.source_name, 'Uploaded PDF');
    assert.equal(book.epub_path, `${book.id}.pdf`);
    const download = await get(`/api/books/${book.id}/download`);
    assert.equal(download.headers['content-type'], 'application/pdf');
  });

  test('a title taken from the file name keeps a spaced dash and tidies the rest', async () => {
    const titleFor = async (filename) => {
      const form = multipart([{ name: 'file', filename, content: epub }]);
      const book = (await app.inject({ method: 'POST', url: '/api/books/upload', ...form })).json();
      await app.inject({ method: 'DELETE', url: `/api/books/${book.id}` });
      return book.title;
    };
    assert.equal(await titleFor('Jane Austen - Emma.epub'), 'Jane Austen - Emma');
    assert.equal(await titleFor('  _the__great--gatsby_ .EPUB'), 'the great gatsby');
    assert.equal(await titleFor('---.epub'), 'Untitled upload');
    assert.equal(await titleFor('.epub'), 'Untitled upload');
  });

  test('refuses files that are not books, and leaves nothing behind', async () => {
    const before = fs.readdirSync(EPUB_DIR).length;
    const fake = multipart([{ name: 'file', filename: 'notes.epub', content: '<html><body>not a book</body></html>', type: 'application/epub+zip' }]);
    const res = await app.inject({ method: 'POST', url: '/api/books/upload', ...fake });
    assert.equal(res.statusCode, 415);
    assert.match(res.json().error, /not an EPUB or a PDF/);

    const none = multipart([{ name: 'title', value: 'No file here' }]);
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/upload', ...none })).statusCode, 400);
    assert.equal((await json('POST', '/api/books/upload', { title: 'x' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/upload', ...multipart([
      { name: 'shelf_id', value: 'no-such-shelf' },
      { name: 'file', filename: 'a.epub', content: epub }
    ]) })).statusCode, 400);
    assert.equal(fs.readdirSync(EPUB_DIR).length, before, 'no partial or orphaned files');
  });

  test('without mail settings, sending hands the file to the ingest folder', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/books/${uploaded.id}/send-kindle` });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().mode, 'cwa_ingest');
    assert.deepEqual(fs.readdirSync(CWA_INGEST_DIR), ['Čapek R.U.R. - Karel Čapek.epub']);
    assert.equal((await get('/api/books')).json().find((b) => b.id === uploaded.id).kindle_status, 'sent');
  });

  test('deleting the book deletes its file', async () => {
    const file = path.join(EPUB_DIR, uploaded.epub_path);
    assert.deepEqual((await app.inject({ method: 'DELETE', url: `/api/books/${uploaded.id}` })).json(), { ok: true });
    assert.equal(fs.existsSync(file), false);
  });

  test('a stored path from another machine cannot point outside the library folder', async () => {
    const outside = path.join(dataDir, 'outside.epub');
    fs.writeFileSync(outside, epub);
    db.prepare('UPDATE books SET epub_path = ? WHERE id = ?').run(outside, 'bk-pride');
    assert.equal((await get('/api/books/bk-pride/download')).statusCode, 404);
    db.prepare('UPDATE books SET epub_path = ? WHERE id = ?').run('..\\outside.epub', 'bk-pride');
    assert.equal((await get('/api/books/bk-pride/download')).statusCode, 404);

    // A Windows-style absolute path written by an older build still resolves by file name.
    fs.writeFileSync(path.join(EPUB_DIR, 'bk-pride.epub'), epub);
    db.prepare('UPDATE books SET epub_path = ? WHERE id = ?').run('C:\\Users\\someone\\folio\\data\\epubs\\bk-pride.epub', 'bk-pride');
    const res = await get('/api/books/bk-pride/download');
    assert.equal(res.statusCode, 200);
    assert.equal((await get('/api/books')).json().find((b) => b.id === 'bk-pride').epub_path, 'bk-pride.epub');
  });
});

describe('directories', () => {
  let custom;

  test('built-in sources are listed first', async () => {
    const dirs = (await get('/api/directories')).json();
    assert.deepEqual(dirs.map((d) => d.id), ['standard-ebooks', 'project-gutenberg', 'openlibrary', 'local-watch']);
    assert.equal(dirs.find((d) => d.id === 'local-watch').url, path.join(dataDir, 'watch'));
  });

  test('validates what can be added', async () => {
    const cases = [
      [{ name: 'X' }, /name and kind are required/],
      [{ name: 'X', kind: 'gutenberg', url: 'https://example.org/' }, /cannot be added/],
      [{ name: 'X', kind: 'opds' }, /URL or folder path is required/],
      [{ name: 'X', kind: 'opds', url: 'ftp://example.org/opds' }, /Only http and https/],
      [{ name: 'X', kind: 'opds', url: 'not a url' }, /not a valid URL/],
      [{ name: 'X', kind: 'opds', url: 'https://me:secret@example.org/opds' }, /their own fields/],
      [{ name: 'X', kind: 'opds', url: 'http://169.254.169.254/latest' }, /reserved/],
      [{ name: 'X', kind: 'local_folder', url: 'books/here' }, /full path/]
    ];
    for (const [payload, message] of cases) {
      const res = await json('POST', '/api/directories', payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.match(res.json().error, message);
    }
  });

  test('never returns stored secrets', async () => {
    const res = await json('POST', '/api/directories', {
      name: 'Home Calibre',
      kind: 'opds',
      url: 'http://192.168.1.10:8083/opds/search/{searchTerms}',
      username: 'reader',
      password: ' pass word ',
      api_key: 'k-123'
    });
    assert.equal(res.statusCode, 200, res.body);
    custom = res.json();
    assert.equal(custom.password, MASK);
    assert.equal(custom.api_key, MASK);
    assert.equal(custom.username, 'reader');
    assert.equal(custom.url, 'http://192.168.1.10:8083/opds/search/{searchTerms}');
    const listed = (await get('/api/directories')).json().find((d) => d.id === custom.id);
    assert.equal(listed.password, MASK);
    assert.equal(db.prepare('SELECT password FROM directories WHERE id = ?').get(custom.id).password, ' pass word ', 'stored exactly as typed');
  });

  test('saving the masked placeholder back keeps the secret', async () => {
    const res = await json('PATCH', `/api/directories/${custom.id}`, { name: 'Calibre', password: MASK, api_key: MASK, enabled: false });
    assert.equal(res.json().name, 'Calibre');
    assert.equal(res.json().enabled, 0);
    const row = db.prepare('SELECT password, api_key FROM directories WHERE id = ?').get(custom.id);
    assert.deepEqual({ ...row }, { password: ' pass word ', api_key: 'k-123' });

    await json('PATCH', `/api/directories/${custom.id}`, { password: '' });
    assert.equal(db.prepare('SELECT password FROM directories WHERE id = ?').get(custom.id).password, '');
    assert.equal((await json('PATCH', `/api/directories/${custom.id}`, { url: 'file:///etc' })).statusCode, 400);
    assert.equal((await json('PATCH', '/api/directories/dir-nope', { enabled: true })).statusCode, 404);
  });

  test('built-in sources can be paused but not changed or removed', async () => {
    const res = await json('PATCH', '/api/directories/openlibrary', { enabled: false, name: 'Renamed', url: 'http://127.0.0.1:1/' });
    assert.equal(res.json().enabled, 0);
    assert.equal(res.json().name, 'OpenLibrary / IA');
    assert.equal(res.json().url, 'https://openlibrary.org/search.json');
    const del = await app.inject({ method: 'DELETE', url: '/api/directories/openlibrary' });
    assert.equal(del.statusCode, 400);
  });

  test('a custom directory can be removed, also by an older front end', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/directories/${custom.id}`, headers: { 'content-type': 'application/json' } });
    assert.deepEqual(res.json(), { ok: true });
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/directories/${custom.id}` })).statusCode, 404);
  });
});

describe('search', () => {
  let upstreamA;
  let upstreamB;

  before(async () => {
    for (const id of ['standard-ebooks', 'project-gutenberg', 'openlibrary']) {
      await json('PATCH', `/api/directories/${id}`, { enabled: false });
    }
    upstreamA = await mockUpstream((req, res, url) => {
      res.setHeader('content-type', 'application/atom+xml');
      if (url.pathname === '/opds/find') {
        return res.end(opdsFeed([{ id: 'a9', title: `Found ${url.searchParams.get('q')}`, epub: '/dl/a9.epub' }]));
      }
      return res.end(opdsFeed(
        [
          { id: 'menu', title: 'Browse by author', nav: '/opds/authors' },
          { id: 'a1', title: 'Alpha One', epub: '/dl/a1.epub', cover: '/c/a1.jpg' },
          { id: 'a2', title: 'Alpha Two', epub: 'https://cdn.example.org/a2.epub' },
          { id: 'a3', title: 'Alpha Three', pdf: '/dl/a3.pdf' }
        ],
        { search: '/opds/find?q={searchTerms}' }
      ));
    });
    upstreamB = await mockUpstream((req, res) => {
      res.setHeader('content-type', 'application/atom+xml');
      res.end(opdsFeed([{ id: 'b1', title: 'Beta One', epub: '/b1.epub' }, { id: 'b2', title: 'Beta Two', epub: '/b2.epub' }]));
    });
    await json('POST', '/api/directories', { name: 'Catalog A', kind: 'opds', url: `${upstreamA.origin}/opds` });
    await json('POST', '/api/directories', { name: 'Catalog B', kind: 'opds', url: `${upstreamB.origin}/opds` });
    await json('POST', '/api/directories', { name: 'Unplugged', kind: 'opds', url: 'http://127.0.0.1:1/opds' });
  });

  after(async () => {
    await upstreamA.close();
    await upstreamB.close();
  });

  test('deals the sources out in turn and reports each one', async () => {
    const res = await get('/api/search?q=');
    assert.equal(res.statusCode, 200);
    const { results, sources } = res.json();
    assert.deepEqual(results.map((r) => r.title).sort(), ['Alpha One', 'Alpha Three', 'Alpha Two', 'Beta One', 'Beta Two']);
    assert.notEqual(results[0].sourceName, results[1].sourceName, 'the first screen is not one catalog');
    assert.deepEqual(results.filter((r) => r.sourceName === 'Catalog A').map((r) => r.title), ['Alpha One', 'Alpha Two', 'Alpha Three']);
    assert.ok(!results.some((r) => r.title === 'Browse by author'), 'a menu entry is not a book');

    const one = results.find((r) => r.title === 'Alpha One');
    assert.equal(one.downloadUrl, `${upstreamA.origin}/dl/a1.epub`);
    assert.equal(one.coverUrl, `${upstreamA.origin}/c/a1.jpg`);
    assert.equal(one.format, 'EPUB3');
    assert.equal(one.year, '1901');
    assert.equal(results.find((r) => r.title === 'Alpha Three').format, 'PDF');

    const byName = Object.fromEntries(sources.map((s) => [s.sourceName, s]));
    assert.equal(byName['Catalog A'].count, 3);
    assert.equal(byName['Catalog B'].ok, true);
    assert.equal(byName['Local Server Folder'].count, 0);
    assert.equal(byName.Unplugged.ok, false);
    assert.ok(byName.Unplugged.error.length > 0);
    assert.equal(byName['OpenLibrary / IA'], undefined, 'paused sources are not asked');
  });

  test('uses the search address a catalog advertises', async () => {
    const dirA = (await get('/api/directories')).json().find((d) => d.name === 'Catalog A');
    const res = await get(`/api/search?q=${encodeURIComponent('moby dick')}&source=${dirA.id}`);
    const { results, sources, query } = res.json();
    assert.equal(query, 'moby dick');
    assert.deepEqual(results.map((r) => r.title), ['Found moby dick']);
    assert.equal(sources.length, 1);
    assert.ok(upstreamA.requests.some((r) => r.path === '/opds/find?q=moby%20dick'));
  });

  test('a catalog without search is filtered locally', async () => {
    const dirB = (await get('/api/directories')).json().find((d) => d.name === 'Catalog B');
    const { results } = (await get(`/api/search?q=two&source=${dirB.id}`)).json();
    assert.deepEqual(results.map((r) => r.title), ['Beta Two']);
    assert.deepEqual((await get(`/api/search?q=zzz&source=${dirB.id}`)).json().results, []);
  });

  test('very long queries are cut, unknown sources return nothing', async () => {
    const res = await get(`/api/search?q=${'x'.repeat(500)}&source=does-not-exist`);
    assert.equal(res.json().query.length, 200);
    assert.deepEqual(res.json().results, []);
  });

  test('ISBN lookups are checked before anything is fetched', async () => {
    const res = await get('/api/isbn/12345');
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /10 or 13 digits/);
  });
});

describe('search-result artwork', () => {
  let priv; // a catalog on the home network whose feed and covers need its password
  let nosy; // another catalog the user added, which lists a cover that lives on the first one
  let privDir;
  let nosyDir;
  const jpeg = tinyJpeg();
  const signIn = `Basic ${Buffer.from('reader:open sesame').toString('base64')}`;

  const search = async (dir) => (await get(`/api/search?q=&source=${dir.id}`)).json().results;
  const coverOf = async (dir, title) => (await search(dir)).find((r) => r.title === title).coverUrl;
  const artwork = (coverUrl) => get(`/api/search/cover?url=${encodeURIComponent(coverUrl)}`);

  before(async () => {
    priv = await mockUpstream((req, res, url) => {
      const send = (type, body, status = 200) => {
        res.writeHead(status, { 'content-type': type });
        res.end(body);
      };
      if (req.headers.authorization !== signIn) return send('text/plain', 'sign in first', 401);
      switch (url.pathname) {
        case '/opds':
          return send('application/atom+xml', opdsFeed([
            { id: 'p1', title: 'With Artwork', epub: '/dl/p1.epub', cover: '/c/good.jpg' },
            { id: 'p2', title: 'Page For A Cover', epub: '/dl/p2.epub', cover: '/c/page.jpg' },
            { id: 'p3', title: 'Placeholder Cover', epub: '/dl/p3.epub', cover: '/c/pixel.gif' },
            { id: 'p4', title: 'Missing Cover', epub: '/dl/p4.epub', cover: '/c/missing.jpg' },
            { id: 'p5', title: 'Enormous Cover', epub: '/dl/p5.epub', cover: '/c/huge.jpg' },
            { id: 'p6', title: 'Router Cover', epub: '/dl/p6.epub', cover: 'http://10.11.12.13/status.jpg' }
          ]));
        case '/c/good.jpg':
        case '/c/private.jpg':
          return send('image/jpeg', jpeg);
        case '/c/page.jpg':
          return send('image/jpeg', '<html><script>alert(1)</script></html>'.padEnd(600, ' '));
        case '/c/pixel.gif':
          return send('image/gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'));
        case '/c/huge.jpg':
          return send('image/jpeg', Buffer.concat([jpeg, Buffer.alloc(4 * 1024 * 1024)]));
        default:
          return send('text/plain', 'not found', 404);
      }
    });
    nosy = await mockUpstream((req, res) => {
      res.writeHead(200, { 'content-type': 'application/atom+xml' });
      res.end(opdsFeed([{ id: 'n1', title: 'Borrowed Cover', epub: '/n1.epub', cover: `${priv.origin}/c/private.jpg` }]));
    });
    privDir = (await json('POST', '/api/directories', {
      name: 'Private Catalog',
      kind: 'opds',
      url: `${priv.origin}/opds`,
      username: 'reader',
      password: 'open sesame'
    })).json();
    nosyDir = (await json('POST', '/api/directories', { name: 'Nosy Catalog', kind: 'opds', url: `${nosy.origin}/opds` })).json();
  });

  after(async () => {
    await priv.close();
    await nosy.close();
  });

  test('the server fetches the artwork, signed in to the catalog it came from', async () => {
    const link = await coverOf(privDir, 'With Artwork');
    assert.equal(link, `${priv.origin}/c/good.jpg`, "the result keeps the catalog's own link");

    const res = await artwork(link);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['content-type'], 'image/jpeg');
    assert.equal(res.headers['cache-control'], 'private, max-age=86400');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.rawPayload.equals(jpeg));
  });

  test('only artwork that a search offered is fetched', async () => {
    await search(privDir);
    const asked = priv.requests.length;
    for (const link of [`${priv.origin}/c/private.jpg`, `${priv.origin}/opds`, 'https://example.org/cover.jpg', 'file:///etc/passwd', '']) {
      const res = await artwork(link);
      assert.equal(res.statusCode, 404, link);
      assert.match(res.json().error, /not part of a recent search/);
    }
    assert.equal((await get('/api/search/cover')).statusCode, 404);
    const twice = `/api/search/cover?url=${encodeURIComponent(`${priv.origin}/c/good.jpg`)}&url=x`;
    assert.equal((await get(twice)).statusCode, 404, 'two values are not a link');
    assert.equal(priv.requests.length, asked, 'the catalog was not contacted');
  });

  test('anything that is not real artwork is refused rather than passed on', async () => {
    for (const [title, message] of [
      ['Page For A Cover', /no usable image/],
      ['Placeholder Cover', /no usable image/],
      ['Missing Cover', /HTTP 404/],
      ['Enormous Cover', /larger than the 4 MB limit/],
      ['Router Cover', /private or reserved network/]
    ]) {
      const res = await artwork(await coverOf(privDir, title));
      assert.equal(res.statusCode, 502, title);
      assert.match(res.headers['content-type'], /^application\/json/, title);
      assert.match(res.json().error, message, title);
    }
  });

  test('another catalog cannot borrow the password', async () => {
    const link = await coverOf(nosyDir, 'Borrowed Cover');
    assert.equal(link, `${priv.origin}/c/private.jpg`);

    const res = await artwork(link);
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /HTTP 401/);
    assert.equal(priv.requests.filter((r) => r.path === '/c/private.jpg').at(-1).headers.authorization, undefined);
  });

  test('pausing a catalog withdraws its artwork', async () => {
    const link = await coverOf(privDir, 'With Artwork');
    assert.equal((await artwork(link)).statusCode, 200);

    await json('PATCH', `/api/directories/${privDir.id}`, { enabled: false });
    const res = await artwork(link);
    assert.equal(res.statusCode, 404);
    assert.match(res.json().error, /not part of a recent search/);
  });
});

describe('settings', () => {
  test('lists only the known settings, with the effective ingest folder', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('deliveryMode', 'cwa_ingest')").run();
    const settings = (await get('/api/settings')).json();
    assert.deepEqual(Object.keys(settings).sort(), ['autoSendKindle', 'cwaIngestDir', 'kindleEmail', 'smtpFrom', 'smtpHost', 'smtpPass', 'smtpPort', 'smtpUser']);
    assert.equal(settings.cwaIngestDir, CWA_INGEST_DIR);
    assert.equal(settings.smtpPort, '587');
  });

  test('validates changes', async () => {
    const cases = [
      [{ kindleEmail: 'not-an-address' }, /does not look like an email/],
      [{ smtpHost: 'https://smtp.example.org/' }, /server name/],
      [{ smtpPort: '70000' }, /between 1 and 65535/],
      [{ smtpPort: 'smtp' }, /between 1 and 65535/],
      [{ cwaIngestDir: 'relative/folder' }, /full path/],
      [{ smtpUser: { nested: true } }, /must be text/]
    ];
    for (const [payload, message] of cases) {
      const res = await json('PUT', '/api/settings', payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.match(res.json().error, message);
    }
    assert.equal((await json('PUT', '/api/settings', ['nope'])).statusCode, 400);
  });

  test('saves known keys, masks the password, ignores everything else', async () => {
    const res = await json('PUT', '/api/settings', {
      kindleEmail: ' reader@kindle.com ',
      smtpHost: 'smtp.example.org',
      smtpPort: 465,
      smtpUser: 'me@example.org',
      smtpPass: 'hunter2 ',
      autoSendKindle: true,
      cwaIngestDir: CWA_INGEST_DIR,
      'internal.session': 'overwritten',
      evil: 'x'
    });
    assert.equal(res.statusCode, 200, res.body);
    const saved = res.json();
    assert.equal(saved.kindleEmail, 'reader@kindle.com');
    assert.equal(saved.smtpPort, '465');
    assert.equal(saved.smtpPass, MASK);
    assert.equal(saved.autoSendKindle, 'true');
    assert.equal(saved.evil, undefined);
    const raw = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
    assert.equal(raw.smtpPass, 'hunter2 ', 'a password keeps its spaces');
    assert.equal(raw.cwaIngestDir, '', 'saving the default folder stores no override');
    assert.equal(raw.evil, undefined);
    assert.equal(raw['internal.session'], undefined);

    await json('PUT', '/api/settings', { smtpPass: MASK, smtpUser: 'other@example.org' });
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtpPass'").get().value, 'hunter2 ');
    assert.equal((await get('/api/health')).json().smtpConfigured, true);

    await json('PUT', '/api/settings', { smtpHost: '', kindleEmail: '', smtpPass: '', autoSendKindle: 'false' });
    assert.equal((await get('/api/settings')).json().smtpPass, '');
  });
});
