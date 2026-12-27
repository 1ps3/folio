import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowElbowDownLeft,
  Barcode,
  BookmarkSimple,
  BookOpen,
  Books,
  MagnifyingGlass,
  Newspaper,
  NotePencil,
  PlugsConnected,
  Shuffle,
  Timer,
  X
} from '@phosphor-icons/react';
import { buildCommandItems, searchCommands } from '../lib/commandSearch';
import type { CommandCategory, CommandItem } from '../lib/commandSearch';
import type { Book, Shelf, ViewId } from '../types';

export interface CommandPaletteProps {
  books: Book[];
  shelves: Shelf[];
  activeBook: Book | null;
  readerOpen: boolean;
  timerSummary: string;
  onSelectItem: (item: CommandItem) => void;
  onDigQuery: (query: string) => void;
  onClose: () => void;
}

const EMPTY_BOOK_CAP = 8;
const SEARCH_RESULT_CAP = 40;

const GROUP_LABELS: Record<CommandCategory, string> = {
  action: 'Quick actions',
  view: 'Views',
  shelf: 'Rooms & shelves',
  book: 'From your shelves'
};

function viewIcon(viewId: ViewId) {
  switch (viewId) {
    case 'journal':
      return <NotePencil size={15} />;
    case 'library':
      return <Books size={15} />;
    case 'dig':
      return <MagnifyingGlass size={15} />;
    case 'ledger':
      return <Newspaper size={15} />;
    case 'add':
      return <Barcode size={15} />;
    case 'directories':
      return <PlugsConnected size={15} />;
    case 'tbr':
      return <BookmarkSimple size={15} />;
  }
}

function itemLeading(item: CommandItem, selected: boolean) {
  if (item.category === 'book') {
    return (
      <span
        aria-hidden="true"
        className="shrink-0 w-[6px] h-8 rounded-[2px] shadow-xs"
        style={{
          background: `linear-gradient(180deg, ${item.book.spine_color || '#7d1d1c'}, ${item.book.spine_dark || '#430d0c'})`,
          boxShadow: 'inset 0 0 0 1px rgba(244,241,234,0.16)'
        }}
      />
    );
  }
  if (item.category === 'shelf') {
    return (
      <span className="shrink-0 w-7 h-7 rounded-md bg-[#12110f] border border-[#f4f1ea]/10 grid place-items-center">
        <span
          aria-hidden="true"
          className="w-2.5 h-2.5 rounded-full"
          style={{ background: item.color }}
        />
      </span>
    );
  }
  if (item.category === 'action') {
    const icon =
      item.actionId === 'pull-random' ? (
        <Shuffle size={15} />
      ) : item.actionId === 'open-timer' ? (
        <Timer size={15} />
      ) : (
        <BookOpen size={15} />
      );
    return (
      <span
        className={`shrink-0 w-7 h-7 rounded-md grid place-items-center border ${
          selected
            ? 'bg-[#e2729b]/15 border-[#e2729b]/40 text-[#e2729b]'
            : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#e4cfa5]'
        }`}
      >
        {icon}
      </span>
    );
  }
  return (
    <span
      className={`shrink-0 w-7 h-7 rounded-md grid place-items-center border ${
        selected
          ? 'bg-[#262421] border-[#e2729b]/35 text-[#e2729b]'
          : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
      }`}
    >
      {viewIcon(item.viewId)}
    </span>
  );
}

/**
 * Global ⌘K / Ctrl+K bookshop command palette.
 * Reuses `src/fuzzy.ts` via `src/lib/commandSearch.ts` for fast subsequence & typo-tolerant ranking.
 */
export const CommandPalette: React.FC<CommandPaletteProps> = ({
  books,
  shelves,
  activeBook,
  readerOpen,
  timerSummary,
  onSelectItem,
  onDigQuery,
  onClose
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Move focus into the search input on open and restore it cleanly on close.
  useEffect(() => {
    const opener = document.activeElement;
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  const catalog = useMemo(
    () => buildCommandItems({ books, shelves, activeBook, readerOpen, timerSummary }),
    [books, shelves, activeBook, readerOpen, timerSummary]
  );

  const trimmed = query.trim();
  const isSearching = trimmed.length > 0;

  const { visible, hiddenBookCount } = useMemo(() => {
    const ranked = searchCommands(catalog, query);
    if (isSearching) {
      return {
        visible: ranked.slice(0, SEARCH_RESULT_CAP).map((r) => r.item),
        hiddenBookCount: 0
      };
    }
    const nonBooks = ranked.filter((r) => r.item.category !== 'book').map((r) => r.item);
    const allBooks = ranked.filter((r) => r.item.category === 'book').map((r) => r.item);
    return {
      visible: [...nonBooks, ...allBooks.slice(0, EMPTY_BOOK_CAP)],
      hiddenBookCount: Math.max(0, allBooks.length - EMPTY_BOOK_CAP)
    };
  }, [catalog, query, isSearching]);

  // Keep highlight index valid whenever results change.
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const safeIndex = visible.length > 0 ? Math.min(activeIndex, visible.length - 1) : -1;
  const activeOptionId = safeIndex >= 0 ? `folio-cmd-opt-${safeIndex}` : undefined;

  // Keep the highlighted option scrolled into view during keyboard traversal.
  useEffect(() => {
    if (safeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`#folio-cmd-opt-${safeIndex}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  const execute = (item: CommandItem) => {
    onClose();
    onSelectItem(item);
  };

  // Capture Escape only while open so underlying sheets/modals are not closed instead,
  // and keep Tab focus contained inside the modal dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (visible.length > 0) setActiveIndex((i) => (i + 1) % visible.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visible.length > 0) setActiveIndex((i) => (i - 1 + visible.length) % visible.length);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      if (visible.length > 0) setActiveIndex((i) => Math.min(visible.length - 1, i + 6));
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      if (visible.length > 0) setActiveIndex((i) => Math.max(0, i - 6));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (safeIndex >= 0 && visible[safeIndex]) {
        execute(visible[safeIndex]);
      } else if (trimmed) {
        onClose();
        onDigQuery(trimmed);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] bg-black/70 backdrop-blur-sm flex items-start justify-center pt-[8vh] sm:pt-[12vh] px-3 sm:px-4"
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
        aria-labelledby="command-palette-title"
        className="w-full max-w-[580px] bg-[#171614] border border-[#f4f1ea]/15 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[min(76dvh,560px)]"
      >
        <h2 id="command-palette-title" className="sr-only">
          Bookshop command palette
        </h2>

        {/* Search Input Header */}
        <div className="shrink-0 flex items-center gap-2.5 px-4 py-3 border-b border-[#f4f1ea]/10 bg-[#12110f]/70">
          <MagnifyingGlass size={16} className="shrink-0 text-[#e2729b]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-listbox"
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            aria-label="Jump to a book, shelf, room, view, or action"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Jump to a book, author, room, ISBN, or action…"
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            className="flex-1 min-w-0 bg-transparent border-0 text-[15px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus({ preventScroll: true });
              }}
              aria-label="Clear query"
              className="shrink-0 w-7 h-7 grid place-items-center rounded-md bg-transparent hover:bg-[#1e1d1b] border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
            >
              <X size={13} />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="shrink-0 font-mono-editorial text-[10px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
          >
            Esc
          </button>
        </div>

        {/* Results Listbox */}
        <div
          ref={listRef}
          id="command-palette-listbox"
          role="listbox"
          aria-label="Command results"
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain py-1.5"
        >
          {visible.length === 0 ? (
            <div className="px-5 py-9 text-center">
              <p className="m-0 font-serif-editorial italic text-[15px] text-[#8f887d]">
                No matching volume, shelf, or command for “{trimmed}”.
              </p>
              {trimmed && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onDigQuery(trimmed);
                  }}
                  className="mt-3.5 inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#e2729b]/45 rounded-lg px-3.5 py-2 font-mono-editorial text-[11px] tracking-[0.05em] text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  Search Dig Next for “{trimmed}” →
                </button>
              )}
            </div>
          ) : (
            visible.map((item, idx) => {
              const selected = idx === safeIndex;
              const prev = idx > 0 ? visible[idx - 1] : null;
              const showGroupHeader = !isSearching && (!prev || prev.category !== item.category);
              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && (
                    <div
                      role="presentation"
                      className={`px-4 pt-2.5 pb-1 font-mono-editorial text-[9.5px] uppercase tracking-[0.14em] text-[#6f6a62] ${
                        idx > 0 ? 'mt-1 border-t border-[#f4f1ea]/[0.07]' : ''
                      }`}
                    >
                      {GROUP_LABELS[item.category]}
                    </div>
                  )}
                  <div
                    id={`folio-cmd-opt-${idx}`}
                    role="option"
                    aria-selected={selected}
                    tabIndex={-1}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => execute(item)}
                    className={`flex items-center gap-3 px-4 py-2 cursor-pointer transition-colors border-l-2 ${
                      selected
                        ? 'bg-[#1e1d1b] border-[#e2729b]'
                        : 'bg-transparent border-transparent hover:bg-[#1e1d1b]/60'
                    }`}
                  >
                    {itemLeading(item, selected)}

                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate leading-snug ${
                          item.category === 'book'
                            ? 'font-serif-editorial italic text-[15px] text-[#f4f1ea]'
                            : 'text-[13.5px] font-medium text-[#f4f1ea]'
                        }`}
                      >
                        {item.title}
                      </div>
                      {item.subtitle && (
                        <div className="text-[11.5px] text-[#8f887d] truncate mt-0.5">
                          {item.subtitle}
                        </div>
                      )}
                    </div>

                    <div className="shrink-0 flex items-center gap-2">
                      {item.badge && (
                        <span
                          className={`font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded border ${
                            item.category === 'book' && item.bookFileKind === 'EPUB'
                              ? 'bg-[#e2729b]/12 border-[#e2729b]/35 text-[#e2729b]'
                              : item.category === 'action'
                                ? 'bg-[#e4cfa5]/10 border-[#e4cfa5]/25 text-[#e4cfa5]'
                                : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                      {selected && (
                        <ArrowElbowDownLeft
                          size={13}
                          className="text-[#e2729b]"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  </div>
                </React.Fragment>
              );
            })
          )}
        </div>

        {/* Quiet Archival Footer */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 border-t border-[#f4f1ea]/10 bg-[#12110f]/80 font-mono-editorial text-[10px] tracking-[0.06em] text-[#6f6a62]">
          <span className="truncate">↑↓ navigate · ↵ open · esc close</span>
          <span className="shrink-0">
            {isSearching
              ? `${visible.length} ${visible.length === 1 ? 'match' : 'matches'}`
              : hiddenBookCount > 0
                ? `+${hiddenBookCount} more volumes · type to filter`
                : `${books.length} ${books.length === 1 ? 'volume' : 'volumes'}`}
          </span>
        </div>
      </div>
    </div>
  );
};
