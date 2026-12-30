// Shared fixtures for the server tests. Each test file runs in its own process
// (node --test), points DATA_DIR at a throwaway folder before the server
// modules are imported, and never touches the real data/ folder.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

/** Creates a throwaway data folder and points the server at it. Call before importing server modules. */
export function useTempDataDir(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-test-'));
  for (const key of ['WATCH_DIR', 'CWA_INGEST_DIR', 'KINDLE_EMAIL', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
    'SHELFMARK_URL', 'READARR_URL', 'FOLIO_PASSWORD', 'FOLIO_USER', 'FOLIO_ALLOWED_ORIGINS', 'FOLIO_SEED_DEMO',
    'FOLIO_MODE', 'FOLIO_CLUBS_ENABLED', 'FOLIO_CLUBS_LOCAL_AUTH', 'FOLIO_CLUB_SECRET', 'FOLIO_APPLE_CLIENT_ID',
    'APPLE_CLIENT_ID', 'FOLIO_GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_ID', 'FOLIO_TRUST_PROXY']) {
    delete process.env[key];
  }
  process.env.DATA_DIR = dir;
  Object.assign(process.env, env);
  return dir;
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // The OS temp folder is cleaned up eventually.
  }
}

/** A real ZIP file holding the given [name, Buffer] entries, uncompressed. */
function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** A real, minimal ZIP whose first entry is the EPUB "mimetype" marker. It has no book inside. */
export function tinyEpub(extraText = 'folio test book') {
  return storedZip([
    ['mimetype', Buffer.from('application/epub+zip')],
    ['META-INF/container.xml', Buffer.from(`<?xml version="1.0"?><container><!-- ${extraText} --></container>`)]
  ]);
}

const xmlText = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/**
 * A small but complete EPUB 3: package, contents list, chapters and, when a
 * picture is given, a cover. Each chapter is { title, html }, where html is
 * the markup that follows the chapter heading. heading: false leaves the
 * heading out, for a page that holds only a picture.
 */
export function bookEpub({ title = 'A Test Book', author = 'Test Author', year = '', isbn = '', cover = null, chapters = [] } = {}) {
  const page = (body) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${xmlText(title)}</title></head><body>${body}</body></html>`;
  const names = chapters.map((_, i) => `chapter-${i + 1}.xhtml`);
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">${isbn ? `urn:isbn:${xmlText(isbn)}` : 'urn:uuid:00000000-0000-4000-8000-000000000000'}</dc:identifier>
    <dc:title>${xmlText(title)}</dc:title>
    <dc:creator>${xmlText(author)}</dc:creator>
    <dc:language>en</dc:language>
    ${year ? `<dc:date>${xmlText(year)}-01-01</dc:date>` : ''}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${cover ? '<item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>' : ''}
    ${names.map((name, i) => `<item id="c${i + 1}" href="${name}" media-type="application/xhtml+xml"/>`).join('')}
  </manifest>
  <spine>${names.map((_, i) => `<itemref idref="c${i + 1}"/>`).join('')}</spine>
</package>`;
  const nav = page(`<nav epub:type="toc"><ol>${chapters
    .map((chapter, i) => `<li><a href="${names[i]}">${xmlText(chapter.title)}</a></li>`)
    .join('')}</ol></nav>`);

  return storedZip([
    ['mimetype', Buffer.from('application/epub+zip')],
    ['META-INF/container.xml', Buffer.from('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')],
    ['OEBPS/content.opf', Buffer.from(opf)],
    ['OEBPS/nav.xhtml', Buffer.from(nav)],
    ...(cover ? [['OEBPS/cover.jpg', cover]] : []),
    ...chapters.map((chapter, i) => [`OEBPS/${names[i]}`, Buffer.from(page(`${chapter.heading === false ? '' : `<h2>${xmlText(chapter.title)}</h2>`}${chapter.html}`))])
  ]);
}

export function tinyPdf() {
  return Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
}

/** Starts with the JPEG magic bytes and is large enough not to be taken for a placeholder. */
export function tinyJpeg() {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]), Buffer.alloc(600, 0x11)]);
}

/** Builds a multipart/form-data body. parts: [{ name, value }] or [{ name, filename, content, type }]. */
export function multipart(parts) {
  const boundary = `----folioTest${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename !== undefined) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
        `Content-Type: ${part.type || 'application/octet-stream'}\r\n\r\n`
      ));
      chunks.push(Buffer.isBuffer(part.content) ? part.content : Buffer.from(String(part.content)));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}`));
    }
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/**
 * A local HTTP server standing in for a catalog. handler(req, res, url) answers;
 * every request is recorded in .requests as { method, path, headers }.
 */
export async function mockUpstream(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    Promise.resolve(handler(req, res, url)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}

/** A minimal SMTP server that accepts every message and keeps it in .messages. */
export async function fakeSmtp({ rejectData = false } = {}) {
  const messages = [];
  const server = net.createServer((socket) => {
    let inData = false;
    let buffer = '';
    let current = { from: '', to: [], data: '' };
    socket.write('220 folio-test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          if (rejectData) {
            socket.write('552 message rejected by test\r\n');
          } else {
            messages.push(current);
            socket.write('250 queued\r\n');
          }
          current = { from: '', to: [], data: '' };
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250-folio-test\r\n250 SIZE 104857600\r\n');
        else if (verb === 'MAIL') { current.from = line; socket.write('250 ok\r\n'); }
        else if (verb === 'RCPT') { current.to.push(line); socket.write('250 ok\r\n'); }
        else if (verb === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
        else if (verb === 'RSET') socket.write('250 ok\r\n');
        else if (verb === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    messages,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/** An OPDS acquisition feed with one entry per book: { id, title, author, epub, cover }. */
export function opdsFeed(books, { search } = {}) {
  const entries = books.map((b) => `
  <entry>
    <id>${b.id}</id>
    <title>${b.title}</title>
    <author><name>${b.author || 'Test Author'}</name></author>
    <dcterms:issued xmlns:dcterms="http://purl.org/dc/terms/">${b.year || '1901'}-01-01</dcterms:issued>
    <summary>${b.summary || 'A test entry.'}</summary>
    ${b.cover ? `<link rel="http://opds-spec.org/image" type="image/jpeg" href="${b.cover}"/>` : ''}
    ${b.epub ? `<link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="${b.epub}"/>` : ''}
    ${b.pdf ? `<link rel="http://opds-spec.org/acquisition" type="application/pdf" href="${b.pdf}"/>` : ''}
    ${b.nav ? `<link rel="subsection" type="application/atom+xml;profile=opds-catalog" href="${b.nav}"/>` : ''}
  </entry>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:test:catalog</id>
  <title>Test Catalog</title>
  ${search ? `<link rel="search" type="application/atom+xml" href="${search}"/>` : ''}
  ${entries}
</feed>`;
}

/** Waits until fn() returns something truthy, or fails after timeoutMs. */
export async function waitFor(fn, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Transpiles a TypeScript module under the repo root (and any relative TS imports)
 * into a throwaway folder and imports it as ESM, so `node --test` works identically
 * on Node 22.13+ without requiring native TS flags.
 */
export async function loadTsModule(relPath) {
  const { default: ts } = await import('typescript');
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-ts-'));
  const visited = new Set();

  const resolveInRepo = (absPath) => {
    const normalized = path.resolve(absPath);
    const rel = path.relative(repoRoot, normalized);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Refusing to load TS module outside repository root: ${absPath}`);
    }
    return { normalized, rel };
  };

  const compileOne = (absPath) => {
    const { normalized, rel } = resolveInRepo(absPath);
    if (visited.has(normalized)) return;
    visited.add(normalized);

    const source = fs.readFileSync(normalized, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      fileName: normalized,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        moduleResolution: ts.ModuleResolutionKind.Bundler
      }
    });

    const rewritten = outputText.replace(
      /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
      (_full, pre, spec, post) => {
        const cleanSpec = spec.replace(/\.(?:ts|tsx|mjs|js)$/, '');
        const candidateTs = path.resolve(path.dirname(normalized), `${cleanSpec}.ts`);
        if (fs.existsSync(candidateTs)) {
          compileOne(candidateTs);
          return `${pre}${cleanSpec}.mjs${post}`;
        }
        return `${pre}${spec}${post}`;
      }
    );

    const outPath = path.join(outRoot, rel.replace(/\.tsx?$/, '.mjs'));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rewritten, 'utf8');
  };

  try {
    const { normalized: entryAbs, rel: entryRel } = resolveInRepo(path.resolve(repoRoot, relPath));
    compileOne(entryAbs);
    const entryOut = path.join(outRoot, entryRel.replace(/\.tsx?$/, '.mjs'));
    return await import(pathToFileURL(entryOut).href);
  } finally {
    removeDir(outRoot);
  }
}
