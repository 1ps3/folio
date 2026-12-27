import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaretLeft, CaretRight, HandArrowDown, Shuffle, X } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { NO_FILE_LABEL, fileKind, fileSizeLabel, isOnKindle, todayIso } from '../format';
import { playShelfSlide } from '../foley';
import { DownloadBar } from '../components/DownloadBar';
import { ReadingTimerChip } from '../components/ReadingTimer';
import type { ReadingTimerController } from '../components/ReadingTimer';
import { seriesLabel } from '../libraryList';
import type { Book, QueueJob, ReadingStatus } from '../types';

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
  timer?: ReadingTimerController;
  onOpenTimer?: () => void;
  sendingId: string | null;
}

/** Today as 12.22.2026, with day, month and year in the reader's own order. */
function mastheadDate() {
  return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', year: 'numeric' })
    .formatToParts(new Date())
    .filter((part) => part.type === 'day' || part.type === 'month' || part.type === 'year')
    .map((part) => part.value)
    .join('.');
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
  sendingId
}) => {
  const [turned, setTurned] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [lendingOpen, setLendingOpen] = useState(false);
  const [borrowerName, setBorrowerName] = useState('');
  const [savingQuick, setSavingQuick] = useState(false);
  const noteEpoch = useRef(0);

  const kindleCount = books.filter(isOnKindle).length;
  const finishedCount = books.filter((b) => b.reading_status === 'finished').length;
  const waitingCount = Math.max(0, books.length - kindleCount);
  const today = mastheadDate();

  const book = activeBook || books[0] || null;
  const bookId = book?.id ?? null;

  useEffect(() => {
    noteEpoch.current += 1;
    setLendingOpen(false);
    setBorrowerName('');
    setEditingNote(false);
    setDraftNote('');
    setSavingNote(false);
    setTurned(false);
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

  const handleSetStatus = async (target: Book, status: ReadingStatus) => {
    if (savingQuick || target.reading_status === status) return;
    setSavingQuick(true);
    try {
      const patch: Partial<Book> = {
        reading_status: status,
        finished_at: status === 'finished' ? target.finished_at || todayIso() : ''
      };
      if (status === 'finished') patch.reading_progress = 100;
      await onQuickUpdateBook(target, patch);
    } finally {
      setSavingQuick(false);
    }
  };

  const handleLendSubmit = async (e: React.FormEvent, target: Book) => {
    e.preventDefault();
    const who = borrowerName.trim();
    if (!who || savingQuick) return;
    setSavingQuick(true);
    try {
      await onQuickUpdateBook(target, { lent_to: who, lent_at: todayIso() });
      setLendingOpen(false);
      setBorrowerName('');
    } finally {
      setSavingQuick(false);
    }
  };

  const handleReturn = async (target: Book) => {
    if (savingQuick) return;
    setSavingQuick(true);
    try {
      await onQuickUpdateBook(target, { lent_to: '', lent_at: '' });
    } finally {
      setSavingQuick(false);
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
    if (!book || savingNote) return;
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

  return (
    <section>
      <div className="flex items-center justify-between font-mono-editorial text-[10.5px] tracking-[0.14em] text-[#6f6a62] py-2 border-y border-[#f4f1ea]/10">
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
        <p className="mt-2.5 font-serif-editorial italic text-[13.5px] text-[#8f887d]">
          Notes from your shelves. {kindleCount} on Kindle, {waitingCount} waiting to be opened.
        </p>
        {(books.length > 0 || (timer && onOpenTimer)) && (
          <div className="mt-3 flex items-center justify-center gap-3 flex-wrap">
            {books.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={handlePullRandom}
                  className="inline-flex items-center gap-1.5 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 hover:border-[#e2729b]/60 rounded-full px-3 py-1 font-mono-editorial text-[10.5px] tracking-[0.06em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  <Shuffle size={12} className="text-[#e2729b]" />
                  Pull one for me
                </button>
                <button
                  type="button"
                  onClick={onOpenLedger}
                  className="inline-flex items-center gap-1 bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 hover:border-[#e2729b]/60 rounded-full px-3 py-1 font-mono-editorial text-[10.5px] tracking-[0.06em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  Year in books{finishedCount > 0 ? ` · ${finishedCount} finished` : ''} →
                </button>
              </>
            )}
            {timer && onOpenTimer && <ReadingTimerChip timer={timer} onClick={onOpenTimer} />}
          </div>
        )}
      </header>

      {book ? (
        <div className="grid grid-cols-1 sm:grid-cols-[224px_minmax(0,1fr)] gap-6 sm:gap-9 items-center pt-1 pb-8 text-center sm:text-left">
          <div className="flex flex-col items-center gap-1.5">
            <Book3D
              title={book.title}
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
            <button
              type="button"
              onClick={() => {
                playShelfSlide();
                setTurned((v) => !v);
              }}
              className="bg-transparent border-0 cursor-pointer font-mono-editorial text-[10.5px] tracking-[0.09em] uppercase text-[#6f6a62] hover:text-[#c9c4ba] py-1 px-2 transition-colors"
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

            <div className="text-[13.5px] text-[#8f887d] mb-1.5">
              {book.author}
              {book.year ? ` · ${book.year}` : ''}
              {book.series ? ` · ${seriesLabel(book)}` : ''}
            </div>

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
                <div className="flex items-center justify-center sm:justify-start gap-3">
                  <button
                    type="button"
                    onClick={saveNote}
                    disabled={savingNote}
                    className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[11px] font-medium px-3 py-1.5 rounded-md border-0 cursor-pointer"
                  >
                    {savingNote ? 'Saving…' : 'Save note'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingNote(false)}
                    className="bg-transparent text-[#8f887d] hover:text-[#f4f1ea] text-[11px] border-0 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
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
                className="font-serif-editorial italic text-[16px] leading-[1.44] text-[#c9c4ba] mb-2 cursor-pointer hover:text-[#f4f1ea] transition-colors"
              >
                {book.marginalia
                  ? `“${book.marginalia}”`
                  : '“Tap to write a note about this book…”'}
              </p>
            )}

            <div className="font-mono-editorial text-[11px] tracking-[0.11em] text-[#6f6a62] uppercase mb-2.5">
              {sizeLabel} · {book.source_name} · {book.pages} PAGES
            </div>

            {/* Reading Status & Physical Lending Controls */}
            <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap mb-3">
              <div
                role="group"
                aria-label="Reading status"
                className="inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/12 rounded-md p-[2px] gap-0.5"
              >
                {(['unread', 'reading', 'finished'] as ReadingStatus[]).map((st) => {
                  const active = book.reading_status === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      disabled={savingQuick}
                      onClick={() => handleSetStatus(book, st)}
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

              {book.lent_to ? (
                <div className="inline-flex items-center gap-2 bg-[#f3efe8]/10 border border-[#f3efe8]/20 rounded-md px-2.5 py-1 text-[11px] font-mono-editorial text-[#f3efe8]">
                  <span>
                    Lent to <strong>{book.lent_to}</strong>
                    {book.lent_at ? ` · ${book.lent_at}` : ''}
                  </span>
                  <button
                    type="button"
                    disabled={savingQuick}
                    onClick={() => handleReturn(book)}
                    className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] rounded px-1.5 py-0.5 border-0 text-[10px] cursor-pointer"
                  >
                    Returned
                  </button>
                </div>
              ) : lendingOpen ? (
                <form onSubmit={(e) => handleLendSubmit(e, book)} className="inline-flex items-center gap-1.5">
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

            <div className="inline-flex items-center justify-center sm:justify-start gap-5 flex-wrap">
              {incoming ? (
                <DownloadBar job={incoming} className="min-w-[130px] text-left" />
              ) : (
                <button
                  type="button"
                  disabled={sendingId === book.id}
                  onClick={() => (book.epub_path ? onSendKindle(book) : onFindBook(book))}
                  className={`bg-transparent border-0 border-b-[1.5px] pb-1 text-[13px] font-medium cursor-pointer transition-colors ${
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
                  <a
                    href={api.fileUrl(book.id, true)}
                    target="_blank"
                    rel="noreferrer"
                    className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] no-underline transition-colors"
                  >
                    Open PDF
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => onPreviewBook(book)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                  >
                    Read
                  </button>
                ))}

              <button
                type="button"
                onClick={() => onEditBook(book)}
                className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Edit details
              </button>

              {book.epub_path && (
                <a
                  href={api.fileUrl(book.id)}
                  className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[12px] font-mono-editorial text-[#8f887d] hover:text-[#f4f1ea] no-underline transition-colors"
                >
                  Download {kind}
                </a>
              )}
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

      {/* Still waiting on the shelf (3D visible-spine horizontal strip) */}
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
