import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Check,
  GearSix,
  MagnifyingGlass,
  Plus,
  Shuffle,
  SlidersHorizontal,
  Trash,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { BatchBar } from '../components/BatchBar';
import { Book3D, getBook3DDimensions } from '../components/Book3D';
import { BookDeskControls } from '../components/BookDeskControls';
import { DownloadBar } from '../components/DownloadBar';
import { EmptyShelfScene } from '../components/EmptyShelfScene';
import { BrassBookend, CandleSideStack, LeaningPostcard, TrailingPlant } from '../components/ShelfDecor';
import { ShelfDragLayer, ShelfSpine } from '../components/ShelfDragLayer';
import { ShelfSettingsSheet } from '../components/ShelfSettingsSheet';
import { coverPostureFor } from '../cover';
import { useDialogFocus } from '../dialog';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle } from '../format';
import { playShelfSlide, playShelfTick } from '../foley';
import { SORTS, facetsOf, matchesFacet, matchesStatusFilter, sameWords, searchBooks, seriesLabel, sortBooks, tagsOf } from '../libraryList';
import type { Facet, SortId, StatusFilter } from '../libraryList';
import { prefersReducedMotion, scrollBehavior, useArmedConfirm } from '../motion';
import type { DropTarget } from '../shelfOrder';
import { useShelfPrefs } from '../shelfPrefs';
import type { Book, LibraryFilterState, QueueJob, Shelf } from '../types';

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

/** The library layout (3D Covers or Spine Shelf) chosen last time on this device. */
function storedViewMode(): 'grid' | 'spine' {
  try {
    const saved = window.localStorage.getItem(VIEW_KEY);
    return saved === 'grid' || saved === 'spine' ? saved : 'spine';
  } catch {
    return 'spine';
  }
}

/** Deterministic 0..1 hash from a book id so each volume keeps its own organic posture across renders. */
function bookUnit(id: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 10000) / 10000;
}

/** Subtle spine tilt in degrees: some books stand straight, most lean a touch, a few lean a little more. */
function spineTiltFor(id: string): number {
  const r = bookUnit(id, 17);
  const sign = bookUnit(id, 53) < 0.5 ? -1 : 1;
  if (r < 0.3) return Number((sign * (0.15 + (r / 0.3) * 0.55)).toFixed(2));
  if (r < 0.8) return Number((sign * (1.0 + ((r - 0.3) / 0.5) * 1.4)).toFixed(2));
  return Number((sign * (2.5 + ((r - 0.8) / 0.2) * 1.1)).toFixed(2));
}

interface ShelfSlotLayout {
  book: Book;
  bh: number;
  tilt: number;
  marginLeft: number;
}

interface ShelfTierLayout {
  slots: ShelfSlotLayout[];
  remainingWidth: number;
  usedBookend: boolean;
}

const GAP = 7;
const MIN_TOP_GAP = 2;

function marginForSpine(prev: { bh: number; tilt: number } | null, curr: { bh: number; tilt: number }): number {
  const currRad = (curr.tilt * Math.PI) / 180;
  if (!prev) return curr.tilt < 0 ? Math.ceil(curr.bh * Math.sin(-currRad)) : 0;
  const h = Math.min(prev.bh, curr.bh);
  const prevTopRight = h * Math.sin((prev.tilt * Math.PI) / 180);
  const currTopLeft = h * Math.sin(currRad);
  return Math.max(0, Math.ceil(prevTopRight - currTopLeft - (GAP - MIN_TOP_GAP)));
}

function packShelfRows(list: Book[], shelfWidth: number, decorEnabled: boolean): ShelfTierLayout[] {
  const rows: ShelfTierLayout[] = [];
  let current: Array<{ book: Book; bh: number; bd: number; tilt: number; marginLeft: number }> = [];
  let used = 0;
  const PULL_RESERVE = 68;
  const maxRowWidth = Math.max(180, shelfWidth - PULL_RESERVE);

  const finalizeRow = () => {
    if (current.length === 0) return;
    const remaining = Math.max(0, maxRowWidth - used);
    const last = current[current.length - 1];
    // If decor is on and there is open space, place a sleek brass bookend snugly beside an upright last book.
    // Otherwise let a loose end book lean casually back against its neighbor.
    let usedBookend = false;
    if (decorEnabled && remaining >= 48 && !last.book.lent_to) {
      usedBookend = true;
      if (last.tilt > 0.6) last.tilt = 0.25;
    } else if (current.length >= 2 && !last.book.lent_to) {
      const prev = current[current.length - 2];
      const lean = Number((-6.8 - bookUnit(last.book.id, 97) * 3.0).toFixed(2));
      const leanMargin = marginForSpine(prev, { bh: last.bh, tilt: lean });
      const extra = leanMargin - last.marginLeft;
      if (used + extra <= maxRowWidth) {
        last.tilt = lean;
        last.marginLeft = leanMargin;
        used += extra;
      }
    }
    rows.push({
      slots: current.map(({ book, bh, tilt, marginLeft }) => ({ book, bh, tilt, marginLeft })),
      remainingWidth: Math.max(0, maxRowWidth - used),
      usedBookend
    });
  };

  for (const b of list) {
    const { bh, bd } = getBook3DDimensions('shelf', b.pages);
    const tilt = b.lent_to ? 0 : spineTiltFor(b.id);
    const prev = current.length > 0 ? current[current.length - 1] : null;
    const marginLeft = marginForSpine(prev, { bh, tilt });
    const nextWidth = current.length === 0 ? marginLeft + bd : used + GAP + marginLeft + bd;
    if (current.length > 0 && nextWidth > maxRowWidth) {
      finalizeRow();
      const firstMargin = marginForSpine(null, { bh, tilt });
      current = [{ book: b, bh, bd, tilt, marginLeft: firstMargin }];
      used = firstMargin + bd;
    } else {
      current.push({ book: b, bh, bd, tilt, marginLeft });
      used = nextWidth;
    }
  }
  finalizeRow();
  return rows;
}

function ribbonToneFor(book: Book): 'rose' | 'gold' | null {
  if (book.reading_status !== 'reading' || book.lent_to) return null;
  return bookUnit(book.id, 13) < 0.55 ? 'rose' : 'gold';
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

interface LibraryViewProps {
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
  onCreateShelf: (name: string, room: string) => Promise<boolean>;
  onDeleteShelf: (shelf: Shelf) => Promise<void>;
  /** Empty-shelf shortcuts. */
  onOpenDig: () => void;
  onOpenAddUpload: () => void;
  onOpenAddCsv: () => void;
  sendingId: string | null;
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
  onCreateShelf,
  onDeleteShelf,
  onOpenDig,
  onOpenAddUpload,
  onOpenAddCsv,
  sendingId,
  initialLoaded = true,
  offline = false,
  filters,
  onFiltersChange
}) => {
  const [viewMode, setViewMode] = useState<'grid' | 'spine'>(storedViewMode);
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [savingShelf, setSavingShelf] = useState(false);
  // The bookcase comes and goes (empty shelf, 3D Covers mode), so it is tracked
  // as state: the measuring below restarts whenever a new one is mounted.
  const [bookcaseEl, setBookcaseEl] = useState<HTMLDivElement | null>(null);
  const [shelfWidth, setShelfWidth] = useState(520);
  const [removing, setRemoving] = useState(false);
  const [sort, setSort] = useState<SortId>(storedSort);
  const [localFilters, setLocalFilters] = useState<LibraryFilterState>(DEFAULT_FILTERS);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  // The ids of the books chosen to be handled together; null while nobody is choosing.
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const { prefs, updatePrefs, resetPrefs } = useShelfPrefs();
  const decorEnabled = prefs.decorEnabled;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rouletteId, setRouletteId] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [gridPick, setGridPick] = useState<{ bookId: string; settled: boolean; step: number } | null>(null);
  const rouletteTimers = useRef<number[]>([]);
  const rouletteRef = useRef<HTMLDivElement>(null);
  // Mobile/tablet (< xl) inspector jump visibility
  const [inspectorEl, setInspectorEl] = useState<HTMLElement | null>(null);
  const [inspectorInView, setInspectorInView] = useState(false);
  const [dockedPreviewOpen, setDockedPreviewOpen] = useState(false);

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

  const setQuery = (nextQuery: string) => {
    commitFilters({ ...activeFilters, query: nextQuery });
  };
  const setStatusFilter = (nextStatus: StatusFilter) => {
    commitFilters({ ...activeFilters, statusFilter: nextStatus });
  };
  const setFacet = (next: Facet | null) => {
    commitFilters({ ...activeFilters, chosenFacet: next });
  };
  const clearAllFilters = () => {
    commitFilters({ query: '', chosenFacet: null, statusFilter: 'all' });
  };

  const pickViewMode = (next: 'grid' | 'spine') => {
    setViewMode(next);
    try {
      window.localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Storage unavailable: choice lasts for this session.
    }
  };

  const pickedBook = gridPick ? books.find((b) => b.id === gridPick.bookId) ?? null : null;
  const rouletteOpen = Boolean(gridPick && pickedBook);

  useDialogFocus(rouletteRef, rouletteOpen);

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

  useEffect(() => {
    if (!rouletteOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelRoulette();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rouletteOpen, cancelRoulette]);

  useEffect(() => {
    if (!bookcaseEl) return;
    const measure = () => {
      const inner = Math.max(220, bookcaseEl.clientWidth - 40);
      setShelfWidth(inner);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bookcaseEl);
    return () => ro.disconnect();
  }, [bookcaseEl]);

  useEffect(() => {
    if (!inspectorEl || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      ([entry]) => {
        const visible = Boolean(entry?.isIntersecting);
        setInspectorInView(visible);
        if (visible) setDockedPreviewOpen(false);
      },
      { threshold: 0.2 }
    );
    io.observe(inspectorEl);
    return () => io.disconnect();
  }, [inspectorEl]);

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
  const activeFilterCount = (sort !== 'shelf' ? 1 : 0) + (statusFilter !== 'all' ? 1 : 0) + (facet ? 1 : 0);

  useEffect(() => {
    cancelRoulette();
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

  const inspectedBook =
    (activeBook && filtered.find((b) => b.id === activeBook.id)) || filtered[0] || null;
  const inspectedId = inspectedBook?.id ?? null;
  const incoming = inspectedBook && jobFor(inspectedBook);

  // Disarm the two-tap remove whenever a different book is selected or offline status flips.
  useEffect(() => {
    disarmRemove();
  }, [inspectedId, offline, disarmRemove]);

  useEffect(() => {
    if (chosen || !inspectedBook) setDockedPreviewOpen(false);
  }, [chosen, inspectedBook]);

  const shelfPeers = useMemo(() => {
    if (!inspectedBook?.shelf_id) return [];
    return books
      .filter((b) => b.shelf_id === inspectedBook.shelf_id)
      .sort((a, b) => a.slot_index - b.slot_index);
  }, [books, inspectedBook?.shelf_id]);
  const shelfPos = inspectedBook ? shelfPeers.findIndex((b) => b.id === inspectedBook.id) : -1;
  const canMoveLeft = !offline && shelfPos > 0;
  const canMoveRight = !offline && shelfPos >= 0 && shelfPos < shelfPeers.length - 1;

  const handleInspectBook = (book: Book, sound: 'slide' | 'tick') => {
    if (book.id !== inspectedId) {
      if (sound === 'slide') playShelfSlide();
      else playShelfTick(0);
    }
    onSelectBook(book);
    if (!inspectorInView) setDockedPreviewOpen(true);
  };

  const jumpToInspector = () => {
    setDockedPreviewOpen(false);
    inspectorEl?.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
  };

  interface ShelfBay {
    id: string;
    label: string;
    color: string;
    books: Book[];
    rows: ShelfTierLayout[];
    readingCount: number;
    lentCount: number;
  }

  // Group into Room Bays with engraved brass plaques when viewing All Rooms in shelf order;
  // otherwise keep a single bookcase section (with the room's own brass plaque if one shelf is active).
  const shelfBays = useMemo<ShelfBay[]>(() => {
    const useRoomBays = selectedShelfId === 'all' && sort === 'shelf' && !facet;
    if (useRoomBays) {
      const bays: ShelfBay[] = [];
      for (const shelf of shelves) {
        const shelfBooks = filtered.filter((b) => b.shelf_id === shelf.id);
        if (shelfBooks.length === 0) continue;
        bays.push({
          id: shelf.id,
          label: shelf.name,
          color: shelf.color || '#e2729b',
          books: shelfBooks,
          rows: packShelfRows(shelfBooks, shelfWidth, decorEnabled),
          readingCount: shelfBooks.filter((b) => b.reading_status === 'reading' && !b.lent_to).length,
          lentCount: shelfBooks.filter((b) => Boolean(b.lent_to)).length
        });
      }
      const unassigned = filtered.filter((b) => !shelves.some((s) => s.id === b.shelf_id));
      if (unassigned.length > 0) {
        bays.push({
          id: 'unassigned',
          label: 'Unassigned Shelf',
          color: '#968f84',
          books: unassigned,
          rows: packShelfRows(unassigned, shelfWidth, decorEnabled),
          readingCount: unassigned.filter((b) => b.reading_status === 'reading' && !b.lent_to).length,
          lentCount: unassigned.filter((b) => Boolean(b.lent_to)).length
        });
      }
      return bays;
    }

    const activeShelf = shelves.find((s) => s.id === selectedShelfId);
    const label =
      selectedShelfId === 'kindle'
        ? 'On Kindle'
        : activeShelf
          ? activeShelf.name
          : 'All Home Rooms';
    const color = selectedShelfId === 'kindle' ? '#58c28d' : activeShelf?.color || '#e2729b';
    return [
      {
        id: selectedShelfId,
        label,
        color,
        books: filtered,
        rows: packShelfRows(filtered, shelfWidth, decorEnabled),
        readingCount: filtered.filter((b) => b.reading_status === 'reading' && !b.lent_to).length,
        lentCount: filtered.filter((b) => Boolean(b.lent_to)).length
      }
    ];
  }, [filtered, shelves, selectedShelfId, sort, facet, shelfWidth, decorEnabled]);

  const handlePullOneForMe = () => {
    if (spinning || filtered.length === 0) return;
    if (chosen) setChosen(null);

    const unreadPool = filtered.filter((b) => b.reading_status !== 'finished' && !b.lent_to);
    const availablePool = unreadPool.length > 0 ? unreadPool : filtered.filter((b) => !b.lent_to);
    const pool = availablePool.length > 0 ? availablePool : filtered;
    const excludeId = viewMode === 'grid' ? gridPick?.bookId ?? null : inspectedId;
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
      if (!inspectorInView) setDockedPreviewOpen(true);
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
            if (!inspectorInView) setDockedPreviewOpen(true);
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

  const activeShelfObj = shelves.find((s) => s.id === selectedShelfId);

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
  const inspectedMeta = inspectedBook
    ? [
        fileSizeLabel(inspectedBook) ?? (inspectedBook.epub_path ? fileKind(inspectedBook) : NO_FILE_LABEL),
        inspectedBook.source_name
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-4 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            VIRTUAL HOME MIRROR
          </div>
          <h1 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Your{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">shelves.</em>
          </h1>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {filtered.length > 0 && (
            <button
              type="button"
              onClick={handlePullOneForMe}
              disabled={spinning}
              title="Pick a random unread volume off the shelf"
              className="h-9 inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#e2729b]/35 hover:border-[#e2729b] rounded-lg px-3 font-mono-editorial text-[11px] tracking-[0.04em] text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-60"
            >
              <Shuffle size={13} className={spinning ? 'text-[#e2729b] motion-safe:animate-spin' : 'text-[#e2729b]'} />
              {spinning ? 'Picking…' : 'Pull one for me'}
            </button>
          )}
          <div className="h-9 inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5">
            <button
              type="button"
              onClick={() => pickViewMode('grid')}
              aria-pressed={viewMode === 'grid'}
              className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors ${
                viewMode === 'grid'
                  ? 'bg-[#262421] text-[#f4f1ea]'
                  : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              3D Covers
            </button>
            <button
              type="button"
              onClick={() => pickViewMode('spine')}
              aria-pressed={viewMode === 'spine'}
              className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors ${
                viewMode === 'spine'
                  ? 'bg-[#262421] text-[#f4f1ea]'
                  : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              Spine Shelf
            </button>
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="Shelf settings"
            aria-label="Shelf settings"
            className="w-9 h-9 grid place-items-center bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/12 hover:border-[#e2729b]/50 rounded-lg text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors shrink-0"
          >
            <GearSix size={15} className="text-[#e2729b]" />
          </button>
        </div>
      </div>

      {/* Find, filter toggle (mobile), sort (sm+), and batch select */}
      <div className="flex items-center gap-2 mb-3 sm:mb-4 flex-wrap">
        <div className="relative flex-1 basis-full sm:basis-[210px] min-w-0">
          <MagnifyingGlass
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[#968f84] pointer-events-none"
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
            className="w-full h-10 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg pl-9 pr-9 text-[13px] text-[#f4f1ea] placeholder:text-[#968f84] focus:outline-none focus:border-[#e2729b]"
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

        {/* Mobile (< sm) compact Filters (N) toggle keeping books higher above the fold */}
        <button
          type="button"
          onClick={() => setMobileFiltersOpen((v) => !v)}
          aria-expanded={mobileFiltersOpen}
          className={`sm:hidden flex-1 h-10 inline-flex items-center justify-center gap-1.5 px-3 rounded-lg border text-[12.5px] cursor-pointer transition-colors ${
            mobileFiltersOpen || activeFilterCount > 0
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-[#12110f] border-[#f4f1ea]/15 text-[#c9c4ba]'
          }`}
        >
          <SlidersHorizontal size={14} className={activeFilterCount > 0 ? 'text-[#e2729b]' : undefined} />
          {activeFilterCount > 0 ? `Filters (${activeFilterCount})` : 'Filters'}
        </button>

        {/* Desktop/tablet (sm+) inline sort selector */}
        <select
          value={sort}
          onChange={(e) => pickSort(e.target.value as SortId)}
          aria-label="Order of the books"
          className="hidden sm:block h-10 flex-none min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg pl-3 pr-8 text-[12.5px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
        >
          {SORTS.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>

        <button
          type="button"
          disabled={offline}
          title={offline ? 'Batch edits require your home server' : undefined}
          onClick={() => {
            if (!chosen) cancelRoulette();
            setChosen(chosen ? null : new Set());
          }}
          aria-pressed={chosen !== null}
          className={`h-10 flex-1 sm:flex-none px-3.5 rounded-lg border text-[12.5px] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
            chosen
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/15 text-[#c9c4ba]'
          }`}
        >
          {chosen ? 'Done' : 'Select'}
        </button>
      </div>

      {/* Collapsible on < sm (Sort + Status/Series/Tag pills); always visible pill strip on sm+ */}
      <div className={mobileFiltersOpen ? 'block mb-4' : 'hidden sm:block'}>
        <div className="sm:hidden flex items-center gap-2 mb-2.5">
          <select
            value={sort}
            onChange={(e) => pickSort(e.target.value as SortId)}
            aria-label="Order of the books"
            className="h-10 flex-1 min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg pl-3 pr-8 text-[12.5px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
          >
            {SORTS.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={() => {
                pickSort('shelf');
                commitFilters({ ...activeFilters, statusFilter: 'all', chosenFacet: null });
              }}
              className="h-10 px-3 rounded-lg bg-transparent border border-[#f4f1ea]/15 font-mono-editorial text-[11px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer shrink-0"
            >
              Reset
            </button>
          )}
        </div>

        {(books.length > 0 || facets.length > 0 || facet?.kind === 'author') && (
          <div
            role="group"
            aria-label="Filters, series and tags"
            className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap sm:overflow-x-auto no-scrollbar sm:mb-4"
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
                      : 'bg-transparent border-[#f4f1ea]/12 text-[#968f84] hover:text-[#f4f1ea]'
                  }`}
                >
                  {label} <span className="text-[10.5px] opacity-80">{count}</span>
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
                <span className="hidden sm:inline-block w-px h-4 bg-[#f4f1ea]/12 shrink-0 mx-0.5" aria-hidden="true" />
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
                  <span className="font-mono-editorial not-italic text-[11px] text-[#968f84]">{f.count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Mobile-only Room / Bookcase filter bar (md+ uses the pinned left sidebar Home Shelves) */}
      <div
        role="group"
        aria-label="Room shelves"
        className="flex md:hidden items-center gap-3 overflow-x-auto no-scrollbar pb-2 mb-4 border-b border-[#f4f1ea]/10"
      >
        <button
          type="button"
          onClick={() => onSelectShelf('all')}
          aria-pressed={selectedShelfId === 'all'}
          className={`min-h-[40px] inline-flex items-center bg-transparent border-0 border-b-[1.5px] font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer shrink-0 ${
            selectedShelfId === 'all'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#968f84] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          All Rooms ({books.length})
        </button>

        {shelves.map((shelf) => (
          <button
            key={shelf.id}
            type="button"
            onClick={() => onSelectShelf(shelf.id)}
            aria-pressed={selectedShelfId === shelf.id}
            className={`min-h-[40px] inline-flex items-center bg-transparent border-0 border-b-[1.5px] font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer shrink-0 ${
              selectedShelfId === shelf.id
                ? 'text-[#f4f1ea] border-[#e2729b]'
                : 'text-[#968f84] border-transparent hover:text-[#f4f1ea]'
            }`}
          >
            {shelf.name} ({books.filter((b) => b.shelf_id === shelf.id).length})
          </button>
        ))}

        <button
          type="button"
          onClick={() => onSelectShelf('kindle')}
          aria-pressed={selectedShelfId === 'kindle'}
          className={`min-h-[40px] inline-flex items-center bg-transparent border-0 border-b-[1.5px] font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer shrink-0 ${
            selectedShelfId === 'kindle'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#968f84] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          On Kindle ({books.filter(isOnKindle).length})
        </button>

        <button
          type="button"
          disabled={offline}
          title={offline ? 'Available when online' : 'Create a new shelf'}
          onClick={() => setAddingShelf((v) => !v)}
          aria-expanded={addingShelf}
          className="ml-auto min-h-[40px] inline-flex items-center gap-1 bg-transparent border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-md px-2.5 font-mono-editorial text-[10.5px] text-[#968f84] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <Plus size={11} /> New shelf
        </button>
      </div>

      {addingShelf && !offline && (
        <form onSubmit={handleAddShelf} className="flex md:hidden gap-2 mb-4">
          <input
            type="text"
            value={newShelfName}
            onChange={(e) => setNewShelfName(e.target.value)}
            placeholder="e.g. Office · Top Walnut Shelf"
            aria-label="New shelf name"
            maxLength={80}
            autoFocus
            className="flex-1 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          />
          <button
            type="submit"
            disabled={savingShelf || offline}
            className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer disabled:opacity-45"
          >
            Add
          </button>
        </form>
      )}

      {showBootSkeleton ? (
        /* C8: Calm bare lamp-lit walnut bookcase skeleton before initial /api/books settles (no cobwebs or CTA) */
        <div
          aria-busy="true"
          aria-label="Loading your shelves"
          className="bg-gradient-to-b from-[#131210] to-[#191714] border border-[#f4f1ea]/10 rounded-[10px] overflow-hidden"
        >
          <div className="font-mono-editorial text-[10px] tracking-[0.1em] text-[#8c8579] px-4 py-2.5 border-b border-[#f4f1ea]/[0.06]">
            OPENING YOUR SHELVES…
          </div>
          {SKELETON_ROWS.map((row, rowIdx) => (
            <div key={rowIdx} className={rowIdx > 0 ? 'pt-2' : ''}>
              <div
                className={`shelf-tier-row cabinet-${prefs.cabinetStyle} flex items-end gap-[7px] px-5 pt-6 min-h-[214px] overflow-hidden`}
              >
                {row.map((s, idx) => (
                  <span
                    key={idx}
                    aria-hidden="true"
                    className="rounded-t-[3px] bg-[#221e1a]/75 border border-[#f4f1ea]/[0.05] shrink-0 motion-safe:animate-pulse"
                    style={{ width: s.w, height: s.h }}
                  />
                ))}
              </div>
              <div className="walnut-plank" />
              <div className="walnut-plank-shadow" />
            </div>
          ))}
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
            cabinetStyle={prefs.cabinetStyle}
            shelfName={selectedShelfId === 'kindle' ? 'On Kindle' : activeShelfObj?.name}
            offline={offline}
            onSearchDig={onOpenDig}
            onUploadBook={onOpenAddUpload}
            onImportCsv={onOpenAddCsv}
            onShowAllRooms={books.length > 0 ? () => onSelectShelf('all') : undefined}
            onRemoveShelf={removableShelf ? () => onDeleteShelf(removableShelf) : undefined}
          />
        )
      ) : (
        /* Unified Split Workbench at xl+ (>= 1280px), stacked below xl for both 3D Covers and Spine Shelf */
        <div
          className={
            inspectedBook && !chosen
              ? 'grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_320px] xl:items-start gap-5 xl:gap-6'
              : 'min-w-0'
          }
        >
          <div className="min-w-0">
            {viewMode === 'grid' ? (
              /* MODE A: Un-boxed 3D Visible-Spine Cover Grid (shared with Inspection Desk) */
              <div className={`shelf-props-${prefs.propStyle}`}>
                <div className="max-h-[min(50dvh,480px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain border-y border-[#f4f1ea]/10 bg-[#171614] px-2 sm:px-3 pt-5 pb-7 scroll-fade-y">
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 sm:gap-x-5 gap-y-7">
                    {filtered.map((b) => {
                      const { tilt, yaw } = coverPostureFor(b.id);
                      const isLent = Boolean(b.lent_to);
                      const isReading = !isLent && b.reading_status === 'reading';
                      const isFinished = !isLent && b.reading_status === 'finished';
                      const isRibbonMode = prefs.coverStatusStyle === 'ribbon';
                      const coverRibbonTone = isReading ? ribbonToneFor(b) : null;
                      const isSelected = !chosen && b.id === inspectedId;
                      return (
                        <div
                          key={b.id}
                          onClick={() => (chosen ? toggleChosen(b.id) : handleInspectBook(b, 'tick'))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              if (chosen) toggleChosen(b.id);
                              else handleInspectBook(b, 'tick');
                            }
                          }}
                          role="button"
                          tabIndex={0}
                          aria-pressed={chosen ? chosen.has(b.id) : isSelected}
                          className={`relative flex flex-col items-center text-center cursor-pointer group rounded-xl py-2.5 px-1.5 transition-colors ${
                            chosen
                              ? `transition-opacity ${
                                  chosen.has(b.id) ? 'outline outline-2 outline-[#e2729b]' : 'opacity-60'
                                }`
                              : isSelected
                                ? 'bg-[#1e1d1b]/70 ring-1 ring-[#e2729b]/55'
                                : 'hover:bg-[#1e1d1b]/35'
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
                              coverUrl={b.cover_url}
                              spineColor={b.spine_color}
                              spineDark={b.spine_dark}
                              pages={b.pages}
                              size="sm"
                              pose="angled"
                              tilt={chosen ? 0 : tilt}
                              yaw={chosen ? 22 : yaw}
                              decorative
                            />
                            {isRibbonMode && coverRibbonTone && (
                              <svg
                                className="cover-corner-ribbon"
                                viewBox="0 0 10 24"
                                fill="none"
                                aria-hidden="true"
                              >
                                <path
                                  d="M1 0 H9 V23 L5 18.5 L1 23 Z"
                                  fill={coverRibbonTone === 'gold' ? '#d4b47c' : '#e2729b'}
                                />
                              </svg>
                            )}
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
                          <div
                            className={`font-serif-editorial italic text-[14.5px] leading-tight transition-colors ${
                              isSelected ? 'text-[#f4f1ea]' : 'text-[#f4f1ea] group-hover:text-[#e2729b]'
                            }`}
                          >
                            {b.title}
                          </div>
                          <div className="font-mono-editorial text-[9.5px] text-[#968f84] mt-1 tracking-[0.06em] uppercase">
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
                          {b.series && <div className="text-[11px] text-[#968f84] mt-0.5">{seriesLabel(b)}</div>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : (
              /* MODE B: Living Multi-Tier Wrapping Spine Bookcase with Room Bays, Silk Ribbons, Ghost Lending & Opt-in Decor */
              <div
                className={`shelf-props-${prefs.propStyle} bg-gradient-to-b from-[#131210] to-[#191714] border border-[#f4f1ea]/10 rounded-[10px] overflow-hidden`}
              >
                <div className="flex justify-between items-center font-mono-editorial text-[10px] tracking-[0.1em] text-[#8c8579] px-4 py-2.5 border-b border-[#f4f1ea]/[0.06] gap-2">
                  <span className="truncate">
                    {chosen
                      ? 'TAP SPINES TO SELECT'
                      : offline
                        ? 'TAP A SPINE TO INSPECT · OFFLINE SAVED COPY'
                        : `TAP A SPINE TO PULL${inShelfOrder ? ' · DRAG TO REARRANGE' : ''}`}
                  </span>
                </div>

                <div
                  ref={setBookcaseEl}
                  className="max-h-[min(50dvh,480px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain pb-2"
                >
                  <ShelfDragLayer
                    bookcase={bookcaseEl}
                    books={filtered}
                    pulledId={inspectedId}
                    onPlaceBook={onPlaceBook}
                  >
                    {shelfBays.map((bay, bayIndex) => (
                      <div key={bay.id} className={bayIndex > 0 ? 'border-t border-[#f4f1ea]/[0.06]' : ''}>
                        {/* Room Bay Engraved Brass Plaque */}
                        <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1.5">
                          <span className="brass-plaque">
                            <span className="brass-plaque-dot" style={{ backgroundColor: bay.color }} />
                            {bay.label}
                          </span>
                          <span className="font-mono-editorial text-[9.5px] tracking-[0.08em] text-[#8c8579] uppercase truncate">
                            {bay.books.length} {bay.books.length === 1 ? 'VOLUME' : 'VOLUMES'}
                            {bay.readingCount > 0 ? ` · ${bay.readingCount} READING` : ''}
                            {bay.lentCount > 0 ? ` · ${bay.lentCount} LENT OUT` : ''}
                          </span>
                        </div>

                        {bay.rows.map((tier, rowIndex) => {
                          const isLastRow = rowIndex === bay.rows.length - 1;
                          const showPostcard =
                            decorEnabled && bayIndex % 2 === 0 && isLastRow && tier.remainingWidth >= 158;
                          const showPlant =
                            decorEnabled && bayIndex % 2 === 0 && isLastRow && tier.remainingWidth >= 96;
                          const showCandle =
                            decorEnabled && bayIndex % 2 === 1 && isLastRow && tier.remainingWidth >= 122;
                          return (
                            <div key={`${bay.id}-${rowIndex}`} data-shelf-tier="" className={rowIndex > 0 ? 'pt-2' : ''}>
                              <div
                                className={`shelf-tier-row cabinet-${prefs.cabinetStyle} flex items-end gap-[7px] px-5 pt-6 min-h-[214px]`}
                              >
                                {tier.slots.map(({ book: b, bh, tilt, marginLeft }, idx) => {
                                  const isPulled = !chosen && b.id === inspectedId;
                                  const prevSlot = idx > 0 ? tier.slots[idx - 1] : null;
                                  const effectiveMargin = chosen
                                    ? 0
                                    : isPulled && !b.lent_to
                                      ? Math.max(marginLeft, marginForSpine(prevSlot, { bh, tilt: 0 }))
                                      : marginLeft;
                                  return (
                                    <ShelfSpine
                                      key={b.id}
                                      book={b}
                                      pulled={isPulled}
                                      tilt={tilt}
                                      marginLeft={effectiveMargin}
                                      chosen={chosen?.has(b.id)}
                                      fixed={Boolean(chosen) || !inShelfOrder || offline}
                                      ribbonTone={ribbonToneFor(b)}
                                      rouletteLit={rouletteId === b.id}
                                      onClick={() => {
                                        if (chosen) toggleChosen(b.id);
                                        else handleInspectBook(b, 'slide');
                                      }}
                                    />
                                  );
                                })}
                                {tier.usedBookend && <BrassBookend />}
                                {showPostcard && <LeaningPostcard />}
                                {showPlant && <TrailingPlant idSuffix={`${bay.id}-${rowIndex}`} />}
                                {showCandle && <CandleSideStack idSuffix={`${bay.id}-${rowIndex}`} />}
                              </div>
                              <div className="walnut-plank" />
                              <div className="walnut-plank-shadow" />
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </ShelfDragLayer>
                </div>
              </div>
            )}
          </div>

          {/* Unified Book Inspection Desk (sticky 320px right column on xl+, stacked below xl) */}
          {inspectedBook && !chosen && (
            <aside
              ref={setInspectorEl}
              aria-label="Selected book inspection desk"
              className="xl:sticky xl:top-6 grid grid-cols-1 sm:grid-cols-[148px_minmax(0,1fr)] xl:grid-cols-1 gap-5 sm:gap-7 xl:gap-4 items-center xl:items-stretch py-5 px-2 sm:px-4 xl:px-0 xl:pl-6 xl:py-1 border-y xl:border-y-0 xl:border-l border-[#f4f1ea]/10 text-center sm:text-left"
            >
              <div className="flex justify-center">
                <Book3D
                  title={inspectedBook.title}
                  coverUrl={inspectedBook.cover_url}
                  spineColor={inspectedBook.spine_color}
                  spineDark={inspectedBook.spine_dark}
                  pages={inspectedBook.pages}
                  size="sm"
                  pose="angled"
                  decorative
                  ariaLabel={`Open ${inspectedBook.title} in Journal`}
                  onClick={() => onOpenJournalWith(inspectedBook)}
                />
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="font-mono-editorial text-[10.5px] tracking-[0.14em] text-[#e2729b] uppercase">
                  {(inspectedBook.shelf_name || 'Unassigned').toUpperCase()} · SLOT #{inspectedBook.slot_index + 1}
                </div>
                <h2 className="font-serif-editorial italic font-normal text-[24px] xl:text-[22px] leading-tight text-[#f4f1ea] m-0 break-words">
                  {inspectedBook.title}
                </h2>
                <div className="text-[13px] text-[#968f84]">
                  {inspectedBook.author ? (
                    <button
                      type="button"
                      onClick={() => toggleFacet({ kind: 'author', value: inspectedBook.author })}
                      title={`Show all books by ${inspectedBook.author}`}
                      className="bg-transparent border-0 p-0 text-[13px] text-[#968f84] hover:text-[#e2729b] cursor-pointer transition-colors"
                    >
                      {inspectedBook.author}
                    </button>
                  ) : null}
                  {inspectedBook.year ? ` · ${inspectedBook.year}` : ''}
                </div>

                {(inspectedBook.series || inspectedBook.tags) && (
                  <div className="flex items-center justify-center sm:justify-start gap-1.5 flex-wrap">
                    {inspectedBook.series && (
                      <button
                        type="button"
                        onClick={() => toggleFacet({ kind: 'series', value: inspectedBook.series })}
                        title="Show this series"
                        className="bg-transparent border border-[#f4f1ea]/12 hover:border-[#e2729b] rounded-full px-2.5 py-1 font-serif-editorial italic text-[12px] text-[#c9c4ba] cursor-pointer"
                      >
                        {seriesLabel(inspectedBook)}
                      </button>
                    )}
                    {tagsOf(inspectedBook).map((tag) => (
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

                {inspectedBook.marginalia.trim() && (
                  <p className="font-serif-editorial italic text-[13.5px] leading-[1.45] text-[#c9c4ba] line-clamp-2 my-1">
                    “{inspectedBook.marginalia.trim()}”
                  </p>
                )}

                {inspectedMeta && (
                  <div className="font-mono-editorial text-[10.5px] tracking-[0.1em] text-[#8c8579] uppercase mb-1.5">
                    {inspectedMeta}
                  </div>
                )}

                <div className="flex items-center justify-center sm:justify-start gap-x-4 gap-y-2 flex-wrap mb-2.5">
                  {incoming ? (
                    <DownloadBar job={incoming} className="min-w-[130px] text-left" />
                  ) : (
                    <button
                      type="button"
                      disabled={offline || sendingId === inspectedBook.id}
                      title={offline ? 'Available when online' : undefined}
                      onClick={() =>
                        inspectedBook.epub_path ? onSendKindle(inspectedBook) : onFindBook(inspectedBook)
                      }
                      className={`bg-transparent border-0 border-b-[1.5px] pb-0.5 text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                        inspectedBook.epub_path && isOnKindle(inspectedBook)
                          ? 'text-[#86efac] border-[#86efac] hover:text-[#bbf7d0]'
                          : 'text-[#f4f1ea] border-[#e2729b] hover:text-[#e2729b]'
                      }`}
                    >
                      {sendingId === inspectedBook.id
                        ? 'Sending…'
                        : !inspectedBook.epub_path
                          ? 'Find this book →'
                          : isOnKindle(inspectedBook)
                            ? 'Send to Kindle again →'
                            : `Send ${fileKind(inspectedBook)} to Kindle →`}
                    </button>
                  )}

                  {inspectedBook.epub_path &&
                    (fileKind(inspectedBook) === 'PDF' ? (
                      offline ? (
                        <button
                          type="button"
                          disabled
                          title="Available when online"
                          className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#968f84] opacity-45 cursor-not-allowed"
                        >
                          Open PDF
                        </button>
                      ) : (
                        <a
                          href={api.fileUrl(inspectedBook.id, true)}
                          target="_blank"
                          rel="noreferrer"
                          className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] no-underline transition-colors"
                        >
                          Open PDF
                        </a>
                      )
                    ) : (
                      <button
                        type="button"
                        disabled={offline}
                        title={offline ? 'Reading requires your home server' : undefined}
                        onClick={() => onPreviewBook(inspectedBook)}
                        className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                      >
                        Read
                      </button>
                    ))}

                  <button
                    type="button"
                    onClick={() => onEditBook(inspectedBook)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-0.5 text-[12.5px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                  >
                    Edit details
                  </button>

                  <button
                    type="button"
                    onClick={() => onOpenJournalWith(inspectedBook)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#e2729b] pb-0.5 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                  >
                    Open in Journal →
                  </button>
                </div>

                {/* Shared Reading Status & Physical Lending Controls */}
                <div className="mb-2.5 flex justify-center sm:justify-start">
                  <BookDeskControls
                    book={inspectedBook}
                    onQuickUpdateBook={onQuickUpdateBook}
                    offline={offline}
                    compact
                  />
                </div>

                {/* Physical Shelf Position & Remove Controls */}
                <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap pt-2.5 border-t border-[#f4f1ea]/10">
                  <select
                    value={inspectedBook.shelf_id || ''}
                    onChange={(e) => onMoveBookShelf(inspectedBook, e.target.value)}
                    disabled={offline}
                    title={offline ? 'Available when online' : undefined}
                    aria-label="Move book to room shelf"
                    className="max-w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-md pl-2.5 pr-8 py-1.5 font-mono-editorial text-[11px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b] disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {shelves.map((s) => (
                      <option key={s.id} value={s.id}>
                        Move to: {s.name}
                      </option>
                    ))}
                  </select>

                  {inShelfOrder && (
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canMoveLeft}
                        onClick={() => onReorderBook(inspectedBook, -1)}
                        title={
                          offline
                            ? 'Available when online'
                            : shelfPos <= 0
                              ? 'Already first on this shelf'
                              : 'Shift left on physical shelf'
                        }
                        className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1.5 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
                      >
                        <ArrowLeft size={11} /> Left
                      </button>
                      <button
                        type="button"
                        disabled={!canMoveRight}
                        onClick={() => onReorderBook(inspectedBook, 1)}
                        title={
                          offline
                            ? 'Available when online'
                            : shelfPos >= shelfPeers.length - 1
                              ? 'Already last on this shelf'
                              : 'Shift right on physical shelf'
                        }
                        className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1.5 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
                      >
                        Right <ArrowRight size={11} />
                      </button>
                    </div>
                  )}

                  {/* Remove from the library: armed two-tap via useArmedConfirm */}
                  <button
                    ref={removeBtnRef}
                    type="button"
                    onClick={() => handleRemoveBook(inspectedBook)}
                    disabled={removing || offline}
                    title={
                      offline
                        ? 'Available when online'
                        : inspectedBook.epub_path
                          ? 'Remove this book and its stored file from Folio'
                          : 'Remove this book from Folio'
                    }
                    className={`inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border rounded-md px-2 py-1.5 font-mono-editorial text-[10.5px] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                      confirmRemove ? 'border-[#f87171] text-[#f87171]' : 'border-[#f4f1ea]/10 text-[#c9c4ba]'
                    }`}
                  >
                    <Trash size={11} />
                    {removing ? 'Removing…' : confirmRemove ? 'Tap again to remove' : 'Remove'}
                  </button>
                </div>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Subtle docked preview / jump-to-inspector affordance on < xl when pulling a spine or tapping a cover */}
      {inspectedBook && !chosen && dockedPreviewOpen && !inspectorInView && (
        <div
          role="region"
          aria-label="Selected volume quick jump"
          className="library-jump-bar xl:hidden fixed z-[34] left-3 right-3 md:left-[calc(204px+2rem)] md:right-8 md:max-w-[560px] md:mx-auto bottom-[calc(70px+env(safe-area-inset-bottom,0px))] md:bottom-5 bg-[#1e1d1b]/95 backdrop-blur-md border border-[#f4f1ea]/15 rounded-xl shadow-2xl px-3 py-2 flex items-center gap-2.5"
        >
          <span
            aria-hidden="true"
            className="w-1.5 h-8 rounded-[2px] shrink-0"
            style={{ backgroundColor: inspectedBook.spine_color || '#7d1d1c' }}
          />
          <div className="min-w-0 flex-1">
            <div className="font-serif-editorial italic text-[14px] leading-tight text-[#f4f1ea] truncate">
              {inspectedBook.title}
            </div>
            <div className="font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#968f84] truncate mt-0.5">
              {[inspectedBook.author, inspectedBook.shelf_name].filter(Boolean).join(' · ')}
            </div>
          </div>
          <button
            type="button"
            onClick={jumpToInspector}
            className="inline-flex items-center gap-1 min-h-[36px] px-3 rounded-lg bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] font-mono-editorial text-[10.5px] tracking-[0.06em] uppercase border-0 cursor-pointer shrink-0 transition-colors"
          >
            Inspect <ArrowDown size={11} />
          </button>
          <button
            type="button"
            onClick={() => setDockedPreviewOpen(false)}
            aria-label="Dismiss selected volume bar"
            className="w-9 h-9 grid place-items-center rounded-lg bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer shrink-0"
          >
            <X size={14} />
          </button>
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
      {rouletteOpen && gridPick && pickedBook && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) cancelRoulette();
          }}
        >
          <div
            ref={rouletteRef}
            role="dialog"
            aria-modal="true"
            aria-label="Pull one for me"
            tabIndex={-1}
            className="relative w-full max-w-[380px] bg-[#171614] border border-[#f4f1ea]/15 rounded-2xl p-6 text-center shadow-2xl overflow-hidden focus:outline-none"
          >
            <button
              type="button"
              onClick={cancelRoulette}
              aria-label="Close"
              className="absolute right-2 top-2 w-11 h-11 sm:w-9 sm:h-9 grid place-items-center rounded-lg bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] hover:bg-[#1e1d1b] cursor-pointer transition-colors"
            >
              <X size={17} />
            </button>

            <div className="font-mono-editorial text-[10px] tracking-[0.16em] uppercase text-[#e2729b] mb-4">
              {gridPick.settled ? 'PULLED FROM YOUR SHELVES' : 'SHUFFLING YOUR SHELVES…'}
            </div>

            <div
              key={`${pickedBook.id}-${gridPick.step}`}
              className={`flex flex-col items-center ${gridPick.settled ? 'roulette-card-land' : 'roulette-card-swap'}`}
            >
              <div
                className="relative py-2"
                style={
                  gridPick.settled
                    ? { filter: 'drop-shadow(0 0 26px rgba(226, 114, 155, 0.28))' }
                    : undefined
                }
              >
                <Book3D
                  title={pickedBook.title}
                  coverUrl={pickedBook.cover_url}
                  spineColor={pickedBook.spine_color}
                  spineDark={pickedBook.spine_dark}
                  pages={pickedBook.pages}
                  size="md"
                  pose="angled"
                  decorative
                  ariaLabel={gridPick.settled ? `Open ${pickedBook.title} in Journal` : undefined}
                  interactive={gridPick.settled}
                  onClick={
                    gridPick.settled
                      ? () => {
                          cancelRoulette();
                          onOpenJournalWith(pickedBook);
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
              {gridPick.settled && pickedBook.marginalia && (
                <p className="font-serif-editorial italic text-[13.5px] text-[#c9c4ba] mt-3 mb-0 line-clamp-2 px-2">
                  “{pickedBook.marginalia}”
                </p>
              )}
            </div>

            <div className="mt-5 pt-4 border-t border-[#f4f1ea]/10 flex items-center justify-center gap-2.5 flex-wrap min-h-[44px]">
              {gridPick.settled ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      cancelRoulette();
                      onOpenJournalWith(pickedBook);
                    }}
                    className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors"
                  >
                    Open in Journal →
                  </button>
                  {pickedBook.epub_path && fileKind(pickedBook) === 'EPUB' && (
                    <button
                      type="button"
                      disabled={offline}
                      title={offline ? 'Reading requires your home server' : undefined}
                      onClick={() => {
                        cancelRoulette();
                        onPreviewBook(pickedBook);
                      }}
                      className="bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12.5px] px-3.5 py-2 rounded-lg cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      Read now
                    </button>
                  )}
                  {filtered.length > 1 && (
                    <button
                      type="button"
                      onClick={handlePullOneForMe}
                      className="inline-flex items-center gap-1.5 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 text-[#c9c4ba] hover:text-[#f4f1ea] font-mono-editorial text-[11px] px-3 py-2 rounded-lg cursor-pointer transition-colors"
                    >
                      <Shuffle size={12} className="text-[#e2729b]" />
                      Pull another
                    </button>
                  )}
                </>
              ) : (
                <span className="font-mono-editorial text-[10.5px] tracking-[0.08em] text-[#8c8579]">
                  Finding something good…
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Shelf & Display Settings Sheet */}
      {settingsOpen && (
        <ShelfSettingsSheet
          prefs={prefs}
          onUpdate={updatePrefs}
          onReset={resetPrefs}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </section>
  );
};
