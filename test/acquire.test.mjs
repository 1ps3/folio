// The acquisition queue and Kindle delivery, against a local stand-in catalog
// and a local stand-in mail server. Nothing here leaves this machine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fakeSmtp, mockUpstream, removeDir, tinyEpub, tinyJpeg, tinyPdf, useTempDataDir, waitFor } from './helpers.mjs';

const dataDir = useTempDataDir({ FOLIO_SEED_DEMO: 'false' });

const { buildApp } = await import('../server/app.mjs');
const { db, closeDb, EPUB_DIR, COVER_CACHE_DIR, CWA_INGEST_DIR, WATCH_DIR } = await import('../server/db.mjs');
const { findInterstitialTarget, sniffBookFile, whenQueueIdle } = await import('../server/acquire.mjs');

const epub = tinyEpub();
const FINISHED = ['ready', 'sent_to_kindle', 'cataloged', 'failed'];

let app;
let catalog; // the user's own catalog, added as a directory
let elsewhere; // another server on the same machine (same host, other port)
let catalogDir;

const json = (method, url, payload) => app.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });
const get = (url) => app.inject({ method: 'GET', url });
const bookFor = (job) => db.prepare('SELECT * FROM books WHERE id = ?').get(job.book_id);
const requestsFor = (server, pathname) => server.requests.filter((r) => r.path.split('?')[0] === pathname);

/** Queues an item and waits for its job to finish. */
async function acquire(item) {
  const res = await json('POST', '/api/acquire', item);
  assert.equal(res.statusCode, 200, res.body);
  const { id } = res.json();
  return waitFor(() => {
    const row = db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
    return FINISHED.includes(row.status) ? row : null;
  }, 8000, `job ${id} to finish`);
}

function interstitial(target) {
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Your Download Has Started!</title>
<meta http-equiv="refresh" content="0; url=${target}"/></head><body><p>Thanks.</p></body></html>`;
}

before(async () => {
  fs.writeFileSync(path.join(EPUB_DIR, 'bk-left-over.part'), 'half a download from before a crash');

  catalog = await mockUpstream(async (req, res, url) => {
    const send = (type, body, status = 200) => {
      res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    switch (url.pathname) {
      case '/dl/good.epub':
        return send('application/epub+zip', epub);
      case '/dl/book.pdf':
        return send('application/pdf', tinyPdf());
      case '/dl/page.epub':
        return send('text/html', '<!doctype html><html><body><h1>Please sign in</h1></body></html>');
      case '/dl/start.epub':
        return send('application/xhtml+xml', interstitial('/dl/good.epub?download-token=abc&amp;src=feed'));
      case '/dl/offsite.epub':
        return send('text/html', interstitial('http://127.0.0.1:1/elsewhere.epub'));
      case '/dl/junk.epub':
        return send('application/epub+zip', Buffer.alloc(2048, 7));
      case '/dl/slow.epub':
        await new Promise((resolve) => setTimeout(resolve, 250));
        return send('application/epub+zip', epub);
      case '/dl/moved.epub':
        res.writeHead(302, { location: `${elsewhere.origin}/file.epub` });
        return res.end();
      case '/c/cover.jpg':
        return send('image/jpeg', tinyJpeg());
      case '/c/pixel.jpg':
        return send('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      case '/c/not-an-image.jpg':
        return send('image/jpeg', '<html>no cover</html>'.padEnd(600, ' '));
      default:
        return send('text/plain', 'not found', 404);
    }
  });
  elsewhere = await mockUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/epub+zip' });
    res.end(epub);
  });

  app = await buildApp({ logLevel: 'silent', distDir: path.join(dataDir, 'no-dist') });
});

after(async () => {
  await whenQueueIdle();
  await app.close();
  await catalog.close();
  await elsewhere.close();
  closeDb();
  removeDir(dataDir);
});

describe('starting clean', () => {
  test('without the sample library there is one empty shelf', async () => {
    assert.deepEqual((await get('/api/shelves')).json().map((s) => [s.name, s.book_count]), [['Main Shelf', 0]]);
    assert.deepEqual((await get('/api/books')).json(), []);
    assert.deepEqual((await get('/api/queue')).json(), []);
  });

  test('a half-finished download from an earlier run is cleared', () => {
    assert.equal(fs.existsSync(path.join(EPUB_DIR, 'bk-left-over.part')), false);
  });

  test('says so when the front end has not been built', async () => {
    const res = await get('/');
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /npm run build/);
  });
});

describe('telling a book from a web page', () => {
  test('judges a file by its first bytes', () => {
    const file = path.join(dataDir, 'sniff.bin');
    const kindOf = (content) => {
      fs.writeFileSync(file, content);
      return sniffBookFile(file);
    };
    assert.equal(kindOf(epub), 'epub');
    assert.equal(kindOf(tinyPdf()), 'pdf');
    assert.equal(kindOf('\uFEFF  <!DOCTYPE html><html></html>'), 'html');
    assert.equal(kindOf('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"/>'), 'html');
    assert.equal(kindOf(Buffer.alloc(64, 1)), 'unknown');
    assert.equal(kindOf(''), 'unknown');
  });

  test('follows a "download has started" page only within the same site', () => {
    const page = 'https://books.example/ebooks/a/b/downloads/a_b.epub';
    assert.equal(
      findInterstitialTarget(interstitial('/ebooks/a/b/downloads/a_b.epub?download-token=x&amp;y=1'), page),
      'https://books.example/ebooks/a/b/downloads/a_b.epub?download-token=x&y=1'
    );
    assert.equal(findInterstitialTarget(interstitial('https://evil.example/x.epub'), page), '');
    assert.equal(findInterstitialTarget(interstitial('http://books.example/x.epub'), page), '', 'no downgrade to http');
    assert.equal(findInterstitialTarget(interstitial('javascript:alert(1)'), page), '');
    assert.equal(findInterstitialTarget('<html><body>plain page</body></html>', page), '');
  });
});

describe('what may be queued', () => {
  test('rejects requests that make no sense', async () => {
    const cases = [
      [{}, /title is required/i],
      [['x'], /JSON object/],
      [{ title: 'X', downloadUrl: 'ftp://example.org/x.epub' }, /not one Folio can fetch/],
      [{ title: 'X', downloadUrl: 'file:///etc/passwd' }, /not one Folio can fetch/],
      [{ title: 'X', downloadUrl: 'javascript:alert(1)' }, /not one Folio can fetch/],
      [{ title: 'X', downloadUrl: `https://example.org/${'a'.repeat(2100)}` }, /too long/],
      [{ title: 'X', shelfId: 'no-such-shelf' }, /shelf does not exist/]
    ];
    for (const [payload, message] of cases) {
      const res = await json('POST', '/api/acquire', payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
      assert.match(res.json().error, message);
    }
    assert.deepEqual((await get('/api/queue')).json(), []);
  });

  test('a link into this machine or the home network is refused', async () => {
    const job = await acquire({ title: 'Router admin page', downloadUrl: `${catalog.origin}/dl/good.epub` });
    assert.equal(job.status, 'failed');
    assert.match(job.error, /private or reserved network/);
    assert.equal(catalog.requests.length, 0, 'no connection was even attempted');
    assert.equal(bookFor(job), undefined);

    const metadata = await acquire({ title: 'Cloud metadata', downloadUrl: 'http://169.254.169.254/latest/meta-data/' });
    assert.equal(metadata.status, 'failed');
    assert.match(metadata.error, /private or reserved network/);
  });
});

describe('fetching from a catalog you added', () => {
  before(async () => {
    const res = await json('POST', '/api/directories', {
      name: 'Home Catalog',
      kind: 'opds',
      url: `${catalog.origin}/opds`,
      username: 'reader',
      password: 'open sesame'
    });
    assert.equal(res.statusCode, 200, res.body);
    catalogDir = res.json();
  });

  const item = (extra) => ({ title: 'A Book', author: 'An Author', sourceId: catalogDir.id, sourceName: 'Home Catalog', ...extra });
  const expectedAuth = `Basic ${Buffer.from('reader:open sesame').toString('base64')}`;

  test('downloads, shelves and labels an EPUB', async () => {
    const job = await acquire(item({
      title: 'The  Good\nBook',
      year: '1901',
      downloadUrl: `${catalog.origin}/dl/good.epub`,
      coverUrl: `${catalog.origin}/c/cover.jpg`
    }));
    assert.equal(job.status, 'ready', job.error);
    assert.equal(job.progress, 100);
    assert.equal(job.error, '');

    const book = bookFor(job);
    assert.equal(book.title, 'The Good Book', 'stray whitespace is tidied');
    assert.equal(book.epub_path, `${book.id}.epub`);
    assert.equal(book.file_size_bytes, epub.length);
    assert.equal(book.kindle_status, 'ready');
    assert.equal(book.edition_label, '1901 · Digital');
    assert.equal(book.source_name, 'Home Catalog');
    assert.equal(book.cover_url, `/data/covers/${book.id}.jpg`);
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, book.epub_path)).equals(epub));
    assert.ok(fs.readFileSync(path.join(COVER_CACHE_DIR, `${book.id}.jpg`)).equals(tinyJpeg()));
    assert.equal(fs.readdirSync(EPUB_DIR).filter((n) => n.endsWith('.part')).length, 0);

    const cover = await get(book.cover_url);
    assert.equal(cover.statusCode, 200);
    assert.equal(cover.headers['content-type'], 'image/jpeg');

    assert.equal(requestsFor(catalog, '/dl/good.epub').at(-1).headers.authorization, expectedAuth);
    assert.equal(requestsFor(catalog, '/c/cover.jpg').at(-1).headers.authorization, expectedAuth, 'its covers need the sign-in too');
  });

  test('a copy is left for Calibre-Web-Automated to pick up', () => {
    assert.deepEqual(fs.readdirSync(CWA_INGEST_DIR), ['The Good Book - An Author.epub']);
  });

  test('a PDF is kept as a PDF', async () => {
    const job = await acquire(item({ title: 'Field Notes', downloadUrl: `${catalog.origin}/dl/book.pdf` }));
    assert.equal(job.status, 'ready', job.error);
    const book = bookFor(job);
    assert.equal(book.epub_path, `${book.id}.pdf`);
    assert.equal(book.edition_label, 'Digital PDF');
    assert.equal((await get(`/api/books/${book.id}/download`)).headers['content-type'], 'application/pdf');
  });

  test('follows a "download has started" page to the real file', async () => {
    const job = await acquire(item({ title: 'Interstitial', downloadUrl: `${catalog.origin}/dl/start.epub` }));
    assert.equal(job.status, 'ready', job.error);
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, bookFor(job).epub_path)).equals(epub));
    assert.ok(catalog.requests.some((r) => r.path === '/dl/good.epub?download-token=abc&src=feed'));
  });

  test('a web page in place of the book fails clearly and leaves nothing behind', async () => {
    const before = fs.readdirSync(EPUB_DIR).length;
    for (const [file, message] of [
      ['page.epub', /web page instead of a book file/],
      ['offsite.epub', /web page instead of a book file/],
      ['junk.epub', /not an EPUB or a PDF/],
      ['missing.epub', /HTTP 404/]
    ]) {
      const job = await acquire(item({ title: `Bad ${file}`, downloadUrl: `${catalog.origin}/dl/${file}` }));
      assert.equal(job.status, 'failed', file);
      assert.match(job.error, message);
      assert.equal(bookFor(job), undefined, 'no book is shelved');
    }
    assert.equal(fs.readdirSync(EPUB_DIR).length, before);
  });

  test('a tiny placeholder or a non-image is not used as a cover', async () => {
    for (const cover of ['pixel.jpg', 'not-an-image.jpg', 'missing.jpg']) {
      const job = await acquire(item({ title: `Cover ${cover}`, downloadUrl: `${catalog.origin}/dl/good.epub`, coverUrl: `${catalog.origin}/c/${cover}` }));
      assert.equal(job.status, 'ready', job.error);
      assert.equal(bookFor(job).cover_url, '/covers/gatsby.jpg', cover);
    }
  });

  test('the sign-in goes to the catalog itself and nowhere else', async () => {
    // A redirect to another server: followed, but without the credentials.
    const moved = await acquire(item({ title: 'Moved', downloadUrl: `${catalog.origin}/dl/moved.epub` }));
    assert.equal(moved.status, 'ready', moved.error);
    assert.equal(requestsFor(catalog, '/dl/moved.epub').at(-1).headers.authorization, expectedAuth);
    assert.equal(elsewhere.requests.length, 1);
    assert.equal(elsewhere.requests[0].headers.authorization, undefined);

    // A link that claims to belong to the catalog but points at another server.
    const direct = await acquire(item({ title: 'Other server', downloadUrl: `${elsewhere.origin}/direct.epub` }));
    assert.equal(direct.status, 'ready', direct.error);
    assert.equal(elsewhere.requests.at(-1).headers.authorization, undefined);
    assert.equal(elsewhere.requests.at(-1).headers['x-api-key'], undefined);
  });

  test('asking twice while the first is still running does not fetch twice', async () => {
    const payload = item({ title: 'Slow Book', downloadUrl: `${catalog.origin}/dl/slow.epub` });
    const first = (await json('POST', '/api/acquire', payload)).json();
    const second = (await json('POST', '/api/acquire', payload)).json();
    assert.equal(second.id, first.id);
    await whenQueueIdle();
    assert.equal(requestsFor(catalog, '/dl/slow.epub').length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM books WHERE title = ?').get('Slow Book').c, 1);

    // Once it has finished, asking again is a new request.
    const third = await acquire(payload);
    assert.notEqual(third.id, first.id);
    assert.equal(third.status, 'ready');
  });

  test('more requests than can run at once all finish', async () => {
    const started = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => json('POST', '/api/acquire', item({ title: `Batch ${n}`, downloadUrl: `${catalog.origin}/dl/good.epub?n=${n}` })))
    );
    assert.ok(started.every((res) => res.statusCode === 200));
    await whenQueueIdle();
    const rows = db.prepare("SELECT status FROM queue_jobs WHERE title LIKE 'Batch %'").all();
    assert.deepEqual(rows.map((r) => r.status), ['ready', 'ready', 'ready', 'ready', 'ready']);
  });

  test('the ledger lists the newest job first', async () => {
    const queue = (await get('/api/queue')).json();
    assert.ok(queue.length > 10 && queue.length <= 40);
    assert.match(queue[0].title, /^Batch \d$/);
    assert.equal(queue.at(-1).title, 'Router admin page');
  });

  test('a paused catalog is no longer fetched from', async () => {
    await json('PATCH', `/api/directories/${catalogDir.id}`, { enabled: false });
    const seen = catalog.requests.length;
    const job = await acquire(item({ title: 'Paused', downloadUrl: `${catalog.origin}/dl/good.epub` }));
    assert.equal(job.status, 'failed');
    assert.match(job.error, /private or reserved network/);
    assert.equal(catalog.requests.length, seen);
    await json('PATCH', `/api/directories/${catalogDir.id}`, { enabled: true });
  });

  test('a shelf removed while the download was waiting does not lose the book', async () => {
    const shelf = (await json('POST', '/api/shelves', { name: 'Short-lived' })).json();
    const started = (await json('POST', '/api/acquire', item({ title: 'Shelf gone', shelfId: shelf.id, downloadUrl: `${catalog.origin}/dl/slow.epub?shelf=1` }))).json();
    assert.deepEqual((await app.inject({ method: 'DELETE', url: `/api/shelves/${shelf.id}` })).json(), { ok: true });
    await whenQueueIdle();
    const job = db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(started.id);
    assert.equal(job.status, 'ready', job.error);
    assert.equal(bookFor(job).shelf_id, (await get('/api/shelves')).json()[0].id);
  });
});

describe('catalog-only results', () => {
  test('a record with no download is shelved as a record', async () => {
    const job = await acquire({ title: 'Paper Only', author: 'Someone', year: '1999', pages: 512, isbn: '978-0-00-000000-2' });
    assert.equal(job.status, 'cataloged');
    const book = bookFor(job);
    assert.equal(book.epub_path, '');
    assert.equal(book.kindle_status, 'none');
    assert.equal(book.pages, 512);
    assert.equal(book.isbn, '978-0-00-000000-2');
  });

  test('Shelfmark and Readarr results are catalogued, not downloaded', async () => {
    for (const downloadUrl of ['shelfmark://dir-1/abc123', 'readarr://dir-2/987']) {
      const job = await acquire({ title: `Handoff ${downloadUrl.split(':')[0]}`, downloadUrl });
      assert.equal(job.status, 'cataloged');
      assert.equal(bookFor(job).epub_path, '');
    }
  });
});

describe('importing from a folder on the server', () => {
  let folderDir;
  const folder = path.join(dataDir, 'shared-books');

  before(async () => {
    fs.mkdirSync(path.join(folder, 'Ursula K. Le Guin'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'Ursula K. Le Guin', 'The_Dispossessed.epub'), epub);
    fs.writeFileSync(path.join(folder, 'renamed-text.epub'), 'This is a text file with a book-like name.');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'not a book');
    fs.writeFileSync(path.join(dataDir, 'outside.epub'), epub);
    fs.writeFileSync(path.join(WATCH_DIR, 'Watched-Book.pdf'), tinyPdf());
    const res = await json('POST', '/api/directories', { name: 'Shared Folder', kind: 'local_folder', url: folder });
    assert.equal(res.statusCode, 200, res.body);
    folderDir = res.json();
  });

  test('search lists the books in it, by file name', async () => {
    const { results } = (await get(`/api/search?q=&source=${folderDir.id}`)).json();
    assert.deepEqual(results.map((r) => r.title).sort(), ['The Dispossessed', 'renamed text']);
    const found = results.find((r) => r.title === 'The Dispossessed');
    assert.equal(found.author, 'Ursula K. Le Guin');
    assert.equal(found.format, 'EPUB');
    assert.equal(found.downloadUrl, `local://${folderDir.id}/Ursula%20K.%20Le%20Guin%2FThe_Dispossessed.epub`);
    assert.deepEqual((await get(`/api/search?q=dispossessed&source=${folderDir.id}`)).json().results.length, 1);
  });

  test('imports a copy and leaves the original where it was', async () => {
    const { results } = (await get(`/api/search?q=dispossessed&source=${folderDir.id}`)).json();
    const job = await acquire(results[0]);
    assert.equal(job.status, 'ready', job.error);
    const book = bookFor(job);
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, book.epub_path)).equals(epub));
    assert.ok(fs.existsSync(path.join(folder, 'Ursula K. Le Guin', 'The_Dispossessed.epub')));
    assert.equal(book.author, 'Ursula K. Le Guin');
  });

  test('the built-in watch folder works the same way', async () => {
    const { results } = (await get('/api/search?q=watched&source=local-watch')).json();
    assert.equal(results.length, 1);
    const job = await acquire(results[0]);
    assert.equal(job.status, 'ready', job.error);
    assert.equal(bookFor(job).epub_path, `${job.book_id}.pdf`);
  });

  test('refuses anything outside the folder, and anything that is not a book', async () => {
    const before = fs.readdirSync(EPUB_DIR).length;
    const id = encodeURIComponent(folderDir.id);
    for (const [downloadUrl, message] of [
      [`local://${id}/${encodeURIComponent('../outside.epub')}`, /outside the shared folder/],
      [`local://${id}/${encodeURIComponent(path.join(dataDir, 'outside.epub'))}`, /outside the shared folder/],
      [`local://${id}/notes.txt`, /Only \.epub and \.pdf/],
      [`local://${id}/gone.epub`, /no longer in the folder/],
      [`local://${id}/renamed-text.epub`, /not an EPUB or a PDF/],
      [`local://no-such-directory/book.epub`, /no longer an enabled directory/],
      [`local://${encodeURIComponent(catalogDir.id)}/book.epub`, /no longer an enabled directory/],
      ['local://%E0%A4%A/book.epub', /not valid/]
    ]) {
      const job = await acquire({ title: 'Sneaky', downloadUrl });
      assert.equal(job.status, 'failed', downloadUrl);
      assert.match(job.error, message, downloadUrl);
    }
    assert.equal(fs.readdirSync(EPUB_DIR).length, before, 'nothing was copied in');
  });
});

describe('delivering to the Kindle by email', () => {
  let smtp;
  let rejecting;
  let book;

  before(async () => {
    smtp = await fakeSmtp();
    rejecting = await fakeSmtp({ rejectData: true });
    const res = await json('PUT', '/api/settings', {
      kindleEmail: 'reader@kindle.com',
      smtpHost: '127.0.0.1',
      smtpPort: smtp.port,
      smtpFrom: 'approved@example.org'
    });
    assert.equal(res.statusCode, 200, res.body);
    book = db.prepare("SELECT * FROM books WHERE title = 'The Good Book'").get();
  });

  after(async () => {
    await smtp.close();
    await rejecting.close();
  });

  test('sends the file as an attachment from the approved address', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/books/${book.id}/send-kindle` });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { ok: true, mode: 'smtp', message: 'Emailed The Good Book.epub to reader@kindle.com' });
    assert.equal(smtp.messages.length, 1);
    const mail = smtp.messages[0];
    assert.match(mail.from, /<approved@example\.org>/);
    assert.match(mail.to[0], /<reader@kindle\.com>/);
    assert.match(mail.data, /filename="?The Good Book\.epub"?/);
    assert.match(mail.data, /Content-Type: application\/epub\+zip/i);
    assert.ok(mail.data.includes(epub.toString('base64').slice(0, 60)), 'the attachment is the stored file');
    assert.equal(db.prepare('SELECT kindle_status FROM books WHERE id = ?').get(book.id).kindle_status, 'sent');
  });

  test('a download with auto-send goes straight to the Kindle', async () => {
    const job = await acquire({ title: 'Auto Sent', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub`, autoKindle: true });
    assert.equal(job.status, 'sent_to_kindle', job.error);
    assert.equal(job.auto_kindle, 1);
    assert.equal(bookFor(job).kindle_status, 'sent');
    assert.equal(smtp.messages.length, 2);
    assert.match(smtp.messages[1].data, /Auto Sent\.epub/);
  });

  test('the auto-send setting applies when the request does not say', async () => {
    await json('PUT', '/api/settings', { autoSendKindle: true });
    const job = await acquire({ title: 'Setting Sent', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub` });
    assert.equal(job.status, 'sent_to_kindle', job.error);
    const quiet = await acquire({ title: 'Kept Home', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub`, autoKindle: false });
    assert.equal(quiet.status, 'ready');
    assert.equal(smtp.messages.length, 3);
    await json('PUT', '/api/settings', { autoSendKindle: false });
  });

  test('a file over 50 MB is refused before any mail is sent', async () => {
    const big = (await acquire({ title: 'Doorstop', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub` }));
    const file = path.join(EPUB_DIR, bookFor(big).epub_path);
    fs.truncateSync(file, 51 * 1024 * 1024);
    const res = await app.inject({ method: 'POST', url: `/api/books/${big.book_id}/send-kindle` });
    assert.equal(res.statusCode, 413);
    assert.match(res.json().error, /51 MB\. Amazon accepts at most 50 MB/);
    assert.equal(smtp.messages.length, 3);
    fs.truncateSync(file, epub.length);
  });

  test('when the mail server refuses, the book stays and the failure is reported', async () => {
    await json('PUT', '/api/settings', { smtpPort: rejecting.port });

    const manual = await app.inject({ method: 'POST', url: `/api/books/${book.id}/send-kindle` });
    assert.equal(manual.statusCode, 502);
    assert.match(manual.json().error, /mail server did not accept the delivery/);

    const job = await acquire({ title: 'Bounced', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub`, autoKindle: true });
    assert.equal(job.status, 'ready');
    assert.match(job.error, /^Saved, but Kindle delivery failed: /);
    const saved = bookFor(job);
    assert.equal(saved.kindle_status, 'ready');
    assert.ok(fs.existsSync(path.join(EPUB_DIR, saved.epub_path)));
  });

  test('an unreachable mail server is reported, not a crash', async () => {
    await json('PUT', '/api/settings', { smtpPort: 1 });
    const res = await app.inject({ method: 'POST', url: `/api/books/${book.id}/send-kindle` });
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /mail server did not accept the delivery/);
  });

  test('a sender address is required', async () => {
    await json('PUT', '/api/settings', { smtpPort: smtp.port, smtpFrom: '', smtpUser: '' });
    const res = await app.inject({ method: 'POST', url: `/api/books/${book.id}/send-kindle` });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /approved sender email/);
  });
});
