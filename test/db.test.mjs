// Opening a library that an earlier build of Folio created, and first-run setup.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { removeDir, tinyEpub, useTempDataDir } from './helpers.mjs';

// The schema exactly as the first release created it.
const ORIGINAL_SCHEMA = `
  CREATE TABLE shelves (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, room TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#e2729b', sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE books (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL,
    year TEXT NOT NULL DEFAULT '', isbn TEXT NOT NULL DEFAULT '', pages INTEGER NOT NULL DEFAULT 300,
    shelf_id TEXT REFERENCES shelves(id) ON DELETE SET NULL, slot_index INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT NOT NULL DEFAULT '/covers/montecristo.jpg',
    spine_color TEXT NOT NULL DEFAULT '#7d1d1c', spine_dark TEXT NOT NULL DEFAULT '#430d0c',
    epub_path TEXT NOT NULL DEFAULT '', file_size_bytes INTEGER NOT NULL DEFAULT 0,
    source_name TEXT NOT NULL DEFAULT 'Personal Library', marginalia TEXT NOT NULL DEFAULT '',
    kindle_status TEXT NOT NULL DEFAULT 'none', reading_progress INTEGER NOT NULL DEFAULT 0,
    edition_label TEXT NOT NULL DEFAULT 'Hardcover', catalog_no TEXT NOT NULL DEFAULT 'No. 0001',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE directories (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '', password TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1, built_in INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE queue_jobs (
    id TEXT PRIMARY KEY, book_id TEXT, title TEXT NOT NULL, author TEXT NOT NULL, source_name TEXT NOT NULL,
    download_url TEXT NOT NULL DEFAULT '', format TEXT NOT NULL DEFAULT 'EPUB3',
    status TEXT NOT NULL DEFAULT 'queued', progress INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
    auto_kindle INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function createOldLibrary(dir, fill) {
  fs.mkdirSync(dir, { recursive: true });
  const old = new DatabaseSync(path.join(dir, 'folio.db'));
  old.exec(ORIGINAL_SCHEMA);
  const builtIn = old.prepare('INSERT INTO directories (id, name, kind, url, enabled, built_in, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)');
  builtIn.run('standard-ebooks', 'Standard Ebooks', 'standard_ebooks', 'https://standardebooks.org/feeds/opds/all', '2026-01-01 10:00:00');
  builtIn.run('project-gutenberg', 'Project Gutenberg', 'gutenberg', 'https://gutendex.com/books', '2026-01-01 10:00:01');
  builtIn.run('openlibrary', 'OpenLibrary / IA', 'openlibrary', 'https://openlibrary.org/search.json', '2026-01-01 10:00:02');
  builtIn.run('local-watch', 'Local Server Folder', 'local_folder', 'D:\\old-machine\\folio\\data\\watch', '2026-01-01 10:00:03');
  fill(old);
  old.close();
}

/** Starts the database module in a fresh process and returns what it finds. */
function openInNewProcess(dir, env = {}) {
  const dbModule = new URL('../server/db.mjs', import.meta.url).href;
  const code = `
    const m = await import(${JSON.stringify(dbModule)});
    const rows = (sql) => m.db.prepare(sql).all();
    console.log(JSON.stringify({
      shelves: rows('SELECT id, name, room, color FROM shelves ORDER BY sort_order, created_at'),
      books: m.listBooks().map((b) => [b.id, b.shelf_id, b.slot_index]),
      directories: rows('SELECT id, kind, url, api_key, enabled, built_in FROM directories ORDER BY built_in DESC, created_at, rowid'),
      settings: m.getSettingsMap()
    }));
    m.closeDb();
  `;
  const clean = { ...process.env };
  for (const key of ['WATCH_DIR', 'CWA_INGEST_DIR', 'KINDLE_EMAIL', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
    'SHELFMARK_URL', 'SHELFMARK_API_KEY', 'READARR_URL', 'READARR_API_KEY', 'FOLIO_SEED_DEMO']) {
    delete clean[key];
  }
  const run = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], {
    env: { ...clean, DATA_DIR: dir, ...env },
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// ── A library from the first release, opened in this process ──

const dataDir = useTempDataDir({ KINDLE_EMAIL: 'from-env@kindle.com', SMTP_HOST: 'smtp.env.example', SMTP_PORT: '2525', SMTP_PASS: 'env-pass' });
const epubDir = path.join(dataDir, 'epubs');
fs.mkdirSync(epubDir, { recursive: true });
fs.writeFileSync(path.join(epubDir, 'bk-1.epub'), tinyEpub());
fs.writeFileSync(path.join(epubDir, 'bk-6.epub'), tinyEpub());

createOldLibrary(dataDir, (old) => {
  old.prepare("INSERT INTO directories (id, name, kind, url, username, password, created_at) VALUES ('dir-custom', 'Home Calibre', 'opds', 'http://192.168.1.10:8083/opds', 'reader', 'secret', '2026-02-01 09:00:00')").run();

  const shelf = old.prepare('INSERT INTO shelves (id, name, room, sort_order, created_at) VALUES (?, ?, ?, ?, ?)');
  shelf.run('attic', 'Attic', 'Attic', 2, '2026-01-02 10:00:00');
  shelf.run('study', 'Study', 'Study', 1, '2026-01-03 10:00:00');

  // Written with foreign keys off so that a book can point at a shelf that is gone.
  old.exec('PRAGMA foreign_keys = OFF');
  const book = old.prepare('INSERT INTO books (id, title, author, shelf_id, slot_index, epub_path, catalog_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  book.run('bk-1', 'One', 'A', 'study', 0, 'C:\\Users\\someone\\folio\\data\\epubs\\bk-1.epub', 'No. 0007', '2026-03-01 10:00:00');
  book.run('bk-2', 'Two', 'A', 'study', 0, '', 'No. 0008', '2026-03-02 10:00:00');
  book.run('bk-3', 'Three', 'A', 'study', 5, '', 'No. 0009', '2026-03-03 10:00:00');
  book.run('bk-4', 'Four', 'A', null, 2, '', 'No. 0010', '2026-03-04 10:00:00');
  book.run('bk-5', 'Five', 'A', null, 0, '', 'No. 0011', '2026-03-05 10:00:00');
  book.run('bk-6', 'Six', 'A', 'attic', 1, '/data/epubs/bk-6.epub', 'No. 0031', '2026-03-06 10:00:00');
  book.run('bk-7', 'Seven', 'A', 'attic', 0, 'C:\\gone\\missing.epub', 'No. 0012', '2026-03-07 10:00:00');
  book.run('bk-8', 'Eight', 'A', 'a-shelf-deleted-long-ago', 1, '', 'Shelf 3', '2026-03-08 10:00:00');

  // Earlier builds gave sample books these without any file behind them.
  old.exec("UPDATE books SET kindle_status = 'sent', file_size_bytes = 5000 WHERE id IN ('bk-1', 'bk-2')");
  old.exec("UPDATE books SET kindle_status = 'ready', file_size_bytes = 5000 WHERE id = 'bk-3'");

  const job = old.prepare('INSERT INTO queue_jobs (id, title, author, source_name, status, progress, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 250; i++) {
    job.run(`job-old-${String(i).padStart(3, '0')}`, `Old ${i}`, 'A', 'Standard Ebooks', 'ready', 100, `2026-04-01 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`);
  }
  job.run('job-queued', 'Was queued', 'A', 'X', 'queued', 0, '2026-05-01 10:00:00');
  job.run('job-downloading', 'Was downloading', 'A', 'X', 'downloading', 15, '2026-05-01 10:00:01');
  job.run('job-processing', 'Was processing', 'A', 'X', 'processing', 76, '2026-05-01 10:00:02');
  job.run('job-failed', 'Had failed', 'A', 'X', 'failed', 0, '2026-05-01 10:00:03');

  const setting = old.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  setting.run('kindleEmail', '');
  setting.run('smtpHost', 'smtp.stored.example');
  setting.run('smtpPort', '465');
  setting.run('smtpUser', 'me@stored.example');
  setting.run('smtpPass', '');
  setting.run('smtpFrom', '');
  setting.run('cwaIngestDir', path.join(dataDir, 'cwa-ingest'));
  setting.run('autoSendKindle', 'true');
  setting.run('deliveryMode', 'cwa_ingest');
});

const server = await import('../server/db.mjs');
const { db } = server;
const scratchDirs = [dataDir];

after(() => {
  server.closeDb();
  for (const dir of scratchDirs) removeDir(dir);
});

describe('a library created by the first release', () => {
  test('keeps its own shelves and books and gains no sample data', () => {
    assert.deepEqual(db.prepare('SELECT id FROM shelves ORDER BY sort_order').all().map((s) => s.id), ['study', 'attic']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM books').get().c, 8);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM directories').get().c, 5);
  });

  test('books left without a shelf come back onto the first one', () => {
    const books = server.listBooks().map((b) => [b.id, b.shelf_id, b.slot_index]);
    assert.deepEqual(books, [
      ['bk-1', 'study', 0],
      ['bk-2', 'study', 1],
      ['bk-3', 'study', 2],
      // The strays follow, in the order of the slots they used to hold.
      ['bk-5', 'study', 3],
      ['bk-8', 'study', 4],
      ['bk-4', 'study', 5],
      ['bk-7', 'attic', 0],
      ['bk-6', 'attic', 1]
    ]);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  });

  test('files are found by name wherever the old path pointed', () => {
    const byId = Object.fromEntries(server.listBooks().map((b) => [b.id, b.epub_path]));
    assert.equal(byId['bk-1'], 'bk-1.epub', 'a Windows path from another machine');
    assert.equal(byId['bk-6'], 'bk-6.epub', 'a path from inside the container');
    assert.equal(byId['bk-7'], '', 'a file that no longer exists');
    assert.equal(server.resolveBookFile(server.getBookRow('bk-1')), path.join(epubDir, 'bk-1.epub'));
  });

  test('only a book with a file keeps its file size and Kindle status', () => {
    const state = (id) => {
      const book = server.getBookRow(id);
      return [book.kindle_status, book.file_size_bytes];
    };
    assert.deepEqual(state('bk-1'), ['sent', 5000]);
    assert.deepEqual(state('bk-2'), ['none', 0]);
    assert.deepEqual(state('bk-3'), ['none', 0]);
  });

  test('built-in sources are brought up to date and custom ones left alone', () => {
    const url = (id) => db.prepare('SELECT url FROM directories WHERE id = ?').get(id).url;
    assert.equal(url('standard-ebooks'), 'https://standardebooks.org/ebooks');
    assert.equal(url('project-gutenberg'), 'https://gutendex.com/books/');
    assert.equal(url('local-watch'), path.join(dataDir, 'watch'), 'the watch folder follows this machine');
    const custom = db.prepare("SELECT * FROM directories WHERE id = 'dir-custom'").get();
    assert.equal(custom.url, 'http://192.168.1.10:8083/opds');
    assert.equal(custom.password, 'secret');
  });

  test('downloads cut off by the restart are marked failed; the ledger is trimmed', () => {
    const status = (id) => db.prepare('SELECT status, error FROM queue_jobs WHERE id = ?').get(id);
    for (const id of ['job-queued', 'job-downloading', 'job-processing']) {
      assert.deepEqual({ ...status(id) }, { status: 'failed', error: 'Interrupted by a server restart. Fetch it again.' });
    }
    assert.equal(status('job-failed').error, '');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM queue_jobs').get().c, 200);
    assert.equal(status('job-old-249').status, 'ready', 'the newest are kept');
    assert.equal(status('job-old-000'), undefined, 'the oldest are dropped');
  });

  test('settings: stored values win, blanks are filled from the environment without leaking SMTP_PASS across hosts', () => {
    const settings = server.getSettingsMap();
    assert.deepEqual(settings, {
      kindleEmail: 'from-env@kindle.com',
      smtpHost: 'smtp.stored.example',
      smtpPort: '465',
      smtpUser: 'me@stored.example',
      smtpPass: '',
      smtpFrom: '',
      cwaIngestDir: '',
      autoSendKindle: 'true'
    });
    assert.equal(settings.deliveryMode, undefined, 'a retired setting is ignored');
    assert.equal(server.effectiveCwaIngestDir(), path.join(dataDir, 'cwa-ingest'));

    // When SMTP_HOST matches the stored host (and password was not explicitly cleared), blank SMTP_PASS fills from env.
    const sameHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-same-smtp-'));
    scratchDirs.push(sameHostDir);
    createOldLibrary(sameHostDir, (old) => {
      const s = old.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
      s.run('smtpHost', 'smtp.env.example');
      s.run('smtpPort', '587');
      s.run('smtpUser', 'me@env.example');
      s.run('smtpPass', '');
    });
    const matched = openInNewProcess(sameHostDir, { SMTP_HOST: 'smtp.env.example', SMTP_PASS: 'env-pass' });
    assert.equal(matched.settings.smtpPass, 'env-pass');
  });

  test('new books continue the numbering', () => {
    assert.equal(server.nextCatalogNo(), 'No. 0032');
    const id = server.insertBook({ title: 'Nine' });
    const added = server.getBook(id);
    assert.equal(added.catalog_no, 'No. 0032');
    assert.equal(added.shelf_id, 'study');
    assert.equal(added.slot_index, 6);
    assert.equal(added.shelf_name, 'Study');
  });

  test('running the start-up repairs again changes nothing', () => {
    const snapshot = () => JSON.stringify({
      books: db.prepare('SELECT * FROM books ORDER BY id').all(),
      shelves: db.prepare('SELECT * FROM shelves ORDER BY id').all(),
      directories: db.prepare('SELECT * FROM directories ORDER BY id').all(),
      settings: db.prepare('SELECT * FROM settings ORDER BY key').all(),
      jobs: db.prepare('SELECT id, status, error FROM queue_jobs ORDER BY id').all()
    });
    const before = snapshot();
    server.runStartupMaintenance();
    server.runStartupMaintenance();
    assert.equal(snapshot(), before);
  });

  test('moving a book along its shelf keeps the slots gap-free', () => {
    const order = () => db.prepare("SELECT id FROM books WHERE shelf_id = 'attic' ORDER BY slot_index").all().map((b) => b.id);
    assert.deepEqual(order(), ['bk-7', 'bk-6']);
    assert.equal(server.moveBookToPosition('bk-6', 0), true);
    assert.deepEqual(order(), ['bk-6', 'bk-7']);
    assert.equal(server.moveBookToPosition('bk-6', 99), true);
    assert.deepEqual(order(), ['bk-7', 'bk-6']);
    assert.equal(server.moveBookToPosition('bk-nope', 0), false);
    assert.deepEqual(db.prepare("SELECT slot_index FROM books WHERE shelf_id = 'attic' ORDER BY slot_index").all().map((b) => b.slot_index), [0, 1]);
  });

  test('a failed change inside a transaction is rolled back', () => {
    assert.throws(() => server.transaction(() => {
      db.prepare("UPDATE books SET title = 'changed' WHERE id = 'bk-1'").run();
      throw new Error('stop');
    }), /stop/);
    assert.equal(server.getBookRow('bk-1').title, 'One');
  });
});

describe('other starting points', () => {
  const scratch = (name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `folio-test-${name}-`));
    scratchDirs.push(dir);
    return dir;
  };

  test('a library whose shelves were all removed gets one back, with its books on it', () => {
    const dir = scratch('noshelf');
    createOldLibrary(dir, (old) => {
      old.prepare("INSERT INTO books (id, title, author, shelf_id, slot_index, created_at) VALUES ('bk-a', 'A', 'X', NULL, 0, '2026-01-01 00:00:00')").run();
      old.prepare("INSERT INTO books (id, title, author, shelf_id, slot_index, created_at) VALUES ('bk-b', 'B', 'X', NULL, 0, '2026-01-02 00:00:00')").run();
      old.prepare("INSERT INTO settings (key, value) VALUES ('cwaIngestDir', 'relative/old-folder')").run();
    });
    const state = openInNewProcess(dir, { SMTP_HOST: 'smtp.env.example', SMTP_PORT: '2525' });
    assert.equal(state.shelves.length, 1);
    assert.deepEqual([state.shelves[0].name, state.shelves[0].room, state.shelves[0].color], ['Main Shelf', 'Home', '#e2729b']);
    const home = state.shelves[0].id;
    assert.deepEqual(state.books, [['bk-a', home, 0], ['bk-b', home, 1]]);
    assert.equal(state.settings.cwaIngestDir, '', 'an ingest folder that is not a full path is dropped');
    assert.equal(state.settings.smtpHost, 'smtp.env.example');
    assert.equal(state.settings.smtpPort, '2525', 'the port comes with the host');

    // Opening it again does not add a second shelf.
    assert.equal(openInNewProcess(dir).shelves.length, 1);
  });

  test('a first run seeds the sample library and the built-in sources', () => {
    const state = openInNewProcess(scratch('first'));
    assert.deepEqual(state.shelves.map((s) => s.id), ['study-wall-a', 'living-oak', 'bedside']);
    assert.equal(state.books.length, 8);
    assert.deepEqual(state.directories.map((d) => d.id), ['standard-ebooks', 'project-gutenberg', 'openlibrary', 'local-watch']);
    assert.equal(state.settings.smtpPort, '587');
    assert.equal(state.settings.autoSendKindle, 'false');
  });

  test('FOLIO_SEED_DEMO=false starts empty; Shelfmark and Readarr come from the environment', () => {
    const dir = scratch('empty');
    const state = openInNewProcess(dir, {
      FOLIO_SEED_DEMO: 'false',
      SHELFMARK_URL: 'http://shelfmark:8084',
      READARR_URL: 'http://readarr:8787',
      READARR_API_KEY: 'abc123',
      KINDLE_EMAIL: 'me@kindle.com'
    });
    assert.deepEqual(state.shelves.map((s) => s.name), ['Main Shelf']);
    assert.deepEqual(state.books, []);
    assert.deepEqual(state.directories.map((d) => [d.id, d.url, d.api_key, d.built_in]).slice(4), [
      ['shelfmark-default', 'http://shelfmark:8084', '', 0],
      ['readarr-default', 'http://readarr:8787', 'abc123', 0]
    ]);
    assert.equal(state.settings.kindleEmail, 'me@kindle.com');

    // A later start with the sample library switched back on does not add it to an existing library.
    const again = openInNewProcess(dir);
    assert.deepEqual(again.books, []);
    assert.equal(again.shelves.length, 1);
  });
});
