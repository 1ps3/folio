import type { Book } from './types';

// "Is this the same book?", for warning before a second copy is fetched. The rules follow
// findFilelessTwin() in server/library.mjs, which decides where an arriving file goes.

// What Folio itself writes when nobody named the author.
const AUTHOR_PLACEHOLDERS = new Set(['', 'unknown', 'unknown author', 'uploaded edition', 'local file']);

/** The words of a title or a name: lower case, no accents, no punctuation. */
function words(value: string): string[] {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** "The Count of Monte Cristo" and "Count of Monte Cristo, The" both read "count of monte cristo". */
function titleKey(title: string): string {
  const list = words(title);
  if (list.length > 1 && /^(the|a|an)$/.test(list[0])) list.shift();
  else if (list.length > 1 && /,\s*(the|a|an)\s*$/i.test(title)) list.pop();
  return list.join(' ');
}

/** "Frankenstein; or, The Modern Prometheus" is also just "Frankenstein". */
const titleKeys = (title: string) => [titleKey(title), titleKey(title.split(/\s*[;:,]\s*or,?\s+/i)[0])].filter(Boolean);

function sameTitle(a: string, b: string): boolean {
  const keysOfB = titleKeys(b);
  return titleKeys(a).some((key) => keysOfB.includes(key));
}

/** "Austen, Jane" and "J. Austen" are one writer. A missing name does not rule a book out. */
function mayBeSameAuthor(a: string, b: string): boolean {
  const [fewer, more] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  if (AUTHOR_PLACEHOLDERS.has(fewer.join(' ')) || AUTHOR_PLACEHOLDERS.has(more.join(' '))) return true;
  const matches = (word: string, other: string) =>
    word === other || (word.length === 1 && other.startsWith(word)) || (other.length === 1 && word.startsWith(other));
  return fewer.every((word) => more.some((other) => matches(word, other)));
}

/** The 13-digit form of an ISBN; '' when it is not one. */
function isbn13(value: string): string {
  const raw = value.replace(/[^0-9Xx]/g, '').toUpperCase();
  if (/^\d{13}$/.test(raw)) return raw;
  if (!/^\d{9}[\dX]$/.test(raw)) return '';
  const core = `978${raw.slice(0, 9)}`;
  const sum = [...core].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
  return core + String((10 - (sum % 10)) % 10);
}

interface Wanted {
  title: string;
  author: string;
  isbn?: string;
}

export function isSameBook(a: Wanted, b: Wanted): boolean {
  const isbn = isbn13(a.isbn ?? '');
  if (isbn && isbn === isbn13(b.isbn ?? '')) return true;
  return sameTitle(a.title, b.title) && mayBeSameAuthor(a.author, b.author);
}

/**
 * The shelved book that a new arrival would duplicate, or null. A file does not
 * duplicate a book that is still waiting for one: it is attached to that book.
 */
export function findOwnedCopy(item: Wanted, books: Book[], bringsFile: boolean): Book | null {
  const same = books.filter((book) => isSameBook(item, book));
  if (bringsFile && same.some((book) => !book.epub_path)) return null;
  return same[0] ?? null;
}
