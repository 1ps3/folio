import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Lock, X } from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { errorText } from '../format';
import type { ClubSummary, ClubThread } from '../types';
import { FolioSelect, type FolioSelectOption } from './FolioSelect';

export interface ShareToClubModalProps {
  clubs: ClubSummary[];
  defaultClubId?: string | null;
  initialQuote: string;
  initialChapter?: string;
  bookTitle?: string;
  /** Suspends capture-phase Escape dismissal while a higher modal (e.g. Command Palette) is open. */
  suspended?: boolean;
  onShared: (clubName: string) => void;
  onClose: () => void;
}

const labelClass = 'font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#6f6a62]';
const fieldClass =
  'w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-xl px-3 py-2 text-[13px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b] transition-colors';

export const ShareToClubModal: React.FC<ShareToClubModalProps> = ({
  clubs,
  defaultClubId = null,
  initialQuote,
  initialChapter = '',
  bookTitle = '',
  suspended = false,
  onShared,
  onClose
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  const initialClubId =
    defaultClubId && clubs.some((c) => c.id === defaultClubId)
      ? defaultClubId
      : clubs[0]?.id ?? '';

  const [clubId, setClubId] = useState(initialClubId);
  const [threads, setThreads] = useState<ClubThread[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState('');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const submittingRef = useRef(false);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  useDialogFocus(dialogRef);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (suspendedRef.current) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || dialogRef.current?.inert || dialogRef.current?.closest('[inert]')) return;
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (!submittingRef.current) onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // Keep selected club valid if clubs list changes.
  useEffect(() => {
    if (clubs.length === 0) {
      setClubId('');
      return;
    }
    if (!clubs.some((c) => c.id === clubId)) {
      setClubId(clubs[0].id);
    }
  }, [clubs, clubId]);

  // Load threads for the chosen club with stale-response cancellation.
  useEffect(() => {
    if (!clubId) {
      setThreads([]);
      setThreadId('');
      setThreadsError(null);
      setLoadingThreads(false);
      return;
    }
    let cancelled = false;
    setLoadingThreads(true);
    setThreadsError(null);
    setThreads([]);
    setThreadId('');

    api
      .getClubThreads(clubId)
      .then((list) => {
        if (cancelled) return;
        setThreads(list);
        const preferred =
          list.find((t) => t.is_general) || list.find((t) => !t.locked_for_me) || list[0];
        setThreadId(preferred?.id ?? '');
      })
      .catch((err) => {
        if (cancelled) return;
        setThreads([]);
        setThreadId('');
        setThreadsError(errorText(err, 'Could not load club threads.'));
      })
      .finally(() => {
        if (!cancelled) setLoadingThreads(false);
      });

    return () => {
      cancelled = true;
    };
  }, [clubId, reloadNonce]);

  const selectedClub = clubs.find((c) => c.id === clubId) ?? null;
  const selectedThread = threads.find((t) => t.id === threadId) ?? null;

  const clubOptions = useMemo<FolioSelectOption[]>(
    () =>
      clubs.map((c) => ({
        value: c.id,
        label: c.name,
        dot: c.accent_color || '#e2729b',
        subtitle: `${c.member_count} ${c.member_count === 1 ? 'member' : 'members'}`
      })),
    [clubs]
  );

  const threadOptions = useMemo<FolioSelectOption[]>(
    () =>
      threads.map((t) => ({
        value: t.id,
        label: t.title,
        subtitle: t.is_general ? 'General' : `Checkpoint · ${t.min_progress_pct}%`,
        icon: t.min_progress_pct > 0 ? <Lock size={12} className="text-[#e2729b]" /> : undefined
      })),
    [threads]
  );
  const trimmedQuote = initialQuote.trim();
  const chapterBadge = [bookTitle.trim(), initialChapter.trim()].filter(Boolean).join(' · ');
  const canSubmit =
    Boolean(selectedClub) &&
    Boolean(threadId) &&
    !loadingThreads &&
    !submitting &&
    (Boolean(trimmedQuote) || Boolean(comment.trim()));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !selectedClub || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await api.postClubMessage(selectedClub.id, threadId, {
        body: comment.trim(),
        quote_text: trimmedQuote,
        quote_chapter: chapterBadge
      });
      onShared(selectedClub.name);
    } catch (err) {
      setSubmitError(errorText(err, 'Could not share to the club.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submittingRef.current) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full sm:max-w-[480px] max-h-[90dvh] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/14 rounded-t-2xl sm:rounded-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-5 shadow-2xl focus:outline-none"
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <div>
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#6f6a62]">
              BOOK CLUBS
            </div>
            <h3 id={titleId} className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
              Share to club
            </h3>
          </div>
          <button
            type="button"
            onClick={() => {
              if (!submittingRef.current) onClose();
            }}
            aria-label="Close"
            className="touch-target-sq w-11 h-11 md:w-8 md:h-8 rounded-full grid place-items-center bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.1] border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        {clubs.length === 0 ? (
          <div className="py-4 text-[13px] text-[#8f887d]">
            Join or create a book club first to share passages and notes.
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {/* Quote Card Preview */}
            {trimmedQuote && (
              <div className="folio-quote-card">
                <p className="folio-quote-card-text">“{trimmedQuote}”</p>
                {chapterBadge && <span className="folio-quote-card-chapter">{chapterBadge}</span>}
              </div>
            )}

            {/* Club Picker */}
            <div className="flex flex-col gap-1.5">
              <label id="share-club-select-label" htmlFor="share-club-select" className={labelClass}>
                Club
              </label>
              {clubs.length > 1 ? (
                <FolioSelect
                  id="share-club-select"
                  ariaLabelledBy="share-club-select-label"
                  variant="default"
                  value={clubId}
                  disabled={submitting}
                  onChange={(val) => setClubId(val)}
                  options={clubOptions}
                />
              ) : (
                <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[#12110f] border border-[#f4f1ea]/12 text-[13px] text-[#f4f1ea]">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: selectedClub?.accent_color || '#e2729b' }}
                  />
                  <span className="truncate font-medium">{selectedClub?.name}</span>
                </div>
              )}
            </div>

            {/* Thread Picker */}
            <div className="flex flex-col gap-1.5">
              <label id="share-thread-select-label" htmlFor="share-thread-select" className={labelClass}>
                Thread
              </label>
              {loadingThreads ? (
                <div className="px-3 py-2 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10 font-mono-editorial text-[11px] text-[#8f887d]">
                  Loading threads…
                </div>
              ) : threadsError ? (
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#a8385f]/15 border border-[#e2729b]/35 text-[12px] text-[#f4f1ea]">
                  <span className="truncate">{threadsError}</span>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="touch-target-sq shrink-0 min-w-11 md:min-w-0 min-h-11 md:min-h-0 px-2 md:px-0 font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#e2729b] bg-transparent border-0 cursor-pointer underline underline-offset-2"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <>
                  <FolioSelect
                    id="share-thread-select"
                    ariaLabelledBy="share-thread-select-label"
                    variant="default"
                    value={threadId}
                    disabled={submitting || threads.length === 0}
                    placeholder="No threads available"
                    onChange={(val) => setThreadId(val)}
                    options={threadOptions}
                  />
                  {selectedThread && selectedThread.min_progress_pct > 0 && (
                    <div className="flex items-center gap-1.5 font-mono-editorial text-[10px] text-[#8f887d]">
                      <Lock size={11} className="text-[#e2729b] shrink-0" />
                      <span>
                        Spoiler-gated checkpoint thread ({selectedThread.min_progress_pct}%+)
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Comment Box */}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="share-club-comment" className={labelClass}>
                Comment {trimmedQuote ? '(optional)' : ''}
              </label>
              <textarea
                id="share-club-comment"
                rows={3}
                maxLength={4000}
                value={comment}
                disabled={submitting}
                onChange={(e) => setComment(e.target.value)}
                placeholder={
                  trimmedQuote
                    ? 'Add a note or reaction for the club…'
                    : 'Write a message for the club…'
                }
                className={`${fieldClass} resize-none leading-relaxed`}
              />
            </div>

            {submitError && (
              <div
                role="alert"
                className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
              >
                {submitError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#f4f1ea]/10">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {submitting ? 'Sharing…' : 'Share to Club'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
