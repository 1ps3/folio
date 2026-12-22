import type { Book } from './types';

/** What a file picker for a book offers. The server decides by the file's first bytes, not by its name. */
export const BOOK_FILE_TYPES = '.epub,.pdf,application/epub+zip,application/pdf';

/** The server refuses book files above this size. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** 'PDF' for a stored PDF, otherwise 'EPUB'. */
export function fileKind(book: Pick<Book, 'epub_path'>): 'EPUB' | 'PDF' {
  return /\.pdf$/i.test(book.epub_path) ? 'PDF' : 'EPUB';
}

/** "EPUB3 · 3.1 MB", "PDF · 0.4 MB" or, for a very small file, "EPUB3 · 48 KB"; null when no file size is recorded. */
export function fileSizeLabel(book: Pick<Book, 'epub_path' | 'file_size_bytes'>): string | null {
  if (!book.file_size_bytes) return null;
  const megabytes = book.file_size_bytes / (1024 * 1024);
  // Below this, one decimal place would read "0.0 MB".
  const size = megabytes < 0.05 ? `${Math.max(1, Math.round(book.file_size_bytes / 1024))} KB` : `${megabytes.toFixed(1)} MB`;
  return `${fileKind(book) === 'PDF' ? 'PDF' : 'EPUB3'} · ${size}`;
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
