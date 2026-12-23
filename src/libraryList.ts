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

/** A tag or a series the shelves are narrowed to. */
export interface Facet {
  kind: 'tag' | 'series';
  value: string;
}

export const tagsOf = (book: Pick<Book, 'tags'>) => book.tags.split(',').map((tag) => tag.trim()).filter(Boolean);

/** "The Expanse · Book 2", or '' for a book on its own. */
export const seriesLabel = (book: Pick<Book, 'series' | 'series_no'>) =>
  book.series && book.series_no ? `${book.series} · Book ${book.series_no}` : book.series;

/** Lower case and without accents, so "bronte" finds "Brontë". */
const plain = (value: string) =>
  value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’ʼ`]/g, "'");
export const sameWords = (a: string, b: string) => plain(a) === plain(b);

/** The books that contain every word typed, wherever each one stands. */
export function searchBooks(books: Book[], query: string): Book[] {
  const wanted = plain(query).split(/\s+/).filter(Boolean);
  if (wanted.length === 0) return books;
  return books.filter((book) => {
    const isbn = book.isbn.replace(/-/g, '');
    const text = plain([book.title, book.author, book.series, book.tags, book.year, book.isbn, isbn].join(' '));
    return wanted.every((word) => text.includes(word));
  });
}

export const matchesFacet = (book: Book, { kind, value }: Facet) =>
  kind === 'series' ? sameWords(book.series, value) : tagsOf(book).some((tag) => sameWords(tag, value));

/** Every series and tag in use, with how many books carry it. */
export function facetsOf(books: Book[]): Array<Facet & { count: number }> {
  const found = new Map<string, Facet & { count: number }>();
  const add = (kind: Facet['kind'], value: string) => {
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
