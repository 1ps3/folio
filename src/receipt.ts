import { isActiveJob } from './components/DownloadBar';
import type { Book, QueueJob, WantedBook } from './types';

/** One line of the receipt: a download, or an uploaded file. */
export interface ReceiptEntry {
  /** The download's job id, or the uploaded book's own id. */
  id: string;
  bookId: string | null;
  title: string;
  author: string;
  /** What was asked for, so that a failed download can be tried again. */
  item?: WantedBook;
}

export interface ReceiptRow {
  entry: ReceiptEntry;
  job?: QueueJob;
  book?: Book;
}

const STORED_AS = 'folio.receipt';

/** The receipt outlives a reload, like the downloads on it. */
export function storedReceipt(): ReceiptEntry[] {
  try {
    const stored = JSON.parse(localStorage.getItem(STORED_AS) || '[]');
    return Array.isArray(stored) ? stored.filter((e) => e && typeof e.id === 'string') : [];
  } catch {
    return [];
  }
}

export function storeReceipt(entries: ReceiptEntry[]) {
  try {
    if (entries.length > 0) localStorage.setItem(STORED_AS, JSON.stringify(entries));
    else localStorage.removeItem(STORED_AS);
  } catch {
    // Private windows may refuse storage; the receipt then lasts until the reload.
  }
}

/** What each line stands for now. A book removed from the shelves since leaves the receipt too. */
export function receiptRows(entries: ReceiptEntry[], queue: QueueJob[], books: Book[]): ReceiptRow[] {
  return entries.flatMap((entry) => {
    const job = queue.find((j) => j.id === entry.id);
    const bookId = job?.book_id || entry.bookId;
    const book = books.find((b) => b.id === bookId);
    return book || (job && (isActiveJob(job) || job.status === 'failed')) ? [{ entry, job, book }] : [];
  });
}
