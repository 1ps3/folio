// The EPUB reader, against books built in memory: well-made ones, sloppy ones,
// and files made to hurt the server. After every single read the file handle
// must be closed again, whether the read worked or not.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import zlib from 'node:zlib';
import { UserError } from '../server/errors.mjs';
import { readEpubChapter, readEpubCover, readEpubInfo } from '../server/epub.mjs';
import { removeDir, tinyEpub, tinyJpeg } from './helpers.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-epub-'));
after(() => removeDir(dir));

const NOT_READABLE = 'This file is not a readable EPUB.';
const DAMAGED = 'This EPUB is damaged and cannot be opened.';
const TOO_LARGE = 'Part of this EPUB is too large for Folio to open.';
const PROTECTED = 'This EPUB is copy-protected, so Folio cannot read it.';
const MB = 1024 * 1024;

const JPEG = tinyJpeg();
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF\x20\0\0\0WEBPVP8 ', 'latin1'), Buffer.alloc(20, 1)]);
const GIF = Buffer.from('GIF89a\x01\0\x01\0\0\0\0;', 'latin1');

// ── Building books ──

/**
 * A ZIP writer that can lie. Each entry is { name, data } plus, optionally:
 *   store        keep the data uncompressed
 *   descriptor   sizes follow the data instead of being in the local header
 *   packed       ready-made compressed bytes
 *   rawName      the name as bytes; utf8: set the UTF-8 name flag
 *   central      overrides for the directory: { flags, method, crc, compressedSize, size, offset }
 */
function buildZip(entries, { comment = '', end = {} } = {}) {
  const chunks = [];
  const directory = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const packed = entry.packed ?? (entry.store ? data : zlib.deflateRawSync(data));
    const name = entry.rawName ?? Buffer.from(entry.name);
    const facts = {
      flags: (entry.descriptor ? 8 : 0) | (entry.utf8 ? 0x800 : 0),
      method: entry.store ? 0 : 8,
      crc: zlib.crc32(data),
      compressedSize: packed.length,
      size: data.length,
      offset,
      ...entry.central
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(facts.flags, 6);
    local.writeUInt16LE(facts.method, 8);
    if (!entry.descriptor) {
      local.writeUInt32LE(facts.crc, 14);
      local.writeUInt32LE(packed.length, 18);
      local.writeUInt32LE(data.length, 22);
    }
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(entry.descriptor ? 16 : 0);
    if (entry.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(facts.crc, 4);
      descriptor.writeUInt32LE(packed.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    chunks.push(local, name, packed, descriptor);
    offset += 30 + name.length + packed.length + descriptor.length;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(facts.flags, 8);
    central.writeUInt16LE(facts.method, 10);
    central.writeUInt32LE(facts.crc, 16);
    central.writeUInt32LE(facts.compressedSize, 20);
    central.writeUInt32LE(facts.size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(facts.offset, 42);
    directory.push(central, name);
  }
  const directoryBytes = Buffer.concat(directory);
  const facts = { count: entries.length, size: directoryBytes.length, offset, disk: 0, ...end };
  const record = Buffer.alloc(22);
  record.writeUInt32LE(0x06054b50, 0);
  record.writeUInt16LE(facts.disk, 4);
  record.writeUInt16LE(facts.count, 8);
  record.writeUInt16LE(facts.count, 10);
  record.writeUInt32LE(facts.size, 12);
  record.writeUInt32LE(facts.offset, 16);
  record.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...chunks, directoryBytes, record, Buffer.from(comment, 'latin1')]);
}

const CONTAINER = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
const XHTML = 'application/xhtml+xml';

const page = (body) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Head title</title></head><body>${body}</body></html>`;

/**
 * The entries of a book. pages: { 'one.xhtml': body } become the spine, in order.
 * Any part can be replaced: metadata, manifest, spine, guide, opf, container, extra.
 */
function bookEntries(parts = {}) {
  const { metadata = '<dc:title>Book</dc:title>', pages = { 'one.xhtml': '<p>One.</p>' }, manifest = '', guide = '', extra = [] } = parts;
  const names = Object.keys(pages);
  const items = names.map((name, i) => `<item id="p${i}" href="${name}" media-type="${XHTML}"/>`).join('');
  const spine = parts.spine ?? `<spine toc="ncx">${names.map((_, i) => `<itemref idref="p${i}"/>`).join('')}</spine>`;
  const opf = parts.opf ?? `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf"
    xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0"><metadata>${metadata}</metadata>
    <manifest>${items}${manifest}</manifest>${spine}${guide}</package>`;
  return [
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'META-INF/container.xml', data: parts.container ?? CONTAINER },
    { name: 'OEBPS/content.opf', data: opf },
    ...names.map((name) => ({ name: `OEBPS/${name}`, data: page(pages[name]) })),
    ...extra
  ];
}

// The module opens files through this same object, so every handle can be watched.
const handles = [];
const realOpen = fs.promises.open;
fs.promises.open = async (...args) => {
  const handle = await realOpen(...args);
  handles.push(handle);
  return handle;
};

let counter = 0;

/** Writes the file, uses it, checks that nothing is left open, and deletes it. */
async function withFile(bytes, use) {
  const file = path.join(dir, `book-${counter++}.epub`);
  fs.writeFileSync(file, bytes);
  try {
    return await use(file);
  } finally {
    const opened = handles.splice(0);
    assert.ok(opened.length > 0, 'the watch on file handles does not work');
    assert.ok(opened.every(({ fd }) => fd === -1), 'a handle on the book was left open');
    fs.unlinkSync(file);
  }
}

const book = (parts) => buildZip(bookEntries(parts));
const infoOf = (parts) => withFile(book(parts), readEpubInfo);
const coverOf = (parts) => withFile(book(parts), readEpubCover);
const describedBy = (metadata) => infoOf({ metadata });
const chapterOf = (parts, index = 0) => withFile(book(parts), (file) => readEpubChapter(file, index));

/** The blocks of one page, as short 'type:text' strings. */
async function blocksOf(body) {
  const { blocks } = await chapterOf({ pages: { 'one.xhtml': body } });
  return blocks.map(({ type, text }) => `${type}:${text}`);
}

async function assertRefused(bytes, message, read = readEpubInfo, statusCode = 422) {
  await withFile(bytes, (file) =>
    assert.rejects(read(file), (err) => {
      assert.ok(err instanceof UserError, `a raw ${err.name} escaped: ${err.message}`);
      assert.equal(err.message, message);
      assert.equal(err.statusCode, statusCode);
      return true;
    }));
}

const readFirst = (file) => readEpubChapter(file, 0);

// ── Whole books ──

describe('whole books', () => {
  test('an EPUB 3 book gives every field', async () => {
    const parts = {
      metadata: `<dc:identifier id="uid">urn:uuid:0b0b7bd2-5a4f-4f0e-9d2f-1f7c0a4d2b11</dc:identifier>
        <dc:identifier>urn:isbn:978-0-14-143951-8</dc:identifier>
        <dc:title id="t1">Pride &amp; Prejudice</dc:title><dc:creator id="c1">Jane Austen</dc:creator>
        <meta refines="#c1" property="role" scheme="marc:relators">aut</meta>
        <dc:language>en-GB</dc:language><dc:publisher>T. Egerton</dc:publisher><dc:date>1813-01-28</dc:date>
        <meta property="dcterms:modified">2020-02-02T00:00:00Z</meta>
        <dc:description>&lt;p&gt;A &lt;i&gt;novel&lt;/i&gt;&lt;br/&gt;of manners.&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;</dc:description>`,
      pages: { 'one.xhtml': '<h1>One</h1><p>First.</p>', 'two.xhtml': '<p>Second.</p>' },
      manifest: `<item id="nav" href="nav.xhtml" media-type="${XHTML}" properties="nav"/>
        <item id="pic" href="art.bin" media-type="image/jpeg" properties="cover-image"/>`,
      extra: [
        {
          name: 'OEBPS/nav.xhtml',
          data: page(`<nav epub:type="toc"><ol><li><a href="one.xhtml">Chapter <b>One</b></a></li>
            <li><a href="two.xhtml">Chapter Two</a></li></ol></nav>`)
        },
        { name: 'OEBPS/art.bin', data: JPEG, store: true }
      ]
    };
    assert.deepEqual(await infoOf(parts), {
      title: 'Pride & Prejudice',
      author: 'Jane Austen',
      language: 'en-GB',
      publisher: 'T. Egerton',
      year: '1813',
      isbn: '9780141439518',
      description: 'A novel\nof manners.',
      series: '',
      seriesNo: '',
      hasCover: true,
      chapters: [{ index: 0, title: 'Chapter One' }, { index: 1, title: 'Chapter Two' }]
    });
    assert.deepEqual(await coverOf(parts), { ext: '.jpg', data: JPEG });
    assert.deepEqual(await chapterOf(parts, 1), {
      index: 1, title: 'Chapter Two', chapterCount: 2, blocks: [{ type: 'paragraph', text: 'Second.' }], truncated: false
    });
  });

  test('an EPUB 2 book gives every field', async () => {
    const parts = {
      metadata: `<dc:title>Emma</dc:title><dc:creator opf:role="aut" opf:file-as="Austen, Jane">Jane Austen</dc:creator>
        <dc:creator opf:role="ill">Hugh Thomson</dc:creator><dc:language>en</dc:language><dc:publisher>John Murray</dc:publisher>
        <dc:date opf:event="modification">2009-01-01</dc:date><dc:date opf:event="publication">1815</dc:date>
        <dc:identifier opf:scheme="ISBN">0-8044-2957-X</dc:identifier><dc:description>A comedy.</dc:description>
        <meta name="cover" content="img"/>`,
      manifest: '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="img" href="i/front.png" media-type="image/png"/>',
      extra: [
        { name: 'OEBPS/i/front.png', data: PNG },
        {
          name: 'OEBPS/toc.ncx',
          data: `<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
            <ncx:ncx xmlns:ncx="x"><ncx:docTitle><ncx:text>Emma</ncx:text></ncx:docTitle><ncx:navMap><ncx:navPoint>
            <ncx:navLabel><ncx:text>Volume I</ncx:text></ncx:navLabel><ncx:content src="one.xhtml#top"/>
            </ncx:navPoint></ncx:navMap></ncx:ncx>`
        }
      ]
    };
    assert.deepEqual(await infoOf(parts), {
      title: 'Emma',
      author: 'Jane Austen',
      language: 'en',
      publisher: 'John Murray',
      year: '1815',
      isbn: '080442957X',
      description: 'A comedy.',
      series: '',
      seriesNo: '',
      hasCover: true,
      chapters: [{ index: 0, title: 'Volume I' }]
    });
    assert.deepEqual(await coverOf(parts), { ext: '.png', data: PNG });
  });

  test('a book that says nothing gives empty strings', async () => {
    assert.deepEqual(await describedBy(''), {
      title: '', author: '', language: '', publisher: '', year: '', isbn: '', description: '', series: '', seriesNo: '', hasCover: false,
      chapters: [{ index: 0, title: '' }]
    });
    assert.equal(await coverOf({}), null);
  });
});

describe('the series a book belongs to', () => {
  const seriesOf = async (metadata) => {
    const { series, seriesNo } = await describedBy(metadata);
    return [series, seriesNo];
  };

  test('from Calibre', async () => {
    assert.deepEqual(await seriesOf('<meta name="calibre:series" content="The Expanse"/><meta name="calibre:series_index" content="2.0"/>'), ['The Expanse', '2']);
    assert.deepEqual(await seriesOf('<meta name="calibre:series" content="The Expanse"/><meta name="calibre:series_index" content="2.5"/>'), ['The Expanse', '2.5']);
  });

  test('from an EPUB 3 collection, unless it is only a list the book is on', async () => {
    const collection = (id, name, kind, position) => `<meta property="belongs-to-collection" id="${id}">${name}</meta>
      <meta refines="#${id}" property="collection-type">${kind}</meta><meta refines="#${id}" property="group-position">${position}</meta>`;
    assert.deepEqual(await seriesOf(collection('a', 'Best Novels', 'set', 7) + collection('b', 'Barsetshire', 'series', 3)), ['Barsetshire', '3']);
    assert.deepEqual(await seriesOf(collection('a', 'Best Novels', 'set', 7)), ['', '']);
  });
});

describe('italics in a chapter', () => {
  const read = async (html) => {
    const [block] = (await chapterOf({ pages: { 'one.xhtml': html } })).blocks;
    return (block.italic ?? []).map(([from, to]) => block.text.slice(from, to));
  };

  test('are marked by where they stand in the tidied text', async () => {
    assert.deepEqual(await read('<p>  She   read <i> Emma </i>  and <em>wept <i>a</i> little</em>.</p>'), ['Emma ', 'wept a little']);
    assert.deepEqual(await read('<p>No end <em>in sight</p>'), ['in sight']);
    assert.deepEqual(await read('<p>Nothing <i></i> at all</p>'), []);
    assert.deepEqual(await read('<p>\ue000Private\ue001 <i>marks</i> 🎩 <i>hat</i></p>'), ['marks', 'hat']);
  });
});

// ── Metadata ──

describe('metadata', () => {
  const field = async (name, metadata) => (await describedBy(metadata))[name];
  const role = (id, value) => `<meta refines="#${id}" property="role">${value}</meta>`;
  const titleType = (id, value) => `<meta refines="#${id}" property="title-type">${value}</meta>`;

  test('authors', async () => {
    const cases = [
      ['<dc:creator>Terry Pratchett</dc:creator><dc:creator>Neil Gaiman</dc:creator>', 'Terry Pratchett, Neil Gaiman'],
      [`<dc:creator id="a">Ann</dc:creator><dc:creator id="b">Bob</dc:creator>${role('a', 'trl')}${role('b', 'aut')}`, 'Bob'],
      ['<dc:creator opf:role="edt">Only Editor</dc:creator>', 'Only Editor'],
      ['<dc:creator opf:role="ill">Drawer</dc:creator><dc:creator>Writer</dc:creator>', 'Writer'],
      [`<dc:creator id="a">Both</dc:creator>${role('a', 'edt')}${role('a', 'aut')}`, 'Both'],
      ['<dc:creator>Same</dc:creator><dc:creator>Same</dc:creator>', 'Same'],
      ['<dc:creator opf:file-as="Austen, Jane"></dc:creator>', 'Austen, Jane'],
      ['<dc:creator opf:file-as="Austen, Jane">\n  Jane\n  Austen </dc:creator>', 'Jane Austen'],
      ["<creator role='aut'>Unprefixed</creator>", 'Unprefixed'],
      ['<dc:contributor>Helper</dc:contributor>', '']
    ];
    for (const [metadata, expected] of cases) assert.equal(await field('author', metadata), expected, metadata);
  });

  test('titles', async () => {
    const cases = [
      [`<dc:title id="s">A Subtitle</dc:title><dc:title id="m">The Main One</dc:title>${titleType('s', 'subtitle')}${titleType('m', 'main')}`, 'The Main One'],
      [`<dc:title id="s">Series</dc:title><dc:title>Book</dc:title>${titleType('s', 'collection')}`, 'Book'],
      ['<dc:title/><dc:title>First</dc:title><dc:title>Second</dc:title>', 'First'],
      ['<title>No prefix</title>', 'No prefix'],
      ['<dc:title><![CDATA[Q & A <1>]]></dc:title>', 'Q & A <1>'],
      ['<dc:title>Before <!-- <dc:title>not me</dc:title> --> after</dc:title>', 'Before after'],
      ['<dc:title>Unclosed<dc:creator>X</dc:creator>', 'Unclosed'],
      [`<dc:title>${'long '.repeat(1000)}</dc:title>`, 'long '.repeat(100).trim()]
    ];
    for (const [metadata, expected] of cases) assert.equal(await field('title', metadata), expected, metadata);
  });

  test('years', async () => {
    const cases = [
      ['1999', '1999'], ['2014-05-25T00:00:00Z', '2014'], ['28/01/1813', '1813'], ['January 28, 1813', '1813'], ['20140525', '2014'],
      ['c1951.', '1951'], ['0101-01-01T00:00:00+00:00', ''], ['123456', ''], ['unknown', ''], ['', '']
    ];
    for (const [date, expected] of cases) assert.equal(await field('year', `<dc:date>${date}</dc:date>`), expected, date);
    assert.equal(await field('year', '<dc:date opf:event="modification">2011</dc:date>'), '');
    assert.equal(await field('year', '<meta property="dcterms:modified">2011</meta><meta property="dcterms:issued">1987-02</meta>'), '1987');
  });

  test('ISBNs', async () => {
    const id = (text, attrs = '') => `<dc:identifier ${attrs}>${text}</dc:identifier>`;
    const cases = [
      [id('9780141439518'), '9780141439518'],
      [id('978-0-14-143951-8'), '9780141439518'],
      [id('978 0 14 143951 8', 'opf:scheme="isbn"'), '9780141439518'],
      [id('978–0–14–143951–8'), '9780141439518'],
      [id('URN:ISBN:9780141439518'), '9780141439518'],
      [id('ISBN-13: 978-0141439518 (paperback)'), '9780141439518'],
      [id('ISBN-13 9780141439518'), '9780141439518'],
      [id('isbn:080442957x'), '080442957X'],
      [id('ISBN-10 0-8044-2957-X'), '080442957X'],
      [id('0141439513'), '0141439513'],
      [id('0141439513', 'opf:scheme="ISBN"') + id('9780141439518', 'opf:scheme="ISBN"'), '9780141439518'],
      [`${id('0141439513', 'id="i"')}<meta refines="#i" property="identifier-type" scheme="onix:codelist5">02</meta>`, '0141439513'],
      // None of these is one.
      [id('9780141439519'), ''],
      [id('0141439514', 'opf:scheme="ISBN"'), ''],
      [id('0141439513', 'opf:scheme="AMAZON"'), ''],
      [id('0000000000', 'opf:scheme="ISBN"'), ''],
      [id('urn:uuid:97801414-3951-8000-8000-978014143951'), ''],
      [id('urn:uuid:9780141439518'), ''],
      [id('https://example.org/book/9780141439518'), ''],
      [id('19780141439518', 'opf:scheme="ISBN"'), '']
    ];
    for (const [metadata, expected] of cases) assert.equal(await field('isbn', metadata), expected, metadata);
  });

  test('descriptions lose their markup and are cut at 2000 characters', async () => {
    const describe = (inside) => field('description', `<dc:description>${inside}</dc:description>`);
    assert.equal(await describe('<p>Real <b>markup</b></p><p>Two &lt; three</p>'), 'Real markup\nTwo < three');
    assert.equal(await describe('<![CDATA[<div>In <em>CDATA</em></div>]]>'), 'In CDATA');
    assert.equal((await describe('word '.repeat(2000))).length, 1999); // 2000 less the space at the cut
    const emoji = await describe(`x${'😀'.repeat(1500)}`);
    assert.equal(emoji.length, 1999);
    assert.ok(emoji.isWellFormed());
  });
});

// ── Cover ──

describe('cover', () => {
  const image = (id, href, more = '') => `<item id="${id}" href="${href}" media-type="image/jpeg" ${more}/>`;
  const file = (name, data) => ({ name: `OEBPS/${name}`, data });
  const declared = image('x', 'a.jpg', 'properties="cover-image"');

  test('the type comes from the bytes, whatever the name and the manifest say', async () => {
    for (const [data, ext] of [[JPEG, '.jpg'], [PNG, '.png'], [WEBP, '.webp'], [GIF, '.gif']]) {
      assert.deepEqual(await coverOf({ manifest: declared, extra: [file('a.jpg', data)] }), { ext, data });
    }
  });

  test('every way a book can point at its cover', async () => {
    const routes = {
      'meta with an id': { metadata: '<meta content="x" name="cover"/>', manifest: image('x', 'a.jpg') },
      'prefixed meta': { metadata: '<opf:meta name="cover" content="x"/>', manifest: image('x', 'a.jpg') },
      'meta with a file name': { metadata: '<meta name="cover" content="a.jpg"/>', manifest: image('x', 'a.jpg') },
      'guide to an image': { manifest: image('x', 'a.jpg'), guide: '<guide><reference type="cover" href="a.jpg"/></guide>' },
      'guide to a page': { guide: '<guide><reference type="cover" href="pages/front.xhtml#x"/></guide>' },
      'guide to an SVG wrapper': { guide: '<guide><reference type="cover" href="pages/svg.xhtml"/></guide>' },
      'meta to a page': { metadata: '<meta name="cover" content="c"/>', manifest: `<item id="c" href="pages/front.xhtml" media-type="${XHTML}"/>` },
      'an id that looks right': { manifest: image('my-cover', 'a.jpg') },
      'a file name that looks right': { manifest: image('x', 'Cover%20art.jpg') },
      'a page that looks right': { manifest: `<item id="coverpage" href="pages/front.xhtml" media-type="${XHTML}"/>` },
      'a meta that leads nowhere': { metadata: '<meta name="cover" content="gone"/>', manifest: image('cover', 'a.jpg') }
    };
    const extra = [
      file('a.jpg', JPEG),
      file('Cover art.jpg', JPEG),
      file('pages/front.xhtml', page('<img alt="x" src="data:image/png;base64,AAAA"/><img src="../a.jpg"/><img src="../b.jpg"/>')),
      file('pages/svg.xhtml', page('<svg:svg xmlns:svg="s"><svg:image xlink:href="../a.jpg"/></svg:svg>'))
    ];
    for (const [name, parts] of Object.entries(routes)) {
      assert.deepEqual(await coverOf({ ...parts, extra }), { ext: '.jpg', data: JPEG }, name);
      assert.equal((await infoOf({ ...parts, extra })).hasCover, true, name);
    }
  });

  test('something that is not a picture is no cover', async () => {
    for (const data of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html>hello</html>', '']) {
      const parts = { manifest: declared, extra: [file('a.jpg', data)] };
      assert.equal(await coverOf(parts), null);
      assert.equal((await infoOf(parts)).hasCover, false);
    }
    assert.equal(await coverOf({ manifest: declared }), null, 'the file is not there');
    const misleading = {
      manifest: image('x', 'discover.jpg') + image('y', 'back-cover.jpg'),
      extra: [file('discover.jpg', JPEG), file('back-cover.jpg', JPEG)]
    };
    assert.equal(await coverOf(misleading), null);
  });

  test('a cover that is too large or damaged is refused, and the book still opens', async () => {
    const cases = [
      [{ data: Buffer.concat([JPEG, Buffer.alloc(12 * MB)]) }, TOO_LARGE],
      [{ data: JPEG, packed: Buffer.from('not deflate data at all') }, DAMAGED],
      [{ data: JPEG, store: true, central: { crc: 1 } }, DAMAGED]
    ];
    for (const [entry, message] of cases) {
      const bytes = book({ manifest: declared, extra: [{ name: 'OEBPS/a.jpg', ...entry }] });
      await assertRefused(bytes, message, readEpubCover);
      const info = await withFile(bytes, readEpubInfo);
      assert.equal(info.hasCover, false);
      assert.equal(info.title, 'Book');
    }
  });
});

// ── Reading order and table of contents ──

describe('chapters', () => {
  const nav = (links, name = 'nav.xhtml') => ({
    manifest: `<item id="nav" href="${name}" media-type="${XHTML}" properties="scripted nav"/>`,
    extra: [{ name: `OEBPS/${name}`, data: page(links) }]
  });
  const titles = async (parts) => (await infoOf(parts)).chapters.map(({ title }) => title);

  test('titles find their document through fragments, escapes, folders and wrong case', async () => {
    const pages = {
      'text/one.xhtml': '', 'text/two two.xhtml': '', 'text/Three.xhtml': '', 'text/é.xhtml': '', 'text/100%.xhtml': '', 'text/never.xhtml': ''
    };
    const contents = nav(`
      <nav epub:type="landmarks"><a href="../text/one.xhtml">Start reading</a></nav>
      <nav epub:type="toc" id="toc"><ol>
        <li><a href="../text/one.xhtml#a"> The
          <span>First</span> </a><ol><li><a href="../text/one.xhtml#b">Section</a></li></ol></li>
        <li><a href='../text/two%20two.xhtml'>Second</a></li>
        <li><a href="./../text/./THREE.XHTML">Third</a></li>
        <li><a href="../text/%C3%A9.xhtml">Fourth &amp; more</a></li>
        <li><a href="../text/100%.xhtml">Fifth</a></li>
        <li><a href="../../../text/never.xhtml">Outside</a></li>
        <li><a href="https://example.org/text/never.xhtml">Elsewhere</a></li>
      </ol></nav>
      <nav epub:type="page-list"><a href="../text/never.xhtml">Page 9</a></nav>`, 'nav/nav.xhtml');
    assert.deepEqual(await titles({ pages, ...contents }), ['The First', 'Second', 'Third', 'Fourth & more', 'Fifth', '']);
  });

  test('an untyped nav is used, and an empty one falls back to the NCX', async () => {
    assert.deepEqual(await titles(nav('<nav><a href="one.xhtml">Plain</a></nav>')), ['Plain']);
    const empty = nav('<nav epub:type="toc"></nav>');
    const ncx = `<ncx><navMap><navPoint><navLabel><text>Outer</text></navLabel><content src="gone.xhtml"/>
      <navPoint><navLabel><text>Inner</text></navLabel><content src="one.xhtml#x"/></navPoint></navPoint></navMap>
      <pageList><pageTarget><navLabel><text>12</text></navLabel><content src="two.xhtml"/></pageTarget></pageList></ncx>`;
    assert.deepEqual(await titles({
      pages: { 'one.xhtml': '', 'two.xhtml': '' },
      manifest: `${empty.manifest}<item id="t" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
      extra: [...empty.extra, { name: 'OEBPS/toc.ncx', data: ncx }]
    }), ['Inner', '']);
  });

  test('only readable XHTML documents in the main reading order are chapters', async () => {
    const parts = {
      pages: { 'one.xhtml': '<p>1</p>', 'notes.xhtml': '<p>n</p>', 'two.xhtml': '<p>2</p>' },
      manifest: `<item id="svg" href="a.svg" media-type="image/svg+xml"/><item id="gone" href="gone.xhtml" media-type="${XHTML}"/>
        <item id="old" href="old.htm" media-type="text/html"/>`,
      spine: `<spine><itemref idref="p0"/><itemref idref="p1" linear="no"/><itemref idref="svg"/><itemref idref="gone"/>
        <itemref idref="nobody"/><itemref idref="p2" linear="yes"/><itemref idref="old"/></spine>`,
      extra: [{ name: 'OEBPS/a.svg', data: '<svg/>' }, { name: 'OEBPS/old.htm', data: 'old' }]
    };
    assert.deepEqual((await infoOf(parts)).chapters.map(({ index }) => index), [0, 1, 2]);
    assert.equal((await chapterOf(parts, 1)).blocks[0].text, '2');
    assert.equal((await chapterOf(parts, 2)).blocks[0].text, 'old');
  });

  test('at most 1000 chapters are listed', async () => {
    const parts = { spine: `<spine>${'<itemref idref="p0"/>'.repeat(1200)}</spine>` };
    assert.equal((await infoOf(parts)).chapters.length, 1000);
    assert.equal((await chapterOf(parts, 999)).chapterCount, 1000);
    await assertRefused(book(parts), 'That chapter does not exist.', (file) => readEpubChapter(file, 1000), 404);
  });

  test('a chapter number that does not exist is a 404', async () => {
    for (const index of [-1, 1, 0.5, NaN, Infinity, '0', null, undefined]) {
      await assertRefused(book(), 'That chapter does not exist.', (file) => readEpubChapter(file, index), 404);
    }
  });

  test('a single file with TOC #fragment anchors splits into separate chapters', async () => {
    const parts = {
      pages: {
        'book.xhtml': `
          <h2 id="ch1">Chapter I</h2><p>First chapter text.</p>
          <h2><a id="ch2"></a>Chapter II</h2><p>Second chapter text.</p>
          <div id="ch3"><h2>Chapter III</h2><p>Third chapter text.</p></div>`
      },
      ...nav(`<nav epub:type="toc"><ol>
        <li><a href="book.xhtml#ch1">Chapter I</a></li>
        <li><a href="book.xhtml#ch2">Chapter II</a></li>
        <li><a href="book.xhtml#ch3">Chapter III</a></li>
      </ol></nav>`)
    };
    assert.deepEqual(await titles(parts), ['Chapter I', 'Chapter II', 'Chapter III']);
    assert.deepEqual((await chapterOf(parts, 0)).blocks.map((b) => `${b.type}:${b.text}`), ['heading:Chapter I', 'paragraph:First chapter text.']);
    assert.deepEqual((await chapterOf(parts, 1)).blocks.map((b) => `${b.type}:${b.text}`), ['heading:Chapter II', 'paragraph:Second chapter text.']);
    assert.deepEqual((await chapterOf(parts, 2)).blocks.map((b) => `${b.type}:${b.text}`), ['heading:Chapter III', 'paragraph:Third chapter text.']);
  });

  test('a giant single file without TOC fragments splits cleanly on chapter headings', async () => {
    const filler = '<p>A long stretch of quiet narrative prose filling out the chapter cleanly. </p>'.repeat(120);
    const parts = {
      pages: {
        'all.xhtml': `<h1>Chapter 1</h1><h2>The Storm</h2>${filler}<h1>Chapter 2</h1><h2>The Calm</h2>${filler}`
      }
    };
    assert.deepEqual(await titles(parts), ['Chapter 1 — The Storm', 'Chapter 2 — The Calm']);
    assert.equal((await chapterOf(parts, 0)).blocks[0].text, 'Chapter 1');
    assert.equal((await chapterOf(parts, 1)).blocks[0].text, 'Chapter 2');
  });

  test('a giant file with paragraph-tagged chapter titles splits cleanly', async () => {
    const filler = '<p>Long flowing paragraphs of an older converted novel with no heading tags. </p>'.repeat(120);
    const parts = {
      pages: {
        'flat.xhtml': `<p><b>Chapter 1: Departure</b></p>${filler}<p><b>Chapter 2: Arrival</b></p>${filler}`
      }
    };
    assert.deepEqual(await titles(parts), ['Chapter 1: Departure', 'Chapter 2: Arrival']);
    assert.equal((await chapterOf(parts, 1)).blocks[0].text, 'Chapter 2: Arrival');
  });

  test('Calibre-style untitled split continuations merge back into their chapter', async () => {
    const parts = {
      pages: {
        'part_split_000.xhtml': '<h2>Chapter 1</h2><p>Start of one.</p>',
        'part_split_001.xhtml': '<p>Middle of one.</p>',
        'part_split_002.xhtml': '<p>End of one.</p>',
        'part_split_003.xhtml': '<h2>Chapter 2</h2><p>Start of two.</p>',
        'part_split_004.xhtml': '<p>End of two.</p>'
      },
      ...nav(`<nav epub:type="toc"><ol>
        <li><a href="part_split_000.xhtml">Chapter 1</a></li>
        <li><a href="part_split_003.xhtml">Chapter 2</a></li>
      </ol></nav>`)
    };
    assert.deepEqual(await titles(parts), ['Chapter 1', 'Chapter 2']);
    assert.deepEqual((await chapterOf(parts, 0)).blocks.map((b) => b.text), ['Chapter 1', 'Start of one.', 'Middle of one.', 'End of one.']);
    assert.deepEqual((await chapterOf(parts, 1)).blocks.map((b) => b.text), ['Chapter 2', 'Start of two.', 'End of two.']);
  });

  test('page-per-file scanned EPUBs group into readable chapters instead of dozens of tiny sections', async () => {
    const pages = {};
    for (let i = 1; i <= 36; i++) {
      pages[`page_${String(i).padStart(3, '0')}.xhtml`] =
        i === 1
          ? '<h1>Chapter I</h1><p>Opening scanned page of the book.</p>'
          : i === 19
            ? '<h1>Chapter II</h1><p>Second chapter starts here.</p>'
            : `<p>Scanned page ${i} text content.</p>`;
    }
    const info = await infoOf({ pages });
    assert.ok(info.chapters.length < 10, `expected < 10 grouped chapters, got ${info.chapters.length}`);
    assert.equal(info.chapters[0].title, 'Chapter I');
    assert.ok(info.chapters.some((c) => c.title === 'Chapter II'));
  });

  test('untitled chapters infer their title from an opening heading', async () => {
    const parts = {
      pages: {
        'a.xhtml': '<h1>Prologue</h1><p>Before it all began.</p>',
        'b.xhtml': '<h2>Chapter 1</h2><p>The morning after.</p>'
      }
    };
    assert.deepEqual(await titles(parts), ['Prologue', 'Chapter 1']);
  });
});

// ── Text ──

// Where Windows-1252 differs from Latin-1, without the five positions it leaves to control characters.
const WINDOWS_1252 = {
  bytes: [0x80, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8e, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9e, 0x9f],
  text: '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'
};

describe('chapter text', () => {
  test('block types', async () => {
    assert.deepEqual(await blocksOf(`
      Stray text
      <h1>Head <small>line</small></h1><h6>Low</h6>
      <p>A <b>b<i>o</i>ld</b> <a href="x">link</a>, <span>w</span>ord.</p>
      <blockquote><p>Quoted.</p>loose<h2>In quote</h2></blockquote>
      <ul><li>One<ul><li>Nested</li></ul></li><li><p>Two</p></li></ul>
      <table><tr><th>H</th><td>C1</td><td>C2</td></tr></table>
      <dl><dt>Term</dt><dd>Meaning</dd></dl><figure><img src="a.png" alt="ALT"/><figcaption>Caption</figcaption></figure>
      <hr/><div>Div <p>inner</p> tail</div><p>* * *</p><p>⁂</p><p>last</p>`), [
      'paragraph:Stray text', 'heading:Head line', 'heading:Low', 'paragraph:A bold link, word.',
      'quote:Quoted.', 'quote:loose', 'heading:In quote',
      'paragraph:One', 'paragraph:Nested', 'paragraph:Two', 'paragraph:H', 'paragraph:C1', 'paragraph:C2',
      'paragraph:Term', 'paragraph:Meaning', 'paragraph:Caption',
      'break:', 'paragraph:Div', 'paragraph:inner', 'paragraph:tail', 'break:', 'break:', 'paragraph:last'
    ]);
  });

  test('white space, line breaks and preformatted text', async () => {
    const body = '<p>  one\n\t two <b> three</b> </p><p>a <br/> b<br>c<br/></p><p> &nbsp; </p><p>\u200b&shy;</p><p></p><pre>x  = 1\r\n  y\n</pre><p>a  b</p>';
    assert.deepEqual(await blocksOf(body), ['paragraph:one two three', 'paragraph:a\nb\nc', 'paragraph:x  = 1\n  y', 'paragraph:a b']);
  });

  test('character references', async () => {
    assert.deepEqual(
      await blocksOf('<p>&amp;&lt;&gt;&quot;&apos; &#8217;&#x2019;&#X41; &mdash;&hellip;&eacute;&Eacute;&yuml;&Omega;&omega;&euro;&copy; a&nbsp;b</p>'),
      ['paragraph:&<>"\' ’’A —…éÉÿΩω€© a\u00a0b']
    );
    // Decoded once only; Windows-1252 positions as in a browser; impossible numbers replaced.
    assert.deepEqual(
      await blocksOf('<p>&amp;lt;b&amp;gt; &#146; &#0;&#xD800;&#x110000;&#999999999999;</p>'),
      ['paragraph:&lt;b&gt; ’ \ufffd\ufffd\ufffd\ufffd']
    );
    assert.deepEqual(await blocksOf('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'), ['paragraph:<script>alert(1)</script>']);
    assert.deepEqual(await blocksOf(`<p>${WINDOWS_1252.bytes.map((byte) => `&#${byte};`).join('')}</p>`), [`paragraph:${WINDOWS_1252.text}`]);
  });

  test('what is not text never appears', async () => {
    const hidden = ['head', 'title', 'script', 'style', 'svg', 'math', 'template', 'noscript', 'iframe', 'object', 'audio', 'video',
      'button', 'select', 'textarea'];
    for (const name of hidden) {
      assert.deepEqual(await blocksOf(`<p>a<${name} x="1">SECRET<b>SECRET</b></${name}>b</p>`), ['paragraph:ab'], name);
      assert.deepEqual(await blocksOf(`<${name}/><p>after</p>`), ['paragraph:after'], `self-closing ${name}`);
    }
    assert.deepEqual(await blocksOf(`<script>if (a<b) { x("</p><p>SECRET") }</script><script>//<![CDATA[
      "</script>SECRET" //]]></script><style>p > a { content: "<p>SECRET</p>" }</style><m:math><m:mi>SECRET</m:mi></m:math>
      <svg><g><svg>SECRET</svg>SECRET</g></svg><!-- SECRET <p>SECRET</p> --><?php SECRET ?><p>fine</p>`), ['paragraph:fine']);
  });

  test('broken markup still gives its text', async () => {
    const cases = {
      '<p>one<p>two<div>three': ['one', 'two', 'three'],
      '<p>1 < 2 and <3 &bogus; & AT&T</p>': ['1 < 2 and <3 &bogus; & AT&T'],
      '<p class=big id=x>unquoted</p><p title="a > b">gt</p><P>upper</P>': ['unquoted', 'gt', 'upper'],
      '<p class="oops>runaway</p><p class="b">next</p>': ['runaway', 'next'],
      '<p><b>bad <u>nesting</b> here</u></p></div></blockquote><p>end</p>': ['bad nesting here', 'end'],
      '<p>cut <b': ['cut'],
      '<p>x<!-- never closed <p>y': ['x'],
      '<p a="1" <b>x</b></p': ['x']
    };
    for (const [body, expected] of Object.entries(cases)) {
      const { blocks } = await chapterOf({
        pages: {},
        manifest: `<item id="b" href="b.xhtml" media-type="${XHTML}"/>`,
        spine: '<spine><itemref idref="b"/></spine>',
        extra: [{ name: 'OEBPS/b.xhtml', data: `<html><head><title>T</title><body>${body}` }] // </head> is missing too
      });
      assert.deepEqual(blocks, expected.map((text) => ({ type: 'paragraph', text })), body);
    }
    assert.deepEqual(await blocksOf('<h1>Never closed<p>text</p>'), ['heading:Never closed', 'paragraph:text']);
  });

  test('a page without text has no blocks', async () => {
    for (const body of ['', '<div><img src="cover.jpg" alt="Cover"/></div>', '<hr/>', '<svg><text>Title</text></svg>']) {
      const { blocks, truncated } = await chapterOf({ pages: { 'one.xhtml': body } });
      assert.deepEqual({ blocks, truncated }, { blocks: [], truncated: false });
    }
  });

  test('encodings', async () => {
    const text = '<p>Café — “Ω”</p>';
    const utf16 = (start) => Buffer.from(`${start}<html><body>${text}</body></html>`, 'utf16le');
    const documents = {
      'UTF-8 with a mark': Buffer.from(`\ufeff${page(text)}`),
      'UTF-16 LE with a mark': utf16('\ufeff<?xml version="1.0" encoding="utf-16"?>'),
      'UTF-16 BE with a mark': utf16('\ufeff').swap16(),
      'UTF-16 LE without a mark': utf16(''),
      'UTF-16 BE without a mark': utf16('').swap16(),
      'UTF-8 that claims to be UTF-16': Buffer.from(`<?xml version="1.0" encoding="UTF-16"?><body>${text}</body>`),
      'an unknown encoding': Buffer.from(`<?xml version="1.0" encoding="klingon"?><body>${text}</body>`)
    };
    const read = async (data) => {
      const entries = bookEntries().map((entry) => (entry.name === 'OEBPS/one.xhtml' ? { ...entry, data } : entry));
      return (await withFile(buildZip(entries), readFirst)).blocks;
    };
    for (const [name, data] of Object.entries(documents)) {
      assert.deepEqual(await read(data), [{ type: 'paragraph', text: 'Café — “Ω”' }], name);
    }
    const windows = Buffer.from("<?xml version='1.0' encoding='windows-1252'?><p>Caf\xe9 \x93x\x94</p>", 'latin1');
    assert.deepEqual(await read(windows), [{ type: 'paragraph', text: 'Café “x”' }]);
    // The names old books use for it, and every character that sets it apart from Latin-1.
    for (const label of ['windows-1252', 'ISO-8859-1', 'latin1', 'cp1252']) {
      const data = Buffer.concat([Buffer.from(`<?xml version="1.0" encoding="${label}"?><p>\xfc `, 'latin1'), Buffer.from(WINDOWS_1252.bytes), Buffer.from('</p>')]);
      assert.deepEqual(await read(data), [{ type: 'paragraph', text: `ü ${WINDOWS_1252.text}` }], label);
    }
    const opf = bookEntries()[2].data.replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-16"?>');
    assert.equal((await infoOf({ opf: Buffer.from(`\ufeff${opf}`, 'utf16le') })).title, 'Book');
  });

  test('long chapters are cut at 3000 blocks', async () => {
    const exact = await chapterOf({ pages: { 'one.xhtml': '<p>x</p>'.repeat(3000) } });
    assert.deepEqual([exact.blocks.length, exact.truncated], [3000, false]);
    const over = await chapterOf({ pages: { 'one.xhtml': '<p>x</p>'.repeat(3001) } });
    assert.deepEqual([over.blocks.length, over.truncated], [3000, true]);
  });

  test('long chapters are cut at 400,000 characters', async () => {
    const total = ({ blocks }) => blocks.reduce((sum, { text }) => sum + text.length, 0);
    const exact = await chapterOf({ pages: { 'one.xhtml': `<p>${'x'.repeat(1000)}</p>`.repeat(400) } });
    assert.deepEqual([total(exact), exact.truncated], [400000, false]);
    const over = await chapterOf({ pages: { 'one.xhtml': `<p>${'x'.repeat(1500)}</p>`.repeat(400) } });
    assert.deepEqual([total(over), over.truncated], [400000, true]);
    const emoji = await chapterOf({ pages: { 'one.xhtml': `<p>x${'😀'.repeat(300000)}</p>` } });
    assert.deepEqual([total(emoji), emoji.truncated, emoji.blocks[0].text.isWellFormed()], [399999, true, true]);
  });
});

// ── The container ──

describe('ZIP files as people make them', () => {
  test('stored entries, data descriptors, comments, and no mimetype', async () => {
    const entries = bookEntries().slice(1);
    const variants = [
      buildZip(entries.map((entry) => ({ ...entry, store: true }))),
      buildZip(entries.map((entry) => ({ ...entry, descriptor: true }))),
      buildZip(entries, { comment: 'made by hand' }),
      buildZip(entries, { comment: 'x'.repeat(65535) }),
      // The end record's signature inside the comment must not confuse the search.
      buildZip(entries, { comment: `PK\x05\x06${'\xff'.repeat(40)}` })
    ];
    for (const bytes of variants) assert.equal((await withFile(bytes, readFirst)).blocks[0].text, 'One.');
  });

  test('backslashes, wrong case and old name encodings', async () => {
    const windows = bookEntries().map((entry) => ({ ...entry, name: entry.name.replaceAll('/', '\\') }));
    assert.equal((await withFile(buildZip(windows), readFirst)).blocks[0].text, 'One.');
    const shouting = bookEntries().map((entry) => ({ ...entry, name: entry.name.toUpperCase() }));
    assert.equal((await withFile(buildZip(shouting), readFirst)).blocks[0].text, 'One.');

    const names = [
      { rawName: Buffer.from('OEBPS/caf\x82.xhtml', 'latin1') }, // CP437
      { rawName: Buffer.from('OEBPS/café.xhtml') }, // UTF-8 without the flag
      { rawName: Buffer.from('OEBPS/café.xhtml'), utf8: true },
      { rawName: Buffer.from('OEBPS/café.xhtml'.normalize('NFD')), utf8: true } // as macOS writes it
    ];
    for (const name of names) {
      const entries = bookEntries({ pages: { 'café.xhtml': '' } }).filter((entry) => !entry.name.includes('café'));
      const { blocks } = await withFile(buildZip([...entries, { ...name, data: page('<p>Coffee</p>') }]), readFirst);
      assert.equal(blocks[0]?.text, 'Coffee');
    }
  });
});

describe('damaged and hostile files', () => {
  const good = book();
  const withEntry = (name, change) => bookEntries().map((entry) => (entry.name === name ? { ...entry, ...change } : entry));
  const withPage = (data) => buildZip(withEntry('OEBPS/one.xhtml', { data }));

  test('files that are not an EPUB', async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from('PK'), Buffer.from('%PDF-1.4 hello'), Buffer.alloc(100000), tinyEpub(), buildZip([])]) {
      for (const read of [readEpubInfo, readEpubCover, readFirst]) await assertRefused(bytes, NOT_READABLE, read);
    }
  });

  test('a missing file, a folder, and no path at all', async () => {
    const refused = (message) => (err) => err instanceof UserError && err.statusCode === 422 && message.test(err.message);
    for (const read of [readEpubInfo, readEpubCover, readFirst]) {
      await assert.rejects(read(path.join(dir, 'nothing.epub')), refused(/^The file for this book is missing\.$/));
      await assert.rejects(read(dir), refused(/^(Folio could not open|This file is not)/));
      await assert.rejects(read(undefined), refused(/^Folio could not open/));
    }
  });

  test('a file cut off anywhere is refused', async () => {
    for (let length = 0; length < good.length; length += 97) await assertRefused(good.subarray(0, length), NOT_READABLE);
  });

  test('random damage never lets a raw error out', async () => {
    let seed = 7;
    const random = (max) => (seed = (seed * 48271) % 2147483647) % max;
    for (let round = 0; round < 120; round++) {
      const bytes = Buffer.from(good);
      for (let i = random(4); i >= 0; i--) bytes[random(bytes.length)] = random(256);
      await withFile(bytes, async (file) => {
        for (const read of [readEpubInfo, readEpubCover, readFirst]) {
          await read(file).catch((err) => assert.ok(err instanceof UserError, `round ${round}: ${err.stack}`));
        }
      });
    }
  });

  test('a directory that lies about where or how large it is', async () => {
    const entries = bookEntries();
    const cases = [
      [{ offset: 0x7fffffff }, DAMAGED], [{ size: 5 * MB }, DAMAGED], [{ offset: 3 }, DAMAGED], [{ size: 20 }, DAMAGED],
      [{ count: entries.length + 1 }, DAMAGED], [{ count: entries.length - 1 }, DAMAGED],
      [{ size: 9 * MB }, NOT_READABLE], [{ count: 20001 }, NOT_READABLE], [{ disk: 1 }, NOT_READABLE],
      // The three ZIP64 markers
      [{ count: 0xffff }, NOT_READABLE], [{ offset: 0xffffffff }, NOT_READABLE], [{ size: 0xffffffff }, NOT_READABLE]
    ];
    for (const [end, message] of cases) await assertRefused(buildZip(entries, { end }), message);
  });

  test('entries that lie', async () => {
    const real = Buffer.byteLength(CONTAINER);
    const cases = [
      [{ size: real - 1 }, DAMAGED], [{ size: real + 1 }, DAMAGED], [{ size: 0 }, DAMAGED], [{ size: 9 * MB }, TOO_LARGE],
      [{ compressedSize: 5 }, DAMAGED], [{ compressedSize: 100 * MB }, TOO_LARGE], [{ compressedSize: MB }, DAMAGED],
      [{ offset: 0x7fffffff }, DAMAGED], [{ offset: 1 }, DAMAGED], [{ crc: 1 }, DAMAGED],
      [{ size: 0xffffffff }, NOT_READABLE], [{ compressedSize: 0xffffffff }, NOT_READABLE], [{ offset: 0xffffffff }, NOT_READABLE],
      [{ flags: 1 }, NOT_READABLE], [{ method: 12 }, NOT_READABLE], [{ method: 0 }, DAMAGED]
    ];
    for (const [central, message] of cases) {
      await assertRefused(buildZip(withEntry('META-INF/container.xml', { central })), message);
    }
  });

  test('a bomb fails fast and does not fill the memory', async () => {
    // 400 MB of zeros. A full flush makes each chunk stand alone, so one can be repeated.
    const chunk = zlib.deflateRawSync(Buffer.alloc(MB), { finishFlush: zlib.constants.Z_FULL_FLUSH });
    const packed = Buffer.concat([...Array(400).fill(chunk), Buffer.from([3, 0])]);
    const peak = () => process.resourceUsage().maxRSS / 1024;
    const before = peak();
    const started = performance.now();
    for (const [size, message] of [[1000, DAMAGED], [8 * MB, DAMAGED], [400 * MB, TOO_LARGE]]) {
      const bytes = buildZip(withEntry('OEBPS/one.xhtml', { packed, central: { size } }));
      assert.ok(bytes.length < MB);
      await assertRefused(bytes, message, readFirst);
    }
    const cover = bookEntries({
      manifest: '<item id="cover" href="c.jpg" media-type="image/jpeg"/>',
      extra: [{ name: 'OEBPS/c.jpg', packed, central: { size: 12 * MB } }]
    });
    await assertRefused(buildZip(cover), DAMAGED, readEpubCover);
    assert.ok(performance.now() - started < 2000, 'took too long');
    assert.ok(peak() - before < 100, `memory grew by ${Math.round(peak() - before)} MB`);
  });

  test('one call never inflates more than 40 MB', async () => {
    const heavy = (text) => Buffer.concat([Buffer.from(text), Buffer.alloc(8 * MB - Buffer.byteLength(text), ' ')]);
    const manifest = `<item id="nav" href="nav.xhtml" media-type="${XHTML}" properties="nav"/>
      <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`;
    const bytes = book({
      container: heavy(CONTAINER),
      opf: heavy(bookEntries({ manifest })[2].data),
      extra: ['META-INF/encryption.xml', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx'].map((name) => ({ name, data: heavy('<x/>') }))
    });
    assert.equal((await withFile(bytes, readEpubInfo)).title, 'Book');
    await assertRefused(bytes, TOO_LARGE, readFirst); // the chapter itself would go over
  });

  test('documents made to keep the parser busy are read in linear time', async () => {
    const size = 2 * MB;
    const units = ['<', '<p a="', '<p a="><q b=\'>', '<!--', '<![CDATA[', '<script>', '</', '<?', '&', '<div>', 'a  ', '<!DOCTYPE "'];
    const started = performance.now();
    for (const unit of units) await withFile(withPage(unit.repeat(size / unit.length)), readFirst);
    await withFile(withPage(`<p ${'a="1" '.repeat(size / 6)}<`), readFirst);
    assert.ok(performance.now() - started < 8000, 'took too long');
  });

  test('a book without its essential parts', async () => {
    const without = (name) => buildZip(bookEntries().filter((entry) => entry.name !== name));
    const broken = [
      without('META-INF/container.xml'), without('OEBPS/content.opf'),
      book({ container: '<container/>' }), book({ container: 'complete nonsense' }),
      book({ opf: '<html><body>Not a package</body></html>' }), book({ spine: '' }), book({ spine: '<spine></spine>' })
    ];
    for (const bytes of broken) await assertRefused(bytes, NOT_READABLE);
  });

  test('entities a document defines for itself are not expanded', async () => {
    const secretFile = path.join(dir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP SECRET');
    const secret = `file:///${secretFile.replaceAll('\\', '/')}`;
    const levels = Array.from({ length: 12 }, (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`).join('');
    const dtd = `<!DOCTYPE package [ <!-- it's a > trap ] --> <!ENTITY xxe SYSTEM "${secret}"><!ENTITY l0 "lol]>">${levels}
      <!ENTITY % p SYSTEM '${secret}'> %p; ]>`;
    const opf = bookEntries({ metadata: '<dc:title>A &xxe; &l12; B</dc:title>' })[2].data.replace('<package', `${dtd}<package`);
    assert.equal((await infoOf({ opf })).title, 'A &xxe; &l12; B');

    const { blocks } = await withFile(withPage(`<?xml version="1.0"?>${dtd}<html><body><p>&xxe; &l12;</p></body></html>`), readFirst);
    assert.deepEqual(blocks, [{ type: 'paragraph', text: '&xxe; &l12;' }]);
    fs.unlinkSync(secretFile);
  });

  test('names that climb out of the archive lead nowhere', async () => {
    const outside = '../../../../Windows/win.ini';
    const parts = {
      manifest: `<item id="cover" href="../../outside.jpg" media-type="image/jpeg"/><item id="x" href="${outside}" media-type="${XHTML}"/>
        <item id="y" href="C:\\Windows\\win.ini" media-type="${XHTML}"/><item id="z" href="%2e%2e/%2e%2e/etc/passwd" media-type="${XHTML}"/>
        <item id="abs" href="/OEBPS/one.xhtml" media-type="${XHTML}"/>`,
      spine: '<spine><itemref idref="x"/><itemref idref="y"/><itemref idref="z"/><itemref idref="abs"/></spine>',
      extra: [
        { name: '../outside.jpg', data: JPEG },
        { name: '..\\..\\outside.jpg', data: JPEG },
        { name: outside, data: page('<p>out</p>') },
        { name: '/etc/passwd', data: page('<p>in the archive only</p>') }
      ]
    };
    const info = await infoOf(parts);
    assert.equal(info.hasCover, false);
    assert.equal(info.chapters.length, 1); // only "/OEBPS/one.xhtml", which starts at the archive's own root
    assert.equal((await chapterOf(parts)).blocks[0].text, 'One.');
    assert.deepEqual(fs.readdirSync(dir), [], 'something was written to disk');
  });
});

describe('copy protection', () => {
  const FONTS = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'];
  const AES = 'http://www.w3.org/2001/04/xmlenc#aes128-cbc';
  const encryption = (...files) => ({
    name: 'META-INF/encryption.xml',
    data: `<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#">${files.map(([uri, algorithm]) => `<enc:EncryptedData>
      <enc:EncryptionMethod Algorithm="${algorithm}"/>
      <ds:KeyInfo><enc:EncryptedKey><enc:EncryptionMethod Algorithm="${FONTS[0]}"/></enc:EncryptedKey></ds:KeyInfo>
      <enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData>`).join('')}</encryption>`
  });

  test('scrambled fonts and encrypted extras do not stop a book from being read', async () => {
    const files = [['OEBPS/a.otf', FONTS[0]], ['OEBPS/b.otf', FONTS[1]], ['OEBPS/pic.jpg', AES], ['OEBPS/gone.xhtml', AES]];
    const extra = [encryption(...files), ...files.slice(0, 3).map(([name]) => ({ name, data: 'scrambled' }))];
    assert.equal((await infoOf({ extra })).title, 'Book');
    assert.equal((await chapterOf({ extra })).blocks[0].text, 'One.');
    // The algorithm decides, not the list: some tools put every file under the font method.
    const everything = [encryption(['OEBPS/content.opf', FONTS[0]], ['OEBPS/one.xhtml', FONTS[1]])];
    assert.equal((await chapterOf({ extra: everything })).blocks[0].text, 'One.');
  });

  test('an encrypted chapter or package means the book is protected', async () => {
    for (const uri of ['OEBPS/one.xhtml', 'OEBPS/content.opf', 'oebps/%6Fne.xhtml']) {
      const bytes = book({ extra: [encryption(['OEBPS/a.otf', FONTS[0]], [uri, AES])] });
      for (const read of [readEpubInfo, readEpubCover, readFirst]) await assertRefused(bytes, PROTECTED, read);
    }
  });
});

describe('parser regressions', () => {
  test('fallback chunker skips large <head><style>, keeps tail past 2.24 MB, and splits non-Latin prose', async () => {
    const bigCss = `.c { color: red; margin: 1em; }\n`.repeat(1200); // ~38 KB
    const para = '<div>The quiet library held rows of leather bindings and handwritten notes from long ago.</div>\n';
    const longBody = para.repeat(26000) + '<div>FINAL SENTINEL ENDING</div>'; // ~2.45 MB
    const html = `<html><head><style>${bigCss}</style></head><body>${longBody}</body></html>`;
    const bytes = book({ pages: { 'one.xhtml': html } });
    const info = await withFile(bytes, readEpubInfo);
    assert.ok(info.chapters.length > 2, 'split into multiple chapters');
    const first = await withFile(bytes, (f) => readEpubChapter(f, 0));
    assert.ok(!first.blocks.some((b) => b.text.includes('color: red')), 'CSS never leaks into chapter text');
    const last = await withFile(bytes, (f) => readEpubChapter(f, info.chapters.length - 1));
    assert.ok(last.blocks.some((b) => b.text.includes('FINAL SENTINEL ENDING')), 'tail beyond 2.24 MB is preserved');

    // Non-Latin (Japanese) headingless prose > 450,000 chars also splits cleanly
    const jpLine = '<p>静かな図書館の棚には古い本がずらりと並んでいた。春の風が窓から吹き込む。</p>\n';
    const jpBytes = book({ pages: { 'one.xhtml': `<html><body>${jpLine.repeat(12000)}</body></html>` } });
    const jpInfo = await withFile(jpBytes, readEpubInfo);
    assert.ok(jpInfo.chapters.length >= 2, 'Japanese prose is split into multiple chapters');
  });

  test('openingHeading finds titles after a large <head><style> block', async () => {
    const bigCss = `.rule { font-size: 1em; line-height: 1.5; }\n`.repeat(200); // ~8.6 KB
    const bytes = book({
      pages: {
        'one.xhtml': `<html><head><style>${bigCss}</style></head><body><h1>Chapter One</h1><p>Opening words.</p></body></html>`
      }
    });
    const info = await withFile(bytes, readEpubInfo);
    assert.equal(info.chapters[0].title, 'Chapter One');
  });

  test('readCover falls back past an SVG cover to a raster candidate without re-inflating duplicates', async () => {
    const manifest = `<item id="svgcov" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/>
      <item id="jpgcov" href="cover.jpg" media-type="image/jpeg"/>`;
    const metadata = '<meta name="cover" content="jpgcov"/>';
    const extra = [
      { name: 'OEBPS/cover.svg', data: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      { name: 'OEBPS/cover.jpg', data: JPEG }
    ];
    assert.deepEqual(await coverOf({ metadata, manifest, extra }), { ext: '.jpg', data: JPEG });
  });

  test('duplicate spine idref referencing a large page is memoized and fast', async () => {
    const bigPage = `<html><body>${'<p>Repeated chapter body paragraph for memoization test.</p>'.repeat(4000)}</body></html>`;
    const parts = {
      pages: { 'big.xhtml': bigPage },
      spine: `<spine>${'<itemref idref="p0"/>'.repeat(200)}</spine>`
    };
    const start = Date.now();
    const info = await infoOf(parts);
    assert.equal(info.chapters.length, 200);
    assert.ok(Date.now() - start < 1500, 'memoized duplicate spine refs stay fast');
  });

  test('hidden <template> elements do not leak into paragraph-chapter splitting', async () => {
    const filler = '<p>Visible story paragraph with enough prose to pass size threshold.</p>'.repeat(300);
    const html = `<html><body><template><p>Chapter 1</p><p>SECRET_ONE</p>${filler}<p>Chapter 2</p><p>SECRET_TWO</p></template><p>Real visible story.</p></body></html>`;
    const bytes = book({ pages: { 'one.xhtml': html } });
    const info = await withFile(bytes, readEpubInfo);
    assert.equal(info.chapters.length, 1);
    const ch = await withFile(bytes, (f) => readEpubChapter(f, 0));
    const allText = ch.blocks.map((b) => b.text).join(' ');
    assert.ok(!allText.includes('SECRET_ONE') && !allText.includes('SECRET_TWO'));
    assert.ok(allText.includes('Real visible story.'));
  });

  test('single huge prose paragraph splits cleanly without truncating the ending or exposing hidden markup', async () => {
    const sentence = 'It was the best of times, it was the worst of times in the quiet library. ';
    const hugeAttr = 'ALT_LEAK '.repeat(3000);
    const hugeComment = 'COMMENT_LEAK '.repeat(3000);
    const hugeStyle = `.x { content: "${'STYLE_LEAK '.repeat(2500)}"; }`;
    const html = `<html><body><p>${sentence.repeat(4000)}<img src="x.png" alt="${hugeAttr}"/><!-- ${hugeComment} --><style>${hugeStyle}</style>${sentence.repeat(4000)}FINAL SENTINEL ENDING</p></body></html>`;
    const bytes = book({ pages: { 'one.xhtml': html } });
    const info = await withFile(bytes, readEpubInfo);
    assert.ok(info.chapters.length > 2, 'single long paragraph is split into multiple chapters');
    let sawEnding = false;
    for (let i = 0; i < info.chapters.length; i++) {
      const ch = await withFile(bytes, (f) => readEpubChapter(f, i));
      const joined = ch.blocks.map((b) => b.text).join(' ');
      assert.ok(!joined.includes('ALT_LEAK'), `chapter ${i} leaked attribute text`);
      assert.ok(!joined.includes('COMMENT_LEAK'), `chapter ${i} leaked comment text`);
      assert.ok(!joined.includes('STYLE_LEAK'), `chapter ${i} leaked style text`);
      if (joined.includes('FINAL SENTINEL ENDING')) sawEnding = true;
    }
    assert.equal(sawEnding, true, 'ending text is preserved');

    // Oversized visible CDATA paragraph also splits cleanly without losing the ending or leaking CDATA markers.
    const cdataBody = `<p><![CDATA[${sentence.repeat(7500)}<b>literal tag</b> CDATA FINAL ENDING]]></p>`;
    const cdataBytes = book({ pages: { 'cdata.xhtml': `<html><body>${cdataBody}</body></html>` } });
    const cdataInfo = await withFile(cdataBytes, readEpubInfo);
    assert.ok(cdataInfo.chapters.length > 2, 'oversized CDATA paragraph is split into multiple chapters');
    const cdataLast = await withFile(cdataBytes, (f) => readEpubChapter(f, cdataInfo.chapters.length - 1));
    assert.ok(cdataLast.blocks.some((b) => b.text.includes('<b>literal tag</b> CDATA FINAL ENDING')), 'CDATA ending and literal tags are preserved');
    for (let i = 0; i < cdataInfo.chapters.length; i++) {
      const ch = await withFile(cdataBytes, (f) => readEpubChapter(f, i));
      const joined = ch.blocks.map((b) => b.text).join('\n');
      assert.equal(joined.includes(']]>'), false, `chapter ${i} does not leak CDATA terminator`);
      assert.equal(joined.includes('<![CDATA['), false, `chapter ${i} does not leak CDATA opener`);
    }
  });

  test('stage 4 reuses cached opening headings across 80 duplicate spine references', async () => {
    const bigHead = `<style>${'.a { color: red; }\n'.repeat(300)}</style>`;
    const page = `<html><head>${bigHead}</head><body><h1>Memoized Heading</h1><p>Body words.</p></body></html>`;
    const parts = {
      pages: { 'u.xhtml': page },
      spine: `<spine>${'<itemref idref="p0"/>'.repeat(80)}</spine>`,
      nav: '',
      ncx: ''
    };
    const start = Date.now();
    const info = await infoOf(parts);
    assert.equal(info.chapters.length, 80);
    assert.equal(info.chapters[0].title, 'Memoized Heading');
    assert.equal(info.chapters[79].title, 'Memoized Heading');
    assert.ok(Date.now() - start < 1000, 'stage 4 heading cache avoids repeated scans');
  });
});
