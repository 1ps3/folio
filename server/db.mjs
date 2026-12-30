import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The project folder (the parent of server/), so paths do not depend on where node was started from. */
export const ROOT_DIR = path.resolve(import.meta.dirname, '..');

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
export const EPUB_DIR = path.join(DATA_DIR, 'epubs');
export const COVER_CACHE_DIR = path.join(DATA_DIR, 'covers');
export const WATCH_DIR = path.resolve(process.env.WATCH_DIR || path.join(DATA_DIR, 'watch'));
export const CWA_INGEST_DIR = process.env.CWA_INGEST_DIR
  ? path.resolve(process.env.CWA_INGEST_DIR)
  : path.join(DATA_DIR, 'cwa-ingest');

/** Set FOLIO_SEED_DEMO=false to start with one empty shelf instead of the three sample shelves and eight sample classics. */
const SEED_DEMO = !/^(0|false|no|off)$/i.test(process.env.FOLIO_SEED_DEMO ?? '');
const ENV_MODE = String(process.env.FOLIO_MODE ?? '').trim().toLowerCase();

fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'folio.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA busy_timeout = 5000;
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

  CREATE TABLE IF NOT EXISTS library_rooms (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- To be read: books saved from a search, not on a shelf yet.
  CREATE TABLE IF NOT EXISTS tbr (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    year TEXT NOT NULL DEFAULT '',
    isbn TEXT NOT NULL DEFAULT '',
    pages INTEGER NOT NULL DEFAULT 320,
    cover_url TEXT NOT NULL DEFAULT '',
    download_url TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT '',
    source_id TEXT NOT NULL DEFAULT '',
    source_name TEXT NOT NULL DEFAULT '',
    spine_color TEXT NOT NULL DEFAULT '',
    spine_dark TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_books_shelf_slot ON books (shelf_id, slot_index);
  CREATE INDEX IF NOT EXISTS idx_queue_jobs_created ON queue_jobs (created_at);

  -- ── Book Clubs tables (unified Hub + Web Clubs, additive and safe on pre-existing folio.db) ──

  CREATE TABLE IF NOT EXISTS club_profiles (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'local',
    provider_sub TEXT NOT NULL DEFAULT '',
    auth_provider TEXT NOT NULL DEFAULT 'local',
    auth_subject TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL,
    avatar_color TEXT NOT NULL DEFAULT '#e2729b',
    email TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_sessions (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    revoked_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_club_sessions_profile ON club_sessions (profile_id, revoked_at);
  CREATE INDEX IF NOT EXISTS idx_club_sessions_expires ON club_sessions (expires_at);

  CREATE TABLE IF NOT EXISTS club_consumed_tokens (
    digest TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_club_consumed_tokens_expires ON club_consumed_tokens (expires_at);

  CREATE TABLE IF NOT EXISTS clubs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    accent_color TEXT NOT NULL DEFAULT '#e2729b',
    invite_code TEXT NOT NULL UNIQUE,
    current_book_title TEXT NOT NULL DEFAULT '',
    current_book_author TEXT NOT NULL DEFAULT '',
    current_book_cover_url TEXT NOT NULL DEFAULT '',
    current_book_isbn TEXT NOT NULL DEFAULT '',
    current_pick_json TEXT NOT NULL DEFAULT '',
    pace_label TEXT NOT NULL DEFAULT '',
    meeting_at TEXT NOT NULL DEFAULT '',
    checkpoint_label TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL REFERENCES club_profiles(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_members (
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    progress_pct INTEGER NOT NULL DEFAULT 0,
    reading_progress INTEGER NOT NULL DEFAULT 0,
    current_chapter TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'reading',
    reading_status TEXT NOT NULL DEFAULT 'unread',
    share_progress INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (club_id, profile_id)
  );

  CREATE TABLE IF NOT EXISTS club_threads (
    id TEXT PRIMARY KEY,
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'discussion',
    min_progress_pct INTEGER NOT NULL DEFAULT 0,
    is_general INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL REFERENCES club_profiles(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_messages (
    id TEXT PRIMARY KEY,
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES club_threads(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    min_progress_pct INTEGER NOT NULL DEFAULT 0,
    quote_text TEXT NOT NULL DEFAULT '',
    quote_chapter TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_polls (
    id TEXT PRIMARY KEY,
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_by TEXT NOT NULL REFERENCES club_profiles(id),
    closes_at TEXT NOT NULL DEFAULT '',
    promoted_option_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_poll_options (
    id TEXT PRIMARY KEY,
    poll_id TEXT NOT NULL REFERENCES club_polls(id) ON DELETE CASCADE,
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    isbn TEXT NOT NULL DEFAULT '',
    pitch TEXT NOT NULL DEFAULT '',
    source_name TEXT NOT NULL DEFAULT '',
    download_url TEXT NOT NULL DEFAULT '',
    spine_color TEXT NOT NULL DEFAULT '#7d1d1c',
    proposed_by TEXT NOT NULL DEFAULT '',
    nominated_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS club_poll_votes (
    poll_id TEXT NOT NULL REFERENCES club_polls(id) ON DELETE CASCADE,
    option_id TEXT NOT NULL REFERENCES club_poll_options(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (poll_id, profile_id)
  );

  CREATE TABLE IF NOT EXISTS club_copies (
    id TEXT PRIMARY KEY,
    club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES club_profiles(id) ON DELETE CASCADE,
    book_id TEXT,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    isbn TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT 'hardcover',
    condition_note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'available',
    borrower_id TEXT NOT NULL DEFAULT '',
    borrower_profile_id TEXT NOT NULL DEFAULT '',
    borrower_name TEXT NOT NULL DEFAULT '',
    due_date TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Columns that came after the first release, added to a library that lacks them.
const LATER_BOOK_COLUMNS = {
  series: "TEXT NOT NULL DEFAULT ''",
  // Text, because a series can have a book 2.5.
  series_no: "TEXT NOT NULL DEFAULT ''",
  // Comma-separated, as cleanTags() in app.mjs writes them.
  tags: "TEXT NOT NULL DEFAULT ''",
  // Where the reader was left: a chapter, and the first paragraph on screen.
  read_chapter: 'INTEGER NOT NULL DEFAULT 0',
  read_block: 'INTEGER NOT NULL DEFAULT 0',
  // Reading state (unread | reading | finished) and optional finish date (YYYY-MM-DD).
  reading_status: "TEXT NOT NULL DEFAULT 'unread'",
  finished_at: "TEXT NOT NULL DEFAULT ''",
  // Physical lending card: who borrowed the book, and when (YYYY-MM-DD).
  lent_to: "TEXT NOT NULL DEFAULT ''",
  lent_at: "TEXT NOT NULL DEFAULT ''"
};

const LATER_CLUB_COLUMNS = {
  club_profiles: {
    provider: "TEXT NOT NULL DEFAULT 'local'",
    provider_sub: "TEXT NOT NULL DEFAULT ''",
    auth_provider: "TEXT NOT NULL DEFAULT 'local'",
    auth_subject: "TEXT NOT NULL DEFAULT ''",
    email: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''"
  },
  clubs: {
    description: "TEXT NOT NULL DEFAULT ''",
    accent_color: "TEXT NOT NULL DEFAULT '#e2729b'",
    current_book_title: "TEXT NOT NULL DEFAULT ''",
    current_book_author: "TEXT NOT NULL DEFAULT ''",
    current_book_cover_url: "TEXT NOT NULL DEFAULT ''",
    current_book_isbn: "TEXT NOT NULL DEFAULT ''",
    current_pick_json: "TEXT NOT NULL DEFAULT ''",
    pace_label: "TEXT NOT NULL DEFAULT ''",
    meeting_at: "TEXT NOT NULL DEFAULT ''",
    checkpoint_label: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''"
  },
  club_members: {
    progress_pct: 'INTEGER NOT NULL DEFAULT 0',
    reading_progress: 'INTEGER NOT NULL DEFAULT 0',
    current_chapter: "TEXT NOT NULL DEFAULT ''",
    status: "TEXT NOT NULL DEFAULT 'reading'",
    reading_status: "TEXT NOT NULL DEFAULT 'unread'",
    share_progress: 'INTEGER NOT NULL DEFAULT 1',
    last_seen_at: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''"
  },
  club_threads: {
    kind: "TEXT NOT NULL DEFAULT 'discussion'",
    is_general: 'INTEGER NOT NULL DEFAULT 0',
    updated_at: "TEXT NOT NULL DEFAULT ''"
  },
  club_messages: {
    author_id: "TEXT NOT NULL DEFAULT ''",
    profile_id: "TEXT NOT NULL DEFAULT ''",
    min_progress_pct: 'INTEGER NOT NULL DEFAULT 0'
  },
  club_polls: {
    closes_at: "TEXT NOT NULL DEFAULT ''",
    promoted_option_id: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''"
  },
  club_poll_options: {
    club_id: "TEXT NOT NULL DEFAULT ''",
    isbn: "TEXT NOT NULL DEFAULT ''",
    pitch: "TEXT NOT NULL DEFAULT ''",
    source_name: "TEXT NOT NULL DEFAULT ''",
    download_url: "TEXT NOT NULL DEFAULT ''",
    spine_color: "TEXT NOT NULL DEFAULT '#7d1d1c'",
    proposed_by: "TEXT NOT NULL DEFAULT ''",
    nominated_by: "TEXT NOT NULL DEFAULT ''"
  },
  club_copies: {
    owner_id: "TEXT NOT NULL DEFAULT ''",
    profile_id: "TEXT NOT NULL DEFAULT ''",
    book_id: 'TEXT',
    isbn: "TEXT NOT NULL DEFAULT ''",
    format: "TEXT NOT NULL DEFAULT 'hardcover'",
    borrower_id: "TEXT NOT NULL DEFAULT ''",
    borrower_profile_id: "TEXT NOT NULL DEFAULT ''",
    borrower_name: "TEXT NOT NULL DEFAULT ''",
    due_date: "TEXT NOT NULL DEFAULT ''",
    notes: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''"
  }
};

function ensureColumns(table, columns) {
  const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
  for (const [name, type] of Object.entries(columns)) {
    if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

ensureColumns('books', LATER_BOOK_COLUMNS);
for (const [table, columns] of Object.entries(LATER_CLUB_COLUMNS)) {
  ensureColumns(table, columns);
}

// Keep mirrored legacy/hub columns in sync on upgraded databases before creating indexes.
db.exec(`
  UPDATE club_profiles SET provider = auth_provider, provider_sub = auth_subject
    WHERE provider = 'local' AND provider_sub = '' AND auth_provider <> 'local';
  UPDATE club_profiles SET auth_provider = provider, auth_subject = provider_sub
    WHERE auth_provider = 'local' AND auth_subject = '' AND provider <> 'local';
  UPDATE club_profiles SET updated_at = created_at WHERE updated_at = '';
  UPDATE clubs SET updated_at = created_at WHERE updated_at = '';
  UPDATE club_members SET progress_pct = reading_progress WHERE progress_pct = 0 AND reading_progress <> 0;
  UPDATE club_members SET reading_progress = progress_pct WHERE reading_progress = 0 AND progress_pct <> 0;
  UPDATE club_members SET last_seen_at = joined_at WHERE last_seen_at = '';
  UPDATE club_members SET updated_at = joined_at WHERE updated_at = '';
  UPDATE club_threads SET updated_at = created_at WHERE updated_at = '';
  UPDATE club_messages SET author_id = profile_id WHERE author_id = '' AND profile_id <> '';
  UPDATE club_messages SET profile_id = author_id WHERE profile_id = '' AND author_id <> '';
  UPDATE club_polls SET updated_at = created_at WHERE updated_at = '';
  UPDATE club_poll_options SET proposed_by = nominated_by WHERE proposed_by = '' AND nominated_by <> '';
  UPDATE club_poll_options SET nominated_by = proposed_by WHERE nominated_by = '' AND proposed_by <> '';
  UPDATE club_poll_options SET club_id = COALESCE((SELECT p.club_id FROM club_polls p WHERE p.id = club_poll_options.poll_id), '')
    WHERE club_id = '';
  UPDATE club_copies SET owner_id = profile_id WHERE owner_id = '' AND profile_id <> '';
  UPDATE club_copies SET profile_id = owner_id WHERE profile_id = '' AND owner_id <> '';
  UPDATE club_copies SET borrower_id = borrower_profile_id WHERE borrower_id = '' AND borrower_profile_id <> '';
  UPDATE club_copies SET borrower_profile_id = borrower_id WHERE borrower_profile_id = '' AND borrower_id <> '';
  UPDATE club_copies SET updated_at = created_at WHERE updated_at = '';

  CREATE UNIQUE INDEX IF NOT EXISTS idx_club_profiles_provider_sub
    ON club_profiles (provider, provider_sub)
    WHERE provider_sub <> '';
  CREATE INDEX IF NOT EXISTS idx_club_profiles_auth ON club_profiles (auth_provider, auth_subject);
  CREATE INDEX IF NOT EXISTS idx_club_members_profile ON club_members (profile_id, joined_at);
  CREATE INDEX IF NOT EXISTS idx_club_threads_club ON club_threads (club_id, is_general DESC, min_progress_pct ASC, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_club_messages_thread_created ON club_messages (thread_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_club_messages_club_created ON club_messages (club_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_club_polls_club ON club_polls (club_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_club_poll_options_poll ON club_poll_options (poll_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_club_poll_votes_option ON club_poll_votes (option_id);
  CREATE INDEX IF NOT EXISTS idx_club_copies_club ON club_copies (club_id, created_at DESC);
`);

let txDepth = 0;

/** Runs fn inside a transaction (or nested savepoint); rolls back if it throws. */
export function transaction(fn) {
  const depth = txDepth;
  if (depth === 0) db.exec('BEGIN IMMEDIATE');
  else db.exec(`SAVEPOINT sp_${depth}`);
  txDepth += 1;
  try {
    const result = fn();
    if (depth === 0) db.exec('COMMIT');
    else db.exec(`RELEASE SAVEPOINT sp_${depth}`);
    return result;
  } catch (err) {
    try {
      const active = typeof db.isTransaction === 'boolean' ? db.isTransaction : true;
      if (active) {
        if (depth === 0) db.exec('ROLLBACK');
        else db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}; RELEASE SAVEPOINT sp_${depth}`);
      }
    } catch {
      // Never mask the original error if SQLite already aborted the transaction.
    }
    throw err;
  } finally {
    if (typeof db.isTransaction === 'boolean' && !db.isTransaction) txDepth = 0;
    else txDepth = Math.max(0, txDepth - 1);
  }
}

function seedIfEmpty() {
  const dirCount = db.prepare('SELECT COUNT(*) as c FROM directories').get().c;
  // A database that has never held a directory row is a first run.
  const firstRun = dirCount === 0;

  if (firstRun) {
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

  const shelfCount = db.prepare('SELECT COUNT(*) as c FROM shelves').get().c;
  const bookCount = db.prepare('SELECT COUNT(*) as c FROM books').get().c;

  if (SEED_DEMO && firstRun && shelfCount === 0) {
    const insertShelf = db.prepare(
      'INSERT INTO shelves (id, name, room, color, sort_order) VALUES (?, ?, ?, ?, ?)'
    );
    insertShelf.run('study-wall-a', 'Study · Wall A', 'Study', '#e2729b', 1);
    insertShelf.run('living-oak', 'Living Room · Oak', 'Living Room', '#d8ac62', 2);
    insertShelf.run('bedside', 'Bedside Stack', 'Bedroom', '#7da3eb', 3);
  }

  if (SEED_DEMO && firstRun && bookCount === 0) {
    const insertSeedBook = db.prepare(`
      INSERT INTO books (
        id, title, author, year, isbn, pages, shelf_id, slot_index,
        cover_url, spine_color, spine_dark, epub_path, file_size_bytes,
        source_name, marginalia, kindle_status, reading_progress, edition_label, catalog_no,
        reading_status, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const thisYear = String(new Date().getFullYear());
    const seedBooks = [
      [
        'bk-montecristo', 'The Count of Monte Cristo', 'Alexandre Dumas', '1844', '9780140449266', 1276,
        'study-wall-a', 0, '/covers/montecristo.jpg', '#7d1d1c', '#430d0c', '', 0,
        'Standard Ebooks', 'Found a battered cloth copy in a secondhand shop. Still the greatest revenge story ever written.',
        'none', 64, '1844 · Hardcover', 'No. 0042', 'reading', ''
      ],
      [
        'bk-gatsby', 'The Great Gatsby', 'F. Scott Fitzgerald', '1925', '9780743273565', 218,
        'study-wall-a', 1, '/covers/gatsby.jpg', '#114b70', '#092a40', '', 0,
        'Standard Ebooks', 'Read on a rainy night flight; kept the cloth hardcover on the top shelf ever since.',
        'none', 100, '1925 · Cloth', 'No. 0014', 'finished', `${thisYear}-02-18`
      ],
      [
        'bk-dracula', 'Dracula', 'Bram Stoker', '1897', '9780141439846', 418,
        'living-oak', 0, '/covers/dracula.jpg', '#2b3d4a', '#17222b', '', 0,
        'Standard Ebooks', 'Started it during an October thunderstorm—the diary entries feel tailor-made for E-Ink.',
        'none', 82, '1897 · Paperback', 'No. 0051', 'reading', ''
      ],
      [
        'bk-dalloway', 'Mrs. Dalloway', 'Virginia Woolf', '1925', '9780156628709', 194,
        'study-wall-a', 2, '/covers/dalloway.jpg', '#6d5f50', '#3f362d', '', 0,
        'Project Gutenberg', 'One single June day in London—unhurried, luminous, and impossibly modern.',
        'none', 12, '1925 · Trade PB', 'No. 0063', 'unread', ''
      ],
      [
        'bk-mobydick', 'Moby Dick', 'Herman Melville', '1851', '9780142437247', 635,
        'living-oak', 1, '/covers/mobydick.jpg', '#4d4c36', '#2b2a1c', '', 0,
        'Project Gutenberg', 'Half encyclopedic whale treatise, half fever dream. Saved for a long winter weekend.',
        'none', 38, '1851 · Hardcover', 'No. 0077', 'unread', ''
      ],
      [
        'bk-doriangray', 'The Picture of Dorian Gray', 'Oscar Wilde', '1890', '9780141439570', 254,
        'bedside', 0, '/covers/doriangray.jpg', '#4e3932', '#2b1e1a', '', 0,
        'Standard Ebooks', 'Every second sentence is underlined on my Kindle—pure velvet venom.',
        'none', 100, '1890 · Edition', 'No. 0089', 'finished', `${thisYear}-05-04`
      ],
      [
        'bk-pride', 'Pride and Prejudice', 'Jane Austen', '1813', '9780141439518', 432,
        'living-oak', 2, '/covers/pride.jpg', '#5a4b38', '#332a1f', '', 0,
        'Standard Ebooks', 'Sharpest social comedy ever printed—still reads effortlessly two centuries later.',
        'none', 0, '1813 · Cloth', 'No. 0095', 'unread', ''
      ],
      [
        'bk-wuthering', 'Wuthering Heights', 'Emily Brontë', '1847', '9780141439556', 416,
        'study-wall-a', 3, '/covers/wuthering.jpg', '#314a37', '#1c2c20', '', 0,
        'OpenLibrary / IA', 'Bleak Yorkshire moors, relentless obsession, and prose that hits like cold wind.',
        'none', 0, '1847 · Paperback', 'No. 0104', 'unread', ''
      ]
    ];

    for (const row of seedBooks) {
      insertSeedBook.run(...row);
    }
  }

  // Seed blank rows only; environment mail defaults are applied exclusively by
  // runStartupMaintenance() so stored hosts and explicit clears are always respected.
  const defaultSettings = {
    kindleEmail: '',
    smtpHost: '',
    smtpPort: '587',
    smtpUser: '',
    smtpPass: '',
    smtpFrom: '',
    cwaIngestDir: '',
    autoSendKindle: 'false'
  };
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, String(v));
  }
}

/** The settings the API reads and writes. Anything else in the table is ignored. */
export const SETTING_KEYS = [
  'kindleEmail',
  'smtpHost',
  'smtpPort',
  'smtpUser',
  'smtpPass',
  'smtpFrom',
  'cwaIngestDir',
  'autoSendKindle'
];

export function getSettingsMap() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const all = Object.fromEntries(
    rows.filter((r) => !String(r.key).startsWith('_')).map((r) => [r.key, r.value])
  );
  return Object.fromEntries(SETTING_KEYS.map((k) => [k, all[k] ?? '']));
}

export function setSettingsMap(patch) {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const key of SETTING_KEYS) {
    if (key.startsWith('_')) continue;
    const v = patch[key];
    if (v !== undefined && v !== null) {
      stmt.run(key, String(v));
    }
  }
  return getSettingsMap();
}

/**
 * A random secret kept in the database for the server's own use, created on
 * first request. It lives outside SETTING_KEYS, so the settings API never
 * returns or changes it.
 */
export function internalSecret(name) {
  const key = `internal.${name}`;
  const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  if (existing) return existing;
  const value = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
  return value;
}

/**
 * Persistent 32-byte hex HMAC secret for signing Book Club profile cookies.
 * Stored under internal `_clubCookieSecret`, which is never exposed or writable via /api/settings.
 */
export function getOrCreateClubCookieSecret() {
  const key = '_clubCookieSecret';
  const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  if (existing && /^[0-9a-f]{64}$/i.test(existing)) return existing;
  const value = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
  return value;
}

/**
 * Where EPUBs are handed to Calibre-Web-Automated. A stored override wins only
 * while it is an absolute path on this machine, so a database created on
 * Windows keeps working when it is mounted into the Linux container.
 */
export function effectiveCwaIngestDir(settings = getSettingsMap()) {
  const stored = (settings.cwaIngestDir || '').trim();
  return stored && path.isAbsolute(stored) ? path.resolve(stored) : CWA_INGEST_DIR;
}

// ── Books ──

const SPINE_PALETTE = [
  ['#693c42', '#40252a'],
  ['#744451', '#452831'],
  ['#534152', '#322733'],
  ['#354858', '#202c37'],
  ['#365354', '#213334'],
  ['#485544', '#2b3429'],
  ['#665343', '#3e3229'],
  ['#474746', '#2b2b2a']
];

export function pickSpineColors(seedText = '') {
  let hash = 0;
  for (let i = 0; i < seedText.length; i++) {
    hash = (hash * 31 + seedText.charCodeAt(i)) >>> 0;
  }
  const [spineColor, spineDark] = SPINE_PALETTE[hash % SPINE_PALETTE.length];
  return { spineColor, spineDark };
}

export function newId(prefix, bytes = 5) {
  return `${prefix}-${crypto.randomBytes(bytes).toString('hex')}`;
}

export function shelfExists(id) {
  return Boolean(id) && Boolean(db.prepare('SELECT 1 FROM shelves WHERE id = ?').get(id));
}

export function firstShelfId() {
  return db.prepare('SELECT id FROM shelves ORDER BY sort_order ASC, created_at ASC LIMIT 1').get()?.id ?? null;
}

function shelfBooks(shelfId) {
  return shelfId == null
    ? db.prepare('SELECT id, slot_index FROM books WHERE shelf_id IS NULL ORDER BY slot_index, created_at, rowid').all()
    : db.prepare('SELECT id, slot_index FROM books WHERE shelf_id = ? ORDER BY slot_index, created_at, rowid').all(shelfId);
}

/** Rewrites a shelf's slots as 0..n-1 in their current order and returns the book ids. */
export function normalizeSlots(shelfId) {
  const rows = shelfBooks(shelfId);
  const update = db.prepare('UPDATE books SET slot_index = ? WHERE id = ?');
  rows.forEach((row, i) => {
    if (row.slot_index !== i) update.run(i, row.id);
  });
  return rows.map((row) => row.id);
}

export function nextSlotIndex(shelfId) {
  const row = shelfId == null
    ? db.prepare('SELECT COALESCE(MAX(slot_index), -1) + 1 AS n FROM books WHERE shelf_id IS NULL').get()
    : db.prepare('SELECT COALESCE(MAX(slot_index), -1) + 1 AS n FROM books WHERE shelf_id = ?').get(shelfId);
  return row.n;
}

/** Moves a book to a 0-based position on its own shelf, shifting the others. */
export function moveBookToPosition(bookId, position) {
  return transaction(() => {
    const book = db.prepare('SELECT id, shelf_id FROM books WHERE id = ?').get(bookId);
    if (!book) return false;
    const ids = normalizeSlots(book.shelf_id);
    const from = ids.indexOf(bookId);
    const to = Math.max(0, Math.min(ids.length - 1, position));
    if (from === to) return true;
    ids.splice(from, 1);
    ids.splice(to, 0, bookId);
    const update = db.prepare('UPDATE books SET slot_index = ? WHERE id = ?');
    ids.forEach((id, i) => update.run(i, id));
    return true;
  });
}

export function maxCatalogNo() {
  return db
    .prepare("SELECT COALESCE(MAX(CAST(SUBSTR(catalog_no, 5) AS INTEGER)), 0) AS m FROM books WHERE catalog_no LIKE 'No. %'")
    .get().m;
}

/** Catalog numbers only ever count up, so deleting a book never frees one for reuse. */
export function nextCatalogNo() {
  return `No. ${String(maxCatalogNo() + 1).padStart(4, '0')}`;
}

/**
 * The stored epub_path may be absolute and written on another machine. Only its
 * file name is trusted, and the file is always looked up as a real book file
 * directly inside EPUB_DIR (never via symlinks).
 */
export function resolveBookFile(book) {
  if (!book?.epub_path) return null;
  const name = path.win32.basename(String(book.epub_path));
  if (!name || name === '.' || name === '..' || !/\.(epub|pdf)$/i.test(name)) return null;
  const candidate = path.join(EPUB_DIR, name);
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realDir = fs.realpathSync(EPUB_DIR);
    const realCandidate = fs.realpathSync(candidate);
    const rel = path.relative(realDir, realCandidate);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

const BOOK_SELECT = `
  SELECT b.*, s.name AS shelf_name, s.room AS shelf_room
  FROM books b
  LEFT JOIN shelves s ON s.id = b.shelf_id
`;

/** A book as the API returns it: epub_path is the stored file's name, or '' when there is none. */
function toPublicBook(row) {
  if (!row) return row;
  const file = resolveBookFile(row);
  return { ...row, epub_path: file ? path.basename(file) : '' };
}

export function getBookRow(id) {
  return db.prepare('SELECT * FROM books WHERE id = ?').get(id);
}

export function getBook(id) {
  return toPublicBook(db.prepare(`${BOOK_SELECT} WHERE b.id = ?`).get(id));
}

/** Shelf by shelf in shelf order, then by slot, so the list reads like the room. */
export function listBooks() {
  return db
    .prepare(`${BOOK_SELECT} ORDER BY (s.id IS NULL), s.sort_order, s.created_at, b.slot_index, b.created_at`)
    .all()
    .map(toPublicBook);
}

export function insertBook(fields) {
  const id = fields.id || newId('bk');
  const shelfId = fields.shelf_id ?? firstShelfId();
  const { spineColor, spineDark } = pickSpineColors(fields.title);
  db.prepare(`
    INSERT INTO books (
      id, title, author, year, isbn, pages, shelf_id, slot_index,
      cover_url, spine_color, spine_dark, epub_path, file_size_bytes,
      source_name, marginalia, kindle_status, reading_progress, edition_label, catalog_no,
      series, series_no, tags, reading_status, finished_at, lent_to, lent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    fields.title,
    fields.author || 'Unknown Author',
    fields.year || '',
    fields.isbn || '',
    fields.pages || 300,
    shelfId,
    fields.slot_index ?? nextSlotIndex(shelfId),
    fields.cover_url || '/covers/gatsby.jpg',
    fields.spine_color || spineColor,
    fields.spine_dark || spineDark,
    fields.epub_path || '',
    fields.file_size_bytes || 0,
    fields.source_name || 'Personal Library',
    fields.marginalia || '',
    fields.kindle_status || 'none',
    fields.reading_progress || 0,
    fields.edition_label || 'Hardcover',
    fields.catalog_no || nextCatalogNo(),
    fields.series || '',
    fields.series_no || '',
    fields.tags || '',
    fields.reading_status || 'unread',
    fields.finished_at || '',
    fields.lent_to || '',
    fields.lent_at || ''
  );
  return id;
}

// ── Startup ──

/** Idempotent repairs that run on every start. */
export function runStartupMaintenance() {
  // Older built-in URLs.
  db.prepare("UPDATE directories SET url = 'https://standardebooks.org/ebooks' WHERE id = 'standard-ebooks' AND url LIKE '%/feeds/opds/%'").run();
  db.prepare("UPDATE directories SET url = 'https://gutendex.com/books/' WHERE id = 'project-gutenberg' AND url = 'https://gutendex.com/books'").run();

  // The built-in watch folder follows WATCH_DIR rather than whatever path was
  // seeded on the machine that first created the database.
  db.prepare("UPDATE directories SET url = ? WHERE id = 'local-watch' AND built_in = 1").run(WATCH_DIR);

  // Drop an ingest-folder override that is not a path on this machine.
  const storedIngest = db.prepare("SELECT value FROM settings WHERE key = 'cwaIngestDir'").get()?.value || '';
  if (storedIngest && (!path.isAbsolute(storedIngest) || path.resolve(storedIngest) === CWA_INGEST_DIR)) {
    db.prepare("UPDATE settings SET value = '' WHERE key = 'cwaIngestDir'").run();
  }

  // Mail settings left blank in the app pick up values provided through the
  // environment, also when those were added after the first start — but never
  // restore SMTP_PASS without a matching non-empty SMTP_HOST or after an explicit clear,
  // and never bind an env SMTP_HOST onto an already-stored password.
  const stored = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? '';
  const ensureRow = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const key of SETTING_KEYS) ensureRow.run(key, key === 'smtpPort' ? '587' : key === 'autoSendKindle' ? 'false' : '');
  const fillBlank = db.prepare("UPDATE settings SET value = ? WHERE key = ? AND value = ''");
  const hostWasBlank = stored('smtpHost').trim() === '';
  const storedPass = stored('smtpPass');
  const envHost = String(process.env.SMTP_HOST || '').trim().toLowerCase();
  const passExplicitlyCleared = stored('internal.smtpPassCleared') === '1';
  if (process.env.KINDLE_EMAIL) fillBlank.run(String(process.env.KINDLE_EMAIL), 'kindleEmail');
  if (envHost && !passExplicitlyCleared && !storedPass) fillBlank.run(String(process.env.SMTP_HOST).trim(), 'smtpHost');
  const effectiveHost = stored('smtpHost').trim().toLowerCase();
  const sameEnvHost = Boolean(envHost) && effectiveHost === envHost;
  if (sameEnvHost) {
    if (process.env.SMTP_USER) fillBlank.run(String(process.env.SMTP_USER), 'smtpUser');
    if (process.env.SMTP_FROM) fillBlank.run(String(process.env.SMTP_FROM), 'smtpFrom');
    if (process.env.SMTP_PASS && !passExplicitlyCleared) {
      fillBlank.run(String(process.env.SMTP_PASS), 'smtpPass');
    }
  }
  if (hostWasBlank && sameEnvHost && !passExplicitlyCleared && /^\d+$/.test(process.env.SMTP_PORT || '')) {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'smtpPort'").run(process.env.SMTP_PORT);
  }

  // The app is organised around shelves, so there is always at least one and
  // every book sits on one. Older builds unshelved the books of a deleted
  // shelf, which made them vanish from the Library view; bring those home.
  transaction(() => {
    if (!firstShelfId()) {
      db.prepare('INSERT INTO shelves (id, name, room, color, sort_order) VALUES (?, ?, ?, ?, 1)')
        .run(newId('shelf', 4), 'Main Shelf', 'Home', '#e2729b');
    }
    const home = firstShelfId();
    const strays = db.prepare(`
      SELECT b.id FROM books b LEFT JOIN shelves s ON s.id = b.shelf_id
      WHERE s.id IS NULL
      ORDER BY b.slot_index, b.created_at, b.rowid
    `).all();
    let slot = nextSlotIndex(home);
    const rehome = db.prepare('UPDATE books SET shelf_id = ?, slot_index = ? WHERE id = ?');
    for (const { id } of strays) rehome.run(home, slot++, id);
  });

  // Older builds seeded sample books with a file size and a Kindle status but
  // no file. A book without a file has neither.
  db.prepare(`
    UPDATE books SET kindle_status = 'none', file_size_bytes = 0
    WHERE epub_path = '' AND (kindle_status <> 'none' OR file_size_bytes <> 0)
  `).run();

  // Jobs that were mid-flight when the server stopped can never finish.
  db.prepare(`
    UPDATE queue_jobs
    SET status = 'failed', error = 'Interrupted by a server restart. Fetch it again.', updated_at = datetime('now')
    WHERE status IN ('queued', 'downloading', 'processing')
  `).run();

  // Keep the ledger bounded.
  db.prepare(`
    DELETE FROM queue_jobs
    WHERE id NOT IN (SELECT id FROM queue_jobs ORDER BY created_at DESC, rowid DESC LIMIT 200)
  `).run();

  // Give every shelf unique, gap-free slots.
  transaction(() => {
    for (const { id } of db.prepare('SELECT id FROM shelves').all()) normalizeSlots(id);
  });
}

let personalLibraryInitialized = false;

/**
 * Creates personal library folders and runs initial seeding / startup repairs
 * once per process. Deferred when FOLIO_MODE is "clubs" or invalid so clubs-only
 * deployments and misconfigured startups never create personal dirs or demo rows.
 */
export function initPersonalLibrary() {
  if (personalLibraryInitialized) return;
  for (const dir of [EPUB_DIR, COVER_CACHE_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const optionalDir of [WATCH_DIR, CWA_INGEST_DIR]) {
    try {
      if (!fs.existsSync(optionalDir)) fs.mkdirSync(optionalDir, { recursive: true });
    } catch {
      // Watch or ingest folders may be host-managed or mounted read-only.
    }
  }
  seedIfEmpty();
  runStartupMaintenance();
  personalLibraryInitialized = true;
}

if (!ENV_MODE || ENV_MODE === 'all') {
  initPersonalLibrary();
}

export function closeDb() {
  try {
    db.close();
  } catch {
    // Already closed.
  }
}
