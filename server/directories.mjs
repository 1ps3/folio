import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { COVER_CACHE_DIR, CWA_INGEST_DIR, DATA_DIR, EPUB_DIR, ROOT_DIR, WATCH_DIR, db, pickSpineColors } from './db.mjs';
import { UserError, errorMessage } from './errors.mjs';
import { cleanIsbn, normalizeScope, scoreSearchResult } from './fuzzy.mjs';
import { fetchJson, fetchText, isForbiddenLiteral, parseHttpUrl } from './net.mjs';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  // Keep "1984" and "007" as the strings they are.
  parseTagValue: false,
  parseAttributeValue: false,
  // <atom:entry>, <dc:creator> and <dcterms:issued> read as entry, creator, issued.
  removeNSPrefix: true
});

/** Kinds a person can add under Directories. The other kinds are built in. */
export const USER_DIRECTORY_KINDS = ['opds', 'local_folder', 'shelfmark', 'readarr'];
const BOOK_FILE = /\.(epub|pdf)$/i;
const RESULTS_PER_SOURCE = 12;
const SEARCH_TERMS = /\{searchTerms\??\}/;
const SEARCH_TERMS_ALL = /\{searchTerms\??\}/g;

function toArray(val) {
  if (val === undefined || val === null || val === '') return [];
  return Array.isArray(val) ? val : [val];
}

function textOf(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') return String(val);
  if (typeof val === 'object' && '#text' in val) return String(val['#text']).trim();
  return '';
}

function clip(text, max) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function hostnameOf(rawUrl) {
  try {
    return new URL(String(rawUrl).replace(SEARCH_TERMS_ALL, 'x')).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

export function originOf(rawUrl) {
  try {
    const origin = new URL(String(rawUrl).replace(SEARCH_TERMS_ALL, 'x')).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** Host names of the servers the user has added, which may live on the home network. */
export function allowedPrivateHosts() {
  const hosts = new Set();
  const rows = db
    .prepare("SELECT url FROM directories WHERE enabled = 1 AND built_in = 0 AND kind IN ('opds', 'shelfmark', 'readarr')")
    .all();
  for (const row of rows) {
    const host = hostnameOf(row.url);
    if (host) hosts.add(host);
  }
  return hosts;
}

/** Exact origins (scheme + host + port) of enabled user-added network directories. */
export function allowedPrivateOrigins() {
  const origins = new Set();
  const rows = db
    .prepare("SELECT url FROM directories WHERE enabled = 1 AND built_in = 0 AND kind IN ('opds', 'shelfmark', 'readarr')")
    .all();
  for (const row of rows) {
    const origin = originOf(row.url);
    if (origin) origins.add(origin);
  }
  return origins;
}

/** Network policy for links that came from outside: private addresses only on exact origins the user added. */
export function privateHostPolicy() {
  const origins = allowedPrivateOrigins();
  const hosts = allowedPrivateHosts();
  return (hostname, url) => (url ? origins.has(url.origin) : hosts.has(hostname));
}

export function findDirectory(id) {
  return id ? db.prepare('SELECT * FROM directories WHERE id = ?').get(id) : undefined;
}

export function buildAuthHeaders(dir) {
  const headers = {};
  if (dir.username) {
    const token = Buffer.from(`${dir.username}:${dir.password || ''}`).toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  if (dir.api_key) {
    headers['X-Api-Key'] = dir.api_key;
  }
  return headers;
}

/**
 * Request options for a fetch made on behalf of a directory. Its own exact
 * origin (scheme, host and port) may live on the home network, and its
 * credentials go to that exact origin and nowhere else. A directory cannot
 * pivot into other directories' private origins or arbitrary ports on its host.
 */
export function directoryFetchOptions(dir, extra = {}) {
  const ownHost = hostnameOf(dir.url);
  const ownOrigin = originOf(dir.url);
  const credentials = dir.built_in ? {} : buildAuthHeaders(dir);
  return {
    ...extra,
    allowPrivateHost: (hostname, url) => Boolean(ownOrigin) && (url ? url.origin === ownOrigin : hostname === ownHost),
    authHeaders: (url) => (ownOrigin && url.origin === ownOrigin ? credentials : {})
  };
}

function isSameOrInside(root, candidate) {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  if (normRoot === normCandidate) return true;
  return isInsideRoot(normRoot, normCandidate);
}

/** Resolves symlinks on the target or its nearest existing ancestor so policy checks survive canonicalization. */
function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  let cur = resolved;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const POSIX_SENSITIVE_ROOTS = ['/etc', '/proc', '/sys', '/dev', '/root', '/bin', '/sbin', '/usr', '/lib', '/lib64', '/boot', '/run', '/var/run'];

/** Complete set of protected internal & system directory roots (both lexical and canonical), computed once per operation. */
function protectedRootsSnapshot() {
  const raw = [
    EPUB_DIR,
    COVER_CACHE_DIR,
    path.join(ROOT_DIR, 'server'),
    path.join(ROOT_DIR, 'dist'),
    path.join(ROOT_DIR, 'src'),
    path.join(ROOT_DIR, 'sw'),
    path.join(ROOT_DIR, 'node_modules')
  ];
  if (process.platform !== 'win32') {
    raw.push(...POSIX_SENSITIVE_ROOTS);
  } else {
    const winRoot = process.env.SystemRoot || 'C:\\Windows';
    raw.push(...[winRoot, 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean).map((p) => path.resolve(p)));
  }
  const out = [];
  const seen = new Set();
  for (const dir of raw) {
    for (const variant of [dir, canonicalizePath(dir)]) {
      const key = process.platform === 'win32' ? variant.toLowerCase() : variant;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(variant);
      }
    }
  }
  return out;
}

function isProtectedPath(candidate, protectedRoots) {
  return protectedRoots.some((dir) => isSameOrInside(dir, candidate));
}

function checkPathPolicy(candidate, purpose, label) {
  if (path.dirname(candidate) === candidate) {
    throw new UserError(`${label} cannot be the filesystem root.`, 400);
  }

  const protectedRoots = protectedRootsSnapshot();
  if (isProtectedPath(candidate, protectedRoots)) {
    throw new UserError(`${label} cannot point inside Folio's own application, storage, or system folders.`, 400);
  }

  const dataRoots = [DATA_DIR, canonicalizePath(DATA_DIR)];
  const sameAsData = dataRoots.some((d) =>
    process.platform === 'win32' ? candidate.toLowerCase() === d.toLowerCase() : candidate === d
  );
  if (sameAsData) {
    throw new UserError(`${label} must be its own subfolder rather than Folio's main data folder.`, 400);
  }

  const allowEnv = String(process.env.FOLIO_ALLOWED_PATHS || '').trim();
  if (allowEnv) {
    const allowedRoots = allowEnv
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry && path.isAbsolute(entry))
      .flatMap((entry) => [path.resolve(entry), canonicalizePath(entry)]);
    allowedRoots.push(WATCH_DIR, canonicalizePath(WATCH_DIR), CWA_INGEST_DIR, canonicalizePath(CWA_INGEST_DIR));
    if (!allowedRoots.some((root) => isSameOrInside(root, candidate))) {
      throw new UserError(`${label} is outside the directories allowed by FOLIO_ALLOWED_PATHS.`, 400);
    }
  }
}

/**
 * Validates a server folder path supplied over the API (local_folder or cwaIngestDir).
 * Checks both lexical and canonical (realpath) paths against filesystem roots,
 * system directories, Folio's internal code/storage folders, and FOLIO_ALLOWED_PATHS.
 */
export function validateServerDirPath(rawPath, purpose = 'local_folder') {
  const value = String(rawPath ?? '').trim();
  const label = purpose === 'cwa_ingest' ? 'The ingest folder' : 'The folder';
  if (!value || value.length > 2000 || value.includes('\0') || !path.isAbsolute(value)) {
    throw new UserError(
      purpose === 'cwa_ingest'
        ? 'The ingest folder must be a full path on the server.'
        : 'Enter the full path of a folder on the server, for example /watch.',
      400
    );
  }
  const resolved = path.resolve(value);
  const canonical = canonicalizePath(resolved);
  checkPathPolicy(resolved, purpose, label);
  if (canonical !== resolved) checkPathPolicy(canonical, purpose, label);
  return resolved;
}

/** Throws a UserError unless the URL (or folder path) suits the directory kind. */
export function validateDirectoryLocation(kind, rawUrl) {
  const value = String(rawUrl ?? '').trim();
  if (!value) throw new UserError('A URL or folder path is required.', 400);
  if (value.length > 2000) throw new UserError('That URL is too long.', 400);

  if (kind === 'local_folder') {
    return validateServerDirPath(value, 'local_folder');
  }

  if (kind !== 'opds' && SEARCH_TERMS.test(value)) {
    throw new UserError('Search placeholders are only supported for OPDS directories.', 400);
  }

  let typed;
  let probe;
  try {
    typed = new URL(value.replace(SEARCH_TERMS_ALL, 'folio-a'));
    probe = new URL(value.replace(SEARCH_TERMS_ALL, 'folio-b'));
  } catch {
    throw new UserError('That is not a valid URL.', 400);
  }
  if (typed.protocol !== probe.protocol || typed.host !== probe.host) {
    throw new UserError('Put {searchTerms} in the URL path or query string, not the host name.', 400);
  }
  if (typed.username || typed.password) {
    throw new UserError('Put the username and password in their own fields rather than in the URL.', 400);
  }
  const url = parseHttpUrl(typed);
  if (isForbiddenLiteral(url, true)) {
    throw new UserError('That address is reserved and cannot be used as a directory.', 400);
  }
  return value;
}

function resolveUrl(base, href) {
  if (!href) return '';
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

/** "en" out of "en", "en-GB" or ["en"]; '' for anything that is not a language tag. */
function languageCode(value) {
  const tag = textOf(toArray(value)[0]).toLowerCase();
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(tag) ? tag.split('-')[0] : '';
}

function result(dir, fields) {
  const title = clip(fields.title || 'Untitled', 300);
  const { spineColor, spineDark } = pickSpineColors(title);
  return {
    id: `${dir.id}:${fields.key}`,
    title,
    author: clip(fields.author || 'Unknown Author', 200),
    year: clip(fields.year || '', 12),
    isbn: clip(fields.isbn || '', 20),
    pages: Number.isFinite(Number(fields.pages)) && Number(fields.pages) > 0 ? Math.round(Number(fields.pages)) : 320,
    coverUrl: fields.coverUrl || '',
    downloadUrl: fields.downloadUrl || '',
    format: fields.format || 'EPUB3',
    sourceId: dir.id,
    sourceName: dir.name,
    sourceKind: dir.kind,
    spineColor,
    spineDark,
    // summary says what the book is about, note says something about this copy of it.
    summary: clip(fields.summary || '', 1200),
    note: clip(fields.note || '', 160),
    language: languageCode(fields.language)
  };
}

// ── Standard Ebooks ──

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
  const { text: html } = await fetchText(url, {
    headers: { Accept: 'text/html,application/xhtml+xml' },
    timeoutMs: 10000
  });
  const matches = [...html.matchAll(/<li[^>]*typeof="schema:Book"[^>]*about="([^"]+)"[\s\S]*?<\/li>/g)];

  return matches
    .filter((m) => /^\/ebooks\/[a-z0-9_/-]+$/.test(m[1]))
    .slice(0, RESULTS_PER_SOURCE)
    .map((m) => {
      const aboutPath = m[1]; // e.g. /ebooks/mary-shelley/frankenstein
      const block = m[0];
      const titleMatch = block.match(/<p>\s*<a[^>]*property="schema:url"[^>]*>\s*<span[^>]*property="schema:name"[^>]*>([\s\S]*?)<\/span>/);
      const authorMatch = block.match(/class="author"[\s\S]*?<span[^>]*property="schema:name"[^>]*>([\s\S]*?)<\/span>/);
      const imgMatch = block.match(/<img[^>]*src="([^"]+)"/);
      const slug = aboutPath.replace(/^\/ebooks\//, '').replace(/\//g, '_');
      return result(dir, {
        key: aboutPath,
        title: decodeHtmlEntities((titleMatch?.[1] || 'Untitled').replace(/<[^<>]+>/g, '')),
        author: decodeHtmlEntities((authorMatch?.[1] || 'Unknown Author').replace(/<[^<>]+>/g, '')),
        coverUrl: imgMatch?.[1] ? resolveUrl('https://standardebooks.org', decodeHtmlEntities(imgMatch[1])) : '',
        // This address answers with a short "your download has started" page that
        // forwards to the file; the downloader follows that hop (see acquire.mjs).
        downloadUrl: `https://standardebooks.org${aboutPath}/downloads/${slug}.epub`,
        format: 'EPUB3',
        language: 'en',
        note: 'Carefully edited and typeset'
      });
    });
}

// ── Project Gutenberg (Gutendex) ──

async function searchGutenberg(dir, query) {
  const base = `${(dir.url || 'https://gutendex.com/books/').replace(/\/+$/, '')}/`;
  const url = query ? `${base}?search=${encodeURIComponent(query)}` : `${base}?sort=popular`;
  const { json: data } = await fetchJson(url, { timeoutMs: 12000 });

  return toArray(data?.results)
    .slice(0, RESULTS_PER_SOURCE)
    .map((item) => {
      const formats = item.formats || {};
      const epubUrl =
        formats['application/epub+zip'] ||
        Object.entries(formats).find(([k]) => k.includes('epub'))?.[1] ||
        '';
      const author = toArray(item.authors)
        .map((a) => {
          const parts = String(a?.name || '').split(',').map((s) => s.trim());
          return parts.length === 2 ? `${parts[1]} ${parts[0]}` : a?.name;
        })
        .filter(Boolean)
        .join(', ');
      return result(dir, {
        key: item.id,
        title: item.title,
        author,
        // Gutendex has no publication date; the old code showed the author's death year here.
        year: '',
        coverUrl: resolveUrl(base, formats['image/jpeg']),
        downloadUrl: resolveUrl(base, epubUrl),
        format: epubUrl ? 'EPUB3' : 'Text',
        language: item.languages,
        summary:
          textOf(toArray(item.summaries)[0]).replace(/\s*\(This is an automatically generated summary\.\)\s*$/i, '') ||
          toArray(item.subjects).slice(0, 4).join(' · ')
      });
    });
}

// ── OpenLibrary / Internet Archive ──

async function searchOpenLibrary(dir, query, scope = 'all') {
  const base = dir.url || 'https://openlibrary.org/search.json';
  const fields = 'key,title,author_name,first_publish_year,isbn,cover_i,number_of_pages_median,ia,ebook_access';
  let param;
  if (!query) {
    param = `q=${encodeURIComponent('classic literature')}`;
  } else if (scope === 'author') {
    param = `author=${encodeURIComponent(query)}`;
  } else if (scope === 'title') {
    param = `title=${encodeURIComponent(query)}`;
  } else if (scope === 'isbn') {
    param = `isbn=${encodeURIComponent(cleanIsbn(query) || query)}`;
  } else {
    param = `q=${encodeURIComponent(query)}`;
  }
  const url = `${base}?${param}&limit=${RESULTS_PER_SOURCE}&fields=${fields}`;
  const { json: data } = await fetchJson(url, { timeoutMs: 8500 });

  return toArray(data?.docs)
    .slice(0, RESULTS_PER_SOURCE)
    .map((doc) => {
      const iaId = toArray(doc.ia)[0];
      const hasPublicEpub = Boolean(iaId) && doc.ebook_access === 'public';
      return result(dir, {
        key: doc.key,
        title: doc.title,
        author: toArray(doc.author_name).join(', '),
        year: doc.first_publish_year ? String(doc.first_publish_year) : '',
        isbn: toArray(doc.isbn)[0] || '',
        pages: Number(doc.number_of_pages_median) || 300,
        coverUrl: doc.cover_i ? `https://covers.openlibrary.org/b/id/${encodeURIComponent(doc.cover_i)}-L.jpg` : '',
        downloadUrl: hasPublicEpub
          ? `https://archive.org/download/${encodeURIComponent(iaId)}/${encodeURIComponent(iaId)}.epub`
          : '',
        format: hasPublicEpub ? 'EPUB (IA)' : 'Metadata',
        note: hasPublicEpub ? 'Made from a scan, so expect some misread words' : 'No file, only a catalog record'
      });
    });
}

const descriptions = new Map(); // OpenLibrary work -> its description, '' when it has none
const DESCRIPTIONS_MAX = 300;

/** What OpenLibrary says a work is about. work is its key there, like /works/OL893414W. */
export async function describeWork(work) {
  if (!/^\/works\/OL\d{1,12}W$/.test(work)) throw new UserError('That is not an OpenLibrary work.', 400);
  if (!descriptions.has(work)) {
    const { json } = await fetchJson(`https://openlibrary.org${work}.json`, { timeoutMs: 8000 });
    const text = textOf(json?.description?.value ?? json?.description)
      .slice(0, 16000)
      // Sources and links to other editions follow a rule of dashes.
      .split(/\n\s*-{5,}/)[0]
      .replace(/\(\[source\]\[\d+\]\)|\[([^\]]+)\](?:\([^)]*\)|\[\d+\])/gi, '$1')
      .replace(/[*_]{1,3}(\S[^*_]*)[*_]{1,3}/g, '$1');
    descriptions.set(work, clip(text, 1200));
    if (descriptions.size > DESCRIPTIONS_MAX) descriptions.delete(descriptions.keys().next().value);
  }
  return descriptions.get(work);
}

// ── Custom OPDS / Atom catalogs ──

const OPDS_ACQUISITION = 'http://opds-spec.org/acquisition';
// Links that lead to a shop, a loan or an excerpt rather than to the book itself.
const NOT_A_DOWNLOAD = /\/acquisition\/(buy|borrow|subscribe|sample)\b/;

function linksOf(node) {
  return toArray(node?.link).filter((l) => l && typeof l === 'object');
}

const rel = (link) => String(link['@_rel'] || '').toLowerCase();
const type = (link) => String(link['@_type'] || '').toLowerCase();
const href = (link) => String(link['@_href'] || '');

function pickAcquisition(links) {
  const direct = links.filter((l) => href(l) && !NOT_A_DOWNLOAD.test(rel(l)));
  const isAcquisition = (l) => rel(l).startsWith(OPDS_ACQUISITION);
  const epub =
    direct.find((l) => type(l).includes('epub+zip') && isAcquisition(l)) ||
    direct.find((l) => type(l).includes('epub')) ||
    direct.find((l) => /\.epub($|[?#])/i.test(href(l)));
  if (epub) return { link: epub, format: 'EPUB3' };
  const pdf =
    direct.find((l) => type(l) === 'application/pdf' && isAcquisition(l)) ||
    direct.find((l) => isAcquisition(l) && /\.pdf($|[?#])/i.test(href(l)));
  if (pdf) return { link: pdf, format: 'PDF' };
  return null;
}

function pickCover(links) {
  return (
    links.find((l) => rel(l).includes('image') && !rel(l).includes('thumbnail')) ||
    links.find((l) => rel(l).includes('cover')) ||
    links.find((l) => rel(l).includes('thumbnail')) ||
    links.find((l) => type(l).startsWith('image/'))
  );
}

function parseFeed(xmlText) {
  let parsed;
  try {
    parsed = xmlParser.parse(xmlText);
  } catch {
    throw new Error('The catalog did not return a readable OPDS feed');
  }
  const feed = parsed?.feed;
  if (!feed || typeof feed !== 'object') throw new Error('The catalog did not return an OPDS (Atom) feed');
  return feed;
}

/** Only entries that carry a downloadable book. Shelves and menus of a catalog are left out. */
function bookEntries(feed, baseUrl, dir) {
  const items = [];
  toArray(feed.entry).forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const links = linksOf(entry);
    const acquisition = pickAcquisition(links);
    if (!acquisition) return;
    const downloadUrl = resolveUrl(baseUrl, href(acquisition.link));
    if (!downloadUrl) return;
    const cover = pickCover(links);
    const authors = toArray(entry.author).map((a) => textOf(a?.name ?? a)).filter(Boolean);
    const yearMatch = String(textOf(entry.issued) || textOf(entry.published) || '').match(/\d{4}/);
    items.push(
      result(dir, {
        key: textOf(entry.id) || idx,
        title: textOf(entry.title),
        author: authors.join(', ') || textOf(entry.creator),
        year: yearMatch ? yearMatch[0] : '',
        coverUrl: cover ? resolveUrl(baseUrl, href(cover)) : '',
        downloadUrl,
        format: acquisition.format,
        language: entry.language,
        summary: textOf(entry.summary || entry.content).slice(0, 16000).replace(/<[^<>]+>/g, ' ')
      })
    );
  });
  return items.slice(0, 16);
}

function fillSearchTemplate(template, query) {
  return template
    .replace(SEARCH_TERMS_ALL, () => encodeURIComponent(query))
    .replace(/\{startPage\??\}/g, '1')
    .replace(/\{startIndex\??\}/g, '0')
    .replace(/\{count\??\}/g, String(RESULTS_PER_SOURCE))
    .replace(/\{[^{}]*\}/g, '');
}

const searchTemplates = new Map(); // "dirId|url" -> { at, template }
const TEMPLATE_TTL_MS = 60 * 60 * 1000;

/** Resolves a search template against its feed while keeping the {placeholders} intact. */
function resolveTemplate(template, base) {
  try {
    const url = new URL(String(template).replaceAll('{', '%7B').replaceAll('}', '%7D'), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString().replaceAll('%7B', '{').replaceAll('%7D', '}');
  } catch {
    return '';
  }
}

/** Finds the catalog's own search address, as advertised by its root feed. */
async function discoverSearchTemplate(dir, feed, baseUrl) {
  const searchLinks = linksOf(feed).filter((l) => rel(l) === 'search' && href(l));

  const atom = searchLinks.find((l) => type(l).includes('atom+xml') && SEARCH_TERMS.test(href(l)));
  if (atom) return resolveTemplate(href(atom), baseUrl);

  const description = searchLinks.find((l) => type(l).includes('opensearchdescription'));
  const osdUrl = description ? resolveUrl(baseUrl, href(description)) : '';
  if (!osdUrl) return '';

  const { text } = await fetchText(osdUrl, directoryFetchOptions(dir, { timeoutMs: 9000 }));
  let parsed;
  try {
    parsed = xmlParser.parse(text);
  } catch {
    return '';
  }
  const urls = toArray(parsed?.OpenSearchDescription?.Url).filter(
    (u) => u && typeof u === 'object' && SEARCH_TERMS.test(String(u['@_template'] || ''))
  );
  const best = urls.find((u) => String(u['@_type'] || '').includes('atom+xml')) || urls[0];
  return best ? resolveTemplate(best['@_template'], osdUrl) : '';
}

/** A browsable shelf to show before anyone has searched: new or popular titles. */
function pickBrowseLink(feed) {
  const feedLinks = linksOf(feed);
  const byRel = (pattern) => feedLinks.find((l) => pattern.test(rel(l)) && href(l));
  const preferred = byRel(/opds-spec\.org\/sort\/new/) || byRel(/opds-spec\.org\/sort\/popular/) || byRel(/opds-spec\.org\/featured/);
  if (preferred) return href(preferred);

  const entries = toArray(feed.entry).filter((e) => e && typeof e === 'object');
  const byTitle = (pattern) => entries.find((e) => pattern.test(textOf(e.title)));
  const entry = byTitle(/\b(new|recent|latest)/i) || byTitle(/\b(popular|hot|top)\b/i);
  const link = entry && linksOf(entry).find((l) => href(l) && (type(l).includes('atom+xml') || !type(l)));
  return link ? href(link) : '';
}

async function fetchFeed(dir, url) {
  const response = await fetchText(url, directoryFetchOptions(dir, {
    headers: { Accept: 'application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5' },
    timeoutMs: 9000
  }));
  return { feed: parseFeed(response.text), url: response.url };
}

async function searchCustomOpds(dir, query, scope = 'all') {
  const configured = (dir.url || '').trim();
  if (!configured) return [];

  // The directory URL is itself a search address.
  if (SEARCH_TERMS.test(configured)) {
    const { feed, url } = await fetchFeed(dir, fillSearchTemplate(configured, query || ''));
    return bookEntries(feed, url, dir);
  }

  const root = await fetchFeed(dir, configured);
  const rootBooks = bookEntries(root.feed, root.url, dir);

  if (!query) {
    if (rootBooks.length > 0) return rootBooks;
    const browse = resolveUrl(root.url, pickBrowseLink(root.feed));
    if (!browse) return [];
    const shelf = await fetchFeed(dir, browse);
    return bookEntries(shelf.feed, shelf.url, dir);
  }

  const cacheKey = `${dir.id}|${configured}`;
  let template = '';
  const cached = searchTemplates.get(cacheKey);
  if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) {
    template = cached.template;
  } else {
    template = await discoverSearchTemplate(dir, root.feed, root.url);
    searchTemplates.set(cacheKey, { at: Date.now(), template });
  }

  if (template) {
    const found = await fetchFeed(dir, fillSearchTemplate(template, query));
    return bookEntries(found.feed, found.url, dir);
  }

  // A flat catalog with no search of its own: fuzzy-match its entries locally.
  return rootBooks
    .map((b, idx) => ({ item: b, score: scoreSearchResult(b, query, scope).score, idx }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map(({ item }) => item);
}

// ── Local folders ──

function isInsideRoot(root, candidate) {
  const inside = path.relative(root, candidate);
  return Boolean(inside) && inside !== '..' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
}

const MAX_LOCAL_ENTRIES = 25000;
const MAX_LOCAL_DIRS = 2000;

function searchLocalFolder(dir, query, scope = 'all') {
  const folder = dir.url;
  if (!folder || !fs.existsSync(folder)) return [];
  let realRoot;
  try {
    if (!dir.built_in) validateServerDirPath(folder, 'local_folder');
    realRoot = fs.realpathSync(folder);
    if (!dir.built_in) validateServerDirPath(realRoot, 'local_folder');
    if (!fs.statSync(realRoot).isDirectory()) return [];
  } catch {
    return [];
  }
  const protectedRoots = protectedRootsSnapshot();
  const q = String(query || '').trim();
  const scored = [];
  let visitedEntries = 0;
  let visitedDirs = 0;

  function walk(current, depth = 0) {
    if (depth > 3 || (!q && scored.length >= 24) || visitedDirs >= MAX_LOCAL_DIRS || visitedEntries >= MAX_LOCAL_ENTRIES) return;
    visitedDirs += 1;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if ((!q && scored.length >= 24) || visitedEntries >= MAX_LOCAL_ENTRIES) return;
      visitedEntries += 1;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        if (visitedDirs < MAX_LOCAL_DIRS && depth < 3 && !isProtectedPath(full, protectedRoots)) {
          walk(full, depth + 1);
        }
        continue;
      }
      if (!BOOK_FILE.test(ent.name)) continue;
      const clean = ent.name.replace(BOOK_FILE, '').replace(/[_-]+/g, ' ').trim();
      const authorLabel = current === folder ? 'Local File' : path.basename(current);
      const match = q ? scoreSearchResult({ title: clean, author: authorLabel, year: '', isbn: '' }, q, scope) : { score: 1, exact: true };
      if (match.score <= 0) continue;
      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        if (!isInsideRoot(realRoot, realFull) || isProtectedPath(realFull, protectedRoots) || !BOOK_FILE.test(realFull)) continue;
        stat = fs.statSync(realFull);
      } catch {
        continue; // unreadable file or dangling link
      }
      if (!stat.isFile()) continue;
      const relative = path.relative(folder, full).split(path.sep).join('/');
      scored.push({
        score: match.score,
        idx: scored.length,
        item: result(dir, {
          key: relative,
          title: clean,
          author: authorLabel,
          pages: 300,
          downloadUrl: `local://${encodeURIComponent(dir.id)}/${encodeURIComponent(relative)}`,
          format: path.extname(ent.name).slice(1).toUpperCase(),
          note: 'Already on your server'
        })
      });
    }
  }
  walk(folder);
  if (q) scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.slice(0, 24).map(({ item }) => item);
}

/**
 * Turns a local://<directory id>/<relative path> reference from a search result
 * back into a file path, refusing anything outside that directory's folder.
 */
export function resolveLocalFile(localUrl) {
  const match = /^local:\/\/([^/]+)\/(.+)$/.exec(String(localUrl || ''));
  if (!match) throw new UserError('That local file reference is not valid. Search again and retry.', 400);
  let dirId;
  let relative;
  try {
    dirId = decodeURIComponent(match[1]);
    relative = decodeURIComponent(match[2]);
  } catch {
    throw new UserError('That local file reference is not valid. Search again and retry.', 400);
  }
  const dir = db.prepare("SELECT * FROM directories WHERE id = ? AND kind = 'local_folder'").get(dirId);
  if (!dir || !dir.enabled) throw new UserError('That local folder is no longer an enabled directory.', 400);

  if (!dir.built_in) validateServerDirPath(dir.url, 'local_folder');
  const root = path.resolve(dir.url);
  const target = path.resolve(root, relative);
  if (!isInsideRoot(root, target)) {
    throw new UserError('That file is outside the shared folder.', 400);
  }
  if (!BOOK_FILE.test(target)) throw new UserError('Only .epub and .pdf files can be imported.', 400);
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(root);
    realTarget = fs.realpathSync(target);
  } catch {
    throw new UserError('That file is no longer in the folder.', 404);
  }
  if (!dir.built_in) validateServerDirPath(realRoot, 'local_folder');
  const protectedRoots = protectedRootsSnapshot();
  if (!isInsideRoot(realRoot, realTarget) || isProtectedPath(realTarget, protectedRoots)) {
    throw new UserError('That file is outside the shared folder.', 400);
  }
  if (!BOOK_FILE.test(realTarget)) throw new UserError('Only .epub and .pdf files can be imported.', 400);
  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    throw new UserError('That file is no longer in the folder.', 404);
  }
  if (!stat.isFile()) throw new UserError('That file is no longer in the folder.', 404);
  return realTarget;
}

// ── Shelfmark / Readarr (search only) ──

async function searchShelfmark(dir, query) {
  if (!dir.url || !query) return [];
  const base = dir.url.replace(/\/+$/, '');
  const url = `${base}/api/search?query=${encodeURIComponent(query)}`;
  const { json: data } = await fetchJson(url, directoryFetchOptions(dir, { timeoutMs: 9000 }));
  const list = Array.isArray(data) ? data : toArray(data?.results || data?.books);
  return list.slice(0, RESULTS_PER_SOURCE).map((item, idx) =>
    result(dir, {
      key: item.id || idx,
      title: item.title,
      author: item.author,
      year: String(item.year || ''),
      isbn: String(item.isbn || ''),
      coverUrl: resolveUrl(base, item.preview || item.cover),
      downloadUrl: item.id ? `shelfmark://${dir.id}/${encodeURIComponent(item.id)}` : '',
      format: String(item.format || 'EPUB').toUpperCase().slice(0, 12),
      note: [item.language, item.size, item.publisher].filter(Boolean).join(' · ')
    })
  );
}

async function searchReadarr(dir, query) {
  if (!dir.url || !query) return [];
  const base = dir.url.replace(/\/+$/, '');
  const url = `${base}/api/v1/book/lookup?term=${encodeURIComponent(query)}`;
  const { json: data } = await fetchJson(url, directoryFetchOptions(dir, { timeoutMs: 9000 }));
  return toArray(data).slice(0, RESULTS_PER_SOURCE).map((item, idx) =>
    result(dir, {
      key: item.foreignBookId || idx,
      title: item.title,
      author: item.authorTitle || item.author?.authorName,
      year: item.releaseDate ? String(item.releaseDate).slice(0, 4) : '',
      isbn: item.editions?.[0]?.isbn13 || '',
      pages: item.pageCount || 320,
      coverUrl: resolveUrl(base, toArray(item.images).find((img) => img?.coverType === 'cover')?.remoteUrl),
      downloadUrl: item.foreignBookId ? `readarr://${dir.id}/${encodeURIComponent(item.foreignBookId)}` : '',
      format: 'Readarr',
      summary: item.overview,
      note: 'Fetched through Readarr'
    })
  );
}

// ── Artwork offered by searches ──

// The page asks Folio for a search result's cover instead of asking the catalog
// (see fetchOfferedCover in acquire.mjs). Only the links listed here are
// fetched, so that route cannot be made to fetch an address of someone's choosing.
const OFFERED_COVERS_MAX = 2000;
const offeredCovers = new Map(); // cover link -> id of the directory whose search returned it

function offerCovers(items) {
  for (const item of items) {
    if (!/^https?:\/\//i.test(item.coverUrl)) continue;
    // Setting a link again moves it to the young end, so the oldest are dropped first.
    offeredCovers.delete(item.coverUrl);
    offeredCovers.set(item.coverUrl, item.sourceId);
  }
  while (offeredCovers.size > OFFERED_COVERS_MAX) {
    offeredCovers.delete(offeredCovers.keys().next().value);
  }
  return items;
}

/** The id of the directory whose search returned this cover link, or undefined when none did. */
export function coverSource(coverUrl) {
  return offeredCovers.get(coverUrl);
}

// ── Dispatch, with a short cache for the public catalogs ──

const CACHEABLE_KINDS = new Set(['standard_ebooks', 'gutenberg', 'openlibrary', 'opds']);
const SEARCH_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;
const searchCache = new Map();

/** Called whenever the directories change: what was found, and offered, under the old set no longer stands. */
export function clearSearchCache() {
  searchCache.clear();
  searchTemplates.clear();
  offeredCovers.clear();
}

/**
 * Narrows single-query upstream catalogs when the user asked for a specific field
 * (author, title, or ISBN), preserving fuzzy matches and order by relevance.
 */
function applyScopeFilter(items, query, scope, kind) {
  if (!query || scope === 'all' || kind === 'local_folder' || kind === 'openlibrary') return items;
  if (scope === 'isbn') {
    const hasIsbnMetadata = items.some((item) => Boolean(item.isbn));
    if (!hasIsbnMetadata) return items;
  }
  return items
    .map((item, idx) => ({ item, score: scoreSearchResult(item, query, scope).score, idx }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map(({ item }) => item);
}

async function runSearch(dir, query, scope = 'all') {
  const upstreamQuery = scope === 'isbn' ? (cleanIsbn(query) || query) : query;
  let items;
  switch (dir.kind) {
    case 'standard_ebooks':
      items = await searchStandardEbooks(dir, upstreamQuery);
      break;
    case 'gutenberg':
      items = await searchGutenberg(dir, upstreamQuery);
      break;
    case 'openlibrary':
      items = await searchOpenLibrary(dir, query, scope);
      break;
    case 'opds':
      items = await searchCustomOpds(dir, upstreamQuery, scope);
      break;
    case 'local_folder':
      items = searchLocalFolder(dir, query, scope);
      break;
    case 'shelfmark':
      items = await searchShelfmark(dir, upstreamQuery);
      break;
    case 'readarr':
      items = await searchReadarr(dir, upstreamQuery);
      break;
    default:
      items = [];
  }
  return applyScopeFilter(items, query, scope, dir.kind);
}

/**
 * Searches one directory. Repeating a search of a public catalog within ten
 * minutes is answered from memory rather than by asking that site again.
 */
export async function searchDirectory(dir, query, { fresh = false, scope = 'all' } = {}) {
  const q = String(query || '').trim();
  const normScope = normalizeScope(scope);
  if (!CACHEABLE_KINDS.has(dir.kind)) return offerCovers(await runSearch(dir, q, normScope));

  const key = `${dir.id}|${dir.url}|${dir.username}|${normScope}|${q.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < SEARCH_TTL_MS) return offerCovers(hit.items);

  const items = await runSearch(dir, q, normScope);
  searchCache.delete(key);
  searchCache.set(key, { at: Date.now(), items });
  if (searchCache.size > SEARCH_CACHE_MAX) {
    searchCache.delete(searchCache.keys().next().value);
  }
  return offerCovers(items);
}

export async function testDirectoryConnection(dir) {
  const start = Date.now();
  try {
    if (dir.kind === 'local_folder') {
      let exists = false;
      try {
        if (!dir.built_in) validateServerDirPath(dir.url, 'local_folder');
        const real = fs.realpathSync(dir.url);
        if (!dir.built_in) validateServerDirPath(real, 'local_folder');
        exists = Boolean(dir.url && fs.statSync(real).isDirectory());
      } catch {
        exists = false;
      }
      return { ok: exists, latencyMs: Date.now() - start, message: exists ? 'Folder accessible' : 'Folder path not found on server' };
    }
    const sample = dir.kind === 'readarr' || dir.kind === 'shelfmark' ? 'dune' : 'gatsby';
    const items = await searchDirectory(dir, sample, { fresh: true });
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
      message: errorMessage(err)
    };
  }
}

// ── ISBN lookup ──

export async function lookupIsbn(rawIsbn) {
  const isbn = String(rawIsbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (isbn.length !== 10 && isbn.length !== 13) {
    throw new UserError('An ISBN has 10 or 13 digits. Check the number on the back cover.', 400);
  }
  const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${encodeURIComponent(isbn)}&jscmd=data&format=json`;
  let data;
  try {
    ({ json: data } = await fetchJson(url, { timeoutMs: 8000 }));
  } catch (err) {
    throw new UserError(`OpenLibrary could not be reached (${errorMessage(err)}).`, 502);
  }
  const book = data?.[`ISBN:${isbn}`];
  if (!book) return null;
  const title = clip(book.title || 'Untitled', 300);
  const yearMatch = String(book.publish_date || '').match(/\d{4}/);
  const { spineColor, spineDark } = pickSpineColors(title);
  const candidateCover = resolveUrl('https://openlibrary.org', book.cover?.large || book.cover?.medium || '');
  // default=false makes OpenLibrary answer 404 instead of a blank placeholder image.
  const coverUrl =
    candidateCover && candidateCover.startsWith('https://')
      ? candidateCover
      : `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`;
  offerCovers([{ coverUrl, sourceId: 'openlibrary' }]);
  return {
    title,
    author: clip(toArray(book.authors).map((a) => a?.name).filter(Boolean).join(', ') || 'Unknown Author', 200),
    year: yearMatch ? yearMatch[0] : '',
    isbn,
    pages: Number(book.number_of_pages) || 300,
    coverUrl,
    spineColor,
    spineDark
  };
}
