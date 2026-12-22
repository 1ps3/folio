import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
export const EPUB_DIR = path.join(DATA_DIR, 'epubs');
export const COVER_CACHE_DIR = path.join(DATA_DIR, 'covers');
export const WATCH_DIR = path.resolve(process.env.WATCH_DIR || path.join(DATA_DIR, 'watch'));
export const CWA_INGEST_DIR = process.env.CWA_INGEST_DIR
  ? path.resolve(process.env.CWA_INGEST_DIR)
  : path.join(DATA_DIR, 'cwa-ingest');

for (const dir of [DATA_DIR, EPUB_DIR, COVER_CACHE_DIR, WATCH_DIR, CWA_INGEST_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'folio.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS shelves (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    room TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#e2729b',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    year TEXT NOT NULL DEFAULT '',
    isbn TEXT NOT NULL DEFAULT '',
    pages INTEGER NOT NULL DEFAULT 300,
    shelf_id TEXT REFERENCES shelves(id) ON DELETE SET NULL,
    slot_index INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT NOT NULL DEFAULT '/covers/montecristo.jpg',
    spine_color TEXT NOT NULL DEFAULT '#7d1d1c',
    spine_dark TEXT NOT NULL DEFAULT '#430d0c',
    epub_path TEXT NOT NULL DEFAULT '',
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    source_name TEXT NOT NULL DEFAULT 'Personal Library',
    marginalia TEXT NOT NULL DEFAULT '',
    kindle_status TEXT NOT NULL DEFAULT 'none',
    reading_progress INTEGER NOT NULL DEFAULT 0,
    edition_label TEXT NOT NULL DEFAULT 'Hardcover',
    catalog_no TEXT NOT NULL DEFAULT 'No. 0001',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS directories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    password TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    built_in INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS queue_jobs (
    id TEXT PRIMARY KEY,
    book_id TEXT,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    source_name TEXT NOT NULL,
    download_url TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT 'EPUB3',
    status TEXT NOT NULL DEFAULT 'queued',
    progress INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    auto_kindle INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

function seedIfEmpty() {
  const shelfCount = db.prepare('SELECT COUNT(*) as c FROM shelves').get().c;
  if (shelfCount === 0) {
    const insertShelf = db.prepare(
      'INSERT INTO shelves (id, name, room, color, sort_order) VALUES (?, ?, ?, ?, ?)'
    );
    insertShelf.run('study-wall-a', 'Study · Wall A', 'Study', '#e2729b', 1);
    insertShelf.run('living-oak', 'Living Room · Oak', 'Living Room', '#d8ac62', 2);
    insertShelf.run('bedside', 'Bedside Stack', 'Bedroom', '#7da3eb', 3);
  }

  const dirCount = db.prepare('SELECT COUNT(*) as c FROM directories').get().c;
  if (dirCount === 0) {
    const insertDir = db.prepare(`
      INSERT INTO directories (id, name, kind, url, api_key, enabled, built_in, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertDir.run(
      'standard-ebooks',
      'Standard Ebooks',
      'standard_ebooks',
      'https://standardebooks.org/ebooks',
      '',
      1,
      1,
      'Public-domain editions crafted with meticulous typography and Kindle-ready EPUB3.'
    );
    insertDir.run(
      'project-gutenberg',
      'Project Gutenberg',
      'gutenberg',
      'https://gutendex.com/books/',
      '',
      1,
      1,
      '70,000+ free public-domain EPUBs via the Gutendex open catalog API.'
    );
    insertDir.run(
      'openlibrary',
      'OpenLibrary / IA',
      'openlibrary',
      'https://openlibrary.org/search.json',
      '',
      1,
      1,
      'Millions of books with covers, ISBN metadata, and open Internet Archive EPUBs.'
    );
    insertDir.run(
      'local-watch',
      'Local Server Folder',
      'local_folder',
      WATCH_DIR,
      '',
      1,
      1,
      'Searches EPUB and PDF files mounted in your home server watch folder.'
    );

    if (process.env.SHELFMARK_URL) {
      insertDir.run(
        'shelfmark-default',
        'Shelfmark',
        'shelfmark',
        process.env.SHELFMARK_URL,
        process.env.SHELFMARK_API_KEY || '',
        1,
        0,
        'Self-hosted Shelfmark downloader container linked via Docker profile.'
      );
    }
    if (process.env.READARR_URL) {
      insertDir.run(
        'readarr-default',
        'Readarr',
        'readarr',
        process.env.READARR_URL,
        process.env.READARR_API_KEY || '',
        1,
        0,
        'Optional Readarr + Prowlarr backend linked via Docker profile.'
      );
    }
  }

  const bookCount = db.prepare('SELECT COUNT(*) as c FROM books').get().c;
  if (bookCount === 0) {
    const insertBook = db.prepare(`
      INSERT INTO books (
        id, title, author, year, isbn, pages, shelf_id, slot_index,
        cover_url, spine_color, spine_dark, epub_path, file_size_bytes,
        source_name, marginalia, kindle_status, reading_progress, edition_label, catalog_no
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const seedBooks = [
      [
        'bk-montecristo', 'The Count of Monte Cristo', 'Alexandre Dumas', '1844', '9780140449266', 1276,
        'study-wall-a', 0, '/covers/montecristo.jpg', '#7d1d1c', '#430d0c', '', 3250585,
        'Standard Ebooks', 'Found a battered cloth copy in a secondhand shop. Still the greatest revenge story ever written.',
        'sent', 64, '1844 · Hardcover', 'No. 0042'
      ],
      [
        'bk-gatsby', 'The Great Gatsby', 'F. Scott Fitzgerald', '1925', '9780743273565', 218,
        'study-wall-a', 1, '/covers/gatsby.jpg', '#114b70', '#092a40', '', 1468006,
        'Standard Ebooks', 'Read on a rainy night flight; kept the cloth hardcover on the top shelf ever since.',
        'sent', 100, '1925 · Cloth', 'No. 0014'
      ],
      [
        'bk-dracula', 'Dracula', 'Bram Stoker', '1897', '9780141439846', 418,
        'living-oak', 0, '/covers/dracula.jpg', '#2b3d4a', '#17222b', '', 1677721,
        'Standard Ebooks', 'Started it during an October thunderstorm—the diary entries feel tailor-made for E-Ink.',
        'sent', 82, '1897 · Paperback', 'No. 0051'
      ],
      [
        'bk-dalloway', 'Mrs. Dalloway', 'Virginia Woolf', '1925', '9780156628709', 194,
        'study-wall-a', 2, '/covers/dalloway.jpg', '#6d5f50', '#3f362d', '', 943718,
        'Project Gutenberg', 'One single June day in London—unhurried, luminous, and impossibly modern.',
        'ready', 12, '1925 · Trade PB', 'No. 0063'
      ],
      [
        'bk-mobydick', 'Moby Dick', 'Herman Melville', '1851', '9780142437247', 635,
        'living-oak', 1, '/covers/mobydick.jpg', '#4d4c36', '#2b2a1c', '', 2936012,
        'Project Gutenberg', 'Half encyclopedic whale treatise, half fever dream. Saved for a long winter weekend.',
        'ready', 38, '1851 · Hardcover', 'No. 0077'
      ],
      [
        'bk-doriangray', 'The Picture of Dorian Gray', 'Oscar Wilde', '1890', '9780141439570', 254,
        'bedside', 0, '/covers/doriangray.jpg', '#4e3932', '#2b1e1a', '', 1153433,
        'Standard Ebooks', 'Every second sentence is underlined on my Kindle—pure velvet venom.',
        'sent', 100, '1890 · Edition', 'No. 0089'
      ],
      [
        'bk-pride', 'Pride and Prejudice', 'Jane Austen', '1813', '9780141439518', 432,
        'living-oak', 2, '/covers/pride.jpg', '#5a4b38', '#332a1f', '', 1572864,
        'Standard Ebooks', 'Sharpest social comedy ever printed—still reads effortlessly two centuries later.',
        'ready', 0, '1813 · Cloth', 'No. 0095'
      ],
      [
        'bk-wuthering', 'Wuthering Heights', 'Emily Brontë', '1847', '9780141439556', 416,
        'study-wall-a', 3, '/covers/wuthering.jpg', '#314a37', '#1c2c20', '', 1363148,
        'OpenLibrary / IA', 'Bleak Yorkshire moors, relentless obsession, and prose that hits like cold wind.',
        'none', 0, '1847 · Paperback', 'No. 0104'
      ]
    ];

    for (const row of seedBooks) {
      insertBook.run(...row);
    }
  }

  const defaultSettings = {
    kindleEmail: process.env.KINDLE_EMAIL || '',
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: process.env.SMTP_PORT || '587',
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
    smtpFrom: process.env.SMTP_FROM || '',
    cwaIngestDir: CWA_INGEST_DIR,
    autoSendKindle: 'false',
    deliveryMode: 'cwa_ingest'
  };
  const upsertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaultSettings)) {
    upsertSetting.run(k, String(v));
  }
}

seedIfEmpty();

// Migrate older built-in URLs cleanly
db.prepare("UPDATE directories SET url = 'https://standardebooks.org/ebooks' WHERE id = 'standard-ebooks' AND url LIKE '%/feeds/opds/%'").run();
db.prepare("UPDATE directories SET url = 'https://gutendex.com/books/' WHERE id = 'project-gutenberg' AND url = 'https://gutendex.com/books'").run();

export function getSettingsMap() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function setSettingsMap(patch) {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null) {
      stmt.run(k, String(v));
    }
  }
  return getSettingsMap();
}

const SPINE_PALETTE = [
  ['#7d1d1c', '#430d0c'],
  ['#114b70', '#092a40'],
  ['#2b3d4a', '#17222b'],
  ['#6d5f50', '#3f362d'],
  ['#4d4c36', '#2b2a1c'],
  ['#4e3932', '#2b1e1a'],
  ['#314a37', '#1c2c20'],
  ['#4a243b', '#27111e'],
  ['#6d371c', '#3d1e0e']
];

export function pickSpineColors(seedText = '') {
  let hash = 0;
  for (let i = 0; i < seedText.length; i++) {
    hash = (hash * 31 + seedText.charCodeAt(i)) >>> 0;
  }
  const [spineColor, spineDark] = SPINE_PALETTE[hash % SPINE_PALETTE.length];
  return { spineColor, spineDark };
}
