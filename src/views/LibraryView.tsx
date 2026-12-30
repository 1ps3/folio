import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CaretDown,
  Check,
  HandArrowDown,
  MagnifyingGlass,
  Plant,
  Plus,
  SlidersHorizontal,
  Sparkle,
  Trash,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { BatchBar } from '../components/BatchBar';
import { Book3D } from '../components/Book3D';
import { DownloadBar } from '../components/DownloadBar';
import { EmptyShelfScene } from '../components/EmptyShelfScene';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { BrassBookend, CandleSideStack, LeaningPostcard, TrailingPlant } from '../components/ShelfDecor';
import { ShelfDragLayer, ShelfSpine } from '../components/ShelfDragLayer';
import { ShelfSettingsSheet } from '../components/ShelfSettingsSheet';
import { coverPostureFor } from '../cover';
import { useDialogFocus } from '../dialog';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle, todayIso } from '../format';
import { playShelfSlide, playShelfTick } from '../foley';
import {
  SORTS,
  facetsOf,
  matchesFacet,
  matchesStatusFilter,
  sameWords,
  searchBooks,
  seriesLabel,
  sortBooks,
  tagsOf
} from '../libraryList';
import type { Facet, SortId, StatusFilter } from '../libraryList';
import { prefersReducedMotion, scrollBehavior, useArmedConfirm } from '../motion';
import type { DropTarget } from '../shelfOrder';
import { designFor, useShelfPrefs } from '../shelfPrefs';
import { packShelfRows } from '../lib/shelfLayout';
import type { ShelfTierLayout } from '../lib/shelfLayout';
import { ShelfTier } from '../components/ShelfTier';
import type { Book, LibraryFilterState, QueueJob, ReadingStatus, Shelf } from '../types';

const SORT_KEY = 'folio-library-sort';
const VIEW_KEY = 'folio-library-view';

const DEFAULT_FILTERS: LibraryFilterState = {
  query: '',
  chosenFacet: null,
  statusFilter: 'all'
};

/** The order chosen last time on this device. */
function storedSort(): SortId {
  try {
    const saved = window.localStorage.getItem(SORT_KEY);
    return SORTS.find(({ id }) => id === saved)?.id ?? 'shelf';
  } catch {
    return 'shelf';
  }
}

/** The library layout (Grid or Spines) chosen last time on this device. */
function storedViewMode(): 'grid' | 'spine' {
  try {
    const saved = window.localStorage.getItem(VIEW_KEY);
    return saved === 'grid' || saved === 'spine' ? saved : 'spine';
  } catch {
    return 'spine';
  }
}

const SKELETON_ROWS: Array<Array<{ w: number; h: number }>> = [
  [
    { w: 30, h: 174 },
    { w: 36, h: 186 },
    { w: 26, h: 168 },
    { w: 34, h: 182 },
    { w: 28, h: 176 },
    { w: 40, h: 192 },
    { w: 32, h: 172 }
  ],
  [
    { w: 34, h: 180 },
    { w: 28, h: 170 },
    { w: 38, h: 188 },
    { w: 30, h: 176 },
    { w: 26, h: 168 }
  ]
];

interface RouletteDialogProps {
  pickedBook: Book;
  settled: boolean;
  step: number;
  canPullAnother: boolean;
  offline?: boolean;
  onClose: () => void;
  onOpenJournal: (book: Book) => void;
  onPreviewBook: (book: Book) => void;
  onPullAnother: () => void;
}

const RouletteDialog: React.FC<RouletteDialogProps> = ({
  pickedBook,
  settled,
  step,
  canPullAnother,
  offline = false,
  onClose,
  onOpenJournal,
  onPreviewBook,
  onPullAnother
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || dialogRef.current?.inert || dialogRef.current?.closest('[inert]')) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Pull one for me"
        tabIndex={-1}
        className="relative w-full max-w-[380px] bg-[#171614] border border-[#f4f1ea]/15 rounded-2xl p-6 text-center shadow-2xl overflow-hidden focus:outline-none"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-3.5 top-3.5 bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer p-1"
        >
          <X size={17} />
        </button>

        <div className="font-mono-editorial text-[10px] tracking-[0.16em] uppercase text-[#e2729b] mb-4">
          {settled ? 'PULLED FROM YOUR SHELVES' : 'SHUFFLING YOUR SHELVES…'}
        </div>

        <div
          key={`${pickedBook.id}-${step}`}
          className={`flex flex-col items-center ${settled ? 'roulette-card-land' : 'roulette-card-swap'}`}
        >
          <div
            className="relative py-2"
            style={settled ? { filter: 'drop-shadow(0 0 26px rgba(226, 114, 155, 0.28))' } : undefined}
          >
            <Book3D
              title={pickedBook.title}
              author={pickedBook.author}
              bookId={pickedBook.id}
              coverUrl={pickedBook.cover_url}
              spineColor={pickedBook.spine_color}
              spineDark={pickedBook.spine_dark}
              pages={pickedBook.pages}
              size="md"
              pose="angled"
              interactive={settled}
              decorative={!settled}
              ariaLabel={settled ? `Open ${pickedBook.title} in Journal` : undefined}
              onClick={
                settled
                  ? () => {
                      onClose();
                      onOpenJournal(pickedBook);
                    }
                  : undefined
              }
            />
          </div>

          <h3 className="font-serif-editorial italic font-normal text-[24px] leading-tight text-[#f4f1ea] mt-2 mb-0.5 max-w-full truncate px-2">
            {pickedBook.title}
          </h3>
          <div className="text-[13px] text-[#968f84] truncate max-w-full px-2">
            {pickedBook.author}
            {pickedBook.year ? ` · ${pickedBook.year}` : ''}
          </div>
          {pickedBook.shelf_name && (
            <div className="font-mono-editorial text-[10px] tracking-[0.1em] uppercase text-[#8c8579] mt-1">
              {pickedBook.shelf_name}
            </div>
          )}
          {settled && pickedBook.marginalia && (
            <p className="font-serif-editorial italic text-[13.5px] text-[#c9c4ba] mt-3 mb-0 line-clamp-2 px-2">
              “{pickedBook.marginalia}”
            </p>
          )}
        </div>

        <div className="mt-5 pt-4 border-t border-[#f4f1ea]/10 flex items-center justify-center gap-2.5 flex-wrap min-h-[44px]">
          {settled ? (
            <>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenJournal(pickedBook);
                }}
                className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors"
              >
                Open in Journal →
              </button>
              {pickedBook.epub_path && fileKind(pickedBook) === 'EPUB' && (
                <button
                  type="button"
                  disabled={offline}
                  title={offline ? 'Requires server connection' : undefined}
                  onClick={() => {
                    onClose();
                    onPreviewBook(pickedBook);
                  }}
                  className="bg-[#1e1d1b] hover:bg-[#262421] disabled:opacity-45 disabled:cursor-not-allowed border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12.5px] px-3.5 py-2 rounded-lg cursor-pointer transition-colors"
                >
                  Read now
                </button>
              )}
              {canPullAnother && (
                <button
                  type="button"
                  onClick={onPullAnother}
                  className="inline-flex items-center gap-1.5 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 text-[#c9c4ba] hover:text-[#f4f1ea] font-mono-editorial text-[11px] px-3 py-2 rounded-lg cursor-pointer transition-colors"
                >
                  <Sparkle size={12} className="text-[#e2729b]" />
                  Pull another
                </button>
              )}
            </>
          ) : (
            <span className="font-mono-editorial text-[10.5px] tracking-[0.08em] text-[#6f6a62]">
              Finding something good…
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

export interface LibraryViewProps {
  books: Book[];
  shelves: Shelf[];
  activeBook: Book | null;
  selectedShelfId: string;
  onSelectShelf: (id: string) => void;
  onSelectBook: (book: Book) => void;
  onOpenJournalWith: (book: Book) => void;
  onSendKindle: (book: Book) => Promise<void>;
  /** Searches the directories for a file for this book. */
  onFindBook: (book: Book) => void;
  /** The download that is fetching this book's file right now. */
  jobFor: (book: Book) => QueueJob | undefined;
  // For several books at once. Each resolves to the ids it did not work for.
  onSendMany: (books: Book[], onStep: (at: number) => void) => Promise<string[]>;
  onMoveMany: (books: Book[], shelfId: string, onStep: (at: number) => void) => Promise<string[]>;
  onRemoveMany: (books: Book[], onStep: (at: number) => void) => Promise<string[]>;
  onMoveBookShelf: (book: Book, shelfId: string) => Promise<void>;
  onReorderBook: (book: Book, delta: -1 | 1) => Promise<void>;
  /** A spine was dropped right before or after another one. */
  onPlaceBook: (book: Book, target: DropTarget) => void;
  /** Resolves to true once the book is gone. */
  onDeleteBook: (book: Book) => Promise<boolean>;
  onEditBook: (book: Book) => void;
  /** Quick inline updates (reading status, lent_to) directly from the shelf inspector. */
  onQuickUpdateBook: (book: Book, patch: Partial<Book>) => Promise<void>;
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  /** Resolves to true once the shelf exists. */
  onImported: (shelf: Shelf, additions: Book[]) => void;
  onCreateShelf: (name: string, room: string) => Promise<boolean>;
  onDeleteShelf: (shelf: Shelf) => Promise<void>;
  /** Empty-shelf shortcuts. */
  onOpenDig: () => void;
  onOpenAddUpload: () => void;
  onOpenAddCsv: () => void;
  /** Opens Server, Kindle & Directories settings from inside Shelf Settings. */
  onOpenDirectories?: () => void;
  sendingId: string | null;
  /** All book ids currently being sent to Kindle concurrently. */
  sendingIds?: ReadonlySet<string>;
  initialLoaded?: boolean;
  offline?: boolean;
  filters?: LibraryFilterState;
  onFiltersChange?: (next: LibraryFilterState) => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  books,
  shelves,
  activeBook,
  selectedShelfId,
  onSelectShelf,
  onSelectBook,
  onOpenJournalWith,
  onSendKindle,
  onFindBook,
  jobFor,
  onSendMany,
  onMoveMany,
  onRemoveMany,
  onMoveBookShelf,
  onReorderBook,
  onPlaceBook,
  onDeleteBook,
  onEditBook,
  onQuickUpdateBook,
  onPreviewBook,
  onImported,
  onCreateShelf,
  onDeleteShelf,
  onOpenDig,
  onOpenAddUpload,
  onOpenAddCsv,
  onOpenDirectories,
  sendingId,
  sendingIds,
  initialLoaded = true,
  offline = false,
  filters,
  onFiltersChange
}) => {
  const [viewMode, setViewMode] = useState<'grid' | 'spine'>(storedViewMode);
  const [shelfMenuOpen, setShelfMenuOpen] = useState(false);
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [savingShelf, setSavingShelf] = useState(false);
  // The bookcase comes and goes (empty shelf, 3D Covers mode), so it is tracked
  // as state: the measuring below restarts whenever a new one is mounted.
  const [bookcaseEl, setBookcaseEl] = useState<HTMLDivElement | null>(null);
  const [shelfWidth, setShelfWidth] = useState(320);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 520);
  const [inspecting, setInspecting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [sort, setSort] = useState<SortId>(storedSort);
  const [localFilters, setLocalFilters] = useState<LibraryFilterState>(DEFAULT_FILTERS);
  // The ids of the books chosen to be handled together; null while nobody is choosing.
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const { prefs, updatePrefs } = useShelfPrefs();
  const design = designFor(prefs, selectedShelfId);
  const decorEnabled = design.decor;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const openStudio = () => {
    if (window.matchMedia('(max-width: 767px)').matches) {
      document.querySelector('.library-wall .gallery-tier')?.scrollIntoView({ block: 'start' });
    }
    setSettingsOpen(true);
  };
  const [rouletteId, setRouletteId] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [gridPick, setGridPick] = useState<{ bookId: string; settled: boolean; step: number } | null>(null);
  const rouletteTimers = useRef<number[]>([]);
  // Inline lending form on the pulled inspector
  const [lendingOpen, setLendingOpen] = useState(false);
  const [borrowerName, setBorrowerName] = useState('');
  const [savingQuickIds, setSavingQuickIds] = useState<ReadonlySet<string>>(() => new Set());
  const quickGuardRef = useRef<Set<string>>(new Set());
  const [movingPositionIds, setMovingPositionIds] = useState<ReadonlySet<string>>(() => new Set());
  const positionGuardRef = useRef<Set<string>>(new Set());
  const pulledIdRef = useRef<string | null>(null);

  const shelfMenuRef = useRef<HTMLDivElement>(null);
  const shelfMenuTriggerRef = useRef<HTMLButtonElement>(null);

  const {
    armed: confirmRemove,
    arm: armRemove,
    disarm: disarmRemove,
    containerRef: removeBtnRef
  } = useArmedConfirm<HTMLButtonElement>();

  const activeFilters = filters ?? localFilters;
  const commitFilters = useCallback(
    (next: LibraryFilterState) => {
      if (onFiltersChange) onFiltersChange(next);
      else setLocalFilters(next);
    },
    [onFiltersChange]
  );

  const query = activeFilters.query;
  const statusFilter: StatusFilter = activeFilters.statusFilter;
  const chosenFacet: Facet | null = activeFilters.chosenFacet;

  const setQuery = (nextQuery: string) => commitFilters({ ...activeFilters, query: nextQuery });
  const setStatusFilter = (nextStatus: StatusFilter) =>
    commitFilters({ ...activeFilters, statusFilter: nextStatus });
  const setFacet = (next: Facet | null) => commitFilters({ ...activeFilters, chosenFacet: next });
  const clearAllFilters = () => commitFilters({ query: '', chosenFacet: null, statusFilter: 'all' });

  const pickViewMode = (next: 'grid' | 'spine') => {
    setViewMode(next);
    try {
      window.localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Storage unavailable: choice lasts for this session.
    }
  };

  const toggleDecor = () => {
    const next = { ...design, decor: !decorEnabled };
    updatePrefs(shelves.some(s => s.id === selectedShelfId)
      ? { designs: { ...prefs.designs, [selectedShelfId]: next } }
      : { library: next });
  };

  const pickedBook = gridPick ? books.find((b) => b.id === gridPick.bookId) ?? null : null;

  const cancelRoulette = useCallback(() => {
    for (const t of rouletteTimers.current) window.clearTimeout(t);
    rouletteTimers.current = [];
    setSpinning(false);
    setRouletteId(null);
    setGridPick(null);
  }, []);

  useEffect(
    () => () => {
      for (const t of rouletteTimers.current) window.clearTimeout(t);
    },
    []
  );

  useEffect(() => {
    if (offline) {
      setChosen(null);
      setAddingShelf(false);
    }
  }, [offline]);

  useEffect(() => {
    if (gridPick && !pickedBook) cancelRoulette();
  }, [gridPick, pickedBook, cancelRoulette]);

  // Escape & outside-tap dismiss for the Room & Shelf dropdown menu.
  useEffect(() => {
    if (!shelfMenuOpen) return;
    const onOutsidePointer = (e: Event) => {
      if (shelfMenuRef.current && !shelfMenuRef.current.contains(e.target as Node)) {
        setShelfMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShelfMenuOpen(false);
        shelfMenuTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onOutsidePointer);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [shelfMenuOpen]);

  useEffect(() => {
    if (!bookcaseEl) return;
    const measure = () => {
      const small = window.matchMedia('(max-width: 519px)').matches;
      setNarrow(small);
      setShelfWidth(bookcaseEl.clientWidth - (small ? 24 : 40));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bookcaseEl);
    return () => ro.disconnect();
  }, [bookcaseEl]);

  const sortedShelves = useMemo(
    () => [...shelves].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [shelves]
  );

  const kindleCount = useMemo(() => books.filter(isOnKindle).length, [books]);

  const shelfBookCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of books) {
      if (b.shelf_id) counts.set(b.shelf_id, (counts.get(b.shelf_id) ?? 0) + 1);
    }
    return counts;
  }, [books]);

  const facets = useMemo(() => facetsOf(books), [books]);
  // A tag, series, or author nobody carries any more no longer narrows anything.
  const facet = useMemo<Facet | null>(() => {
    if (!chosenFacet) return null;
    if (chosenFacet.kind === 'author') {
      return books.some((b) => matchesFacet(b, chosenFacet)) ? chosenFacet : null;
    }
    return facets.find((f) => f.kind === chosenFacet.kind && sameWords(f.value, chosenFacet.value)) ?? null;
  }, [books, facets, chosenFacet]);
  const facetKey = facet && `${facet.kind} ${facet.value}`;

  /** Counts for the quick status pills across the library. */
  const statusCounts = useMemo(() => {
    let unread = 0;
    let reading = 0;
    let finished = 0;
    let lent = 0;
    for (const b of books) {
      if (b.reading_status === 'reading') reading += 1;
      else if (b.reading_status === 'finished') finished += 1;
      else unread += 1;
      if (b.lent_to) lent += 1;
    }
    return { unread, reading, finished, lent };
  }, [books]);

  /** Everything that matches the search box, status filter, and facet, on any shelf. */
  const matching = useMemo(() => {
    let pool = books;
    if (facet) pool = pool.filter((b) => matchesFacet(b, facet));
    if (statusFilter !== 'all') pool = pool.filter((b) => matchesStatusFilter(b, statusFilter));
    return searchBooks(pool, query);
  }, [books, facetKey, statusFilter, query]);
  const filtered = useMemo(() => {
    const here = matching.filter((b) => {
      if (selectedShelfId === 'all') return true;
      if (selectedShelfId === 'kindle') return isOnKindle(b);
      return b.shelf_id === selectedShelfId;
    });
    // When searching in default shelf order, keep fuzzy relevance order from searchBooks.
    if (query.trim() && sort === 'shelf' && facet?.kind !== 'series') return here;
    // One series on its own reads best from its first book to its last.
    return sortBooks(here, facet?.kind === 'series' ? 'series' : sort);
  }, [matching, selectedShelfId, sort, facetKey, query]);

  const narrowed = Boolean(query.trim() || facet || statusFilter !== 'all');
  /** The books stand as they do on the real shelf, so they can be put elsewhere on it. */
  const inShelfOrder = sort === 'shelf' && !narrowed && selectedShelfId !== 'kindle';
  const chosenBooks = chosen ? filtered.filter((b) => chosen.has(b.id)) : [];

  const sortOptions = useMemo<FolioSelectOption[]>(
    () => SORTS.map(({ id, label }) => ({ value: id, label })),
    []
  );

  const moveShelfOptions = useMemo<FolioSelectOption[]>(
    () =>
      sortedShelves.map((s) => ({
        value: s.id,
        label: s.name,
        subtitle:
          s.room && s.room.trim().toLowerCase() !== s.name.trim().toLowerCase()
            ? s.room
            : undefined,
        dot: s.color || '#e2729b'
      })),
    [sortedShelves]
  );

  useEffect(() => {
    cancelRoulette();
    setInspecting(false);
  }, [viewMode, selectedShelfId, query, facetKey, statusFilter, sort, cancelRoulette]);

  const pickSort = (next: SortId) => {
    setSort(next);
    try {
      window.localStorage.setItem(SORT_KEY, next);
    } catch {
      // Storage is off: the choice lasts until the page is closed.
    }
  };
  const toggleFacet = (next: Facet) =>
    setFacet(facet && facet.kind === next.kind && sameWords(facet.value, next.value) ? null : next);
  const toggleChosen = (id: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const pulledBook = inspecting && activeBook ? filtered.find(b => b.id === activeBook.id) : null;
  const faceOut = pulledBook && prefs.placements[pulledBook.id]?.display === 'face';
  const pulledId = pulledBook?.id ?? null;
  const savingQuick = Boolean(pulledId && savingQuickIds.has(pulledId));
  const movingPosition = Boolean(pulledId && movingPositionIds.has(pulledId));
  pulledIdRef.current = pulledId;
  const incoming = pulledBook && jobFor(pulledBook);

  // The "are you sure" and inline lend box belong to one book; pulling another one cancels them.
  useEffect(() => {
    disarmRemove();
    setLendingOpen(false);
    setBorrowerName('');
  }, [pulledId, offline, disarmRemove]);

  interface ShelfBay {
    id: string;
    label: string;
    color: string;
    books: Book[];
    rows: ShelfTierLayout[];
    readingCount: number;
    lentCount: number;
  }

  const shelfBays = useMemo<ShelfBay[]>(() => {
    const bay = (id: string, label: string, color: string, list: Book[]): ShelfBay => ({
      id, label, color, books: list,
      rows: packShelfRows(list, shelfWidth, narrow, designFor(prefs, id), prefs.placements),
      readingCount: list.filter(b => b.reading_status === 'reading' && !b.lent_to).length,
      lentCount: list.filter(b => Boolean(b.lent_to)).length
    });
    if (selectedShelfId === 'all' && sort === 'shelf' && !facet) {
      const bays: ShelfBay[] = [];
      for (const shelf of sortedShelves) {
        const list = filtered.filter(b => b.shelf_id === shelf.id);
        if (list.length) bays.push(bay(shelf.id, shelf.name, shelf.color || '#e2729b', list));
      }
      const unassigned = filtered.filter(b => !shelves.some(s => s.id === b.shelf_id));
      if (unassigned.length) bays.push(bay('unassigned', 'Unassigned Shelf', '#8f887d', unassigned));
      return bays;
    }
    const shelf = shelves.find(s => s.id === selectedShelfId);
    const kindle = selectedShelfId === 'kindle';
    return [bay(selectedShelfId, kindle ? 'On Kindle' : shelf?.name || 'All Home Rooms',
      kindle ? '#58c28d' : shelf?.color || '#e2729b', filtered)];
  }, [filtered, shelves, sortedShelves, selectedShelfId, sort, facet, shelfWidth, narrow, prefs]);

  const handlePullOneForMe = () => {
    if (spinning || filtered.length === 0) return;
    if (chosen) setChosen(null);

    const unreadPool = filtered.filter((b) => b.reading_status !== 'finished' && !b.lent_to);
    const availablePool = unreadPool.length > 0 ? unreadPool : filtered.filter((b) => !b.lent_to);
    const pool = availablePool.length > 0 ? availablePool : filtered;
    const excludeId = viewMode === 'grid' ? gridPick?.bookId ?? null : pulledId;
    const candidates = pool.length > 1 && excludeId ? pool.filter((b) => b.id !== excludeId) : pool;
    const winner = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
    if (!winner) return;

    for (const t of rouletteTimers.current) window.clearTimeout(t);
    rouletteTimers.current = [];

    const reducedMotion = prefersReducedMotion();

    // In 3D Covers mode: stay on 3D Covers and cycle through random covers in a centered popup before landing.
    if (viewMode === 'grid') {
      if (filtered.length === 1 || reducedMotion) {
        playShelfSlide();
        onSelectBook(winner);
        setGridPick({ bookId: winner.id, settled: true, step: 0 });
        return;
      }

      setSpinning(true);
      const steps = Math.min(8, Math.max(5, filtered.length + 2));
      const sequence: Book[] = [];
      for (let i = 0; i < steps - 1; i++) {
        let next = filtered[Math.floor(Math.random() * filtered.length)];
        const prev = sequence.length > 0 ? sequence[sequence.length - 1] : null;
        const avoidWinner = i === steps - 2 && filtered.length > 1;
        if ((prev && prev.id === next.id) || (avoidWinner && next.id === winner.id)) {
          const startIdx = filtered.indexOf(next);
          for (let offset = 1; offset < filtered.length; offset++) {
            const cand = filtered[(startIdx + offset) % filtered.length];
            if ((!prev || cand.id !== prev.id) && (!avoidWinner || cand.id !== winner.id)) {
              next = cand;
              break;
            }
          }
        }
        sequence.push(next);
      }
      sequence.push(winner);

      let elapsed = 0;
      sequence.forEach((stepBook, idx) => {
        const isLast = idx === sequence.length - 1;
        const timer = window.setTimeout(() => {
          if (isLast) {
            playShelfSlide();
            onSelectBook(winner);
            setGridPick({ bookId: winner.id, settled: true, step: idx });
            setSpinning(false);
          } else {
            playShelfTick(idx);
            setGridPick({ bookId: stepBook.id, settled: false, step: idx });
          }
        }, elapsed);
        rouletteTimers.current.push(timer);
        elapsed += Math.round(145 + Math.pow(idx / steps, 1.8) * 190);
      });
      return;
    }

    // In Spine Shelf mode: ripple highlight across spines, land lit on the winner, then pull it forward.
    if (filtered.length === 1 || reducedMotion) {
      playShelfSlide();
      onSelectBook(winner);
      setInspecting(true);
      return;
    }

    setSpinning(true);
    const steps = Math.min(13, Math.max(7, filtered.length + 4));
    const sequence: Book[] = [];
    for (let i = 0; i < steps - 1; i++) {
      let next = filtered[Math.floor(Math.random() * filtered.length)];
      const prev = sequence.length > 0 ? sequence[sequence.length - 1] : null;
      const avoidWinner = i === steps - 2 && filtered.length > 1;
      if ((prev && prev.id === next.id) || (avoidWinner && next.id === winner.id)) {
        const startIdx = filtered.indexOf(next);
        for (let offset = 1; offset < filtered.length; offset++) {
          const cand = filtered[(startIdx + offset) % filtered.length];
          if ((!prev || cand.id !== prev.id) && (!avoidWinner || cand.id !== winner.id)) {
            next = cand;
            break;
          }
        }
      }
      sequence.push(next);
    }
    sequence.push(winner);

    let elapsed = 40;
    sequence.forEach((stepBook, idx) => {
      const isLast = idx === sequence.length - 1;
      const delay = isLast ? elapsed + 120 : elapsed;
      const timer = window.setTimeout(() => {
        setRouletteId(stepBook.id);
        playShelfTick(idx);
        const el = bookcaseEl?.querySelector<HTMLElement>(`[data-book-id="${CSS.escape(stepBook.id)}"]`);
        el?.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });

        if (isLast) {
          // Hold the lit landing beat on the winning spine, then pull it forward while glowing.
          const pullTimer = window.setTimeout(() => {
            playShelfSlide();
            onSelectBook(winner);
            setInspecting(true);
            setSpinning(false);
          }, 240);
          const fadeTimer = window.setTimeout(() => {
            setRouletteId((cur) => (cur === winner.id ? null : cur));
          }, 820);
          rouletteTimers.current.push(pullTimer, fadeTimer);
        }
      }, delay);
      rouletteTimers.current.push(timer);
      elapsed += Math.round(62 + Math.pow(idx / steps, 2) * 155);
    });
  };

  const handleSetReadingStatus = async (book: Book, status: ReadingStatus) => {
    if (offline || quickGuardRef.current.has(book.id) || book.reading_status === status) return;
    quickGuardRef.current.add(book.id);
    setSavingQuickIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      const patch: Partial<Book> = {
        reading_status: status,
        finished_at: status === 'finished' ? book.finished_at || todayIso() : ''
      };
      if (status === 'finished') patch.reading_progress = 100;
      await onQuickUpdateBook(book, patch);
    } finally {
      quickGuardRef.current.delete(book.id);
      setSavingQuickIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const handleConfirmLend = async (e: React.FormEvent, book: Book) => {
    e.preventDefault();
    const who = borrowerName.trim();
    if (offline || !who || quickGuardRef.current.has(book.id)) return;
    quickGuardRef.current.add(book.id);
    setSavingQuickIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      await onQuickUpdateBook(book, { lent_to: who, lent_at: todayIso() });
      if (pulledIdRef.current === book.id) {
        setLendingOpen(false);
        setBorrowerName('');
      }
    } finally {
      quickGuardRef.current.delete(book.id);
      setSavingQuickIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const handleMarkReturned = async (book: Book) => {
    if (offline || quickGuardRef.current.has(book.id)) return;
    quickGuardRef.current.add(book.id);
    setSavingQuickIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      await onQuickUpdateBook(book, { lent_to: '', lent_at: '' });
    } finally {
      quickGuardRef.current.delete(book.id);
      setSavingQuickIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const handleMoveShelfGuarded = async (book: Book, shelfId: string) => {
    if (offline || !shelfId || shelfId === book.shelf_id || positionGuardRef.current.has(book.id)) return;
    positionGuardRef.current.add(book.id);
    setMovingPositionIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      await onMoveBookShelf(book, shelfId);
    } finally {
      positionGuardRef.current.delete(book.id);
      setMovingPositionIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const handleReorderGuarded = async (book: Book, delta: -1 | 1) => {
    if (offline || positionGuardRef.current.has(book.id)) return;
    positionGuardRef.current.add(book.id);
    setMovingPositionIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      await onReorderBook(book, delta);
    } finally {
      positionGuardRef.current.delete(book.id);
      setMovingPositionIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const activeShelfObj = shelves.find((s) => s.id === selectedShelfId);

  const currentSelection = useMemo(() => {
    if (selectedShelfId === 'all') {
      return { label: 'All Rooms', dot: '#8f887d', count: books.length };
    }
    if (selectedShelfId === 'kindle') {
      return { label: 'On Kindle', dot: '#86efac', count: kindleCount };
    }
    return {
      label: activeShelfObj?.name || 'All Rooms',
      dot: activeShelfObj?.color || '#e2729b',
      count: activeShelfObj ? (shelfBookCounts.get(activeShelfObj.id) ?? 0) : books.length
    };
  }, [selectedShelfId, activeShelfObj, books.length, kindleCount, shelfBookCounts]);

  // An empty shelf can be taken down, as long as it is not the only one.
  const removableShelf =
    activeShelfObj && !narrowed && filtered.length === 0 && shelves.length > 1 ? activeShelfObj : null;

  const handleAddShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newShelfName.trim();
    if (!name || savingShelf || offline) return;
    setSavingShelf(true);
    const created = await onCreateShelf(name, name.split('·')[0].trim() || name);
    setSavingShelf(false);
    if (!created) return;
    setNewShelfName('');
    setAddingShelf(false);
  };

  const handleRemoveBook = async (book: Book) => {
    if (removing || offline) return;
    if (!confirmRemove) {
      armRemove();
      return;
    }
    disarmRemove();
    setRemoving(true);
    await onDeleteBook(book);
    setRemoving(false);
  };

  const showBootSkeleton = !initialLoaded && books.length === 0;
  const inspectedMeta = pulledBook
    ? [
        fileSizeLabel(pulledBook) ?? (pulledBook.epub_path ? fileKind(pulledBook) : NO_FILE_LABEL),
        pulledBook.source_name
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  // Keep the book actions by the selected tier without narrowing the wall.
  const inspector = pulledBook && !chosen && (
    <aside className="library-tools relative grid grid-cols-1 sm:grid-cols-[148px_minmax(0,1fr)] max-w-[1380px] gap-4 sm:gap-7 items-center py-6 text-center sm:text-left">
      <button type="button" aria-label="Put book back" className="absolute top-4 right-4 studio-icon"
        onClick={() => setInspecting(false)}><X size={16} /></button>
      <div className="flex justify-center">
        <Book3D
          title={pulledBook.title}
          author={pulledBook.author}
          bookId={pulledBook.id}
          coverUrl={pulledBook.cover_url}
          spineColor={pulledBook.spine_color}
          spineDark={pulledBook.spine_dark}
          pages={pulledBook.pages}
          size="sm"
          pose="angled"
          ariaLabel={`Open ${pulledBook.title} in Journal`}
          onClick={() => onOpenJournalWith(pulledBook)}
        />
      </div>

      <div className="flex flex-col gap-1.5 min-w-0 sm:pr-9 break-words">
        <div className="font-mono-editorial text-[11px] tracking-[0.14em] text-[#e2729b] uppercase tabular-nums">
          {(pulledBook.shelf_name || 'Unassigned').toUpperCase()} · SLOT #{pulledBook.slot_index + 1}
        </div>
        <h3 className="font-serif-editorial italic font-normal text-[24px] leading-tight text-[#f4f1ea] m-0">
          {pulledBook.title}
        </h3>
        <div className="text-[13px] text-[#968f84]">
          {pulledBook.author ? (
            <button
              type="button"
              onClick={() => toggleFacet({ kind: 'author', value: pulledBook.author })}
              title={`Show all books by ${pulledBook.author}`}
              className="bg-transparent border-0 p-0 text-[13px] text-[#968f84] hover:text-[#e2729b] cursor-pointer transition-colors"
            >
              {pulledBook.author}
            </button>
          ) : null}
          {pulledBook.year ? ` · ${pulledBook.year}` : ''}
        </div>
        {(pulledBook.series || pulledBook.tags) && (
          <div className="flex items-center justify-center sm:justify-start gap-1.5 flex-wrap">
            {pulledBook.series && (
              <button
                type="button"
                onClick={() => toggleFacet({ kind: 'series', value: pulledBook.series })}
                title="Show this series"
                className="bg-transparent border border-[#f4f1ea]/12 hover:border-[#e2729b] rounded-full px-2.5 py-1 font-serif-editorial italic text-[12px] text-[#c9c4ba] cursor-pointer"
              >
                {seriesLabel(pulledBook)}
              </button>
            )}
            {tagsOf(pulledBook).map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => toggleFacet({ kind: 'tag', value: tag })}
                title={`Show everything tagged ${tag}`}
                className="bg-transparent border border-[#f4f1ea]/12 hover:border-[#e2729b] rounded-full px-2.5 py-1 text-[11px] text-[#c9c4ba] cursor-pointer"
              >
                {tag}
              </button>
            ))}
          </div>
        )}
        {inspectedMeta && (
          <div className="font-mono-editorial text-[10.5px] tracking-[0.1em] text-[#8c8579] uppercase mb-2 tabular-nums">
            {inspectedMeta}
          </div>
        )}

        <div className="flex items-center justify-center sm:justify-start gap-4 flex-wrap mb-3">
          {incoming ? (
            <DownloadBar job={incoming} className="min-w-[130px] text-left" />
          ) : (
            <button
              type="button"
              disabled={offline || Boolean(sendingIds?.has(pulledBook.id)) || sendingId === pulledBook.id}
              title={offline ? 'Requires server connection' : undefined}
              onClick={() => (pulledBook.epub_path ? onSendKindle(pulledBook) : onFindBook(pulledBook))}
              className="bg-transparent border-0 border-b-[1.5px] border-[#e2729b] pb-0.5 text-[12.5px] font-medium text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {Boolean(sendingIds?.has(pulledBook.id)) || sendingId === pulledBook.id
                ? 'Sending…'
                : pulledBook.epub_path
                  ? `Send ${fileKind(pulledBook)} to Kindle →`
                  : 'Find this book →'}
            </button>
          )}
          {pulledBook.epub_path &&
            (fileKind(pulledBook) === 'PDF' ? (
              offline ? (
                <span
                  aria-disabled="true"
                  title="Requires server connection"
                  className="border-b border-[#f4f1ea]/15 pb-0.5 text-[12.5px] text-[#8c8579] opacity-55 cursor-not-allowed"
                >
                  Open PDF
                </span>
              ) : (
                <a
                  href={api.fileUrl(pulledBook.id, true)}
                  target="_blank"
                  rel="noreferrer"
                  className="border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] no-underline"
                >
                  Open PDF
                </a>
              )
            ) : (
              <button
                type="button"
                disabled={offline}
                title={offline ? 'Requires server connection' : undefined}
                onClick={() => onPreviewBook(pulledBook)}
                className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Read
              </button>
            ))}
          <button
            type="button"
            onClick={() => onEditBook(pulledBook)}
            className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
          >
            Edit details
          </button>
          <button type="button" className="text-[12.5px] border-b border-[#e2729b] cursor-pointer text-[#e2729b]"
            aria-pressed={Boolean(faceOut)}
            onClick={() => updatePrefs({
              placements: {
                ...prefs.placements,
                [pulledBook.id]: {
                  display: faceOut ? 'spine' : 'face',
                  lean_deg: prefs.placements[pulledBook.id]?.lean_deg ?? null
                }
              }
            })}>
            {faceOut ? 'Show spine' : 'Display face-out'}
          </button>
        </div>

        {/* Reading Status & Physical Lending Controls */}
        <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap mb-3">
          <div
            role="group"
            aria-label="Reading status"
            className="inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/12 rounded-md p-[2px] gap-0.5"
          >
            {(['unread', 'reading', 'finished'] as ReadingStatus[]).map((st) => {
              const active = pulledBook.reading_status === st;
              return (
                <button
                  key={st}
                  type="button"
                  disabled={savingQuick || offline}
                  title={offline ? 'Requires server connection' : undefined}
                  onClick={() => handleSetReadingStatus(pulledBook, st)}
                  aria-pressed={active}
                  className={`px-2 py-1 rounded text-[10.5px] font-mono-editorial tracking-[0.04em] border-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
                    active
                      ? st === 'reading'
                        ? 'bg-[#a8385f] text-[#f4f1ea]'
                        : st === 'finished'
                          ? 'bg-[#2b4d3b] text-[#d5f2e1]'
                          : 'bg-[#262421] text-[#f4f1ea]'
                      : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
                  }`}
                >
                  {st === 'unread' ? 'Unread' : st === 'reading' ? 'Reading' : 'Finished'}
                </button>
              );
            })}
          </div>

          {pulledBook.lent_to ? (
            <div className="inline-flex items-center gap-2 bg-[#f3efe8]/10 border border-[#f3efe8]/20 rounded-md px-2.5 py-1 text-[11px] font-mono-editorial text-[#f3efe8]">
              <span>
                Lent to <strong>{pulledBook.lent_to}</strong>
                {pulledBook.lent_at ? ` · ${pulledBook.lent_at}` : ''}
              </span>
              <button
                type="button"
                disabled={savingQuick || offline}
                onClick={() => handleMarkReturned(pulledBook)}
                className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] rounded px-1.5 py-0.5 border-0 text-[10px] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Returned
              </button>
            </div>
          ) : lendingOpen ? (
            <form
              onSubmit={(e) => handleConfirmLend(e, pulledBook)}
              className="inline-flex items-center gap-1.5"
            >
              <input
                type="text"
                value={borrowerName}
                onChange={(e) => setBorrowerName(e.target.value)}
                placeholder="Lent to whom…"
                aria-label="Borrower name"
                maxLength={80}
                autoFocus
                disabled={offline}
                className="w-32 bg-[#12110f] border border-[#e2729b]/60 rounded-md px-2 py-1 text-[11.5px] text-[#f4f1ea] focus:outline-none"
              />
              <button
                type="submit"
                disabled={savingQuick || offline || !borrowerName.trim()}
                className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] rounded-md px-2 py-1 font-mono-editorial text-[10.5px] border-0 cursor-pointer disabled:opacity-45"
              >
                Lend
              </button>
              <button
                type="button"
                onClick={() => setLendingOpen(false)}
                className="bg-transparent text-[#968f84] hover:text-[#f4f1ea] border-0 p-1 cursor-pointer"
                aria-label="Cancel lending"
              >
                <X size={12} />
              </button>
            </form>
          ) : (
            <button
              type="button"
              disabled={offline}
              title={offline ? 'Requires server connection' : undefined}
              onClick={() => setLendingOpen(true)}
              className="inline-flex items-center gap-1 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 rounded-md px-2.5 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <HandArrowDown size={11} /> Lend out
            </button>
          )}
        </div>

        {/* Physical Shelf Position Controls */}
        <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap pt-2 border-t border-[#f4f1ea]/10">
          <FolioSelect
            variant="compact"
            size="sm"
            value={pulledBook.shelf_id || ''}
            disabled={movingPosition || offline}
            onChange={(nextShelfId) => handleMoveShelfGuarded(pulledBook, nextShelfId)}
            options={moveShelfOptions}
            placeholder="Move to shelf…"
            ariaLabel="Move book to room shelf"
            menuMinWidth={200}
            className="max-w-full"
            triggerClassName="max-w-[220px] font-mono-editorial text-[11px]!"
          />

          {inShelfOrder && (
            <>
              <button
                type="button"
                disabled={movingPosition || offline}
                onClick={() => handleReorderGuarded(pulledBook, -1)}
                title={offline ? 'Requires server connection' : 'Shift left on physical shelf'}
                className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer disabled:opacity-45 disabled:cursor-default"
              >
                <ArrowLeft size={11} /> Left
              </button>
              <button
                type="button"
                disabled={movingPosition || offline}
                onClick={() => handleReorderGuarded(pulledBook, 1)}
                title={offline ? 'Requires server connection' : 'Shift right on physical shelf'}
                className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer disabled:opacity-45 disabled:cursor-default"
              >
                Right <ArrowRight size={11} />
              </button>
            </>
          )}

          {/* Remove from the library: a second tap confirms; timeout, Escape, or tapping elsewhere disarms */}
          <button
            ref={removeBtnRef}
            type="button"
            onClick={() => handleRemoveBook(pulledBook)}
            disabled={removing || offline}
            title={
              offline
                ? 'Requires server connection'
                : pulledBook.epub_path
                  ? 'Remove this book and its stored file from Folio'
                  : 'Remove this book from Folio'
            }
            className={`inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border rounded-md px-2 py-1 font-mono-editorial text-[10.5px] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              confirmRemove
                ? 'border-[#f87171] text-[#f87171]'
                : 'border-[#f4f1ea]/10 text-[#c9c4ba]'
            }`}
          >
            <Trash size={11} />
            {removing ? 'Removing…' : confirmRemove ? 'Tap again to remove' : 'Remove'}
          </button>
        </div>
      </div>
    </aside>
  );

  return (
    <section className="folio-page library-wall">
      <div className="library-tools max-w-[1380px]">
        {/* Row 1: Page Header (matches Dig Next pixel-for-pixel) */}
        <header className="folio-page-header">
          <div>
            <div className="folio-eyebrow">ARCHIVAL GALLERY</div>
            <h1 className="folio-page-title">
              Your{' '}
              <em className="font-serif-editorial italic font-normal text-[#e2729b]">shelves.</em>
            </h1>
          </div>
        </header>

        {/* Row 2: Room & Shelf Dropdown (leading) + Sparkle, Spines|Grid toggle, Settings (trailing) */}
        <div className="flex items-center justify-between gap-2 mb-3.5 min-h-9">
          <div ref={shelfMenuRef} className="relative min-w-0 max-w-[280px]">
            <button
              ref={shelfMenuTriggerRef}
              type="button"
              onClick={() => setShelfMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={shelfMenuOpen}
              className={`h-9 max-w-full inline-flex items-center gap-2 px-3 rounded-lg border text-left cursor-pointer transition-colors ${
                shelfMenuOpen
                  ? 'bg-[#1e1d1b] border-[#e2729b]/60 text-[#f4f1ea]'
                  : 'bg-[#12110f] hover:bg-[#1e1d1b] border-[#f4f1ea]/14 text-[#f4f1ea]'
              }`}
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: currentSelection.dot }}
                aria-hidden="true"
              />
              <span className="text-[12.5px] font-medium truncate">{currentSelection.label}</span>
              <span className="hidden sm:inline font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                {currentSelection.count}
              </span>
              <CaretDown
                size={12}
                className={`text-[#8f887d] shrink-0 transition-transform ${shelfMenuOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {shelfMenuOpen && (
              <div
                role="menu"
                aria-label="Filter by room or shelf"
                className="absolute left-0 mt-1.5 w-[264px] max-w-[calc(100vw-32px)] rounded-xl bg-[#1a1816] border border-[#f4f1ea]/15 shadow-[0_18px_44px_rgba(0,0,0,0.68)] p-1.5 z-30"
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectedShelfId === 'all'}
                  onClick={() => {
                    onSelectShelf('all');
                    setShelfMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg border-0 text-left text-[12.5px] cursor-pointer transition-colors ${
                    selectedShelfId === 'all'
                      ? 'bg-[#262421] text-[#f4f1ea] font-medium'
                      : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-[#8f887d] shrink-0" aria-hidden="true" />
                  <span className="flex-1 truncate">All Rooms</span>
                  <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                    {books.length}
                  </span>
                  <span className="w-3.5 grid place-items-center shrink-0">
                    {selectedShelfId === 'all' && <Check size={12} weight="bold" className="text-[#e2729b]" />}
                  </span>
                </button>

                {sortedShelves.length > 0 && (
                  <div className="max-h-[240px] overflow-y-auto my-0.5 flex flex-col gap-0.5">
                    {sortedShelves.map((shelf) => {
                      const active = selectedShelfId === shelf.id;
                      const count = shelfBookCounts.get(shelf.id) ?? 0;
                      const showRoom =
                        Boolean(shelf.room) && shelf.room.trim().toLowerCase() !== shelf.name.trim().toLowerCase();
                      return (
                        <button
                          key={shelf.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => {
                            onSelectShelf(shelf.id);
                            setShelfMenuOpen(false);
                          }}
                          className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg border-0 text-left text-[12.5px] cursor-pointer transition-colors ${
                            active
                              ? 'bg-[#262421] text-[#f4f1ea] font-medium'
                              : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                          }`}
                        >
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: shelf.color || '#e2729b' }}
                            aria-hidden="true"
                          />
                          <span className="flex-1 min-w-0">
                            <span className="block truncate leading-tight">{shelf.name}</span>
                            {showRoom && (
                              <span className="block font-mono-editorial text-[9.5px] text-[#6f6a62] truncate mt-0.5">
                                {shelf.room}
                              </span>
                            )}
                          </span>
                          <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                            {count}
                          </span>
                          <span className="w-3.5 grid place-items-center shrink-0">
                            {active && <Check size={12} weight="bold" className="text-[#e2729b]" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectedShelfId === 'kindle'}
                  onClick={() => {
                    onSelectShelf('kindle');
                    setShelfMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg border-0 text-left text-[12.5px] cursor-pointer transition-colors ${
                    selectedShelfId === 'kindle'
                      ? 'bg-[#262421] text-[#f4f1ea] font-medium'
                      : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-[#86efac] shrink-0" aria-hidden="true" />
                  <span className="flex-1 truncate">On Kindle</span>
                  <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                    {kindleCount}
                  </span>
                  <span className="w-3.5 grid place-items-center shrink-0">
                    {selectedShelfId === 'kindle' && <Check size={12} weight="bold" className="text-[#e2729b]" />}
                  </span>
                </button>

                <div className="h-px bg-[#f4f1ea]/10 my-1.5" role="separator" />

                <button
                  type="button"
                  role="menuitem"
                  disabled={offline}
                  title={offline ? 'Connect to the server to create a shelf' : undefined}
                  onClick={() => {
                    setShelfMenuOpen(false);
                    setAddingShelf(true);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg bg-transparent hover:bg-[#e2729b]/12 border-0 text-left text-[12.5px] text-[#e2729b] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                >
                  <Plus size={13} weight="bold" />
                  <span>New shelf…</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {filtered.length > 0 && (
              <button
                type="button"
                onClick={handlePullOneForMe}
                disabled={spinning}
                title={spinning ? 'Picking a book…' : 'Pull one for me'}
                aria-label={spinning ? 'Picking a book' : 'Pull one for me'}
                className="w-9 h-9 rounded-full grid place-items-center bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/14 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#e2729b] cursor-pointer transition-colors shrink-0 disabled:opacity-60"
              >
                <Sparkle size={15} className={spinning ? 'text-[#e2729b] motion-safe:animate-spin' : 'text-[#e2729b]'} />
              </button>
            )}

            <div
              role="group"
              aria-label="Shelf display mode"
              className="h-9 inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5 shrink-0"
            >
              <button
                type="button"
                onClick={() => pickViewMode('spine')}
                aria-pressed={viewMode === 'spine'}
                className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors whitespace-nowrap ${
                  viewMode === 'spine'
                    ? 'bg-[#262421] text-[#f4f1ea]'
                    : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
                }`}
              >
                Spines
              </button>
              <button
                type="button"
                onClick={() => pickViewMode('grid')}
                aria-pressed={viewMode === 'grid'}
                className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors whitespace-nowrap ${
                  viewMode === 'grid'
                    ? 'bg-[#262421] text-[#f4f1ea]'
                    : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
                }`}
              >
                Grid
              </button>
            </div>

            <button
              type="button"
              onClick={openStudio}
              title="Shelf Studio"
              aria-label="Shelf Studio"
              className="h-9 px-2.5 inline-flex items-center gap-2 rounded-lg bg-[#12110f] border border-[#f4f1ea]/14 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#e2729b] cursor-pointer shrink-0"
            >
              <SlidersHorizontal size={15} /><span className="hidden sm:inline text-xs">Shelf Studio</span>
            </button>
          </div>
        </div>

        {/* Inline New Shelf Creator (triggered via "+ New shelf…" in the Room & Shelf menu) */}
        {addingShelf && (
          <form onSubmit={handleAddShelf} className="flex items-center gap-2 mb-3.5">
            <input
              type="text"
              value={newShelfName}
              onChange={(e) => setNewShelfName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setAddingShelf(false);
                  setNewShelfName('');
                }
              }}
              placeholder="e.g. Office · Top Walnut Shelf"
              aria-label="New shelf name"
              maxLength={80}
              autoFocus
              className="flex-1 min-w-0 h-10 bg-[#12110f] border border-[#e2729b]/50 rounded-lg px-3 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
            <button
              type="submit"
              disabled={savingShelf || !newShelfName.trim()}
              className="h-10 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12px] font-medium px-4 rounded-lg border-0 cursor-pointer disabled:opacity-50"
            >
              {savingShelf ? 'Adding…' : 'Add'}
            </button>
            <button
              type="button"
              onClick={() => {
                setAddingShelf(false);
                setNewShelfName('');
              }}
              aria-label="Cancel creating shelf"
              className="w-10 h-10 grid place-items-center bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/12 rounded-lg text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer shrink-0"
            >
              <X size={14} />
            </button>
          </form>
        )}

        {/* Search, Sort & Multi-Select Bar (matches Dig Next search-bar vertical offset) */}
        <div className="flex items-center gap-2 mb-3.5 flex-wrap">
          <div className="relative flex-1 min-w-0">
            <MagnifyingGlass
              size={15}
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#e2729b] pointer-events-none"
            />
            <input
              type="text"
              role="searchbox"
              data-folio-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('');
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              placeholder="Search title, author, tag, notes, or author:…"
              aria-label="Search your books by title, author, series, tag, notes, or field prefixes like author:"
              maxLength={200}
              enterKeyHint="search"
              autoComplete="off"
              className="w-full h-10 bg-[#12110f] border border-[#f4f1ea]/15 rounded-[10px] pl-10 pr-9 text-[13px] text-[#f4f1ea] placeholder:text-[#968f84] focus:outline-none focus:border-[#e2729b] transition-colors"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear the search"
                className="absolute right-0 top-0 w-10 h-10 grid place-items-center bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <FolioSelect
            variant="compact"
            align="right"
            menuMinWidth={176}
            value={sort}
            onChange={(next) => pickSort(next as SortId)}
            options={sortOptions}
            ariaLabel="Order of the books"
            className="w-[106px] sm:w-auto"
            triggerClassName="w-full h-10! rounded-[10px]! px-3! text-[12.5px]!"
          />
          <button
            type="button"
            disabled={offline}
            title={offline ? 'Batch edits require your home server' : undefined}
            onClick={() => {
              if (!chosen) cancelRoulette();
              setChosen(chosen ? null : new Set());
            }}
            aria-pressed={chosen !== null}
            className={`h-10 px-3.5 rounded-[10px] border text-[12.5px] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
              chosen
                ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/15 text-[#c9c4ba]'
            }`}
          >
            {chosen ? 'Done' : 'Select'}
          </button>
        </div>

        {/* Status, Author, Series & Tag Filter Strip */}
        {(books.length > 0 || facets.length > 0 || facet?.kind === 'author') && (
          <div
            role="group"
            aria-label="Filters, series and tags"
            className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1 mb-1 sm:pb-3.5 sm:mb-4 sm:border-b border-[#f4f1ea]/10"
          >
            {(['reading', 'unread', 'finished', 'lent'] as const).map((st) => {
              const count = statusCounts[st];
              if (count === 0 && statusFilter !== st) return null;
              const on = statusFilter === st;
              const label =
                st === 'reading' ? 'Reading' : st === 'unread' ? 'Unread' : st === 'finished' ? 'Finished' : 'Lent';
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(on ? 'all' : st)}
                  aria-pressed={on}
                  className={`font-mono-editorial text-[11px] px-2.5 py-1.5 rounded-full border whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    on
                      ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                      : 'bg-transparent border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea]'
                  }`}
                >
                  {label} <span className="text-[10.5px] opacity-75">{count}</span>
                </button>
              );
            })}
            {facet?.kind === 'author' && (
              <button
                type="button"
                onClick={() => setFacet(null)}
                aria-pressed
                title="Clear author filter"
                className="inline-flex items-center gap-1 text-[12px] px-3 py-1.5 rounded-full border bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <span className="font-mono-editorial text-[10px] uppercase tracking-[0.06em] text-[#e2729b]">
                  Author
                </span>
                {facet.value}
                <X size={11} />
              </button>
            )}
            {facets.length > 0 &&
              (statusCounts.reading > 0 ||
                statusCounts.unread > 0 ||
                statusCounts.finished > 0 ||
                statusCounts.lent > 0) && (
                <span className="w-px h-4 bg-[#f4f1ea]/12 shrink-0 mx-0.5" aria-hidden="true" />
              )}
            {facets.map((f) => {
              const on = facet?.kind === f.kind && sameWords(facet.value, f.value);
              return (
                <button
                  key={`${f.kind} ${f.value}`}
                  type="button"
                  onClick={() => toggleFacet(f)}
                  aria-pressed={on}
                  title={f.kind === 'series' ? 'Series' : 'Tag'}
                  className={`text-[12px] px-3 py-1.5 rounded-full border whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    f.kind === 'series' ? 'font-serif-editorial italic' : ''
                  } ${
                    on
                      ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                      : 'bg-transparent border-[#f4f1ea]/12 text-[#c9c4ba] hover:text-[#f4f1ea]'
                  }`}
                >
                  {f.value}{' '}
                  <span className="font-mono-editorial not-italic text-[11px] text-[#8f887d]">{f.count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {showBootSkeleton ? (
        <div role="status" aria-label="Loading your shelves" className="library-tools max-w-[1380px] py-6">
          <span className="sr-only">Loading your shelves…</span>
          <div className="flex flex-col gap-6">
            {SKELETON_ROWS.map((row, rowIdx) => (
              <div key={rowIdx} className="flex items-end gap-2 px-4 pt-6 pb-3 border-b border-[#f4f1ea]/12">
                {row.map((s, idx) => (
                  <div
                    key={idx}
                    style={{ width: s.w, height: s.h }}
                    className="rounded-t-[3px] bg-[#1e1d1b] border border-[#f4f1ea]/8 motion-safe:animate-pulse"
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : filtered.length === 0 ? (
        narrowed ? (
          <div className="py-12 text-center font-serif-editorial italic text-[#968f84]">
            {matching.length > 0 ? 'Nothing on this shelf matches.' : 'None of your books match.'}
            <div className="mt-4 flex items-center justify-center gap-2 flex-wrap not-italic font-sans">
              {matching.length > 0 && (
                <button
                  type="button"
                  onClick={() => onSelectShelf('all')}
                  className="bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 text-[12.5px] text-[#f4f1ea] cursor-pointer"
                >
                  Show the {matching.length} in other rooms
                </button>
              )}
              <button
                type="button"
                onClick={clearAllFilters}
                className="bg-transparent border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer"
              >
                Clear the search
              </button>
            </div>
          </div>
        ) : (
          <EmptyShelfScene
            isWholeLibraryEmpty={books.length === 0}
            design={design}
            shelfName={selectedShelfId === 'kindle' ? 'On Kindle' : activeShelfObj?.name}
            offline={offline}
            onSearchDig={onOpenDig}
            onUploadBook={onOpenAddUpload}
            onImportCsv={onOpenAddCsv}
            onShowAllRooms={books.length > 0 ? () => onSelectShelf('all') : undefined}
            onRemoveShelf={removableShelf ? () => onDeleteShelf(removableShelf) : undefined}
          />
        )
      ) : viewMode === 'grid' ? (
        <div className="library-tools py-5">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(138px,44%),1fr))] gap-x-5 gap-y-7">
            {filtered.map((b) => {
              const isLent = Boolean(b.lent_to);
              const isReading = !isLent && b.reading_status === 'reading';
              const isFinished = !isLent && b.reading_status === 'finished';
              const isRibbonMode = prefs.coverStatusStyle === 'ribbon';
              const posture = coverPostureFor(b.id);
              return (
                <div
                  key={b.id}
                  onClick={() => (chosen ? toggleChosen(b.id) : onOpenJournalWith(b))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      if (chosen) toggleChosen(b.id);
                      else onOpenJournalWith(b);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-pressed={chosen ? chosen.has(b.id) : undefined}
                  className={`relative flex flex-col items-center text-center cursor-pointer group rounded-xl ${
                    chosen
                      ? `py-3 transition-opacity ${chosen.has(b.id) ? 'outline outline-2 outline-[#e2729b]' : 'opacity-60'}`
                      : ''
                  }`}
                >
                  {chosen?.has(b.id) && (
                    <span className="absolute right-2 top-2 z-10 w-6 h-6 rounded-full bg-[#a8385f] text-[#f4f1ea] grid place-items-center">
                      <Check size={13} weight="bold" />
                    </span>
                  )}
                  <div
                    className={`relative inline-flex justify-center ${
                      isLent ? (isRibbonMode ? 'cover-stage-ghost' : 'cover-stage-lent') : ''
                    }`}
                  >
                    <Book3D
                      title={b.title}
                      author={b.author}
                      bookId={b.id}
                      coverUrl={b.cover_url}
                      spineColor={b.spine_color}
                      spineDark={b.spine_dark}
                      pages={b.pages}
                      size="sm"
                      pose="angled"
                      tilt={posture.tilt}
                      yaw={posture.yaw}
                      decorative
                    />
                    {isRibbonMode && isReading && <span className="cover-corner-ribbon" aria-hidden="true" />}
                    {isRibbonMode && isLent && (
                      <span className="cover-foot-slip" title={`Lent to ${b.lent_to}`}>
                        LENT · {b.lent_to}
                      </span>
                    )}
                  </div>
                  <div
                    className={`w-full h-[2px] -mt-2.5 mb-3 ${
                      !isRibbonMode && isReading
                        ? 'cover-baseline-reading'
                        : !isRibbonMode && isLent
                          ? 'cover-baseline-lent'
                          : ''
                    }`}
                    style={
                      !isRibbonMode && (isReading || isLent)
                        ? undefined
                        : {
                            background:
                              'linear-gradient(90deg, transparent, rgba(244,241,234,0.14) 20%, rgba(244,241,234,0.14) 80%, transparent)'
                          }
                    }
                  />
                  <div className="max-w-full wrap-anywhere font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] group-hover:text-[#e2729b] transition-colors">
                    {b.title}
                  </div>
                  <div className="font-mono-editorial text-[9.5px] text-[#8f887d] mt-1 tracking-[0.06em] uppercase">
                    {(b.shelf_room || 'Home').toUpperCase()} ·{' '}
                    {!b.epub_path ? NO_FILE_LABEL : isOnKindle(b) ? 'ON KINDLE' : fileKind(b)}
                  </div>
                  {(isReading || (!isRibbonMode && isLent) || isFinished) && (
                    <div className="font-mono-editorial text-[9.5px] mt-0.5 tracking-[0.07em] uppercase">
                      {isReading && (
                        <span className="text-[#e2729b]">{isRibbonMode ? 'READING' : '● READING'}</span>
                      )}
                      {!isRibbonMode && isLent && (
                        <span className="text-[#d4b47c]">↗ LENT · {b.lent_to}</span>
                      )}
                      {isFinished && <span className="text-[#a3b39a]">✓ FINISHED</span>}
                    </div>
                  )}
                  {b.series && <div className="text-[11px] text-[#8f887d] mt-0.5">{seriesLabel(b)}</div>}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className={`shelf-props-${prefs.propStyle}`}>
          <div className="hidden sm:flex justify-between items-center font-mono-editorial text-[10px] tracking-[0.1em] text-[#8f887d] library-tools max-w-[1380px] pb-1 gap-2">
            <span className="truncate">
              {chosen
                ? 'TAP SPINES TO SELECT'
                : `TAP A SPINE TO PULL${inShelfOrder ? ' · DRAG TO REARRANGE' : ''}`}
            </span>
            <button
              type="button"
              onClick={toggleDecor}
              aria-pressed={decorEnabled}
              title="Toggle shelf props (brass bookends, trailing plant, amber candle, Ex Libris card)"
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 border text-[10px] tracking-[0.08em] uppercase cursor-pointer transition-colors shrink-0 ${
                decorEnabled
                  ? 'bg-[#e2729b]/12 border-[#e2729b]/45 text-[#f4f1ea]'
                  : 'bg-transparent border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea]'
              }`}
            >
              <Plant size={11} className={decorEnabled ? 'text-[#e2729b]' : 'text-[#8f887d]'} />
              Decor {decorEnabled ? 'On' : 'Off'}
            </button>
          </div>

          <div ref={setBookcaseEl}>
            <ShelfDragLayer bookcase={bookcaseEl} books={filtered} pulledId={pulledId} onPlaceBook={onPlaceBook}
              narrow={narrow} placements={prefs.placements}>
              {shelfBays.map((bay, bayIndex) => {
                const bayDesign = designFor(prefs, bay.id);
                return (
                  <div key={bay.id}>
                    <div className="gallery-divider">
                      <i style={{ backgroundColor: bay.color }} />
                      <span className="truncate" aria-current={bay.id === selectedShelfId ? 'true' : undefined}>{bay.label}</span>
                      <span className="gallery-rule" />
                      <span className="shrink-0">
                        {bay.books.length} {bay.books.length === 1 ? 'book' : 'books'}
                        <span className="hidden sm:inline">
                          {bay.readingCount > 0 && ` · ${bay.readingCount} reading`}
                          {bay.lentCount > 0 && ` · ${bay.lentCount} lent`}
                        </span>
                      </span>
                    </div>
                    {bay.rows.map((tier, index) => {
                      const props = bayDesign.decor && index === 0;
                      const plant = props && bayIndex % 2 === 0 && tier.remainingWidth >= 100;
                      const candle = props && bayIndex % 2 === 1 && tier.remainingWidth >= 130;
                      return (
                        <React.Fragment key={index}>
                          <ShelfTier design={bayDesign} first={index === 0}>
                            {tier.slots.map(({ book, tilt, marginLeft }) => (
                              <ShelfSpine key={book.id} book={book} narrow={narrow}
                                display={prefs.placements[book.id]?.display}
                                pulled={!chosen && book.id === pulledId}
                                tilt={tilt}
                                marginLeft={chosen ? 0 : marginLeft}
                                chosen={chosen?.has(book.id)}
                                fixed={Boolean(chosen) || !inShelfOrder || offline}
                                ribbonTone={book.reading_status === 'reading' ? 'rose' : null}
                                rouletteLit={rouletteId === book.id}
                                onClick={() => {
                                  if (chosen) return toggleChosen(book.id);
                                  playShelfSlide();
                                  setInspecting(book.id !== pulledId);
                                  onSelectBook(book);
                                }}
                              />
                            ))}
                            {tier.usedBookend && <BrassBookend />}
                            {plant && tier.remainingWidth >= 174 && <LeaningPostcard />}
                            {plant && <TrailingPlant idSuffix={bay.id} />}
                            {candle && <CandleSideStack idSuffix={bay.id} />}
                          </ShelfTier>
                          {tier.slots.some(slot => slot.book.id === pulledId) && inspector}
                        </React.Fragment>
                      );
                    })}
                  </div>
                );
              })}
            </ShelfDragLayer>
          </div>
        </div>
      )}

      {chosen && (
        <BatchBar
          books={chosenBooks}
          shown={filtered.length}
          shelves={shelves}
          offline={offline}
          onAll={() => setChosen(new Set(chosenBooks.length === filtered.length ? [] : filtered.map((b) => b.id)))}
          onSend={onSendMany}
          onMove={onMoveMany}
          onRemove={onRemoveMany}
          // What did not work stays chosen, so it can be tried again.
          onFinished={(left) => setChosen(left.length > 0 ? new Set(left) : null)}
        />
      )}

      {/* 3D Covers "Pull one for me" Roulette Popup */}
      {gridPick && pickedBook && (
        <RouletteDialog
          pickedBook={pickedBook}
          settled={gridPick.settled}
          step={gridPick.step}
          canPullAnother={filtered.length > 1}
          offline={offline}
          onClose={cancelRoulette}
          onOpenJournal={onOpenJournalWith}
          onPreviewBook={onPreviewBook}
          onPullAnother={handlePullOneForMe}
        />
      )}

      {/* Shelf & Display Settings Sheet */}
      {settingsOpen && (
        <ShelfSettingsSheet
          prefs={prefs}
          onUpdate={updatePrefs}
          shelves={sortedShelves}
          books={books}
          initialShelf={activeShelfObj}
          onImported={(shelf, added) => {
            onImported(shelf, added);
            clearAllFilters();
            pickViewMode('spine');
            pickSort('shelf');
          }}
          onClose={() => setSettingsOpen(false)}
          onOpenDirectories={onOpenDirectories}
        />
      )}
    </section>
  );
};
