import React, { useId, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, BookOpen, DownloadSimple } from '@phosphor-icons/react';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { isOnKindle } from '../format';
import type { Book } from '../types';

export interface LedgerViewProps {
  books: Book[];
  onOpenBook: (book: Book) => void;
  onNotify: (msg: string) => void;
  /** Quick update callback used to mark lent books returned. */
  onQuickUpdateBook?: (book: Book, patch: Partial<Book>) => Promise<void>;
  /** Optional dedicated callback for marking a lent book returned. */
  onReturnBook?: (book: Book) => Promise<void>;
  offline?: boolean;
}

function yearOfFinished(book: Book): string {
  const m = String(book.finished_at || '').match(/^(\d{4})/);
  if (m) return m[1];
  const created = String(book.created_at || '').match(/^(\d{4})/);
  return created ? created[1] : String(new Date().getFullYear());
}

function shortDate(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mo = months[Number(m[2]) - 1];
  return mo ? `${Number(m[3])} ${mo}` : iso;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  if (w <= 0 || h <= 0) return;
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitEllipsis(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, force = false): string {
  if (!force && ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '…';
  let trimmed = text.trimEnd();
  while (trimmed.length > 0 && ctx.measureText(trimmed + ellipsis).width > maxWidth) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  return trimmed ? trimmed + ellipsis : ellipsis;
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 2): string[] {
  if (maxLines <= 0 || maxWidth <= 0) return [];
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';

  for (const rawWord of words) {
    let word = rawWord;
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth) {
      line = test;
      continue;
    }

    if (line) {
      if (lines.length === maxLines - 1) {
        lines.push(fitEllipsis(ctx, line, maxWidth, true));
        return lines;
      }
      lines.push(line);
      line = '';
    }

    if (ctx.measureText(word).width <= maxWidth) {
      line = word;
      continue;
    }

    while (word.length > 0 && ctx.measureText(word).width > maxWidth) {
      if (lines.length === maxLines - 1) {
        lines.push(fitEllipsis(ctx, word, maxWidth, true));
        return lines;
      }
      let cut = Math.max(1, word.length - 1);
      while (cut > 1 && ctx.measureText(word.slice(0, cut)).width > maxWidth) {
        cut--;
      }
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    line = word;
  }

  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}

/** Deterministic archival cotton-paper grain tile for HiDPI PNG broadsheet exports. */
function makePaperGrainPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  const tile = document.createElement('canvas');
  tile.width = 128;
  tile.height = 128;
  const gctx = tile.getContext('2d');
  if (!gctx) return null;
  const img = gctx.createImageData(128, 128);
  const data = img.data;
  let seed = 0x5f3759df;
  for (let i = 0; i < data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = seed >>> 24;
    if (v < 96) {
      data[i] = 28;
      data[i + 1] = 24;
      data[i + 2] = 19;
      data[i + 3] = Math.round((96 - v) * 0.14);
    } else if (v > 220) {
      data[i] = 255;
      data[i + 1] = 252;
      data[i + 2] = 245;
      data[i + 3] = Math.round((v - 220) * 0.2);
    }
  }
  gctx.putImageData(img, 0, 0);
  return ctx.createPattern(tile, 'repeat');
}

function drawCornerAccent(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  dx: 1 | -1,
  dy: 1 | -1
) {
  ctx.strokeStyle = 'rgba(23, 22, 20, 0.36)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y + dy * 14);
  ctx.lineTo(x, y);
  ctx.lineTo(x + dx * 14, y);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(168, 56, 95, 0.55)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + dx * 4, y + dy * 11);
  ctx.lineTo(x + dx * 4, y + dy * 4);
  ctx.lineTo(x + dx * 11, y + dy * 4);
  ctx.stroke();
}

export const LedgerView: React.FC<LedgerViewProps> = ({
  books,
  onOpenBook,
  onNotify,
  onQuickUpdateBook,
  onReturnBook,
  offline = false
}) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const grainId = `folio-paper-grain-${uid}`;

  const currentYear = String(new Date().getFullYear());
  const finishedAll = useMemo(() => books.filter((b) => b.reading_status === 'finished'), [books]);

  const years = useMemo(() => {
    const set = new Set<string>([currentYear]);
    for (const b of finishedAll) set.add(yearOfFinished(b));
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [finishedAll, currentYear]);

  const [selectedYear, setSelectedYear] = useState<string>(years[0] || currentYear);
  const [inspectedSpineId, setInspectedSpineId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const effectiveYear = years.includes(selectedYear) ? selectedYear : years[0] || currentYear;
  const yearOptions = useMemo<FolioSelectOption[]>(
    () => years.map((yr) => ({ value: yr, label: `Edition ${yr}` })),
    [years]
  );

  const [returningIds, setReturningIds] = useState<ReadonlySet<string>>(() => new Set());
  const returningGuardRef = useRef<Set<string>>(new Set());

  const finishedYear = useMemo(
    () =>
      finishedAll
        .filter((b) => yearOfFinished(b) === effectiveYear)
        .sort((a, b) => String(b.finished_at || b.created_at).localeCompare(String(a.finished_at || a.created_at))),
    [finishedAll, effectiveYear]
  );

  const inspectedSpine = useMemo(
    () => (inspectedSpineId ? finishedYear.find((b) => b.id === inspectedSpineId) ?? null : null),
    [finishedYear, inspectedSpineId]
  );

  const readingNow = useMemo(() => books.filter((b) => b.reading_status === 'reading'), [books]);
  const lentOut = useMemo(() => books.filter((b) => Boolean(b.lent_to.trim())), [books]);

  const totalPages = useMemo(
    () => finishedYear.reduce((sum, b) => sum + (Number(b.pages) || 0), 0),
    [finishedYear]
  );
  const kindleCount = useMemo(() => books.filter(isOnKindle).length, [books]);

  const quotes = useMemo(
    () => finishedYear.filter((b) => Boolean(b.marginalia.trim())).slice(0, 4),
    [finishedYear]
  );

  const canMarkReturned = Boolean(onReturnBook || onQuickUpdateBook);

  const handleReturnBook = async (book: Book) => {
    if (!canMarkReturned || offline) return;
    if (returningGuardRef.current.has(book.id)) return;
    returningGuardRef.current.add(book.id);
    setReturningIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    try {
      if (onReturnBook) {
        await onReturnBook(book);
      } else if (onQuickUpdateBook) {
        await onQuickUpdateBook(book, { lent_to: '', lent_at: '' });
      }
    } finally {
      returningGuardRef.current.delete(book.id);
      setReturningIds((prev) => {
        if (!prev.has(book.id)) return prev;
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  const exportBroadsheetPng = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      if (typeof document !== 'undefined' && document.fonts?.ready) {
        await document.fonts.ready;
      }

      const width = 1200;
      const scale = 2;
      const shownRows = finishedYear.slice(0, 14);
      const overflowCount = Math.max(0, finishedYear.length - 14);
      const overflowHeight = overflowCount > 0 ? 32 : 0;
      const quoteBlockHeight = quotes.length > 0 ? 120 + quotes.length * 68 : 0;
      const height = Math.max(980, 560 + shownRows.length * 46 + overflowHeight + quoteBlockHeight + 90);

      const canvas = document.createElement('canvas');
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');

      // Archival cream paper ground + fine 1:1 HiDPI procedural paper grain
      ctx.fillStyle = '#f3efe8';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const grain = makePaperGrainPattern(ctx);
      if (grain) {
        ctx.fillStyle = grain;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }

      ctx.scale(scale, scale);

      // Subtle double border frame + crisp letterpress double-hairline corners
      ctx.strokeStyle = 'rgba(23, 22, 20, 0.18)';
      ctx.lineWidth = 2;
      ctx.strokeRect(36, 36, width - 72, height - 72);
      ctx.strokeStyle = 'rgba(168, 56, 95, 0.35)';
      ctx.lineWidth = 1;
      ctx.strokeRect(44, 44, width - 88, height - 88);

      drawCornerAccent(ctx, 52, 52, 1, 1);
      drawCornerAccent(ctx, width - 52, 52, -1, 1);
      drawCornerAccent(ctx, 52, height - 52, 1, -1);
      drawCornerAccent(ctx, width - 52, height - 52, -1, -1);

      const pad = 76;
      const contentW = width - pad * 2;
      let y = 96;

      // Top metadata strip
      ctx.fillStyle = '#a8385f';
      ctx.font = '600 15px "Geist Mono", ui-monospace, monospace';
      ctx.fillText(`EDITION ${effectiveYear}`, pad, y);
      ctx.fillStyle = '#6f6a62';
      ctx.textAlign = 'right';
      ctx.fillText(`${books.length} VOLUMES ON THE SHELVES`, width - pad, y);
      ctx.textAlign = 'left';

      y += 16;
      ctx.fillStyle = '#171614';
      ctx.fillRect(pad, y, contentW, 2.5);
      y += 58;

      // Broadsheet masthead
      ctx.font = 'italic 700 54px "Source Serif 4", Georgia, serif';
      ctx.fillStyle = '#171614';
      ctx.textAlign = 'center';
      ctx.fillText('The Folio Ledger', width / 2, y);
      y += 28;
      ctx.font = 'italic 400 20px "Source Serif 4", Georgia, serif';
      ctx.fillStyle = '#5c564e';
      ctx.fillText(`A personal reading broadsheet for ${effectiveYear}`, width / 2, y);
      ctx.textAlign = 'left';

      y += 26;
      ctx.fillStyle = 'rgba(23, 22, 20, 0.25)';
      ctx.fillRect(pad, y, contentW, 1);
      y += 30;

      // 4-column stat strip
      const stats = [
        { label: 'FINISHED', value: String(finishedYear.length) },
        { label: 'PAGES READ', value: totalPages.toLocaleString() },
        { label: 'READING NOW', value: String(readingNow.length) },
        { label: 'ON KINDLE', value: String(kindleCount) }
      ];
      const colW = contentW / 4;
      stats.forEach((st, i) => {
        const cx = pad + i * colW + colW / 2;
        ctx.textAlign = 'center';
        ctx.font = '600 36px "Source Serif 4", Georgia, serif';
        ctx.fillStyle = i === 0 ? '#a8385f' : '#171614';
        ctx.fillText(st.value, cx, y + 26);
        ctx.font = '600 12px "Geist Mono", ui-monospace, monospace';
        ctx.fillStyle = '#6f6a62';
        ctx.fillText(st.label, cx, y + 50);
      });
      ctx.textAlign = 'left';
      y += 72;

      ctx.fillStyle = 'rgba(23, 22, 20, 0.22)';
      ctx.fillRect(pad, y, contentW, 1);
      y += 28;

      // Colorful spine palette strip of finished books
      if (finishedYear.length > 0) {
        ctx.font = '600 12px "Geist Mono", ui-monospace, monospace';
        ctx.fillStyle = '#6f6a62';
        ctx.fillText('SPINES FINISHED THIS YEAR', pad, y);
        y += 14;
        const barH = 44;
        const gap =
          finishedYear.length > 300
            ? 0
            : finishedYear.length > 150
              ? 0.5
              : finishedYear.length > 60
                ? 1
                : finishedYear.length > 35
                  ? 2
                  : 3;
        const totalGap = Math.max(0, finishedYear.length - 1) * gap;
        const availW = Math.max(0, contentW - totalGap);
        const minSegW = Math.min(12, availW / finishedYear.length);
        const flexW = Math.max(0, availW - minSegW * finishedYear.length);
        const totalBookPages = finishedYear.reduce((s, b) => s + Math.max(80, b.pages || 260), 0);
        let sx = pad;
        for (const b of finishedYear) {
          if (sx >= width - pad) break;
          const share = Math.max(80, b.pages || 260) / totalBookPages;
          const segW = minSegW + share * flexW;
          const drawW = Math.min(segW, width - pad - sx);
          if (drawW <= 0) break;
          ctx.fillStyle = b.spine_color || '#7d1d1c';
          if (drawW >= 3) {
            drawRoundedRect(ctx, sx, y, drawW, barH, Math.min(3, drawW / 2));
            ctx.fill();
          } else {
            ctx.fillRect(sx, y, drawW, barH);
          }
          if (drawW >= 8) {
            ctx.fillStyle = 'rgba(232, 217, 190, 0.45)';
            ctx.fillRect(sx + 3, y + 7, drawW - 6, 1.5);
            ctx.fillRect(sx + 3, y + barH - 8, drawW - 6, 1.5);
          }
          sx += drawW + gap;
        }
        y += barH + 34;
      }

      // Finished volumes ledger
      ctx.font = '600 12px "Geist Mono", ui-monospace, monospace';
      ctx.fillStyle = '#a8385f';
      ctx.fillText(`VOLUMES COMPLETED (${finishedYear.length})`, pad, y);
      y += 22;

      if (finishedYear.length === 0) {
        ctx.font = 'italic 19px "Source Serif 4", Georgia, serif';
        ctx.fillStyle = '#6f6a62';
        ctx.fillText(`No books marked finished in ${effectiveYear} yet.`, pad, y + 18);
        y += 50;
      } else {
        shownRows.forEach((b, idx) => {
          ctx.fillStyle = b.spine_color || '#7d1d1c';
          ctx.fillRect(pad, y + 3, 6, 22);

          ctx.font = '500 13px "Geist Mono", ui-monospace, monospace';
          const meta = [shortDate(b.finished_at), b.pages > 0 ? `${b.pages} pp.` : ''].filter(Boolean).join(' · ');
          const metaW = meta ? ctx.measureText(meta).width : 0;
          const maxTextW = Math.max(240, contentW - 18 - metaW - 24);

          ctx.font = 'italic 600 20px "Source Serif 4", Georgia, serif';
          ctx.fillStyle = '#171614';
          ctx.fillText(fitEllipsis(ctx, b.title, maxTextW), pad + 18, y + 20);

          ctx.font = '400 14px "Geist", -apple-system, sans-serif';
          ctx.fillStyle = '#5c564e';
          ctx.fillText(fitEllipsis(ctx, b.author || 'Unknown Author', maxTextW), pad + 18, y + 38);

          if (meta) {
            ctx.textAlign = 'right';
            ctx.font = '500 13px "Geist Mono", ui-monospace, monospace';
            ctx.fillStyle = '#6f6a62';
            ctx.fillText(meta, width - pad, y + 22);
            ctx.textAlign = 'left';
          }

          y += 46;
          if (idx < shownRows.length - 1) {
            ctx.fillStyle = 'rgba(23, 22, 20, 0.08)';
            ctx.fillRect(pad, y - 4, contentW, 1);
          }
        });

        if (overflowCount > 0) {
          ctx.font = 'italic 500 15px "Source Serif 4", Georgia, serif';
          ctx.fillStyle = '#5c564e';
          ctx.fillText(
            `+ ${overflowCount} more ${overflowCount === 1 ? 'volume' : 'volumes'}`,
            pad + 18,
            y + 18
          );
          y += 32;
        }
      }

      // Marginalia quotes
      if (quotes.length > 0) {
        y += 24;
        ctx.fillStyle = 'rgba(23, 22, 20, 0.22)';
        ctx.fillRect(pad, y, contentW, 1);
        y += 28;
        ctx.font = '600 12px "Geist Mono", ui-monospace, monospace';
        ctx.fillStyle = '#a8385f';
        ctx.fillText('MARGINALIA & NOTES', pad, y);
        y += 24;
        quotes.forEach((b) => {
          ctx.font = 'italic 17px "Source Serif 4", Georgia, serif';
          ctx.fillStyle = '#171614';
          const lines = wrapText(ctx, `“${b.marginalia.trim()}”`, contentW - 12, 2);
          lines.forEach((ln) => {
            ctx.fillText(ln, pad + 8, y);
            y += 22;
          });
          ctx.font = '600 12px "Geist Mono", ui-monospace, monospace';
          ctx.fillStyle = '#6f6a62';
          const attr = b.author ? `— ${b.title} (${b.author})` : `— ${b.title}`;
          ctx.fillText(fitEllipsis(ctx, attr, contentW - 16), pad + 8, y);
          y += 24;
        });
      }

      // Footer (WCAG AA #5c564e on #f3efe8 cream paper)
      ctx.font = '500 11px "Geist Mono", ui-monospace, monospace';
      ctx.fillStyle = '#5c564e';
      ctx.textAlign = 'center';
      ctx.fillText('PRINTED BY FOLIO · PERSONAL LIBRARY LEDGER', width / 2, height - 56);

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png');
      });

      const filename = `folio-ledger-${effectiveYear}.png`;
      const file = typeof File !== 'undefined' ? new File([blob], filename, { type: 'image/png' }) : null;
      if (
        file &&
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        navigator.canShare?.({ files: [file] })
      ) {
        try {
          await navigator.share({ files: [file], title: `The Folio Ledger — ${effectiveYear}` });
          onNotify(`Shared ${filename}`);
          return;
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') return;
        }
      }

      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        onNotify(`Saved ${filename}`);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      onNotify('Could not export the broadsheet image.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="folio-page">
      <header className="folio-page-header">
        <div>
          <div className="folio-eyebrow">YEAR IN BOOKS</div>
          <h1 className="folio-page-title">
            The reading{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">ledger.</em>
          </h1>
        </div>
      </header>

      <div className="flex items-center justify-between sm:justify-end gap-2 flex-wrap mb-5">
        <FolioSelect
          variant="compact"
          align="right"
          menuMinWidth={150}
          value={effectiveYear}
          onChange={setSelectedYear}
          options={yearOptions}
          ariaLabel="Choose broadsheet year"
          triggerClassName="font-mono-editorial"
        />

        <button
          type="button"
          disabled={exporting}
          onClick={() => void exportBroadsheetPng()}
          className="touch-target inline-flex items-center gap-1.5 h-11 md:h-9 bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-60 text-[#f4f1ea] text-[12px] font-medium px-3.5 rounded-lg border-0 cursor-pointer transition-colors"
        >
          <DownloadSimple size={14} weight="bold" aria-hidden="true" />
          {exporting ? 'Preparing PNG…' : 'Save broadsheet PNG'}
        </button>
      </div>

      {/* Active Desk Cards (ABOVE the archival paper broadsheet on both desktop and mobile) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch mb-6">
        {/* Card 1: On the Reading Desk */}
        <div className="h-full flex flex-col bg-[#1e1d1b] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2 pb-2.5 mb-3 border-b border-[#f4f1ea]/10">
            <span className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#e2729b] flex items-center gap-1.5">
              <BookOpen size={12} aria-hidden="true" /> On the Reading Desk
            </span>
            <span className="font-mono-editorial text-[10.5px] text-[#968f84] tabular-nums">
              {readingNow.length}
            </span>
          </div>

          {readingNow.length === 0 ? (
            <div className="flex-1 flex flex-col justify-center py-4">
              <p className="font-serif-editorial italic text-[14.5px] text-[#c9c4ba] m-0">
                Your reading desk is clear.
              </p>
              <p className="font-mono-editorial text-[10px] tracking-[0.06em] text-[#8c8579] mt-1.5 mb-0">
                Mark a volume Reading in the Journal or Shelves to keep it open here.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 flex-1">
              {readingNow.map((b) => {
                const pct = Math.max(0, Math.min(100, Math.round(b.reading_progress || 0)));
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => onOpenBook(b)}
                    className="touch-target w-full min-h-11 md:min-h-0 bg-transparent hover:bg-[#262421] border-0 rounded-lg px-2.5 py-2 text-left flex items-center gap-3 cursor-pointer transition-colors group"
                  >
                    <span
                      aria-hidden="true"
                      className="w-2 h-7 rounded-[2px] shrink-0"
                      style={{ background: b.spine_color || '#7d1d1c' }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-serif-editorial italic text-[15px] leading-snug text-[#f4f1ea] group-hover:text-[#e2729b] truncate transition-colors">
                        {b.title}
                      </div>
                      <div className="text-[11.5px] text-[#968f84] truncate">{b.author}</div>
                    </div>
                    {pct > 0 && (
                      <div className="flex items-center gap-2 shrink-0">
                        <div className="hidden sm:block w-12 h-1 rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                          <div className="h-full rounded-full bg-[#e2729b]" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="font-mono-editorial text-[10.5px] text-[#e2729b] tabular-nums">
                          {pct}%
                        </span>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Card 2: Lent Out */}
        <div className="h-full flex flex-col bg-[#1e1d1b] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2 pb-2.5 mb-3 border-b border-[#f4f1ea]/10">
            <span className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#e4cfa5] flex items-center gap-1.5">
              <ArrowUpRight size={12} aria-hidden="true" /> Lent Out
            </span>
            <span className="font-mono-editorial text-[10.5px] text-[#968f84] tabular-nums">
              {lentOut.length}
            </span>
          </div>

          {lentOut.length === 0 ? (
            <div className="flex-1 flex flex-col justify-center py-4">
              <p className="font-serif-editorial italic text-[14.5px] text-[#c9c4ba] m-0">
                Every physical copy is on its shelf.
              </p>
              <p className="font-mono-editorial text-[10px] tracking-[0.06em] text-[#8c8579] mt-1.5 mb-0">
                Books you lend out appear here with borrower and due-slip dates.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 flex-1">
              {lentOut.map((b) => {
                const isReturning = returningIds.has(b.id);
                const lentDate = shortDate(b.lent_at);
                return (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 hover:bg-[#262421]/70 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenBook(b)}
                      className="touch-target flex-1 min-w-0 bg-transparent border-0 p-0 text-left flex items-center gap-3 cursor-pointer group"
                    >
                      <span
                        aria-hidden="true"
                        className="w-2 h-7 rounded-[2px] shrink-0"
                        style={{ background: b.spine_color || '#7d1d1c' }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-serif-editorial italic text-[15px] leading-snug text-[#f4f1ea] group-hover:text-[#e2729b] truncate transition-colors">
                          {b.title}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11.5px] text-[#968f84] min-w-0">
                          <span className="truncate">{b.lent_to}</span>
                          {lentDate && (
                            <span className="font-mono-editorial text-[10px] text-[#8c8579] tabular-nums shrink-0">
                              · {lentDate}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>

                    {canMarkReturned ? (
                      <button
                        type="button"
                        disabled={isReturning || offline}
                        title={offline ? 'Requires server connection' : undefined}
                        onClick={() => handleReturnBook(b)}
                        className="touch-target shrink-0 h-11 md:h-7 min-w-11 px-3 md:px-2.5 rounded-md bg-[#f3efe8] hover:bg-white border-0 text-[#171614] font-mono-editorial text-[10px] font-semibold uppercase tracking-[0.06em] cursor-pointer disabled:opacity-55 disabled:cursor-default transition-colors"
                      >
                        {isReturning ? 'Saving…' : 'Returned'}
                      </button>
                    ) : (
                      <span className="font-mono-editorial text-[10.5px] px-2 py-0.5 rounded bg-[#f3efe8]/10 text-[#f3efe8] shrink-0">
                        {b.lent_to}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Archival Cream Paper Broadsheet */}
      <article className="relative overflow-hidden bg-[#f3efe8] text-[#171614] rounded-xl p-5 sm:p-8 shadow-2xl border border-[#171614]/15">
        {/* Subtle monochrome SVG archival paper grain (4% opacity) */}
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 w-full h-full opacity-[0.04] mix-blend-multiply"
        >
          <filter id={grainId}>
            <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" stitchTiles="stitch" />
            <feColorMatrix type="saturate" values="0" />
          </filter>
          <rect width="100%" height="100%" filter={`url(#${grainId})`} />
        </svg>

        <div className="relative border border-[#a8385f]/30 rounded-lg p-4 sm:p-7">
          {/* Crisp letterpress double-hairline corners */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1 left-1 w-2.5 h-2.5 border-t-2 border-l-2 border-[#171614]/35"
          >
            <span className="block w-1.5 h-1.5 mt-[2px] ml-[2px] border-t border-l border-[#a8385f]/55" />
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1 right-1 w-2.5 h-2.5 border-t-2 border-r-2 border-[#171614]/35"
          >
            <span className="block w-1.5 h-1.5 mt-[2px] ml-auto mr-[2px] border-t border-r border-[#a8385f]/55" />
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 left-1 w-2.5 h-2.5 border-b-2 border-l-2 border-[#171614]/35 flex items-end"
          >
            <span className="block w-1.5 h-1.5 mb-[2px] ml-[2px] border-b border-l border-[#a8385f]/55" />
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 right-1 w-2.5 h-2.5 border-b-2 border-r-2 border-[#171614]/35 flex items-end justify-end"
          >
            <span className="block w-1.5 h-1.5 mb-[2px] mr-[2px] border-b border-r border-[#a8385f]/55" />
          </span>

          {/* Masthead */}
          <div className="flex items-center justify-between font-mono-editorial text-[10px] tracking-[0.14em] uppercase pb-2 border-b-2 border-[#171614] tabular-nums">
            <span className="text-[#a8385f] font-semibold">EDITION {effectiveYear}</span>
            <span className="text-[#5c564e]">{books.length} VOLUMES CATALOGUED</span>
          </div>

          <header className="text-center py-5 border-b border-[#171614]/20">
            <h2 className="font-serif-editorial italic font-bold text-[32px] sm:text-[42px] leading-none tracking-[-0.02em] m-0">
              The Folio Ledger
            </h2>
            <p className="font-serif-editorial italic text-[14px] text-[#5c564e] mt-1.5 mb-0">
              Volumes finished, pages turned, and notes kept in {effectiveYear}.
            </p>
          </header>

          {/* 4-column Stats Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 py-4 border-b border-[#171614]/15 text-center tabular-nums">
            <div>
              <div className="font-serif-editorial font-bold text-[28px] leading-none text-[#a8385f] tabular-nums">
                {finishedYear.length}
              </div>
              <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#5c564e] mt-1">
                Finished
              </div>
            </div>
            <div>
              <div className="font-serif-editorial font-bold text-[28px] leading-none text-[#171614] tabular-nums">
                {totalPages.toLocaleString()}
              </div>
              <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#5c564e] mt-1">
                Pages Read
              </div>
            </div>
            <div>
              <div className="font-serif-editorial font-bold text-[28px] leading-none text-[#171614] tabular-nums">
                {readingNow.length}
              </div>
              <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#5c564e] mt-1">
                Reading Now
              </div>
            </div>
            <div>
              <div className="font-serif-editorial font-bold text-[28px] leading-none text-[#171614] tabular-nums">
                {kindleCount}
              </div>
              <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#5c564e] mt-1">
                On Kindle
              </div>
            </div>
          </div>

          {/* Colorful Spine Palette Bar + Live Hover/Focus Callout Strip */}
          {finishedYear.length > 0 && (
            <div className="py-5 border-b border-[#171614]/15">
              <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#5c564e] mb-2">
                Spines Completed in {effectiveYear}
              </div>
              <div
                onMouseLeave={() => setInspectedSpineId(null)}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setInspectedSpineId(null);
                  }
                }}
                className="flex gap-1 w-full overflow-x-auto no-scrollbar pt-1.5 pb-1 -mt-1.5"
              >
                {finishedYear.map((b) => {
                  const active = inspectedSpine?.id === b.id;
                  const finishedStr = shortDate(b.finished_at);
                  const ariaParts = [
                    b.title,
                    b.author ? `by ${b.author}` : '',
                    finishedStr ? `finished ${finishedStr}` : '',
                    b.pages > 0 ? `${b.pages} pages` : ''
                  ].filter(Boolean);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => onOpenBook(b)}
                      onMouseEnter={() => setInspectedSpineId(b.id)}
                      onFocus={() => setInspectedSpineId(b.id)}
                      aria-label={ariaParts.join(', ')}
                      title={`${b.title} — ${b.author}${b.pages > 0 ? ` (${b.pages} pages)` : ''}`}
                      style={{
                        flexGrow: Math.max(80, b.pages || 260),
                        background: `linear-gradient(180deg, rgba(255,255,255,0.22), rgba(0,0,0,0.08) 55%, rgba(0,0,0,0.35)), ${b.spine_color || '#7d1d1c'}`
                      }}
                      className={`h-11 min-w-[6px] rounded-[3px] border-0 cursor-pointer relative hover:-translate-y-1 focus-visible:-translate-y-1 motion-safe:transition-transform ${
                        active ? '-translate-y-1 ring-1 ring-[#171614]/35' : ''
                      }`}
                    />
                  );
                })}
              </div>

              {/* Live hover/focus spine callout strip */}
              <div
                aria-live="polite"
                className="mt-2.5 min-h-[26px] flex items-center justify-between gap-3 flex-wrap border-t border-[#171614]/10 pt-2"
              >
                {inspectedSpine ? (
                  <>
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        aria-hidden="true"
                        className="w-2 h-3.5 rounded-[1px] shrink-0"
                        style={{ background: inspectedSpine.spine_color || '#7d1d1c' }}
                      />
                      <span className="font-serif-editorial italic font-semibold text-[13.5px] text-[#171614] truncate">
                        {inspectedSpine.title}
                      </span>
                      {inspectedSpine.author && (
                        <span className="text-[12px] text-[#5c564e] truncate">· {inspectedSpine.author}</span>
                      )}
                    </div>
                    <div className="font-mono-editorial text-[10.5px] tracking-[0.06em] text-[#5c564e] shrink-0 tabular-nums">
                      {[shortDate(inspectedSpine.finished_at), inspectedSpine.pages > 0 ? `${inspectedSpine.pages} pp.` : '']
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </>
                ) : (
                  <span className="font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#5c564e]">
                    Hover or focus a spine to inspect · select any volume to open in Journal
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Finished Volumes List */}
          <div className="pt-5">
            <div className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#a8385f] font-semibold mb-3 tabular-nums">
              Volumes Completed ({finishedYear.length})
            </div>

            {finishedYear.length === 0 ? (
              <p className="font-serif-editorial italic text-[15px] text-[#5c564e] py-4 m-0">
                No books marked finished in {effectiveYear} yet. Mark any volume <strong>Finished</strong> from the
                Journal or Library shelf to print it into this edition.
              </p>
            ) : (
              <ul className="list-none p-0 m-0 divide-y divide-[#171614]/10">
                {finishedYear.map((b) => (
                  <li key={b.id} className="py-2.5">
                    <button
                      type="button"
                      onClick={() => onOpenBook(b)}
                      className="touch-target w-full min-h-11 md:min-h-0 bg-transparent border-0 p-0 text-left flex items-center justify-between gap-3 cursor-pointer group"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span
                          aria-hidden="true"
                          className="w-2 h-7 rounded-[2px] shrink-0"
                          style={{ background: b.spine_color || '#7d1d1c' }}
                        />
                        <div className="min-w-0">
                          <div className="font-serif-editorial italic font-semibold text-[16.5px] leading-tight text-[#171614] group-hover:text-[#a8385f] truncate transition-colors">
                            {b.title}
                          </div>
                          <div className="text-[12px] text-[#5c564e] truncate">
                            {b.author}
                            {b.shelf_name ? ` · ${b.shelf_name}` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="font-mono-editorial text-[11px] text-[#5c564e] shrink-0 text-right tabular-nums">
                        {shortDate(b.finished_at) && <div>{shortDate(b.finished_at)}</div>}
                        {b.pages > 0 && <div className="text-[10px] text-[#5c564e]">{b.pages} pp.</div>}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Marginalia Highlights */}
          {quotes.length > 0 && (
            <div className="pt-5 mt-5 border-t border-[#171614]/15">
              <div className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#a8385f] font-semibold mb-3">
                Marginalia &amp; Notes
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {quotes.map((b) => (
                  <blockquote
                    key={b.id}
                    className="m-0 pl-3 py-1 pr-2 rounded-r-md border-l-2 border-[#a8385f]/50 hover:border-[#a8385f] focus-within:border-[#a8385f] hover:bg-[#171614]/[0.04] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenBook(b)}
                      className="touch-target m-0 w-full min-h-11 md:min-h-0 text-left bg-transparent border-0 p-0 cursor-pointer group rounded-sm"
                    >
                      <span className="block font-serif-editorial italic text-[14px] leading-snug text-[#171614] group-hover:text-[#a8385f] transition-colors">
                        “{b.marginalia}”
                      </span>
                      <span className="block font-mono-editorial text-[10px] uppercase tracking-[0.06em] text-[#5c564e] mt-1">
                        — {b.title}
                      </span>
                      <span className="sr-only"> — Open in Journal</span>
                    </button>
                  </blockquote>
                ))}
              </div>
            </div>
          )}
        </div>
      </article>
    </section>
  );
};
