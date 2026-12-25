// Looking inside a book before fetching it, against a local stand-in catalog.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { bookEpub, mockUpstream, removeDir, tinyPdf, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir({ FOLIO_SEED_DEMO: 'false' });
const { buildApp } = await import('../server/app.mjs');
const { db, closeDb, EPUB_DIR, WATCH_DIR } = await import('../server/db.mjs');

const prose = (words) => `<p>${words} ${'It was a long evening, and nobody in the house wished to be the first to leave. '.repeat(4)}</p>`;
const chapter = (title, words) => ({ title, html: prose(words) + prose('And then?') });

const novel = bookEpub({
  title: 'A Long Evening',
  author: 'Ann Writer',
  year: '1899',
  chapters: [
    { title: 'Title Page', html: '<p>A Long Evening</p><p>by Ann Writer</p>' },
    { title: 'Copyright', html: prose('Copyright 1899, all rights reserved.') + prose('Printed in London.') },
    { title: 'Preface', html: prose('The author asks for patience.') + prose('A great deal of it.') },
    chapter('Chapter 1. The Visit', 'The bell rang at six.'),
    chapter('Chapter 2. The Letter', 'The letter came at nine.')
  ]
});
// Three megabytes of cover stand between the first chapters and the table of contents at the end.
const heavy = bookEpub({
  title: 'A Heavy Book',
  cover: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3 * 1024 * 1024, 7)]),
  chapters: [chapter('Chapter 1', 'It was heavy.')]
});
const gutenberg = bookEpub({
  title: 'Gutenberg Book',
  chapters: [
    {
      title: 'THE BOOK',
      heading: false,
      html:
        prose('This ebook is for the use of anyone anywhere.') +
        '<p>*** START OF THE PROJECT GUTENBERG EBOOK THE BOOK ***</p><h2>Contents</h2><p>Chapter I</p>' +
        `<h2>CHAPTER I.</h2>${prose('The story starts here.')}<p>*** END OF THE PROJECT GUTENBERG EBOOK THE BOOK ***</p>${prose('The licence.')}`
    }
  ]
});
const scan = bookEpub({
  title: 'Scanned',
  chapters: [
    { title: 'Notice', html: prose('The book pages were scanned and converted to EPUB format automatically.') },
    { title: 'Page 1', heading: false, html: '<p>The text on this page is estimated to be only 39.67% accurate</p>' + prose('Tne storv begins.') + prose('Yes.') }
  ]
});

let app;
let catalog;
let dirId;
const requestsFor = (pathname) => catalog.requests.filter((r) => r.path.split('?')[0] === pathname);
const post = (payload) => app.inject({ method: 'POST', url: '/api/search/peek', payload, headers: { 'content-type': 'application/json' } });
const peek = (file, extra = {}) =>
  post({ title: 'Some Book', author: 'Someone', downloadUrl: `${catalog.origin}${file}`, sourceId: dirId, ...extra });

before(async () => {
  catalog = await mockUpstream((req, res, url) => {
    const file = {
      '/novel.epub': novel, '/whole/novel.epub': novel, '/heavy.epub': heavy, '/capped/heavy.epub': heavy,
      '/gutenberg.epub': gutenberg, '/scan.epub': scan,
      '/paper.pdf': tinyPdf(), '/junk.epub': Buffer.alloc(4000, 7), '/moved.epub': novel
    }[url.pathname];
    if (url.pathname === '/start.epub') {
      res.writeHead(200, { 'content-type': 'application/xhtml+xml' });
      return res.end('<?xml version="1.0"?><html><head><meta http-equiv="refresh" content="0; url=/novel.epub?token=1"/></head><body/></html>');
    }
    if (url.pathname === '/signin.epub') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><html><body>Please sign in</body></html>');
    }
    if (url.pathname === '/tiny-range.epub') {
      res.writeHead(206, { 'content-range': 'bytes 0-0/10000000', 'content-length': 1 });
      return res.end(Buffer.from([0x50]));
    }
    if (url.pathname === '/bad-range.epub') {
      res.writeHead(206, { 'content-range': 'bytes 0-100/10000000', 'content-length': 1 });
      return res.end(Buffer.from([0x50]));
    }
    if (url.pathname === '/giant-range.epub') {
      const chunk = Buffer.alloc(32 * 1024, 0x50);
      res.writeHead(206, { 'content-range': `bytes 0-${chunk.length - 1}/999999999999`, 'content-length': chunk.length });
      return res.end(chunk);
    }
    if (!file) {
      res.writeHead(404);
      return res.end();
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!range || url.pathname.startsWith('/whole/')) {
      res.writeHead(200, { 'content-type': 'application/epub+zip', 'content-length': file.length });
      return res.end(file);
    }
    const start = Number(range[1]);
    const requestedEnd = Number(range[2]) + 1;
    const end = url.pathname.startsWith('/capped/') ? Math.min(requestedEnd, start + 64 * 1024) : requestedEnd;
    const part = file.subarray(start, end);
    res.writeHead(206, { 'content-range': `bytes ${start}-${start + part.length - 1}/${file.length}`, 'content-length': part.length });
    return res.end(part);
  });
  app = await buildApp({ logger: false });
  const added = await app.inject({
    method: 'POST',
    url: '/api/directories',
    payload: { name: 'Home', kind: 'opds', url: `${catalog.origin}/feed`, username: 'reader', password: 'secret' },
    headers: { 'content-type': 'application/json' }
  });
  dirId = added.json().id;
});

after(async () => {
  await app.close();
  closeDb();
  await catalog.close();
  removeDir(dataDir);
});

describe('looking inside a search result', () => {
  test('shows the first chapter, not the title page, the copyright page or the preface', async () => {
    const res = await peek('/novel.epub');
    assert.equal(res.statusCode, 200, res.body);
    const look = res.json();
    assert.equal(look.title, 'A Long Evening');
    assert.equal(look.year, '1899');
    assert.equal(look.language, 'en');
    assert.equal(look.size, novel.length);
    assert.equal(look.from, 'Chapter 1. The Visit');
    assert.equal(look.blocks[0].text, 'Chapter 1. The Visit');
    assert.match(look.blocks[1].text, /^The bell rang at six/);
    assert.ok(look.blocks.some(({ text }) => text.startsWith('The letter came at nine')), 'runs on into the next chapter');
  });

  test('leaves nothing behind: no book, no job, no file', async () => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM books').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM queue_jobs').get().n, 0);
    assert.deepEqual(fs.readdirSync(EPUB_DIR), []);
  });

  test('a second look is answered from memory, and the catalog gets its password', async () => {
    assert.equal((await peek('/novel.epub')).statusCode, 200);
    const requests = requestsFor('/novel.epub');
    assert.equal(requests.length, 1);
    assert.match(requests[0].headers.authorization, /^Basic /);
  });

  test('a large file is read in parts', async () => {
    const res = await peek('/heavy.epub');
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.json().blocks[1].text, /^It was heavy/);
    const asked = requestsFor('/heavy.epub').map((r) => {
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(r.headers.range);
      return Math.min(heavy.length, Number(to) + 1) - Number(from);
    });
    assert.ok(asked.length > 1);
    assert.ok(asked.reduce((sum, n) => sum + n, 0) < heavy.length, 'less than the whole file was asked for');
  });

  test('a server that does not hand out parts works too', async () => {
    const res = await peek('/whole/novel.epub');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().size, novel.length);
    assert.equal(requestsFor('/whole/novel.epub').length, 1);
  });

  test('a server that caps 206 range responses to 64 KB still peeks cleanly', async () => {
    const res = await peek('/capped/heavy.epub');
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.json().blocks[1].text, /^It was heavy/);
  });

  test('follows a "your download has started" page', async () => {
    const res = await peek('/start.epub');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().from, 'Chapter 1. The Visit');
  });

  test('leaves out what Project Gutenberg and the Internet Archive put around a book', async () => {
    const first = (await peek('/gutenberg.epub')).json().blocks;
    assert.equal(first[0].text, 'CHAPTER I.');
    assert.ok(!first.some(({ text }) => /licence|anyone anywhere|\*\*\*/.test(text)));
    const second = (await peek('/scan.epub')).json().blocks;
    assert.match(second[0].text, /^Tne storv begins/);
  });

  test('says plainly why a copy cannot be looked into', async () => {
    for (const [file, status, message] of [
      ['/gone.epub', 502, /not available from the source \(HTTP 404\)/],
      ['/paper.pdf', 415, /is a PDF/],
      ['/signin.epub', 502, /web page in place of the book/],
      ['/junk.epub', 422, /not a readable EPUB/]
    ]) {
      const res = await peek(file);
      assert.equal(res.statusCode, status, file);
      assert.match(res.json().error, message);
    }
    for (const downloadUrl of ['', 'shelfmark://x/1']) assert.equal((await post({ title: 'X', downloadUrl })).statusCode, 400);
    assert.equal((await post({ title: 'X', downloadUrl: 'file:///etc/passwd' })).statusCode, 400);
  });

  test('a failure is not remembered', async () => {
    await peek('/gone.epub');
    await peek('/gone.epub');
    assert.ok(requestsFor('/gone.epub').length >= 2);
  });

  test('a private address that is nobody’s catalog is refused', async () => {
    // Disabling a directory via API clears the peek cache too (even for previously cached URLs).
    assert.equal((await peek('/novel.epub')).statusCode, 200);
    const disable = await app.inject({
      method: 'PATCH',
      url: `/api/directories/${dirId}`,
      payload: { enabled: 0 },
      headers: { 'content-type': 'application/json' }
    });
    assert.equal(disable.statusCode, 200);
    const before = catalog.requests.length;
    assert.equal((await peek('/novel.epub')).statusCode, 502);
    assert.equal((await peek('/moved.epub')).statusCode, 502);
    assert.equal(catalog.requests.length, before);
    const enable = await app.inject({
      method: 'PATCH',
      url: `/api/directories/${dirId}`,
      payload: { enabled: 1 },
      headers: { 'content-type': 'application/json' }
    });
    assert.equal(enable.statusCode, 200);
  });

  test('a file in a local folder is read where it lies', async () => {
    fs.writeFileSync(path.join(WATCH_DIR, 'evening.epub'), novel);
    const { results } = (await app.inject({ method: 'GET', url: '/api/search?q=evening&source=local-watch' })).json();
    const local = results.find((r) => r.sourceKind === 'local_folder');
    const res = await post(local);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().from, 'Chapter 1. The Visit');
    assert.ok(fs.existsSync(path.join(WATCH_DIR, 'evening.epub')));
  });

  test('rejects 1-byte 206 amplification, inconsistent Content-Range, and oversized declared files', async () => {
    const tiny = await peek('/tiny-range.epub');
    assert.equal(tiny.statusCode, 502);
    assert.match(tiny.json().error, /too small/);
    assert.equal(requestsFor('/tiny-range.epub').length, 1, 'aborts after the first tiny chunk');

    const bad = await peek('/bad-range.epub');
    assert.equal(bad.statusCode, 502);
    assert.match(bad.json().error, /cannot place/);

    const giant = await peek('/giant-range.epub');
    assert.equal(giant.statusCode, 502);
    assert.match(giant.json().error, /too large/);
  });

  test('only an OpenLibrary work can be described', async () => {
    for (const work of ['', '/works/../x', 'https://example.org/', '/works/OL1W/../../admin']) {
      const res = await app.inject({ method: 'GET', url: `/api/search/about?work=${encodeURIComponent(work)}` });
      assert.equal(res.statusCode, 400, work);
    }
  });
});
