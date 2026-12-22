import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { pickSpineColors } from './db.mjs';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text'
});

const USER_AGENT = 'FolioLibrary/1.0 (Self-Hosted Personal Book Hub)';

function toArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function textOf(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') return String(val);
  if (typeof val === 'object' && '#text' in val) return String(val['#text']).trim();
  return '';
}

function buildAuthHeaders(dir) {
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/atom+xml, application/xml, application/json, text/xml, */*' };
  if (dir.username) {
    const token = Buffer.from(`${dir.username}:${dir.password || ''}`).toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  if (dir.api_key) {
    headers['X-Api-Key'] = dir.api_key;
  }
  return headers;
}

function resolveUrl(base, href) {
  if (!href) return '';
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

async function parseOpdsFeed(xmlText, baseUrl, dir) {
  const parsed = xmlParser.parse(xmlText);
  const feed = parsed.feed || parsed['atom:feed'];
  if (!feed) return [];
  const entries = toArray(feed.entry || feed['atom:entry']);

  return entries.slice(0, 16).map((entry, idx) => {
    const title = textOf(entry.title) || 'Untitled';
    const authors = toArray(entry.author).map((a) => textOf(a.name || a)).filter(Boolean);
    const author = authors.join(', ') || 'Unknown Author';
    const links = toArray(entry.link);

    const epubLink =
      links.find((l) => String(l['@_type'] || '').includes('epub+zip') && String(l['@_rel'] || '').includes('acquisition')) ||
      links.find((l) => String(l['@_type'] || '').includes('epub')) ||
      links.find((l) => String(l['@_href'] || '').toLowerCase().endsWith('.epub'));

    const coverLink =
      links.find((l) => String(l['@_rel'] || '').includes('image') && !String(l['@_rel'] || '').includes('thumbnail')) ||
      links.find((l) => String(l['@_rel'] || '').includes('thumbnail')) ||
      links.find((l) => String(l['@_type'] || '').startsWith('image/'));

    const yearMatch = String(entry.issued || entry.published || entry.updated || '').match(/\d{4}/);
    const { spineColor, spineDark } = pickSpineColors(title);

    return {
      id: `${dir.id}:${textOf(entry.id) || idx}`,
      title,
      author,
      year: yearMatch ? yearMatch[0] : '',
      isbn: '',
      pages: 320,
      coverUrl: coverLink ? resolveUrl(baseUrl, coverLink['@_href']) : '',
      downloadUrl: epubLink ? resolveUrl(baseUrl, epubLink['@_href']) : '',
      format: epubLink ? 'EPUB3' : 'Catalog',
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: textOf(entry.summary || entry.content).replace(/<[^>]+>/g, '').slice(0, 220)
    };
  });
}

function decodeHtmlEntities(str = '') {
  return str
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'");
}

async function searchStandardEbooks(dir, query) {
  const url = query
    ? `https://standardebooks.org/ebooks?query=${encodeURIComponent(query)}`
    : 'https://standardebooks.org/ebooks';
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const matches = [...html.matchAll(/<li[^>]*typeof="schema:Book"[^>]*about="([^"]+)"[\s\S]*?<\/li>/g)];

  return matches.slice(0, 12).map((m, idx) => {
    const aboutPath = m[1]; // e.g. /ebooks/mary-shelley/frankenstein
    const block = m[0];
    const titleMatch = block.match(/<p>\s*<a[^>]*property="schema:url"[^>]*>\s*<span[^>]*property="schema:name"[^>]*>([\s\S]*?)<\/span>/);
    const authorMatch = block.match(/class="author"[\s\S]*?<span[^>]*property="schema:name"[^>]*>([\s\S]*?)<\/span>/);
    const imgMatch = block.match(/<img[^>]*src="([^"]+)"/);
    const title = decodeHtmlEntities((titleMatch?.[1] || 'Untitled').replace(/<[^>]+>/g, '').trim());
    const author = decodeHtmlEntities((authorMatch?.[1] || 'Unknown Author').replace(/<[^>]+>/g, '').trim());
    const coverUrl = imgMatch?.[1] ? resolveUrl('https://standardebooks.org', imgMatch[1]) : '';
    const slug = aboutPath.replace(/^\/ebooks\//, '').replace(/\//g, '_');
    const downloadUrl = slug
      ? `https://standardebooks.org${aboutPath}/downloads/${slug}.epub?source=download`
      : '';
    const { spineColor, spineDark } = pickSpineColors(title);

    return {
      id: `${dir.id}:${aboutPath || idx}`,
      title,
      author,
      year: '',
      isbn: '',
      pages: 320,
      coverUrl,
      downloadUrl,
      format: 'EPUB3',
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: 'Curated public-domain edition with fine typography and clean Kindle formatting.'
    };
  });
}

async function searchGutenberg(dir, query) {
  const baseRaw = (dir.url || 'https://gutendex.com/books/').replace(/\/+$/, '');
  const base = `${baseRaw}/`;
  const url = query ? `${base}?search=${encodeURIComponent(query)}` : `${base}?sort=popular`;
  const res = await fetch(url, { headers: buildAuthHeaders(dir), signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const results = toArray(data.results).slice(0, 12);

  return results.map((item) => {
    const formats = item.formats || {};
    const epubUrl =
      formats['application/epub+zip'] ||
      Object.entries(formats).find(([k]) => k.includes('epub'))?.[1] ||
      '';
    const coverUrl = formats['image/jpeg'] || '';
    const author = toArray(item.authors)
      .map((a) => {
        const parts = String(a.name || '').split(',').map((s) => s.trim());
        return parts.length === 2 ? `${parts[1]} ${parts[0]}` : a.name;
      })
      .filter(Boolean)
      .join(', ') || 'Unknown Author';
    const { spineColor, spineDark } = pickSpineColors(item.title || '');
    return {
      id: `${dir.id}:${item.id}`,
      title: item.title || 'Untitled',
      author,
      year: item.authors?.[0]?.death_year ? String(item.authors[0].death_year) : '',
      isbn: '',
      pages: 320,
      coverUrl,
      downloadUrl: epubUrl,
      format: epubUrl ? 'EPUB3' : 'Text',
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: toArray(item.subjects).slice(0, 3).join(' · ')
    };
  });
}

async function searchOpenLibrary(dir, query) {
  const q = query || 'classic literature';
  const base = dir.url || 'https://openlibrary.org/search.json';
  const url = `${base}?q=${encodeURIComponent(q)}&limit=12&fields=key,title,author_name,first_publish_year,isbn,cover_i,number_of_pages_median,ia,ebook_access`;
  const res = await fetch(url, { headers: buildAuthHeaders(dir), signal: AbortSignal.timeout(8500) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  return toArray(data.docs).slice(0, 12).map((doc) => {
    const title = doc.title || 'Untitled';
    const author = toArray(doc.author_name).join(', ') || 'Unknown Author';
    const coverUrl = doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : '';
    const iaId = toArray(doc.ia)[0];
    const hasPublicEpub = iaId && doc.ebook_access === 'public';
    const downloadUrl = hasPublicEpub ? `https://archive.org/download/${encodeURIComponent(iaId)}/${encodeURIComponent(iaId)}.epub` : '';
    const { spineColor, spineDark } = pickSpineColors(title);
    return {
      id: `${dir.id}:${doc.key}`,
      title,
      author,
      year: doc.first_publish_year ? String(doc.first_publish_year) : '',
      isbn: toArray(doc.isbn)[0] || '',
      pages: Number(doc.number_of_pages_median) || 300,
      coverUrl,
      downloadUrl,
      format: hasPublicEpub ? 'EPUB (IA)' : 'Metadata',
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: hasPublicEpub ? 'Open-access Internet Archive EPUB available.' : 'Catalog record (add to shelf or route to Shelfmark/Readarr).'
    };
  });
}

async function searchCustomOpds(dir, query) {
  if (!dir.url) return [];
  let url = dir.url.trim();
  if (url.includes('{searchTerms}')) {
    url = url.replaceAll('{searchTerms}', encodeURIComponent(query || ''));
  } else if (query) {
    const sep = url.includes('?') ? '&' : '?';
    url = `${url}${sep}query=${encodeURIComponent(query)}`;
  }
  const res = await fetch(url, { headers: buildAuthHeaders(dir), signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const items = await parseOpdsFeed(text, dir.url, dir);
  if (!query || dir.url.includes('{searchTerms}')) return items;
  const q = query.toLowerCase();
  const matched = items.filter((b) => b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q));
  return matched.length > 0 ? matched : items.slice(0, 12);
}

function searchLocalFolder(dir, query) {
  const folder = dir.url;
  if (!folder || !fs.existsSync(folder)) return [];
  const q = (query || '').toLowerCase();
  const found = [];

  function walk(current, depth = 0) {
    if (depth > 3 || found.length >= 24) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (/\.(epub|pdf)$/i.test(ent.name)) {
        const clean = ent.name.replace(/\.(epub|pdf)$/i, '').replace(/[_-]+/g, ' ').trim();
        if (!q || clean.toLowerCase().includes(q)) {
          const stat = fs.statSync(full);
          const ext = path.extname(ent.name).slice(1).toUpperCase();
          const { spineColor, spineDark } = pickSpineColors(clean);
          found.push({
            id: `${dir.id}:${full}`,
            title: clean,
            author: path.basename(current) === path.basename(folder) ? 'Local File' : path.basename(current),
            year: new Date(stat.mtimeMs).getFullYear().toString(),
            isbn: '',
            pages: 300,
            coverUrl: '',
            downloadUrl: `local://${full}`,
            format: ext,
            sourceId: dir.id,
            sourceName: dir.name,
            sourceKind: dir.kind,
            spineColor,
            spineDark,
            summary: `${(stat.size / (1024 * 1024)).toFixed(2)} MB local file ready to import.`
          });
        }
      }
    }
  }
  walk(folder);
  return found;
}

async function searchShelfmark(dir, query) {
  if (!dir.url || !query) return [];
  const base = dir.url.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/search?query=${encodeURIComponent(query)}`, {
    headers: buildAuthHeaders(dir),
    signal: AbortSignal.timeout(9000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data) ? data : toArray(data.results || data.books);
  return list.slice(0, 12).map((item, idx) => {
    const title = item.title || 'Untitled';
    const { spineColor, spineDark } = pickSpineColors(title);
    return {
      id: `${dir.id}:${item.id || idx}`,
      title,
      author: item.author || 'Unknown Author',
      year: String(item.year || ''),
      isbn: String(item.isbn || ''),
      pages: 320,
      coverUrl: item.preview || item.cover || '',
      downloadUrl: item.id ? `shelfmark://${dir.id}/${encodeURIComponent(item.id)}` : '',
      format: String(item.format || 'EPUB').toUpperCase(),
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: [item.language, item.size, item.publisher].filter(Boolean).join(' · ')
    };
  });
}

async function searchReadarr(dir, query) {
  if (!dir.url || !query) return [];
  const base = dir.url.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/v1/book/lookup?term=${encodeURIComponent(query)}`, {
    headers: buildAuthHeaders(dir),
    signal: AbortSignal.timeout(9000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return toArray(data).slice(0, 12).map((item, idx) => {
    const title = item.title || 'Untitled';
    const cover = toArray(item.images).find((img) => img.coverType === 'cover')?.remoteUrl || '';
    const { spineColor, spineDark } = pickSpineColors(title);
    return {
      id: `${dir.id}:${item.foreignBookId || idx}`,
      title,
      author: item.authorTitle || item.author?.authorName || 'Unknown Author',
      year: item.releaseDate ? String(item.releaseDate).slice(0, 4) : '',
      isbn: item.editions?.[0]?.isbn13 || '',
      pages: item.pageCount || 320,
      coverUrl: cover,
      downloadUrl: item.foreignBookId ? `readarr://${dir.id}/${encodeURIComponent(item.foreignBookId)}` : '',
      format: 'Readarr',
      sourceId: dir.id,
      sourceName: dir.name,
      sourceKind: dir.kind,
      spineColor,
      spineDark,
      summary: (item.overview || 'Monitored & fetched via Readarr + Prowlarr.').slice(0, 200)
    };
  });
}

export async function searchDirectory(dir, query) {
  switch (dir.kind) {
    case 'standard_ebooks':
      return searchStandardEbooks(dir, query);
    case 'gutenberg':
      return searchGutenberg(dir, query);
    case 'openlibrary':
      return searchOpenLibrary(dir, query);
    case 'opds':
      return searchCustomOpds(dir, query);
    case 'local_folder':
      return searchLocalFolder(dir, query);
    case 'shelfmark':
      return searchShelfmark(dir, query);
    case 'readarr':
      return searchReadarr(dir, query);
    default:
      return [];
  }
}

export async function testDirectoryConnection(dir) {
  const start = Date.now();
  try {
    if (dir.kind === 'local_folder') {
      const exists = Boolean(dir.url && fs.existsSync(dir.url));
      return { ok: exists, latencyMs: Date.now() - start, message: exists ? 'Folder accessible' : 'Folder path not found on server' };
    }
    const items = await searchDirectory(dir, dir.kind === 'readarr' || dir.kind === 'shelfmark' ? 'dune' : 'gatsby');
    return {
      ok: true,
      latencyMs: Date.now() - start,
      count: items.length,
      message: `Connected (${items.length} sample results)`
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function lookupIsbn(rawIsbn) {
  const isbn = String(rawIsbn || '').replace(/[^0-9Xx]/g, '');
  if (!isbn) throw new Error('Invalid ISBN');
  const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${encodeURIComponent(isbn)}&jscmd=data&format=json`;
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`OpenLibrary HTTP ${res.status}`);
  const data = await res.json();
  const book = data[`ISBN:${isbn}`];
  if (!book) return null;
  const title = book.title || 'Untitled';
  const author = toArray(book.authors).map((a) => a.name).filter(Boolean).join(', ') || 'Unknown Author';
  const yearMatch = String(book.publish_date || '').match(/\d{4}/);
  const { spineColor, spineDark } = pickSpineColors(title);
  return {
    title,
    author,
    year: yearMatch ? yearMatch[0] : '',
    isbn,
    pages: Number(book.number_of_pages) || 300,
    coverUrl: book.cover?.large || book.cover?.medium || `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`,
    spineColor,
    spineDark
  };
}
