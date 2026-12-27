import { cleanIsbn, matchTokenInField, plain, words } from '../fuzzy';
import type { WeightedField } from '../fuzzy';
import { fileKind, isOnKindle } from '../format';
import type { Book, Shelf, ViewId } from '../types';

export type CommandCategory = 'action' | 'view' | 'shelf' | 'book';
export type CommandActionId = 'pull-random' | 'open-timer' | 'toggle-reader';

export interface PreparedSearchField {
  raw: string;
  plain: string;
  words: string[];
  weight: number;
}

interface BaseCommandItem {
  id: string;
  category: CommandCategory;
  title: string;
  titlePlain: string;
  subtitle: string;
  badge?: string;
  searchFields: WeightedField[];
  preparedFields: PreparedSearchField[];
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

interface PreparedQuery {
  trimmed: string;
  qPlain: string;
  qTokens: string[];
  qIsbn: string;
  compactNeedle: string;
}

const CATEGORY_RANK: Record<CommandCategory, number> = {
  action: 0,
  view: 1,
  shelf: 2,
  book: 3
};

const MAX_SUBSEQ_HAYSTACK = 160;
const MAX_SUBSEQ_NEEDLE = 40;
const MAX_SUBSEQ_SCORE = 68;
const ISBN_PREFIX_RE = /^isbn(?:10|13)?[:\s-]*/i;
const ISBN_QUERY_RE = /^(?:isbn(?:10|13)?[:\s-]*)?[\d\s-]+x?$/i;

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function prepareFields(weightedFields: WeightedField[]): PreparedSearchField[] {
  const prepared: PreparedSearchField[] = [];
  for (const field of weightedFields) {
    const raw = str(field.value);
    if (!raw) continue;
    const p = plain(raw);
    if (!p) continue;
    prepared.push({
      raw,
      plain: p,
      words: words(raw),
      weight: field.weight ?? 1
    });
  }
  return prepared;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charCodeAt(index - 1);
  const isAsciiAlnum =
    (prev >= 48 && prev <= 57) ||
    (prev >= 65 && prev <= 90) ||
    (prev >= 97 && prev <= 122);
  if (isAsciiAlnum) return false;
  return !/[\p{L}\p{N}]/u.test(text[index - 1]);
}

function subsequenceScoreNormalized(needle: string, hayPlain: string): number {
  if (!needle || needle.length > MAX_SUBSEQ_NEEDLE) return 0;
  const hay = hayPlain.length > MAX_SUBSEQ_HAYSTACK ? hayPlain.slice(0, MAX_SUBSEQ_HAYSTACK) : hayPlain;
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

  const density = n / span;
  const boundaryRatio = boundaryHits / n;
  const startBonus = firstPos === 0 ? 8 : startsAtWord ? 4 : 0;
  const acronymBonus = pureAcronym ? 12 : 0;
  const scaled = 22 + density * 24 + boundaryRatio * 12 + startBonus + acronymBonus;
  return Math.min(MAX_SUBSEQ_SCORE, Math.max(12, Math.round(scaled * 10) / 10));
}

/**
 * Computes a globally optimal ordered subsequence score in (0, 68] (or 0 for no match).
 * Uses `plain()` from `src/fuzzy.ts` so diacritics and casing match cleanly while
 * rewarding word-start acronyms ("lhd" -> "Left Hand of Darkness") and tight runs
 * ("frnk" -> "Frankenstein"), and rejecting sparse accidental character hits.
 */
export function subsequenceScore(query: string, candidate: string): number {
  const needle = plain(str(query)).replace(/\s+/g, '');
  if (!needle) return 0;
  return subsequenceScoreNormalized(needle, plain(str(candidate)));
}

function statusTermsForBook(book: Book, epubPath: string): string {
  const status = str(book.reading_status) || 'unread';
  const lentTo = str(book.lent_to).trim();
  const parts: string[] = [status];
  if (status === 'reading') parts.push('currently reading', 'in progress');
  if (status === 'finished') parts.push('read', 'done', 'completed');
  if (lentTo) parts.push('lent', 'borrowed', lentTo);
  if (isOnKindle({ epub_path: epubPath, kindle_status: book.kindle_status })) {
    parts.push('kindle', 'on kindle');
  }
  if (epubPath) parts.push(fileKind({ epub_path: epubPath }).toLowerCase(), 'readable');
  return parts.join(' ');
}

function statusLabelForBook(book: Book): string {
  const lentTo = str(book.lent_to).trim();
  if (lentTo) return `Lent · ${lentTo}`;
  if (book.reading_status === 'reading') return 'Reading';
  if (book.reading_status === 'finished') return 'Finished';
  return 'Unread';
}

function formatShelfSubtitle(name: string, room: string, count: number): string {
  const vol = `${count} ${count === 1 ? 'volume' : 'volumes'}`;
  const trimmedRoom = room.trim();
  if (!trimmedRoom || plain(name).includes(plain(trimmedRoom))) return vol;
  return `${trimmedRoom} · ${vol}`;
}

function makeItemFields(searchFields: WeightedField[]) {
  return {
    searchFields,
    preparedFields: prepareFields(searchFields)
  };
}

/**
 * Builds the full searchable catalog of Quick Actions, Views, Rooms & Shelves, and Books.
 * Precomputes per-shelf book counts in one O(B) pass and normalizes search fields upfront.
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

  // Single O(B) pass for shelf counts and Kindle count.
  const shelfCounts = new Map<string, number>();
  let kindleCount = 0;
  for (const b of books) {
    const sid = str(b.shelf_id);
    if (sid) shelfCounts.set(sid, (shelfCounts.get(sid) ?? 0) + 1);
    const epubPath = str(b.epub_path);
    if (isOnKindle({ epub_path: epubPath, kindle_status: b.kindle_status })) {
      kindleCount += 1;
    }
  }

  // 1. Quick Actions
  if (books.length > 0) {
    const title = 'Pull one for me';
    items.push({
      id: 'action:pull-random',
      category: 'action',
      actionId: 'pull-random',
      title,
      titlePlain: plain(title),
      subtitle: 'Draw a random unread volume from your shelves',
      badge: 'Action',
      ...makeItemFields([
        { value: title, weight: 1.42 },
        { value: 'random roulette shuffle pick surprise draw book', weight: 1.0 },
        { value: 'Draw a random unread volume from your shelves', weight: 0.55 }
      ]),
      defaultOrder: order++
    });
  }

  {
    const title = 'Open Reading Desk Timer';
    const summary = str(timerSummary).trim();
    items.push({
      id: 'action:open-timer',
      category: 'action',
      actionId: 'open-timer',
      title,
      titlePlain: plain(title),
      subtitle: summary || 'Quiet 15 / 25 / 45 min presets or open stopwatch',
      badge: summary ? 'Active' : 'Desk',
      ...makeItemFields([
        { value: title, weight: 1.42 },
        { value: 'reading desk timer clock stopwatch session focus cadence pomodoro', weight: 1.0 },
        { value: 'Quiet 15 25 45 min presets or open stopwatch', weight: 0.55 }
      ]),
      defaultOrder: order++
    });
  }

  if (activeBook) {
    const activeTitle = str(activeBook.title) || 'Untitled';
    const epubPath = str(activeBook.epub_path);
    const hasFile = Boolean(epubPath);
    const kind = hasFile ? fileKind({ epub_path: epubPath }) : null;
    const subtitle = readerOpen
      ? `Close “${activeTitle}”`
      : kind === 'EPUB'
        ? `Open “${activeTitle}” in Reader`
        : kind === 'PDF'
          ? `Open PDF · “${activeTitle}”`
          : `No file attached to “${activeTitle}” — search Dig Next`;

    const title = 'Toggle Reader';
    items.push({
      id: 'action:toggle-reader',
      category: 'action',
      actionId: 'toggle-reader',
      title,
      titlePlain: plain(title),
      subtitle,
      badge: readerOpen ? 'Close' : kind || 'Reader',
      ...makeItemFields([
        { value: title, weight: 1.42 },
        { value: readerOpen ? 'close reader exit book' : 'open reader read book', weight: 1.0 },
        { value: activeTitle, weight: 0.7 },
        { value: subtitle, weight: 0.5 }
      ]),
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
      titlePlain: plain(def.title),
      subtitle: def.subtitle,
      badge: 'View',
      ...makeItemFields([
        { value: def.title, weight: 1.4 },
        { value: def.keywords, weight: 0.95 },
        { value: def.subtitle, weight: 0.55 }
      ]),
      defaultOrder: order++
    });
  }

  // 3. Rooms & Shelves
  const shelfMap = new Map<string, Shelf>();
  const sortedShelves = [...shelves].sort(
    (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || str(a.name).localeCompare(str(b.name))
  );
  for (const shelf of sortedShelves) {
    const sid = str(shelf.id);
    if (!sid || shelfMap.has(sid)) continue;
    shelfMap.set(sid, shelf);
    const name = str(shelf.name) || sid;
    const room = str(shelf.room) || name;
    const count = shelfCounts.get(sid) ?? 0;
    items.push({
      id: `shelf:${sid}`,
      category: 'shelf',
      shelfId: sid,
      room,
      color: str(shelf.color) || '#e2729b',
      bookCount: count,
      title: name,
      titlePlain: plain(name),
      subtitle: formatShelfSubtitle(name, room, count),
      badge: 'Shelf',
      ...makeItemFields([
        { value: name, weight: 1.4 },
        { value: room, weight: 1.35 },
        { value: 'shelf room bookcase', weight: 0.45 }
      ]),
      defaultOrder: order++
    });
  }

  if (kindleCount > 0 && !shelfMap.has('kindle')) {
    const title = 'On Kindle';
    items.push({
      id: 'shelf:kindle',
      category: 'shelf',
      shelfId: 'kindle',
      room: 'Kindle',
      color: '#86efac',
      bookCount: kindleCount,
      virtual: true,
      title,
      titlePlain: plain(title),
      subtitle: `${kindleCount} ${kindleCount === 1 ? 'volume' : 'volumes'} delivered`,
      badge: 'Shelf',
      ...makeItemFields([
        { value: title, weight: 1.35 },
        { value: 'kindle delivered ereader shelf', weight: 0.95 }
      ]),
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
    const bookId = str(book.id);
    const title = str(book.title) || 'Untitled';
    const author = str(book.author);
    const shelfId = str(book.shelf_id);
    const shelfObj = shelfId ? shelfMap.get(shelfId) : undefined;
    const shelfName = str(book.shelf_name) || str(shelfObj?.name);
    const roomName = str(book.shelf_room) || str(shelfObj?.room);
    const epubPath = str(book.epub_path);
    const hasFile = Boolean(epubPath);
    const kind = hasFile ? fileKind({ epub_path: epubPath }) : null;
    const isbnDigits = cleanIsbn(str(book.isbn));
    const series = str(book.series);
    const seriesNo = str(book.series_no);
    const statusTerms = statusTermsForBook(book, epubPath);
    const subtitleParts = [author];
    if (shelfName) subtitleParts.push(shelfName);
    subtitleParts.push(statusLabelForBook(book));

    // Note: ISBN is intentionally matched exclusively via the gated isbnDigits path so
    // non-ISBN numeric queries ("1943", "No. 0104", "1984 Orwell") never hit unrelated ISBNs.
    items.push({
      id: `book:${bookId}`,
      category: 'book',
      book,
      readable: hasFile,
      bookFileKind: kind,
      title,
      titlePlain: plain(title),
      subtitle: subtitleParts.filter(Boolean).join(' · '),
      badge: kind === 'EPUB' ? 'Read' : kind === 'PDF' ? 'PDF' : 'Focus',
      isbnDigits: isbnDigits || undefined,
      ...makeItemFields([
        { value: title, weight: 1.45 },
        { value: author, weight: 1.25 },
        { value: series ? `${series} ${seriesNo}`.trim() : '', weight: 0.9 },
        { value: shelfName, weight: 0.8 },
        { value: roomName, weight: 0.8 },
        { value: statusTerms, weight: 0.75 },
        { value: str(book.tags), weight: 0.7 },
        { value: str(book.year), weight: 0.65 },
        { value: str(book.catalog_no), weight: 0.6 }
      ]),
      defaultOrder: order++
    });
  }

  return items;
}

function prepareQuery(raw: string): PreparedQuery {
  const trimmed = str(raw).trim();
  const qPlain = plain(trimmed);
  const qTokens = words(trimmed);
  const qIsbn = ISBN_QUERY_RE.test(trimmed)
    ? cleanIsbn(trimmed.replace(ISBN_PREFIX_RE, ''))
    : '';
  return {
    trimmed,
    qPlain,
    qTokens,
    qIsbn,
    compactNeedle: qPlain.replace(/\s+/g, '')
  };
}

/**
 * Evaluates pre-normalized fields using `matchTokenInField` from `src/fuzzy.ts`
 * with the same multi-token and phrase-bonus weighting as `scoreQueryAgainstFields`.
 */
function scorePreparedFuzzy(qPlain: string, qTokens: string[], prepared: PreparedSearchField[]): number {
  if (qTokens.length === 0) return 1;
  if (prepared.length === 0) return 0;

  let total = 0;
  for (const token of qTokens) {
    let best = 0;
    for (const field of prepared) {
      const weighted = matchTokenInField(token, field.plain, field.words).score * field.weight;
      if (weighted > best) best = weighted;
    }
    if (best === 0) return 0;
    total += best;
  }

  if (qTokens.length > 1) {
    for (const field of prepared) {
      if (field.plain === qPlain) {
        total += 45 * field.weight;
        break;
      }
      if (field.plain.includes(qPlain)) {
        total += 25 * field.weight;
        break;
      }
    }
  } else {
    for (const field of prepared) {
      if (field.plain === qPlain) {
        total += 35 * field.weight;
        break;
      }
    }
  }

  return total / qTokens.length;
}

function scoreCommandItemPrepared(item: CommandItem, query: PreparedQuery): number {
  const { trimmed, qPlain, qTokens, qIsbn, compactNeedle } = query;
  if (!trimmed) return 1;
  if (!qPlain) return 0;

  const prepared = item.preparedFields;

  if (qTokens.length === 0) {
    // Punctuation-only query: only match literal normalized substring.
    return prepared.some((f) => f.plain.includes(qPlain)) ? 40 : 0;
  }

  // 1. Primary multi-token fuzzy score using src/fuzzy.ts matchTokenInField on precomputed fields
  const fuzzy = scorePreparedFuzzy(qPlain, qTokens, prepared);

  // 2. Gated ISBN match: only triggers on ISBN-shaped queries with >= 7 digits/X
  let isbnScore = 0;
  if (item.isbnDigits && qIsbn.length >= 7 && item.isbnDigits.includes(qIsbn)) {
    isbnScore = item.isbnDigits === qIsbn ? 210 : 155;
  }

  let bestSoFar = Math.max(fuzzy, isbnScore);

  // 3. Fast ordered subsequence score across fields, skipping fields that cannot beat bestSoFar
  let subseqBest = 0;
  for (const field of prepared) {
    if (MAX_SUBSEQ_SCORE * field.weight <= Math.max(bestSoFar, subseqBest)) continue;
    const s = subsequenceScoreNormalized(compactNeedle, field.plain) * field.weight;
    if (s > subseqBest) subseqBest = s;
  }
  if (subseqBest > bestSoFar) bestSoFar = subseqBest;

  // 4. Hybrid multi-token fallback (e.g. "frnk shelley" where one token is a subsequence)
  let hybrid = 0;
  if (fuzzy === 0 && isbnScore === 0 && subseqBest < 60 && qTokens.length > 1) {
    let total = 0;
    let allMatched = true;

    for (const token of qTokens) {
      let bestToken = 0;
      for (const field of prepared) {
        const direct = matchTokenInField(token, field.plain, field.words).score * field.weight;
        if (direct > bestToken) bestToken = direct;
        if (token.length >= 2 && MAX_SUBSEQ_SCORE * field.weight > bestToken) {
          const sub = subsequenceScoreNormalized(token, field.plain) * field.weight;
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

  let best = Math.max(bestSoFar, hybrid);
  if (best <= 0) return 0;

  // Reward exact or leading matches on the primary display title.
  if (item.titlePlain === qPlain) best += 50;
  else if (item.titlePlain.startsWith(qPlain)) best += 20;

  return Math.round(best * 100) / 100;
}

/**
 * Scores a single command item against a user query by combining `src/fuzzy.ts`
 * multi-token weighted scoring, gated ISBN matching, and subsequence ranking.
 */
export function scoreCommandItem(item: CommandItem, query: string): number {
  return scoreCommandItemPrepared(item, prepareQuery(query));
}

/**
 * Filters and ranks command palette items for a query.
 * Empty or whitespace-only queries return the curated default ordering.
 */
export function searchCommands(items: CommandItem[], query: string): ScoredCommand[] {
  const preparedQuery = prepareQuery(query);
  if (!preparedQuery.trimmed) {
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
    const score = scoreCommandItemPrepared(item, preparedQuery);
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
