import { cleanIsbn, parseSearchQuery, plain, scoreQueryAgainstFields } from './fuzzy';
import type { Book } from './types';

// Finding and ordering books in the Library view. Nothing here changes a shelf.

export const SORTS = [
  { id: 'shelf', label: 'Shelf order' },
  { id: 'title', label: 'Title' },
  { id: 'author', label: 'Author' },
  { id: 'newest', label: 'Newest first' },
  { id: 'series', label: 'Series' }
] as const;
export type SortId = (typeof SORTS)[number]['id'];

export type StatusFilter = 'all' | 'unread' | 'reading' | 'finished' | 'lent';

/** A tag, series, or author the shelves are narrowed to. */
export interface Facet {
  kind: 'tag' | 'series' | 'author';
  value: string;
}

export const tagsOf = (book: Pick<Book, 'tags'>) => book.tags.split(',').map((tag) => tag.trim()).filter(Boolean);

/** "The Expanse · Book 2", or '' for a book on its own. */
export const seriesLabel = (book: Pick<Book, 'series' | 'series_no'>) =>
  book.series && book.series_no ? `${book.series} · Book ${book.series_no}` : book.series;

export const sameWords = (a: string, b: string) => plain(a) === plain(b);

export function matchesStatusFilter(book: Book, status: StatusFilter): boolean {
  if (status === 'all') return true;
  if (status === 'lent') return Boolean(book.lent_to);
  return book.reading_status === status;
}

function matchFieldFilter(book: Book, field: string, value: string): number {
  switch (field) {
    case 'author':
      return scoreQueryAgainstFields(value, [{ value: book.author, weight: 1.25 }]);
    case 'title':
      return scoreQueryAgainstFields(value, [{ value: book.title, weight: 1.35 }]);
    case 'tag':
      return scoreQueryAgainstFields(value, [{ value: book.tags, weight: 1.1 }]);
    case 'series':
      return scoreQueryAgainstFields(value, [{ value: `${book.series} ${book.series_no}`.trim(), weight: 1.1 }]);
    case 'note':
      return scoreQueryAgainstFields(value, [{ value: book.marginalia, weight: 0.9 }]);
    case 'shelf':
      return scoreQueryAgainstFields(value, [
        { value: book.shelf_name ?? '', weight: 1.0 },
        { value: book.shelf_room ?? '', weight: 0.9 }
      ]);
    case 'year':
      return plain(book.year).includes(plain(value)) ? 100 : 0;
    case 'isbn': {
      const wanted = cleanIsbn(value);
      if (!wanted) return 1;
      const have = cleanIsbn(book.isbn);
      return have && have.includes(wanted) ? 120 : 0;
    }
    case 'status': {
      const v = plain(value);
      if (!v) return 1;
      if (v === 'lent' || v === 'borrowed') return book.lent_to ? 100 : 0;
      if (v === 'kindle') return book.kindle_status === 'sent' ? 100 : 0;
      return book.reading_status.startsWith(v) ? 100 : 0;
    }
    case 'lent': {
      const v = plain(value);
      if (v === 'yes' || v === 'true' || v === 'out') return book.lent_to ? 100 : 0;
      if (v === 'no' || v === 'false') return !book.lent_to ? 100 : 0;
      return book.lent_to ? scoreQueryAgainstFields(value, [{ value: book.lent_to, weight: 1.0 }]) : 0;
    }
    default:
      return 1;
  }
}

/**
 * Finds books matching a query with accent-insensitive, typo-tolerant fuzzy matching
 * and optional `field:value` filters (e.g. `author:austen`, `tag:classic`, `status:reading`).
 * Matching books are returned ordered by relevance when a query is present.
 */
export function searchBooks(books: Book[], query: string): Book[] {
  const { filters, freeText } = parseSearchQuery(query);
  if (filters.length === 0 && !freeText) return books;

  const scored: Array<{ book: Book; score: number; index: number }> = [];

  books.forEach((book, index) => {
    let total = 0;

    for (const { field, value } of filters) {
      const s = matchFieldFilter(book, field, value);
      if (s <= 0) return;
      total += s;
    }

    if (freeText) {
      const isbnDigits = cleanIsbn(book.isbn);
      const freeScore = scoreQueryAgainstFields(freeText, [
        { value: book.title, weight: 1.35 },
        { value: book.author, weight: 1.2 },
        { value: `${book.series} ${book.series_no}`.trim(), weight: 1.0 },
        { value: book.tags, weight: 0.95 },
        { value: book.isbn, weight: 1.15 },
        { value: isbnDigits, weight: 1.15 },
        { value: book.year, weight: 0.85 },
        { value: book.lent_to, weight: 0.75 },
        { value: book.shelf_name ?? '', weight: 0.65 },
        { value: book.marginalia, weight: 0.55 }
      ]);
      if (freeScore <= 0) return;
      total += freeScore;
    }

    scored.push({ book, score: total, index });
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ book }) => book);
}

export const matchesFacet = (book: Book, { kind, value }: Facet): boolean => {
  if (kind === 'series') return sameWords(book.series, value);
  if (kind === 'author') {
    if (sameWords(book.author, value)) return true;
    return book.author.split(/\s*[,;&]\s*/).some((part) => sameWords(part, value));
  }
  return tagsOf(book).some((tag) => sameWords(tag, value));
};

/** Every series and tag in use, with how many books carry it. */
export function facetsOf(books: Book[]): Array<Facet & { count: number }> {
  const found = new Map<string, Facet & { count: number }>();
  const add = (kind: 'tag' | 'series', value: string) => {
    const key = `${kind} ${plain(value)}`;
    const known = found.get(key);
    if (known) known.count += 1;
    else found.set(key, { kind, value, count: 1 });
  };
  for (const book of books) {
    if (book.series) add('series', book.series);
    for (const tag of tagsOf(book)) add('tag', tag);
  }
  return [...found.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value));
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const titleKey = (title: string) => title.replace(/^(the|a|an)\s+/i, '').replace(/^[^\p{L}\p{N}]+/u, '');

/** "Jane Austen" and "Austen, Jane" both sort under Austen. */
function authorKey(author: string): string {
  if (/^[^\s,]+,[^,]+$/.test(author)) return author.replace(',', '');
  const names = author.split(/\s*[,;&]\s*|\s+and\s+/i)[0].trim().split(/\s+/);
  return `${names.at(-1) ?? ''} ${names.slice(0, -1).join(' ')}`;
}

const byTitle = (a: Book, b: Book) => collator.compare(titleKey(a.title), titleKey(b.title));
const numberIn = (book: Book) => {
  const number = parseFloat(book.series_no);
  return Number.isFinite(number) ? number : Number.MAX_VALUE;
};
/** Books of one series side by side, in their order; books without a series after them. */
const bySeries = (a: Book, b: Book) =>
  Number(!a.series) - Number(!b.series) ||
  collator.compare(titleKey(a.series), titleKey(b.series)) ||
  (a.series ? Math.sign(numberIn(a) - numberIn(b)) : 0);

export function sortBooks(books: Book[], sort: SortId): Book[] {
  const list = [...books];
  switch (sort) {
    case 'title':
      return list.sort(byTitle);
    case 'author':
      return list.sort(
        (a, b) => collator.compare(authorKey(a.author), authorKey(b.author)) || bySeries(a, b) || byTitle(a, b)
      );
    case 'newest':
      return list.sort((a, b) => b.created_at.localeCompare(a.created_at));
    case 'series':
      return list.sort((a, b) => bySeries(a, b) || byTitle(a, b));
    default:
      return list;
  }
}
