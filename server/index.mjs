import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import {
  db,
  DATA_DIR,
  EPUB_DIR,
  COVER_CACHE_DIR,
  getSettingsMap,
  setSettingsMap,
  pickSpineColors
} from './db.mjs';
import { searchDirectory, testDirectoryConnection, lookupIsbn } from './directories.mjs';
import { deliverBookToKindle, copyToCwaIngest } from './kindle.mjs';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

const app = Fastify({ logger: false });

await app.register(cors, { origin: true });
await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } });

await app.register(fastifyStatic, {
  root: COVER_CACHE_DIR,
  prefix: '/data/covers/',
  decorateReply: false
});

if (fs.existsSync(DIST_DIR)) {
  await app.register(fastifyStatic, {
    root: DIST_DIR,
    prefix: '/',
    decorateReply: true
  });
} else if (fs.existsSync(PUBLIC_DIR)) {
  await app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/',
    decorateReply: true
  });
}

function nextCatalogNo() {
  const c = db.prepare('SELECT COUNT(*) as c FROM books').get().c;
  return `No. ${String(c + 1).padStart(4, '0')}`;
}

// ── Health ──
app.get('/api/health', async () => {
  const dirs = db.prepare('SELECT COUNT(*) as c FROM directories WHERE enabled = 1').get().c;
  const books = db.prepare('SELECT COUNT(*) as c FROM books').get().c;
  const settings = getSettingsMap();
  return {
    ok: true,
    books,
    activeDirectories: dirs,
    smtpConfigured: Boolean(settings.smtpHost && settings.kindleEmail),
    cwaIngestDir: settings.cwaIngestDir
  };
});

// ── Shelves ──
app.get('/api/shelves', async () => {
  return db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM books b WHERE b.shelf_id = s.id) as book_count
    FROM shelves s
    ORDER BY s.sort_order ASC, s.created_at ASC
  `).all();
});

app.post('/api/shelves', async (req, reply) => {
  const { name, room, color } = req.body || {};
  if (!name?.trim()) return reply.code(400).send({ error: 'Shelf name is required' });
  const id = `shelf-${crypto.randomBytes(4).toString('hex')}`;
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM shelves').get().m;
  db.prepare('INSERT INTO shelves (id, name, room, color, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(id, name.trim(), (room || name).trim(), color || '#e2729b', maxOrder + 1);
  return db.prepare('SELECT *, 0 as book_count FROM shelves WHERE id = ?').get(id);
});

app.delete('/api/shelves/:id', async (req) => {
  db.prepare('DELETE FROM shelves WHERE id = ?').run(req.params.id);
  return { ok: true };
});

// ── Books ──
app.get('/api/books', async () => {
  return db.prepare(`
    SELECT b.*, s.name as shelf_name, s.room as shelf_room
    FROM books b
    LEFT JOIN shelves s ON s.id = b.shelf_id
    ORDER BY b.slot_index ASC, b.created_at DESC
  `).all();
});

app.post('/api/books', async (req, reply) => {
  const b = req.body || {};
  if (!b.title?.trim()) return reply.code(400).send({ error: 'Title is required' });
  const id = `bk-${crypto.randomBytes(5).toString('hex')}`;
  const { spineColor, spineDark } = pickSpineColors(b.title);
  const shelfId = b.shelf_id || db.prepare('SELECT id FROM shelves ORDER BY sort_order ASC LIMIT 1').get()?.id || null;
  const slotIndex = db.prepare('SELECT COALESCE(MAX(slot_index), -1) + 1 as n FROM books WHERE shelf_id = ?').get(shelfId).n;

  db.prepare(`
    INSERT INTO books (
      id, title, author, year, isbn, pages, shelf_id, slot_index,
      cover_url, spine_color, spine_dark, epub_path, file_size_bytes,
      source_name, marginalia, kindle_status, reading_progress, edition_label, catalog_no
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    b.title.trim(),
    (b.author || 'Unknown Author').trim(),
    String(b.year || ''),
    String(b.isbn || ''),
    Number(b.pages) || 300,
    shelfId,
    slotIndex,
    b.cover_url || '/covers/gatsby.jpg',
    b.spine_color || spineColor,
    b.spine_dark || spineDark,
    b.epub_path || '',
    Number(b.file_size_bytes) || 0,
    b.source_name || 'Personal Library',
    b.marginalia || '',
    b.kindle_status || 'none',
    Number(b.reading_progress) || 0,
    b.edition_label || 'Hardcover',
    nextCatalogNo()
  );

  return db.prepare(`
    SELECT b.*, s.name as shelf_name, s.room as shelf_room
    FROM books b LEFT JOIN shelves s ON s.id = b.shelf_id WHERE b.id = ?
  `).get(id);
});

app.patch('/api/books/:id', async (req, reply) => {
  const existing = db.prepare('SELECT * FROM books WHERE id = ?').get(req.params.id);
  if (!existing) return reply.code(404).send({ error: 'Book not found' });
  const p = req.body || {};
  const allowed = [
    'title', 'author', 'year', 'isbn', 'pages', 'shelf_id', 'slot_index',
    'cover_url', 'spine_color', 'spine_dark', 'marginalia', 'kindle_status',
    'reading_progress', 'edition_label'
  ];
  const sets = [];
  const vals = [];
  for (const key of allowed) {
    if (key in p) {
      sets.push(`${key} = ?`);
      vals.push(p[key]);
    }
  }
  if (sets.length > 0) {
    vals.push(req.params.id);
    db.prepare(`UPDATE books SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  return db.prepare(`
    SELECT b.*, s.name as shelf_name, s.room as shelf_room
    FROM books b LEFT JOIN shelves s ON s.id = b.shelf_id WHERE b.id = ?
  `).get(req.params.id);
});

app.delete('/api/books/:id', async (req) => {
  db.prepare('DELETE FROM books WHERE id = ?').run(req.params.id);
  return { ok: true };
});

// Upload local EPUB directly from phone or desktop
app.post('/api/books/upload', async (req, reply) => {
  const file = await req.file();
  if (!file) return reply.code(400).send({ error: 'No EPUB file uploaded' });
  const ext = path.extname(file.filename || '.epub') || '.epub';
  const id = `bk-${crypto.randomBytes(5).toString('hex')}`;
  const destPath = path.join(EPUB_DIR, `${id}${ext}`);
  const buffer = await file.toBuffer();
  fs.writeFileSync(destPath, buffer);

  const cleanTitle = (file.fields?.title?.value || file.filename.replace(/\.(epub|pdf)$/i, '').replace(/[_-]+/g, ' ')).trim();
  const author = (file.fields?.author?.value || 'Uploaded Edition').trim();
  const shelfId = file.fields?.shelf_id?.value || db.prepare('SELECT id FROM shelves ORDER BY sort_order ASC LIMIT 1').get()?.id || null;
  const { spineColor, spineDark } = pickSpineColors(cleanTitle);

  db.prepare(`
    INSERT INTO books (
      id, title, author, year, pages, shelf_id, cover_url, spine_color, spine_dark,
      epub_path, file_size_bytes, source_name, kindle_status, edition_label, catalog_no
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, cleanTitle, author, new Date().getFullYear().toString(), 320, shelfId,
    '/covers/dalloway.jpg', spineColor, spineDark, destPath, buffer.length,
    'Uploaded EPUB', 'ready', 'Digital EPUB', nextCatalogNo()
  );

  return db.prepare(`
    SELECT b.*, s.name as shelf_name, s.room as shelf_room
    FROM books b LEFT JOIN shelves s ON s.id = b.shelf_id WHERE b.id = ?
  `).get(id);
});

app.get('/api/books/:id/download', async (req, reply) => {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(req.params.id);
  if (!book || !book.epub_path || !fs.existsSync(book.epub_path)) {
    return reply.code(404).send({ error: 'No local EPUB stored for this book yet' });
  }
  const safeName = `${book.title.replace(/[^a-zA-Z0-9._ -]/g, '').trim() || 'book'}${path.extname(book.epub_path)}`;
  reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
  reply.header('Content-Type', 'application/epub+zip');
  return fs.createReadStream(book.epub_path);
});

app.post('/api/books/:id/send-kindle', async (req, reply) => {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(req.params.id);
  if (!book) return reply.code(404).send({ error: 'Book not found' });
  try {
    const result = await deliverBookToKindle(book);
    db.prepare("UPDATE books SET kindle_status = 'sent' WHERE id = ?").run(book.id);
    return { ok: true, ...result };
  } catch (err) {
    return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ISBN Lookup
app.get('/api/isbn/:isbn', async (req, reply) => {
  try {
    const found = await lookupIsbn(req.params.isbn);
    if (!found) return reply.code(404).send({ error: 'No book matched that ISBN on OpenLibrary' });
    return found;
  } catch (err) {
    return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Directories (Built-in + User Custom OPDS / Folders / Shelfmark / Readarr) ──
app.get('/api/directories', async () => {
  return db.prepare('SELECT * FROM directories ORDER BY built_in DESC, created_at ASC').all();
});

app.post('/api/directories', async (req, reply) => {
  const { name, kind, url, api_key, username, password, description } = req.body || {};
  if (!name?.trim() || !kind?.trim()) {
    return reply.code(400).send({ error: 'Directory name and kind are required' });
  }
  const id = `dir-${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(`
    INSERT INTO directories (id, name, kind, url, api_key, username, password, enabled, built_in, description)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
  `).run(
    id, name.trim(), kind.trim(), (url || '').trim(),
    (api_key || '').trim(), (username || '').trim(), (password || '').trim(),
    (description || '').trim()
  );
  return db.prepare('SELECT * FROM directories WHERE id = ?').get(id);
});

app.patch('/api/directories/:id', async (req, reply) => {
  const existing = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
  if (!existing) return reply.code(404).send({ error: 'Directory not found' });
  const p = req.body || {};
  const allowed = ['name', 'url', 'api_key', 'username', 'password', 'enabled', 'description'];
  const sets = [];
  const vals = [];
  for (const key of allowed) {
    if (key in p) {
      sets.push(`${key} = ?`);
      vals.push(key === 'enabled' ? (p[key] ? 1 : 0) : p[key]);
    }
  }
  if (sets.length > 0) {
    vals.push(req.params.id);
    db.prepare(`UPDATE directories SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  return db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
});

app.delete('/api/directories/:id', async (req, reply) => {
  const existing = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
  if (!existing) return reply.code(404).send({ error: 'Directory not found' });
  if (existing.built_in) return reply.code(400).send({ error: 'Disable built-in directories instead of deleting them' });
  db.prepare('DELETE FROM directories WHERE id = ?').run(req.params.id);
  return { ok: true };
});

app.post('/api/directories/:id/test', async (req, reply) => {
  const dir = db.prepare('SELECT * FROM directories WHERE id = ?').get(req.params.id);
  if (!dir) return reply.code(404).send({ error: 'Directory not found' });
  return testDirectoryConnection(dir);
});

// ── Unified Multi-Directory Live Search ──
app.get('/api/search', async (req) => {
  const query = String(req.query?.q || '').trim();
  const sourceFilter = String(req.query?.source || 'all');

  const dirs =
    sourceFilter === 'all'
      ? db.prepare('SELECT * FROM directories WHERE enabled = 1').all()
      : db.prepare('SELECT * FROM directories WHERE id = ? AND enabled = 1').all(sourceFilter);

  const settled = await Promise.all(
    dirs.map(async (dir) => {
      try {
        const items = await searchDirectory(dir, query);
        return { sourceId: dir.id, sourceName: dir.name, ok: true, items };
      } catch (err) {
        return {
          sourceId: dir.id,
          sourceName: dir.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          items: []
        };
      }
    })
  );

  const results = settled.flatMap((s) => s.items);
  const sources = settled.map(({ sourceId, sourceName, ok, error, items }) => ({
    sourceId,
    sourceName,
    ok,
    count: items.length,
    error: error || null
  }));

  return { query, results, sources };
});

// ── Acquisition Queue (Real EPUB Download + Shelf Add + Optional Kindle Auto-Send) ──
app.get('/api/queue', async () => {
  return db.prepare('SELECT * FROM queue_jobs ORDER BY created_at DESC LIMIT 40').all();
});

async function cacheRemoteCover(coverUrl, bookId) {
  if (!coverUrl || !coverUrl.startsWith('http')) return '/covers/gatsby.jpg';
  try {
    const res = await fetch(coverUrl, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return coverUrl;
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
    const fileName = `${bookId}${ext}`;
    fs.writeFileSync(path.join(COVER_CACHE_DIR, fileName), buf);
    return `/data/covers/${fileName}`;
  } catch {
    return coverUrl;
  }
}

app.post('/api/acquire', async (req, reply) => {
  const item = req.body || {};
  if (!item.title) return reply.code(400).send({ error: 'Book title is required' });

  const jobId = `job-${crypto.randomBytes(5).toString('hex')}`;
  const bookId = `bk-${crypto.randomBytes(5).toString('hex')}`;
  const settings = getSettingsMap();
  const autoKindle = item.autoKindle ?? settings.autoSendKindle === 'true';

  db.prepare(`
    INSERT INTO queue_jobs (id, book_id, title, author, source_name, download_url, format, status, progress, auto_kindle)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'downloading', 15, ?)
  `).run(
    jobId, bookId, item.title, item.author || 'Unknown Author',
    item.sourceName || 'Public Directory', item.downloadUrl || '',
    item.format || 'EPUB3', autoKindle ? 1 : 0
  );

  // Run acquisition asynchronously so UI gets immediate job feedback
  (async () => {
    try {
      let localEpubPath = '';
      let fileSize = 0;

      if (item.downloadUrl?.startsWith('local://')) {
        const srcPath = item.downloadUrl.slice('local://'.length);
        if (fs.existsSync(srcPath)) {
          const dest = path.join(EPUB_DIR, `${bookId}${path.extname(srcPath) || '.epub'}`);
          fs.copyFileSync(srcPath, dest);
          localEpubPath = dest;
          fileSize = fs.statSync(dest).size;
        }
      } else if (item.downloadUrl?.startsWith('http')) {
        db.prepare("UPDATE queue_jobs SET progress = 42, status = 'downloading', updated_at = datetime('now') WHERE id = ?").run(jobId);
        const res = await fetch(item.downloadUrl, {
          headers: { 'User-Agent': 'FolioLibrary/1.0' },
          redirect: 'follow',
          signal: AbortSignal.timeout(30000)
        });
        if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const dest = path.join(EPUB_DIR, `${bookId}.epub`);
        fs.writeFileSync(dest, buf);
        localEpubPath = dest;
        fileSize = buf.length;
      }

      db.prepare("UPDATE queue_jobs SET progress = 76, status = 'processing', updated_at = datetime('now') WHERE id = ?").run(jobId);
      const cachedCover = await cacheRemoteCover(item.coverUrl, bookId);
      const { spineColor, spineDark } = pickSpineColors(item.title);
      const shelfId = item.shelfId || db.prepare('SELECT id FROM shelves ORDER BY sort_order ASC LIMIT 1').get()?.id || null;
      const slotIndex = db.prepare('SELECT COALESCE(MAX(slot_index), -1) + 1 as n FROM books WHERE shelf_id = ?').get(shelfId).n;

      db.prepare(`
        INSERT INTO books (
          id, title, author, year, isbn, pages, shelf_id, slot_index,
          cover_url, spine_color, spine_dark, epub_path, file_size_bytes,
          source_name, marginalia, kindle_status, reading_progress, edition_label, catalog_no
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        bookId, item.title, item.author || 'Unknown Author', String(item.year || ''),
        String(item.isbn || ''), Number(item.pages) || 320, shelfId, slotIndex,
        cachedCover, item.spineColor || spineColor, item.spineDark || spineDark,
        localEpubPath, fileSize, item.sourceName || 'Public Directory', '',
        localEpubPath ? 'ready' : 'none', item.year ? `${item.year} · Digital` : 'Digital EPUB',
        nextCatalogNo()
      );

      let finalStatus = localEpubPath ? 'ready' : 'cataloged';
      if (localEpubPath && autoKindle) {
        const bookRow = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId);
        await deliverBookToKindle(bookRow);
        db.prepare("UPDATE books SET kindle_status = 'sent' WHERE id = ?").run(bookId);
        finalStatus = 'sent_to_kindle';
      } else if (localEpubPath && settings.cwaIngestDir) {
        try {
          copyToCwaIngest(localEpubPath, `${item.title} - ${item.author || ''}`);
        } catch {
          // Optional ingest copy failure shouldn't fail acquisition
        }
      }

      db.prepare("UPDATE queue_jobs SET progress = 100, status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(finalStatus, jobId);
    } catch (err) {
      db.prepare("UPDATE queue_jobs SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ?")
        .run(err instanceof Error ? err.message : String(err), jobId);
    }
  })();

  return db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(jobId);
});

// ── Settings ──
app.get('/api/settings', async () => {
  const s = getSettingsMap();
  return { ...s, smtpPass: s.smtpPass ? '••••••••' : '' };
});

app.put('/api/settings', async (req) => {
  const body = { ...(req.body || {}) };
  if (body.smtpPass === '••••••••') delete body.smtpPass;
  const updated = setSettingsMap(body);
  return { ...updated, smtpPass: updated.smtpPass ? '••••••••' : '' };
});

// SPA fallback
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/')) {
    return reply.code(404).send({ error: 'API route not found' });
  }
  const indexHtml = fs.existsSync(path.join(DIST_DIR, 'index.html'))
    ? path.join(DIST_DIR, 'index.html')
    : path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(indexHtml)) {
    return reply.type('text/html').send(fs.readFileSync(indexHtml));
  }
  return reply.code(404).send('Run npm run build first');
});

app.listen({ port: PORT, host: HOST }).then(() => {
  console.log(`folio server listening at http://${HOST}:${PORT} (data: ${DATA_DIR})`);
});
