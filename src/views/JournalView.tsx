import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaretLeft, CaretRight, PencilSimple, Shuffle } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { BookDeskControls } from '../components/BookDeskControls';
import { DownloadBar } from '../components/DownloadBar';
import { coverPostureFor } from '../cover';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle } from '../format';
import { playShelfSlide } from '../foley';
import { seriesLabel } from '../libraryList';
import { prefersReducedMotion, scrollBehavior } from '../motion';
import type { Book, QueueJob } from '../types';

interface JournalViewProps {
  books: Book[];
  activeBook: Book | null;
  onSelectBook: (book: Book) => void;
  onSendKindle: (book: Book) => Promise<void>;
  /** Searches the directories for a file for this book. */
  onFindBook: (book: Book) => void;
  /** The download that is fetching this book's file right now. */
  jobFor: (book: Book) => QueueJob | undefined;
  /** Resolves to true once the note is saved. */
  onUpdateMarginalia: (book: Book, note: string) => Promise<boolean>;
  /** Quick inline update for reading status or lending. */
  onQuickUpdateBook: (book: Book, patch: Partial<Book>) => Promise<void>;
  onOpenLedger: () => void;
  onOpenAdd: () => void;
  onEditBook: (book: Book) => void;
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  sendingId: string | null;
  initialLoaded?: boolean;
  offline?: boolean;
}

/** Today as 12.22.2026, with day, month and year in the reader's own order. */
function mastheadDate() {
  return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', year: 'numeric' })
    .formatToParts(new Date())
    .filter((part) => part.type === 'day' || part.type === 'month' || part.type === 'year')
    .map((part) => part.value)
    .join('.');
}

/** Converts a #rrggbb spine colour to an rgba() tint for the whisper-soft desk aura. */
function spineAuraRgba(hex: string | undefined, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return `rgba(125, 29, 28, ${alpha})`;
  const n = Number.parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const JournalView: React.FC<JournalViewProps> = ({
  books,
  activeBook,
  onSelectBook,
  onSendKindle,
  onFindBook,
  jobFor,
  onUpdateMarginalia,
  onQuickUpdateBook,
  onOpenLedger,
  onOpenAdd,
  onEditBook,
  onPreviewBook,
  sendingId,
  initialLoaded = true,
  offline = false
}) => {
  const [turned, setTurned] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [stripFilter, setStripFilter] = useState<'all' | 'unread'>('all');
  const [heroSettled, setHeroSettled] = useState(true);
  const noteEpoch = useRef(0);
  const prevBookIdRef = useRef<string | null>(null);

  const kindleCount = books.filter(isOnKindle).length;
  const finishedCount = books.filter((b) => b.reading_status === 'finished').length;
  const waitingCount = Math.max(0, books.length - kindleCount);
  const today = mastheadDate();

  const book = activeBook || books[0] || null;
  const bookId = book?.id ?? null;

  useEffect(() => {
    noteEpoch.current += 1;
    setEditingNote(false);
    setDraftNote('');
    setSavingNote(false);
    setTurned(false);

    if (prevBookIdRef.current !== null && prevBookIdRef.current !== bookId && !prefersReducedMotion()) {
      setHeroSettled(false);
      const raf = requestAnimationFrame(() => setHeroSettled(true));
      prevBookIdRef.current = bookId;
      return () => cancelAnimationFrame(raf);
    }
    prevBookIdRef.current = bookId;
    setHeroSettled(true);
  }, [bookId]);

  const handlePullRandom = () => {
    if (books.length === 0) return;
    const unread = books.filter((b) => b.reading_status !== 'finished' && !b.lent_to);
    const pool = unread.length > 0 ? unread : books;
    const choices = pool.length > 1 && book ? pool.filter((b) => b.id !== book.id) : pool;
    const pick = choices[Math.floor(Math.random() * choices.length)] || pool[0];
    if (!pick) return;
    playShelfSlide();
    setTurned(false);
    setEditingNote(false);
    onSelectBook(pick);
  };

  // The newest arrival stands first; books that arrived together keep their shelf order.
  const allStrip = useMemo(() => [...books].sort((a, b) => b.created_at.localeCompare(a.created_at)), [books]);
  const strip = useMemo(
    () => (stripFilter === 'unread' ? allStrip.filter((b) => b.reading_status === 'unread') : allStrip),
    [allStrip, stripFilter]
  );

  // A mouse cannot swipe the strip, so it gets arrows whenever there is more to see.
  const stripRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const measureStrip = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setMore((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    measureStrip();
    const observer = new ResizeObserver(measureStrip);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureStrip, strip.length]);
  const turnStrip = (direction: -1 | 1) => {
    const el = stripRef.current;
    if (el) el.scrollBy({ left: direction * Math.max(120, el.clientWidth - 120), behavior: scrollBehavior() });
  };

  const startEditNote = () => {
    if (!book || offline) return;
    setDraftNote(book.marginalia || '');
    setEditingNote(true);
  };

  const saveNote = async () => {
    if (!book || savingNote || offline) return;
    const epoch = noteEpoch.current;
    setSavingNote(true);
    // If saving fails the editor stays open, so nothing typed is lost.
    const saved = await onUpdateMarginalia(book, draftNote.trim());
    if (noteEpoch.current === epoch) {
      setSavingNote(false);
      if (saved) setEditingNote(false);
    }
  };

  const incoming = book && jobFor(book);
  const kind = book ? fileKind(book) : 'EPUB';
  const sizeLabel = (book && fileSizeLabel(book)) || (book?.epub_path ? kind : NO_FILE_LABEL);
  const metaTokens = book
    ? [sizeLabel, book.source_name?.trim() || '', book.pages > 0 ? `${book.pages} PAGES` : ''].filter(Boolean)
    : [];

  const isBooting = !initialLoaded && books.length === 0;
  const reduced = prefersReducedMotion();
  const auraTint = book ? spineAuraRgba(book.spine_color, 0.075) : 'transparent';

  return (
    <section>
      <div className="flex items-center justify-between font-mono-editorial text-[10.5px] tracking-[0.14em] uppercase text-[#8c8579] py-2 border-y border-[#f4f1ea]/10 tabular-nums">
        <span>VOL. 1</span>
        <span>{book?.catalog_no || 'NO. 0001'}</span>
        <span>{today}</span>
      </div>

      <header className="text-center pt-5 pb-6 sm:pt-6 sm:pb-7">
        <h1 className="text-[38px] sm:text-[54px] leading-[0.96] font-bold tracking-[-0.048em] text-[#f4f1ea] m-0">
          The folio
          <em className="font-serif-editorial font-normal italic text-[#e2729b] tracking-[-0.025em] ml-1.5 text-[1.07em]">
            journal
          </em>
        </h1>
        <p className="mt-2.5 font-serif-editorial italic text-[13.5px] text-[#968f84] tabular-nums">
          {isBooting
            ? 'Opening your shelves…'
            : `Notes from your shelves. ${kindleCount} on Kindle, ${waitingCount} waiting to be opened.`}
        </p>
        {books.length > 0 && (
          <div className="mt-2 flex items-center justify-center gap-2.5 flex-wrap">
            <button
              type="button"
              onClick={handlePullRandom}
              className="group inline-flex items-center gap-1.5 min-h-[44px] sm:min-h-0 py-2.5 sm:py-1 px-1 bg-transparent border-0 font-mono-editorial text-[11px] tracking-[0.06em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              <Shuffle size={12} className="text-[#e2729b] shrink-0" aria-hidden="true" />
              <span className="border-b border-[#f4f1ea]/25 group-hover:border-[#e2729b] pb-0.5 transition-colors">
                Pull one for me
              </span>
            </button>
            <span aria-hidden="true" className="text-[#8c8579] select-none">
              ·
            </span>
            <button
              type="button"
              onClick={onOpenLedger}
              className="group inline-flex items-center gap-1 min-h-[44px] sm:min-h-0 py-2.5 sm:py-1 px-1 bg-transparent border-0 font-mono-editorial text-[11px] tracking-[0.06em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors tabular-nums"
            >
              <span className="border-b border-[#f4f1ea]/25 group-hover:border-[#e2729b] pb-0.5 transition-colors">
                Year in books{finishedCount > 0 ? ` · ${finishedCount} finished` : ''} →
              </span>
            </button>
          </div>
        )}
        {offline && (
          <p
            role="status"
            className="mt-2 mb-0 font-mono-editorial text-[10.5px] tracking-[0.08em] uppercase text-[#968f84]"
          >
            Offline · saved shelves only. Reading, edits, and Kindle delivery need your server.
          </p>
        )}
      </header>

      {isBooting ? (
        <div
          role="status"
          aria-label="Loading your shelves"
          className="grid grid-cols-1 sm:grid-cols-[224px_minmax(0,1fr)] gap-6 sm:gap-9 items-center pt-1 pb-8"
        >
          <span className="sr-only">Loading your shelves…</span>
          <div className="flex flex-col items-center gap-3">
            <div className="w-[184px] h-[274px] rounded-[4px] bg-[#1e1d1b] border border-[#f4f1ea]/8 motion-safe:animate-pulse" />
            <div className="w-24 h-3 rounded bg-[#262421] motion-safe:animate-pulse" />
          </div>
          <div className="flex flex-col gap-3 items-center sm:items-start">
            <div className="w-40 h-3 rounded bg-[#262421] motion-safe:animate-pulse" />
            <div className="w-3/4 max-w-[360px] h-9 rounded bg-[#1e1d1b] motion-safe:animate-pulse" />
            <div className="w-48 h-4 rounded bg-[#262421] motion-safe:animate-pulse" />
            <div className="w-full max-w-[420px] h-14 rounded bg-[#1e1d1b] motion-safe:animate-pulse mt-1" />
            <div className="w-56 h-3 rounded bg-[#262421] motion-safe:animate-pulse" />
            <div className="flex gap-2 mt-1">
              <div className="w-44 h-8 rounded-md bg-[#1e1d1b] motion-safe:animate-pulse" />
              <div className="w-24 h-8 rounded-md bg-[#1e1d1b] motion-safe:animate-pulse" />
            </div>
          </div>
        </div>
      ) : book ? (
        <div className="relative">
          {/* Whisper-soft radial desk aura derived from the active book's spine cloth (<= 7.5% opacity) */}
          <div
            aria-hidden="true"
            className="sm:hidden pointer-events-none absolute -inset-x-4 -inset-y-2 rounded-2xl"
            style={{
              background: `radial-gradient(ellipse 76% 48% at 50% 24%, ${auraTint} 0%, transparent 72%)`,
              transition: reduced ? 'none' : 'opacity 220ms ease, background 220ms ease'
            }}
          />
          <div
            aria-hidden="true"
            className="hidden sm:block pointer-events-none absolute -inset-x-4 -inset-y-2 rounded-2xl"
            style={{
              background: `radial-gradient(ellipse 60% 72% at 20% 48%, ${auraTint} 0%, transparent 72%)`,
              transition: reduced ? 'none' : 'opacity 220ms ease, background 220ms ease'
            }}
          />

          <div
            className={`relative z-10 grid grid-cols-1 sm:grid-cols-[224px_minmax(0,1fr)] gap-6 sm:gap-9 items-center pt-1 pb-8 text-center sm:text-left ${
              reduced ? '' : 'transition-[opacity,transform] duration-[220ms] ease-out'
            } ${heroSettled ? 'opacity-100 translate-y-0' : 'opacity-85 translate-y-[3px]'}`}
          >
            <div className="flex flex-col items-center gap-1.5">
              <Book3D
                title={book.title}
                coverUrl={book.cover_url}
                spineColor={book.spine_color}
                spineDark={book.spine_dark}
                pages={book.pages}
                size="hero"
                pose={turned ? 'turned' : 'hero'}
                ariaLabel={turned ? `Show front cover of ${book.title}` : `Inspect spine of ${book.title}`}
                onClick={() => {
                  playShelfSlide();
                  setTurned((v) => !v);
                }}
              />
              <button
                type="button"
                onClick={() => {
                  playShelfSlide();
                  setTurned((v) => !v);
                }}
                className="bg-transparent border-0 cursor-pointer font-mono-editorial text-[10.5px] tracking-[0.09em] uppercase text-[#8c8579] hover:text-[#c9c4ba] py-1.5 px-2 transition-colors"
              >
                {turned ? 'Show front cover ↻' : 'Inspect spine ↻'}
              </button>
            </div>

            <div className="flex flex-col gap-1.5 min-w-0">
              <div className="font-mono-editorial text-[11px] tracking-[0.14em] text-[#e2729b] uppercase">
                {(book.shelf_name || 'Personal Shelf').toUpperCase()} ·{' '}
                {!book.epub_path ? NO_FILE_LABEL : isOnKindle(book) ? 'ON KINDLE' : `${kind} READY`}
              </div>

              <h2 className="font-serif-editorial italic font-normal text-[30px] sm:text-[38px] leading-[1.06] tracking-[-0.02em] text-[#f4f1ea] m-0">
                {book.title}
              </h2>

              <div className="text-[13.5px] text-[#968f84] mb-1.5 tabular-nums">
                {book.author}
                {book.year ? ` · ${book.year}` : ''}
                {book.series ? ` · ${seriesLabel(book)}` : ''}
              </div>

              {editingNote ? (
                <div className="mb-2 flex flex-col gap-2 w-full max-w-[54ch] mx-auto sm:mx-0">
                  <textarea
                    value={draftNote}
                    onChange={(e) => setDraftNote(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingNote(false);
                      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        saveNote();
                      }
                    }}
                    rows={3}
                    maxLength={4000}
                    autoFocus
                    disabled={offline}
                    aria-label="Marginalia note"
                    placeholder="Write a personal note about where you found this book or why it stayed with you…"
                    className="w-full rounded-md bg-[#12110f] border border-[#f4f1ea]/15 px-3 py-2 font-serif-editorial italic text-[14.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                  />
                  <div className="flex items-center justify-center sm:justify-start gap-3 flex-wrap">
                    <button
                      type="button"
                      onClick={saveNote}
                      disabled={savingNote || offline}
                      className="bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 text-[#f4f1ea] text-[11px] font-medium px-3 py-1.5 rounded-md border-0 cursor-pointer disabled:cursor-not-allowed transition-colors"
                    >
                      {savingNote ? 'Saving…' : 'Save note'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingNote(false)}
                      className="bg-transparent text-[#968f84] hover:text-[#f4f1ea] text-[11px] border-0 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <span className="hidden sm:inline font-mono-editorial text-[10px] text-[#8c8579]">
                      ⌘/Ctrl+Enter to save · Esc to cancel
                    </span>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={startEditNote}
                  disabled={offline}
                  title={offline ? 'Marginalia editing is unavailable offline' : 'Edit marginalia note'}
                  className="group w-full max-w-[54ch] mx-auto sm:mx-0 text-center sm:text-left bg-transparent border-0 p-0 mb-2 cursor-pointer disabled:cursor-default"
                >
                  <span
                    className={`font-serif-editorial italic text-[16px] leading-[1.44] transition-colors ${
                      offline ? 'text-[#c9c4ba]' : 'text-[#c9c4ba] group-hover:text-[#f4f1ea]'
                    }`}
                  >
                    {book.marginalia ? `“${book.marginalia}”` : '“Tap to write a note about this book…”'}
                  </span>
                  {!offline && (
                    <span className="inline-flex items-center gap-1 ml-2 font-mono-editorial not-italic text-[10px] uppercase tracking-[0.09em] text-[#8c8579] group-hover:text-[#e2729b] transition-colors align-baseline">
                      <PencilSimple size={11} aria-hidden="true" />
                      {book.marginalia ? 'Edit note' : 'Add note'}
                    </span>
                  )}
                </button>
              )}

              {metaTokens.length > 0 && (
                <div className="font-mono-editorial text-[11px] tracking-[0.11em] text-[#8c8579] uppercase mb-2.5 tabular-nums">
                  {metaTokens.join(' · ')}
                </div>
              )}

              {/* Shared Reading Status & Physical Lending Controls */}
              <div className="flex items-center justify-center sm:justify-start mb-3">
                <BookDeskControls book={book} onQuickUpdateBook={onQuickUpdateBook} offline={offline} />
              </div>

              <div className="inline-flex items-center justify-center sm:justify-start gap-5 flex-wrap">
                {incoming ? (
                  <DownloadBar job={incoming} className="min-w-[130px] text-left" />
                ) : (
                  <button
                    type="button"
                    disabled={offline || sendingId === book.id}
                    title={offline ? 'Requires server connection' : undefined}
                    onClick={() => (book.epub_path ? onSendKindle(book) : onFindBook(book))}
                    className={`bg-transparent border-0 border-b-[1.5px] pb-1 text-[13px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
                      isOnKindle(book)
                        ? 'text-[#86efac] border-[#86efac]'
                        : 'text-[#f4f1ea] border-[#e2729b] hover:text-[#e2729b]'
                    }`}
                  >
                    {sendingId === book.id
                      ? 'Sending to Kindle…'
                      : !book.epub_path
                        ? 'Find this book →'
                        : isOnKindle(book)
                          ? 'Send to Kindle again →'
                          : `Send ${kind} to Kindle →`}
                  </button>
                )}

                {book.epub_path &&
                  (kind === 'PDF' ? (
                    offline ? (
                      <span
                        aria-disabled="true"
                        title="Requires server connection"
                        className="border-b border-[#f4f1ea]/15 pb-1 text-[13px] text-[#8c8579] opacity-55 cursor-not-allowed"
                      >
                        Open PDF
                      </span>
                    ) : (
                      <a
                        href={api.fileUrl(book.id, true)}
                        target="_blank"
                        rel="noreferrer"
                        className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#968f84] hover:text-[#f4f1ea] no-underline transition-colors"
                      >
                        Open PDF
                      </a>
                    )
                  ) : (
                    <button
                      type="button"
                      disabled={offline}
                      title={offline ? 'Requires server connection' : undefined}
                      onClick={() => onPreviewBook(book)}
                      className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] disabled:opacity-45 disabled:hover:border-[#f4f1ea]/20 disabled:cursor-not-allowed pb-1 text-[13px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                    >
                      Read
                    </button>
                  ))}

                <button
                  type="button"
                  onClick={() => onEditBook(book)}
                  className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  Edit details
                </button>

                {book.epub_path &&
                  (offline ? (
                    <span
                      aria-disabled="true"
                      title="Requires server connection"
                      className="border-b border-[#f4f1ea]/15 pb-1 text-[12px] font-mono-editorial text-[#8c8579] opacity-55 cursor-not-allowed"
                    >
                      Download {kind}
                    </span>
                  ) : (
                    <a
                      href={api.fileUrl(book.id)}
                      className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[12px] font-mono-editorial text-[#968f84] hover:text-[#f4f1ea] no-underline transition-colors"
                    >
                      Download {kind}
                    </a>
                  ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="py-12 text-center">
          <p className="font-serif-editorial italic text-[#968f84] mb-4">Your shelves are empty.</p>
          <button
            type="button"
            disabled={offline}
            onClick={onOpenAdd}
            className="bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 text-[#f4f1ea] text-[13px] px-4 py-2 rounded-lg border-0 cursor-pointer disabled:cursor-not-allowed transition-colors"
          >
            + Add your first book
          </button>
        </div>
      )}

      {/* Across your shelves (3D visible-spine horizontal strip) */}
      <div className="border-t border-[#f4f1ea]/10 pt-5">
        <div className="flex items-baseline justify-between mb-1 gap-3 flex-wrap">
          <div className="flex items-baseline gap-3 flex-wrap">
            <div>
              <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
                YOUR COLLECTION
              </div>
              <h3 className="font-serif-editorial italic font-normal text-[21px] text-[#f4f1ea] m-0">
                Across your shelves
              </h3>
            </div>
            {books.length > 0 && (
              <div
                role="group"
                aria-label="Filter shelf strip"
                className="inline-flex items-center gap-1.5 font-mono-editorial text-[10.5px] tracking-[0.08em] uppercase"
              >
                <button
                  type="button"
                  aria-pressed={stripFilter === 'all'}
                  onClick={() => setStripFilter('all')}
                  className={`bg-transparent border-0 px-1.5 py-1.5 sm:py-0.5 cursor-pointer transition-colors ${
                    stripFilter === 'all'
                      ? 'text-[#f4f1ea] border-b border-[#e2729b]'
                      : 'text-[#8c8579] hover:text-[#c9c4ba]'
                  }`}
                >
                  All
                </button>
                <span aria-hidden="true" className="text-[#8c8579]">
                  ·
                </span>
                <button
                  type="button"
                  aria-pressed={stripFilter === 'unread'}
                  onClick={() => setStripFilter('unread')}
                  className={`bg-transparent border-0 px-1.5 py-1.5 sm:py-0.5 cursor-pointer transition-colors ${
                    stripFilter === 'unread'
                      ? 'text-[#f4f1ea] border-b border-[#e2729b]'
                      : 'text-[#8c8579] hover:text-[#c9c4ba]'
                  }`}
                >
                  Unread
                </button>
              </div>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="font-mono-editorial text-[10.5px] tracking-[0.1em] text-[#8c8579] tabular-nums">
              {isBooting ? '—' : `${strip.length} ${strip.length === 1 ? 'VOLUME' : 'VOLUMES'}`}
            </span>
            {(more.left || more.right) && (
              <div className="hidden sm:flex gap-1.5">
                <button
                  type="button"
                  onClick={() => turnStrip(-1)}
                  disabled={!more.left}
                  aria-label="Earlier books in the row"
                  className="w-8 h-8 grid place-items-center rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-default transition-colors"
                >
                  <CaretLeft size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => turnStrip(1)}
                  disabled={!more.right}
                  aria-label="More books in the row"
                  className="w-8 h-8 grid place-items-center rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-default transition-colors"
                >
                  <CaretRight size={14} />
                </button>
              </div>
            )}
          </div>
        </div>

        {isBooting ? (
          <div className="flex gap-5 overflow-hidden pt-5 pb-3 px-2" aria-hidden="true">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="flex-none flex flex-col items-center gap-2 w-[100px]">
                <div className="w-[86px] h-[129px] rounded-[3px] bg-[#1e1d1b] border border-[#f4f1ea]/8 motion-safe:animate-pulse" />
                <div className="w-16 h-2.5 rounded bg-[#262421] motion-safe:animate-pulse" />
              </div>
            ))}
          </div>
        ) : strip.length === 0 && stripFilter === 'unread' ? (
          <div className="py-6 flex items-center justify-center gap-3 text-center">
            <span className="font-serif-editorial italic text-[14px] text-[#968f84]">
              Every volume on your shelves is already underway or finished.
            </span>
            <button
              type="button"
              onClick={() => setStripFilter('all')}
              className="bg-transparent border-0 border-b border-[#e2729b] pb-0.5 font-mono-editorial text-[11px] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors"
            >
              Show all
            </button>
          </div>
        ) : (
          <div
            ref={stripRef}
            onScroll={measureStrip}
            className="flex gap-5 overflow-x-auto no-scrollbar pt-5 pb-3 px-2 snap-x"
          >
            {strip.map((item) => {
              const isActive = book?.id === item.id;
              const posture = coverPostureFor(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => {
                    setTurned(false);
                    setEditingNote(false);
                    onSelectBook(item);
                  }}
                  className="bg-transparent border-0 cursor-pointer flex-none flex flex-col items-center gap-2 snap-start w-[100px] group"
                >
                  <div
                    className={
                      isActive
                        ? '-translate-y-1 motion-safe:transition-transform'
                        : 'motion-safe:transition-transform'
                    }
                  >
                    <Book3D
                      title={item.title}
                      coverUrl={item.cover_url}
                      spineColor={item.spine_color}
                      spineDark={item.spine_dark}
                      pages={item.pages}
                      size="xs"
                      pose="angled"
                      tilt={posture.tilt}
                      yaw={posture.yaw}
                      decorative
                    />
                  </div>
                  <span
                    className={`text-[11px] w-full text-center truncate pb-0.5 border-b-[1.5px] transition-colors ${
                      isActive
                        ? 'text-[#f4f1ea] font-medium border-[#e2729b]'
                        : 'text-[#c9c4ba] border-transparent group-hover:text-[#f4f1ea]'
                    }`}
                  >
                    {item.title}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
