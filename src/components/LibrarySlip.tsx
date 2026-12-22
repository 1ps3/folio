import React from 'react';
import { fileKind, fileSizeLabel } from '../format';
import type { Book } from '../types';

interface LibrarySlipProps {
  book: Book;
  onSendKindle?: () => void;
  sending?: boolean;
}

export const LibrarySlip: React.FC<LibrarySlipProps> = ({ book, onSendKindle, sending }) => {
  const statusBadge =
    book.kindle_status === 'sent'
      ? 'On Kindle ✓'
      : book.kindle_status === 'ready'
        ? `${fileKind(book)} Ready`
        : 'Physical';

  return (
    <div
      className="relative z-10 w-[238px] sm:w-[248px] transition-transform duration-300 ease-out hover:-translate-y-1 hover:rotate-[0.8deg]"
      style={{
        transform: 'rotate(2.6deg)',
        filter: 'drop-shadow(0 24px 36px rgba(0, 0, 0, 0.58)) drop-shadow(0 4px 10px rgba(0, 0, 0, 0.32))'
      }}
    >
      <div className="bg-[#f3efe8] text-[#171614] px-4 pt-4 pb-3.5 rounded-t-[2px] font-mono-editorial text-[9.5px]">
        <div className="flex justify-between text-[#7c756a] text-[9px] pb-2 mb-2.5 border-b border-dashed border-[#171614]/20">
          <span>folio</span>
          <span>{book.catalog_no || 'No. 0001'}</span>
        </div>

        <div className="font-sans font-bold text-[14px] leading-[1.15] tracking-[-0.02em] uppercase text-[#171614]">
          {book.title}
        </div>
        <div className="font-sans text-[11px] text-[#6f6a62] mt-0.5 mb-2.5">
          {book.author}
        </div>

        <div className="flex flex-col gap-1.5 pb-2.5 border-b border-dashed border-[#171614]/20">
          <div className="flex justify-between gap-2">
            <span className="text-[#8c8478] shrink-0">Shelf</span>
            <span className="text-right font-medium truncate">
              {book.shelf_name || 'Unassigned'} · #{book.slot_index + 1}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-[#8c8478] shrink-0">Edition</span>
            <span className="text-right font-medium truncate">{book.edition_label || 'Hardcover'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-[#8c8478] shrink-0">Format</span>
            <span className="text-right font-medium whitespace-nowrap">{fileSizeLabel(book) ?? 'Cataloged'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-[#8c8478] shrink-0">Source</span>
            <span className="text-right font-medium truncate">{book.source_name}</span>
          </div>
        </div>

        <div className="text-[8px] tracking-[0.12em] text-[#8c8478] mt-2.5 mb-1 uppercase">
          Marginalia
        </div>
        <p className="font-serif-editorial italic text-[12px] leading-[1.4] text-[#2b2824] pb-2.5 border-b border-dashed border-[#171614]/20 m-0">
          {book.marginalia
            ? `“${book.marginalia}”`
            : '“Waiting for your first reading note on this edition.”'}
        </p>

        <div className="pt-2.5 flex items-center justify-between gap-2">
          <div>
            <div className="text-[7.5px] text-[#8c8478] tracking-[0.1em] uppercase whitespace-nowrap">
              Kindle Progress
            </div>
            <div className="font-sans font-bold text-[17px] tracking-[-0.03em] leading-tight">
              {book.reading_progress}%
            </div>
          </div>

          <button
            type="button"
            onClick={onSendKindle}
            disabled={sending}
            aria-label={sending ? 'Sending to Kindle' : `${statusBadge}. Send to Kindle`}
            className="inline-flex items-center justify-center whitespace-nowrap shrink-0 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] font-mono-editorial text-[9px] font-semibold px-2.5 py-1 rounded-full border-0 cursor-pointer transition-colors"
          >
            {sending ? 'Sending…' : statusBadge}
          </button>
        </div>

        <svg className="mt-2 w-full h-3.5 block" viewBox="0 0 200 14" fill="none" aria-hidden="true">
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
    </div>
  );
};
