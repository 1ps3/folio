import type { Book } from './types';

/** 'PDF' for a stored PDF, otherwise 'EPUB'. */
export function fileKind(book: Pick<Book, 'epub_path'>): 'EPUB' | 'PDF' {
  return /\.pdf$/i.test(book.epub_path) ? 'PDF' : 'EPUB';
}

/** "EPUB3 · 3.1 MB" or "PDF · 0.4 MB"; null when no file size is recorded. */
export function fileSizeLabel(book: Pick<Book, 'epub_path' | 'file_size_bytes'>): string | null {
  if (!book.file_size_bytes) return null;
  const megabytes = (book.file_size_bytes / (1024 * 1024)).toFixed(1);
  return `${fileKind(book) === 'PDF' ? 'PDF' : 'EPUB3'} · ${megabytes} MB`;
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
