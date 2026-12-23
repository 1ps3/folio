import React, { useEffect, useRef, useState } from 'react';
import { CaretDown, Receipt } from '@phosphor-icons/react';
import { fileKind, isOnKindle, sizeLabel } from '../format';
import type { ReceiptRow } from '../receipt';
import type { Book } from '../types';
import { downloadShare, isActiveJob } from './DownloadBar';

interface LibrarySlipProps {
  rows: ReceiptRow[];
  open: boolean;
  onOpen: (open: boolean) => void;
  /** Resolves to the ids of the books that did not go. */
  onSend: (books: Book[], onStep: (at: number) => void) => Promise<string[]>;
  onRetry: (row: ReceiptRow) => void;
  /** Takes these lines off the receipt; the books stay where they are. */
  onDone: (rows: ReceiptRow[]) => void;
}

/** How long tearing the receipt off takes (receipt-tear in index.css). */
const TEAR_MS = 340;

const shadow = { filter: 'drop-shadow(0 18px 28px rgba(0, 0, 0, 0.55)) drop-shadow(0 3px 8px rgba(0, 0, 0, 0.32))' };

function statusOf({ job, book }: ReceiptRow) {
  if (job && isActiveJob(job)) {
    if (job.status === 'queued') return 'Waiting';
    if (job.status === 'processing') return 'Shelving…';
    const share = downloadShare(job);
    return share ? `↓ ${share}%` : '↓ …';
  }
  if (!book) return 'Failed';
  if (!book.epub_path) return 'On shelf ✓';
  return isOnKindle(book) ? 'On Kindle ✓' : `${fileKind(book)} ✓`;
}

/** The checkout slip: every book fetched or uploaded adds a line, until it is sent to the Kindle or torn off. */
export const LibrarySlip: React.FC<LibrarySlipProps> = ({ rows, open, onOpen, onSend, onRetry, onDone }) => {
  const [sending, setSending] = useState('');
  const [tearing, setTearing] = useState(false);
  const list = useRef<HTMLUListElement>(null);

  // A new line prints at the bottom, like on any receipt.
  const showNewest = () => list.current?.scrollTo({ top: list.current.scrollHeight });
  useEffect(() => {
    showNewest();
  }, [rows.length, open]);

  if (rows.length === 0) return null;

  const failures = rows.filter((row) => !row.book && row.job?.status === 'failed').length;
  const arriving = rows.length - failures;
  const count = arriving === 0 ? `${failures} failed` : `${arriving} ${arriving === 1 ? 'book' : 'books'}`;
  const running = rows.filter((row) => row.job && isActiveJob(row.job)).length;
  const files = rows.flatMap((row) => (row.book?.epub_path ? [row.book] : []));
  const unsent = files.filter((book) => !isOnKindle(book));
  const bytes = files.reduce((sum, book) => sum + (book.file_size_bytes || 0), 0);

  const send = async () => {
    setSending('Sending…');
    await onSend(unsent, (at) => setSending(unsent.length > 1 ? `Sending ${at} of ${unsent.length}…` : 'Sending…'));
    setSending('');
  };

  const tearOff = () => {
    const torn = rows;
    setTearing(true);
    window.setTimeout(() => {
      onDone(torn);
      setTearing(false);
    }, TEAR_MS);
  };

  const place =
    'receipt fixed z-[38] right-3 md:right-6 bottom-[calc(70px+env(safe-area-inset-bottom,0px))] md:bottom-6';

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => onOpen(true)}
        aria-expanded={false}
        style={shadow}
        className={`${place} inline-flex items-center gap-2 h-11 px-3.5 bg-[#f3efe8] text-[#171614] border-0 rounded-[3px] font-mono-editorial text-[11px] whitespace-nowrap cursor-pointer`}
      >
        <Receipt size={16} className="text-[#a8385f]" />
        {count}
        {running > 0 && <span className="text-[#6f6a62]">· {running} downloading</span>}
      </button>
    );
  }

  return (
    <section
      aria-label="Your receipt"
      style={shadow}
      className={`${place} receipt-paper ${tearing ? 'receipt-tearing' : ''} w-[236px] md:w-[264px]`}
    >
      <div className="bg-[#f3efe8] text-[#171614] px-3 md:px-4 pt-1 md:pt-2 pb-2 md:pb-3 rounded-t-[2px] font-mono-editorial text-[11px]">
        <div className="flex justify-between items-center text-[#6f6a62] border-b border-dashed border-[#171614]/20">
          <span>folio</span>
          {/* A phone has no room for the total's own row. */}
          <span className="md:hidden ml-auto mr-1 font-semibold text-[#171614]">
            {count}
            {bytes > 0 && ` · ${sizeLabel(bytes)}`}
          </span>
          <button
            type="button"
            onClick={() => onOpen(false)}
            aria-label="Fold the receipt away"
            aria-expanded={true}
            className="grid place-items-center w-10 h-9 -mr-3 bg-transparent border-0 text-[#6f6a62] hover:text-[#171614] cursor-pointer"
          >
            <CaretDown size={14} />
          </button>
        </div>

        <ul
          ref={list}
          // A line has no height yet when it is added, so look again once it has unrolled.
          onAnimationEnd={showNewest}
          aria-live="polite"
          className="list-none m-0 p-0 max-h-[92px] md:max-h-[min(36vh,320px)] overflow-y-auto overscroll-contain no-scrollbar"
        >
          {rows.map((row) => {
            const { entry, job, book } = row;
            const failed = !book && job?.status === 'failed';
            const status = statusOf(row);
            return (
              <li key={entry.id} className="receipt-line">
                <div className="min-h-0 overflow-hidden">
                  <div className="flex items-start justify-between gap-3 pt-1.5 md:pt-2.5">
                    <div className="min-w-0">
                      <div className="font-sans font-bold text-[12.5px] leading-[1.2] tracking-[-0.01em] uppercase line-clamp-1 md:line-clamp-2">
                        {book?.title || job?.title || entry.title}
                      </div>
                      <div className="font-sans max-md:hidden text-[11px] text-[#6f6a62] truncate">
                        {book?.author || job?.author || entry.author}
                      </div>
                    </div>
                    {status === 'On Kindle ✓' ? (
                      <span className="whitespace-nowrap shrink-0 bg-[#a8385f] text-[#f4f1ea] text-[10px] font-semibold px-2 py-0.5 rounded-full">
                        {status}
                      </span>
                    ) : (
                      <span className={`whitespace-nowrap shrink-0 ${failed ? 'text-[#a8385f]' : ''}`}>{status}</span>
                    )}
                  </div>
                  {failed && (
                    <div className="font-sans text-[11px] leading-snug text-[#a8385f] md:mt-1 max-md:flex max-md:gap-2">
                      <span className="max-md:truncate">{job.error || 'The download failed.'}</span>{' '}
                      {entry.item && (
                        <button
                          type="button"
                          onClick={() => onRetry(row)}
                          className="bg-transparent border-0 p-0 font-semibold text-[#171614] underline underline-offset-2 cursor-pointer whitespace-nowrap"
                        >
                          Try again
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        <div className="max-md:hidden flex justify-between mt-2.5 pt-2.5 border-t border-dashed border-[#171614]/20 font-semibold">
          <span>{count}</span>
          {bytes > 0 && <span>{sizeLabel(bytes)}</span>}
        </div>

        <div className="flex items-center gap-2 mt-2 pt-2 border-t border-dashed border-[#171614]/20 md:mt-3 md:pt-0 md:border-t-0">
          {files.length > 0 && unsent.length === 0 ? (
            <span className="flex-1 whitespace-nowrap font-sans text-[12.5px] text-[#6f6a62]">Sent to your Kindle</span>
          ) : (
            <button
              type="button"
              onClick={send}
              disabled={unsent.length === 0 || sending !== ''}
              className="flex-1 h-9 md:h-10 whitespace-nowrap bg-[#a8385f] hover:bg-[#be436e] disabled:opacity-45 disabled:cursor-default text-[#f4f1ea] font-sans text-[12.5px] font-medium rounded-full border-0 cursor-pointer transition-colors"
            >
              {sending || (unsent.length > 1 ? `Send ${unsent.length} to Kindle` : 'Send to Kindle')}
            </button>
          )}
          <button
            type="button"
            onClick={tearOff}
            disabled={sending !== '' || tearing}
            title={running > 0 ? 'Puts the receipt away. The downloads carry on.' : 'Puts the receipt away. The books stay on your shelf.'}
            className="h-9 md:h-10 px-4 bg-transparent border border-[#171614]/25 hover:border-[#171614] disabled:opacity-45 text-[#171614] font-sans text-[12.5px] rounded-full cursor-pointer transition-colors"
          >
            Done
          </button>
        </div>

        <svg className="max-md:hidden mt-2.5 w-full h-3.5 block" viewBox="0 0 200 14" fill="none" aria-hidden="true">
          <path
            d="M2 12 C48 11, 102 9, 146 6 C172 4, 186 2.5, 198 2"
            stroke="#a8385f"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      </div>

      {/* Crisp Vector Perforated Tear Edge */}
      <svg className="block w-full h-[7px]" viewBox="0 0 240 8" preserveAspectRatio="none" aria-hidden="true">
        <polygon
          fill="#f3efe8"
          points="0,0 240,0 240,1 234,7 228,1 222,7 216,1 210,7 204,1 198,7 192,1 186,7 180,1 174,7 168,1 162,7 156,1 150,7 144,1 138,7 132,1 126,7 120,1 114,7 108,1 102,7 96,1 90,7 84,1 78,7 72,1 66,7 60,1 54,7 48,1 42,7 36,1 30,7 24,1 18,7 12,1 6,7 0,1"
        />
      </svg>
    </section>
  );
};
