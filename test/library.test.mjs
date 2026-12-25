// Deciding whether a newly arrived file belongs to a book that is already
// shelved, and looking after a book's file and cover on disk.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { removeDir, tinyEpub, tinyJpeg, tinyPdf, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();

const { db, closeDb, getBookRow, insertBook, EPUB_DIR, COVER_CACHE_DIR } = await import('../server/db.mjs');
const {
  dropUnusedCover,
  enrichShelvedBook,
  findFilelessTwin,
  hasStandInCover,
  imageExtension,
  isbn13,
  sameAuthor,
  sameTitle,
  storeBookFile,
  storeCoverImage
} = await import('../server/library.mjs');

after(() => {
  closeDb();
  removeDir(dataDir);
});

/** Puts a file in the library folder and records it as the book's file. */
function giveFile(bookId, name = `${bookId}.epub`) {
  fs.writeFileSync(path.join(EPUB_DIR, name), tinyEpub());
  db.prepare('UPDATE books SET epub_path = ? WHERE id = ?').run(name, bookId);
}

describe('the same title', () => {
  test('ignores case, accents, punctuation and a leading article', () => {
    assert.ok(sameTitle('Wuthering Heights', 'wuthering  heights'));
    assert.ok(sameTitle('Les Misérables', 'LES MISERABLES'));
    assert.ok(sameTitle('Moby-Dick', 'Moby Dick'));
    assert.ok(sameTitle('Alice’s Adventures in Wonderland', "Alice's Adventures in Wonderland"));
    assert.ok(sameTitle('Pride & Prejudice', 'Pride and Prejudice'));
    assert.ok(sameTitle('The Count of Monte Cristo', 'Count of Monte Cristo'));
    assert.ok(sameTitle('Count of Monte Cristo, The', 'The Count of Monte Cristo'));
    assert.ok(sameTitle('吾輩は猫である', '吾輩は猫である'));
  });

  test('an old book’s second title is optional', () => {
    assert.ok(sameTitle('Frankenstein; or, The Modern Prometheus', 'Frankenstein'));
    assert.ok(sameTitle('Moby Dick', 'Moby-Dick; Or, The Whale'));
    assert.ok(sameTitle('Twelfth Night, or What You Will', 'Twelfth Night; or, What You Will'));
  });

  test('does not guess beyond that', () => {
    assert.equal(sameTitle('Emma', 'Emma Brown'), false);
    assert.equal(sameTitle('Dune', 'Dune Messiah'), false);
    assert.equal(sameTitle('The Lord of the Rings', 'The Lord of the Rings: The Two Towers'), false);
    assert.equal(sameTitle('Poems', 'Poems, Second Series'), false);
    assert.equal(sameTitle('Vitamin A', 'Vitamin'), false, 'a final "A" is only an article after a comma');
    assert.equal(sameTitle('', ''), false);
    assert.equal(sameTitle('!!!', '???'), false, 'nothing to compare');
  });
});

describe('the same author', () => {
  test('reads a name in either order, with initials or accents', () => {
    assert.ok(sameAuthor('Jane Austen', 'Austen, Jane'));
    assert.ok(sameAuthor('Emily Brontë', 'emily bronte'));
    assert.ok(sameAuthor('F. Scott Fitzgerald', 'Francis Scott Fitzgerald'));
    assert.ok(sameAuthor('J. R. R. Tolkien', 'Tolkien, John Ronald Reuel'));
    assert.ok(sameAuthor('Dumas', 'Alexandre Dumas'));
    assert.ok(sameAuthor('Leo Tolstoy', 'Leo Tolstoy, Constance Garnett'));
  });

  test('tells different people apart', () => {
    assert.equal(sameAuthor('Emily Brontë', 'Charlotte Brontë'), false);
    assert.equal(sameAuthor('Jane Austen', 'Jane Smiley'), false);
    assert.equal(sameAuthor('', 'Jane Austen'), false);
  });
});

describe('ISBNs', () => {
  test('the 10- and 13-digit spellings of one edition are equal', () => {
    assert.equal(isbn13('0-14-243724-7'), '9780142437247');
    assert.equal(isbn13('978-0-14-243724-7'), '9780142437247');
    assert.equal(isbn13('080442957X'), '9780804429573');
    assert.equal(isbn13('080442957x'), '9780804429573');
  });

  test('anything else is not an ISBN', () => {
    for (const value of ['', '12345', '978014243724', 'urn:uuid:6ba7b810-9dad-11d1-80b4-00c04fd430c8', null, undefined]) {
      assert.equal(isbn13(value), '', String(value));
    }
  });
});

describe('finding the shelved book a new file belongs to', () => {
  test('the sample books have no files, so each can be found', () => {
    assert.equal(findFilelessTwin({ title: 'pride and prejudice', author: 'Austen, Jane' })?.id, 'bk-pride');
    assert.equal(findFilelessTwin({ title: 'Wuthering Heights', author: 'Emily Bronte' })?.id, 'bk-wuthering');
    assert.equal(findFilelessTwin({ title: 'Moby-Dick; or, The Whale', author: 'Herman Melville' })?.id, 'bk-mobydick');
  });

  test('a different writer of the same title is not it', () => {
    assert.equal(findFilelessTwin({ title: 'Dracula', author: 'Someone Else' }), null);
  });

  test('once the book has its file it is no longer looked for', () => {
    giveFile('bk-dracula');
    assert.equal(findFilelessTwin({ title: 'Dracula', author: 'Bram Stoker' }), null);
    // A recorded path whose file has gone missing counts as no file.
    db.prepare('UPDATE books SET epub_path = ? WHERE id = ?').run('lost.epub', 'bk-doriangray');
    assert.equal(findFilelessTwin({ title: 'The Picture of Dorian Gray', author: 'Oscar Wilde' })?.id, 'bk-doriangray');
  });

  test('the same ISBN is the same book, whatever the title says', () => {
    assert.equal(findFilelessTwin({ title: 'Le Comte de Monte-Cristo', author: 'A. Dumas', isbn: '0140449264' })?.id, 'bk-montecristo');
    assert.equal(findFilelessTwin({ title: 'Le Comte de Monte-Cristo', author: 'A. Dumas', isbn: '9780000000002' }), null);
    // A different edition of the same work is still the book on the shelf.
    assert.equal(findFilelessTwin({ title: 'The Count of Monte Cristo', author: 'Alexandre Dumas', isbn: '9780000000002' })?.id, 'bk-montecristo');
  });

  test('without an author the title decides, but only when it points at one book', () => {
    assert.equal(findFilelessTwin({ title: 'the great gatsby' })?.id, 'bk-gatsby');
    assert.equal(findFilelessTwin({ title: 'The Great Gatsby', author: 'Uploaded Edition' })?.id, 'bk-gatsby');

    insertBook({ id: 'bk-notes-1', title: 'Notes', author: '' });
    assert.equal(findFilelessTwin({ title: 'Notes', author: 'A. Writer' })?.id, 'bk-notes-1', 'the shelved book names nobody');
    insertBook({ id: 'bk-notes-2', title: 'Notes', author: '' });
    assert.equal(findFilelessTwin({ title: 'Notes', author: 'A. Writer' }), null, 'two candidates: no guess');
    assert.equal(findFilelessTwin({ title: 'Notes' }), null);

    insertBook({ id: 'bk-notes-3', title: 'Notes', author: 'A. Writer' });
    assert.equal(findFilelessTwin({ title: 'Notes', author: 'Ann Writer' })?.id, 'bk-notes-3', 'a named match wins over the unnamed ones');
  });

  test('of two matching books the one earlier on the shelves is taken', () => {
    insertBook({ id: 'bk-dup-b', title: 'Twice Shelved', author: 'Same Person', shelf_id: 'bedside' });
    insertBook({ id: 'bk-dup-a', title: 'Twice Shelved', author: 'Same Person', shelf_id: 'study-wall-a' });
    assert.equal(findFilelessTwin({ title: 'Twice Shelved', author: 'Same Person' })?.id, 'bk-dup-a');
  });
});

describe('a book’s file', () => {
  const arriving = (content, name = 'arriving.part') => {
    const file = path.join(EPUB_DIR, name);
    fs.writeFileSync(file, content);
    return file;
  };

  test('is moved into place under the book’s own name and marks the book ready', () => {
    const stored = storeBookFile(getBookRow('bk-pride'), arriving(tinyEpub()), 'epub', 'Home Catalog');
    assert.equal(stored, path.join(EPUB_DIR, 'bk-pride.epub'));
    const book = getBookRow('bk-pride');
    assert.equal(book.epub_path, 'bk-pride.epub');
    assert.equal(book.file_size_bytes, tinyEpub().length);
    assert.equal(book.kindle_status, 'ready');
    assert.equal(book.source_name, 'Home Catalog');
    assert.equal(fs.existsSync(path.join(EPUB_DIR, 'arriving.part')), false);
  });

  test('a file that was already sent is "ready" again when replaced, and the old file goes', () => {
    db.prepare("UPDATE books SET kindle_status = 'sent' WHERE id = 'bk-pride'").run();
    storeBookFile(getBookRow('bk-pride'), arriving(tinyPdf()), 'pdf', '');
    const book = getBookRow('bk-pride');
    assert.equal(book.epub_path, 'bk-pride.pdf');
    assert.equal(book.kindle_status, 'ready');
    assert.equal(book.source_name, 'Home Catalog', 'no new source named: the old one stays');
    assert.equal(fs.existsSync(path.join(EPUB_DIR, 'bk-pride.epub')), false);
    assert.ok(fs.readFileSync(path.join(EPUB_DIR, 'bk-pride.pdf')).equals(tinyPdf()));
  });

  test('replacing a file with one of the same kind keeps exactly one file', () => {
    const before = fs.readdirSync(EPUB_DIR).length;
    storeBookFile(getBookRow('bk-pride'), arriving(Buffer.concat([tinyPdf(), Buffer.from('% second edition\n')])), 'pdf', 'Uploaded PDF');
    assert.equal(fs.readdirSync(EPUB_DIR).length, before);
    assert.equal(getBookRow('bk-pride').file_size_bytes, tinyPdf().length + 17);
  });
});

describe('cover pictures', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 5)]);

  test('are recognised by their first bytes', () => {
    assert.equal(imageExtension(tinyJpeg()), '.jpg');
    assert.equal(imageExtension(png), '.png');
    assert.equal(imageExtension(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), '.webp');
    assert.equal(imageExtension(Buffer.from('GIF89a......')), '.gif');
    assert.equal(imageExtension(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), '');
    assert.equal(imageExtension(Buffer.alloc(0)), '');
  });

  test('each picture gets an address of its own', () => {
    const first = storeCoverImage('bk-x', tinyJpeg());
    const second = storeCoverImage('bk-x', png);
    assert.match(first, /^\/data\/covers\/bk-x-[0-9a-f]{10}\.jpg$/);
    assert.match(second, /^\/data\/covers\/bk-x-[0-9a-f]{10}\.png$/);
    assert.equal(storeCoverImage('bk-x', tinyJpeg()), first, 'the same picture is the same address');
    assert.ok(fs.readFileSync(path.join(COVER_CACHE_DIR, path.basename(first))).equals(tinyJpeg()));

    assert.equal(storeCoverImage('bk-x', Buffer.from([0xff, 0xd8, 0xff, 0xd9])), '', 'a one-pixel placeholder is not artwork');
    assert.equal(storeCoverImage('bk-x', Buffer.from('<html>no cover</html>'.padEnd(600))), '');

    dropUnusedCover(first);
    dropUnusedCover(second);
    assert.deepEqual(fs.readdirSync(COVER_CACHE_DIR), []);
  });

  test('a stored cover is deleted only when no book shows it', () => {
    const cover = storeCoverImage('bk-dracula', tinyJpeg());
    db.prepare('UPDATE books SET cover_url = ? WHERE id IN (?, ?)').run(cover, 'bk-dracula', 'bk-mobydick');
    const file = path.join(COVER_CACHE_DIR, path.basename(cover));

    dropUnusedCover(cover);
    assert.ok(fs.existsSync(file), 'two books show it');
    db.prepare("UPDATE books SET cover_url = '/covers/dracula.jpg' WHERE id = 'bk-dracula'").run();
    dropUnusedCover(cover);
    assert.ok(fs.existsSync(file), 'one book still shows it');
    db.prepare("UPDATE books SET cover_url = '/covers/mobydick.jpg' WHERE id = 'bk-mobydick'").run();
    dropUnusedCover(cover);
    assert.equal(fs.existsSync(file), false);

    // Bundled covers and odd values are left alone.
    dropUnusedCover('/covers/dracula.jpg');
    dropUnusedCover('/data/covers/../folio.db');
    dropUnusedCover('/data/covers/..');
    dropUnusedCover('/data/covers/.');
    dropUnusedCover('');
    dropUnusedCover(undefined);
    assert.ok(fs.existsSync(path.join(dataDir, 'folio.db')));
    assert.ok(fs.existsSync(COVER_CACHE_DIR));
  });

  test('the stock pictures count as "no cover yet", except on the sample books they belong to', () => {
    assert.equal(hasStandInCover({ id: 'bk-gatsby', cover_url: '/covers/gatsby.jpg' }), false);
    assert.equal(hasStandInCover({ id: 'bk-dalloway', cover_url: '/covers/dalloway.jpg' }), false);
    assert.equal(hasStandInCover({ id: 'bk-new', cover_url: '/covers/gatsby.jpg' }), true);
    assert.equal(hasStandInCover({ id: 'bk-new', cover_url: '/covers/dalloway.jpg' }), true);
    assert.equal(hasStandInCover({ id: 'bk-new', cover_url: '/covers/pride.jpg' }), false);
    assert.equal(hasStandInCover({ id: 'bk-new', cover_url: '/data/covers/bk-new-0123456789.jpg' }), false);
  });
});

describe('adding what a new copy knows', () => {
  test('fills blanks and replaces a stand-in cover, and nothing else', () => {
    insertBook({ id: 'bk-blank', title: 'Blank Slate', author: 'Nobody' });
    const cover = storeCoverImage('bk-blank', tinyJpeg());
    assert.equal(enrichShelvedBook(getBookRow('bk-blank'), { year: '1901', isbn: '9780142437247', coverUrl: cover }), true);
    let book = getBookRow('bk-blank');
    assert.deepEqual([book.year, book.isbn, book.cover_url], ['1901', '9780142437247', cover]);

    assert.equal(enrichShelvedBook(book, { year: '2020', isbn: '9780000000002', coverUrl: '/data/covers/other.jpg' }), false);
    book = getBookRow('bk-blank');
    assert.deepEqual([book.year, book.isbn, book.cover_url], ['1901', '9780142437247', cover], 'what is there stays');

    assert.equal(enrichShelvedBook(getBookRow('bk-gatsby'), { coverUrl: cover }), false, 'the sample Gatsby keeps its own jacket');
    assert.equal(enrichShelvedBook(book), false);
  });
});

describe('safe file names', () => {
  test('prefixes Windows reserved device names', async () => {
    const { safeFileBase } = await import('../server/kindle.mjs');
    assert.equal(safeFileBase('CON'), '_CON');
    assert.equal(safeFileBase('nul.notes'), '_nul.notes');
    assert.equal(safeFileBase('COM1'), '_COM1');
    assert.equal(safeFileBase('LPT9.extra'), '_LPT9.extra');
    assert.equal(safeFileBase('Consider Phlebas'), 'Consider Phlebas');
  });
});
