import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, MagnifyingGlass, Plus, Trash, X } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D, getBook3DDimensions } from '../components/Book3D';
import { ShelfDragLayer, ShelfSpine } from '../components/ShelfDragLayer';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle } from '../format';
import { playShelfSlide } from '../foley';
import { BatchBar } from '../components/BatchBar';
import { DownloadBar } from '../components/DownloadBar';
import { SORTS, facetsOf, matchesFacet, sameWords, searchBooks, seriesLabel, sortBooks, tagsOf } from '../libraryList';
import type { Facet, SortId } from '../libraryList';
import type { DropTarget } from '../shelfOrder';
import type { Book, QueueJob, Shelf } from '../types';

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
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  /** Resolves to true once the shelf exists. */
  onCreateShelf: (name: string, room: string) => Promise<boolean>;
  onDeleteShelf: (shelf: Shelf) => Promise<void>;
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
  onPreviewBook,
  onCreateShelf,
  onDeleteShelf,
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
  // The ids of the books chosen to be handled together; null while nobody is choosing.
  const [chosen, setChosen] = useState<Set<string> | null>(null);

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
  // A tag nobody carries any more no longer narrows anything.
  const facet = facets.find((f) => f.kind === chosenFacet?.kind && sameWords(f.value, chosenFacet.value)) ?? null;
  const facetKey = facet && `${facet.kind} ${facet.value}`;

  /** Everything that matches the search box and the tag, on any shelf. */
  const matching = useMemo(
    () => searchBooks(facet ? books.filter((b) => matchesFacet(b, facet)) : books, query),
    [books, facetKey, query]
  );
  const filtered = useMemo(() => {
    const here = matching.filter((b) => {
      if (selectedShelfId === 'all') return true;
      if (selectedShelfId === 'kindle') return isOnKindle(b);
      return b.shelf_id === selectedShelfId;
    });
    // One series on its own reads best from its first book to its last.
    return sortBooks(here, facet?.kind === 'series' ? 'series' : sort);
  }, [matching, selectedShelfId, sort, facetKey]);

  const narrowed = Boolean(query.trim() || facet);
  /** The books stand as they do on the real shelf, so they can be put elsewhere on it. */
  const inShelfOrder = sort === 'shelf' && !narrowed;
  const chosenBooks = chosen ? filtered.filter((b) => chosen.has(b.id)) : [];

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

  // The "are you sure" state belongs to one book; pulling another one cancels it.
  useEffect(() => {
    setConfirmRemoveId(null);
  }, [pulledId]);

  // Automatically pack books across real wrapped walnut shelf tiers based on measured width,
  // giving each spine an organic, collision-free lean (with a casual lean on a loose end book).
  const shelfRows = useMemo(() => {
    const rows: ShelfSlotLayout[][] = [];
    let current: Array<{ book: Book; bh: number; bd: number; tilt: number; marginLeft: number }> = [];
    let used = 0;
    const PULL_RESERVE = 68; // Guarantee room for any pulled book on this row without overflowing
    const maxRowWidth = Math.max(180, shelfWidth - PULL_RESERVE);

    const finalizeRow = () => {
      if (current.length === 0) return;
      // When a row has open walnut plank left at the end, let the last volume lean casually back against its neighbor.
      if (current.length >= 2) {
        const last = current[current.length - 1];
        const prev = current[current.length - 2];
        const lean = Number((-6.8 - bookUnit(last.book.id, 97) * 3.0).toFixed(2)); // -6.8° .. -9.8°
        const leanMargin = marginForSpine(prev, { bh: last.bh, tilt: lean });
        const extra = leanMargin - last.marginLeft;
        if (used + extra <= maxRowWidth) {
          last.tilt = lean;
          last.marginLeft = leanMargin;
        }
      }
      rows.push(current.map(({ book, bh, tilt, marginLeft }) => ({ book, bh, tilt, marginLeft })));
    };

    for (const b of filtered) {
      const { bh, bd } = getBook3DDimensions('shelf', b.pages);
      const tilt = spineTiltFor(b.id);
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
  }, [filtered, shelfWidth]);

  const activeShelfObj = shelves.find((s) => s.id === selectedShelfId);
  const bayHeading =
    selectedShelfId === 'all'
      ? `ALL HOME ROOMS · ${filtered.length} VOLUMES`
      : selectedShelfId === 'kindle'
        ? `ON KINDLE · ${filtered.length} SYNCED EPUBS`
        : `${(activeShelfObj?.name || 'SHELF').toUpperCase()} · ${filtered.length} VOLUMES`;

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

        <div className="inline-flex bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5">
          <button
            type="button"
            onClick={() => setViewMode('grid')}
            aria-pressed={viewMode === 'grid'}
            className={`font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 py-1.5 rounded-md border-0 cursor-pointer transition-colors ${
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
            className={`font-mono-editorial text-[11px] tracking-[0.04em] px-2.5 py-1.5 rounded-md border-0 cursor-pointer transition-colors ${
              viewMode === 'spine'
                ? 'bg-[#262421] text-[#f4f1ea]'
                : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            Spine Shelf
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
            placeholder="Search your books…"
            aria-label="Search your books by title, author, series or tag"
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
          onClick={() => setChosen(chosen ? null : new Set())}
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

      {facets.length > 0 && (
        <div role="group" aria-label="Series and tags" className="flex items-center gap-1.5 overflow-x-auto no-scrollbar mb-4">
          {facets.map((f) => {
            const on = facet === f;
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
        <div className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
          {narrowed
            ? matching.length > 0
              ? 'Nothing on this shelf matches.'
              : 'None of your books match.'
            : 'No books shelved here yet. Move one here or search Dig Next to add an EPUB.'}
          {narrowed && (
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
                }}
                className="bg-transparent border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer"
              >
                Clear the search
              </button>
            </div>
          )}
          {removableShelf && (
            <div className="mt-4">
              <button
                type="button"
                onClick={() => onDeleteShelf(removableShelf)}
                className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial not-italic text-[10.5px] text-[#c9c4ba] cursor-pointer"
              >
                <Trash size={11} /> Remove this empty shelf
              </button>
            </div>
          )}
        </div>
      ) : viewMode === 'grid' ? (
        /* MODE A: Living 3D Visible-Spine Cover Grid (bounded scroll container) */
        <div className="max-h-[min(64dvh,660px)] overflow-y-auto overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 pt-5 pb-6">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7">
            {filtered.map((b) => {
              const { tilt, yaw } = coverPostureFor(b.id);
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
                  <div
                    className="w-full h-[2px] -mt-2.5 mb-3"
                    style={{
                      background:
                        'linear-gradient(90deg, transparent, rgba(244,241,234,0.14) 20%, rgba(244,241,234,0.14) 80%, transparent)'
                    }}
                  />
                  <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] group-hover:text-[#e2729b] transition-colors">
                    {b.title}
                  </div>
                  <div className="font-mono-editorial text-[10px] text-[#8f887d] mt-1 tracking-[0.06em] uppercase">
                    {(b.shelf_room || 'Home').toUpperCase()} ·{' '}
                    {!b.epub_path ? NO_FILE_LABEL : isOnKindle(b) ? 'ON KINDLE' : fileKind(b)}
                  </div>
                  {b.series && <div className="text-[11px] text-[#8f887d] mt-0.5">{seriesLabel(b)}</div>}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* MODE B: Living Multi-Tier Wrapping Spine Bookcase — Uses the EXACT SAME 3D Book Spine! */
        <div className="flex flex-col gap-5">
          <div className="bg-gradient-to-b from-[#131210] to-[#191714] border border-[#f4f1ea]/10 rounded-[10px] overflow-hidden">
            <div className="flex justify-between items-center font-mono-editorial text-[10px] tracking-[0.1em] text-[#6f6a62] px-4 pt-4 pb-2.5 border-b border-[#f4f1ea]/[0.06] gap-2">
              <span className="truncate">{bayHeading}</span>
              <span className="shrink-0 hidden sm:inline">
                {chosen ? 'TAP SPINES TO SELECT' : `TAP A SPINE TO PULL${inShelfOrder ? ' · DRAG TO REARRANGE' : ''}`}
              </span>
            </div>

            <div ref={setBookcaseEl} className="max-h-[min(52dvh,500px)] overflow-y-auto overscroll-contain">
              <ShelfDragLayer bookcase={bookcaseEl} books={filtered} pulledId={pulledId} onPlaceBook={onPlaceBook}>
                {shelfRows.map((rowBooks, rowIndex) => (
                  <div key={rowIndex} data-shelf-tier="" className={rowIndex > 0 ? 'pt-2' : ''}>
                    <div className="flex items-end gap-[7px] px-5 pt-7 min-h-[218px]">
                      {rowBooks.map(({ book: b, bh, tilt, marginLeft }, idx) => {
                        const isPulled = !chosen && b.id === pulledId;
                        const prevSlot = idx > 0 ? rowBooks[idx - 1] : null;
                        const effectiveMargin = chosen
                          ? 0
                          : isPulled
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
                    </div>
                    <div className="walnut-plank" />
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
                  {pulledBook.author}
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
    </section>
  );
};
