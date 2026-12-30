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
import { formatCommandTimerSummary, useLiveNow } from './ReadingTimer';
import type { ReadingTimerController } from './ReadingTimer';

export interface CommandPaletteProps {
  books: Book[];
  shelves: Shelf[];
  activeBook: Book | null;
  readerOpen: boolean;
  timer: ReadingTimerController;
  onSelectItem: (item: CommandItem) => void;
  onDigQuery: (query: string) => void;
  onClose: () => void;
}

const EMPTY_BOOK_CAP = 8;
const SEARCH_RESULT_CAP = 40;
const SAFE_HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function safeHex(color: string | null | undefined, fallback: string): string {
  if (typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  return SAFE_HEX_RE.test(trimmed) ? trimmed : fallback;
}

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
    const spineColor = safeHex(item.book.spine_color, '#7d1d1c');
    const spineDark = safeHex(item.book.spine_dark, '#430d0c');
    return (
      <span
        aria-hidden="true"
        className="shrink-0 w-[6px] h-8 rounded-[2px] shadow-xs"
        style={{
          background: `linear-gradient(180deg, ${spineColor}, ${spineDark})`,
          boxShadow: 'inset 0 0 0 1px rgba(244,241,234,0.16)'
        }}
      />
    );
  }
  if (item.category === 'shelf') {
    const dotColor = safeHex(item.color, '#e2729b');
    return (
      <span className="shrink-0 w-7 h-7 rounded-md bg-[#12110f] border border-[#f4f1ea]/10 grid place-items-center">
        <span
          aria-hidden="true"
          className="w-2.5 h-2.5 rounded-full"
          style={{ backgroundColor: dotColor }}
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
          : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#968f84]'
      }`}
    >
      {viewIcon(item.viewId)}
    </span>
  );
}

/** Leaf renderer for the Open Reading Desk Timer subtitle so ticking never rebuilds the catalog. */
const LiveTimerSubtitle: React.FC<{ timer: ReadingTimerController; fallback: string }> = ({
  timer,
  fallback
}) => {
  const now = useLiveNow(timer.isRunning);
  const summary = formatCommandTimerSummary(timer.store, timer.selectedPreset, now);
  return <>{summary || fallback}</>;
};

/**
 * Global ⌘K / Ctrl+K bookshop command palette.
 * Reuses `src/fuzzy.ts` via `src/lib/commandSearch.ts` for fast subsequence & typo-tolerant ranking.
 */
export const CommandPalette: React.FC<CommandPaletteProps> = ({
  books,
  shelves,
  activeBook,
  readerOpen,
  timer,
  onSelectItem,
  onDigQuery,
  onClose
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navModeRef = useRef<'keyboard' | 'pointer'>('pointer');
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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

  // Decoupled from live timer ticks: catalog rebuilds only when library/reader context changes.
  const catalog = useMemo(
    () => buildCommandItems({ books, shelves, activeBook, readerOpen }),
    [books, shelves, activeBook, readerOpen]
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

  const safeIndex = visible.length > 0 ? Math.min(activeIndex, visible.length - 1) : -1;
  const activeOptionId = safeIndex >= 0 ? `folio-cmd-opt-${safeIndex}` : undefined;

  // Scroll highlighted option into view ONLY during keyboard traversal, never on mouse hover.
  useEffect(() => {
    if (safeIndex < 0 || navModeRef.current !== 'keyboard') return;
    const el = listRef.current?.querySelector<HTMLElement>(`#folio-cmd-opt-${safeIndex}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  const execute = (item: CommandItem) => {
    onCloseRef.current();
    onSelectItem(item);
  };

  // Capture Escape only while open (respecting IME composition) and keep Tab trapped inside the dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), a[href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const activeEl = document.activeElement;
        const inside = activeEl instanceof Node && dialogRef.current.contains(activeEl);
        if (!inside) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (e.shiftKey && (activeEl === first || activeEl === dialogRef.current)) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!e.shiftKey && activeEl === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const handleQueryChange = (next: string) => {
    setQuery(next);
    setActiveIndex(0);
    navModeRef.current = 'pointer';
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      navModeRef.current = 'keyboard';
      if (visible.length > 0) setActiveIndex((i) => (i + 1) % visible.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      navModeRef.current = 'keyboard';
      if (visible.length > 0) setActiveIndex((i) => (i - 1 + visible.length) % visible.length);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      navModeRef.current = 'keyboard';
      if (visible.length > 0) setActiveIndex((i) => Math.min(visible.length - 1, i + 6));
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      navModeRef.current = 'keyboard';
      if (visible.length > 0) setActiveIndex((i) => Math.max(0, i - 6));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (safeIndex >= 0 && visible[safeIndex]) {
        execute(visible[safeIndex]);
      } else if (trimmed) {
        onCloseRef.current();
        onDigQuery(trimmed);
      }
    }
  };

  const statusAnnouncement = isSearching
    ? visible.length === 0
      ? `No matching results for ${trimmed}`
      : `${visible.length} ${visible.length === 1 ? 'match' : 'matches'} found`
    : '';

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/70 backdrop-blur-sm flex items-start justify-center pt-[max(8vh,calc(0.75rem+env(safe-area-inset-top,0px)))] sm:pt-[max(12vh,calc(1rem+env(safe-area-inset-top,0px)))] pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] sm:pl-[max(1rem,env(safe-area-inset-left,0px))] sm:pr-[max(1rem,env(safe-area-inset-right,0px))]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onCloseRef.current();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        tabIndex={-1}
        className="w-full max-w-[580px] bg-[#171614] border border-[#f4f1ea]/15 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[min(76dvh,100%,560px)] focus:outline-none"
      >
        <h2 id="command-palette-title" className="sr-only">
          Bookshop command palette
        </h2>
        <div role="status" aria-live="polite" className="sr-only">
          {statusAnnouncement}
        </div>

        {/* Search Input Header */}
        <div className="shrink-0 flex items-center gap-2 md:gap-2.5 px-3.5 md:px-4 py-1.5 md:py-3 border-b border-[#f4f1ea]/10 bg-[#12110f]/70">
          <MagnifyingGlass size={16} className="shrink-0 text-[#e2729b]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={visible.length > 0}
            aria-controls={visible.length > 0 ? 'command-palette-listbox' : undefined}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            aria-label="Jump to a book, shelf, room, view, or action"
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Jump to a book, author, room, ISBN, or action…"
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            className="touch-target flex-1 min-w-0 min-h-11 md:min-h-0 bg-transparent border-0 text-[16px] md:text-[15px] text-[#f4f1ea] placeholder:text-[#968f84] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                handleQueryChange('');
                inputRef.current?.focus({ preventScroll: true });
              }}
              aria-label="Clear query"
              className="touch-target-sq shrink-0 w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-md bg-transparent hover:bg-[#1e1d1b] border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
            >
              <X size={14} className="md:w-[13px] md:h-[13px]" />
            </button>
          )}
          <button
            type="button"
            onClick={() => onCloseRef.current()}
            aria-label="Close command palette"
            className="touch-target-sq shrink-0 min-w-11 min-h-11 md:min-w-0 md:min-h-0 inline-flex items-center justify-center font-mono-editorial text-[10px] uppercase tracking-[0.08em] px-2.5 md:px-1.5 py-1 md:py-0.5 rounded bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
          >
            Esc
          </button>
        </div>

        {/* Results Listbox OR Outside-Listbox Empty State */}
        {visible.length === 0 ? (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-9 text-center">
            <p className="m-0 font-serif-editorial italic text-[15px] text-[#968f84]">
              No matching volume, shelf, or command for “{trimmed}”.
            </p>
            {trimmed && (
              <button
                type="button"
                onClick={() => {
                  onCloseRef.current();
                  onDigQuery(trimmed);
                }}
                className="touch-target mt-3.5 min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#e2729b]/45 rounded-lg px-3.5 py-2 font-mono-editorial text-[11px] tracking-[0.05em] text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Search Dig Next for “{trimmed}” →
              </button>
            )}
          </div>
        ) : (
          <div
            ref={listRef}
            id="command-palette-listbox"
            role="listbox"
            aria-label="Command results"
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain py-1.5"
          >
            {visible.map((item, idx) => {
              const selected = idx === safeIndex;
              const prev = idx > 0 ? visible[idx - 1] : null;
              const showGroupHeader = !isSearching && (!prev || prev.category !== item.category);
              const isTimerAction = item.category === 'action' && item.actionId === 'open-timer';
              const badge = isTimerAction ? (timer.active ? 'Active' : 'Desk') : item.badge;
              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && (
                    <div
                      role="presentation"
                      className={`px-4 pt-2.5 pb-1 font-mono-editorial text-[9.5px] uppercase tracking-[0.14em] text-[#968f84] ${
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
                    onMouseEnter={() => {
                      navModeRef.current = 'pointer';
                      setActiveIndex(idx);
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => execute(item)}
                    className={`touch-target min-h-11 md:min-h-0 flex items-center gap-3 px-4 py-2 cursor-pointer transition-colors border-l-2 ${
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
                      {(item.subtitle || isTimerAction) && (
                        <div className="text-[11.5px] text-[#968f84] truncate mt-0.5">
                          {isTimerAction ? (
                            <LiveTimerSubtitle timer={timer} fallback={item.subtitle} />
                          ) : (
                            item.subtitle
                          )}
                        </div>
                      )}
                    </div>

                    <div className="shrink-0 flex items-center gap-2">
                      {badge && (
                        <span
                          className={`font-mono-editorial text-[9.5px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded border ${
                            item.category === 'book' && item.bookFileKind === 'EPUB'
                              ? 'bg-[#e2729b]/12 border-[#e2729b]/35 text-[#e2729b]'
                              : item.category === 'action'
                                ? 'bg-[#e4cfa5]/10 border-[#e4cfa5]/25 text-[#e4cfa5]'
                                : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#968f84]'
                          }`}
                        >
                          {badge}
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
            })}
          </div>
        )}

        {/* Quiet Archival Footer */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 border-t border-[#f4f1ea]/10 bg-[#12110f]/80 font-mono-editorial text-[10px] tracking-[0.06em] text-[#968f84]">
          <span className="hidden sm:inline truncate">↑↓ navigate · ↵ open · esc close</span>
          <span className="shrink-0 ml-auto">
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
