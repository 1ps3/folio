import { cleanIsbn, matchTokenInField, plain, scoreQueryAgainstFields, words } from '../fuzzy';
import type { WeightedField } from '../fuzzy';
import { fileKind, isOnKindle } from '../format';
import type { Book, Shelf, ViewId } from '../types';

export type CommandCategory = 'action' | 'view' | 'shelf' | 'book';
export type CommandActionId = 'pull-random' | 'open-timer' | 'toggle-reader';

interface BaseCommandItem {
  id: string;
  category: CommandCategory;
  title: string;
  subtitle: string;
  badge?: string;
  searchFields: WeightedField[];
  isbnDigits?: string;
  defaultOrder: number;
}

export interface BookCommandItem extends BaseCommandItem {
  category: 'book';
  book: Book;
  readable: boolean;
  bookFileKind: 'EPUB' | 'PDF' | null;
}

export interface ShelfCommandItem extends BaseCommandItem {
  category: 'shelf';
  shelfId: string;
  room: string;
  color: string;
  bookCount: number;
  virtual?: boolean;
}

export interface ViewCommandItem extends BaseCommandItem {
  category: 'view';
  viewId: ViewId;
}

export interface ActionCommandItem extends BaseCommandItem {
  category: 'action';
  actionId: CommandActionId;
}

export type CommandItem =
  | BookCommandItem
  | ShelfCommandItem
  | ViewCommandItem
  | ActionCommandItem;

export interface CommandCatalogInput {
  books: Book[];
  shelves: Shelf[];
  activeBook?: Book | null;
  readerOpen?: boolean;
  timerSummary?: string;
}

export interface ScoredCommand {
  item: CommandItem;
  score: number;
}

const CATEGORY_RANK: Record<CommandCategory, number> = {
  action: 0,
  view: 1,
  shelf: 2,
  book: 3
};

const MAX_SUBSEQ_HAYSTACK = 160;
const MAX_SUBSEQ_NEEDLE = 40;

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charCodeAt(index - 1);
  // Treat whitespace, punctuation, and separators as word boundaries.
  const isAsciiAlnum =
    (prev >= 48 && prev <= 57) ||
    (prev >= 65 && prev <= 90) ||
    (prev >= 97 && prev <= 122);
  if (isAsciiAlnum) return false;
  return !/[\p{L}\p{N}]/u.test(text[index - 1]);
}

/**
 * Computes a globally optimal ordered subsequence score in (0, 68] (or 0 for no match).
 * Uses `plain()` from `src/fuzzy.ts` so diacritics and casing match cleanly while
 * rewarding word-start acronyms ("lhd" -> "Left Hand of Darkness") and tight runs
 * ("frnk" -> "Frankenstein"), and rejecting sparse accidental character hits.
 */
export function subsequenceScore(query: string, candidate: string): number {
  const qPlain = plain(query);
  const needle = qPlain.replace(/\s+/g, '');
  if (!needle || needle.length > MAX_SUBSEQ_NEEDLE) return 0;

  const hay = plain(candidate).slice(0, MAX_SUBSEQ_HAYSTACK);
  if (!hay || needle.length > hay.length) return 0;

  if (needle.length === 1) {
    if (hay.startsWith(needle)) return 52;
    for (let i = 1; i < hay.length; i++) {
      if (hay[i] === needle && isWordBoundary(hay, i)) return 42;
    }
    return 0;
  }

  const n = needle.length;
  const m = hay.length;

  // Fast O(m) reject before allocating DP buffers: skips non-matching candidates with zero allocations.
  let scan = 0;
  for (let j = 0; j < m && scan < n; j++) {
    if (hay.charCodeAt(j) === needle.charCodeAt(scan)) scan += 1;
  }
  if (scan < n) return 0;

  const NEG_INF = -1e9;

  // dp[i][j] = best score matching needle[0..i] ending exactly at hay[j].
  const dp = Array.from({ length: n }, () => new Float64Array(m).fill(NEG_INF));
  const parent = Array.from({ length: n }, () => new Int16Array(m).fill(-1));

  for (let j = 0; j < m; j++) {
    if (hay[j] !== needle[0]) continue;
    const boundary = isWordBoundary(hay, j);
    dp[0][j] = (boundary ? 18 : 4) + (j === 0 ? 10 : Math.max(0, 6 - j * 0.5));
  }

  for (let i = 1; i < n; i++) {
    const ch = needle[i];
    for (let j = i; j < m; j++) {
      if (hay[j] !== ch) continue;
      const boundary = isWordBoundary(hay, j);
      let bestPrev = NEG_INF;
      let bestK = -1;
      for (let k = i - 1; k < j; k++) {
        const prevScore = dp[i - 1][k];
        if (prevScore <= NEG_INF / 2) continue;
        const gap = j - k - 1;
        const step =
          gap === 0
            ? 16 + (boundary ? 4 : 0)
            : (boundary ? 18 : 3) - Math.min(gap, 10) * 1.1;
        const total = prevScore + step;
        if (total > bestPrev) {
          bestPrev = total;
          bestK = k;
        }
      }
      if (bestK >= 0) {
        dp[i][j] = bestPrev;
        parent[i][j] = bestK;
      }
    }
  }

  let bestEnd = -1;
  let bestRaw = NEG_INF;
  for (let j = n - 1; j < m; j++) {
    if (dp[n - 1][j] > bestRaw) {
      bestRaw = dp[n - 1][j];
      bestEnd = j;
    }
  }
  if (bestEnd < 0) return 0;

  // Reconstruct matched indices to enforce compactness and acronym quality gates.
  const positions = new Int16Array(n);
  let cur = bestEnd;
  for (let i = n - 1; i >= 0; i--) {
    positions[i] = cur;
    cur = parent[i][cur];
  }

  const firstPos = positions[0];
  const lastPos = positions[n - 1];
  const span = lastPos - firstPos + 1;

  let boundaryHits = 0;
  let strongHits = 0;
  for (let i = 0; i < n; i++) {
    const pos = positions[i];
    const isBound = isWordBoundary(hay, pos);
    const isConsec = i > 0 && pos === positions[i - 1] + 1;
    if (isBound) boundaryHits += 1;
    if (isBound || isConsec) strongHits += 1;
  }

  const pureAcronym = boundaryHits === n;
  const startsAtWord = isWordBoundary(hay, firstPos);
  const compactEnough = span <= Math.ceil(n * 2.5) && (startsAtWord || n >= 3);
  const strongEnough =
    strongHits >= Math.ceil(n * 0.5) && span <= Math.max(n * 4, n + 12);

  if (!pureAcronym && !compactEnough && !strongEnough) return 0;

  // Normalize into (12, 68] so subsequence stays cleanly below exact/prefix/substring scores.
  const density = n / span;
  const boundaryRatio = boundaryHits / n;
  const startBonus = firstPos === 0 ? 8 : startsAtWord ? 4 : 0;
  const acronymBonus = pureAcronym ? 12 : 0;
  const scaled = 22 + density * 24 + boundaryRatio * 12 + startBonus + acronymBonus;
  return Math.min(68, Math.max(12, Math.round(scaled * 10) / 10));
}

function statusTermsForBook(book: Book): string {
  const parts: string[] = [book.reading_status || 'unread'];
  if (book.reading_status === 'reading') parts.push('currently reading', 'in progress');
  if (book.reading_status === 'finished') parts.push('read', 'done', 'completed');
  if (book.lent_to) parts.push('lent', 'borrowed', book.lent_to);
  if (isOnKindle(book)) parts.push('kindle', 'on kindle');
  if (book.epub_path) parts.push(fileKind(book).toLowerCase(), 'readable');
  return parts.join(' ');
}

function statusLabelForBook(book: Book): string {
  if (book.lent_to) return `Lent · ${book.lent_to}`;
  if (book.reading_status === 'reading') return 'Reading';
  if (book.reading_status === 'finished') return 'Finished';
  return 'Unread';
}

function formatShelfSubtitle(shelf: Shelf, count: number): string {
  const vol = `${count} ${count === 1 ? 'volume' : 'volumes'}`;
  const room = shelf.room?.trim();
  if (!room || plain(shelf.name).includes(plain(room))) return vol;
  return `${room} · ${vol}`;
}

/**
 * Builds the full searchable catalog of Quick Actions, Views, Rooms & Shelves, and Books.
 */
export function buildCommandItems({
  books,
  shelves,
  activeBook = null,
  readerOpen = false,
  timerSummary = ''
}: CommandCatalogInput): CommandItem[] {
  const items: CommandItem[] = [];
  let order = 0;

  // 1. Quick Actions
  if (books.length > 0) {
    items.push({
      id: 'action:pull-random',
      category: 'action',
      actionId: 'pull-random',
      title: 'Pull one for me',
      subtitle: 'Draw a random unread volume from your shelves',
      badge: 'Action',
      searchFields: [
        { value: 'Pull one for me', weight: 1.42 },
        { value: 'random roulette shuffle pick surprise draw book', weight: 1.0 },
        { value: 'Draw a random unread volume from your shelves', weight: 0.55 }
      ],
      defaultOrder: order++
    });
  }

  items.push({
    id: 'action:open-timer',
    category: 'action',
    actionId: 'open-timer',
    title: 'Open Reading Desk Timer',
    subtitle: timerSummary || 'Quiet 15 / 25 / 45 min presets or open stopwatch',
    badge: timerSummary ? 'Active' : 'Desk',
    searchFields: [
      { value: 'Open Reading Desk Timer', weight: 1.42 },
      { value: 'reading desk timer clock stopwatch session focus cadence pomodoro', weight: 1.0 },
      { value: 'Quiet 15 25 45 min presets or open stopwatch', weight: 0.55 }
    ],
    defaultOrder: order++
  });

  if (activeBook) {
    const hasFile = Boolean(activeBook.epub_path);
    const kind = hasFile ? fileKind(activeBook) : null;
    const subtitle = readerOpen
      ? `Close “${activeBook.title}”`
      : kind === 'EPUB'
        ? `Open “${activeBook.title}” in Reader`
        : kind === 'PDF'
          ? `Open PDF · “${activeBook.title}”`
          : `No file attached to “${activeBook.title}” — search Dig Next`;

    items.push({
      id: 'action:toggle-reader',
      category: 'action',
      actionId: 'toggle-reader',
      title: 'Toggle Reader',
      subtitle,
      badge: readerOpen ? 'Close' : kind || 'Reader',
      searchFields: [
        { value: 'Toggle Reader', weight: 1.42 },
        { value: readerOpen ? 'close reader exit book' : 'open reader read book', weight: 1.0 },
        { value: activeBook.title, weight: 0.7 },
        { value: subtitle, weight: 0.5 }
      ],
      defaultOrder: order++
    });
  }

  // 2. Views
  const viewDefs: Array<{
    viewId: ViewId;
    title: string;
    subtitle: string;
    keywords: string;
  }> = [
    {
      viewId: 'journal',
      title: 'Journal',
      subtitle: 'The folio journal spread & marginalia',
      keywords: 'home desk notes spread active book'
    },
    {
      viewId: 'library',
      title: 'Shelves',
      subtitle: 'Virtual home bookcase & 3D covers',
      keywords: 'library bookcase spines covers rooms collection'
    },
    {
      viewId: 'dig',
      title: 'Dig Next',
      subtitle: 'Search public catalogs & OPDS feeds',
      keywords: 'search discover catalogs acquire epub download'
    },
    {
      viewId: 'ledger',
      title: 'Ledger',
      subtitle: 'Year in books & reading history',
      keywords: 'stats finished reading log yearly'
    },
    {
      viewId: 'add',
      title: 'Add a book',
      subtitle: 'Scan ISBN, upload EPUB/PDF, or import CSV',
      keywords: 'isbn barcode scan upload import goodreads storygraph'
    },
    {
      viewId: 'directories',
      title: 'Directories',
      subtitle: 'OPDS feeds, local folders & Kindle settings',
      keywords: 'sources settings smtp kindle opds readarr shelfmark'
    },
    {
      viewId: 'tbr',
      title: 'To-Be-Read',
      subtitle: 'Saved titles waiting to be fetched',
      keywords: 'tbr wishlist saved later queue'
    }
  ];

  for (const def of viewDefs) {
    items.push({
      id: `view:${def.viewId}`,
      category: 'view',
      viewId: def.viewId,
      title: def.title,
      subtitle: def.subtitle,
      badge: 'View',
      searchFields: [
        { value: def.title, weight: 1.4 },
        { value: def.keywords, weight: 0.95 },
        { value: def.subtitle, weight: 0.55 }
      ],
      defaultOrder: order++
    });
  }

  // 3. Rooms & Shelves
  const shelfMap = new Map<string, Shelf>();
  const sortedShelves = [...shelves].sort(
    (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)
  );
  for (const shelf of sortedShelves) {
    shelfMap.set(shelf.id, shelf);
    const count = books.filter((b) => b.shelf_id === shelf.id).length;
    items.push({
      id: `shelf:${shelf.id}`,
      category: 'shelf',
      shelfId: shelf.id,
      room: shelf.room || shelf.name,
      color: shelf.color || '#e2729b',
      bookCount: count,
      title: shelf.name,
      subtitle: formatShelfSubtitle(shelf, count),
      badge: 'Shelf',
      searchFields: [
        { value: shelf.name, weight: 1.4 },
        { value: shelf.room || '', weight: 1.35 },
        { value: 'shelf room bookcase', weight: 0.45 }
      ],
      defaultOrder: order++
    });
  }

  const kindleCount = books.filter(isOnKindle).length;
  if (kindleCount > 0) {
    items.push({
      id: 'shelf:kindle',
      category: 'shelf',
      shelfId: 'kindle',
      room: 'Kindle',
      color: '#86efac',
      bookCount: kindleCount,
      virtual: true,
      title: 'On Kindle',
      subtitle: `${kindleCount} ${kindleCount === 1 ? 'volume' : 'volumes'} delivered`,
      badge: 'Shelf',
      searchFields: [
        { value: 'On Kindle', weight: 1.35 },
        { value: 'kindle delivered ereader shelf', weight: 0.95 }
      ],
      defaultOrder: order++
    });
  }

  // 4. Books — active book & currently reading first on empty query
  const sortedBooks = [...books].sort((a, b) => {
    const aActive = activeBook && a.id === activeBook.id ? 0 : 1;
    const bActive = activeBook && b.id === activeBook.id ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aReading = a.reading_status === 'reading' ? 0 : 1;
    const bReading = b.reading_status === 'reading' ? 0 : 1;
    if (aReading !== bReading) return aReading - bReading;
    return 0;
  });

  for (const book of sortedBooks) {
    const shelfObj = book.shelf_id ? shelfMap.get(book.shelf_id) : undefined;
    const shelfName = book.shelf_name || shelfObj?.name || '';
    const roomName = book.shelf_room || shelfObj?.room || '';
    const hasFile = Boolean(book.epub_path);
    const kind = hasFile ? fileKind(book) : null;
    const isbnDigits = cleanIsbn(book.isbn || '');
    const statusTerms = statusTermsForBook(book);
    const subtitleParts = [book.author];
    if (shelfName) subtitleParts.push(shelfName);
    subtitleParts.push(statusLabelForBook(book));

    items.push({
      id: `book:${book.id}`,
      category: 'book',
      book,
      readable: hasFile,
      bookFileKind: kind,
      title: book.title,
      subtitle: subtitleParts.filter(Boolean).join(' · '),
      badge: kind === 'EPUB' ? 'Read' : kind === 'PDF' ? 'PDF' : 'Focus',
      isbnDigits: isbnDigits || undefined,
      searchFields: [
        { value: book.title, weight: 1.45 },
        { value: book.author, weight: 1.25 },
        { value: book.isbn || '', weight: 1.35 },
        { value: isbnDigits, weight: 1.35 },
        { value: book.series ? `${book.series} ${book.series_no || ''}`.trim() : '', weight: 0.9 },
        { value: shelfName, weight: 0.8 },
        { value: roomName, weight: 0.8 },
        { value: statusTerms, weight: 0.75 },
        { value: book.tags || '', weight: 0.7 },
        { value: book.year || '', weight: 0.65 },
        { value: book.catalog_no || '', weight: 0.6 }
      ],
      defaultOrder: order++
    });
  }

  return items;
}

/**
 * Scores a single command item against a user query by combining `src/fuzzy.ts`
 * multi-token weighted scoring, normalized ISBN matching, and subsequence ranking.
 */
export function scoreCommandItem(item: CommandItem, query: string): number {
  const trimmed = query.trim();
  if (!trimmed) return 1;

  const qPlain = plain(trimmed);
  if (!qPlain) return 0;

  const qTokens = words(trimmed);
  if (qTokens.length === 0) {
    // Punctuation-only query: only match literal normalized substring.
    return item.searchFields.some((f) => f.value && plain(f.value).includes(qPlain)) ? 40 : 0;
  }

  // 1. Primary multi-token fuzzy score from src/fuzzy.ts
  const fuzzy = scoreQueryAgainstFields(trimmed, item.searchFields);

  // 2. Direct normalized ISBN match (strips dashes/spaces via src/fuzzy.ts cleanIsbn)
  let isbnScore = 0;
  const qIsbn = cleanIsbn(trimmed);
  if (item.isbnDigits && qIsbn.length >= 4 && item.isbnDigits.includes(qIsbn)) {
    isbnScore = item.isbnDigits === qIsbn ? 210 : 155;
  }

  // 3. Fast ordered subsequence score across fields (handles acronyms & consonant shorthands)
  let subseqBest = 0;
  for (const field of item.searchFields) {
    if (!field.value) continue;
    const s = subsequenceScore(trimmed, field.value) * (field.weight ?? 1);
    if (s > subseqBest) subseqBest = s;
  }

  // 4. Hybrid multi-token fallback (e.g. "frnk shelley" where one token is a subsequence)
  let hybrid = 0;
  if (fuzzy === 0 && isbnScore === 0 && subseqBest === 0 && qTokens.length > 1) {
    let total = 0;
    let allMatched = true;
    const prepared = item.searchFields
      .filter((f) => Boolean(f.value))
      .map((f) => ({
        raw: f.value,
        weight: f.weight ?? 1,
        plain: plain(f.value),
        words: words(f.value)
      }));

    for (const token of qTokens) {
      let bestToken = 0;
      for (const field of prepared) {
        const direct = matchTokenInField(token, field.plain, field.words).score * field.weight;
        if (direct > bestToken) bestToken = direct;
        if (bestToken < 50 && token.length >= 2) {
          const sub = subsequenceScore(token, field.raw) * field.weight;
          if (sub > bestToken) bestToken = sub;
        }
      }
      if (bestToken <= 0) {
        allMatched = false;
        break;
      }
      total += bestToken;
    }
    if (allMatched) hybrid = total / qTokens.length;
  }

  let best = Math.max(fuzzy, isbnScore, subseqBest, hybrid);
  if (best <= 0) return 0;

  // Reward exact or leading matches on the primary display title.
  const titlePlain = plain(item.title);
  if (titlePlain === qPlain) best += 50;
  else if (titlePlain.startsWith(qPlain)) best += 20;

  return Math.round(best * 100) / 100;
}

/**
 * Filters and ranks command palette items for a query.
 * Empty or whitespace-only queries return the curated default ordering.
 */
export function searchCommands(items: CommandItem[], query: string): ScoredCommand[] {
  if (!query.trim()) {
    return [...items]
      .sort(
        (a, b) =>
          CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
          a.defaultOrder - b.defaultOrder
      )
      .map((item) => ({ item, score: 1 }));
  }

  const scored: ScoredCommand[] = [];
  for (const item of items) {
    const score = scoreCommandItem(item, query);
    if (score > 0) scored.push({ item, score });
  }

  scored.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 0.001) return diff;
    const catDiff = CATEGORY_RANK[a.item.category] - CATEGORY_RANK[b.item.category];
    if (catDiff !== 0) return catDiff;
    return a.item.defaultOrder - b.item.defaultOrder;
  });

  return scored;
}
