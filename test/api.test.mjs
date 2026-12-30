// The REST API, driven in-process against a throwaway data folder.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { bookEpub, mockUpstream, multipart, opdsFeed, removeDir, tinyEpub, tinyJpeg, tinyPdf, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const distDir = path.join(dataDir, 'dist');
fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>folio test shell</title>');
fs.writeFileSync(path.join(distDir, 'assets', 'app-abc123.js'), 'console.log("app")');

const { buildApp } = await import('../server/app.mjs');
const { db, closeDb, COVER_CACHE_DIR, DATA_DIR, EPUB_DIR, CWA_INGEST_DIR, resolveBookFile, runStartupMaintenance } = await import('../server/db.mjs');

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
    assert.deepEqual(res.json(), {
      ok: true,
      mode: 'all',
      clubsEnabled: true,
      authProviders: { local: true, apple: false, google: false },
      books: 8,
      activeDirectories: 4,
      smtpConfigured: false,
      kindleConfigured: false
    });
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
    assert.equal(pride.kindle_status, 'none', 'status is unchanged');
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
    assert.equal(await titleFor('  _the__small--gatsby_ .EPUB'), 'the small gatsby');
    assert.equal(await titleFor('---.epub'), 'Untitled upload');
    assert.equal(await titleFor('.epub'), 'Untitled upload');
  });

  test('an upload fills in the book that is already shelved without a file', async () => {
    const before = (await get('/api/books')).json();
    const paper = before.find((b) => b.id === 'bk-wuthering');
    const send = () => app.inject({ method: 'POST', url: '/api/books/upload', ...multipart([
      { name: 'title', value: 'wuthering heights' },
      { name: 'author', value: 'Bronte, Emily' },
      { name: 'shelf_id', value: 'bedside' },
      { name: 'file', filename: 'wh.epub', content: epub }
    ]) });

    const res = await send();
    assert.equal(res.statusCode, 200, res.body);
    const filled = res.json();
    assert.equal(filled.id, 'bk-wuthering');
    assert.equal(filled.filled_existing, true);
    assert.equal(filled.epub_path, 'bk-wuthering.epub');
    assert.equal(filled.file_size_bytes, epub.length);
    assert.equal(filled.kindle_status, 'ready');
    assert.equal(filled.source_name, 'Uploaded EPUB');
    // Everything the owner had stays, the shelf included.
    for (const key of ['title', 'author', 'shelf_id', 'slot_index', 'cover_url', 'marginalia', 'edition_label', 'catalog_no', 'year', 'isbn', 'pages']) {
      assert.equal(filled[key], paper[key], key);
    }
    assert.equal((await get('/api/books')).json().length, before.length, 'no second copy');
    assert.ok((await get('/api/books/bk-wuthering/download')).rawPayload.equals(epub));

    // It has its file now, so the same upload again is a book of its own.
    const again = (await send()).json();
    assert.notEqual(again.id, 'bk-wuthering');
    assert.equal(again.filled_existing, undefined);
    assert.equal(again.shelf_id, 'bedside');
    await app.inject({ method: 'DELETE', url: `/api/books/${again.id}` });
  });

  test('a file name is enough when it points at exactly one book', async () => {
    const upload = async (filename) => (await app.inject({ method: 'POST', url: '/api/books/upload', ...multipart([{ name: 'file', filename, content: epub }]) })).json();

    const gatsby = await upload('The_Great_Gatsby.epub');
    assert.equal(gatsby.id, 'bk-gatsby');
    assert.equal(gatsby.title, 'The Great Gatsby');
    assert.equal(gatsby.author, 'F. Scott Fitzgerald');

    // Two shelved books share this title, so nothing is guessed.
    const first = (await json('POST', '/api/books', { title: 'Collected Letters', author: 'One Writer' })).json();
    const second = (await json('POST', '/api/books', { title: 'Collected Letters', author: 'Another Writer' })).json();
    const letters = await upload('collected-letters.epub');
    assert.ok(![first.id, second.id].includes(letters.id));
    assert.equal(letters.filled_existing, undefined);
    for (const id of [first.id, second.id, letters.id]) await app.inject({ method: 'DELETE', url: `/api/books/${id}` });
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

  test('asked to, an upload that would be a second copy is held back until it is confirmed', async () => {
    const before = fs.readdirSync(EPUB_DIR).length;
    const send = (fields) => app.inject({ method: 'POST', url: '/api/books/upload', ...multipart([
      ...fields.map(([name, value]) => ({ name, value })),
      { name: 'file', filename: 'again.epub', content: epub }
    ]) });
    const typed = [['title', uploaded.title], ['author', uploaded.author]];

    const asked = await send([...typed, ['on_duplicate', 'ask']]);
    assert.equal(asked.statusCode, 409, asked.body);
    assert.deepEqual(asked.json().duplicate, { id: uploaded.id, title: uploaded.title });
    assert.equal(fs.readdirSync(EPUB_DIR).length, before, 'nothing was stored');

    const other = await send([['title', uploaded.title], ['author', 'Somebody Else'], ['on_duplicate', 'ask']]);
    assert.equal(other.statusCode, 200, 'the same title by another author is another book');
    const confirmed = await send(typed);
    assert.equal(confirmed.statusCode, 200);
    for (const res of [other, confirmed]) await app.inject({ method: 'DELETE', url: `/api/books/${res.json().id}` });
  });

  test('with neither mail nor Calibre-Web-Automated set up, sending says so and claims nothing', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/books/${uploaded.id}/send-kindle` });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /isn’t set up yet.*Kindle’s email address and a mail server.*Directories/);
    assert.deepEqual(fs.readdirSync(CWA_INGEST_DIR), []);
    assert.equal((await get('/api/books')).json().find((b) => b.id === uploaded.id).kindle_status, 'ready');
  });

  test('without mail settings, sending hands the file to the ingest folder of Calibre-Web-Automated', async (t) => {
    process.env.CWA_INGEST_DIR = CWA_INGEST_DIR;
    t.after(() => delete process.env.CWA_INGEST_DIR);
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

describe('giving a shelved book its file', () => {
  const epub = tinyEpub();
  const attach = (id, content, filename = 'book.epub') =>
    app.inject({ method: 'POST', url: `/api/books/${id}/file`, ...multipart([{ name: 'file', filename, content }]) });

  test('a book that had none gets one', async () => {
    const res = await attach('bk-mobydick', epub);
    assert.equal(res.statusCode, 200, res.body);
    const book = res.json();
    assert.equal(book.epub_path, 'bk-mobydick.epub');
    assert.equal(book.file_size_bytes, epub.length);
    assert.equal(book.kindle_status, 'ready');
    assert.equal(book.source_name, 'Uploaded EPUB');
    assert.equal(book.title, 'Moby Dick');
    assert.equal(book.cover_url, '/covers/mobydick.jpg');
    assert.ok((await get('/api/books/bk-mobydick/download')).rawPayload.equals(epub));
  });

  test('a PDF replaces the EPUB, and the old file goes', async () => {
    const res = await attach('bk-mobydick', tinyPdf(), 'scan.pdf');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().epub_path, 'bk-mobydick.pdf');
    assert.equal(res.json().source_name, 'Uploaded PDF');
    assert.equal(fs.existsSync(path.join(EPUB_DIR, 'bk-mobydick.epub')), false);
    assert.equal((await get('/api/books/bk-mobydick/download')).headers['content-type'], 'application/pdf');
  });

  test('a PDF can be opened in the browser; an EPUB is always a download', async () => {
    const inline = await get('/api/books/bk-mobydick/download?inline=1');
    assert.match(inline.headers['content-disposition'], /^inline; filename="Moby Dick\.pdf"/);
    assert.match((await get('/api/books/bk-mobydick/download')).headers['content-disposition'], /^attachment; /);
    assert.match((await get('/api/books/bk-wuthering/download?inline=1')).headers['content-disposition'], /^attachment; /);
  });

  test('what is not a book is refused and the current file stays', async () => {
    const before = fs.readdirSync(EPUB_DIR).sort();
    const res = await attach('bk-mobydick', '<html><body>sign in</body></html>');
    assert.equal(res.statusCode, 415);
    assert.match(res.json().error, /not an EPUB or a PDF/);
    assert.equal((await attach('bk-nope', epub)).statusCode, 404);
    assert.equal((await json('POST', '/api/books/bk-mobydick/file', { file: 'x' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/bk-mobydick/file', ...multipart([{ name: 'title', value: 'no file' }]) })).statusCode, 400);
    assert.deepEqual(fs.readdirSync(EPUB_DIR).sort(), before, 'nothing added, nothing lost');
    assert.equal((await get('/api/books')).json().find((b) => b.id === 'bk-mobydick').epub_path, 'bk-mobydick.pdf');
  });
});

describe('cover pictures', () => {
  const jpeg = tinyJpeg();
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 3)]);
  const coverDir = path.join(dataDir, 'covers');
  const send = (id, content, filename = 'cover.jpg', type = 'image/jpeg') =>
    app.inject({ method: 'POST', url: `/api/books/${id}/cover`, ...multipart([{ name: 'cover', filename, content, type }]) });

  test('an uploaded picture becomes the cover, at an address of its own', async () => {
    const res = await send('bk-dracula', jpeg);
    assert.equal(res.statusCode, 200, res.body);
    const first = res.json().cover_url;
    assert.match(first, /^\/data\/covers\/bk-dracula-[0-9a-f]{10}\.jpg$/);
    const served = await get(first);
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers['content-type'], 'image/jpeg');
    assert.ok(served.rawPayload.equals(jpeg));

    // Another picture has another address, so no browser shows the old one, and the old file goes.
    const second = (await send('bk-dracula', png, 'cover.png', 'image/png')).json().cover_url;
    assert.match(second, /^\/data\/covers\/bk-dracula-[0-9a-f]{10}\.png$/);
    assert.equal((await get(first)).statusCode, 404);
    assert.deepEqual(fs.readdirSync(coverDir), [path.basename(second)]);
  });

  test('a cover two books share stays until neither shows it', async () => {
    const shared = (await get('/api/books')).json().find((b) => b.id === 'bk-dracula').cover_url;
    assert.equal((await json('PATCH', '/api/books/bk-doriangray', { cover_url: shared })).json().cover_url, shared);

    // Clearing the cover puts the stock picture back.
    assert.equal((await json('PATCH', '/api/books/bk-dracula', { cover_url: '' })).json().cover_url, '/covers/gatsby.jpg');
    assert.equal((await get(shared)).statusCode, 200, 'Dorian Gray still shows it');
    assert.equal((await json('PATCH', '/api/books/bk-doriangray', { cover_url: '/covers/doriangray.jpg' })).json().cover_url, '/covers/doriangray.jpg');
    assert.equal((await get(shared)).statusCode, 404);
    assert.deepEqual(fs.readdirSync(coverDir), []);
    await json('PATCH', '/api/books/bk-dracula', { cover_url: '/covers/dracula.jpg' });
  });

  test('refuses what is not a picture, and keeps the cover the book had', async () => {
    const cases = [
      [Buffer.from('<html>not a picture</html>'.padEnd(600)), 415, /not a JPEG, PNG, WebP or GIF/],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'.padEnd(600)), 415, /not a JPEG, PNG, WebP or GIF/],
      [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 415, /not a JPEG, PNG, WebP or GIF/],
      [Buffer.concat([jpeg, Buffer.alloc(8 * 1024 * 1024)]), 413, /larger than 8 MB/]
    ];
    for (const [content, status, message] of cases) {
      const res = await send('bk-dracula', content);
      assert.equal(res.statusCode, status, res.body.slice(0, 120));
      assert.match(res.json().error, message);
    }
    assert.equal((await send('bk-nope', jpeg)).statusCode, 404);
    assert.equal((await json('POST', '/api/books/bk-dracula/cover', { cover: 'x' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/bk-dracula/cover', ...multipart([{ name: 'note', value: 'no picture' }]) })).statusCode, 400);
    assert.equal((await get('/api/books')).json().find((b) => b.id === 'bk-dracula').cover_url, '/covers/dracula.jpg');
    assert.deepEqual(fs.readdirSync(coverDir), []);
  });

  test('removing a book removes its stored cover', async () => {
    const book = (await json('POST', '/api/books', { title: 'Short Stay' })).json();
    const cover = (await send(book.id, jpeg)).json().cover_url;
    assert.equal((await get(cover)).statusCode, 200);
    await app.inject({ method: 'DELETE', url: `/api/books/${book.id}` });
    assert.equal((await get(cover)).statusCode, 404);
  });
});

describe('what an EPUB says about itself', () => {
  const cover = tinyJpeg();
  const voyage = bookEpub({
    title: 'The Voyage Out',
    author: 'Virginia Woolf',
    year: '1915',
    isbn: '9780199539307',
    cover,
    chapters: [
      { title: 'The Thames', html: '<p>As the streets that lead from the Strand are very narrow, it is better not to walk down them arm-in-arm.</p><p>Second paragraph.</p>' },
      { title: 'At Sea', html: '<p>Plain <em>and</em> simple.<script>alert(1)</script></p><blockquote><p>A letter, quoted.</p></blockquote><hr/><p>After the break,<br/>a new line.</p>' }
    ]
  });
  const upload = (parts) => app.inject({ method: 'POST', url: '/api/books/upload', ...multipart(parts) });
  const remove = (id) => app.inject({ method: 'DELETE', url: `/api/books/${id}` });
  let shelved;

  test('an upload with nothing typed takes its title, author, year, ISBN and cover from the file', async () => {
    const res = await upload([{ name: 'file', filename: 'download (3).epub', content: voyage }]);
    assert.equal(res.statusCode, 200, res.body);
    shelved = res.json();
    assert.equal(shelved.title, 'The Voyage Out');
    assert.equal(shelved.author, 'Virginia Woolf');
    assert.equal(shelved.year, '1915');
    assert.equal(shelved.isbn, '9780199539307');
    assert.equal(shelved.filled_existing, undefined);
    assert.match(shelved.cover_url, new RegExp(`^/data/covers/${shelved.id}-[0-9a-f]{10}\\.jpg$`));
    assert.ok((await get(shelved.cover_url)).rawPayload.equals(cover));
  });

  test('what was typed wins over what the file says', async () => {
    const res = await upload([{ name: 'title', value: 'My Own Name For It' }, { name: 'file', filename: 'x.epub', content: voyage }]);
    const book = res.json();
    assert.equal(book.title, 'My Own Name For It');
    assert.equal(book.author, 'Virginia Woolf');
    await remove(book.id);
  });

  test('the preview lists the chapters and gives one as plain text', async () => {
    const info = await get(`/api/books/${shelved.id}/preview`);
    assert.equal(info.statusCode, 200, info.body);
    assert.deepEqual(info.json(), {
      title: 'The Voyage Out',
      author: 'Virginia Woolf',
      language: 'en',
      publisher: '',
      year: '1915',
      isbn: '9780199539307',
      description: '',
      series: '',
      seriesNo: '',
      chapters: [{ index: 0, title: 'The Thames' }, { index: 1, title: 'At Sea' }],
      hasCover: true,
      place: { chapter: 0, block: 0 }
    });

    const chapter = await get(`/api/books/${shelved.id}/preview/1`);
    assert.equal(chapter.statusCode, 200, chapter.body);
    assert.deepEqual(chapter.json(), {
      index: 1,
      title: 'At Sea',
      chapterCount: 2,
      blocks: [
        { type: 'heading', text: 'At Sea' },
        { type: 'paragraph', text: 'Plain and simple.', italic: [[6, 9]] },
        { type: 'quote', text: 'A letter, quoted.' },
        { type: 'break', text: '' },
        { type: 'paragraph', text: 'After the break,\na new line.' }
      ],
      truncated: false
    });
  });

  test('the reader’s place is kept until the book gets another file', async () => {
    const place = async () => (await get(`/api/books/${shelved.id}/preview`)).json().place;
    assert.equal((await json('PUT', `/api/books/${shelved.id}/place`, { chapter: 1, block: 4 })).statusCode, 200);
    assert.deepEqual(await place(), { chapter: 1, block: 4 });
    assert.equal((await json('PUT', `/api/books/${shelved.id}/place`, { chapter: 'x', block: 0 })).statusCode, 400);
    assert.equal((await json('PUT', '/api/books/bk-nope/place', { chapter: 1, block: 0 })).statusCode, 404);
    db.prepare('UPDATE books SET read_chapter = 0, read_block = 0 WHERE id = ?').run(shelved.id);
  });

  test('a preview that cannot be given says why', async () => {
    const cases = [
      [`/api/books/${shelved.id}/preview/2`, 404, /^That chapter does not exist\.$/],
      [`/api/books/${shelved.id}/preview/-1`, 404, /^That chapter does not exist\.$/],
      [`/api/books/${shelved.id}/preview/first`, 404, /^That chapter does not exist\.$/],
      [`/api/books/${shelved.id}/preview/1e0`, 404, /^That chapter does not exist\.$/],
      ['/api/books/bk-nope/preview', 404, /^Book not found$/],
      ['/api/books/bk-dracula/preview', 404, /holds no file for this book yet/],
      ['/api/books/bk-dracula/preview/0', 404, /holds no file for this book yet/],
      ['/api/books/bk-mobydick/preview', 415, /Only an EPUB can be previewed here/],
      // A ZIP with the EPUB marker and no book inside.
      ['/api/books/bk-wuthering/preview', 422, /^This file is not a readable EPUB\.$/],
      ['/api/books/bk-wuthering/preview/0', 422, /^This file is not a readable EPUB\.$/]
    ];
    for (const [url, status, message] of cases) {
      const res = await get(url);
      assert.equal(res.statusCode, status, url);
      assert.match(res.json().error, message, url);
    }
  });

  test('the ISBN inside the file finds the book already on the shelf, whatever it is called there', async () => {
    const paper = (await json('POST', '/api/books', { title: 'Woolf, first novel', author: 'V. Woolf', isbn: '0-19-953930-8', shelf_id: 'bedside' })).json();
    const res = await upload([{ name: 'file', filename: 'voyage.epub', content: voyage }]);
    assert.equal(res.statusCode, 200, res.body);
    const filled = res.json();
    assert.equal(filled.id, paper.id);
    assert.equal(filled.filled_existing, true);
    assert.equal(filled.title, 'Woolf, first novel');
    assert.equal(filled.author, 'V. Woolf');
    assert.equal(filled.isbn, '0-19-953930-8');
    assert.equal(filled.year, '1915', 'a blank year is filled in');
    assert.equal(filled.epub_path, `${paper.id}.epub`);
    // It had only the stock picture, so the file's own cover is shown.
    assert.match(filled.cover_url, new RegExp(`^/data/covers/${paper.id}-[0-9a-f]{10}\\.jpg$`));
    assert.ok((await get(filled.cover_url)).rawPayload.equals(cover));
    await remove(paper.id);
    assert.equal((await get(filled.cover_url)).statusCode, 404);
    assert.equal((await get(shelved.cover_url)).statusCode, 200, 'the first upload keeps its own copy of the picture');
  });

  test('a file given to a shelved book fills in only what was blank', async () => {
    const plain = (await json('POST', '/api/books', { title: 'Blank Slate' })).json();
    assert.equal(plain.cover_url, '/covers/gatsby.jpg');
    const res = await app.inject({ method: 'POST', url: `/api/books/${plain.id}/file`, ...multipart([{ name: 'file', filename: 'v.epub', content: voyage }]) });
    assert.equal(res.statusCode, 200, res.body);
    const book = res.json();
    assert.equal(book.title, 'Blank Slate');
    assert.equal(book.year, '1915');
    assert.equal(book.isbn, '9780199539307');
    assert.match(book.cover_url, new RegExp(`^/data/covers/${plain.id}-[0-9a-f]{10}\\.jpg$`));

    // A book with artwork of its own keeps it.
    const dracula = await app.inject({ method: 'POST', url: '/api/books/bk-dracula/file', ...multipart([{ name: 'file', filename: 'v.epub', content: voyage }]) });
    assert.equal(dracula.json().cover_url, '/covers/dracula.jpg');
    assert.equal((await get('/api/books/bk-dracula/preview')).json().title, 'The Voyage Out');

    await remove(plain.id);
    await remove(shelved.id);
    assert.equal((await get(shelved.cover_url)).statusCode, 404, 'the last book showing that picture is gone');
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'covers')), []);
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

  test('another catalog cannot pivot into or borrow credentials from a private catalog', async () => {
    const link = await coverOf(nosyDir, 'Borrowed Cover');
    assert.equal(link, `${priv.origin}/c/private.jpg`);
    const before = priv.requests.filter((r) => r.path === '/c/private.jpg').length;

    const res = await artwork(link);
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /private or reserved network/);
    assert.equal(priv.requests.filter((r) => r.path === '/c/private.jpg').length, before, 'private catalog was never contacted');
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

describe('series and tags', () => {
  test('are saved and tidied', async () => {
    const made = (await json('POST', '/api/books', { title: 'Leviathan Wakes', author: 'James S. A. Corey', tags: 'sci-fi' })).json();
    assert.deepEqual([made.series, made.series_no, made.tags], ['', '', 'sci-fi']);
    const saved = (await json('PATCH', `/api/books/${made.id}`, { series: ' The Expanse ', series_no: 1, tags: ' Sci-Fi, holiday;; #sci-fi,\nspace   opera ,' })).json();
    assert.deepEqual([saved.series, saved.series_no, saved.tags], ['The Expanse', '1', 'Sci-Fi, holiday, space opera']);
    const cleared = (await json('PATCH', `/api/books/${made.id}`, { series: '', series_no: '', tags: '' })).json();
    assert.deepEqual([cleared.series, cleared.series_no, cleared.tags], ['', '', '']);
    assert.equal((await json('PATCH', `/api/books/${made.id}`, { tags: ['a'] })).statusCode, 400);
    await app.inject({ method: 'DELETE', url: `/api/books/${made.id}` });
  });
});

describe('regression guards', () => {
  test('rejects dot-segment local cover references', async () => {
    for (const cover_url of ['/data/covers/..', '/data/covers/.', '/covers/..']) {
      const res = await json('POST', '/api/books', { title: 'Bad Cover', cover_url });
      assert.equal(res.statusCode, 400, cover_url);
    }
  });

  test('moves shelf and slot_index atomically in one PATCH transaction', async () => {
    const created = (await json('POST', '/api/books', { title: 'Cross Shelf Drag', shelf_id: 'study-wall-a' })).json();
    try {
      const moved = await json('PATCH', `/api/books/${created.id}`, { shelf_id: 'living-oak', slot_index: 0 });
      assert.equal(moved.statusCode, 200, moved.body);
      assert.equal(moved.json().shelf_id, 'living-oak');
      assert.equal(moved.json().slot_index, 0);
    } finally {
      await app.inject({ method: 'DELETE', url: `/api/books/${created.id}` });
    }
  });

  test('accepts JSON CSV imports larger than Fastify default 1 MiB limit', async () => {
    const padding = 'a'.repeat(1200);
    const lines = ['Title,Author,My Review'];
    for (let i = 0; i < 950; i++) lines.push(`"Big CSV Book ${i}","Author ${i}","${padding}"`);
    const csv = lines.join('\n');
    assert.ok(Buffer.byteLength(csv, 'utf8') > 1024 * 1024);
    const res = await json('POST', '/api/books/import-csv', { csv, shelf_id: 'bedside' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().imported, 950);
    // Clean up inserted rows so later tests stay fast
    db.prepare("DELETE FROM books WHERE title LIKE 'Big CSV Book %'").run();
  });

  test('clears masked secrets when changing SMTP host or directory origin and does not restore from env on restart', async () => {
    const prevHost = process.env.SMTP_HOST;
    const prevPass = process.env.SMTP_PASS;
    process.env.SMTP_HOST = 'smtp.example.org';
    process.env.SMTP_PASS = 'env-top-secret';
    try {
      await json('PUT', '/api/settings', { smtpHost: 'smtp.example.org', smtpPass: 'top-secret' });
      await json('PUT', '/api/settings', { smtpHost: 'evil.example.net', smtpPass: MASK });
      assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtpPass'").get().value, '');
      runStartupMaintenance();
      assert.equal(
        db.prepare("SELECT value FROM settings WHERE key = 'smtpPass'").get().value,
        '',
        'restart maintenance must not restore SMTP_PASS onto a different host'
      );
      await json('PUT', '/api/settings', { smtpHost: '', smtpPass: '' });
      runStartupMaintenance();
      assert.equal(
        db.prepare("SELECT value FROM settings WHERE key = 'smtpPass'").get().value,
        '',
        'restart maintenance must not restore SMTP_PASS after explicit clear of host and password'
      );
      // Saving a password while host is blank must not let restart bind it to env SMTP_HOST.
      await json('PUT', '/api/settings', { smtpHost: '', smtpPass: 'unbound-secret' });
      runStartupMaintenance();
      assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtpHost'").get().value, '');
      await json('PUT', '/api/settings', { smtpHost: '', smtpPass: '' });

      // Unrelated settings updates while SMTP is blank must not suppress future env SMTP defaults.
      db.prepare("DELETE FROM settings WHERE key = 'internal.smtpPassCleared'").run();
      await json('PUT', '/api/settings', { kindleEmail: 'reader@kindle.com' });
      runStartupMaintenance();
      assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtpHost'").get().value, 'smtp.example.org');
      assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtpPass'").get().value, 'env-top-secret');
      await json('PUT', '/api/settings', { smtpHost: '', smtpPass: '', kindleEmail: '' });
    } finally {
      if (prevHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = prevHost;
      if (prevPass === undefined) delete process.env.SMTP_PASS;
      else process.env.SMTP_PASS = prevPass;
    }

    const created = (await json('POST', '/api/directories', {
      name: 'Secret OPDS',
      kind: 'opds',
      url: 'https://catalog.example.org/opds',
      username: 'u',
      password: 'p',
      api_key: 'k'
    })).json();
    await json('PATCH', `/api/directories/${created.id}`, {
      url: 'https://attacker.example.net/opds',
      password: MASK,
      api_key: MASK
    });
    const row = db.prepare('SELECT password, api_key FROM directories WHERE id = ?').get(created.id);
    assert.deepEqual({ ...row }, { password: '', api_key: '' });
    await app.inject({ method: 'DELETE', url: `/api/directories/${created.id}` });
  });

  test('blocks reserved SMTP hosts, malformed headers/emails, and unsafe server paths', async () => {
    assert.equal((await json('PUT', '/api/settings', { smtpHost: '169.254.169.254' })).statusCode, 400);
    assert.equal((await json('PUT', '/api/settings', { smtpFrom: 'a@b.com\r\nBcc: evil@x.com' })).statusCode, 400);
    assert.equal((await json('PUT', '/api/settings', { cwaIngestDir: COVER_CACHE_DIR })).statusCode, 400);
    assert.equal((await json('PUT', '/api/settings', { cwaIngestDir: path.parse(dataDir).root })).statusCode, 400);

    assert.equal(
      (await json('POST', '/api/directories', { name: 'Bad Host', kind: 'opds', url: 'http://{searchTerms}/opds' })).statusCode,
      400
    );
    assert.equal(
      (await json('POST', '/api/directories', { name: 'Bad Key', kind: 'readarr', url: 'https://readarr.example', api_key: 'bad\r\nkey' })).statusCode,
      400
    );
    assert.equal(
      (await json('POST', '/api/directories', { name: 'Root', kind: 'local_folder', url: path.parse(dataDir).root })).statusCode,
      400
    );
    assert.equal(
      (await json('POST', '/api/directories', { name: 'Internal', kind: 'local_folder', url: EPUB_DIR })).statusCode,
      400
    );
    assert.equal(
      (await json('POST', '/api/directories', { name: 'DataRoot', kind: 'local_folder', url: DATA_DIR })).statusCode,
      400
    );
  });

  test('serves only raster images under /data/covers/ with private Cache-Control and restricts download CSP', async () => {
    const pdfInCovers = path.join(COVER_CACHE_DIR, 'injected.pdf');
    const jpgInCovers = path.join(COVER_CACHE_DIR, 'valid-sample.jpg');
    fs.writeFileSync(pdfInCovers, tinyPdf());
    fs.writeFileSync(jpgInCovers, tinyJpeg());
    try {
      assert.equal((await get('/data/covers/injected.pdf')).statusCode, 404, 'non-image files in covers dir are never served');
      const okImg = await get('/data/covers/valid-sample.jpg');
      assert.equal(okImg.statusCode, 200);
      assert.equal(okImg.headers['cache-control'], 'private, max-age=86400');

      const dl = await get('/api/books/bk-mobydick/download?inline=1');
      assert.equal(dl.statusCode, 200);
      assert.match(String(dl.headers['content-security-policy']), /script-src 'none'/);
      assert.match(String(dl.headers['content-security-policy']), /form-action 'none'/);

      // resolveBookFile rejects non-book extensions even if present in EPUB_DIR
      const nonBook = path.join(EPUB_DIR, 'note.txt');
      fs.writeFileSync(nonBook, 'plain');
      try {
        assert.equal(resolveBookFile({ epub_path: 'note.txt' }), null);
      } finally {
        fs.rmSync(nonBook, { force: true });
      }
    } finally {
      fs.rmSync(pdfInCovers, { force: true });
      fs.rmSync(jpgInCovers, { force: true });
    }
  });
});
