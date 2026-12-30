export interface Shelf {
  id: string;
  name: string;
  room: string;
  color: string;
  sort_order: number;
  book_count: number;
}

export type ReadingStatus = 'unread' | 'reading' | 'finished';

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
  reading_status: ReadingStatus;
  /** YYYY-MM-DD date finished, or '' when not finished or unknown. */
  finished_at: string;
  /** Name of the person who borrowed the physical book, or '' when on the shelf. */
  lent_to: string;
  /** YYYY-MM-DD date lent out, or '' when on the shelf. */
  lent_at: string;
  edition_label: string;
  catalog_no: string;
  series: string;
  /** Its number in the series, as text: there are books 2.5. */
  series_no: string;
  /** Comma-separated. tagsOf() in libraryList.ts takes them apart. */
  tags: string;
  created_at: string;
  /** Only in the answer to an upload: true when the file went to a book that was already shelved. */
  filled_existing?: boolean;
}

export interface CsvImportResult {
  format: string;
  imported: number;
  skipped: number;
  total: number;
  books: Book[];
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
  /** Where the reader was left. Missing until the server knows about places. */
  place?: ReadingPlace;
}

/** A chapter, and the first paragraph on screen in it. */
export interface ReadingPlace {
  chapter: number;
  block: number;
}

/** One chapter of an EPUB as plain text. The book's own markup never reaches the page. */
export interface PreviewChapter {
  index: number;
  title: string;
  chapterCount: number;
  blocks: Array<{
    type: 'heading' | 'paragraph' | 'quote' | 'break';
    text: string;
    /** Stretches of `text` set in italics, as [start, end]. */
    italic?: Array<[number, number]>;
  }>;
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
  /** What the book is about; '' when the source does not say. */
  summary: string;
  /** Something about this copy of it. */
  note: string;
  /** A two- or three-letter code; '' when the source does not say. */
  language: string;
}

/** A look into a book that has not been fetched. */
export interface BookPeek {
  title: string;
  author: string;
  language: string;
  publisher: string;
  year: string;
  description: string;
  /** The whole file's, in bytes. */
  size: number;
  /** The chapter that the pages were taken from. */
  from: string;
  blocks: PreviewChapter['blocks'];
}

/** What is needed to show a book from a search and to fetch it. */
export type WantedBook = Omit<SearchResult, 'sourceKind' | 'summary' | 'note' | 'language'>;

/** A book saved to be read later. */
export interface TbrItem extends WantedBook {
  created_at: string;
}

export type SearchScope = 'all' | 'title' | 'author' | 'isbn';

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
  kindleConfigured?: boolean;
}

/** What the server sends in place of a stored password or API key. */
export const SECRET_MASK = '••••••••';

export const VIEW_IDS = ['journal', 'library', 'ledger', 'dig', 'tbr', 'add', 'directories'] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export type ClubTab = 'club' | 'chat' | 'polls' | 'shelf';

export interface ClubProfile {
  id: string;
  display_name: string;
  avatar_color: string;
  auth_provider: string;
  created_at: string;
}

export interface ClubAuthConfig {
  localEnabled: boolean;
  googleEnabled: boolean;
  appleEnabled: boolean;
  proxyIdentityActive: boolean;
}

export interface ClubPick {
  title: string;
  author: string;
  cover_url: string;
  spine_color: string;
  spine_dark?: string;
  isbn?: string;
  year?: string;
  pages?: number;
  download_url?: string;
  source_name?: string;
  book_id?: string | null;
}

export interface ClubSummary {
  id: string;
  name: string;
  accent_color: string;
  invite_code: string;
  current_pick: ClubPick | null;
  meeting_at: string;
  checkpoint_label: string;
  created_by: string;
  created_at: string;
  role: 'host' | 'member';
  member_count: number;
  unread_count: number;
  my_progress: number;
  my_status: ReadingStatus;
  share_progress: boolean;
}

export interface ClubMember {
  profile_id: string;
  display_name: string;
  avatar_color: string;
  role: 'host' | 'member';
  reading_progress: number | null;
  reading_status: ReadingStatus | null;
  share_progress: boolean;
  last_seen_at: string;
  joined_at: string;
  is_me: boolean;
}

export interface ClubThread {
  id: string;
  club_id: string;
  title: string;
  min_progress_pct: number;
  is_general: boolean;
  created_by: string;
  created_at: string;
  message_count: number;
  last_message_at: string | null;
  last_preview: string;
  locked_for_me: boolean;
}

export interface ClubMessage {
  id: string;
  club_id: string;
  thread_id: string;
  profile_id: string;
  author_name: string;
  author_color: string;
  body: string;
  quote_text: string;
  quote_chapter: string;
  created_at: string;
}

export interface ClubPollOption {
  id: string;
  title: string;
  author: string;
  cover_url: string;
  nominated_by_name?: string;
  source_name?: string;
  spine_color?: string;
  vote_count: number;
  voter_ids: string[];
  voted_by_me: boolean;
}

export interface ClubPoll {
  id: string;
  club_id: string;
  title: string;
  status: 'open' | 'closed';
  is_closed: boolean;
  my_vote_option_id: string | null;
  created_at: string;
  closes_at: string | null;
  options: ClubPollOption[];
}

export interface ClubCopy {
  id: string;
  club_id: string;
  profile_id: string;
  owner_name: string;
  owner_color: string;
  book_id: string | null;
  title: string;
  author: string;
  condition_note: string;
  status: 'available' | 'lent';
  borrower_name: string;
  created_at: string;
  is_mine: boolean;
  is_borrowed_by_me?: boolean;
}

export interface ClubDetail {
  club: ClubSummary;
  members: ClubMember[];
  threads: ClubThread[];
  polls: ClubPoll[];
  copies: ClubCopy[];
}

export interface LibraryFilterState {
  query: string;
  chosenFacet: { kind: 'series' | 'tag' | 'author'; value: string } | null;
  statusFilter: 'all' | ReadingStatus | 'lent';
}

export interface DigSearchCache {
  query: string;
  scope: SearchScope;
  selectedSource: string;
  results: SearchResult[];
  sourceStats: SearchSourceStatus[];
  suggestion: string | null;
  shown: number;
}
