export interface Shelf {
  id: string;
  name: string;
  room: string;
  color: string;
  sort_order: number;
  book_count: number;
}

export interface Book {
  id: string;
  title: string;
  author: string;
  year: string;
  isbn: string;
  pages: number;
  shelf_id: string | null;
  shelf_name?: string | null;
  shelf_room?: string | null;
  slot_index: number;
  cover_url: string;
  spine_color: string;
  spine_dark: string;
  /** File name of the stored EPUB or PDF, or '' when Folio holds no file for this book. */
  epub_path: string;
  file_size_bytes: number;
  source_name: string;
  marginalia: string;
  kindle_status: 'none' | 'ready' | 'sent';
  reading_progress: number;
  edition_label: string;
  catalog_no: string;
  created_at: string;
  /** Only in the answer to an upload: true when the file went to a book that was already shelved. */
  filled_existing?: boolean;
}

/** What an EPUB says about itself, and its chapters in reading order. */
export interface BookPreview {
  title: string;
  author: string;
  language: string;
  publisher: string;
  year: string;
  isbn: string;
  description: string;
  hasCover: boolean;
  chapters: Array<{ index: number; title: string }>;
}

/** One chapter of an EPUB as plain text. The book's own markup never reaches the page. */
export interface PreviewChapter {
  index: number;
  title: string;
  chapterCount: number;
  blocks: Array<{ type: 'heading' | 'paragraph' | 'quote' | 'break'; text: string }>;
  /** True when a very long chapter was cut short. */
  truncated: boolean;
}

export type DirectoryKind =
  | 'standard_ebooks'
  | 'gutenberg'
  | 'openlibrary'
  | 'opds'
  | 'local_folder'
  | 'shelfmark'
  | 'readarr';

export interface DirectorySource {
  id: string;
  name: string;
  kind: DirectoryKind;
  url: string;
  /** The server never returns stored secrets: a set key or password arrives as SECRET_MASK. */
  api_key: string;
  username: string;
  password: string;
  enabled: number;
  built_in: number;
  description: string;
}

export interface SearchResult {
  id: string;
  title: string;
  author: string;
  year: string;
  isbn: string;
  pages: number;
  coverUrl: string;
  downloadUrl: string;
  format: string;
  sourceId: string;
  sourceName: string;
  sourceKind: DirectoryKind;
  spineColor: string;
  spineDark: string;
  summary: string;
}

export interface SearchSourceStatus {
  sourceId: string;
  sourceName: string;
  ok: boolean;
  count: number;
  error: string | null;
}

export interface QueueJob {
  id: string;
  book_id: string | null;
  title: string;
  author: string;
  source_name: string;
  download_url: string;
  format: string;
  status: 'queued' | 'downloading' | 'processing' | 'ready' | 'cataloged' | 'sent_to_kindle' | 'failed';
  progress: number;
  /** Why a job failed, or why a saved book could not be delivered. '' otherwise. */
  error: string;
  auto_kindle: number;
  created_at: string;
}

export interface AppSettings {
  kindleEmail: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  /** Arrives as SECRET_MASK when a password is stored; sending the mask back leaves it unchanged. */
  smtpPass: string;
  smtpFrom: string;
  cwaIngestDir: string;
  autoSendKindle: string;
}

export interface HealthInfo {
  ok: boolean;
  books: number;
  activeDirectories: number;
  smtpConfigured: boolean;
}

/** What the server sends in place of a stored password or API key. */
export const SECRET_MASK = '••••••••';

export const VIEW_IDS = ['journal', 'library', 'dig', 'slip', 'directories'] as const;
export type ViewId = (typeof VIEW_IDS)[number];
