import React, { useState } from 'react';
import { findOwnedCopy, isSameBook } from '../duplicates';
import { isFetchable } from '../editions';
import type { Book, QueueJob, TbrItem, WantedBook } from '../types';
import { DownloadBar, isActiveJob } from './DownloadBar';

/** What the page knows about the reader's books, and what can be asked for. */
export interface Desk {
  books: Book[];
  queue: QueueJob[];
  tbr: TbrItem[];
  /** What was asked for since the page was opened, by requestKey -> job id (null while the POST is in flight). */
  requested: ReadonlyMap<string, string | null>;
  /** Resolves to true once the request is in the queue. */
  onAcquire: (item: WantedBook) => Promise<boolean>;
  /** Resolves once the server has answered, whatever it said. */
  onToggleTbr: (item: WantedBook, saved: TbrItem | undefined) => Promise<void>;
}

export const requestKey = (item: Pick<WantedBook, 'id' | 'downloadUrl'>) => item.downloadUrl || item.id;

const jobOf = (item: WantedBook, queue: QueueJob[]) =>
  item.downloadUrl ? queue.find((job) => job.download_url === item.downloadUrl) : undefined;

/** The copy of a book that something is happening to, or else the best one. */
export function liveVersion<T extends WantedBook>(versions: T[], { books, queue, requested }: Desk): T {
  const jobFor = (item: T) => {
    const reqJobId = requested.get(requestKey(item));
    return (reqJobId ? queue.find((j) => j.id === reqJobId) : undefined) ?? jobOf(item, queue);
  };
  // Active or in-flight requests always win over previously failed or completed copies.
  const active = versions.find((item) => {
    const key = requestKey(item);
    const job = jobFor(item);
    return Boolean((job && isActiveJob(job)) || (requested.has(key) && requested.get(key) === null));
  });
  if (active) return active;

  const saved = versions.find((item) => {
    if (!requested.has(requestKey(item))) return false;
    const job = jobFor(item);
    const completed = Boolean(job && /^(ready|sent_to_kindle|cataloged)$/.test(job.status));
    return completed && Boolean(job?.book_id && books.some((b) => b.id === job.book_id));
  });
  if (saved) return saved;

  const failed = versions.find((item) => requested.has(requestKey(item)) && jobFor(item)?.status === 'failed');
  return failed ?? versions[0];
}

const formatWord = (format: string) => (/pdf/i.test(format) ? 'PDF' : 'EPUB');

const LINK = 'touch-target inline-flex items-center justify-center min-h-11 md:min-h-0 bg-transparent border-0 p-0 font-mono-editorial text-[11px] whitespace-nowrap cursor-pointer transition-colors';
const BUTTON = 'h-11 px-4 sm:px-5 rounded-full text-[13.5px] font-medium whitespace-nowrap cursor-pointer transition-colors';

interface ResultActionsProps {
  item: WantedBook;
  desk: Desk;
  /** Links under a book in the results, or full buttons in the popup. */
  look?: 'links' | 'buttons';
  align?: 'center' | 'start';
  /** What the button that fetches the file says. */
  getLabel?: string;
}

/** Fetching a search result or saving it for later, with everything that can be said about it meanwhile. */
export const ResultActions: React.FC<ResultActionsProps> = ({ item, desk, look = 'links', align = 'center', getLabel = 'Get this copy' }) => {
  const { books, queue, tbr, requested, onAcquire, onToggleTbr } = desk;
  /** The "you already have this" question is open. */
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);

  const key = requestKey(item);
  const hasRequested = requested.has(key);
  const reqJobId = requested.get(key); // undefined | null | string
  const job =
    (reqJobId ? queue.find((j) => j.id === reqJobId) : undefined) ??
    jobOf(item, queue);
  const pending = hasRequested && reqJobId === null;
  const running = job && isActiveJob(job) ? job : null;
  const failed = hasRequested && job?.status === 'failed' ? job : null;
  const completed = Boolean(job && /^(ready|sent_to_kindle|cataloged)$/.test(job.status));
  const stillOwned = completed && Boolean(job?.book_id && books.some((b) => b.id === job.book_id));
  const saved = hasRequested && stillOwned;
  const done = pending || saved;
  const listed = tbr.find((entry) => isSameBook(item, entry));
  /** Why fetching this result would make a second copy; null when it would not. */
  const duplicate =
    done || running
      ? null
      : findOwnedCopy(item, books, isFetchable(item))
        ? 'owned'
        : queue.some((other) => isActiveJob(other) && isSameBook(item, other))
          ? 'on its way'
          : null;

  const buttons = look === 'buttons';
  const side = align === 'start' ? 'items-start justify-start text-left' : 'items-center justify-center text-center';

  const acquire = () => {
    setConfirming(false);
    void onAcquire(item);
  };

  if (running) return <DownloadBar job={running} className={buttons ? 'min-w-[150px]' : 'mt-1'} />;

  return (
    <div className={`flex flex-col gap-1.5 ${side}`}>
      {duplicate && (
        <div className="font-mono-editorial text-[10.5px] text-[#86efac]">
          {duplicate === 'owned' ? '✓ Already in your library' : '↓ Already on its way'}
        </div>
      )}
      {failed && (
        <div className="font-mono-editorial text-[11px] leading-snug text-[#f87171] line-clamp-3">
          {failed.error || 'The download failed.'}
        </div>
      )}
      {duplicate && confirming ? (
        <div className={`flex flex-col gap-1.5 ${side}`}>
          <div className="text-[11.5px] text-[#c9c4ba]">Get a second copy?</div>
          <div className="flex gap-2">
            <button
              type="button"
              autoFocus
              onClick={() => setConfirming(false)}
              className="touch-target min-h-11 md:min-h-0 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 rounded-md px-3 md:px-2.5 py-2 md:py-1.5 font-mono-editorial text-[11px] text-[#f4f1ea] cursor-pointer"
            >
              No, keep one
            </button>
            <button
              type="button"
              onClick={acquire}
              className="touch-target-sq min-h-11 min-w-11 md:min-h-0 md:min-w-0 bg-transparent border border-[#f4f1ea]/15 hover:border-[#e2729b] rounded-md px-3 md:px-2.5 py-2 md:py-1.5 font-mono-editorial text-[11px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
            >
              Yes
            </button>
          </div>
        </div>
      ) : (
        <div className={`flex items-center gap-x-3 gap-y-1.5 flex-wrap ${side} ${buttons ? '' : 'mt-0.5'}`}>
          <button
            type="button"
            disabled={done}
            onClick={() => (duplicate ? setConfirming(true) : acquire())}
            className={
              buttons
                ? `${BUTTON} border-0 ${done ? 'bg-[#86efac]/15 text-[#86efac] cursor-default' : 'bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea]'}`
                : `${LINK} ${done ? 'text-[#86efac] cursor-default' : 'text-[#f4f1ea] hover:text-[#e2729b]'}`
            }
          >
            <span className={buttons ? '' : `border-b pb-0.5 ${done ? 'border-[#86efac]' : 'border-[#e2729b]'}`}>
              {done
                ? saved
                  ? 'Saved ✓'
                  : 'Queued ✓'
                : failed
                  ? 'Try again →'
                  : isFetchable(item)
                    ? buttons
                      ? getLabel
                      : `+ Fetch ${formatWord(item.format)} →`
                    : buttons
                      ? 'Add to your shelf'
                      : '+ Add to Shelf →'}
            </span>
          </button>
          {!done && duplicate !== 'owned' && (
            <button
              type="button"
              disabled={saving}
              aria-pressed={Boolean(listed)}
              aria-label={listed ? `Take “${item.title}” off your TBR` : `Save “${item.title}” to your TBR`}
              title={listed ? 'On your TBR. Tap to take it off.' : 'Save it to be read later, without downloading'}
              onClick={async () => {
                setSaving(true);
                await onToggleTbr(item, listed);
                setSaving(false);
              }}
              className={
                buttons
                  ? `${BUTTON} bg-transparent border ${listed ? 'border-[#86efac]/50 text-[#86efac]' : 'border-[#f4f1ea]/20 hover:border-[#f4f1ea]/50 text-[#c9c4ba]'}`
                  : `${LINK} ${listed ? 'text-[#86efac]' : 'text-[#8f887d] hover:text-[#f4f1ea]'}`
              }
            >
              <span className={buttons ? '' : `border-b pb-0.5 ${listed ? 'border-[#86efac]' : 'border-[#f4f1ea]/20'}`}>
                {saving ? '…' : listed ? '✓ TBR' : '+ TBR'}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
