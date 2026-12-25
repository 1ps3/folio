// Reading EPUB files: what a book says about itself, its cover, and its text.
//
// The files come from the internet or from an upload, so nothing in them is
// trusted:
//
//   * the ZIP container is read by hand, a piece at a time, and every size and
//     offset it claims is checked before it is used. Decompression is capped at
//     the size the entry declared, and every kind of entry has its own limit
//   * names inside the archive are keys in a lookup table and nothing else.
//     Nothing is unpacked to disk or joined to a file-system path
//   * XML and XHTML go through one small forgiving tokenizer that never fetches
//     anything and never expands an entity a document defines for itself
//   * chapters leave here as plain text, never as markup
//
// Whatever goes wrong, callers see a UserError with a sentence a person can use.

import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { UserError } from './errors.mjs';

const inflateRaw = promisify(zlib.inflateRaw);

const MB = 1024 * 1024;
const MAX_DIRECTORY_BYTES = 8 * MB;
const MAX_ENTRIES = 20000;
const MAX_NAME_LENGTH = 1024;
const MAX_DOCUMENT_BYTES = 8 * MB;
const MAX_COVER_BYTES = 12 * MB;
const MAX_TOTAL_BYTES = 40 * MB; // everything inflated for one call
const MAX_PACKAGE_ELEMENTS = 100000;
const MAX_CONTENTS_LINKS = 20000;
const MAX_CHAPTERS = 1000;
const MAX_CHAPTER_CHARS = 400000;
const MAX_CHAPTER_BLOCKS = 3000;
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_FIELD_CHARS = 500;

const notReadable = () => new UserError('This file is not a readable EPUB.', 422);
const damaged = () => new UserError('This EPUB is damaged and cannot be opened.', 422);
const tooLarge = () => new UserError('Part of this EPUB is too large for Folio to open.', 422);
const copyProtected = () => new UserError('This EPUB is copy-protected, so Folio cannot read it.', 422);

// ── The questions the app asks ──

/**
 * What the book says about itself. Strings are '' when the book does not say.
 * hasCover is true only when readEpubCover() would return a picture.
 */
export function readEpubInfo(filePath) {
  return withBook(
    filePath,
    async (book) => ({
      ...describeBook(book.metadata),
      chapters: book.chapters.map(({ title }, index) => ({ index, title })),
      hasCover: await hasUsableCover(book)
    }),
    { normalize: true }
  );
}

/** The cover picture as { ext, data }, or null when the book has none that is a real image. */
export function readEpubCover(filePath) {
  return withBook(filePath, readCover, { normalize: false });
}

/** One chapter as plain text blocks: { index, title, chapterCount, blocks, truncated }. */
export function readEpubChapter(filePath, index) {
  return withBook(
    filePath,
    async (book) => {
      const chapterCount = book.chapters.length;
      if (!Number.isInteger(index) || index < 0 || index >= chapterCount) {
        throw new UserError('That chapter does not exist.', 404);
      }
      const chapter = book.chapters[index];
      const { blocks, truncated } = await readChapterContent(book, chapter);
      return { index, title: chapter.title, chapterCount, blocks, truncated };
    },
    { normalize: true }
  );
}

/**
 * What the book is and how it starts, for someone who does not have it yet:
 * what it says about itself, its size, and the first pages of the story as
 * { blocks, from } where from names the chapter they were taken from. file is a
 * path, or an object with the stat, read and close of a file handle.
 */
export function readEpubOpening(file) {
  return withBook(
    file,
    async (book) => {
      const { title, author, language, publisher, year, description } = describeBook(book.metadata);
      const { size } = await book.archive.handle.stat();
      return { title, author, language, publisher, year, description, size, ...(await readOpening(book)) };
    },
    { normalize: false }
  );
}

/** Opens the book, answers one question about it, and always closes the file. */
async function withBook(file, answer, options = {}) {
  let handle;
  try {
    handle = typeof file?.read === 'function' ? file : await fs.open(file, 'r');
  } catch (err) {
    throw new UserError(
      err?.code === 'ENOENT' ? 'The file for this book is missing.' : 'Folio could not open the file for this book.',
      422
    );
  }
  try {
    return await answer(await loadBook(await openArchive(handle), options));
  } catch (err) {
    if (err instanceof UserError) throw err;
    // A zlib or disk error: the person needs the sentence, the log can have the cause.
    throw Object.assign(damaged(), { cause: err });
  } finally {
    await handle.close();
  }
}

// ── The ZIP container ──

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const END_RECORD_LENGTH = 22;
const MAX_COMMENT_LENGTH = 0xffff;
const ZIP64_MARKER = 0xffffffff;
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

/** Reads the table of contents of the ZIP; entries themselves are read on demand. */
async function openArchive(handle) {
  const stat = await handle.stat();
  if (!stat.isFile()) throw notReadable();
  const directory = await findDirectory(handle, stat.size);
  const bytes = await readExactly(handle, directory.offset, directory.size);
  return {
    handle,
    dataEnd: directory.offset, // entry data always sits before the directory
    inflated: 0,
    ...indexEntries(parseDirectory(bytes, directory.count))
  };
}

async function readExactly(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw damaged();
    done += bytesRead;
  }
  return buffer;
}

/** Finds the end-of-central-directory record, which a ZIP comment may follow. */
async function findDirectory(handle, fileSize) {
  const tailLength = Math.min(fileSize, END_RECORD_LENGTH + MAX_COMMENT_LENGTH);
  if (tailLength < END_RECORD_LENGTH) throw notReadable();
  const tailStart = fileSize - tailLength;
  const tail = await readExactly(handle, tailStart, tailLength);

  let at = tail.lastIndexOf(END_RECORD, tailLength - END_RECORD_LENGTH);
  // The same four bytes can occur inside the comment, so the record must also
  // leave room for the comment it announces.
  while (at > 0 && at + END_RECORD_LENGTH + tail.readUInt16LE(at + 20) > tailLength) {
    at = tail.lastIndexOf(END_RECORD, at - 1);
  }
  if (at < 0 || at + END_RECORD_LENGTH + tail.readUInt16LE(at + 20) > tailLength) throw notReadable();

  const count = tail.readUInt16LE(at + 10);
  const size = tail.readUInt32LE(at + 12);
  const offset = tail.readUInt32LE(at + 16);
  const split = tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0 || tail.readUInt16LE(at + 8) !== count;
  // A ZIP64 archive sets every bit of the field that moved elsewhere. For the
  // count and the size that is far over the limit as well.
  if (split || count > MAX_ENTRIES || size > MAX_DIRECTORY_BYTES || offset === ZIP64_MARKER) throw notReadable();
  if (offset + size > tailStart + at) throw damaged();
  return { count, size, offset };
}

function parseDirectory(bytes, count) {
  const entries = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== CENTRAL_HEADER) throw damaged();
    const flags = bytes.readUInt16LE(at + 8);
    const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
    const next = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (next > bytes.length) throw damaged();
    const entry = {
      name: decodeName(bytes.subarray(at + 46, nameEnd), (flags & 0x800) !== 0),
      encrypted: (flags & 1) !== 0,
      method: bytes.readUInt16LE(at + 10),
      crc: bytes.readUInt32LE(at + 16),
      compressedSize: bytes.readUInt32LE(at + 20),
      size: bytes.readUInt32LE(at + 24),
      offset: bytes.readUInt32LE(at + 42)
    };
    if (entry.compressedSize === ZIP64_MARKER || entry.size === ZIP64_MARKER || entry.offset === ZIP64_MARKER) {
      throw notReadable();
    }
    entries.push(entry);
    at = next;
  }
  // More entries than the count admits to: one of the two is lying.
  if (at !== bytes.length) throw damaged();
  return entries;
}

/** Many tools write UTF-8 names without setting the flag for it, so valid UTF-8 wins over CP437. */
function decodeName(bytes, isUtf8) {
  try {
    return new TextDecoder('utf-8', { fatal: !isUtf8 }).decode(bytes);
  } catch {
    return Array.from(bytes, (b) => (b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80])).join('');
  }
}

const foldCase = (name) => name.normalize('NFC').toLowerCase();

/** Lookup tables from cleaned-up name to entry. Names that climb out of the archive are left out. */
function indexEntries(entries) {
  const byName = new Map();
  const byFoldedName = new Map();
  for (const entry of entries) {
    if (entry.name.length > MAX_NAME_LENGTH || /[\\/]$/.test(entry.name)) continue;
    const name = resolvePath('', entry.name);
    if (!name) continue;
    entry.name = name;
    if (!byName.has(name)) byName.set(name, entry);
    const folded = foldCase(name);
    if (!byFoldedName.has(folded)) byFoldedName.set(folded, entry);
  }
  return { byName, byFoldedName };
}

/** '' when the path climbs above the archive root or names nothing. */
function resolvePath(baseName, reference) {
  const target = reference.replaceAll('\\', '/');
  const segments = target.startsWith('/') ? [] : baseName.split('/').slice(0, -1);
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) return '';
  }
  return segments.join('/');
}

/** The entry an href points at, seen from the document called baseName. */
function findEntry(archive, baseName, href) {
  const bare = String(href || '').trim().replace(/[#?].*$/s, '');
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(bare)) return null; // a web address or a data: URI
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // A stray % sign: the name is meant literally.
  }
  const paths = bare ? [resolvePath(baseName, decoded), resolvePath(baseName, bare)] : [baseName];
  for (const name of paths) {
    if (archive.byName.has(name)) return archive.byName.get(name);
  }
  for (const name of paths) {
    const entry = archive.byFoldedName.get(foldCase(name));
    if (entry) return entry;
  }
  return null;
}

/** The decompressed bytes of one entry, never more than maxBytes. */
async function readEntry(archive, entry, maxBytes) {
  const stored = entry.method === 0;
  if (entry.encrypted || (!stored && entry.method !== 8)) throw notReadable();
  // Incompressible data grows a little when deflated, hence the headroom.
  if (entry.size > maxBytes || entry.compressedSize > maxBytes + 65536) throw tooLarge();
  if (stored && entry.size !== entry.compressedSize) throw damaged();
  archive.inflated += entry.size;
  if (archive.inflated > MAX_TOTAL_BYTES) throw tooLarge();

  if (entry.offset + 30 > archive.dataEnd) throw damaged();
  const header = await readExactly(archive.handle, entry.offset, 30);
  if (header.readUInt32LE(0) !== LOCAL_HEADER) throw damaged();
  // The local name and extra field may differ in length from the directory's copy.
  const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + entry.compressedSize > archive.dataEnd) throw damaged();

  const packed = await readExactly(archive.handle, start, entry.compressedSize);
  // inflateRaw stops with an error as soon as the output passes the declared size.
  const data = stored ? packed : await inflateRaw(packed, { maxOutputLength: Math.max(1, entry.size) });
  if (data.length !== entry.size || zlib.crc32(data) !== entry.crc) throw damaged();
  return data;
}

async function readDocument(archive, entry) {
  return decodeDocument(await readEntry(archive, entry, MAX_DOCUMENT_BYTES));
}

/** Bytes to text: a byte-order mark, then the shape of UTF-16, then the XML declaration, then UTF-8. */
function decodeDocument(bytes) {
  const [a, b] = bytes;
  if ((a === 0xff && b === 0xfe) || (a === 0x3c && b === 0)) return new TextDecoder('utf-16le').decode(bytes);
  if ((a === 0xfe && b === 0xff) || (a === 0 && b === 0x3c)) return new TextDecoder('utf-16be').decode(bytes);
  const label = bytes.toString('latin1', 0, 200).match(/^\s*<\?xml[^>]*?encoding\s*=\s*["']([\w.:-]+)["']/)?.[1] ?? 'utf-8';
  try {
    // A declaration that could be read byte by byte is not UTF-16, whatever it says.
    const decoder = new TextDecoder(/^utf-?16/i.test(label) ? 'utf-8' : label);
    // "iso-8859-1", "latin1", "cp1252" and their relatives all mean Windows-1252 on the web.
    return decoder.encoding === 'windows-1252' ? decodeWindows1252(bytes) : decoder.decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes); // an encoding nobody has heard of
  }
}

// Windows-1252 from 0x80 to 0x9F, the only stretch where it differs from Latin-1:
// the euro sign, curly quotes, dashes. Spelled out here because Node's own decoder
// is not to be relied on for it: 22.13 reads these bytes as control characters.
const WINDOWS_1252_HIGH =
  '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f' +
  '\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';

function decodeWindows1252(bytes) {
  return bytes.toString('latin1').replace(/[\x80-\x9f]/g, (char) => WINDOWS_1252_HIGH[char.charCodeAt(0) - 0x80]);
}

// ── Markup ──

const ENTITIES = buildEntities();

/** The HTML 4 named characters. Anything else, a document's own entities included, stays as written. */
function buildEntities() {
  const table = new Map();
  const inOrder = (first, names) => names.split(' ').forEach((name, i) => table.set(name, String.fromCharCode(first + i)));
  inOrder(160, 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 ' +
    'acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring ' +
    'AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times ' +
    'Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave ' +
    'eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ' +
    'ucirc uuml yacute thorn yuml');
  inOrder(913, 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho');
  inOrder(931, 'Sigma Tau Upsilon Phi Chi Psi Omega');
  inOrder(945, 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma ' +
    'tau upsilon phi chi psi omega');
  const others = {
    amp: 38, lt: 60, gt: 62, quot: 34, apos: 39, AMP: 38, LT: 60, GT: 62, QUOT: 34, COPY: 169, REG: 174,
    OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
    thetasym: 977, upsih: 978, piv: 982, ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, lrm: 8206, rlm: 8207,
    ndash: 8211, mdash: 8212, horbar: 8213, lsquo: 8216, rsquo: 8217, sbquo: 8218, ldquo: 8220, rdquo: 8221, bdquo: 8222,
    dagger: 8224, Dagger: 8225, bull: 8226, hellip: 8230, permil: 8240, prime: 8242, Prime: 8243, lsaquo: 8249, rsaquo: 8250,
    oline: 8254, frasl: 8260, euro: 8364, image: 8465, weierp: 8472, real: 8476, trade: 8482, alefsym: 8501,
    larr: 8592, uarr: 8593, rarr: 8594, darr: 8595, harr: 8596, crarr: 8629, lArr: 8656, uArr: 8657, rArr: 8658, dArr: 8659,
    hArr: 8660, forall: 8704, part: 8706, exist: 8707, empty: 8709, nabla: 8711, isin: 8712, notin: 8713, ni: 8715,
    prod: 8719, sum: 8721, minus: 8722, lowast: 8727, radic: 8730, prop: 8733, infin: 8734, ang: 8736, and: 8743, or: 8744,
    cap: 8745, cup: 8746, int: 8747, there4: 8756, sim: 8764, cong: 8773, asymp: 8776, ne: 8800, equiv: 8801, le: 8804,
    ge: 8805, sub: 8834, sup: 8835, nsub: 8836, sube: 8838, supe: 8839, oplus: 8853, otimes: 8855, perp: 8869, sdot: 8901,
    lceil: 8968, rceil: 8969, lfloor: 8970, rfloor: 8971, lang: 9001, rang: 9002, loz: 9674,
    spades: 9824, clubs: 9827, hearts: 9829, diams: 9830
  };
  for (const [name, code] of Object.entries(others)) table.set(name, String.fromCharCode(code));
  return table;
}

function characterFor(code) {
  // Old books number curly quotes and dashes by their Windows-1252 position, and browsers play along.
  if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252_HIGH[code - 0x80];
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(code);
}

/** One pass only: what an entity decodes to is never decoded again. */
function decodeEntities(text) {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#x([0-9a-f]{1,12})|#([0-9]{1,12})|([a-z][a-z0-9]{1,30}));/gi, (whole, hex, decimal, name) => {
    if (name) return ENTITIES.get(name) ?? whole;
    return characterFor(hex ? Number.parseInt(hex, 16) : Number.parseInt(decimal, 10));
  });
}

/**
 * indexOf() for a reader that only moves forward: the last answer is kept while
 * it is still ahead. Without that, a document made of a million unfinished tags
 * would be searched to its end a million times. Returns the length when absent.
 */
function forwardFinder(source) {
  const answers = new Map();
  return (needle, from) => {
    const last = answers.get(needle);
    if (last && from >= last.from && from <= last.at) return last.at;
    const found = source.indexOf(needle, from);
    const at = found < 0 ? source.length : found;
    answers.set(needle, { from, at });
    return at;
  };
}

/**
 * Splits XML or XHTML into { type: 'open' | 'close' | 'text' } tokens. It takes
 * whatever it is given: a stray "<" is text, an unfinished tag ends where the
 * next one starts. Element and attribute names are lower-cased and lose their
 * prefix ("opf:role" is "role"). Comments, processing instructions, the DTD and
 * the insides of script and style never come out.
 */
function* tokenize(source) {
  const find = forwardFinder(source);
  const length = source.length;
  let pos = 0;
  let doctypeSeen = false;

  while (pos < length) {
    let mark = find('<', pos);
    while (mark < length && !/[a-z_:/!?]/i.test(source[mark + 1] ?? '')) mark = find('<', mark + 1);
    if (mark > pos) yield { type: 'text', text: decodeEntities(source.slice(pos, mark)), start: pos, end: mark };
    if (mark >= length) return;

    if (source.startsWith('<!--', mark)) {
      pos = find('-->', mark + 2) + 3;
    } else if (source.startsWith('<![CDATA[', mark)) {
      const end = find(']]>', mark + 9);
      yield { type: 'text', text: source.slice(mark + 9, end), start: mark + 9, end, cdata: true };
      pos = end + 3;
    } else if (!doctypeSeen && /^<!doctype/i.test(source.slice(mark, mark + 9))) {
      doctypeSeen = true;
      pos = doctypeEnd(source, mark + 9) || find('>', mark) + 1;
    } else if (source[mark + 1] === '!') {
      pos = find('>', mark) + 1;
    } else if (source[mark + 1] === '?') {
      const end = find('?>', mark);
      pos = end < find('<', mark + 1) ? end + 2 : find('>', mark) + 1;
    } else if (source[mark + 1] === '/') {
      const next = find('<', mark + 1);
      const end = Math.min(find('>', mark), next);
      yield { type: 'close', name: localName(matchAt(TAG_NAME, source, mark + 2)), start: mark };
      pos = end === next ? end : end + 1;
    } else {
      const tag = readTag(source, mark, find);
      yield tag;
      pos = tag.end;
      if (!tag.selfClosing && RAW_TEXT_END[tag.name]) pos = rawTextEnd(source, RAW_TEXT_END[tag.name], pos, find);
    }
  }
}

function localName(name) {
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase();
}

/** The position after a DTD, internal subset included, or 0 when it never ends. */
function doctypeEnd(source, from) {
  let inSubset = false;
  for (let i = from; i < source.length; i++) {
    const char = source[i];
    if (char === '"' || char === "'") {
      i = source.indexOf(char, i + 1);
      if (i < 0) return 0;
    } else if (source.startsWith('<!--', i)) {
      i = source.indexOf('-->', i + 4) + 2;
      if (i < 2) return 0;
    } else if (char === '[') inSubset = true;
    else if (char === ']') inSubset = false;
    else if (char === '>' && !inSubset) return i + 1;
  }
  return 0;
}

const RAW_TEXT_END = {
  script: /<!\[CDATA\[|<\/(?:[\w.-]+:)?script[\s/>]/gi,
  style: /<!\[CDATA\[|<\/(?:[\w.-]+:)?style[\s/>]/gi
};

/** Where the closing tag of a script or style starts. A CDATA section may quote that tag. */
function rawTextEnd(source, pattern, from, find) {
  pattern.lastIndex = from;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    if (match[0][1] === '/') return match.index;
    const close = find(']]>', match.index);
    if (close < source.length) pattern.lastIndex = close + 3;
  }
  return source.length;
}

const TAG_NAME = /[^\s/>=<"']+/y;
const UNQUOTED_VALUE = /[^\s><]*/y;
const SPACE = /\s*/y;

function matchAt(pattern, source, at) {
  pattern.lastIndex = at;
  return pattern.exec(source)?.[0] ?? '';
}

/** Reads an opening tag that starts at `start`, attributes included. */
function readTag(source, start, find) {
  const attrs = Object.create(null); // no prototype, so a hostile name cannot reach one
  const rawName = matchAt(TAG_NAME, source, start + 1);
  const tag = { type: 'open', name: localName(rawName), attrs, selfClosing: false, start, end: source.length };
  let at = start + 1 + rawName.length;

  while (at < source.length) {
    const char = source[at];
    if (char === '>' || char === '<') {
      tag.end = char === '>' ? at + 1 : at;
      break;
    }
    const name = matchAt(TAG_NAME, source, at);
    if (!name) {
      tag.selfClosing = char === '/' && source[at + 1] === '>';
      at += 1; // a space, or a character that has no business here
      continue;
    }
    at += name.length;
    const equals = at + matchAt(SPACE, source, at).length;
    let value = '';
    if (source[equals] === '=') {
      at = equals + 1;
      at += matchAt(SPACE, source, at).length;
      const quote = source[at];
      if (quote === '"' || quote === "'") {
        const close = find(quote, at + 1);
        const lt = find('<', at + 1);
        const gt = find('>', at + 1);
        // A quote that was never closed runs on into the next tag. End this tag at its ">".
        const runaway = lt < close && gt < lt;
        const end = runaway ? gt : close;
        value = source.slice(at + 1, end);
        at = runaway ? end : end + 1;
      } else {
        value = matchAt(UNQUOTED_VALUE, source, at);
        at += value.length;
        if (value.endsWith('/') && source[at] === '>') {
          value = value.slice(0, -1);
          tag.selfClosing = true;
        }
      }
    } else {
      at = equals;
    }
    const key = localName(name);
    if (!/^xmlns(:|$)/i.test(name) && !(key in attrs)) attrs[key] = decodeEntities(value);
  }
  return tag;
}

/**
 * The elements whose names are in `wanted`, in document order, as
 * { name, attrs, text, markup }. text is everything written inside; markup is
 * the untouched source when there are elements inside, otherwise ''.
 * A wanted element inside another one ends the outer one, which is also how an
 * unclosed element ends.
 */
function* elements(source, wanted) {
  let current = null;
  const finish = (end) => {
    const { name, attrs, parts, from, nested } = current;
    current = null;
    return { name, attrs, text: parts.join(''), markup: nested ? source.slice(from, end) : '' };
  };
  for (const token of tokenize(source)) {
    if (token.type === 'text') {
      current?.parts.push(token.text);
    } else if (token.type === 'close') {
      if (current?.name === token.name) yield finish(token.start);
    } else if (wanted.has(token.name)) {
      if (current) yield finish(token.start);
      current = { name: token.name, attrs: token.attrs, parts: [], from: token.end, nested: false };
      if (token.selfClosing) yield finish(token.end);
    } else if (current) {
      current.nested = true;
    }
  }
  if (current) yield finish(source.length);
}

/** Cuts text to a length without splitting a character that takes two units. */
function cut(text, length) {
  if (text.length <= length) return text;
  return text.slice(0, length).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

/** A metadata field: one line, and short however long the book made it. */
function singleLine(text) {
  return cut(text.trimStart().slice(0, 20 * MAX_FIELD_CHARS).replace(/\s+/g, ' ').trim(), MAX_FIELD_CHARS);
}

const isSpace = (code) => code === 32 || code === 10 || code === 9 || code === 13 || code === 12;

/**
 * Turns every run of white space into one space, as a browser does. By hand,
 * because a regular expression that replaces millions of matches takes hundreds
 * of megabytes to do it. Non-breaking spaces are not white space here.
 */
function collapseSpace(text) {
  let result = '';
  let from = 0;
  let pieces = [];
  for (let i = 0; i < text.length; i++) {
    if (!isSpace(text.charCodeAt(i))) continue;
    pieces.push(text.slice(from, i), ' ');
    while (isSpace(text.charCodeAt(i + 1))) i++;
    from = i + 1;
    if (pieces.length > 4096) {
      result += pieces.join('');
      pieces = [];
    }
  }
  return result + pieces.join('') + text.slice(from);
}

const words = (value) => String(value || '').toLowerCase().split(/\s+/);

// ── The package: metadata, files and reading order ──

const PACKAGE_TYPE = 'application/oebps-package+xml';
const NCX_TYPE = 'application/x-dtbncx+xml';
const PAGE_TYPES = ['application/xhtml+xml', 'text/html', 'text/x-oeb1-document'];
const PACKAGE_ELEMENTS = new Set(['package', 'title', 'creator', 'language', 'publisher', 'date', 'identifier', 'description',
  'meta', 'manifest', 'item', 'spine', 'itemref', 'reference']);
const FONT_OBFUSCATION = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#rc']);

async function loadBook(archive, { normalize = false } = {}) {
  const containerEntry = findEntry(archive, '', 'META-INF/container.xml');
  if (!containerEntry) throw notReadable();
  const packageEntry = findPackage(archive, await readDocument(archive, containerEntry));
  if (!packageEntry) throw notReadable();
  const encrypted = await readEncryptedEntries(archive);
  if (encrypted.has(packageEntry)) throw copyProtected();

  const book = {
    archive,
    docs: new Map(),
    ...parsePackage(archive, packageEntry.name, await readDocument(archive, packageEntry))
  };
  if (book.chapters.some(({ entry }) => encrypted.has(entry))) throw copyProtected();
  const tocByEntry = await addTitles(book, encrypted);
  if (normalize) await normalizeChapters(book, tocByEntry);
  return book;
}

function findPackage(archive, source) {
  const roots = [...elements(source, new Set(['rootfile']))].map(({ attrs }) => attrs);
  const root =
    roots.find((attrs) => attrs['media-type']?.trim().toLowerCase() === PACKAGE_TYPE) ??
    roots.find((attrs) => /\.opf$/i.test(attrs['full-path'] || ''));
  return root?.['full-path'] ? findEntry(archive, '', root['full-path']) : null;
}

/** The entries encryption.xml says are encrypted. Scrambled fonts do not count: the text is still readable. */
async function readEncryptedEntries(archive) {
  const encrypted = new Set();
  const entry = findEntry(archive, '', 'META-INF/encryption.xml');
  if (!entry) return encrypted;
  let algorithm = '';
  for (const { type, name, attrs } of tokenize(await readDocument(archive, entry))) {
    if (type !== 'open') continue;
    if (name === 'encrypteddata') algorithm = '';
    // The key inside has a method of its own; the first one is the file's.
    else if (name === 'encryptionmethod') algorithm ||= String(attrs.algorithm || '').trim().toLowerCase();
    else if (name === 'cipherreference' && !FONT_OBFUSCATION.has(algorithm)) {
      const target = findEntry(archive, '', attrs.uri);
      if (target) encrypted.add(target);
    }
  }
  return encrypted;
}

function parsePackage(archive, packageName, source) {
  const metadata = [];
  const references = [];
  const items = new Map();
  const spine = [];
  let isPackage = false;
  let ncxId = '';
  let seen = 0;

  for (const element of elements(source, PACKAGE_ELEMENTS)) {
    const { name, attrs } = element;
    if (++seen > MAX_PACKAGE_ELEMENTS) throw tooLarge();
    if (name === 'package') isPackage = true;
    else if (name === 'item') {
      if (attrs.id && attrs.href && !items.has(attrs.id)) items.set(attrs.id, readItem(archive, packageName, attrs));
    } else if (name === 'spine') ncxId = attrs.toc || '';
    else if (name === 'itemref') spine.push(attrs);
    else if (name === 'reference') references.push(attrs);
    else if (name !== 'manifest') metadata.push(element);
  }
  if (!isPackage || spine.length === 0) throw notReadable();

  const chapters = spine
    .filter((ref) => ref.linear?.trim().toLowerCase() !== 'no')
    .map((ref) => items.get(ref.idref))
    .filter((item) => item?.entry && isPage(item))
    .slice(0, MAX_CHAPTERS)
    .map(({ entry }) => ({ entry, title: '', slices: [{ entry }], bytes: entry.size }));
  return { packageName, metadata, references, items, ncxId, chapters };
}

function readItem(archive, packageName, attrs) {
  return {
    id: attrs.id,
    href: attrs.href,
    type: String(attrs['media-type'] || '').trim().toLowerCase(),
    properties: words(attrs.properties),
    entry: findEntry(archive, packageName, attrs.href)
  };
}

/** Is this file an (X)HTML page? Books that leave the type out are judged by the file name. */
function isPage({ type, entry }) {
  return PAGE_TYPES.includes(type) || (!/^image\//.test(type) && /\.x?html?$/i.test(entry.name));
}

// ── Table of contents & smart chapter normalization ──

function extractFragment(href) {
  const hash = String(href || '').indexOf('#');
  if (hash < 0) return '';
  const raw = String(href).slice(hash + 1).trim();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Names the chapters from the EPUB 3 navigation document, or else the EPUB 2
 * toc.ncx, and returns the full per-entry TOC link list (including #fragments
 * and nesting depth) so multi-chapter files can be split cleanly.
 */
async function addTitles({ archive, items, ncxId, chapters }, encrypted) {
  const all = [...items.values()].filter(({ entry }) => entry && !encrypted.has(entry));
  const nav = all.find(({ properties }) => properties.includes('nav'));
  const ncx = all.find(({ id }) => id === ncxId) ?? all.find(({ type }) => type === NCX_TYPE);
  const sources = [[nav, navLinks], [ncx, ncxLinks]].filter(([item]) => item);

  for (const [{ entry }, links] of sources) {
    const titles = new Map(chapters.map((chapter) => [chapter.entry, '']));
    const byEntry = new Map();
    let found = false;
    let seen = 0;
    for (const { href, text, depth = 0 } of links(await readDocument(archive, entry))) {
      if (++seen > MAX_CONTENTS_LINKS) break;
      const title = singleLine(text);
      const target = title && findEntry(archive, entry.name, href);
      if (!target || !titles.has(target)) continue;
      if (titles.get(target) === '') {
        titles.set(target, title);
        found = true;
      }
      if (!byEntry.has(target)) byEntry.set(target, []);
      byEntry.get(target).push({ title, fragment: extractFragment(href), depth });
    }
    if (found) {
      for (const chapter of chapters) chapter.title = titles.get(chapter.entry);
      return byEntry;
    }
  }
  return new Map();
}

/** The links in the contents list; a book's landmarks and page list are other nav elements. */
function navLinks(source) {
  const isContents = ({ type, role }) => words(type).includes('toc') || words(role).includes('doc-toc');
  const links = linksInNav(source, isContents);
  return links.length > 0 ? links : linksInNav(source, ({ type }) => !type);
}

function linksInNav(source, accepts) {
  const links = [];
  let inside = false;
  let listDepth = 0;
  let link = null;
  for (const token of tokenize(source)) {
    if (token.type === 'text') {
      if (link) link.text += token.text;
    } else if (token.name === 'nav') {
      inside = token.type === 'open' && accepts(token.attrs);
      listDepth = 0;
      link = null;
    } else if (inside && (token.name === 'ol' || token.name === 'ul') && !token.selfClosing) {
      listDepth = Math.max(0, listDepth + (token.type === 'open' ? 1 : -1));
    } else if (token.name === 'a') {
      link = null;
      if (inside && token.type === 'open' && token.attrs.href !== undefined) {
        if (links.length >= MAX_CONTENTS_LINKS) break;
        link = { href: token.attrs.href, text: '', depth: Math.max(0, listDepth - 1) };
        links.push(link);
      }
    }
  }
  return links;
}

/** NCX entries are a label followed by a target; the page list after the map looks the same and is ignored. */
function* ncxLinks(source) {
  let inMap = false;
  let inLabel = false;
  let navDepth = 0;
  let label = '';
  for (const token of tokenize(source)) {
    if (token.type === 'text') {
      if (inLabel) label += token.text;
    } else if (token.name === 'navmap') {
      inMap = token.type === 'open';
      navDepth = 0;
    } else if (inMap && token.name === 'navpoint' && !token.selfClosing) {
      navDepth = Math.max(0, navDepth + (token.type === 'open' ? 1 : -1));
    } else if (token.name === 'navlabel') {
      inLabel = token.type === 'open';
      if (inLabel) label = '';
    } else if (token.name === 'content' && token.type === 'open' && inMap) {
      yield { href: token.attrs.src, text: label, depth: Math.max(0, navDepth - 1) };
      label = '';
    }
  }
}

const MAX_SCAN_BYTES = 10 * MB;
const MAX_MERGED_BYTES = 180 * 1024;
const MAX_MERGED_SLICES = 25;
const SCAN_GROUP_TARGET_BYTES = 16 * 1024;
const SCAN_GROUP_MAX_FILES = 15;
const FOOTNOTE_ID = /^(?:fn|note|endnote|footnote|ftn|ref|cit|pgepubid)\d*/i;
const TOC_LIKE_TITLE = /^(?:table of )?contents$|^index$/i;
const SPLIT_FILENAME = /(?:_split_|[-_](?:split|chunk|part)[-_]?)\d+\.x?html?$/i;
const CHAPTER_HEADING =
  /^(?:(?:chapter|chap\.?|part|book|act|scene|letter|canto|stave|section|volume|vol\.?)\s+[\divxlcdm]+|prologue|epilogue|preface|foreword|introduction|afterword|appendix|notes|acknowledg(?:e)?ments?|(?=[ivxlcdm]+(?:[.:—–\s]|$))[ivxlcdm]{1,6}(?:[.:—–\s]|$)|\d{1,3}(?:[.:—–]\s|\s*$))/i;
const FALLBACK_SPLIT_TAGS = new Set([
  'p', 'div', 'li', 'blockquote', 'section', 'article', 'br', 'hr', 'pre', 'tr', 'dd', 'dt',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
]);
const PROSE_SAMPLE =
  /(?<![\p{L}\p{M}])[\p{L}\p{M}]{2,16}\s+[\p{L}\p{M}]{2,16}\s+[\p{L}\p{M}]{2,16}(?![\p{L}\p{M}])|(?:(?!\p{P})[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}][\p{P}\s]*){8,}/u;

/** Reads an entry with caching on the book object, returning null when over budget or unreadable. */
async function readCachedDocument(book, entry, budget) {
  if (book.docs.has(entry)) return book.docs.get(entry);
  if (entry.size > MAX_DOCUMENT_BYTES || entry.size > budget.left) return null;
  if (book.archive.inflated + entry.size > MAX_TOTAL_BYTES - 1024 * 1024) return null;
  try {
    const text = await readDocument(book.archive, entry);
    budget.left -= entry.size;
    book.docs.set(entry, text);
    return text;
  } catch {
    return null;
  }
}

/** Finds start offsets of requested id/name anchors in an XHTML document, skipping hidden subtrees. */
function findAnchorOffsets(source, wantedIds) {
  const offsets = new Map();
  let headingStart = -1;
  let headingHasText = false;
  let hidden = '';
  let hiddenDepth = 0;

  for (const token of tokenize(source)) {
    if (hidden) {
      if (token.type === 'open' && token.name === 'body' && hidden === 'head') {
        hidden = '';
        hiddenDepth = 0;
      } else {
        if (token.name === hidden && !token.selfClosing) hiddenDepth += token.type === 'open' ? 1 : -1;
        if (hiddenDepth === 0) hidden = '';
        continue;
      }
    }
    if (token.type === 'open' && HIDDEN_ELEMENTS.has(token.name)) {
      if (!token.selfClosing) {
        hidden = token.name;
        hiddenDepth = 1;
      }
      continue;
    }
    if (token.type === 'text') {
      if (headingStart >= 0 && HAS_TEXT.test(token.text)) headingHasText = true;
      continue;
    }
    if (token.type === 'open') {
      if (HEADING.test(token.name) && !token.selfClosing) {
        headingStart = token.start;
        headingHasText = false;
      }
      const id = token.attrs.id || (token.name === 'a' ? token.attrs.name : '');
      if (id && wantedIds.has(id) && !offsets.has(id)) {
        // An anchor right at the start of a heading (<h2><a id="ch2"/>Chapter 2</h2>) keeps the heading tag.
        offsets.set(id, headingStart >= 0 && !headingHasText ? headingStart : token.start);
        if (offsets.size === wantedIds.size) break;
      }
    } else if (token.type === 'close' && HEADING.test(token.name)) {
      headingStart = -1;
      headingHasText = false;
    }
  }
  return offsets;
}

/** Extracts heading tags (h1-h3) with their character offsets and clean single-line text. */
function scanHeadings(source, { maxBodyChars = Infinity, maxLevel = 3 } = {}) {
  const found = [];
  let hidden = '';
  let hiddenDepth = 0;
  let current = null;
  let bodyChars = 0;

  for (const token of tokenize(source)) {
    if (hidden) {
      if (token.type === 'open' && token.name === 'body' && hidden === 'head') {
        hidden = '';
        hiddenDepth = 0;
      } else {
        if (token.name === hidden && !token.selfClosing) hiddenDepth += token.type === 'open' ? 1 : -1;
        if (hiddenDepth === 0) hidden = '';
        continue;
      }
    }
    if (token.type === 'open' && HIDDEN_ELEMENTS.has(token.name)) {
      if (!token.selfClosing) {
        hidden = token.name;
        hiddenDepth = 1;
      }
      continue;
    }
    if (token.type === 'text') {
      if (current) current.parts.push(token.text);
      bodyChars += token.text.length;
      if (bodyChars >= maxBodyChars && (!current || bodyChars >= maxBodyChars + 500)) break;
    } else if (token.type === 'open' && /^h[1-3]$/.test(token.name) && !token.selfClosing) {
      const level = Number(token.name[1]);
      if (level <= maxLevel) {
        if (bodyChars >= maxBodyChars) break;
        current = { level, start: token.start, parts: [] };
      }
      bodyChars += 1;
    } else if (token.type === 'close' && current && token.name === `h${current.level}`) {
      const text = singleLine(current.parts.join(''));
      if (text && text.length <= 140) found.push({ level: current.level, start: current.start, end: token.start, text });
      current = null;
      if (bodyChars >= maxBodyChars) break;
    } else {
      if (token.type === 'open') bodyChars += 1;
      if (bodyChars >= maxBodyChars && (!current || bodyChars >= maxBodyChars + 500)) break;
    }
  }
  return found;
}

/** Combines back-to-back headings (e.g. <h1>Chapter 1</h1><h2>The Arrival</h2>) into one split point. */
function groupAdjacentHeadings(headings) {
  const grouped = [];
  for (const h of headings) {
    const prev = grouped[grouped.length - 1];
    if (prev && h.start - prev.end < 180 && prev.text.length + h.text.length < 130 && prev.text !== h.text) {
      prev.end = h.end;
      prev.text = `${prev.text} — ${h.text}`;
    } else {
      grouped.push({ ...h });
    }
  }
  return grouped;
}

/** Splits a single spine entry using TOC #fragment links when 2+ real anchors exist inside it. */
async function splitByTocFragments(book, chapter, links, budget) {
  if (!links || links.length < 2) return null;
  const nonNotes = links.filter((l) => !l.fragment || !FOOTNOTE_ID.test(l.fragment));
  const pool = nonNotes.length >= 2 ? nonNotes : links;
  // Prefer the shallowest TOC depth that splits this file into 2+ parts (avoids splitting on deep subheadings).
  const depths = [...new Set(pool.map((l) => l.depth))].sort((a, b) => a - b);
  let chosen = pool;
  for (const d of depths) {
    const atDepth = pool.filter((l) => l.depth <= d);
    if (atDepth.length >= 2 && atDepth.some((l) => l.fragment)) {
      chosen = atDepth;
      break;
    }
  }
  if (!chosen.some((l) => l.fragment)) return null;

  const source = await readCachedDocument(book, chapter.entry, budget);
  if (!source) return null;
  const wanted = new Set(chosen.map((l) => l.fragment).filter(Boolean));
  const offsets = findAnchorOffsets(source, wanted);

  const cuts = [];
  const seenOffsets = new Set();
  for (const link of chosen) {
    const pos = link.fragment ? offsets.get(link.fragment) : 0;
    if (pos === undefined || seenOffsets.has(pos)) continue;
    seenOffsets.add(pos);
    cuts.push({ pos, title: link.title });
  }
  cuts.sort((a, b) => a.pos - b.pos);
  if (cuts.length < 2) return null;

  const parts = [];
  if (cuts[0].pos > 0) {
    const head = source.slice(0, cuts[0].pos);
    if (extractBlocks(head).blocks.length > 0) {
      parts.push({
        entry: chapter.entry,
        title: chapter.title && chapter.title !== cuts[0].title ? chapter.title : '',
        slices: [{ entry: chapter.entry, from: 0, to: cuts[0].pos }],
        bytes: cuts[0].pos
      });
    }
  }
  for (let i = 0; i < cuts.length; i++) {
    const from = cuts[i].pos;
    const to = i + 1 < cuts.length ? cuts[i + 1].pos : source.length;
    if (to <= from) continue;
    parts.push({
      entry: chapter.entry,
      title: cuts[i].title,
      slices: [{ entry: chapter.entry, from, to }],
      bytes: to - from
    });
  }
  return parts.length >= 2 ? parts : null;
}

const STRONG_PARA_CHAPTER =
  /^(?:(?:chapter|part|book|act|letter|canto|stave|volume)\s+(?:[\divxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|prologue\b|epilogue\b)/i;
const FALLBACK_OFFSET_STRIDE = 4096;

/**
 * Single-pass document scan for splitLargeDocument(): extracts h1-h3 headings,
 * standalone paragraph-chapter announcements, and (for oversized documents)
 * throttled fallback split offsets + prose sample while skipping HIDDEN_ELEMENTS.
 */
function scanDocumentStructure(source, collectFallback) {
  const headings = [];
  const paraChapters = [];
  const splitOffsets = [];
  const cdataRanges = [];
  let hidden = '';
  let hiddenDepth = 0;
  let heading = null;
  let para = null;
  let seenBody = false;
  let bodyStart = 0;
  let sample = '';
  let lastSplitOffset = -FALLBACK_OFFSET_STRIDE;

  for (const token of tokenize(source)) {
    if (hidden) {
      if (token.type === 'open' && token.name === 'body' && hidden === 'head') {
        hidden = '';
        hiddenDepth = 0;
      } else {
        if (token.name === hidden && !token.selfClosing) hiddenDepth += token.type === 'open' ? 1 : -1;
        if (hiddenDepth === 0) hidden = '';
        continue;
      }
    }
    if (token.type === 'open' && HIDDEN_ELEMENTS.has(token.name)) {
      if (!token.selfClosing) {
        hidden = token.name;
        hiddenDepth = 1;
      }
      continue;
    }
    if (collectFallback && token.type === 'open' && token.name === 'body' && !seenBody) {
      seenBody = true;
      bodyStart = token.end;
      sample = '';
      splitOffsets.length = 0;
      cdataRanges.length = 0;
      lastSplitOffset = -FALLBACK_OFFSET_STRIDE;
      continue;
    }
    if (token.type === 'text') {
      if (heading) heading.parts.push(token.text);
      if (para && para.len < 120) {
        para.parts.push(token.text);
        para.len += token.text.length;
      }
      if (collectFallback && sample.length < 8000) {
        const trimmed = token.text.trimStart();
        if (trimmed) {
          if (sample.length > 0 && trimmed.length < token.text.length && !sample.endsWith(' ')) sample += ' ';
          sample += trimmed.slice(0, 8000 - sample.length);
        } else if (sample.length > 0 && token.text.length > 0 && !sample.endsWith(' ')) {
          sample += ' ';
        }
      }
      // Record tokenizer-verified offsets inside long visible text or CDATA nodes so oversized single
      // paragraphs split cleanly without ever cutting inside attributes, comments, or hidden markup.
      if (collectFallback && token.start !== undefined && token.end > token.start) {
        let hadInteriorCdataSplit = false;
        let probe = Math.max(token.start, lastSplitOffset + FALLBACK_OFFSET_STRIDE);
        while (probe < token.end) {
          let cut = probe;
          const wsFloor = Math.max(token.start, cut - 256);
          for (let i = cut; i > wsFloor; i--) {
            const ch = source.charCodeAt(i - 1);
            if (ch === 32 || ch === 10 || ch === 9 || ch === 13) {
              cut = i;
              break;
            }
          }
          // Avoid splitting an HTML entity (&...;) in plain text or a UTF-16 surrogate pair.
          if (!token.cdata) {
            const ampFloor = Math.max(token.start, cut - 16);
            for (let i = cut - 1; i >= ampFloor; i--) {
              const ch = source.charCodeAt(i);
              if (ch === 59) break; // ';'
              if (ch === 38) { // '&'
                cut = i;
                break;
              }
            }
          }
          if (cut > token.start && cut < token.end) {
            const prev = source.charCodeAt(cut - 1);
            if (prev >= 0xd800 && prev <= 0xdbff) cut = cut + 1 < token.end ? cut + 1 : cut - 1;
          }
          // Never place a boundary right after "<![CDATA["; snap cleanly before it instead.
          if (token.cdata && cut === token.start) {
            cut = token.start - 9;
          }
          if (cut > lastSplitOffset && cut > bodyStart && cut < source.length) {
            splitOffsets.push(cut);
            lastSplitOffset = cut;
            if (token.cdata && cut > token.start && cut < token.end) hadInteriorCdataSplit = true;
          }
          probe = Math.max(probe + FALLBACK_OFFSET_STRIDE, lastSplitOffset + FALLBACK_OFFSET_STRIDE);
        }
        if (hadInteriorCdataSplit) cdataRanges.push({ start: token.start, end: token.end });
      }
    } else if (token.type === 'open') {
      if (/^h[1-3]$/.test(token.name) && !token.selfClosing) {
        heading = { level: Number(token.name[1]), start: token.start, parts: [] };
      } else if ((token.name === 'p' || token.name === 'div') && !token.selfClosing) {
        para = { name: token.name, start: token.start, parts: [], len: 0 };
      }
      if (collectFallback && FALLBACK_SPLIT_TAGS.has(token.name) && token.start - lastSplitOffset >= FALLBACK_OFFSET_STRIDE) {
        splitOffsets.push(token.start);
        lastSplitOffset = token.start;
      }
    } else if (token.type === 'close') {
      if (heading && token.name === `h${heading.level}`) {
        const text = singleLine(heading.parts.join(''));
        if (text && text.length <= 140) headings.push({ level: heading.level, start: heading.start, end: token.start, text });
        heading = null;
      }
      if (para && token.name === para.name) {
        const text = singleLine(para.parts.join(''));
        if (text && text.length <= 90 && STRONG_PARA_CHAPTER.test(text)) {
          paraChapters.push({ level: 2, start: para.start, end: token.start, text });
        }
        para = null;
      }
    }
  }
  return { headings, paraChapters, bodyStart, sample, splitOffsets, cdataRanges };
}

/** Splits a large single-file document by real chapter headings (or paragraph chunks if it exceeds the safety cap). */
async function splitLargeDocument(book, chapter, spineCount, budget) {
  const minForHeadings = spineCount <= 3 ? 16 * 1024 : 32 * 1024;
  if (chapter.entry.size < minForHeadings || TOC_LIKE_TITLE.test(chapter.title)) return null;

  const source = await readCachedDocument(book, chapter.entry, budget);
  if (!source) return null;

  const buildFromCandidates = (candidates) => {
    const parts = [];
    if (candidates[0].start > 200 && extractBlocks(source.slice(0, candidates[0].start)).blocks.length > 0) {
      const leadTitle = chapter.title && chapter.title !== candidates[0].text ? chapter.title : '';
      parts.push({
        entry: chapter.entry,
        title: leadTitle,
        slices: [{ entry: chapter.entry, from: 0, to: candidates[0].start }],
        bytes: candidates[0].start
      });
    }
    for (let i = 0; i < candidates.length; i++) {
      const from = candidates[i].start;
      const to = i + 1 < candidates.length ? candidates[i + 1].start : source.length;
      if (to <= from) continue;
      parts.push({
        entry: chapter.entry,
        title: candidates[i].text,
        slices: [{ entry: chapter.entry, from, to }],
        bytes: to - from
      });
    }
    return parts.length >= 2 ? parts : null;
  };

  const collectFallback = source.length > MAX_CHAPTER_CHARS + 50_000;
  const { headings, paraChapters, bodyStart, sample, splitOffsets, cdataRanges } = scanDocumentStructure(source, collectFallback);

  const groupedHeadings = groupAdjacentHeadings(headings);
  for (const maxLevel of [1, 2, 3]) {
    const candidates = groupedHeadings.filter((h) => h.level <= maxLevel);
    if (candidates.length < 2) continue;
    const avgSpan = (source.length - candidates[0].start) / candidates.length;
    const chapterLike = candidates.filter((h) => CHAPTER_HEADING.test(h.text)).length;
    if (avgSpan < 600 && chapterLike < 2) continue;
    if (avgSpan < 300) continue;
    const parts = buildFromCandidates(candidates);
    if (parts) return parts;
  }

  // Some converted EPUBs put "Chapter 1", "Chapter 2" inside <p>/<div> instead of <h1>/<h2>.
  if (paraChapters.length >= 2) {
    const avgSpan = (source.length - paraChapters[0].start) / paraChapters.length;
    if (avgSpan >= 600) {
      const parts = buildFromCandidates(paraChapters);
      if (parts) return parts;
    }
  }

  // Fallback for huge heading-less walls of real prose that would otherwise be truncated at MAX_CHAPTER_CHARS.
  // Every offset in splitOffsets comes from tokenizer-verified visible block tags or visible text nodes.
  if (collectFallback && splitOffsets.length > 0 && PROSE_SAMPLE.test(sample)) {
    const maxParts = Math.min(300, Math.max(2, MAX_CHAPTERS - spineCount + 1));
    const chunkSize = Math.max(28_000, Math.ceil((source.length - bodyStart) / maxParts));
    const parts = [];
    let from = bodyStart;
    let idx = 0;
    while (from < source.length) {
      let to = source.length;
      if (parts.length < maxParts - 1 && source.length - from > chunkSize) {
        const target = from + chunkSize;
        while (idx < splitOffsets.length && splitOffsets[idx] < target) idx++;
        if (idx < splitOffsets.length && splitOffsets[idx] > from && splitOffsets[idx] < source.length) {
          to = splitOffsets[idx];
        }
      }
      const partNo = parts.length + 1;
      const label = chapter.title ? `${chapter.title} (${partNo})` : `Part ${partNo}`;
      const slice = { entry: chapter.entry, from, to };
      if (cdataRanges.length > 0) {
        if (cdataRanges.some((r) => from > r.start && from < r.end)) slice.prefix = '<![CDATA[';
        if (cdataRanges.some((r) => to > r.start && to < r.end)) slice.suffix = ']]>';
      }
      parts.push({
        entry: chapter.entry,
        title: label,
        slices: [slice],
        bytes: to - from
      });
      from = to;
    }
    if (parts.length >= 2) return parts;
  }
  return null;
}

/** Leading h1/h2 title from the first ~4.5 KB of body text in a slice, or '' if none. */
async function openingHeading(book, slice, budget, cache) {
  const key = `${slice.entry.name}:${slice.from ?? ''}:${slice.to ?? ''}:${slice.prefix ?? ''}:${slice.suffix ?? ''}`;
  if (cache?.has(key)) return cache.get(key);
  const source = await readCachedDocument(book, slice.entry, budget);
  if (!source) return '';
  let piece = slice.from !== undefined || slice.to !== undefined ? source.slice(slice.from ?? 0, slice.to) : source;
  if (slice.prefix || slice.suffix) piece = `${slice.prefix || ''}${piece}${slice.suffix || ''}`;
  const headings = groupAdjacentHeadings(scanHeadings(piece, { maxBodyChars: 4500, maxLevel: 2 }));
  const found = headings[0]?.text ?? '';
  cache?.set(key, found);
  return found;
}

/**
 * Turns raw EPUB spine files into human-sized chapters:
 *   1. Splits multi-chapter files via TOC #fragment anchors or internal headings
 *   2. Merges Calibre-style untitled continuation splits back into their chapter
 *   3. Groups page-per-file scanned EPUBs (dozens of tiny untitled files) into readable chapters
 *   4. Infers missing chapter titles from opening <h1>/<h2> headings
 */
async function normalizeChapters(book, tocByEntry) {
  const budget = { left: MAX_SCAN_BYTES };
  const rawCount = book.chapters.length;
  const distinctEntries = new Set(book.chapters.map((c) => c.entry)).size;
  const splitCache = new Map();
  const headingCache = new Map();

  // Stage 1 & 2: Split multi-chapter files (memoized per entry + title so duplicate spine refs tokenize once)
  const expanded = [];
  for (const chapter of book.chapters) {
    if (expanded.length >= MAX_CHAPTERS) break;
    const cacheKey = `${chapter.entry.name}\0${chapter.title}`;
    let split = splitCache.get(cacheKey);
    if (split === undefined) {
      split =
        (await splitByTocFragments(book, chapter, tocByEntry.get(chapter.entry), budget)) ||
        (await splitLargeDocument(book, chapter, rawCount, budget)) ||
        null;
      splitCache.set(cacheKey, split);
    }
    if (split) {
      for (const part of split) {
        expanded.push({ ...part, slices: [...part.slices] });
        if (expanded.length >= MAX_CHAPTERS) break;
      }
      continue;
    }
    expanded.push(chapter);
  }

  let chapters = expanded.slice(0, MAX_CHAPTERS);

  // Stage 3A: Merge untitled continuation files back into their preceding titled chapter
  const firstTitled = chapters.findIndex((c) => Boolean(c.title));
  const lastTitled = chapters.findLastIndex((c) => Boolean(c.title));
  const titledCount = chapters.filter((c) => Boolean(c.title)).length;
  let untitledBetween = 0;
  let untitledAfterFirst = 0;
  let hasSplitFilename = false;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].title) continue;
    if (firstTitled >= 0 && i > firstTitled) {
      untitledAfterFirst++;
      if (i < lastTitled) untitledBetween++;
      if (SPLIT_FILENAME.test(chapters[i].entry.name)) hasSplitFilename = true;
    }
  }
  const shouldMergeContinuations =
    titledCount >= 2 &&
    (hasSplitFilename || untitledBetween >= 1 || (chapters.length >= 16 && untitledAfterFirst >= chapters.length * 0.3));

  if (shouldMergeContinuations) {
    const merged = [];
    for (const ch of chapters) {
      const prev = merged[merged.length - 1];
      const canMerge =
        !ch.title &&
        prev &&
        prev.title &&
        !TOC_LIKE_TITLE.test(prev.title) &&
        ch.slices.length === 1 &&
        prev.bytes + ch.bytes <= MAX_MERGED_BYTES &&
        prev.slices.length < MAX_MERGED_SLICES;
      if (canMerge) {
        const head = await openingHeading(book, ch.slices[0], budget, headingCache);
        if (head && CHAPTER_HEADING.test(head)) {
          merged.push({ ...ch, title: head });
        } else {
          prev.slices.push(...ch.slices);
          prev.bytes += ch.bytes;
        }
      } else {
        merged.push(ch);
      }
    }
    chapters = merged;
  }

  // Stage 3B: Group page-per-file scanned EPUBs (many distinct tiny untitled files)
  if (distinctEntries >= 24 && chapters.length >= 24 && titledCount < chapters.length * 0.2) {
    const sizes = chapters.map((c) => c.bytes).sort((a, b) => a - b);
    const median = sizes[sizes.length >> 1] ?? 0;
    if (median < 6 * 1024) {
      const grouped = [];
      let current = null;
      let startPage = 1;
      for (let i = 0; i < chapters.length; i++) {
        const ch = chapters[i];
        const head = ch.title || (await openingHeading(book, ch.slices[0], budget, headingCache));
        const startsNew = Boolean(head && CHAPTER_HEADING.test(head));
        const full =
          current &&
          (current.bytes + ch.bytes > SCAN_GROUP_TARGET_BYTES || current.slices.length >= SCAN_GROUP_MAX_FILES);
        if (!current || startsNew || full) {
          if (current && !current.title) {
            current.title = current.slices.length === 1 ? `Page ${startPage}` : `Pages ${startPage}–${i}`;
          }
          startPage = i + 1;
          current = {
            entry: ch.entry,
            title: head || '',
            slices: [...ch.slices],
            bytes: ch.bytes
          };
          grouped.push(current);
        } else {
          current.slices.push(...ch.slices);
          current.bytes += ch.bytes;
        }
      }
      if (current && !current.title) {
        current.title =
          current.slices.length === 1 ? `Page ${startPage}` : `Pages ${startPage}–${chapters.length}`;
      }
      chapters = grouped;
    }
  }

  // Stage 4: Give remaining untitled chapters a readable heading title when one exists
  if (chapters.length <= 80) {
    for (const ch of chapters) {
      if (ch.title || ch.slices.length === 0) continue;
      const head = await openingHeading(book, ch.slices[0], budget, headingCache);
      if (head) ch.title = head;
    }
  }

  book.chapters = chapters.slice(0, MAX_CHAPTERS);
}

/** Reads and concatenates all slices of one logical chapter into plain text blocks. */
async function readChapterContent(book, chapter) {
  const slices = chapter.slices ?? [{ entry: chapter.entry }];
  const blocks = [];
  let chars = 0;
  let truncated = false;

  for (const slice of slices) {
    if (truncated) break;
    let source = book.docs.get(slice.entry);
    if (source === undefined) {
      source = await readDocument(book.archive, slice.entry);
      book.docs.set(slice.entry, source);
    }
    let piece = slice.from !== undefined || slice.to !== undefined ? source.slice(slice.from ?? 0, slice.to) : source;
    if (slice.prefix || slice.suffix) piece = `${slice.prefix || ''}${piece}${slice.suffix || ''}`;
    const part = extractBlocks(piece);
    for (const block of part.blocks) {
      if (blocks.length >= MAX_CHAPTER_BLOCKS || (block.text && chars >= MAX_CHAPTER_CHARS)) {
        truncated = true;
        break;
      }
      const room = MAX_CHAPTER_CHARS - chars;
      if (block.text.length > room) {
        const kept = cut(block.text, room);
        const italic = block.italic
          ?.map(([from, to]) => [from, Math.min(to, kept.length)])
          .filter(([from, to]) => from < to);
        if (kept) blocks.push({ type: block.type, text: kept, ...(italic?.length && { italic }) });
        chars = MAX_CHAPTER_CHARS;
        truncated = true;
        break;
      }
      blocks.push(block);
      chars += block.text.length;
    }
    if (part.truncated) truncated = true;
  }
  return { blocks, truncated };
}

// ── Metadata ──

function describeBook(metadata) {
  const refinements = readRefinements(metadata);
  const named = (name) =>
    metadata
      .filter((element) => element.name === name)
      .map((element) => ({
        attrs: element.attrs,
        text: singleLine(element.text),
        refined: (property) => refinements.get(`${element.attrs.id} ${property}`) ?? []
      }));
  const firstText = (name) => named(name).find(({ text }) => text)?.text ?? '';

  return {
    title: pickTitle(named('title')),
    author: pickAuthors(named('creator')),
    language: firstText('language'),
    publisher: firstText('publisher'),
    year: pickYear(named('date'), metadata),
    isbn: pickIsbn(named('identifier')),
    description: pickDescription(metadata),
    ...pickSeries(named('meta'))
  };
}

/** EPUB 3 says more about an element from a distance: <meta refines="#id" property="role">aut</meta>. */
function readRefinements(metadata) {
  const refinements = new Map();
  for (const { name, attrs, text } of metadata) {
    if (name !== 'meta' || !attrs.refines || !attrs.property) continue;
    const key = `${attrs.refines.trim().replace(/^#/, '')} ${attrs.property.trim()}`;
    if (!refinements.has(key)) refinements.set(key, []);
    refinements.get(key).push(singleLine(text));
  }
  return refinements;
}

function pickTitle(titles) {
  const filled = titles.filter(({ text }) => text);
  const main = filled.find((title) => title.refined('title-type').includes('main'));
  const untyped = filled.find((title) => title.refined('title-type').length === 0);
  return (main ?? untyped ?? filled[0])?.text ?? '';
}

/** Creators marked as authors or not marked at all; everyone listed when there are none of those. */
function pickAuthors(creators) {
  const people = creators
    .map((creator) => ({
      name: creator.text || creator.attrs['file-as'] || creator.refined('file-as')[0] || '',
      roles: [creator.attrs.role, ...creator.refined('role')].filter(Boolean)
    }))
    .filter(({ name }) => name);
  const authors = people.filter(({ roles }) => roles.length === 0 || roles.some((role) => /(^|\/)(aut|author)$/i.test(role.trim())));
  const names = (authors.length > 0 ? authors : people).map(({ name }) => name);
  return cut([...new Set(names)].join(', '), MAX_FIELD_CHARS);
}

function pickYear(dates, metadata) {
  const event = ({ attrs }) => String(attrs.event || '').trim().toLowerCase();
  const issued = metadata.filter(({ name, attrs }) => name === 'meta' && attrs.property?.trim() === 'dcterms:issued');
  const inOrder = [
    ...dates.filter((date) => event(date) === 'publication'),
    ...dates.filter((date) => event(date) === ''),
    ...issued,
    ...dates.filter((date) => /publi|issue/.test(event(date)))
  ];
  for (const { text } of inOrder) {
    const year = findYear(singleLine(text));
    if (year) return year;
  }
  return '';
}

/** Four digits on their own, or at the head of a compact 20140525. Calibre's "no date" is the year 101. */
function findYear(text) {
  const compact = text.match(/^(\d{4})(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])(?!\d)/)?.[1];
  const found = compact ? [compact] : [...text.matchAll(/(?<!\d)\d{4}(?!\d)/g)].map(([year]) => year);
  return found.find((year) => year >= '1000' && year <= '2199') ?? '';
}

function pickIsbn(identifiers) {
  const labelled = [];
  const bare = [];
  for (const { attrs, text, refined } of identifiers) {
    const clean = text.replace(/[\u2010-\u2015\u2212]/g, '-');
    const scheme = String(attrs.scheme || '').trim();
    // In the ONIX code list that EPUB 3 uses here, 02 is an ISBN-10 and 15 an ISBN-13.
    const saysIsbn = /isbn/i.test(scheme) || /^(?:urn:)?isbn/i.test(clean) || refined('identifier-type').some((type) => /^(?:02|15)$|isbn/i.test(type));
    if (saysIsbn) labelled.push(...clean.matchAll(/(?<![\dx])(?:97[89](?:[-\s]?\d){10}|\d(?:[-\s]?\d){8}[-\s]?[\dx])(?![-\s]?\d)/gi));
    // Without a label the whole identifier has to be the number, and ten digits
    // that belong to some other scheme are somebody else's catalog number.
    else if (/^97[89][\d\s-]+$/.test(clean) || (!scheme && /^\d[\d\s-]+x?$/i.test(clean))) bare.push([clean]);
  }
  const valid = [...labelled, ...bare].map(([number]) => number.replace(/[-\s]/g, '').toUpperCase()).filter(isIsbn);
  return valid.find((isbn) => isbn.length === 13) ?? valid[0] ?? '';
}

function isIsbn(number) {
  if (/^97[89]\d{10}$/.test(number)) {
    const sum = [...number].reduce((total, digit, i) => total + Number(digit) * (i % 2 === 0 ? 1 : 3), 0);
    return sum % 10 === 0;
  }
  // A row of zeros has a correct check digit too.
  if (!/^\d{9}[\dX]$/.test(number) || /^0+$/.test(number)) return false;
  const sum = [...number].reduce((total, digit, i) => total + (digit === 'X' ? 10 : Number(digit)) * (10 - i), 0);
  return sum % 11 === 0;
}

/**
 * The series a book belongs to: Calibre's own note, or else an EPUB 3
 * collection. A collection of another kind ("set") is a list somebody made.
 */
function pickSeries(metas) {
  const tidy = (number) => singleLine(String(number ?? '')).replace(/^(\d+)\.0+$/, '$1');
  const noted = (key) => metas.find(({ attrs }) => attrs.name?.trim().toLowerCase() === key)?.attrs.content;
  const calibre = singleLine(noted('calibre:series') ?? '');
  if (calibre) return { series: calibre, seriesNo: tidy(noted('calibre:series_index')) };

  const collection = metas.find((meta) => {
    const kinds = meta.refined('collection-type');
    return meta.attrs.property?.trim() === 'belongs-to-collection' && meta.text && (kinds.length === 0 || kinds.includes('series'));
  });
  return collection
    ? { series: collection.text, seriesNo: tidy(collection.refined('group-position')[0]) }
    : { series: '', seriesNo: '' };
}

/** Descriptions are often a web page's worth of markup, escaped or not. Its text is all we want. */
function pickDescription(metadata) {
  for (const { name, text, markup } of metadata) {
    if (name !== 'description') continue;
    const { blocks } = extractBlocks(markup || text);
    const plain = blocks.map((block) => block.text).filter(Boolean).join('\n');
    if (plain) return cut(plain, MAX_DESCRIPTION_CHARS);
  }
  return '';
}

// ── The first pages ──

const OPENING_CHARS = 9000;
const OPENING_PAGES = 40; // that many are looked through for the start of the story; a scan has one file per page
const OPENING_MS = 9000; // for as long as this, when they arrive slowly
const PROSE_CHARS = 140;
const FRONT_MATTER = new RegExp(
  '^(?:(?:the )?(?:half ?)?title ?page|half ?title|cover|copyright.*|imprint|colophon|uncopyright|(?:table of )?contents|' +
    '(?:list of )?(?:illustrations|plates|figures|maps)|dedication|epigraph|acknowledge?ments?|about the (?:author|publisher)|' +
    'also by .*|by the same author|praise.*|transcriber.*|(?:the )?(?:full )?project gutenberg.*|foreword|preface.*|introduct.*|' +
    'editor.*|publisher.*|bibliograph.*|a?\\s*note.*)$',
  'i'
);
const FIRST_CHAPTER = /^(?:(?:chapter|letter|part|book|act|stave|canto|volume|section)\s+(?:1|i|one|the first)(?![\p{L}\p{N}])|(?:1|i|one)(?:[.:]|$)|prologue)/iu;
// Everything above this line, and the line itself, is Project Gutenberg's own.
const GUTENBERG_START = /^\*{3}\s*START OF TH(?:E|IS) PROJECT GUTENBERG/i;
const GUTENBERG_END = /^\*{3}\s*END OF TH(?:E|IS) PROJECT GUTENBERG/i;

// The Internet Archive's scans start with a notice, and carry a line about every page that was hard to read.
const SCAN_NOTICE = /scanned and converted to EPUB format automatically/i;
const SCAN_LINE = /^The text on this page is estimated to be only [\d.]+% accurate$/i;
const LEGAL = /copyright|all rights reserved|\bISBN\b|printed (?:in|by)|published by/i;

const isProse = ({ type, text }) => type !== 'heading' && text.length >= PROSE_CHARS && !LEGAL.test(text.slice(0, 400));

/** Where a page of blocks turns into running text, with the headings just above it; -1 when it never does. */
function proseStart(blocks) {
  // One long paragraph alone is a dedication or a quotation as often as not.
  let at = blocks.findIndex(
    (block, i) => isProse(block) && (block.text.length >= 3 * PROSE_CHARS || blocks.slice(i + 1, i + 6).some(isProse))
  );
  if (at < 0) return -1;
  while (at > 0 && blocks[at - 1].type === 'heading') at -= 1;
  return at;
}

/**
 * Skips what stands before the story: cover, title page, contents, preface. The
 * first chapter by name is best; failing that, the first page of running text
 * that is not called front matter; failing that, the first page with any text.
 */
async function readOpening({ archive, chapters }) {
  const pages = [];
  const read = async (index) => {
    pages[index] ??= withoutNotices(extractBlocks(await readDocument(archive, chapters[index].entry)).blocks);
    return pages[index];
  };

  let start = null;
  let fallback = null;
  const named = chapters.slice(0, 3 * OPENING_PAGES).findIndex(({ title }) => FIRST_CHAPTER.test(title));
  const order = [...(named >= 0 ? [named] : []), ...chapters.keys()].slice(0, OPENING_PAGES);
  const giveUpAt = Date.now() + OPENING_MS;
  for (const index of order) {
    if (fallback && Date.now() > giveUpAt) break;
    const blocks = await read(index);
    // One file can hold the title page, the contents and the first chapter.
    const heading = blocks.findIndex(
      (block, i) => block.type === 'heading' && FIRST_CHAPTER.test(block.text) && blocks.slice(i + 1, i + 6).some(isProse)
    );
    const at = heading >= 0 ? heading : proseStart(blocks);
    if (at >= 0 && (heading >= 0 || !FRONT_MATTER.test(chapters[index].title))) {
      start = { index, at };
      break;
    }
    if (blocks.length > 0) fallback ??= { index, at: Math.max(0, at) };
  }
  start ??= fallback;
  if (!start) return { from: '', blocks: [] };

  const blocks = [];
  let room = OPENING_CHARS;
  for (let index = start.index; index < chapters.length && index < start.index + OPENING_PAGES && room > 0; index++) {
    if (blocks.length > 0 && Date.now() > giveUpAt) break;
    for (const block of (await read(index)).slice(index === start.index ? start.at : 0)) {
      if (room <= 0) break;
      blocks.push(block);
      room -= block.text.length;
    }
  }
  return { from: chapters[start.index].title, blocks };
}

/** A page without the words that a library put around the book. */
function withoutNotices(all) {
  if (all.some(({ text }) => SCAN_NOTICE.test(text))) return [];
  const blocks = all.filter(({ text }) => !SCAN_LINE.test(text));
  const start = blocks.findIndex(({ text }) => GUTENBERG_START.test(text));
  const end = blocks.findIndex(({ text }) => GUTENBERG_END.test(text));
  return blocks.slice(start + 1, end > start ? end : undefined);
}

// ── Cover ──

const LOOKS_LIKE_COVER = /(?<!dis|re|un|back[-_ ]?)cover/i;

async function hasUsableCover(book) {
  try {
    return (await readCover(book)) !== null;
  } catch {
    // A cover that is damaged or far too big should not stop the book itself.
    return false;
  }
}

/** Tries each candidate in order, falling back to the next usable raster image. A page without a picture leads nowhere. */
async function readCover(book) {
  const seen = new Set();
  for (const candidate of coverCandidates(book)) {
    const entry = isPage(candidate) ? await firstImage(book.archive, candidate.entry) : candidate.entry;
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    const data = await readEntry(book.archive, entry, MAX_COVER_BYTES);
    const ext = imageExtension(data);
    if (ext) return { ext, data };
  }
  return null;
}

function* coverCandidates({ archive, packageName, items, metadata, references }) {
  const all = [...items.values()].filter(({ entry }) => entry);
  yield* all.filter(({ properties }) => properties.includes('cover-image')).slice(0, 1);

  const id = metadata.find(({ name, attrs }) => name === 'meta' && attrs.name?.trim().toLowerCase() === 'cover')?.attrs.content;
  // Some books put the file name where the item's id belongs.
  const named = id && all.find((item) => item.id === id || item.href === id);
  if (named) yield named;

  const reference = references.find(({ type }) => /cover/i.test(type || ''));
  const entry = reference && findEntry(archive, packageName, reference.href);
  if (entry) yield all.find((item) => item.entry === entry) ?? { type: '', entry };

  const looksRight = all.filter((item) => LOOKS_LIKE_COVER.test(item.id) || LOOKS_LIKE_COVER.test(item.href.split('/').pop()));
  yield* looksRight.filter(({ type }) => /^image\/(?!svg)/.test(type)).slice(0, 1);
  yield* looksRight.filter(isPage).slice(0, 1);
}

async function firstImage(archive, page) {
  for (const { type, name, attrs } of tokenize(await readDocument(archive, page))) {
    if (type !== 'open' || (name !== 'img' && name !== 'image')) continue;
    const entry = findEntry(archive, page.name, name === 'img' ? attrs.src : attrs.href);
    if (entry && entry !== page) return entry;
  }
  return null;
}

/** Judged by the first bytes; the name and the declared type can say anything. */
function imageExtension(data) {
  const head = data.toString('latin1', 0, 12);
  if (head.startsWith('\xff\xd8\xff')) return '.jpg';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return '.png';
  if (head.startsWith('GIF8')) return '.gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return '.webp';
  return '';
}

// ── Chapter text ──

const BLOCK_ELEMENTS = new Set(('address article aside blockquote body caption center dd details dialog dir div dl dt fieldset ' +
  'figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li main menu nav ol p pre section summary ' +
  'table tbody td tfoot th thead tr ul').split(' '));
const HIDDEN_ELEMENTS = new Set(('head title script style svg math template noscript iframe object audio video canvas ' +
  'button select textarea datalist output progress meter').split(' '));
const HEADING = /^h[1-6]$/;
const ITALIC_ELEMENTS = new Set(['em', 'i', 'cite', 'dfn', 'var']);
// These stand in for the tags while a paragraph is put together, and are looked up again at its end.
const ITALIC_ON = '\ue000';
const ITALIC_OFF = '\ue001';
const ITALIC_MARKS = /[\ue000\ue001]/g;
const HAS_TEXT = /[^\s\u00ad\u200b-\u200f\u2060]/;
// A line of ornaments between scenes: "* * *", "***", "⁂", "———".
const SCENE_BREAK = /^(?:\*|[⁂❦❧☙✻✽❖]|(?:[*•·~#_–—⁂❦❧☙✻✽❖-]\s*){3,})$/;

/**
 * Where the italics of a paragraph lie in its tidied text. Tidying only ever
 * takes white space out, so the two can be walked side by side.
 */
function italicRuns(marked, text) {
  const runs = [];
  let at = 0;
  let depth = 0;
  let from = 0;
  const close = () => {
    if (at > from) runs.push([from, at]);
  };
  for (const char of marked) {
    if (char === ITALIC_ON) {
      if (depth++ === 0) from = at;
    } else if (char === ITALIC_OFF) {
      if (depth > 0 && --depth === 0) close();
    } else if (text.startsWith(char, at)) at += char.length;
  }
  if (depth > 0) close(); // never closed: the paragraph's end closes it
  return runs;
}

/**
 * Turns a page into blocks of plain text. A block ends wherever a block-level
 * element starts or ends, so unclosed and badly nested tags still come out as
 * separate paragraphs. Italics are kept beside the text, as [start, end] pairs.
 */
function extractBlocks(source) {
  const blocks = [];
  let room = MAX_CHAPTER_CHARS;
  let truncated = false;
  let parts = [];
  let hasItalics = false;
  let inHeading = false;
  let inPre = false;
  let quoteDepth = 0;
  let hidden = ''; // the element whose contents are being ignored
  let hiddenDepth = 0;

  const add = (type, text, italic = []) => {
    if (blocks.length >= MAX_CHAPTER_BLOCKS || (text && room === 0)) {
      truncated = true;
      return;
    }
    const kept = cut(text, room);
    truncated = kept.length < text.length;
    const runs = italic.map(([from, to]) => [from, Math.min(to, kept.length)]).filter(([from, to]) => from < to);
    if (kept || type === 'break') blocks.push({ type, text: kept, ...(runs.length > 0 && { italic: runs }) });
    room = truncated ? 0 : room - kept.length;
  };
  const flush = () => {
    if (parts.length === 0) return;
    const marked = parts.join('');
    const joined = hasItalics ? marked.replace(ITALIC_MARKS, '') : marked;
    const text = (inPre ? joined : joined.replace(/ {2,}/g, ' ').replace(/ ?\n ?/g, '\n')).trim();
    const italic = hasItalics ? italicRuns(marked, text) : [];
    parts = [];
    hasItalics = false;
    if (!HAS_TEXT.test(text)) return;
    if (inHeading) add('heading', text, italic);
    else if (text.length <= 40 && SCENE_BREAK.test(text)) add('break', '');
    else add(quoteDepth > 0 ? 'quote' : 'paragraph', text, italic);
  };

  for (const token of tokenize(source)) {
    if (truncated) break;
    const { type, name } = token;
    if (hidden) {
      if (type === 'open' && name === 'body' && hidden === 'head') hidden = ''; // </head> is missing
      else {
        if (name === hidden && !token.selfClosing) hiddenDepth += type === 'open' ? 1 : -1;
        if (hiddenDepth === 0) hidden = '';
        continue;
      }
    }
    if (type === 'text') {
      const text = token.text.replace(ITALIC_MARKS, '');
      parts.push(inPre ? text.replace(/\r\n?/g, '\n') : collapseSpace(text));
    } else if (type === 'open' && HIDDEN_ELEMENTS.has(name)) {
      if (!token.selfClosing) {
        hidden = name;
        hiddenDepth = 1;
      }
    } else if (name === 'br') {
      if (type === 'open') parts.push('\n');
    } else if (ITALIC_ELEMENTS.has(name)) {
      if (token.selfClosing) continue;
      parts.push(type === 'open' ? ITALIC_ON : ITALIC_OFF);
      hasItalics = true;
    } else if (BLOCK_ELEMENTS.has(name)) {
      flush();
      const opens = type === 'open' && !token.selfClosing;
      if (HEADING.test(name)) inHeading = opens;
      else if (name === 'p') inHeading = false; // a heading somebody forgot to close
      else if (name === 'pre') inPre = opens;
      else if (name === 'blockquote' && (opens || type === 'close')) quoteDepth = Math.max(0, quoteDepth + (opens ? 1 : -1));
      else if (name === 'hr' && type === 'open') add('break', '');
    }
  }
  if (!truncated) flush();
  // Rules with nothing between them are decoration on a page without text.
  return { blocks: blocks.some(({ text }) => text) ? blocks : [], truncated };
}
