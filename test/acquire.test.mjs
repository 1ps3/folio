// The acquisition queue and Kindle delivery, against a local stand-in catalog
// and a local stand-in mail server. Nothing here leaves this machine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { bookEpub, fakeSmtp, mockUpstream, removeDir, tinyEpub, tinyJpeg, tinyPdf, useTempDataDir, waitFor } from './helpers.mjs';

const dataDir = useTempDataDir({ FOLIO_SEED_DEMO: 'false' });

const { buildApp } = await import('../server/app.mjs');
const { db, closeDb, EPUB_DIR, COVER_CACHE_DIR, CWA_INGEST_DIR, WATCH_DIR } = await import('../server/db.mjs');
const { findInterstitialTarget, sniffBookFile, whenQueueIdle } = await import('../server/acquire.mjs');
const { safeFileBase } = await import('../server/kindle.mjs');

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
      case '/dl/pieces.epub':
        res.writeHead(200, { 'content-type': 'application/epub+zip', 'content-length': epub.length });
        for (let i = 0; i < 4; i++) {
          res.write(epub.subarray(Math.floor((i * epub.length) / 4), Math.floor(((i + 1) * epub.length) / 4)));
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return res.end();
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

    const start = Date.now();
    assert.equal(findInterstitialTarget('<meta '.repeat(50000), page), '');
    assert.equal(findInterstitialTarget(`<meta http-equiv="refresh" content="0; url=${' '.repeat(30000)}">`, page), '');
    assert.ok(Date.now() - start < 500, 'malformed <meta tags and whitespace-padded refresh URLs run in linear time');
  });

  test('safeFileBase blocks Windows reserved device variants, leading dotfiles, and surrogate splits', () => {
    assert.equal(safeFileBase('CON .txt'), '_CON .txt');
    assert.equal(safeFileBase('NUL .epub'), '_NUL .epub');
    assert.equal(safeFileBase('COM¹'), '_COM¹');
    assert.equal(safeFileBase('LPT³'), '_LPT³');
    assert.equal(safeFileBase('.bashrc'), 'bashrc');
    assert.equal(safeFileBase('..hidden'), 'hidden');
    assert.equal(safeFileBase('...'), 'book');
    const astral = safeFileBase(`${'a'.repeat(119)}\u{1D400}`);
    assert.equal(astral.isWellFormed(), true);
    assert.doesNotThrow(() => encodeURIComponent(astral));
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
    assert.match(book.cover_url, new RegExp(`^/data/covers/${book.id}-[0-9a-f]{10}\\.jpg$`));
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, book.epub_path)).equals(epub));
    assert.ok(fs.readFileSync(path.join(COVER_CACHE_DIR, path.basename(book.cover_url))).equals(tinyJpeg()));
    assert.equal(fs.readdirSync(EPUB_DIR).filter((n) => n.endsWith('.part')).length, 0);

    const cover = await get(book.cover_url);
    assert.equal(cover.statusCode, 200);
    assert.equal(cover.headers['content-type'], 'image/jpeg');

    assert.equal(requestsFor(catalog, '/dl/good.epub').at(-1).headers.authorization, expectedAuth);
    assert.equal(requestsFor(catalog, '/c/cover.jpg').at(-1).headers.authorization, expectedAuth, 'its covers need the sign-in too');
  });

  test('only copies to Calibre-Web-Automated when CWA is configured', async () => {
    assert.deepEqual(fs.readdirSync(CWA_INGEST_DIR), [], 'standalone runs do not duplicate files into cwa-ingest');
    const prev = process.env.CWA_INGEST_DIR;
    process.env.CWA_INGEST_DIR = CWA_INGEST_DIR;
    try {
      const job = await acquire(item({ title: 'CWA Hand-Off', downloadUrl: `${catalog.origin}/dl/good.epub` }));
      assert.equal(job.status, 'ready', job.error);
      assert.deepEqual(fs.readdirSync(CWA_INGEST_DIR), ['CWA Hand-Off - An Author.epub']);
    } finally {
      if (prev === undefined) delete process.env.CWA_INGEST_DIR;
      else process.env.CWA_INGEST_DIR = prev;
    }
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

  test('the sign-in and private-host access stay strictly on the catalog origin', async () => {
    const beforeElsewhere = elsewhere.requests.length;
    // A redirect to another port on the same private host is refused outright (no cross-port SSRF).
    const moved = await acquire(item({ title: 'Moved', downloadUrl: `${catalog.origin}/dl/moved.epub` }));
    assert.equal(moved.status, 'failed');
    assert.match(moved.error, /private or reserved network/);
    assert.equal(requestsFor(catalog, '/dl/moved.epub').at(-1).headers.authorization, expectedAuth);
    assert.equal(elsewhere.requests.length, beforeElsewhere, 'unregistered port on loopback was never contacted');

    // A link claiming to belong to the catalog but pointing at another private port is refused too.
    const direct = await acquire(item({ title: 'Other server', downloadUrl: `${elsewhere.origin}/direct.epub` }));
    assert.equal(direct.status, 'failed');
    assert.match(direct.error, /private or reserved network/);
    assert.equal(elsewhere.requests.length, beforeElsewhere);
  });

  test('Readarr/Shelfmark API keys are never sent to un-offered cover URLs or redirect targets', async () => {
    const seen = [];
    const readarr = await mockUpstream((req, res, url) => {
      seen.push({ path: url.pathname, apiKey: req.headers['x-api-key'] });
      if (url.pathname === '/api/v1/book/lookup') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify([{
          foreignBookId: '99',
          title: 'Redirect Cover Book',
          authorTitle: 'Author',
          images: [{ coverType: 'cover', remoteUrl: `${readarr.origin}/covers/offered.jpg` }]
        }]));
      }
      if (url.pathname === '/covers/offered.jpg') {
        res.writeHead(302, { location: `${readarr.origin}/api/v1/system/backup` });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      return res.end(tinyJpeg());
    });
    try {
      const added = await json('POST', '/api/directories', {
        name: 'Private Readarr',
        kind: 'readarr',
        url: readarr.origin,
        api_key: 'super-secret-readarr-key'
      });
      assert.equal(added.statusCode, 200, added.body);
      const dir = added.json();
      const tbr = await json('POST', '/api/tbr', {
        title: 'Blind SSRF Probe',
        author: 'Tester',
        sourceId: dir.id,
        coverUrl: `${readarr.origin}/api/v1/system/backup`
      });
      assert.equal(tbr.statusCode, 200, tbr.body);
      assert.equal(seen.length, 0, 'un-offered Readarr endpoint was never contacted with API key');

      // Even when a cover URL WAS offered by Readarr search, a redirect to an un-offered Readarr endpoint is blocked.
      const search = await get(`/api/search?q=redirect&source=${dir.id}`);
      assert.equal(search.statusCode, 200);
      const offeredCover = search.json().results[0]?.coverUrl;
      assert.equal(offeredCover, `${readarr.origin}/covers/offered.jpg`);
      const coverRes = await get(`/api/search/cover?url=${encodeURIComponent(offeredCover)}`);
      assert.equal(coverRes.statusCode, 502);
      assert.equal(seen.some((r) => r.path === '/api/v1/system/backup'), false, 'redirect to un-offered endpoint was blocked');

      await app.inject({ method: 'DELETE', url: `/api/tbr/${tbr.json().id}` });
      await app.inject({ method: 'DELETE', url: `/api/directories/${dir.id}` });
    } finally {
      await readarr.close();
    }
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

describe('a book that is already on a shelf without a file', () => {
  const fromCatalog = (extra) => ({ sourceId: catalogDir.id, sourceName: 'Home Catalog', downloadUrl: `${catalog.origin}/dl/good.epub`, ...extra });
  const titled = (title) => db.prepare('SELECT * FROM books WHERE title = ? ORDER BY rowid').all(title);
  const shelve = async (fields) => {
    const res = await json('POST', '/api/books', fields);
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };

  test('a fetch fills it in instead of shelving a second copy', async () => {
    const paper = await shelve({ title: 'Emma', author: 'Austen, Jane', pages: 474, marginalia: 'Bought in Bath.', edition_label: 'Cloth', source_name: 'ISBN Physical Shelf' });
    const filesBefore = fs.readdirSync(EPUB_DIR).length;

    const job = await acquire(fromCatalog({ title: 'Emma', author: 'Jane Austen', year: '1815', isbn: '9780141439587', coverUrl: `${catalog.origin}/c/cover.jpg` }));
    assert.equal(job.status, 'ready', job.error);
    assert.equal(job.book_id, paper.id, 'the ledger points at the book that was already there');
    assert.equal(titled('Emma').length, 1);

    const book = bookFor(job);
    assert.equal(book.epub_path, `${paper.id}.epub`);
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, book.epub_path)).equals(epub));
    assert.equal(fs.readdirSync(EPUB_DIR).length, filesBefore + 1, 'one file, under the book’s own name');
    assert.equal(book.file_size_bytes, epub.length);
    assert.equal(book.kindle_status, 'ready');
    assert.equal(book.source_name, 'Home Catalog');

    // What the owner recorded stays; only the blanks are filled.
    for (const key of ['author', 'pages', 'marginalia', 'edition_label', 'shelf_id', 'slot_index', 'catalog_no', 'spine_color']) {
      assert.equal(book[key], paper[key], key);
    }
    assert.equal(book.year, '1815');
    assert.equal(book.isbn, '9780141439587');
    // It only had the stock picture, so the catalog's artwork takes its place.
    assert.match(book.cover_url, /^\/data\/covers\/bk-[0-9a-f]+-[0-9a-f]{10}\.jpg$/);
    assert.equal((await get(book.cover_url)).statusCode, 200);
  });

  test('once it has its file, fetching the title again shelves a copy as before', async () => {
    const job = await acquire(fromCatalog({ title: 'Emma', author: 'Jane Austen' }));
    assert.equal(job.status, 'ready', job.error);
    assert.equal(titled('Emma').length, 2);
    assert.notEqual(job.book_id, titled('Emma')[0].id);
  });

  test('artwork the owner already has is kept, and the fetched cover is not stored', async () => {
    const paper = await shelve({ title: 'Persuasion', author: 'Jane Austen' });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 9)]);
    const boundary = '----folioCover';
    const own = await app.inject({
      method: 'POST',
      url: `/api/books/${paper.id}/cover`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="cover"; filename="own.png"\r\nContent-Type: image/png\r\n\r\n`),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`)
      ])
    });
    assert.equal(own.statusCode, 200, own.body);
    const coversBefore = fs.readdirSync(COVER_CACHE_DIR).sort();

    const job = await acquire(fromCatalog({ title: 'Persuasion', author: 'Jane Austen', coverUrl: `${catalog.origin}/c/cover.jpg` }));
    assert.equal(job.book_id, paper.id);
    assert.equal(bookFor(job).cover_url, own.json().cover_url);
    assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR).sort(), coversBefore);
  });

  test('the same title by someone else is a different book', async () => {
    const paper = await shelve({ title: 'Poems', author: 'Emily Dickinson' });
    const job = await acquire(fromCatalog({ title: 'Poems', author: 'Christina Rossetti' }));
    assert.equal(job.status, 'ready', job.error);
    assert.notEqual(job.book_id, paper.id);
    assert.equal(titled('Poems').length, 2);
    assert.equal(titled('Poems')[0].epub_path, '', 'the Dickinson is still waiting for its file');
  });

  test('a longer catalog title, a reordered name and an ISBN are all understood', async () => {
    const frank = await shelve({ title: 'Frankenstein', author: 'Mary Shelley' });
    const byTitle = await acquire(fromCatalog({ title: 'Frankenstein; or, The Modern Prometheus', author: 'Shelley, Mary Wollstonecraft' }));
    assert.equal(byTitle.book_id, frank.id);
    assert.equal(bookFor(byTitle).title, 'Frankenstein', 'the owner’s title stays');

    const whale = await shelve({ title: 'The Whale', author: 'H. Melville', isbn: '0-14-243724-7' });
    const byIsbn = await acquire(fromCatalog({ title: 'Moby-Dick', author: 'Herman Melville', isbn: '9780142437247' }));
    assert.equal(byIsbn.book_id, whale.id);
  });

  test('a PDF fills it in just the same', async () => {
    const paper = await shelve({ title: 'Field Manual', author: 'A. Ranger' });
    const job = await acquire(fromCatalog({ title: 'Field Manual', author: 'A. Ranger', downloadUrl: `${catalog.origin}/dl/book.pdf` }));
    assert.equal(job.book_id, paper.id);
    assert.equal(bookFor(job).epub_path, `${paper.id}.pdf`);
    assert.equal((await get(`/api/books/${paper.id}/download`)).headers['content-type'], 'application/pdf');
  });

  test('two downloads of one title at once fill the book once', async () => {
    const paper = await shelve({ title: 'Racing Pair', author: 'Fast Writer' });
    const filesBefore = fs.readdirSync(EPUB_DIR).length;
    const started = await Promise.all(['a', 'b'].map((n) =>
      json('POST', '/api/acquire', fromCatalog({ title: 'Racing Pair', author: 'Fast Writer', downloadUrl: `${catalog.origin}/dl/slow.epub?race=${n}` }))));
    await whenQueueIdle();
    const jobs = started.map((res) => db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(res.json().id));
    assert.deepEqual(jobs.map((j) => j.status), ['ready', 'ready']);
    assert.equal(jobs.filter((j) => j.book_id === paper.id).length, 1);
    const books = titled('Racing Pair');
    assert.equal(books.length, 2);
    assert.ok(books.every((b) => fs.existsSync(path.join(EPUB_DIR, b.epub_path))));
    assert.equal(new Set(books.map((b) => b.epub_path)).size, 2);
    assert.equal(fs.readdirSync(EPUB_DIR).length, filesBefore + 2, 'no file is left without a book');
  });

  test('a catalog record is not added twice', async () => {
    const paper = titled('Paper Only')[0];
    const job = await acquire({ title: 'Paper Only', author: 'Someone', year: '2001', downloadUrl: 'readarr://dir-2/55' });
    assert.equal(job.status, 'cataloged');
    assert.equal(job.book_id, paper.id);
    assert.equal(titled('Paper Only').length, 1);
    assert.equal(bookFor(job).year, '1999', 'what was recorded stays');
  });

  test('a download that fails leaves the shelved book as it was', async () => {
    const paper = await shelve({ title: 'Still Paper', author: 'Calm Author' });
    const job = await acquire(fromCatalog({ title: 'Still Paper', author: 'Calm Author', downloadUrl: `${catalog.origin}/dl/page.epub` }));
    assert.equal(job.status, 'failed');
    const book = db.prepare('SELECT * FROM books WHERE id = ?').get(paper.id);
    assert.deepEqual([book.epub_path, book.kindle_status, book.source_name], ['', 'none', paper.source_name]);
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
    assert.equal(results[0].year, '', 'the date on the file is not the year of the book');
    const job = await acquire(results[0]);
    assert.equal(job.status, 'ready', job.error);
    assert.equal(bookFor(job).epub_path, `${job.book_id}.pdf`);
    assert.equal(bookFor(job).year, '');
  });

  test('an EPUB is shelved under what it says about itself, not under its file name', async () => {
    const cover = tinyJpeg();
    fs.writeFileSync(path.join(WATCH_DIR, 'download (7).epub'), bookEpub({
      title: 'The Voyage Out',
      author: 'Virginia Woolf',
      year: '1915',
      isbn: '9780199539307',
      cover,
      chapters: [{ title: 'One', html: '<p>Text.</p>' }]
    }));
    const { results } = (await get('/api/search?q=download&source=local-watch')).json();
    assert.equal(results[0].title, 'download (7)');
    const job = await acquire(results[0]);
    assert.equal(job.status, 'ready', job.error);
    assert.equal(job.title, 'The Voyage Out', 'the ledger names the book too');
    const book = bookFor(job);
    assert.equal(book.title, 'The Voyage Out');
    assert.equal(book.author, 'Virginia Woolf');
    assert.equal(book.year, '1915');
    assert.equal(book.isbn, '9780199539307');
    assert.match(book.cover_url, new RegExp(`^/data/covers/${book.id}-[0-9a-f]{10}\\.jpg$`));
    assert.ok(fs.readFileSync(path.join(COVER_CACHE_DIR, path.basename(book.cover_url))).equals(cover));

    // The same file again finds no book waiting for it, so it is a second copy with a cover of its own.
    const again = bookFor(await acquire(results[0]));
    assert.notEqual(again.id, book.id);
    for (const id of [book.id, again.id]) await app.inject({ method: 'DELETE', url: `/api/books/${id}` });
    assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR).filter((name) => name.startsWith(book.id) || name.startsWith(again.id)), []);
  });

  test('allows legitimate filenames starting with ".." inside a local folder', async () => {
    const file = path.join(WATCH_DIR, '...And Then There Were None.epub');
    fs.writeFileSync(file, epub);
    try {
      const { results } = (await get('/api/search?q=Were+None&source=local-watch')).json();
      assert.equal(results.length, 1);
      const job = await acquire(results[0]);
      assert.equal(job.status, 'ready', job.error);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test('a file from a folder fills in the book that is waiting for it', async () => {
    // By the ISBN inside the file, whatever the file is called.
    const paper = (await json('POST', '/api/books', { title: 'Voyage Out (my paperback)', author: 'V. W.', isbn: '0199539308' })).json();
    const { results } = (await get('/api/search?q=download&source=local-watch')).json();
    const job = await acquire(results[0]);
    assert.equal(job.book_id, paper.id);
    assert.equal(bookFor(job).title, 'Voyage Out (my paperback)');
    assert.equal(bookFor(job).epub_path, `${paper.id}.epub`);

    // By its name alone when nothing names an author: "Local File" is not one.
    const notes = (await json('POST', '/api/books', { title: 'Field Notes', author: 'Someone Real' })).json();
    fs.writeFileSync(path.join(WATCH_DIR, 'Field_Notes.pdf'), tinyPdf());
    const found = (await get('/api/search?q=field&source=local-watch')).json().results[0];
    assert.equal(found.author, 'Local File');
    const pdfJob = await acquire(found);
    assert.equal(pdfJob.book_id, notes.id);
    assert.equal(bookFor(pdfJob).author, 'Someone Real');
    assert.equal(bookFor(pdfJob).epub_path, `${notes.id}.pdf`);
    for (const id of [paper.id, notes.id]) await app.inject({ method: 'DELETE', url: `/api/books/${id}` });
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

describe('the TBR list', () => {
  const tbr = async () => (await get('/api/tbr')).json();
  const wanted = (extra) => ({ title: 'Middlemarch', author: 'George Eliot', sourceId: catalogDir.id, sourceName: 'Home Catalog', ...extra });

  test('keeps a search result with its cover, once', async () => {
    const saved = await json('POST', '/api/tbr', wanted({ downloadUrl: `${catalog.origin}/dl/good.epub?middlemarch`, coverUrl: `${catalog.origin}/c/cover.jpg` }));
    assert.equal(saved.statusCode, 200, saved.body);
    assert.match(saved.json().coverUrl, /^\/data\/covers\/tbr-/);
    const again = await json('POST', '/api/tbr', wanted({ author: 'Eliot, George', downloadUrl: '' }));
    assert.equal(again.json().id, saved.json().id);
    assert.equal((await tbr()).length, 1);
    assert.equal((await json('POST', '/api/tbr', { title: '' })).statusCode, 400);
    assert.equal((await json('POST', '/api/tbr', wanted({ downloadUrl: 'file:///etc/passwd' }))).statusCode, 400);
  });

  test('a book leaves it once its file is here, and keeps the cover', async () => {
    const [entry] = await tbr();
    const failed = await acquire({ ...entry, downloadUrl: `${catalog.origin}/dl/page.epub` });
    assert.equal(failed.status, 'failed');
    assert.equal((await tbr()).length, 1, 'a failed download changes nothing');
    assert.ok(fs.existsSync(path.join(COVER_CACHE_DIR, path.basename(entry.coverUrl))));

    const job = await acquire(entry);
    assert.equal(job.status, 'ready', job.error);
    assert.deepEqual(await tbr(), []);
    assert.equal(bookFor(job).cover_url, entry.coverUrl);
    assert.ok(fs.existsSync(path.join(COVER_CACHE_DIR, path.basename(entry.coverUrl))));
  });

  test('taking a book off deletes the cover nobody else shows', async () => {
    const entry = (await json('POST', '/api/tbr', wanted({ title: 'Romola', coverUrl: `${catalog.origin}/c/cover.jpg` }))).json();
    const file = path.join(COVER_CACHE_DIR, path.basename(entry.coverUrl));
    assert.ok(fs.existsSync(file));
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/tbr/${entry.id}` })).statusCode, 200);
    assert.equal(fs.existsSync(file), false);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/tbr/${entry.id}` })).statusCode, 404);
  });
});

describe('the progress of a download', () => {
  test('is written to the job while the file arrives', async () => {
    const started = (await json('POST', '/api/acquire', { title: 'In Pieces', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/pieces.epub` })).json();
    const seen = new Set();
    await waitFor(() => {
      const row = db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(started.id);
      if (row.status === 'downloading') seen.add(row.progress);
      return FINISHED.includes(row.status);
    }, 8000, 'the pieces to arrive');
    const between = [...seen].filter((progress) => progress > 15 && progress <= 75);
    assert.ok(between.length > 0, `saw ${[...seen]}`);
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

  test('a book filled in by a download with auto-send is the one that is sent', async () => {
    const paper = (await json('POST', '/api/books', { title: 'Northanger Abbey', author: 'Jane Austen' })).json();
    const sentBefore = smtp.messages.length;
    const job = await acquire({ title: 'Northanger Abbey', author: 'Austen, Jane', sourceId: catalogDir.id, downloadUrl: `${catalog.origin}/dl/good.epub`, autoKindle: true });
    assert.equal(job.status, 'sent_to_kindle', job.error);
    assert.equal(job.book_id, paper.id);
    assert.equal(bookFor(job).kindle_status, 'sent');
    assert.equal(smtp.messages.length, sentBefore + 1);
    assert.match(smtp.messages.at(-1).data, /Northanger Abbey\.epub/);
  });

  test('the test button sends a small page the same way', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test-kindle' });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.json().message, /accepted it.*add approved@example\.org to the approved senders/);
    assert.match(smtp.messages.at(-1).to[0], /<reader@kindle\.com>/);
    assert.match(smtp.messages.at(-1).data, /filename="?Folio test\.txt"?/);

    await json('PUT', '/api/settings', { kindleEmail: '' });
    const unset = await app.inject({ method: 'POST', url: '/api/settings/test-kindle' });
    assert.equal(unset.statusCode, 409);
    assert.match(unset.json().error, /isn’t set up yet\. Add your Kindle’s email address/);
    await json('PUT', '/api/settings', { kindleEmail: 'reader@kindle.com' });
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
    assert.match(res.json().error, /could not connect to the mail server/);
  });

  test('a sender address is required', async () => {
    await json('PUT', '/api/settings', { smtpPort: smtp.port, smtpFrom: '', smtpUser: '' });
    const res = await app.inject({ method: 'POST', url: `/api/books/${book.id}/send-kindle` });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /approved sender email/);
  });
});
