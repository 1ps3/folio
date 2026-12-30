import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Info, MagnifyingGlass, X } from '@phosphor-icons/react';
import { api } from '../api';
import { fileKind, todayIso } from '../format';
import type { Book, ReadingStatus } from '../types';

export interface NowReadingCta {
  kind: 'continue' | 'read' | 'find';
  label: 'Continue' | 'Read' | 'Find';
  isPdf: boolean;
}

export function nowReadingCta(
  book: Pick<Book, 'epub_path' | 'reading_progress' | 'reading_status'>
): NowReadingCta {
  const hasFile = Boolean(book.epub_path);
  if (!hasFile) {
    return { kind: 'find', label: 'Find', isPdf: false };
  }
  const isContinue = (book.reading_progress ?? 0) > 0 && book.reading_status !== 'finished';
  return {
    kind: isContinue ? 'continue' : 'read',
    label: isContinue ? 'Continue' : 'Read',
    isPdf: fileKind(book) === 'PDF'
  };
}

export interface NowReadingPillProps {
  book: Book | null;
  hidden?: boolean;
  onRead: (book: Book) => void;
  onFind: (book: Book) => void;
  onEdit: (book: Book) => void;
  onQuickUpdate: (book: Book, patch: Partial<Book>) => Promise<void>;
  onSaveMarginalia: (book: Book, note: string) => Promise<boolean>;
}

const STATUS_OPTIONS: ReadonlyArray<{ id: ReadingStatus; label: string }> = [
  { id: 'unread', label: 'Unread' },
  { id: 'reading', label: 'Reading' },
  { id: 'finished', label: 'Finished' }
];

function formatShortDate(iso: string): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso.slice(0, 10);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mo = months[Number(m[2]) - 1];
  return mo ? `${Number(m[3])} ${mo}` : iso;
}

function progressSubtitle(book: Book): string {
  const pct = Math.max(0, Math.min(100, Math.round(book.reading_progress || 0)));
  if (book.reading_status === 'finished') return 'Finished';
  if (book.reading_status === 'reading') {
    return pct > 0 ? `${pct}% · Reading` : 'Reading';
  }
  return pct > 0 ? `${pct}% · Unread` : 'Unread';
}

export const NowReadingPill: React.FC<NowReadingPillProps> = ({
  book,
  hidden = false,
  onRead,
  onFind,
  onEdit,
  onQuickUpdate,
  onSaveMarginalia
}) => {
  const [open, setOpen] = useState(false);
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const [returningIds, setReturningIds] = useState<ReadonlySet<string>>(() => new Set());
  const [updatingStatusIds, setUpdatingStatusIds] = useState<ReadonlySet<string>>(() => new Set());

  // Inline marginalia draft state with strict per-book race protection.
  const [draft, setDraft] = useState(book?.marginalia ?? '');
  const [savingNoteIds, setSavingNoteIds] = useState<ReadonlySet<string>>(() => new Set());
  const [savedOverride, setSavedOverride] = useState<{ id: string; value: string } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const activeBookIdRef = useRef<string | null>(book?.id ?? null);
  const prevBookIdRef = useRef<string | null>(book?.id ?? null);
  const prevMarginaliaRef = useRef<string>(book?.marginalia ?? '');
  const returningGuardRef = useRef<Set<string>>(new Set());
  const statusGuardRef = useRef<Set<string>>(new Set());
  const savingNoteGuardRef = useRef<Set<string>>(new Set());

  activeBookIdRef.current = book?.id ?? null;

  // Sync draft safely when switching books or when upstream marginalia changes without clobbering edits.
  useEffect(() => {
    const nextId = book?.id ?? null;
    const nextMarginalia = book?.marginalia ?? '';
    if (prevBookIdRef.current !== nextId) {
      prevBookIdRef.current = nextId;
      prevMarginaliaRef.current = nextMarginalia;
      setDraft(nextMarginalia);
      setSavedOverride(null);
      return;
    }
    if (prevMarginaliaRef.current !== nextMarginalia) {
      const oldServerValue = prevMarginaliaRef.current;
      prevMarginaliaRef.current = nextMarginalia;
      setSavedOverride((cur) => (cur && cur.id === nextId ? null : cur));
      setDraft((cur) => (cur === oldServerValue ? nextMarginalia : cur));
    }
  }, [book?.id, book?.marginalia]);

  // Close popover when hidden or when there is no active book.
  useEffect(() => {
    if (hidden || !book) setOpen(false);
  }, [hidden, book]);

  // Outside tap/click and Escape dismiss.
  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (e: Event) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onOutsidePointer);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!book || hidden) return null;

  const cta = nowReadingCta(book);
  const showCover = Boolean(book.cover_url) && failedCover !== book.cover_url;
  const progressPct = Math.max(0, Math.min(100, Math.round(book.reading_progress || 0)));
  const baselineMarginalia =
    savedOverride && savedOverride.id === book.id ? savedOverride.value : book.marginalia ?? '';
  const noteDirty = draft !== baselineMarginalia;
  const savingThisNote = savingNoteIds.has(book.id);
  const returningThis = returningIds.has(book.id);
  const updatingThisStatus = updatingStatusIds.has(book.id);

  const metaParts = [
    book.shelf_name || '',
    book.year || '',
    book.pages ? `${book.pages} pp` : ''
  ].filter(Boolean);

  const handleReturn = async () => {
    const targetBook = book;
    const targetId = book.id;
    if (returningGuardRef.current.has(targetId)) return;
    returningGuardRef.current.add(targetId);
    setReturningIds((prev) => new Set(prev).add(targetId));
    try {
      await onQuickUpdate(targetBook, { lent_to: '', lent_at: '' });
    } finally {
      returningGuardRef.current.delete(targetId);
      setReturningIds((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
    }
  };

  const handleStatusChange = async (nextStatus: ReadingStatus) => {
    const targetBook = book;
    const targetId = book.id;
    if (statusGuardRef.current.has(targetId) || targetBook.reading_status === nextStatus) return;
    statusGuardRef.current.add(targetId);
    setUpdatingStatusIds((prev) => new Set(prev).add(targetId));
    try {
      const patch: Partial<Book> = {
        reading_status: nextStatus,
        finished_at: nextStatus === 'finished' ? targetBook.finished_at || todayIso() : ''
      };
      if (nextStatus === 'finished') patch.reading_progress = 100;
      await onQuickUpdate(targetBook, patch);
    } finally {
      statusGuardRef.current.delete(targetId);
      setUpdatingStatusIds((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
    }
  };

  const handleSaveNote = async () => {
    const targetBook = book;
    const targetId = book.id;
    const savedValue = draft;
    if (savingNoteGuardRef.current.has(targetId) || savedValue === baselineMarginalia) return;
    savingNoteGuardRef.current.add(targetId);
    setSavingNoteIds((prev) => new Set(prev).add(targetId));
    try {
      const ok = await onSaveMarginalia(targetBook, savedValue);
      // Only clear dirty state for targetId if it is still the displayed book.
      // Never overwrite another book's unsaved draft if the user switched books mid-save.
      if (ok && activeBookIdRef.current === targetId) {
        prevMarginaliaRef.current = savedValue;
        setSavedOverride({ id: targetId, value: savedValue });
      }
    } finally {
      savingNoteGuardRef.current.delete(targetId);
      setSavingNoteIds((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
    }
  };

  return (
    <div ref={containerRef} className="hidden md:block fixed top-4 right-4 z-30">
      {/* Frosted Espresso Glass Pill */}
      <div className="now-reading-pill-bar inline-flex items-center gap-2.5 pl-3 pr-2 py-1.5 rounded-full bg-[#171614]/88 backdrop-blur-md border border-[#f4f1ea]/12 shadow-[0_10px_28px_rgba(0,0,0,0.48)] max-w-[368px]">
        <div
          className="w-[18px] h-[25px] rounded-[2.5px] overflow-hidden shrink-0 border border-[#f4f1ea]/15 shadow-[0_2px_6px_rgba(0,0,0,0.5)]"
          style={{
            background: `linear-gradient(155deg, ${book.spine_color || '#7d1d1c'}, ${book.spine_dark || '#430d0c'})`
          }}
        >
          {showCover && (
            <img
              src={book.cover_url}
              alt=""
              className="w-full h-full object-cover block"
              referrerPolicy="no-referrer"
              onError={() => setFailedCover(book.cover_url)}
            />
          )}
        </div>

        <div className="min-w-0 max-w-[164px]">
          <div className="text-[12px] font-medium text-[#f4f1ea] truncate leading-tight">
            {book.title}
          </div>
          <div className="font-mono-editorial text-[9.5px] tracking-[0.06em] uppercase text-[#8f887d] truncate leading-tight mt-0.5">
            {progressSubtitle(book)}
          </div>
        </div>

        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label="Reading details"
          title="Details"
          className={`touch-target-sq w-7 h-7 rounded-full grid place-items-center border cursor-pointer shrink-0 transition-colors ${
            open
              ? 'bg-[#e2729b]/20 border-[#e2729b]/60 text-[#f4f1ea]'
              : 'bg-[#f4f1ea]/[0.06] hover:bg-[#f4f1ea]/[0.12] border-[#f4f1ea]/12 text-[#c9c4ba] hover:text-[#f4f1ea]'
          }`}
        >
          <Info size={14} weight={open ? 'fill' : 'regular'} />
        </button>

        {cta.kind === 'find' ? (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onFind(book);
            }}
            className="touch-target inline-flex items-center gap-1 h-7 px-3 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[11.5px] font-medium cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            <MagnifyingGlass size={12} weight="bold" />
            <span>{cta.label}</span>
          </button>
        ) : cta.isPdf ? (
          <a
            href={api.fileUrl(book.id, true)}
            target="_blank"
            rel="noreferrer"
            onClick={() => setOpen(false)}
            className="touch-target inline-flex items-center gap-1 h-7 px-3 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[11.5px] font-medium no-underline cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            <BookOpen size={12} weight="bold" />
            <span>{cta.label}</span>
          </a>
        ) : (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onRead(book);
            }}
            className="touch-target inline-flex items-center gap-1 h-7 px-3 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[11.5px] font-medium cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            <BookOpen size={12} weight="bold" />
            <span>{cta.label}</span>
          </button>
        )}
      </div>

      {/* Compact Details Popover */}
      {open && (
        <div
          role="dialog"
          aria-label={`Details for ${book.title}`}
          className="absolute right-0 mt-2 w-[350px] max-h-[calc(100dvh-84px)] overflow-y-auto rounded-2xl bg-[#171614]/96 backdrop-blur-xl border border-[#f4f1ea]/14 shadow-[0_18px_48px_rgba(0,0,0,0.68)] p-4 text-left"
        >
          {/* Book Header */}
          <div className="flex items-start gap-3">
            <div
              className="w-[46px] h-[68px] rounded-[4px] overflow-hidden shrink-0 border border-[#f4f1ea]/15 shadow-[0_4px_12px_rgba(0,0,0,0.5)]"
              style={{
                background: `linear-gradient(155deg, ${book.spine_color || '#7d1d1c'}, ${book.spine_dark || '#430d0c'})`
              }}
            >
              {showCover && (
                <img
                  src={book.cover_url}
                  alt={book.title}
                  className="w-full h-full object-cover block"
                  referrerPolicy="no-referrer"
                  onError={() => setFailedCover(book.cover_url)}
                />
              )}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <h4 className="font-serif-editorial italic text-[17px] leading-[1.2] text-[#f4f1ea] m-0 line-clamp-2">
                  {book.title}
                </h4>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Close details"
                  className="touch-target-sq w-6 h-6 -mr-1 -mt-0.5 rounded-full grid place-items-center bg-transparent hover:bg-[#f4f1ea]/10 border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer shrink-0 transition-colors"
                >
                  <X size={14} />
                </button>
              </div>
              {book.author && (
                <div className="text-[12.5px] text-[#c9c4ba] truncate mt-0.5">{book.author}</div>
              )}
              {metaParts.length > 0 && (
                <div className="font-mono-editorial text-[9.5px] tracking-[0.08em] uppercase text-[#8f887d] truncate mt-1.5">
                  {metaParts.join(' · ')}
                </div>
              )}
            </div>
          </div>

          {/* Lent Out Badge */}
          {book.lent_to.trim() && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-xl bg-[#f3efe8]/[0.06] border border-[#f3efe8]/14 px-3 py-2">
              <div className="min-w-0">
                <div className="font-mono-editorial text-[9px] tracking-[0.12em] uppercase text-[#e2729b]">
                  Lent out
                </div>
                <div className="text-[12px] text-[#f4f1ea] truncate">
                  {book.lent_to}
                  {book.lent_at ? (
                    <span className="font-mono-editorial text-[10px] text-[#8f887d] ml-1.5">
                      · {formatShortDate(book.lent_at)}
                    </span>
                  ) : null}
                </div>
              </div>
              <button
                type="button"
                disabled={returningThis}
                onClick={handleReturn}
                className="touch-target shrink-0 h-7 px-2.5 rounded-lg bg-[#f3efe8] hover:bg-white text-[#171614] border-0 font-mono-editorial text-[10px] font-semibold uppercase tracking-[0.06em] cursor-pointer disabled:opacity-55 transition-colors"
              >
                {returningThis ? 'Saving…' : 'Returned'}
              </button>
            </div>
          )}

          {/* Quick Reading Status + Progress */}
          <div className="mt-3.5 pt-3 border-t border-[#f4f1ea]/10">
            <div className="flex justify-center">
              <div className="folio-status-tabs w-full" role="group" aria-label="Reading status">
                {STATUS_OPTIONS.map((opt) => {
                  const active = (book.reading_status || 'unread') === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-status={opt.id}
                      aria-pressed={active}
                      disabled={updatingThisStatus}
                      onClick={() => handleStatusChange(opt.id)}
                      className={`folio-status-tab flex-1 ${active ? 'is-active' : ''}`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {progressPct > 0 && (
              <div className="mt-2.5 flex items-center gap-2.5">
                <div className="flex-1 h-1 rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${progressPct}%`,
                      backgroundColor: book.reading_status === 'finished' ? '#7fa886' : '#e2729b'
                    }}
                  />
                </div>
                <span className="font-mono-editorial text-[10px] text-[#8f887d] tabular-nums">
                  {progressPct}%
                </span>
              </div>
            )}
          </div>

          {/* Inline Editable Marginalia */}
          <div className="mt-3.5 pt-3 border-t border-[#f4f1ea]/10">
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="now-reading-marginalia"
                className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#6f6a62]"
              >
                Marginalia
              </label>
              <button
                type="button"
                disabled={!noteDirty || savingThisNote}
                onClick={handleSaveNote}
                className={`touch-target h-6 px-2.5 rounded-md border font-mono-editorial text-[10px] tracking-[0.04em] transition-colors ${
                  noteDirty && !savingThisNote
                    ? 'bg-[#e2729b]/18 hover:bg-[#e2729b]/28 border-[#e2729b]/50 text-[#f4f1ea] cursor-pointer'
                    : 'bg-transparent border-[#f4f1ea]/10 text-[#6f6a62] cursor-default opacity-60'
                }`}
              >
                {savingThisNote ? 'Saving…' : 'Save note'}
              </button>
            </div>
            <textarea
              id="now-reading-marginalia"
              rows={3}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Jot down a thought, passage, or page note…"
              className="w-full resize-none bg-[#12110f] border border-[#f4f1ea]/12 focus:border-[#e2729b] rounded-xl px-3 py-2 font-serif-editorial italic text-[13px] leading-relaxed text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none transition-colors"
            />
          </div>

          {/* Footer Actions */}
          <div className="mt-3.5 pt-3 border-t border-[#f4f1ea]/10 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onEdit(book);
              }}
              className="touch-target inline-flex items-center bg-transparent border-0 p-0 text-[12px] text-[#c9c4ba] hover:text-[#f4f1ea] underline underline-offset-4 decoration-[#f4f1ea]/25 hover:decoration-[#f4f1ea] cursor-pointer transition-colors"
            >
              Edit details…
            </button>

            {cta.kind === 'find' ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onFind(book);
                }}
                className="touch-target inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[12px] font-medium cursor-pointer whitespace-nowrap shrink-0 transition-colors"
              >
                <MagnifyingGlass size={13} weight="bold" />
                <span>{cta.label}</span>
              </button>
            ) : cta.isPdf ? (
              <a
                href={api.fileUrl(book.id, true)}
                target="_blank"
                rel="noreferrer"
                onClick={() => setOpen(false)}
                className="touch-target inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[12px] font-medium no-underline cursor-pointer whitespace-nowrap shrink-0 transition-colors"
              >
                <BookOpen size={13} weight="bold" />
                <span>{cta.label}</span>
              </a>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onRead(book);
                }}
                className="touch-target inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/40 text-[#f4f1ea] text-[12px] font-medium cursor-pointer whitespace-nowrap shrink-0 transition-colors"
              >
                <BookOpen size={13} weight="bold" />
                <span>{cta.label}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
