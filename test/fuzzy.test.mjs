// Unit and API tests for fuzzy search, field scopes, relevance ranking, and spelling suggestions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { mockUpstream, multipart, opdsFeed, removeDir, tinyEpub, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const { buildApp } = await import('../server/app.mjs');
const { closeDb, db } = await import('../server/db.mjs');
const {
  editDistance,
  extractDigScope,
  scoreQueryAgainstFields,
  scoreSearchResult,
  suggestDigCorrection
} = await import('../server/fuzzy.mjs');

let app;
const get = (url) => app.inject({ method: 'GET', url });
const json = (method, url, payload) =>
  app.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });

before(async () => {
  app = await buildApp({ logLevel: 'silent' });
});

after(async () => {
  await app.close();
  closeDb();
  removeDir(dataDir);
});

describe('fuzzy matching primitives', () => {
  test('editDistance counts transpositions as 1 and exits early past maxDist', () => {
    assert.equal(editDistance('tolkien', 'tolkien', 2), 0);
    assert.equal(editDistance('tolkein', 'tolkien', 2), 1);
    assert.equal(editDistance('frankenstien', 'frankenstein', 2), 1);
    assert.equal(editDistance('dostoyevsky', 'dostoevsky', 2), 1);
    assert.ok(editDistance('austen', 'melville', 2) > 2);
  });

  test('scores accents, typos, and prefix typos while keeping numbers and short words strict', () => {
    const bronte = scoreQueryAgainstFields('emily bronte', [
      { value: 'Wuthering Heights', weight: 1.35 },
      { value: 'Emily Brontë', weight: 1.2 }
    ]);
    assert.ok(bronte.score > 0 && bronte.exact);

    const typo = scoreQueryAgainstFields('dostoyevsky brothers', [
      { value: 'The Brothers Karamazov', weight: 1.35 },
      { value: 'Fyodor Dostoevsky', weight: 1.2 }
    ]);
    assert.ok(typo.score > 0 && !typo.exact);

    const exact = scoreQueryAgainstFields('dostoevsky brothers', [
      { value: 'The Brothers Karamazov', weight: 1.35 },
      { value: 'Fyodor Dostoevsky', weight: 1.2 }
    ]);
    assert.ok(exact.score > typo.score, 'exact match outranks fuzzy match');

    const prefixTypo = scoreQueryAgainstFields('franekn', [{ value: 'Frankenstein', weight: 1.35 }]);
    assert.ok(prefixTypo.score > 0, 'prefix typo matches longer word');

    const wrongYear = scoreQueryAgainstFields('1984', [{ value: '1985', weight: 1 }]);
    assert.equal(wrongYear.score, 0, 'years are never fuzzily matched');

    const shortWord = scoreQueryAgainstFields('cat', [{ value: 'car', weight: 1 }]);
    assert.equal(shortWord.score, 0, '3-letter words require exact/prefix match');
  });

  test('extractDigScope parses inline field prefixes without breaking subtitles', () => {
    assert.deepEqual(extractDigScope('author:Jane Austen'), { scope: 'author', query: 'Jane Austen' });
    assert.deepEqual(extractDigScope('by:"Mary Shelley"'), { scope: 'author', query: 'Mary Shelley' });
    assert.deepEqual(extractDigScope('title:Frankenstein'), { scope: 'title', query: 'Frankenstein' });
    assert.deepEqual(extractDigScope('isbn:978-0-14-243724-7'), { scope: 'isbn', query: '978-0-14-243724-7' });
    assert.deepEqual(extractDigScope('Dune: Messiah'), { scope: 'all', query: 'Dune: Messiah' });
    assert.deepEqual(extractDigScope('author:Jane Austen', 'title'), { scope: 'title', query: 'author:Jane Austen' });
  });

  test('suggestDigCorrection offers spelling fixes only when a typo is detected', () => {
    const items = [
      { title: 'Frankenstein', author: 'Mary Shelley', year: '1818', isbn: '' },
      { title: 'The Brothers Karamazov', author: 'Fyodor Dostoevsky', year: '1880', isbn: '' }
    ];
    assert.equal(suggestDigCorrection('frankenstien', items, 'all'), 'Frankenstein');
    assert.equal(suggestDigCorrection('dostoyevsky', items, 'author'), 'Fyodor Dostoevsky');
    // Partial exact substring is not a typo
    assert.equal(suggestDigCorrection('shelley', items, 'author'), null);
    // Exact title already matches
    assert.equal(suggestDigCorrection('frankenstein', [...items, items[0]], 'title'), null);
  });

  test('scoreSearchResult respects scope', () => {
    const item = { title: 'Jane Eyre', author: 'Charlotte Brontë', year: '1847', isbn: '978-0-14-144114-6' };
    assert.ok(scoreSearchResult(item, 'Jane', 'title').score > 0);
    assert.equal(scoreSearchResult(item, 'Jane', 'author').score, 0);
    assert.ok(scoreSearchResult(item, 'Bronte', 'author').score > 0);
    assert.equal(scoreSearchResult(item, 'Bronte', 'title').score, 0);
    assert.ok(scoreSearchResult(item, '9780141441146', 'isbn').score > 0);
  });
});

describe('Dig API fuzzy search, field scopes, ranking, and suggestions', () => {
  let flatOpds;
  let searchOpds;
  let localDir;
  let flatDirId;
  let searchDirId;
  let localDirId;

  before(async () => {
    // Pause built-in remote catalogs so tests run fast and offline.
    db.prepare('UPDATE directories SET enabled = 0 WHERE built_in = 1').run();

    flatOpds = await mockUpstream((_req, res) => {
      res.setHeader('content-type', 'application/atom+xml');
      res.end(
        opdsFeed([
          { id: 'f1', title: 'Frankenstein', author: 'Mary Shelley', epub: '/dl/f1.epub' },
          { id: 'f2', title: 'Crime and Punishment', author: 'Fyodor Dostoevsky', epub: '/dl/f2.epub' },
          { id: 'f3', title: 'Jane Eyre', author: 'Charlotte Brontë', epub: '/dl/f3.epub' }
        ])
      );
    });

    searchOpds = await mockUpstream((_req, res, url) => {
      res.setHeader('content-type', 'application/atom+xml');
      if (url.pathname === '/opds/find') {
        res.end(
          opdsFeed([
            { id: 's1', title: 'A Guide to Mary Shelley', author: 'Some Biographer', epub: '/dl/s1.epub' },
            { id: 's2', title: 'Frankenstein', author: 'Mary Shelley', epub: '/dl/s2.epub' }
          ])
        );
        return;
      }
      res.end(opdsFeed([], { search: '/opds/find?q={searchTerms}' }));
    });

    localDir = path.join(dataDir, 'local-books');
    fs.mkdirSync(path.join(localDir, 'Emily Brontë'), { recursive: true });
    fs.writeFileSync(path.join(localDir, 'Emily Brontë', 'Wuthering_Heights.epub'), tinyEpub());
    fs.writeFileSync(path.join(localDir, 'The_Brothers_Karamazov.epub'), tinyEpub());

    flatDirId = (await json('POST', '/api/directories', { name: 'Flat OPDS', kind: 'opds', url: `${flatOpds.origin}/opds` })).json().id;
    searchDirId = (await json('POST', '/api/directories', { name: 'Searchable OPDS', kind: 'opds', url: `${searchOpds.origin}/opds` })).json().id;
    localDirId = (await json('POST', '/api/directories', { name: 'Local Shelf', kind: 'local_folder', url: localDir })).json().id;
  });

  after(async () => {
    await flatOpds.close();
    await searchOpds.close();
  });

  test('local folder supports fuzzy filename typos, subfolder author matching, and field scope', async () => {
    const typo = (await get(`/api/search?q=wutherng&source=${localDirId}`)).json();
    assert.deepEqual(typo.results.map((r) => r.title), ['Wuthering Heights']);

    const byAuthor = (await get(`/api/search?q=bronte&scope=author&source=${localDirId}`)).json();
    assert.deepEqual(byAuthor.results.map((r) => r.title), ['Wuthering Heights']);

    const wrongScope = (await get(`/api/search?q=bronte&scope=title&source=${localDirId}`)).json();
    assert.deepEqual(wrongScope.results, []);
  });

  test('flat OPDS supports fuzzy typos, accents, scope filtering, and returns Did You Mean suggestion', async () => {
    const res = (await get(`/api/search?q=frankenstien&source=${flatDirId}`)).json();
    assert.deepEqual(res.results.map((r) => r.title), ['Frankenstein']);
    assert.equal(res.suggestion, 'Frankenstein');

    const byAuthor = (await get(`/api/search?q=dostoyevsky&scope=author&source=${flatDirId}`)).json();
    assert.deepEqual(byAuthor.results.map((r) => r.title), ['Crime and Punishment']);
    assert.equal(byAuthor.suggestion, 'Fyodor Dostoevsky');
  });

  test('searchable OPDS filters by scope and ranks exact matches first', async () => {
    const byAuthor = (await get(`/api/search?q=${encodeURIComponent('Mary Shelley')}&scope=author&source=${searchDirId}`)).json();
    assert.deepEqual(byAuthor.results.map((r) => r.title), ['Frankenstein'], 'biographer whose title mentions Mary Shelley is excluded in author scope');

    // Inline author: prefix works the same way
    const inline = (await get(`/api/search?q=${encodeURIComponent('author:Mary Shelley')}&source=${searchDirId}`)).json();
    assert.equal(inline.scope, 'author');
    assert.equal(inline.query, 'Mary Shelley');
    assert.deepEqual(inline.results.map((r) => r.title), ['Frankenstein']);

    // Relevance ranking puts exact title match "Frankenstein" above "A Guide to Mary Shelley"
    const ranked = (await get(`/api/search?q=frankenstein&source=${searchDirId}`)).json();
    assert.equal(ranked.results[0].title, 'Frankenstein');
  });

  test('built-in /opds/search matches typos fuzzily', async () => {
    const upload = multipart([
      { name: 'title', value: 'The Left Hand of Darkness' },
      { name: 'author', value: 'Ursula K. Le Guin' },
      { name: 'shelf_id', value: 'study-wall-a' },
      { name: 'file', filename: 'left-hand.epub', content: tinyEpub(), type: 'application/epub+zip' }
    ]);
    assert.equal((await app.inject({ method: 'POST', url: '/api/books/upload', payload: upload.payload, headers: upload.headers })).statusCode, 200);

    const fuzzyOpds = await app.inject({ method: 'GET', url: '/opds/search?q=Ursla+Darknes' });
    assert.equal(fuzzyOpds.statusCode, 200);
    assert.match(fuzzyOpds.body, /The Left Hand of Darkness/);
  });
});
