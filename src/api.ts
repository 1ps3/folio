import type {
  AppSettings,
  Book,
  DirectorySource,
  QueueJob,
  SearchResult,
  SearchSourceStatus,
  Shelf
} from './types';

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  getHealth: () =>
    jsonFetch<{ ok: boolean; books: number; activeDirectories: number; smtpConfigured: boolean; cwaIngestDir: string }>('/api/health'),

  getShelves: () => jsonFetch<Shelf[]>('/api/shelves'),
  createShelf: (payload: { name: string; room: string; color?: string }) =>
    jsonFetch<Shelf>('/api/shelves', { method: 'POST', body: JSON.stringify(payload) }),
  deleteShelf: (id: string) => jsonFetch<{ ok: boolean }>(`/api/shelves/${id}`, { method: 'DELETE' }),

  getBooks: () => jsonFetch<Book[]>('/api/books'),
  createBook: (payload: Partial<Book>) =>
    jsonFetch<Book>('/api/books', { method: 'POST', body: JSON.stringify(payload) }),
  updateBook: (id: string, payload: Partial<Book>) =>
    jsonFetch<Book>(`/api/books/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteBook: (id: string) => jsonFetch<{ ok: boolean }>(`/api/books/${id}`, { method: 'DELETE' }),
  uploadBook: (form: FormData) => jsonFetch<Book>('/api/books/upload', { method: 'POST', body: form }),
  sendToKindle: (id: string) =>
    jsonFetch<{ ok: boolean; mode: string; message: string }>(`/api/books/${id}/send-kindle`, { method: 'POST', body: '{}' }),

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
    }>(`/api/isbn/${encodeURIComponent(isbn)}`),

  getDirectories: () => jsonFetch<DirectorySource[]>('/api/directories'),
  createDirectory: (payload: Partial<DirectorySource>) =>
    jsonFetch<DirectorySource>('/api/directories', { method: 'POST', body: JSON.stringify(payload) }),
  updateDirectory: (id: string, payload: Partial<DirectorySource>) =>
    jsonFetch<DirectorySource>(`/api/directories/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteDirectory: (id: string) => jsonFetch<{ ok: boolean }>(`/api/directories/${id}`, { method: 'DELETE' }),
  testDirectory: (id: string) =>
    jsonFetch<{ ok: boolean; latencyMs: number; message: string; count?: number }>(`/api/directories/${id}/test`, {
      method: 'POST',
      body: '{}'
    }),

  search: (q: string, source = 'all') =>
    jsonFetch<{ query: string; results: SearchResult[]; sources: SearchSourceStatus[] }>(
      `/api/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}`
    ),

  getQueue: () => jsonFetch<QueueJob[]>('/api/queue'),
  acquire: (item: SearchResult & { shelfId?: string | null; autoKindle?: boolean }) =>
    jsonFetch<QueueJob>('/api/acquire', { method: 'POST', body: JSON.stringify(item) }),

  getSettings: () => jsonFetch<AppSettings>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    jsonFetch<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) })
};
