import type { AppSettings, Book, HealthInfo } from './types';

/** What a file picker for a book offers. The server decides by the file's first bytes, not by its name. */
export const BOOK_FILE_TYPES = '.epub,.pdf,application/epub+zip,application/pdf';

/** The server refuses book files above this size. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** 'PDF' for a stored PDF, otherwise 'EPUB'. */
export function fileKind(book: Pick<Book, 'epub_path'>): 'EPUB' | 'PDF' {
  return /\.pdf$/i.test(book.epub_path) ? 'PDF' : 'EPUB';
}

/** "3.1 MB", or "48 KB" for a very small file. */
export function sizeLabel(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  // Below this, one decimal place would read "0.0 MB".
  return megabytes < 0.05 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${megabytes.toFixed(1)} MB`;
}

/** "EPUB3 · 3.1 MB", "PDF · 0.4 MB" or, for a very small file, "EPUB3 · 48 KB"; null when the book has no file. */
export function fileSizeLabel(book: Pick<Book, 'epub_path' | 'file_size_bytes'>): string | null {
  if (!book.epub_path || !book.file_size_bytes) return null;
  return `${fileKind(book) === 'PDF' ? 'PDF' : 'EPUB3'} · ${sizeLabel(book.file_size_bytes)}`;
}

/** What stands in for the file details of a book that has none. */
export const NO_FILE_LABEL = 'No file yet';

/** Only a book with a file can have been delivered. */
export function isOnKindle(book: Pick<Book, 'epub_path' | 'kindle_status'>): boolean {
  return Boolean(book.epub_path) && book.kindle_status === 'sent';
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Today's local calendar date as YYYY-MM-DD. */
export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** True when Send-to-Kindle is configured via server health (CWA/SMTP) or saved SMTP + Kindle email. */
export function isKindleConfigured(settings: AppSettings, health?: HealthInfo | null): boolean {
  return (
    Boolean(health?.kindleConfigured) ||
    (Boolean(settings.smtpHost?.trim()) && Boolean(settings.kindleEmail?.trim()))
  );
}

/** Full shareable invite link for a Book Club code. */
export function clubInviteUrl(code: string): string {
  return `${window.location.origin}${window.location.pathname}#/join/${encodeURIComponent(code)}`;
}
