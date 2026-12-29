import type { Room } from './lib/roomSchema';
import type {
  AppSettings,
  Book,
  BookPeek,
  BookPreview,
  ClubAuthConfig,
  ClubCopy,
  ClubDetail,
  ClubMember,
  ClubMessage,
  ClubPick,
  ClubPoll,
  ClubProfile,
  ClubSummary,
  ClubThread,
  CsvImportResult,
  DirectorySource,
  HealthInfo,
  PreviewChapter,
  QueueJob,
  ReadingPlace,
  ReadingStatus,
  SearchResult,
  SearchScope,
  SearchSourceStatus,
  Shelf,
  TbrItem,
  WantedBook
} from './types';
import { beginRequest, noticeAnswer } from './offline';

/** A refusal from the server. `data` is its whole answer. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly data: { duplicate?: { id: string; title: string }; code?: string },
    readonly status = 0
  ) {
    super(message);
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const reqToken = beginRequest();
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
    noticeAnswer(url, init?.method, 0, reqToken);
    throw new Error('Could not reach the Folio server. Check that it is running.');
  }
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const authedJson =
    res.status >= 200 &&
    res.status < 300 &&
    !res.redirected &&
    (res.type === 'basic' || res.type === 'default') &&
    ct === 'application/json' &&
    res.headers.get('x-folio-offline') !== '1';
  const swHandledAuth = res.headers.get('x-folio-sw-auth') === '1';
  const swLive = res.headers.get('x-folio-sw-live') === '1';
  noticeAnswer(url, init?.method, res.status, reqToken, authedJson, swHandledAuth, swLive);
  const data = await res.json().catch(() => ({}));
  // The page is served from disk and is always the newest; a running server keeps the code it started with.
  if (res.status === 404 && data?.error === 'API route not found') {
    throw new Error('Folio has been updated. Stop it and start it again on the server to use this.');
  }
  if (!res.ok) {
    throw new ApiError((data && data.error) || `Request failed (${res.status})`, data ?? {}, res.status);
  }
  return data as T;
}

/** A saved copy from before an upgrade, or a server not restarted since, leaves the newer fields out. */
const complete = (book: Book): Book => ({
  ...book,
  series: book.series ?? '',
  series_no: book.series_no ?? '',
  tags: book.tags ?? '',
  reading_status: book.reading_status || 'unread',
  finished_at: book.finished_at ?? '',
  lent_to: book.lent_to ?? '',
  lent_at: book.lent_at ?? ''
});
const bookFetch = async (url: string, init?: RequestInit) => complete(await jsonFetch<Book>(url, init));

/** Makes a value safe to place in a URL path. */
const enc = encodeURIComponent;

export const clubEventTypes = [
  'poll_updated', 'message_created', 'thread_created', 'pick_updated',
  'member_updated', 'copy_updated', 'club_updated'
] as const;

export function totalPollVotes(poll: ClubPoll): number {
  return poll.options.reduce((total, option) => total + option.vote_count, 0);
}

interface ClubPollNomination {
  title: string;
  author?: string;
  cover_url?: string;
  source_name?: string;
  download_url?: string;
  spine_color?: string;
}

export const api = {
  getRoom: () => jsonFetch<{ room: Room | null }>('/api/room'),
  saveRoom: (room: Room) => jsonFetch<{ ok: true }>('/api/room', { method: 'PUT', body: JSON.stringify(room) }),
  deleteRoom: () => jsonFetch<{ ok: true }>('/api/room', { method: 'DELETE' }),

  getHealth: () => jsonFetch<HealthInfo>('/api/health'),

  getShelves: () => jsonFetch<Shelf[]>('/api/shelves'),
  createShelf: (payload: { name: string; room: string; color?: string }) =>
    jsonFetch<Shelf>('/api/shelves', { method: 'POST', body: JSON.stringify(payload) }),
  /** Only an empty shelf can be removed, and never the last one. */
  deleteShelf: (shelfId: string) => jsonFetch<{ ok: boolean }>(`/api/shelves/${enc(shelfId)}`, { method: 'DELETE' }),

  getBooks: async () => (await jsonFetch<Book[]>('/api/books')).map(complete),
  createBook: (payload: Partial<Book> & { shelf_import?: boolean }) =>
    bookFetch('/api/books', { method: 'POST', body: JSON.stringify(payload) }),
  updateBook: (bookId: string, payload: Partial<Book>) =>
    bookFetch(`/api/books/${enc(bookId)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  /** Moves a book one place along its own shelf. */
  reorderBook: (bookId: string, delta: -1 | 1) =>
    bookFetch(`/api/books/${enc(bookId)}/reorder`, { method: 'POST', body: JSON.stringify({ delta }) }),
  /** Puts a book at a 0-based place on its own shelf. */
  placeBook: (bookId: string, position: number) =>
    bookFetch(`/api/books/${enc(bookId)}/reorder`, { method: 'POST', body: JSON.stringify({ position }) }),
  /** Removes the book and its stored file. */
  deleteBook: (bookId: string) => jsonFetch<{ ok: boolean }>(`/api/books/${enc(bookId)}`, { method: 'DELETE' }),
  uploadBook: (form: FormData) => bookFetch('/api/books/upload', { method: 'POST', body: form }),
  /** Imports a Goodreads or StoryGraph CSV export into a shelf. */
  importCsv: async (file: File, shelfId?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (shelfId) form.append('shelf_id', shelfId);
    const res = await jsonFetch<CsvImportResult>('/api/books/import-csv', { method: 'POST', body: form });
    return { ...res, books: (res.books || []).map(complete) };
  },
  /** Gives a shelved book its EPUB or PDF, in place of any file it had. */
  attachFile: (bookId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return bookFetch(`/api/books/${enc(bookId)}/file`, { method: 'POST', body: form });
  },
  /** Replaces the cover with a picture from this device. */
  uploadCover: (bookId: string, picture: Blob) => {
    const form = new FormData();
    form.append('cover', picture, 'cover.jpg');
    return bookFetch(`/api/books/${enc(bookId)}/cover`, { method: 'POST', body: form });
  },
  /** The stored file. A PDF can be opened in the browser's own reader instead of saved. */
  fileUrl: (bookId: string, open = false) => `/api/books/${enc(bookId)}/download${open ? '?inline=1' : ''}`,
  getPreview: (bookId: string) => jsonFetch<BookPreview>(`/api/books/${enc(bookId)}/preview`),
  getPreviewChapter: (bookId: string, index: number) =>
    jsonFetch<PreviewChapter>(`/api/books/${enc(bookId)}/preview/${index}`),
  /** Remembers where the reader is. It also gets through while the page is being closed. */
  savePlace: (bookId: string, place: ReadingPlace) =>
    jsonFetch<{ ok: boolean }>(`/api/books/${enc(bookId)}/place`, {
      method: 'PUT',
      body: JSON.stringify(place),
      keepalive: true
    }),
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

  search: (q: string, source = 'all', scope: SearchScope = 'all') =>
    jsonFetch<{
      query: string;
      scope?: SearchScope;
      results: SearchResult[];
      sources: SearchSourceStatus[];
      suggestion?: string | null;
    }>(
      `/api/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}${
        scope !== 'all' ? `&scope=${encodeURIComponent(scope)}` : ''
      }`
    ),

  /**
   * Where the page loads a search result's artwork from: the Folio server, which
   * fetches it from the catalog. A catalog may refuse an image that another
   * site's page asks for, and a private one wants a password only the server has.
   */
  searchCoverSrc: (coverUrl: string) =>
    /^https?:\/\//i.test(coverUrl) ? `/api/search/cover?url=${encodeURIComponent(coverUrl)}` : coverUrl,

  /** The first pages of a search result, without fetching it. */
  peek: (item: WantedBook) => jsonFetch<BookPeek>('/api/search/peek', { method: 'POST', body: JSON.stringify(item) }),
  /** What OpenLibrary says a work is about; its search results come without that. */
  about: async (work: string) =>
    (await jsonFetch<{ description: string }>(`/api/search/about?work=${enc(work)}`)).description,

  getQueue: () => jsonFetch<QueueJob[]>('/api/queue'),
  acquire: (item: WantedBook & { shelfId?: string | null; autoKindle?: boolean }) =>
    jsonFetch<QueueJob>('/api/acquire', { method: 'POST', body: JSON.stringify(item) }),

  getTbr: () => jsonFetch<TbrItem[]>('/api/tbr'),
  addToTbr: (item: WantedBook) => jsonFetch<TbrItem>('/api/tbr', { method: 'POST', body: JSON.stringify(item) }),
  removeFromTbr: (id: string) => jsonFetch<{ ok: boolean }>(`/api/tbr/${enc(id)}`, { method: 'DELETE' }),

  /** Sends a one-page test to the Kindle with the saved settings. */
  testKindle: () =>
    jsonFetch<{ ok: boolean; mode: string; message: string }>('/api/settings/test-kindle', { method: 'POST', body: '{}' }),

  getSettings: () => jsonFetch<AppSettings>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    jsonFetch<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),

  // ── Book Clubs ──
  getClubProfile: () =>
    jsonFetch<{ profile: ClubProfile | null; authConfig: ClubAuthConfig }>('/api/clubs/profile'),
  saveClubProfile: (payload: { display_name: string; avatar_color?: string }) =>
    jsonFetch<{ profile: ClubProfile }>('/api/clubs/profile', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  getClubs: () => jsonFetch<{ profile: ClubProfile | null; clubs: ClubSummary[] }>('/api/clubs'),
  createClub: (payload: {
    name: string;
    accent_color?: string;
    current_pick?: ClubPick | null;
    meeting_at?: string;
    checkpoint_label?: string;
  }) =>
    jsonFetch<ClubDetail>('/api/clubs', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  joinClub: (invite_code: string) =>
    jsonFetch<ClubDetail>('/api/clubs/join', {
      method: 'POST',
      body: JSON.stringify({ invite_code })
    }),
  getClub: (clubId: string) => jsonFetch<ClubDetail>(`/api/clubs/${enc(clubId)}`),
  updateClub: (
    clubId: string,
    payload: {
      name?: string;
      accent_color?: string;
      current_pick?: ClubPick | null;
      meeting_at?: string;
      checkpoint_label?: string;
      rotate_invite?: boolean;
    }
  ) =>
    jsonFetch<ClubSummary>(`/api/clubs/${enc(clubId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  markClubSeen: (clubId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/clubs/${enc(clubId)}/seen`, {
      method: 'POST',
      body: '{}'
    }),
  leaveClub: (clubId: string) =>
    jsonFetch<{ ok: boolean; deleted: boolean }>(`/api/clubs/${enc(clubId)}/leave`, {
      method: 'POST',
      body: '{}'
    }),
  deleteClub: (clubId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/clubs/${enc(clubId)}`, { method: 'DELETE' }),
  updateClubProgress: (
    clubId: string,
    payload: { reading_progress?: number; reading_status?: ReadingStatus; share_progress?: boolean }
  ) =>
    jsonFetch<ClubMember>(`/api/clubs/${enc(clubId)}/progress`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  getClubThreads: (clubId: string) => jsonFetch<ClubThread[]>(`/api/clubs/${enc(clubId)}/threads`),
  createClubThread: (clubId: string, payload: { title: string; min_progress_pct?: number }) =>
    jsonFetch<ClubThread>(`/api/clubs/${enc(clubId)}/threads`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  getClubMessages: (clubId: string, threadId: string, peek = false) =>
    jsonFetch<{ thread: ClubThread; messages: ClubMessage[]; locked?: boolean }>(
      `/api/clubs/${enc(clubId)}/threads/${enc(threadId)}/messages${peek ? '?peek=1' : ''}`
    ),
  postClubMessage: (
    clubId: string,
    threadId: string,
    payload: { body: string; quote_text?: string; quote_chapter?: string }
  ) =>
    jsonFetch<ClubMessage>(`/api/clubs/${enc(clubId)}/threads/${enc(threadId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  clubEventsUrl: (clubId: string) => `/api/clubs/${enc(clubId)}/events`,
  getClubPolls: (clubId: string) => jsonFetch<ClubPoll[]>(`/api/clubs/${enc(clubId)}/polls`),
  createClubPoll: (
    clubId: string,
    payload: { title: string; options?: ClubPollNomination[] }
  ) =>
    jsonFetch<ClubPoll>(`/api/clubs/${enc(clubId)}/polls`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  addClubPollOption: (
    clubId: string,
    pollId: string,
    payload: ClubPollNomination
  ) =>
    jsonFetch<ClubPoll>(`/api/clubs/${enc(clubId)}/polls/${enc(pollId)}/options`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  voteClubPoll: (clubId: string, pollId: string, option_id: string | null) =>
    jsonFetch<ClubPoll>(`/api/clubs/${enc(clubId)}/polls/${enc(pollId)}/vote`, {
      method: 'POST',
      body: JSON.stringify({ option_id })
    }),
  unvoteClubPoll: (clubId: string, pollId: string) =>
    jsonFetch<ClubPoll>(`/api/clubs/${enc(clubId)}/polls/${enc(pollId)}/vote`, {
      method: 'DELETE'
    }),
  closeClubPoll: (clubId: string, pollId: string) =>
    jsonFetch<ClubPoll>(`/api/clubs/${enc(clubId)}/polls/${enc(pollId)}/close`, {
      method: 'POST',
      body: '{}'
    }),
  promoteClubPoll: (clubId: string, pollId: string, option_id?: string) =>
    jsonFetch<{ club: ClubSummary; poll: ClubPoll }>(
      `/api/clubs/${enc(clubId)}/polls/${enc(pollId)}/promote`,
      {
        method: 'POST',
        body: JSON.stringify(option_id ? { option_id } : {})
      }
    ),
  getClubCopies: (clubId: string) => jsonFetch<ClubCopy[]>(`/api/clubs/${enc(clubId)}/copies`),
  createClubCopy: (
    clubId: string,
    payload: { book_id?: string | null; title: string; author?: string; condition_note?: string }
  ) =>
    jsonFetch<ClubCopy>(`/api/clubs/${enc(clubId)}/copies`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  updateClubCopy: (
    clubId: string,
    copyId: string,
    payload: { status?: 'available' | 'lent'; borrower_name?: string; condition_note?: string }
  ) =>
    jsonFetch<ClubCopy>(`/api/clubs/${enc(clubId)}/copies/${enc(copyId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  deleteClubCopy: (clubId: string, copyId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/clubs/${enc(clubId)}/copies/${enc(copyId)}`, {
      method: 'DELETE'
    })
};
