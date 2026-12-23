import { isSameBook } from './duplicates';
import type { DirectoryKind, SearchResult } from './types';

/** The same book as several sources offer it, the best copy first. */
export interface Edition {
  id: string;
  versions: SearchResult[];
}

/** Folio downloads http(s) links and copies local files; anything else is shelved as a catalog record. */
export const isFetchable = (item: { downloadUrl: string }) => /^(https?|local):/i.test(item.downloadUrl);

/** An EPUB can be looked into before it is fetched. */
export const canLookInside = (item: { downloadUrl: string; format: string }) =>
  isFetchable(item) && !/pdf/i.test(item.format) && !/\.pdf$/i.test(item.downloadUrl);

// A file of one's own first, then the edited ones, then plain ones, then scans.
const SOURCE_ORDER: DirectoryKind[] = [
  'local_folder', 'standard_ebooks', 'opds', 'gutenberg', 'openlibrary', 'shelfmark', 'readarr'
];

function rank(item: SearchResult): number {
  const own = navigator.language.split('-')[0].toLowerCase();
  return (
    (isFetchable(item) ? 0 : 1000) +
    (item.language && item.language !== own ? 100 : 0) +
    (canLookInside(item) ? 0 : 50) +
    SOURCE_ORDER.indexOf(item.sourceKind)
  );
}

/** "Dracula: A Novel" and "Dracula (Illustrated Edition)" are filed under "Dracula". */
const plain = (item: SearchResult) => ({
  ...item,
  title:
    item.title
      .replace(/\s*[([][^)\]]*\b(edition|illustrated|annotated|unabridged)\b[^)\]]*[)\]]\s*$/i, '')
      .replace(/\s*:\s*an? (novel|romance|story|tale)\s*$/i, '') || item.title
});

/** Puts the copies of one book together. The books keep the order in which the search found them. */
export function groupEditions(results: SearchResult[]): Edition[] {
  const groups: SearchResult[][] = [];
  for (const item of results) {
    const group = groups.find((versions) => versions.some((other) => isSameBook(plain(item), plain(other))));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups.map((group) => {
    const ranked = group.map((item, i) => ({ item, i })).sort((a, b) => rank(a.item) - rank(b.item) || a.i - b.i);
    const versions = ranked.map(({ item }) => item);
    // Records without a file say nothing next to a copy that has one, and one of them says as much as five.
    const useful = versions.filter((item) => item.downloadUrl);
    return { id: group[0].id, versions: useful.length > 0 ? useful : versions.slice(0, 1) };
  });
}

/** The language's name, in the reader's own language: "French". */
export function languageName(code: string): string {
  if (!code) return '';
  try {
    return new Intl.DisplayNames(undefined, { type: 'language' }).of(code) ?? '';
  } catch {
    return '';
  }
}
