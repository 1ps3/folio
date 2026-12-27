// Unit tests for the Command Palette search engine (`src/lib/commandSearch.ts`) reusing `src/fuzzy.ts`.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadTsModule } from './helpers.mjs';

const {
  buildCommandItems,
  scoreCommandItem,
  searchCommands,
  subsequenceScore
} = await loadTsModule('src/lib/commandSearch.ts');

function makeBook(overrides = {}) {
  return {
    id: 'bk-1',
    title: 'The Count of Monte Cristo',
    author: 'Alexandre Dumas',
    year: '1844',
    isbn: '978-0-14-044926-6',
    pages: 1276,
    shelf_id: 'study-wall-a',
    shelf_name: 'Study · Wall A',
    shelf_room: 'Study',
    slot_index: 0,
    cover_url: '/covers/montecristo.jpg',
    spine_color: '#7d1d1c',
    spine_dark: '#430d0c',
    epub_path: '',
    file_size_bytes: 0,
    source_name: 'Personal Library',
    marginalia: '',
    kindle_status: 'none',
    reading_progress: 0,
    reading_status: 'unread',
    finished_at: '',
    lent_to: '',
    lent_at: '',
    edition_label: 'Hardcover',
    catalog_no: 'No. 0001',
    series: '',
    series_no: '',
    tags: '',
    created_at: '2026-01-01 00:00:00',
    ...overrides
  };
}

const SHELVES = [
  { id: 'study-wall-a', name: 'Study · Wall A', room: 'Study', color: '#e2729b', sort_order: 1, book_count: 2 },
  { id: 'living-oak', name: 'Living Room · Oak', room: 'Living Room', color: '#d8ac62', sort_order: 2, book_count: 1 },
  { id: 'bedside', name: 'Bedside Stack', room: 'Bedroom', color: '#7da3eb', sort_order: 3, book_count: 2 },
  { id: 'cafe-nook', name: 'Café Nook', room: 'Sunroom', color: '#b49359', sort_order: 4, book_count: 1 }
];

const BOOKS = [
  makeBook({
    id: 'bk-monte',
    title: 'The Count of Monte Cristo',
    author: 'Alexandre Dumas',
    isbn: '978-0-14-044926-6',
    shelf_id: 'study-wall-a',
    shelf_name: 'Study · Wall A',
    shelf_room: 'Study',
    epub_path: 'monte.epub',
    reading_status: 'reading',
    kindle_status: 'sent'
  }),
  makeBook({
    id: 'bk-wuthering',
    title: 'Wuthering Heights',
    author: 'Emily Brontë',
    isbn: '9780141439556',
    shelf_id: 'bedside',
    shelf_name: 'Bedside Stack',
    shelf_room: 'Bedroom',
    epub_path: '',
    reading_status: 'unread'
  }),
  makeBook({
    id: 'bk-miserables',
    title: 'Les Misérables',
    author: 'Victor Hugo',
    isbn: '9780451419439',
    shelf_id: 'living-oak',
    shelf_name: 'Living Room · Oak',
    shelf_room: 'Living Room',
    epub_path: 'miserables.pdf',
    reading_status: 'finished'
  }),
  makeBook({
    id: 'bk-frankenstein',
    title: 'Frankenstein',
    author: 'Mary Shelley',
    isbn: '9780141439471',
    shelf_id: 'study-wall-a',
    shelf_name: 'Study · Wall A',
    shelf_room: 'Study',
    epub_path: 'frankenstein.epub',
    reading_status: 'unread',
    lent_to: 'Sam'
  }),
  makeBook({
    id: 'bk-left-hand',
    title: 'The Left Hand of Darkness',
    author: 'Ursula K. Le Guin',
    isbn: '9780441478125',
    shelf_id: 'bedside',
    shelf_name: 'Bedside Stack',
    shelf_room: 'Bedroom',
    epub_path: 'left-hand.epub',
    reading_status: 'reading',
    series: 'Hainish Cycle',
    series_no: '4',
    tags: 'sci-fi, classic'
  }),
  makeBook({
    id: 'bk-soledad',
    title: 'Cien años de soledad',
    author: 'Gabriel García Márquez',
    isbn: '9780307474728',
    shelf_id: 'cafe-nook',
    shelf_name: '',
    shelf_room: '',
    epub_path: '',
    reading_status: 'unread'
  })
];

describe('commandSearch catalog construction & empty/whitespace queries', () => {
  test('empty and whitespace queries return curated action -> view -> shelf -> book ordering', () => {
    const items = buildCommandItems({
      books: BOOKS,
      shelves: SHELVES,
      activeBook: BOOKS[1],
      readerOpen: false
    });

    for (const q of ['', '   ', '\t\n  ']) {
      const results = searchCommands(items, q);
      assert.equal(results.length, items.length);

      const categories = results.map((r) => r.item.category);
      const firstView = categories.indexOf('view');
      const firstShelf = categories.indexOf('shelf');
      const firstBook = categories.indexOf('book');
      assert.ok(firstView > 0, 'actions come before views');
      assert.ok(firstShelf > firstView, 'views come before shelves');
      assert.ok(firstBook > firstShelf, 'shelves come before books');

      // Active book stands first among books, followed by currently reading books.
      const bookResults = results.filter((r) => r.item.category === 'book').map((r) => r.item.book.id);
      assert.equal(bookResults[0], 'bk-wuthering');
      assert.ok(bookResults.slice(1, 3).includes('bk-monte'));
      assert.ok(bookResults.slice(1, 3).includes('bk-left-hand'));
    }
  });

  test('includes all required views and gates Quick Actions cleanly on library/active book state', () => {
    const withActive = buildCommandItems({
      books: BOOKS,
      shelves: SHELVES,
      activeBook: BOOKS[0],
      readerOpen: true
    });
    const viewTitles = withActive.filter((i) => i.category === 'view').map((i) => i.title);
    for (const required of ['Journal', 'Shelves', 'Dig Next', 'Ledger', 'Add a book', 'Directories']) {
      assert.ok(viewTitles.includes(required), `missing required view: ${required}`);
    }

    const actions = withActive.filter((i) => i.category === 'action');
    assert.deepEqual(
      actions.map((a) => a.title),
      ['Pull one for me', 'Open Reading Desk Timer', 'Toggle Reader']
    );
    assert.equal(actions[2].badge, 'Close');

    // Without active book or library volumes, Toggle Reader and Pull one for me are omitted.
    const emptyLib = buildCommandItems({ books: [], shelves: SHELVES, activeBook: null });
    assert.deepEqual(
      emptyLib.filter((i) => i.category === 'action').map((a) => a.title),
      ['Open Reading Desk Timer']
    );
  });

  test('tags EPUB, PDF, and fileless books accurately for Reader vs Focus routing', () => {
    const items = buildCommandItems({ books: BOOKS, shelves: SHELVES });
    const byId = new Map(items.filter((i) => i.category === 'book').map((i) => [i.book.id, i]));

    assert.equal(byId.get('bk-monte').readable, true);
    assert.equal(byId.get('bk-monte').bookFileKind, 'EPUB');
    assert.equal(byId.get('bk-monte').badge, 'Read');

    assert.equal(byId.get('bk-miserables').readable, true);
    assert.equal(byId.get('bk-miserables').bookFileKind, 'PDF');
    assert.equal(byId.get('bk-miserables').badge, 'PDF');

    assert.equal(byId.get('bk-wuthering').readable, false);
    assert.equal(byId.get('bk-wuthering').bookFileKind, null);
    assert.equal(byId.get('bk-wuthering').badge, 'Focus');
  });
});

describe('commandSearch fuzzy ranking, subsequence scoring, and field filtering', () => {
  const items = buildCommandItems({
    books: BOOKS,
    shelves: SHELVES,
    activeBook: BOOKS[0],
    readerOpen: false
  });

  test('exact matches outrank prefix, typo, and subsequence matches', () => {
    const exact = subsequenceScore('frankenstein', 'Frankenstein');
    const loose = subsequenceScore('frnk', 'Frankenstein');
    assert.ok(exact > loose && loose > 0);

    const frank = items.find((i) => i.id === 'book:bk-frankenstein');
    const exactScore = scoreCommandItem(frank, 'Frankenstein');
    const prefixScore = scoreCommandItem(frank, 'Franken');
    const typoScore = scoreCommandItem(frank, 'Frankenstien');
    const subseqScore = scoreCommandItem(frank, 'frnk');

    assert.ok(exactScore > prefixScore, 'exact title outranks prefix');
    assert.ok(prefixScore > typoScore, 'prefix outranks typo');
    assert.ok(typoScore > 0 && subseqScore > 0, 'both typo and subsequence match');
    assert.ok(prefixScore > subseqScore, 'prefix outranks loose subsequence');
  });

  test('subsequence acronyms and consonant shorthands rank expected targets cleanly without noise', () => {
    const lhd = searchCommands(items, 'lhd');
    assert.equal(lhd[0]?.item.id, 'book:bk-left-hand');

    const rdt = searchCommands(items, 'rdt');
    assert.equal(rdt[0]?.item.id, 'action:open-timer');

    const frnk = searchCommands(items, 'frnk');
    assert.equal(frnk[0]?.item.id, 'book:bk-frankenstein');

    const jrnl = searchCommands(items, 'jrnl');
    assert.equal(jrnl[0]?.item.id, 'view:journal');

    // Hybrid multi-token query mixing subsequence + author name
    const hybrid = searchCommands(items, 'frnk shelley');
    assert.equal(hybrid[0]?.item.id, 'book:bk-frankenstein');

    // Noise rejection: scattered non-boundary pairs and punctuation-only queries
    assert.equal(subsequenceScore('es', 'The Brothers Karamazov'), 0);
    assert.deepEqual(searchCommands(items, 'zzzqx'), []);
    assert.deepEqual(searchCommands(items, '???'), []);
  });

  test('matches books across author, room, shelf, reading status, lender, and ISBN', () => {
    // Formatted and unformatted ISBN
    assert.equal(searchCommands(items, '978-0-14-044926-6')[0]?.item.id, 'book:bk-monte');
    assert.equal(searchCommands(items, '9780140449266')[0]?.item.id, 'book:bk-monte');
    assert.equal(searchCommands(items, '0449266')[0]?.item.id, 'book:bk-monte');

    // Room name ranks the matching shelf first and also surfaces books in that room
    const bedroom = searchCommands(items, 'Bedroom');
    assert.equal(bedroom[0]?.item.id, 'shelf:bedside');
    assert.ok(bedroom.some((r) => r.item.id === 'book:bk-wuthering'));
    assert.ok(bedroom.some((r) => r.item.id === 'book:bk-left-hand'));

    // Fallback shelf/room resolution from `shelves` when book.shelf_name/shelf_room are blank
    const sunroom = searchCommands(items, 'Sunroom');
    assert.equal(sunroom[0]?.item.id, 'shelf:cafe-nook');
    assert.ok(sunroom.some((r) => r.item.id === 'book:bk-soledad'));

    // Reading status and borrower name
    const lent = searchCommands(items, 'lent');
    assert.ok(lent.some((r) => r.item.id === 'book:bk-frankenstein'));
    const borrower = searchCommands(items, 'Sam');
    assert.equal(borrower[0]?.item.id, 'book:bk-frankenstein');

    const finished = searchCommands(items, 'finished');
    assert.ok(finished.some((r) => r.item.id === 'book:bk-miserables'));

    // Multi-word author + room filter
    const dumasStudy = searchCommands(items, 'dumas study');
    assert.equal(dumasStudy[0]?.item.id, 'book:bk-monte');
  });

  test('is case-insensitive and diacritic-insensitive across books and shelves', () => {
    for (const q of ['bronte', 'BRONTE', 'Emily Brontë', 'EMILY BRONTE']) {
      assert.equal(searchCommands(items, q)[0]?.item.id, 'book:bk-wuthering', `failed for query: ${q}`);
    }

    for (const q of ['miserables', 'LES MISERABLES', 'Les Misérables']) {
      assert.equal(searchCommands(items, q)[0]?.item.id, 'book:bk-miserables', `failed for query: ${q}`);
    }

    for (const q of ['garcia marquez', 'GARCÍA MÁRQUEZ', 'anos de soledad', 'AÑOS']) {
      assert.equal(searchCommands(items, q)[0]?.item.id, 'book:bk-soledad', `failed for query: ${q}`);
    }

    for (const q of ['cafe nook', 'CAFÉ NOOK']) {
      assert.equal(searchCommands(items, q)[0]?.item.id, 'shelf:cafe-nook', `failed for query: ${q}`);
    }
  });

  test('ranks views and quick actions cleanly ahead of weaker secondary hits', () => {
    assert.equal(searchCommands(items, 'Journal')[0]?.item.id, 'view:journal');
    assert.equal(searchCommands(items, 'Directories')[0]?.item.id, 'view:directories');
    assert.equal(searchCommands(items, 'timer')[0]?.item.id, 'action:open-timer');
    assert.equal(searchCommands(items, 'pull one')[0]?.item.id, 'action:pull-random');
    assert.equal(searchCommands(items, 'toggle reader')[0]?.item.id, 'action:toggle-reader');
  });

  test('gates ISBN matching to genuine ISBN queries and prevents false positives on non-ISBN numbers', () => {
    const extraBooks = [
      ...BOOKS,
      makeBook({
        id: 'bk-isbn-trap',
        title: 'The Quiet Garden',
        author: 'A. Botanist',
        year: '2012',
        isbn: '978-0-2001-1984-0',
        catalog_no: 'No. 0099'
      }),
      makeBook({
        id: 'bk-cat-0104',
        title: 'Winter Almanac',
        author: 'C. Chronicler',
        year: '1999',
        isbn: '9780140440003',
        catalog_no: 'No. 0104'
      })
    ];
    const catalog = buildCommandItems({ books: extraBooks, shelves: SHELVES });

    // Non-ISBN numeric queries must NEVER match unrelated ISBNs
    assert.equal(
      searchCommands(catalog, '2001: A Space Odyssey').some((r) => r.item.id === 'book:bk-isbn-trap'),
      false,
      '2001 title query should not match ISBN containing 2001'
    );
    assert.equal(
      searchCommands(catalog, '1984 Orwell').some((r) => r.item.id === 'book:bk-isbn-trap'),
      false,
      '1984 Orwell query should not match ISBN containing 1984'
    );
    assert.equal(
      searchCommands(catalog, '1943').some((r) => r.item.id === 'book:bk-miserables'),
      false,
      '4-digit year 1943 should not match Les Misérables ISBN 9780451419439'
    );
    const catSearch = searchCommands(catalog, 'No. 0104');
    assert.equal(catSearch[0]?.item.id, 'book:bk-cat-0104');
    assert.equal(
      catSearch.some((r) => r.item.id === 'book:bk-monte'),
      false,
      'catalog number query should not match unrelated ISBN digits'
    );

    // Genuine ISBN queries (formatted, unformatted, prefix, and >=7-digit partial) still match
    assert.equal(searchCommands(catalog, 'isbn13: 978-0-14-044926-6')[0]?.item.id, 'book:bk-monte');
    assert.equal(searchCommands(catalog, 'isbn:9780140449266')[0]?.item.id, 'book:bk-monte');
    assert.equal(searchCommands(catalog, '0449266')[0]?.item.id, 'book:bk-monte');
  });

  test('handles missing/null fields, duplicate kindle shelf IDs, and multi-token hybrid fallback safely', () => {
    const messyShelves = [
      { id: 'kindle', name: 'Kindle Cabinet', room: null, color: undefined, sort_order: 1, book_count: 1 },
      { id: 'study', name: null, room: 'Study', color: '#e2729b', sort_order: 2, book_count: 1 }
    ];
    const messyBooks = [
      {
        id: 'bk-nulls',
        title: null,
        author: undefined,
        year: null,
        isbn: null,
        pages: 100,
        shelf_id: 'kindle',
        shelf_name: null,
        shelf_room: null,
        slot_index: 0,
        cover_url: '',
        spine_color: null,
        spine_dark: null,
        epub_path: 'sent.epub',
        file_size_bytes: 100,
        source_name: null,
        marginalia: null,
        kindle_status: 'sent',
        reading_progress: 0,
        reading_status: null,
        finished_at: null,
        lent_to: null,
        lent_at: null,
        edition_label: null,
        catalog_no: null,
        series: null,
        series_no: null,
        tags: null,
        created_at: ''
      },
      makeBook({
        id: 'bk-hybrid',
        title: 'The Shadow of the Wind',
        author: 'Carlos Ruiz Zafón',
        shelf_id: 'study',
        shelf_name: 'Study',
        shelf_room: 'Study'
      })
    ];

    const catalog = buildCommandItems({ books: messyBooks, shelves: messyShelves, activeBook: messyBooks[0] });

    // Real shelf with id 'kindle' must NOT be duplicated by virtual 'shelf:kindle'
    const kindleShelves = catalog.filter((i) => i.id === 'shelf:kindle');
    assert.equal(kindleShelves.length, 1);
    assert.equal(kindleShelves[0].title, 'Kindle Cabinet');
    assert.equal(kindleShelves[0].virtual, undefined);

    // Searching across messy null/undefined fields does not throw
    assert.doesNotThrow(() => searchCommands(catalog, 'kindle'));
    assert.doesNotThrow(() => searchCommands(catalog, 'study'));

    // Multi-token hybrid fallback runs even when a single field might produce a weak <60 subsequence hit
    const hybrid = searchCommands(catalog, 'shdw zafon');
    assert.equal(hybrid[0]?.item.id, 'book:bk-hybrid');
  });
});
