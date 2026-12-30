import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUUpLeft,
  ArrowUpRight,
  BookBookmark,
  BookOpen,
  CaretLeft,
  CaretRight,
  ChatsCircle,
  Check,
  CircleNotch,
  MagnifyingGlass,
  PaperPlaneTilt,
  PencilSimple,
  Sparkle,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { DownloadBar } from '../components/DownloadBar';
import { nowReadingCta } from '../components/NowReadingPill';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle, todayIso } from '../format';
import { playShelfSlide } from '../foley';
import { ReadingTimerChip } from '../components/ReadingTimer';
import type { ReadingTimerController } from '../components/ReadingTimer';
import { seriesLabel } from '../libraryList';
import type { Book, QueueJob, ReadingStatus } from '../types';

export interface JournalViewProps {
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
  onOpenLedger?: () => void;
  onOpenAdd: () => void;
  onEditBook: (book: Book) => void;
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  timer?: ReadingTimerController;
  onOpenTimer?: () => void;
  sendingId: string | null;
  /** All book ids currently being sent to Kindle concurrently. */
  sendingIds?: ReadonlySet<string>;
  /** Only render Send to Kindle when Kindle delivery is configured on the server. */
  kindleConfigured?: boolean;
  /** Enables sharing marginalia to an active Book Club thread. */
  canShareToClub?: boolean;
  onShareMarginaliaToClub?: (payload: { quote: string; chapter?: string; bookTitle: string }) => void;
}

const STATUS_TABS: ReadonlyArray<{ id: ReadingStatus; label: string }> = [
  { id: 'unread', label: 'Unread' },
  { id: 'reading', label: 'Reading' },
  { id: 'finished', label: 'Finished' }
];

function shortDate(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso ? iso.slice(0, 10) : '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mo = months[Number(m[2]) - 1];
  return mo ? `${Number(m[3])} ${mo}` : iso;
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
  timer,
  onOpenTimer,
  sendingId,
  sendingIds,
  kindleConfigured = false,
  canShareToClub = false,
  onShareMarginaliaToClub
}) => {
  const [turned, setTurned] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const [lendOpen, setLendOpen] = useState(false);
  const [borrowerName, setBorrowerName] = useState('');
  const [savingStatusIds, setSavingStatusIds] = useState<ReadonlySet<string>>(() => new Set());
  const [savingLendIds, setSavingLendIds] = useState<ReadonlySet<string>>(() => new Set());

  const noteEpoch = useRef(0);
  const activeBookIdRef = useRef<string | null>(null);
  const savingNoteRef = useRef(false);
  const statusGuardRef = useRef<Set<string>>(new Set());
  const lendGuardRef = useRef<Set<string>>(new Set());

  const lendContainerRef = useRef<HTMLDivElement>(null);
  const lendTriggerRef = useRef<HTMLButtonElement>(null);
  const borrowerInputRef = useRef<HTMLInputElement>(null);
  const returnButtonRef = useRef<HTMLButtonElement>(null);

  const kindleCount = books.filter(isOnKindle).length;
  const finishedCount = books.filter((b) => b.reading_status === 'finished').length;
  const waitingCount = Math.max(0, books.length - kindleCount);

  const book = activeBook || books[0] || null;
  const bookId = book?.id ?? null;
  const isLent = Boolean(book?.lent_to.trim());
  const savingStatus = Boolean(bookId && savingStatusIds.has(bookId));
  const savingLend = Boolean(bookId && savingLendIds.has(bookId));

  activeBookIdRef.current = bookId;

  useEffect(() => {
    noteEpoch.current += 1;
    savingNoteRef.current = false;
    setLendOpen(false);
    setBorrowerName('');
    setEditingNote(false);
    setDraftNote('');
    setSavingNote(false);
    setTurned(false);
  }, [bookId]);

  // Auto-focus inside the compact Lend / Return popover when opened.
  useEffect(() => {
    if (!lendOpen) return;
    const frame = window.requestAnimationFrame(() => {
      if (isLent) {
        returnButtonRef.current?.focus({ preventScroll: true });
      } else {
        borrowerInputRef.current?.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [lendOpen, isLent]);

  // Escape & outside-tap dismiss for the Lend / Return popover.
  useEffect(() => {
    if (!lendOpen) return;
    const onOutsidePointer = (e: Event) => {
      if (lendContainerRef.current && !lendContainerRef.current.contains(e.target as Node)) {
        setLendOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLendOpen(false);
        lendTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onOutsidePointer);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lendOpen]);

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

  const handleSetStatus = async (target: Book, status: ReadingStatus) => {
    if (statusGuardRef.current.has(target.id) || target.reading_status === status) return;
    statusGuardRef.current.add(target.id);
    setSavingStatusIds((prev) => {
      const next = new Set(prev);
      next.add(target.id);
      return next;
    });
    try {
      const patch: Partial<Book> = {
        reading_status: status,
        finished_at: status === 'finished' ? target.finished_at || todayIso() : ''
      };
      if (status === 'finished') patch.reading_progress = 100;
      await onQuickUpdateBook(target, patch);
    } finally {
      statusGuardRef.current.delete(target.id);
      setSavingStatusIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
    }
  };

  const handleLendSubmit = async (e: React.FormEvent, target: Book) => {
    e.preventDefault();
    const who = borrowerName.trim();
    if (!who || lendGuardRef.current.has(target.id)) return;
    lendGuardRef.current.add(target.id);
    setSavingLendIds((prev) => {
      const next = new Set(prev);
      next.add(target.id);
      return next;
    });
    try {
      await onQuickUpdateBook(target, { lent_to: who, lent_at: todayIso() });
      if (activeBookIdRef.current === target.id) {
        setLendOpen(false);
        setBorrowerName('');
      }
    } finally {
      lendGuardRef.current.delete(target.id);
      setSavingLendIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
    }
  };

  const handleReturn = async (target: Book) => {
    if (lendGuardRef.current.has(target.id)) return;
    lendGuardRef.current.add(target.id);
    setSavingLendIds((prev) => {
      const next = new Set(prev);
      next.add(target.id);
      return next;
    });
    try {
      await onQuickUpdateBook(target, { lent_to: '', lent_at: '' });
      if (activeBookIdRef.current === target.id) {
        setLendOpen(false);
      }
    } finally {
      lendGuardRef.current.delete(target.id);
      setSavingLendIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
    }
  };

  // The newest arrival stands first; books that arrived together keep their shelf order.
  const strip = useMemo(() => [...books].sort((a, b) => b.created_at.localeCompare(a.created_at)), [books]);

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
    if (el) el.scrollBy({ left: direction * Math.max(120, el.clientWidth - 120), behavior: 'smooth' });
  };

  const startEditNote = () => {
    if (!book) return;
    setDraftNote(book.marginalia || '');
    setEditingNote(true);
  };

  const saveNote = async () => {
    if (!book || savingNoteRef.current) return;
    const epoch = noteEpoch.current;
    savingNoteRef.current = true;
    setSavingNote(true);
    try {
      // If saving fails the editor stays open, so nothing typed is lost.
      const saved = await onUpdateMarginalia(book, draftNote.trim());
      if (noteEpoch.current === epoch && saved) {
        setEditingNote(false);
      }
    } finally {
      if (noteEpoch.current === epoch) {
        savingNoteRef.current = false;
        setSavingNote(false);
      }
    }
  };

  const incoming = book && jobFor(book);
  const kind = book ? fileKind(book) : 'EPUB';
  const sizeLabel = (book && fileSizeLabel(book)) || (book?.epub_path ? kind : NO_FILE_LABEL);
  const hasFile = Boolean(book?.epub_path);
  const showKindleAction = hasFile && Boolean(kindleConfigured);
  const isSendingBook = Boolean(book && (sendingIds?.has(book.id) || sendingId === book.id));
  const progressPct = book ? Math.max(0, Math.min(100, Math.round(book.reading_progress || 0))) : 0;
  const cta = book ? nowReadingCta(book) : null;
  const formattedLentDate = book?.lent_at ? shortDate(book.lent_at) : '';
  const showClubShare = Boolean(canShareToClub && onShareMarginaliaToClub);
  const subtitle =
    kindleCount > 0 || kindleConfigured
      ? `Notes from your shelves. ${kindleCount} on Kindle, ${waitingCount} waiting to be opened.`
      : `Notes from your shelves. ${books.length} ${books.length === 1 ? 'volume' : 'volumes'} catalogued${
          finishedCount > 0 ? `, ${finishedCount} finished` : ''
        }.`;

  return (
    <section className="folio-page">
      <header className="folio-page-header flex-nowrap!">
        <div className="min-w-0">
          <div className="folio-eyebrow">THE FOLIO JOURNAL</div>
          <h1 className="folio-page-title">
            The folio{' '}
            <em className="font-serif-editorial font-normal italic text-[#e2729b] tracking-[-0.025em] ml-1">
              journal
            </em>
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {books.length > 0 && (
            <button
              type="button"
              onClick={handlePullRandom}
              title="Pull one for me"
              aria-label="Pull one for me"
              className="touch-target-sq w-11 h-11 md:w-9 md:h-9 rounded-full grid place-items-center bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#e2729b] cursor-pointer transition-colors"
            >
              <Sparkle size={16} />
            </button>
          )}
          {onOpenLedger && (
            <button
              type="button"
              onClick={onOpenLedger}
              title={finishedCount > 0 ? `Reading ledger · ${finishedCount} finished` : 'Reading ledger'}
              aria-label={finishedCount > 0 ? `Open reading ledger (${finishedCount} finished)` : 'Open reading ledger'}
              className="touch-target-sq w-11 h-11 md:w-9 md:h-9 rounded-full grid place-items-center bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#e2729b] cursor-pointer transition-colors"
            >
              <BookBookmark size={16} />
            </button>
          )}
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mt-0 mb-5">
        <p className="font-serif-editorial italic text-[13.5px] sm:text-[14px] text-[#8f887d] m-0">
          {subtitle}
        </p>
        {timer && onOpenTimer && <ReadingTimerChip timer={timer} onClick={onOpenTimer} />}
      </div>

      {book ? (
        <div className="grid grid-cols-1 sm:grid-cols-[224px_minmax(0,1fr)] gap-6 sm:gap-10 items-center pt-1 pb-8 text-center sm:text-left">
          {/* Hero 3D Hardcover with tucked archival due-slip when lent out */}
          <div className="flex flex-col items-center gap-1.5">
            <div className="relative inline-flex">
              <Book3D
                title={book.title}
                author={book.author}
                bookId={book.id}
                coverUrl={book.cover_url}
                spineColor={book.spine_color}
                spineDark={book.spine_dark}
                pages={book.pages}
                size="hero"
                pose={turned ? 'turned' : 'hero'}
                onClick={() => {
                  playShelfSlide();
                  setTurned((v) => !v);
                }}
              />
              {isLent && (
                <div
                  className="folio-due-slip"
                  aria-label={`Lent out to ${book.lent_to}${formattedLentDate ? ` on ${formattedLentDate}` : ''}`}
                >
                  <div className="folio-due-slip-tag">LENT OUT</div>
                  <div className="folio-due-slip-who">{book.lent_to}</div>
                  {formattedLentDate && <div className="folio-due-slip-date">{formattedLentDate}</div>}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                playShelfSlide();
                setTurned((v) => !v);
              }}
              className="touch-target min-h-11 md:min-h-0 inline-flex items-center justify-center bg-transparent border-0 cursor-pointer font-mono-editorial text-[10.5px] tracking-[0.09em] uppercase text-[#6f6a62] hover:text-[#c9c4ba] py-1 px-3 md:px-2 transition-colors"
            >
              {turned ? 'Show front cover ↻' : 'Inspect spine ↻'}
            </button>
          </div>

          <div className="flex flex-col gap-1.5 min-w-0 max-w-[540px]">
            <h2 className="font-serif-editorial italic font-normal text-[30px] sm:text-[38px] leading-[1.06] tracking-[-0.02em] text-[#f4f1ea] m-0">
              {book.title}
            </h2>

            <div className="text-[13.5px] text-[#8f887d] mb-1.5">
              {book.author}
              {book.year ? ` · ${book.year}` : ''}
              {book.series ? ` · ${seriesLabel(book)}` : ''}
            </div>

            {/* Inline Editable Marginalia + Optional Book Club Share */}
            {editingNote ? (
              <div className="mb-2 flex flex-col gap-2">
                <textarea
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  rows={3}
                  maxLength={4000}
                  autoFocus
                  aria-label="Marginalia note"
                  placeholder="Write a personal note about where you found this book or why it stayed with you…"
                  className="w-full rounded-md bg-[#12110f] border border-[#f4f1ea]/15 px-3 py-2 font-serif-editorial italic text-[14.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
                <div className="flex items-center justify-center sm:justify-start gap-3 flex-wrap">
                  <button
                    type="button"
                    onClick={saveNote}
                    disabled={savingNote}
                    className="touch-target min-h-11 md:min-h-0 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12px] md:text-[11px] font-medium px-4 md:px-3 py-2 md:py-1.5 rounded-md border-0 cursor-pointer disabled:opacity-55"
                  >
                    {savingNote ? 'Saving…' : 'Save note'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingNote(false)}
                    disabled={savingNote}
                    className="touch-target-sq min-h-11 md:min-h-0 px-3 md:px-0 bg-transparent text-[#8f887d] hover:text-[#f4f1ea] text-[12px] md:text-[11px] border-0 cursor-pointer"
                  >
                    Cancel
                  </button>
                  {showClubShare && draftNote.trim() && (
                    <button
                      type="button"
                      onClick={() =>
                        onShareMarginaliaToClub?.({
                          quote: draftNote.trim(),
                          bookTitle: book.title
                        })
                      }
                      className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 bg-transparent hover:bg-[#e2729b]/12 border border-[#f4f1ea]/14 hover:border-[#e2729b]/50 rounded-full px-3 md:px-2.5 py-1 font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors sm:ml-auto"
                    >
                      <ChatsCircle size={12} className="text-[#e2729b]" />
                      Share to Club
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="mb-2">
                <p
                  onClick={startEditNote}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      startEditNote();
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  title="Click to edit marginalia"
                  className="font-serif-editorial italic text-[16px] leading-[1.44] text-[#c9c4ba] m-0 cursor-pointer hover:text-[#f4f1ea] transition-colors"
                >
                  {book.marginalia ? `“${book.marginalia}”` : '“Tap to write a note about this book…”'}
                </p>
                {showClubShare && book.marginalia.trim() && (
                  <div className="mt-2 flex justify-center sm:justify-start">
                    <button
                      type="button"
                      onClick={() =>
                        onShareMarginaliaToClub?.({
                          quote: book.marginalia.trim(),
                          bookTitle: book.title
                        })
                      }
                      className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 bg-transparent hover:bg-[#e2729b]/12 border border-[#f4f1ea]/14 hover:border-[#e2729b]/50 rounded-full px-3 md:px-2.5 py-1 font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                    >
                      <ChatsCircle size={12} className="text-[#e2729b]" />
                      Share to Club
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="font-mono-editorial text-[11px] tracking-[0.11em] text-[#6f6a62] uppercase mb-3">
              {sizeLabel} · {book.source_name} · {book.pages} PAGES
            </div>

            {/* Centered Editorial Text Status Switcher */}
            <div className="w-full flex justify-center mb-4">
              <div className="folio-status-tabs flex w-full" role="group" aria-label="Reading status">
                {STATUS_TABS.map((tab) => {
                  const active = (book.reading_status || 'unread') === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      data-status={tab.id}
                      aria-pressed={active}
                      disabled={savingStatus}
                      onClick={() => handleSetStatus(book, tab.id)}
                      className={`folio-status-tab ${active ? 'is-active' : ''}`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Subtle Reading Progress Bar + Badge (never replaces the primary CTA label) */}
            {progressPct > 0 && (
              <div className="mb-3.5 flex items-center gap-2.5 max-w-[260px] mx-auto sm:mx-0">
                <div className="flex-1 h-1 rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${progressPct}%`,
                      backgroundColor: book.reading_status === 'finished' ? '#7fa886' : '#e2729b'
                    }}
                  />
                </div>
                <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums">
                  {progressPct}%
                </span>
              </div>
            )}

            {/* Consolidated Single-Line Action Bar (never wraps on 375px mobile or desktop) */}
            <div className="relative flex items-center justify-center sm:justify-start flex-nowrap gap-2 min-w-0">
              {cta?.kind === 'find' ? (
                incoming ? (
                  <DownloadBar job={incoming} className="min-w-0 flex-1 max-w-[180px] text-left" />
                ) : (
                  <button
                    type="button"
                    onClick={() => onFindBook(book)}
                    className="touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-[38px] min-w-11 px-4 rounded-full bg-[#e2729b] hover:bg-[#ea84a9] border-0 text-[#171614] text-[13px] font-semibold cursor-pointer whitespace-nowrap shrink-0 transition-colors"
                  >
                    <MagnifyingGlass size={15} weight="bold" />
                    <span>{cta.label}</span>
                  </button>
                )
              ) : cta?.isPdf ? (
                <a
                  href={api.fileUrl(book.id, true)}
                  target="_blank"
                  rel="noreferrer"
                  className="touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-[38px] min-w-11 px-4 rounded-full bg-[#e2729b] hover:bg-[#ea84a9] text-[#171614] text-[13px] font-semibold no-underline whitespace-nowrap shrink-0 transition-colors"
                >
                  <BookOpen size={15} weight="bold" />
                  <span>{cta.label}</span>
                </a>
              ) : cta ? (
                <button
                  type="button"
                  onClick={() => onPreviewBook(book)}
                  className="touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-[38px] min-w-11 px-4 rounded-full bg-[#e2729b] hover:bg-[#ea84a9] border-0 text-[#171614] text-[13px] font-semibold cursor-pointer whitespace-nowrap shrink-0 transition-colors"
                >
                  <BookOpen size={15} weight="bold" />
                  <span>{cta.label}</span>
                </button>
              ) : null}

              {/* 1. Send to Kindle — ONLY rendered when book has a file AND Kindle is configured */}
              {showKindleAction && (
                <button
                  type="button"
                  disabled={isSendingBook}
                  onClick={() => onSendKindle(book)}
                  title={
                    isSendingBook
                      ? 'Sending to Kindle…'
                      : isOnKindle(book)
                        ? 'Sent to Kindle · tap to send again'
                        : `Send ${kind} to Kindle`
                  }
                  aria-label={
                    isSendingBook
                      ? 'Sending to Kindle'
                      : isOnKindle(book)
                        ? 'Sent to Kindle, tap to send again'
                        : `Send ${kind} to Kindle`
                  }
                  className={`touch-target-sq w-11 h-11 md:w-[38px] md:h-[38px] rounded-full grid place-items-center border cursor-pointer shrink-0 transition-colors disabled:opacity-65 disabled:cursor-default ${
                    isOnKindle(book) && !isSendingBook
                      ? 'bg-[#7fa886]/15 hover:bg-[#7fa886]/24 border-[#7fa886]/50 text-[#9fd1a7]'
                      : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/14 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#f4f1ea]'
                  }`}
                >
                  {isSendingBook ? (
                    <CircleNotch size={16} className="animate-spin text-[#e2729b]" />
                  ) : isOnKindle(book) ? (
                    <Check size={16} weight="bold" />
                  ) : (
                    <PaperPlaneTilt size={16} />
                  )}
                </button>
              )}

              {/* 2. Lend / Return — anchored compact popover with Escape/outside-tap dismiss & double-submit guard */}
              <div ref={lendContainerRef} className="static sm:relative shrink-0">
                <button
                  ref={lendTriggerRef}
                  type="button"
                  onClick={() => setLendOpen((v) => !v)}
                  aria-expanded={lendOpen}
                  aria-haspopup="dialog"
                  title={isLent ? `Lent to ${book.lent_to} · Mark returned` : 'Lend physical copy'}
                  aria-label={isLent ? `Lent to ${book.lent_to}, manage return` : 'Lend physical copy'}
                  className={`touch-target-sq w-11 h-11 md:w-[38px] md:h-[38px] rounded-full grid place-items-center border cursor-pointer shrink-0 transition-colors ${
                    isLent
                      ? 'bg-[#d4b47c]/16 hover:bg-[#d4b47c]/25 border-[#d4b47c]/55 text-[#e4cfa5]'
                      : lendOpen
                        ? 'bg-[#262421] border-[#e2729b]/60 text-[#f4f1ea]'
                        : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/14 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#f4f1ea]'
                  }`}
                >
                  {isLent ? <ArrowUUpLeft size={16} /> : <ArrowUpRight size={16} />}
                </button>

                {lendOpen && (
                  <div
                    role="dialog"
                    aria-label={isLent ? 'Return lent book' : 'Lend book'}
                    className="absolute top-full left-1/2 -translate-x-1/2 mt-2 w-[min(260px,calc(100vw-32px))] sm:left-auto sm:right-0 sm:translate-x-0 sm:w-[248px] rounded-xl bg-[#1a1816] border border-[#f4f1ea]/16 shadow-[0_18px_42px_rgba(0,0,0,0.68)] p-3 text-left z-30"
                  >
                    {isLent ? (
                      <div className="flex flex-col gap-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-mono-editorial text-[9px] tracking-[0.12em] uppercase text-[#e4cfa5]">
                              LENT OUT
                            </div>
                            <div className="text-[13px] font-medium text-[#f4f1ea] truncate mt-0.5">
                              {book.lent_to}
                            </div>
                            {formattedLentDate && (
                              <div className="font-mono-editorial text-[10px] text-[#8f887d] mt-0.5">
                                Since {formattedLentDate}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => setLendOpen(false)}
                            aria-label="Close"
                            className="touch-target-sq w-11 h-11 md:w-6 md:h-6 -mr-2 -mt-2 md:mr-0 md:mt-0 rounded-full grid place-items-center bg-transparent hover:bg-[#f4f1ea]/10 border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer shrink-0"
                          >
                            <X size={14} />
                          </button>
                        </div>
                        <button
                          ref={returnButtonRef}
                          type="button"
                          disabled={savingLend}
                          onClick={() => handleReturn(book)}
                          className="touch-target w-full min-h-11 md:min-h-0 md:h-8 rounded-lg bg-[#f3efe8] hover:bg-white border-0 text-[#171614] font-mono-editorial text-[10.5px] font-semibold uppercase tracking-[0.06em] cursor-pointer disabled:opacity-55 transition-colors"
                        >
                          {savingLend ? 'Saving…' : 'Mark returned'}
                        </button>
                      </div>
                    ) : (
                      <form onSubmit={(e) => handleLendSubmit(e, book)} className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor="journal-borrower-input"
                            className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#8f887d]"
                          >
                            Lend physical copy
                          </label>
                          <button
                            type="button"
                            onClick={() => setLendOpen(false)}
                            aria-label="Cancel lending"
                            className="touch-target-sq w-11 h-11 md:w-6 md:h-6 -mr-2 -my-2 md:mr-0 md:my-0 rounded-full grid place-items-center bg-transparent hover:bg-[#f4f1ea]/10 border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer shrink-0"
                          >
                            <X size={14} />
                          </button>
                        </div>
                        <input
                          id="journal-borrower-input"
                          ref={borrowerInputRef}
                          type="text"
                          value={borrowerName}
                          onChange={(e) => setBorrowerName(e.target.value)}
                          placeholder="Lent to whom…"
                          maxLength={80}
                          disabled={savingLend}
                          className="touch-target w-full min-h-11 md:min-h-0 md:h-8 bg-[#12110f] border border-[#f4f1ea]/15 focus:border-[#e2729b] rounded-lg px-2.5 py-2 md:py-0 text-[12.5px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={savingLend || !borrowerName.trim()}
                          className="touch-target w-full min-h-11 md:min-h-0 md:h-8 rounded-lg bg-[#a8385f] hover:bg-[#be436e] border-0 text-[#f4f1ea] font-mono-editorial text-[10.5px] uppercase tracking-[0.06em] cursor-pointer disabled:opacity-45 transition-colors"
                        >
                          {savingLend ? 'Saving…' : 'Lend out'}
                        </button>
                      </form>
                    )}
                  </div>
                )}
              </div>

              {/* 3. Edit details */}
              <button
                type="button"
                onClick={() => onEditBook(book)}
                title="Edit details"
                aria-label="Edit details"
                className="touch-target-sq w-11 h-11 md:w-[38px] md:h-[38px] rounded-full grid place-items-center bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/14 hover:border-[#e2729b]/55 text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer shrink-0 transition-colors"
              >
                <PencilSimple size={16} />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="py-12 text-center">
          <p className="font-serif-editorial italic text-[#8f887d] mb-4">Your shelves are empty.</p>
          <button
            type="button"
            onClick={onOpenAdd}
            className="bg-[#a8385f] text-[#f4f1ea] text-[13px] px-4 py-2 rounded-lg border-0 cursor-pointer"
          >
            + Add your first book
          </button>
        </div>
      )}

      {/* Still waiting on the shelf (3D visible-spine horizontal strip, flush-aligned to .folio-page) */}
      <div className="border-t border-[#f4f1ea]/10 pt-5">
        <div className="flex items-baseline justify-between mb-1 gap-3">
          <div>
            <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
              YOUR COLLECTION
            </div>
            <h3 className="font-serif-editorial italic font-normal text-[21px] text-[#f4f1ea] m-0">
              Still waiting on the shelf
            </h3>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="font-mono-editorial text-[10.5px] tracking-[0.1em] text-[#6f6a62]">
              {books.length} VOLUMES
            </span>
            {(more.left || more.right) && (
              <div className="hidden sm:flex gap-1.5">
                <button
                  type="button"
                  onClick={() => turnStrip(-1)}
                  disabled={!more.left}
                  aria-label="Earlier books in the row"
                  className="touch-target-sq w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-default transition-colors"
                >
                  <CaretLeft size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => turnStrip(1)}
                  disabled={!more.right}
                  aria-label="More books in the row"
                  className="touch-target-sq w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] cursor-pointer disabled:opacity-35 disabled:cursor-default transition-colors"
                >
                  <CaretRight size={14} />
                </button>
              </div>
            )}
          </div>
        </div>

        <div
          ref={stripRef}
          onScroll={measureStrip}
          className="flex gap-5 overflow-x-auto no-scrollbar pt-5 pb-3 px-2 snap-x"
        >
          {strip.map((item) => {
            const isActive = book?.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTurned(false);
                  setEditingNote(false);
                  onSelectBook(item);
                }}
                className="bg-transparent border-0 cursor-pointer flex-none flex flex-col items-center gap-2 snap-start w-[100px] group"
              >
                <div className={isActive ? '-translate-y-1 transition-transform' : 'transition-transform'}>
                  <Book3D
                    title={item.title}
                    author={item.author}
                    bookId={item.id}
                    coverUrl={item.cover_url}
                    spineColor={item.spine_color}
                    spineDark={item.spine_dark}
                    pages={item.pages}
                    size="xs"
                    pose="angled"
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
      </div>
    </section>
  );
};
