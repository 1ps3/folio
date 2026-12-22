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
  epub_path: string;
  file_size_bytes: number;
  source_name: string;
  marginalia: string;
  kindle_status: 'none' | 'ready' | 'sent';
  reading_progress: number;
  edition_label: string;
  catalog_no: string;
  created_at: string;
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
  error: string;
  auto_kindle: number;
  created_at: string;
}

export interface AppSettings {
  kindleEmail: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  cwaIngestDir: string;
  autoSendKindle: string;
  deliveryMode: string;
}

export type ViewId = 'journal' | 'library' | 'dig' | 'slip' | 'directories';
