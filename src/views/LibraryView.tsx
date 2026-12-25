import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, GearSix, HandArrowDown, MagnifyingGlass, Plant, Plus, Shuffle, Trash, X } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D, getBook3DDimensions } from '../components/Book3D';
import { EmptyShelfScene } from '../components/EmptyShelfScene';
import { BrassBookend, CandleSideStack, LeaningPostcard, TrailingPlant } from '../components/ShelfDecor';
import { ShelfDragLayer, ShelfSpine } from '../components/ShelfDragLayer';
import { ShelfSettingsSheet } from '../components/ShelfSettingsSheet';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle, todayIso } from '../format';
import { playShelfSlide, playShelfTick } from '../foley';
import { BatchBar } from '../components/BatchBar';
import { DownloadBar } from '../components/DownloadBar';
import { SORTS, facetsOf, matchesFacet, matchesStatusFilter, sameWords, searchBooks, seriesLabel, sortBooks, tagsOf } from '../libraryList';
import type { Facet, SortId, StatusFilter } from '../libraryList';
import { useShelfPrefs } from '../shelfPrefs';
import type { DropTarget } from '../shelfOrder';
import type { Book, QueueJob, ReadingStatus, Shelf } from '../types';

const SORT_KEY = 'folio-library-sort';

/** The order chosen last time on this device. */
function storedSort(): SortId {
  try {
    const saved = window.localStorage.getItem(SORT_KEY);
    return SORTS.find(({ id }) => id === saved)?.id ?? 'shelf';
  } catch {
    return 'shelf';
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

/** Subtle cover posture for the 3D Covers grid so volumes feel hand-placed rather than cloned. */
function coverPostureFor(id: string): { tilt: number; yaw: number } {
  const tilt = Number(((bookUnit(id, 31) - 0.5) * 3.2).toFixed(2)); // -1.6° .. +1.6°
  const yaw = Number((18 + bookUnit(id, 79) * 8.5).toFixed(1)); // 18° .. 26.5°
  return { tilt, yaw };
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
  sendingId
}) => {
  const [viewMode, setViewMode] = useState<'grid' | 'spine'>('spine');
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [savingShelf, setSavingShelf] = useState(false);
  // The bookcase comes and goes (empty shelf, 3D Covers mode), so it is tracked
  // as state: the measuring below restarts whenever a new one is mounted.
  const [bookcaseEl, setBookcaseEl] = useState<HTMLDivElement | null>(null);
  const [shelfWidth, setShelfWidth] = useState(520);
  // Removing a book asks once more before it happens.
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortId>(storedSort);
  const [chosenFacet, setFacet] = useState<Facet | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  // The ids of the books chosen to be handled together; null while nobody is choosing.
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const { prefs, updatePrefs, resetPrefs } = useShelfPrefs();
  const decorEnabled = prefs.decorEnabled;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rouletteId, setRouletteId] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [gridPick, setGridPick] = useState<{ bookId: string; settled: boolean; step: number } | null>(null);
  const rouletteTimers = useRef<number[]>([]);
  // Inline lending form on the pulled inspector
  const [lendingOpen, setLendingOpen] = useState(false);
  const [borrowerName, setBorrowerName] = useState('');
  const [savingQuick, setSavingQuick] = useState(false);

  const toggleDecor = () => updatePrefs({ decorEnabled: !decorEnabled });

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
    if (gridPick && !pickedBook) cancelRoulette();
  }, [gridPick, pickedBook, cancelRoulette]);

  useEffect(() => {
    if (!gridPick || !pickedBook) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelRoulette();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [gridPick, pickedBook, cancelRoulette]);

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

  const pulledBook =
    (activeBook && filtered.find((b) => b.id === activeBook.id)) || filtered[0] || null;
  const pulledId = pulledBook?.id ?? null;
  const incoming = pulledBook && jobFor(pulledBook);

  // The "are you sure" and inline lend box belong to one book; pulling another one cancels them.
  useEffect(() => {
    setConfirmRemoveId(null);
    setLendingOpen(false);
    setBorrowerName('');
  }, [pulledId]);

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
          color: '#8f887d',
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
    const excludeId = viewMode === 'grid' ? gridPick?.bookId ?? null : pulledId;
    const candidates = pool.length > 1 && excludeId ? pool.filter((b) => b.id !== excludeId) : pool;
    const winner = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
    if (!winner) return;

    for (const t of rouletteTimers.current) window.clearTimeout(t);
    rouletteTimers.current = [];

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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
        el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        if (isLast) {
          // Hold the lit landing beat on the winning spine, then pull it forward while glowing.
          const pullTimer = window.setTimeout(() => {
            playShelfSlide();
            onSelectBook(winner);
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
    if (savingQuick || book.reading_status === status) return;
    setSavingQuick(true);
    try {
      const patch: Partial<Book> = {
        reading_status: status,
        finished_at: status === 'finished' ? book.finished_at || todayIso() : ''
      };
      if (status === 'finished') patch.reading_progress = 100;
      await onQuickUpdateBook(book, patch);
    } finally {
      setSavingQuick(false);
    }
  };

  const handleConfirmLend = async (e: React.FormEvent, book: Book) => {
    e.preventDefault();
    const who = borrowerName.trim();
    if (!who || savingQuick) return;
    setSavingQuick(true);
    try {
      await onQuickUpdateBook(book, { lent_to: who, lent_at: todayIso() });
      setLendingOpen(false);
      setBorrowerName('');
    } finally {
      setSavingQuick(false);
    }
  };

  const handleMarkReturned = async (book: Book) => {
    if (savingQuick) return;
    setSavingQuick(true);
    try {
      await onQuickUpdateBook(book, { lent_to: '', lent_at: '' });
    } finally {
      setSavingQuick(false);
    }
  };

  const activeShelfObj = shelves.find((s) => s.id === selectedShelfId);

  // An empty shelf can be taken down, as long as it is not the only one.
  const removableShelf = activeShelfObj && !narrowed && filtered.length === 0 && shelves.length > 1 ? activeShelfObj : null;

  const handleAddShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newShelfName.trim();
    if (!name || savingShelf) return;
    setSavingShelf(true);
    const created = await onCreateShelf(name, name.split('·')[0].trim() || name);
    setSavingShelf(false);
    if (!created) return;
    setNewShelfName('');
    setAddingShelf(false);
  };

  const handleRemoveBook = async (book: Book) => {
    if (removing) return;
    if (confirmRemoveId !== book.id) {
      setConfirmRemoveId(book.id);
      return;
    }
    setRemoving(true);
    await onDeleteBook(book);
    setRemoving(false);
    setConfirmRemoveId(null);
  };

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-4 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            VIRTUAL HOME MIRROR
          </div>
          <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Your{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">shelves.</em>
          </h2>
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
              <Shuffle size={13} className={spinning ? 'text-[#e2729b] animate-spin' : 'text-[#e2729b]'} />
              {spinning ? 'Picking…' : 'Pull one for me'}
            </button>
          )}
          <div className="h-9 inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-pressed={viewMode === 'grid'}
              className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors ${
                viewMode === 'grid'
                  ? 'bg-[#262421] text-[#f4f1ea]'
                  : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
              }`}
            >
              3D Covers
            </button>
            <button
              type="button"
              onClick={() => setViewMode('spine')}
              aria-pressed={viewMode === 'spine'}
              className={`h-full inline-flex items-center font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 rounded-md border-0 cursor-pointer transition-colors ${
                viewMode === 'spine'
                  ? 'bg-[#262421] text-[#f4f1ea]'
                  : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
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

      {/* Find and order */}
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <div className="relative flex-1 basis-full sm:basis-[210px] min-w-0">
          <MagnifyingGlass
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[#8f887d] pointer-events-none"
          />
          <input
            type="text"
            role="searchbox"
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
            className="w-full h-10 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg pl-9 pr-9 text-[13px] text-[#f4f1ea] placeholder:text-[#8f887d] focus:outline-none focus:border-[#e2729b]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear the search"
              className="absolute right-0 top-0 w-10 h-10 grid place-items-center bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
            >
              <X size={13} />
            </button>
          )}
        </div>
        <select
          value={sort}
          onChange={(e) => pickSort(e.target.value as SortId)}
          aria-label="Order of the books"
          className="h-10 flex-1 sm:flex-none min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 text-[12.5px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
        >
          {SORTS.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => {
            if (!chosen) cancelRoulette();
            setChosen(chosen ? null : new Set());
          }}
          aria-pressed={chosen !== null}
          className={`h-10 px-3.5 rounded-lg border text-[12.5px] cursor-pointer transition-colors ${
            chosen
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/15 text-[#c9c4ba]'
          }`}
        >
          {chosen ? 'Done' : 'Select'}
        </button>
      </div>

      {(books.length > 0 || facets.length > 0 || facet?.kind === 'author') && (
        <div role="group" aria-label="Filters, series and tags" className="flex items-center gap-1.5 overflow-x-auto no-scrollbar mb-4">
          {(['reading', 'unread', 'finished', 'lent'] as const).map((st) => {
            const count = statusCounts[st];
            if (count === 0 && statusFilter !== st) return null;
            const on = statusFilter === st;
            const label = st === 'reading' ? 'Reading' : st === 'unread' ? 'Unread' : st === 'finished' ? 'Finished' : 'Lent';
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
              <span className="font-mono-editorial text-[10px] uppercase tracking-[0.06em] text-[#e2729b]">Author</span>
              {facet.value}
              <X size={11} />
            </button>
          )}
          {facets.length > 0 && (statusCounts.reading > 0 || statusCounts.unread > 0 || statusCounts.finished > 0 || statusCounts.lent > 0) && (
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
                {f.value} <span className="font-mono-editorial not-italic text-[11px] text-[#8f887d]">{f.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Room / Bookcase filter bar */}
      <div className="flex items-center gap-4 overflow-x-auto no-scrollbar pb-3.5 mb-5 border-b border-[#f4f1ea]/10">
        <button
          type="button"
          onClick={() => onSelectShelf('all')}
          className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
            selectedShelfId === 'all'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          All Rooms ({books.length})
        </button>

        {shelves.map((shelf) => (
          <button
            key={shelf.id}
            type="button"
            onClick={() => onSelectShelf(shelf.id)}
            className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
              selectedShelfId === shelf.id
                ? 'text-[#f4f1ea] border-[#e2729b]'
                : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
            }`}
          >
            {shelf.name} ({books.filter((b) => b.shelf_id === shelf.id).length})
          </button>
        ))}

        <button
          type="button"
          onClick={() => onSelectShelf('kindle')}
          className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[11px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
            selectedShelfId === 'kindle'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          On Kindle ({books.filter(isOnKindle).length})
        </button>

        <button
          type="button"
          onClick={() => setAddingShelf((v) => !v)}
          aria-expanded={addingShelf}
          className="ml-auto inline-flex items-center gap-1 bg-transparent border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-md px-2 py-1 font-mono-editorial text-[10.5px] text-[#8f887d] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer shrink-0"
        >
          <Plus size={11} /> New shelf
        </button>
      </div>

      {addingShelf && (
        <form onSubmit={handleAddShelf} className="flex gap-2 mb-5">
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
            disabled={savingShelf}
            className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer"
          >
            Add
          </button>
        </form>
      )}

      {filtered.length === 0 ? (
        narrowed ? (
          <div className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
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
                onClick={() => {
                  setQuery('');
                  setFacet(null);
                  setStatusFilter('all');
                }}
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
            onSearchDig={onOpenDig}
            onUploadBook={onOpenAddUpload}
            onImportCsv={onOpenAddCsv}
            onShowAllRooms={books.length > 0 ? () => onSelectShelf('all') : undefined}
            onRemoveShelf={removableShelf ? () => onDeleteShelf(removableShelf) : undefined}
          />
        )
      ) : viewMode === 'grid' ? (
        /* MODE A: Living 3D Visible-Spine Cover Grid (bounded scroll container) */
        <div className="max-h-[min(64dvh,660px)] overflow-y-auto overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 pt-5 pb-6">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7">
            {filtered.map((b) => {
              const { tilt, yaw } = coverPostureFor(b.id);
              const isLent = Boolean(b.lent_to);
              const isReading = !isLent && b.reading_status === 'reading';
              const isFinished = !isLent && b.reading_status === 'finished';
              const isRibbonMode = prefs.coverStatusStyle === 'ribbon';
              const coverRibbonTone = isReading ? ribbonToneFor(b) : null;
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
                    chosen ? `py-3 transition-opacity ${chosen.has(b.id) ? 'outline outline-2 outline-[#e2729b]' : 'opacity-60'}` : ''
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
                  <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] group-hover:text-[#e2729b] transition-colors">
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
        /* MODE B: Living Multi-Tier Wrapping Spine Bookcase with Room Bays, Silk Ribbons, Ghost Lending & Opt-in Decor */
        <div className="flex flex-col gap-5">
          <div className={`shelf-props-${prefs.propStyle} bg-gradient-to-b from-[#131210] to-[#191714] border border-[#f4f1ea]/10 rounded-[10px] overflow-hidden`}>
            <div className="flex justify-between items-center font-mono-editorial text-[10px] tracking-[0.1em] text-[#6f6a62] px-4 py-2.5 border-b border-[#f4f1ea]/[0.06] gap-2">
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

            <div ref={setBookcaseEl} className="max-h-[min(62dvh,580px)] overflow-y-auto overscroll-contain">
              <ShelfDragLayer bookcase={bookcaseEl} books={filtered} pulledId={pulledId} onPlaceBook={onPlaceBook}>
                {shelfBays.map((bay, bayIndex) => (
                  <div key={bay.id} className={bayIndex > 0 ? 'border-t border-[#f4f1ea]/[0.06]' : ''}>
                    {/* Room Bay Engraved Brass Plaque */}
                    <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1.5">
                      <span className="brass-plaque">
                        <span className="brass-plaque-dot" style={{ backgroundColor: bay.color }} />
                        {bay.label}
                      </span>
                      <span className="font-mono-editorial text-[9.5px] tracking-[0.08em] text-[#6f6a62] uppercase truncate">
                        {bay.books.length} {bay.books.length === 1 ? 'VOLUME' : 'VOLUMES'}
                        {bay.readingCount > 0 ? ` · ${bay.readingCount} READING` : ''}
                        {bay.lentCount > 0 ? ` · ${bay.lentCount} LENT OUT` : ''}
                      </span>
                    </div>

                    {bay.rows.map((tier, rowIndex) => {
                      const showPostcard =
                        decorEnabled && bayIndex % 2 === 0 && rowIndex === 0 && tier.remainingWidth >= 158;
                      const showPlant =
                        decorEnabled && bayIndex % 2 === 0 && rowIndex === 0 && tier.remainingWidth >= 96;
                      const showCandle =
                        decorEnabled && bayIndex % 2 === 1 && rowIndex === 0 && tier.remainingWidth >= 122;
                      return (
                        <div key={`${bay.id}-${rowIndex}`} data-shelf-tier="" className={rowIndex > 0 ? 'pt-2' : ''}>
                          <div className={`shelf-tier-row cabinet-${prefs.cabinetStyle} flex items-end gap-[7px] px-5 pt-6 min-h-[214px]`}>
                            {tier.slots.map(({ book: b, bh, tilt, marginLeft }, idx) => {
                              const isPulled = !chosen && b.id === pulledId;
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
                                  fixed={Boolean(chosen) || !inShelfOrder}
                                  ribbonTone={ribbonToneFor(b)}
                                  rouletteLit={rouletteId === b.id}
                                  onClick={() => {
                                    if (chosen) toggleChosen(b.id);
                                    else {
                                      if (b.id !== pulledId) playShelfSlide();
                                      onSelectBook(b);
                                    }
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

          {/* Pulled-from-Shelf Focal 3D Inspector */}
          {pulledBook && !chosen && (
            <div className="grid grid-cols-1 sm:grid-cols-[148px_minmax(0,1fr)] gap-5 sm:gap-7 items-center py-5 px-2 sm:px-4 border-y border-[#f4f1ea]/10 text-center sm:text-left">
              <div className="flex justify-center">
                <Book3D
                  title={pulledBook.title}
                  coverUrl={pulledBook.cover_url}
                  spineColor={pulledBook.spine_color}
                  spineDark={pulledBook.spine_dark}
                  pages={pulledBook.pages}
                  size="sm"
                  pose="angled"
                  onClick={() => onOpenJournalWith(pulledBook)}
                />
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="font-mono-editorial text-[11px] tracking-[0.14em] text-[#e2729b] uppercase">
                  {(pulledBook.shelf_name || 'Unassigned').toUpperCase()} · SLOT #{pulledBook.slot_index + 1}
                </div>
                <h3 className="font-serif-editorial italic font-normal text-[25px] leading-tight text-[#f4f1ea] m-0">
                  {pulledBook.title}
                </h3>
                <div className="text-[13px] text-[#8f887d]">
                  {pulledBook.author ? (
                    <button
                      type="button"
                      onClick={() => toggleFacet({ kind: 'author', value: pulledBook.author })}
                      title={`Show all books by ${pulledBook.author}`}
                      className="bg-transparent border-0 p-0 text-[13px] text-[#8f887d] hover:text-[#e2729b] cursor-pointer transition-colors"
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
                <div className="font-mono-editorial text-[10.5px] tracking-[0.1em] text-[#6f6a62] uppercase mb-2">
                  {fileSizeLabel(pulledBook) ?? (pulledBook.epub_path ? fileKind(pulledBook) : NO_FILE_LABEL)}{' '}
                  · {pulledBook.source_name}
                </div>

                <div className="flex items-center justify-center sm:justify-start gap-4 flex-wrap mb-3">
                  {incoming ? (
                    <DownloadBar job={incoming} className="min-w-[130px] text-left" />
                  ) : (
                    <button
                      type="button"
                      disabled={sendingId === pulledBook.id}
                      onClick={() => (pulledBook.epub_path ? onSendKindle(pulledBook) : onFindBook(pulledBook))}
                      className="bg-transparent border-0 border-b-[1.5px] border-[#e2729b] pb-0.5 text-[12.5px] font-medium text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer"
                    >
                      {sendingId === pulledBook.id
                        ? 'Sending…'
                        : pulledBook.epub_path
                          ? `Send ${fileKind(pulledBook)} to Kindle →`
                          : 'Find this book →'}
                    </button>
                  )}
                  {pulledBook.epub_path &&
                    (fileKind(pulledBook) === 'PDF' ? (
                      <a
                        href={api.fileUrl(pulledBook.id, true)}
                        target="_blank"
                        rel="noreferrer"
                        className="border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] no-underline"
                      >
                        Open PDF
                      </a>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onPreviewBook(pulledBook)}
                        className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                      >
                        Read
                      </button>
                    ))}
                  <button
                    type="button"
                    onClick={() => onEditBook(pulledBook)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                  >
                    Edit details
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
                          disabled={savingQuick}
                          onClick={() => handleSetReadingStatus(pulledBook, st)}
                          aria-pressed={active}
                          className={`px-2 py-1 rounded text-[10.5px] font-mono-editorial tracking-[0.04em] border-0 cursor-pointer transition-colors ${
                            active
                              ? st === 'reading'
                                ? 'bg-[#a8385f] text-[#f4f1ea]'
                                : st === 'finished'
                                  ? 'bg-[#2b4d3b] text-[#d5f2e1]'
                                  : 'bg-[#262421] text-[#f4f1ea]'
                              : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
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
                        disabled={savingQuick}
                        onClick={() => handleMarkReturned(pulledBook)}
                        className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] rounded px-1.5 py-0.5 border-0 text-[10px] cursor-pointer"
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
                        className="w-32 bg-[#12110f] border border-[#e2729b]/60 rounded-md px-2 py-1 text-[11.5px] text-[#f4f1ea] focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={savingQuick || !borrowerName.trim()}
                        className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] rounded-md px-2 py-1 font-mono-editorial text-[10.5px] border-0 cursor-pointer disabled:opacity-50"
                      >
                        Lend
                      </button>
                      <button
                        type="button"
                        onClick={() => setLendingOpen(false)}
                        className="bg-transparent text-[#8f887d] hover:text-[#f4f1ea] border-0 p-1 cursor-pointer"
                        aria-label="Cancel lending"
                      >
                        <X size={12} />
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setLendingOpen(true)}
                      className="inline-flex items-center gap-1 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 rounded-md px-2.5 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer"
                    >
                      <HandArrowDown size={11} /> Lend out
                    </button>
                  )}
                </div>

                {/* Physical Shelf Position Controls */}
                <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap pt-2 border-t border-[#f4f1ea]/10">
                  <select
                    value={pulledBook.shelf_id || ''}
                    onChange={(e) => onMoveBookShelf(pulledBook, e.target.value)}
                    aria-label="Move book to room shelf"
                    className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-md px-2.5 py-1 font-mono-editorial text-[11px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
                  >
                    {shelves.map((s) => (
                      <option key={s.id} value={s.id}>
                        Move to: {s.name}
                      </option>
                    ))}
                  </select>

                  {inShelfOrder && (
                    <>
                      <button
                        type="button"
                        onClick={() => onReorderBook(pulledBook, -1)}
                        title="Shift left on physical shelf"
                        className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer"
                      >
                        <ArrowLeft size={11} /> Left
                      </button>
                      <button
                        type="button"
                        onClick={() => onReorderBook(pulledBook, 1)}
                        title="Shift right on physical shelf"
                        className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer"
                      >
                        Right <ArrowRight size={11} />
                      </button>
                    </>
                  )}

                  {/* Remove from the library: a second tap confirms, tapping elsewhere backs out */}
                  <button
                    type="button"
                    onClick={() => handleRemoveBook(pulledBook)}
                    onBlur={() => setConfirmRemoveId(null)}
                    disabled={removing}
                    title={
                      pulledBook.epub_path
                        ? 'Remove this book and its stored file from Folio'
                        : 'Remove this book from Folio'
                    }
                    className={`inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border rounded-md px-2 py-1 font-mono-editorial text-[10.5px] cursor-pointer ${
                      confirmRemoveId === pulledBook.id
                        ? 'border-[#f87171] text-[#f87171]'
                        : 'border-[#f4f1ea]/10 text-[#c9c4ba]'
                    }`}
                  >
                    <Trash size={11} />
                    {removing ? 'Removing…' : confirmRemoveId === pulledBook.id ? 'Tap again to remove' : 'Remove'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {chosen && (
        <BatchBar
          books={chosenBooks}
          shown={filtered.length}
          shelves={shelves}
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
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) cancelRoulette();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Pull one for me"
            className="relative w-full max-w-[380px] bg-[#171614] border border-[#f4f1ea]/15 rounded-2xl p-6 text-center shadow-2xl overflow-hidden"
          >
            <button
              type="button"
              onClick={cancelRoulette}
              aria-label="Close"
              className="absolute right-3.5 top-3.5 bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer p-1"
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
              <div className="text-[13px] text-[#8f887d] truncate max-w-full px-2">
                {pickedBook.author}
                {pickedBook.year ? ` · ${pickedBook.year}` : ''}
              </div>
              {pickedBook.shelf_name && (
                <div className="font-mono-editorial text-[10px] tracking-[0.1em] uppercase text-[#6f6a62] mt-1">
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
                    className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors"
                  >
                    Open in Journal →
                  </button>
                  {pickedBook.epub_path && fileKind(pickedBook) === 'EPUB' && (
                    <button
                      type="button"
                      onClick={() => {
                        cancelRoulette();
                        onPreviewBook(pickedBook);
                      }}
                      className="bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12.5px] px-3.5 py-2 rounded-lg cursor-pointer transition-colors"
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
                <span className="font-mono-editorial text-[10.5px] tracking-[0.08em] text-[#6f6a62]">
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
