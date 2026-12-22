import type {
  AppSettings,
  Book,
  BookPreview,
  DirectorySource,
  HealthInfo,
  PreviewChapter,
  QueueJob,
  SearchResult,
  SearchSourceStatus,
  Shelf
} from './types';
import { noticeAnswer } from './offline';

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        // Only a request that carries JSON says so; a DELETE or an upload does not.
        ...(typeof init?.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {})
      }
    });
  } catch {
    noticeAnswer(url, init?.method, 0);
    throw new Error('Could not reach the Folio server. Check that it is running.');
  }
  noticeAnswer(url, init?.method, res.status);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  return data as T;
}

/** Makes a value safe to place in a URL path. */
const enc = encodeURIComponent;

export const api = {
  getHealth: () => jsonFetch<HealthInfo>('/api/health'),

  getShelves: () => jsonFetch<Shelf[]>('/api/shelves'),
  createShelf: (payload: { name: string; room: string; color?: string }) =>
    jsonFetch<Shelf>('/api/shelves', { method: 'POST', body: JSON.stringify(payload) }),
  /** Only an empty shelf can be removed, and never the last one. */
  deleteShelf: (shelfId: string) => jsonFetch<{ ok: boolean }>(`/api/shelves/${enc(shelfId)}`, { method: 'DELETE' }),

  getBooks: () => jsonFetch<Book[]>('/api/books'),
  createBook: (payload: Partial<Book>) =>
    jsonFetch<Book>('/api/books', { method: 'POST', body: JSON.stringify(payload) }),
  updateBook: (bookId: string, payload: Partial<Book>) =>
    jsonFetch<Book>(`/api/books/${enc(bookId)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  /** Moves a book one place along its own shelf. */
  reorderBook: (bookId: string, delta: -1 | 1) =>
    jsonFetch<Book>(`/api/books/${enc(bookId)}/reorder`, { method: 'POST', body: JSON.stringify({ delta }) }),
  /** Puts a book at a 0-based place on its own shelf. */
  placeBook: (bookId: string, position: number) =>
    jsonFetch<Book>(`/api/books/${enc(bookId)}/reorder`, { method: 'POST', body: JSON.stringify({ position }) }),
  /** Removes the book and its stored file. */
  deleteBook: (bookId: string) => jsonFetch<{ ok: boolean }>(`/api/books/${enc(bookId)}`, { method: 'DELETE' }),
  uploadBook: (form: FormData) => jsonFetch<Book>('/api/books/upload', { method: 'POST', body: form }),
  /** Gives a shelved book its EPUB or PDF, in place of any file it had. */
  attachFile: (bookId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return jsonFetch<Book>(`/api/books/${enc(bookId)}/file`, { method: 'POST', body: form });
  },
  /** Replaces the cover with a picture from this device. */
  uploadCover: (bookId: string, picture: Blob) => {
    const form = new FormData();
    form.append('cover', picture, 'cover.jpg');
    return jsonFetch<Book>(`/api/books/${enc(bookId)}/cover`, { method: 'POST', body: form });
  },
  /** The stored file. A PDF can be opened in the browser's own reader instead of saved. */
  fileUrl: (bookId: string, open = false) => `/api/books/${enc(bookId)}/download${open ? '?inline=1' : ''}`,
  getPreview: (bookId: string) => jsonFetch<BookPreview>(`/api/books/${enc(bookId)}/preview`),
  getPreviewChapter: (bookId: string, index: number) =>
    jsonFetch<PreviewChapter>(`/api/books/${enc(bookId)}/preview/${index}`),
  sendToKindle: (bookId: string) =>
    jsonFetch<{ ok: boolean; mode: string; message: string }>(`/api/books/${enc(bookId)}/send-kindle`, { method: 'POST', body: '{}' }),

  lookupIsbn: (isbn: string) =>
    jsonFetch<{
      title: string;
      author: string;
      year: string;
      isbn: string;
      pages: number;
      coverUrl: string;
      spineColor: string;
      spineDark: string;
    }>(`/api/isbn/${enc(isbn)}`),

  getDirectories: () => jsonFetch<DirectorySource[]>('/api/directories'),
  createDirectory: (payload: Partial<DirectorySource>) =>
    jsonFetch<DirectorySource>('/api/directories', { method: 'POST', body: JSON.stringify(payload) }),
  updateDirectory: (dirId: string, payload: Partial<DirectorySource>) =>
    jsonFetch<DirectorySource>(`/api/directories/${enc(dirId)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteDirectory: (dirId: string) => jsonFetch<{ ok: boolean }>(`/api/directories/${enc(dirId)}`, { method: 'DELETE' }),
  testDirectory: (dirId: string) =>
    jsonFetch<{ ok: boolean; latencyMs: number; message: string; count?: number }>(`/api/directories/${enc(dirId)}/test`, {
      method: 'POST',
      body: '{}'
    }),

  search: (q: string, source = 'all') =>
    jsonFetch<{ query: string; results: SearchResult[]; sources: SearchSourceStatus[] }>(
      `/api/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}`
    ),

  /**
   * Where the page loads a search result's artwork from: the Folio server, which
   * fetches it from the catalog. A catalog may refuse an image that another
   * site's page asks for, and a private one wants a password only the server has.
   */
  searchCoverSrc: (coverUrl: string) =>
    /^https?:\/\//i.test(coverUrl) ? `/api/search/cover?url=${encodeURIComponent(coverUrl)}` : coverUrl,

  getQueue: () => jsonFetch<QueueJob[]>('/api/queue'),
  acquire: (item: SearchResult & { shelfId?: string | null; autoKindle?: boolean }) =>
    jsonFetch<QueueJob>('/api/acquire', { method: 'POST', body: JSON.stringify(item) }),

  getSettings: () => jsonFetch<AppSettings>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    jsonFetch<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) })
};
