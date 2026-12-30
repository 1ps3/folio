import React, { useEffect, useRef, useState } from 'react';
import { CaretDown, Receipt } from '@phosphor-icons/react';
import { fileKind, isOnKindle, sizeLabel } from '../format';
import { playBookDrop, playReceiptTear } from '../foley';
import { prefersReducedMotion } from '../motion';
import type { ReceiptRow } from '../receipt';
import type { Book } from '../types';
import { downloadShare, isActiveJob } from './DownloadBar';

interface LibrarySlipProps {
  rows: ReceiptRow[];
  open: boolean;
  offline?: boolean;
  onOpen: (open: boolean) => void;
  /** Resolves to the ids of the books that did not go. */
  onSend: (books: Book[], onStep: (at: number) => void) => Promise<string[]>;
  onRetry: (row: ReceiptRow) => void;
  /** Takes these lines off the receipt; the books stay where they are. */
  onDone: (rows: ReceiptRow[]) => void;
  /** Jumps to a completed book on the receipt. */
  onOpenBook?: (bookId: string) => void;
}

/** How long tearing the receipt off takes (receipt-tear in index.css). */
const TEAR_MS = 440;
/** Cap the visual spine stack so large batches never climb off the top of the screen. */
const MAX_PILE_BOOKS = 8;
const FALLBACK_CLOTHS = ['#8a2322', '#2f5a44', '#284566', '#7c6548', '#1f5f87', '#5a3a5c', '#6e3b2e'];
const PILE_OFFSETS = [-4, 5, -7, 4, -3, 6, -5, 3];
const PILE_END_ROTS = [-0.6, 0.9, -1.1, 0.7, -1.3, 0.8, -0.9, 1.0];

interface PiledSpine {
  key: string;
  title: string;
  author: string;
  color: string;
  width: number;
  height: number;
  bottom: number;
  ox: number;
  airRot: number;
  endRot: number;
  delayMs: number;
  puffDelayMs: number;
}

interface PileRun {
  id: number;
  books: PiledSpine[];
  totalCount: number;
  topY: number;
  stamp: string;
  slipDelayMs: number;
  clearing: boolean;
}

function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function shortAuthor(author: string): string {
  const clean = author.trim();
  if (!clean) return '';
  const first = clean.split(/[,;&]/)[0].trim();
  const parts = first.split(/\s+/);
  return parts[parts.length - 1] || first;
}

function buildPile(acquired: ReceiptRow[], id: number, stamp: string): { run: PileRun; lastLandMs: number } {
  const shown = acquired.slice(0, MAX_PILE_BOOKS);
  const startDelay = 160;
  const stepMs = 95;
  let y = 0;

  const books: PiledSpine[] = shown.map((row, i) => {
    const title = row.book?.title || row.job?.title || row.entry.title;
    const author = shortAuthor(row.book?.author || row.job?.author || row.entry.author);
    const seed = hashText(`${row.entry.id}:${title}`);
    const pages = row.book?.pages || 240 + (seed % 460);
    const height = Math.round(Math.max(21, Math.min(31, 20 + (pages / 1100) * 11)));
    const width = Math.round(174 + (seed % 34));
    const color = row.book?.spine_color || FALLBACK_CLOTHS[seed % FALLBACK_CLOTHS.length];
    const sign = i % 2 === 0 ? -1 : 1;
    const delayMs = startDelay + i * stepMs;
    const bottom = y;
    y += height - 1;
    return {
      key: `${id}-${row.entry.id}`,
      title,
      author,
      color,
      width,
      height,
      bottom,
      ox: PILE_OFFSETS[i % PILE_OFFSETS.length],
      airRot: sign * (10 + (i % 3) * 4),
      endRot: PILE_END_ROTS[i % PILE_END_ROTS.length],
      delayMs,
      puffDelayMs: delayMs + 260
    };
  });

  const lastLandMs = startDelay + Math.max(0, books.length - 1) * stepMs + 390;
  return {
    run: {
      id,
      books,
      totalCount: acquired.length,
      topY: y,
      stamp,
      slipDelayMs: Math.max(120, lastLandMs - 80),
      clearing: false
    },
    lastLandMs
  };
}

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
export const LibrarySlip: React.FC<LibrarySlipProps> = ({
  rows,
  open,
  offline = false,
  onOpen,
  onSend,
  onRetry,
  onDone,
  onOpenBook
}) => {
  const [sending, setSending] = useState('');
  const [tearing, setTearing] = useState(false);
  const [pile, setPile] = useState<PileRun | null>(null);
  const sendingRef = useRef(false);
  const tearingRef = useRef(false);
  const list = useRef<HTMLUListElement>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const pileSeq = useRef(0);
  const timers = useRef<number[]>([]);

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timers.current.push(id);
  };
  useEffect(
    () => () => {
      timers.current.forEach((id) => window.clearTimeout(id));
      timers.current = [];
      sendingRef.current = false;
      tearingRef.current = false;
    },
    []
  );

  // A new line prints at the bottom, like on any receipt.
  const showNewest = () => list.current?.scrollTo({ top: list.current.scrollHeight });
  useEffect(() => {
    showNewest();
  }, [rows.length, open]);

  if (rows.length === 0 && !pile) return null;

  const failures = rows.filter((row) => !row.book && row.job?.status === 'failed').length;
  const arriving = rows.length - failures;
  const count = arriving === 0 ? `${failures} failed` : `${arriving} ${arriving === 1 ? 'book' : 'books'}`;
  const running = rows.filter((row) => row.job && isActiveJob(row.job)).length;
  const files = rows.flatMap((row) => (row.book?.epub_path ? [row.book] : []));
  const unsent = files.filter((book) => !isOnKindle(book));
  const bytes = files.reduce((sum, book) => sum + (book.file_size_bytes || 0), 0);

  const tearOff = (reason: 'done' | 'kindle' = 'done', targetRows: ReceiptRow[] = rowsRef.current) => {
    if (tearingRef.current || tearing || targetRows.length === 0 || (reason === 'done' && sendingRef.current)) return;
    tearingRef.current = true;
    const torn = targetRows;
    const acquired = torn.filter((row) => Boolean(row.book));
    const reduced = prefersReducedMotion();

    if (reduced) {
      try {
        onDone(torn);
      } finally {
        // Clear on the next tick so same-frame double-clicks stay blocked while future receipts still tear cleanly.
        schedule(() => {
          tearingRef.current = false;
        }, 0);
      }
      return;
    }

    setTearing(true);
    try {
      playReceiptTear();
      if (acquired.length > 0) {
        timers.current.forEach((id) => window.clearTimeout(id));
        timers.current = [];
        const seq = ++pileSeq.current;
        const allKindle = reason === 'kindle' || acquired.every((r) => Boolean(r.book && isOnKindle(r.book)));
        const { run, lastLandMs } = buildPile(acquired, seq, allKindle ? 'Sent to Kindle ✓' : 'Shelved ✓');
        setPile(run);
        run.books.forEach((b, i) => {
          schedule(() => playBookDrop(i), b.puffDelayMs);
        });
        schedule(() => {
          setPile((cur) => (cur && cur.id === seq ? { ...cur, clearing: true } : cur));
        }, lastLandMs + 1350);
        schedule(() => {
          setPile((cur) => (cur && cur.id === seq ? null : cur));
        }, lastLandMs + 1950);
      }

      schedule(() => {
        try {
          onDone(torn);
        } finally {
          tearingRef.current = false;
          setTearing(false);
        }
      }, TEAR_MS);
    } catch (err) {
      tearingRef.current = false;
      setTearing(false);
      throw err;
    }
  };

  const send = async () => {
    if (sendingRef.current || sending !== '' || tearingRef.current || tearing || unsent.length === 0 || offline) return;
    sendingRef.current = true;
    const batch = unsent;
    setSending('Sending…');
    let failed: string[] | null = null;
    try {
      failed = await onSend(batch, (at) =>
        setSending(batch.length > 1 ? `Sending ${at} of ${batch.length}…` : 'Sending…')
      );
    } finally {
      sendingRef.current = false;
      setSending('');
    }
    if (failed === null) return;
    const latestRows = rowsRef.current;
    const sentIds = new Set(batch.map((b) => b.id).filter((id) => !failed.includes(id)));
    const hasRunning = latestRows.some((r) => r.job && isActiveJob(r.job));
    const hasFailures = latestRows.some((r) => !r.book && r.job?.status === 'failed');
    const hasMoreUnsent = latestRows.some((r) => r.book?.epub_path && !isOnKindle(r.book) && !sentIds.has(r.book.id));
    if (failed.length === 0 && !hasRunning && !hasFailures && !hasMoreUnsent) {
      tearOff('kindle', latestRows);
    }
  };

  const place =
    'receipt fixed z-[38] right-3.5 md:right-6 bottom-[calc(74px+env(safe-area-inset-bottom,0px))] md:bottom-6';

  const pileOverlay = pile && (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-[39] right-3.5 md:right-6 bottom-[calc(74px+env(safe-area-inset-bottom,0px))] md:bottom-6 w-[230px] max-w-[calc(100vw-28px)]"
      style={{ height: Math.max(120, pile.topY + 64) }}
    >
      <div className={`spine-pile-group relative w-full h-full ${pile.clearing ? 'clearing' : ''}`}>
        {pile.books.map((b) => (
          <React.Fragment key={b.key}>
            <div
              className="spine-pile-puff"
              style={
                {
                  bottom: `${Math.max(0, b.bottom - 1)}px`,
                  '--puff-delay': `${b.puffDelayMs}ms`
                } as React.CSSProperties
              }
            />
            <div
              className="spine-pile-book"
              style={
                {
                  width: `min(${b.width}px, calc(100vw - 32px))`,
                  height: `${b.height}px`,
                  bottom: `${b.bottom}px`,
                  '--spine-col': b.color,
                  '--ox': `${b.ox}px`,
                  '--air-rot': `${b.airRot}deg`,
                  '--end-rot': `${b.endRot}deg`,
                  '--drop-delay': `${b.delayMs}ms`
                } as React.CSSProperties
              }
            >
              <span className="spine-pile-pages" />
              <span className="font-serif-editorial text-[11.5px] font-medium tracking-[0.03em] text-[#efe4cf] truncate pl-1.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.55)]">
                {b.title}
              </span>
              {b.author && (
                <span className="font-mono-editorial text-[8.5px] tracking-[0.08em] uppercase text-[#efe4cf]/70 whitespace-nowrap shrink-0 pr-1">
                  {b.author}
                </span>
              )}
            </div>
          </React.Fragment>
        ))}

        <div
          className="spine-pile-slip"
          style={
            {
              bottom: `${pile.topY + 2}px`,
              '--slip-delay': `${pile.slipDelayMs}ms`
            } as React.CSSProperties
          }
        >
          <div className="font-semibold tracking-[0.08em] uppercase text-[#a8385f]">{pile.stamp}</div>
          <div className="text-[#6f6a62] tabular-nums">
            {pile.totalCount} {pile.totalCount === 1 ? 'vol' : 'vols'}
          </div>
        </div>
      </div>
    </div>
  );

  if (rows.length === 0) {
    return pileOverlay;
  }

  if (!open) {
    return (
      <>
        {pileOverlay}
        <button
          type="button"
          onClick={() => onOpen(true)}
          aria-expanded={false}
          style={shadow}
          className={`${place} inline-flex items-center gap-2.5 h-11 p-1.5 pr-3.5 bg-[#f3efe8] hover:bg-[#f7f4ee] text-[#171614] border border-[#171614]/10 rounded-[14px] font-mono-editorial text-[11px] whitespace-nowrap cursor-pointer transition-colors`}
        >
          <span className="shrink-0 w-8 h-8 rounded-lg bg-[#a8385f]/10 grid place-items-center text-[#a8385f]">
            <Receipt size={16} />
          </span>
          <span>
            {count}
            {running > 0 && <span className="text-[#6f6a62]"> · {running} downloading</span>}
          </span>
        </button>
      </>
    );
  }

  return (
    <>
      {pileOverlay}
      <section
        aria-label="Your receipt"
        style={shadow}
        className={`${place} receipt-paper ${tearing ? 'receipt-tearing' : ''} w-[260px] max-w-[calc(100vw-24px)] md:w-[272px]`}
      >
      <div className="bg-[#f3efe8] text-[#171614] rounded-t-[12px] md:rounded-t-[14px] font-mono-editorial text-[11px] tabular-nums">
        <div className="flex justify-between items-center gap-2 pl-3.5 pr-1.5 py-1.5 md:pl-4 md:pr-2 md:py-2 text-[#6f6a62] border-b border-dashed border-[#171614]/20">
          <span>folio</span>
          {/* A phone has no room for the total's own row. */}
          <span className="md:hidden ml-auto font-semibold text-[#171614]">
            {count}
            {bytes > 0 && ` · ${sizeLabel(bytes)}`}
          </span>
          <button
            type="button"
            onClick={() => onOpen(false)}
            aria-label="Fold the receipt away"
            aria-expanded={true}
            className="shrink-0 grid place-items-center w-8 h-8 rounded-[6px] bg-transparent hover:bg-[#171614]/[0.07] border-0 text-[#6f6a62] hover:text-[#171614] cursor-pointer transition-colors"
          >
            <CaretDown size={14} />
          </button>
        </div>

        <div className="px-3.5 md:px-4 pb-2.5 md:pb-3.5">
        <ul
          ref={list}
          // A line has no height yet when it is added, so look again once it has unrolled.
          onAnimationEnd={showNewest}
          aria-live="polite"
          className="list-none m-0 p-0 max-h-[96px] md:max-h-[min(34dvh,280px)] overflow-y-auto overscroll-contain no-scrollbar"
        >
          {rows.map((row) => {
            const { entry, job, book } = row;
            const failed = !book && job?.status === 'failed';
            const status = statusOf(row);
            const titleText = book?.title || job?.title || entry.title;
            const authorText = book?.author || job?.author || entry.author;
            const canOpen = Boolean(book && onOpenBook);
            return (
              <li key={entry.id} className="receipt-line">
                <div className="min-h-0 overflow-hidden">
                  <div className="flex items-start justify-between gap-3 pt-1.5 md:pt-2.5">
                    {canOpen && book ? (
                      <button
                        type="button"
                        onClick={() => onOpenBook?.(book.id)}
                        aria-label={`Open ${titleText}`}
                        className="group min-w-0 flex-1 text-left bg-transparent border-0 p-0 cursor-pointer text-[#171614]"
                      >
                        <div className="font-sans font-bold text-[12.5px] leading-[1.2] tracking-[-0.01em] uppercase line-clamp-1 md:line-clamp-2 group-hover:text-[#a8385f] transition-colors">
                          {titleText}
                        </div>
                        <div className="font-sans max-md:hidden text-[11px] text-[#6f6a62] truncate">
                          {authorText}
                        </div>
                      </button>
                    ) : (
                      <div className="min-w-0">
                        <div className="font-sans font-bold text-[12.5px] leading-[1.2] tracking-[-0.01em] uppercase line-clamp-1 md:line-clamp-2">
                          {titleText}
                        </div>
                        <div className="font-sans max-md:hidden text-[11px] text-[#6f6a62] truncate">
                          {authorText}
                        </div>
                      </div>
                    )}
                    {status === 'On Kindle ✓' ? (
                      <span className="whitespace-nowrap shrink-0 bg-[#a8385f] text-[#f4f1ea] text-[10px] font-semibold px-2 py-0.5 rounded-full">
                        {status}
                      </span>
                    ) : (
                      <span className={`whitespace-nowrap shrink-0 tabular-nums ${failed ? 'text-[#a8385f]' : ''}`}>{status}</span>
                    )}
                  </div>
                  {failed && (
                    <div className="font-sans text-[11px] leading-snug text-[#a8385f] md:mt-1 max-md:flex max-md:gap-2">
                      <span className="max-md:truncate">{job.error || 'The download failed.'}</span>{' '}
                      {entry.item && (
                        <button
                          type="button"
                          disabled={offline}
                          title={offline ? 'Connect to the server to retry' : undefined}
                          onClick={() => onRetry(row)}
                          className="bg-transparent border-0 p-0 font-semibold text-[#171614] underline underline-offset-2 cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-default"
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

        <div className="flex items-center gap-2 mt-2.5 pt-2.5 border-t border-dashed border-[#171614]/20 md:mt-3 md:pt-0 md:border-t-0">
          {files.length > 0 && unsent.length === 0 ? (
            <span className="flex-1 whitespace-nowrap font-sans text-[12.5px] text-[#6f6a62]">Sent to your Kindle</span>
          ) : (
            <button
              type="button"
              onClick={send}
              disabled={unsent.length === 0 || sending !== '' || tearing || offline}
              title={offline ? 'Connect to the server to send to Kindle' : undefined}
              className="flex-1 h-9 md:h-10 px-3.5 whitespace-nowrap bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 disabled:cursor-default text-[#f4f1ea] font-sans text-[12.5px] font-medium rounded-full border-0 cursor-pointer transition-colors"
            >
              {sending || (offline ? 'Offline' : unsent.length > 1 ? `Send ${unsent.length} to Kindle` : 'Send to Kindle')}
            </button>
          )}
          <button
            type="button"
            onClick={() => tearOff('done')}
            disabled={sending !== '' || tearing}
            title={running > 0 ? 'Puts the receipt away. The downloads carry on.' : 'Puts the receipt away. The books stay on your shelf.'}
            className="h-9 md:h-10 px-3.5 bg-transparent border border-[#171614]/25 hover:border-[#171614] disabled:opacity-45 text-[#171614] font-sans text-[12.5px] rounded-full cursor-pointer transition-colors"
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
      </div>

      {/* Crisp Vector Perforated Tear Edge */}
      <svg className="block w-full h-[7px]" viewBox="0 0 240 8" preserveAspectRatio="none" aria-hidden="true">
        <polygon
          fill="#f3efe8"
          points="0,0 240,0 240,1 234,7 228,1 222,7 216,1 210,7 204,1 198,7 192,1 186,7 180,1 174,7 168,1 162,7 156,1 150,7 144,1 138,7 132,1 126,7 120,1 114,7 108,1 102,7 96,1 90,7 84,1 78,7 72,1 66,7 60,1 54,7 48,1 42,7 36,1 30,7 24,1 18,7 12,1 6,7 0,1"
        />
      </svg>
    </section>
    </>
  );
};
