import React, { useEffect, useState } from 'react';
import { HandArrowDown, X } from '@phosphor-icons/react';
import { todayIso } from '../format';
import type { Book, ReadingStatus } from '../types';

export interface BookDeskControlsProps {
  book: Book;
  onQuickUpdateBook: (book: Book, patch: Partial<Book>) => Promise<void>;
  offline?: boolean;
  compact?: boolean;
}

const STATUSES: ReadonlyArray<{ id: ReadingStatus; label: string }> = [
  { id: 'unread', label: 'Unread' },
  { id: 'reading', label: 'Reading' },
  { id: 'finished', label: 'Finished' }
];

/**
 * Shared reading-status toggle and inline physical lending controls for the
 * Journal spread and the Library Book Inspection Desk.
 */
export const BookDeskControls: React.FC<BookDeskControlsProps> = ({
  book,
  onQuickUpdateBook,
  offline = false,
  compact = false
}) => {
  const [lendingOpen, setLendingOpen] = useState(false);
  const [borrowerName, setBorrowerName] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLendingOpen(false);
    setBorrowerName('');
  }, [book.id]);

  useEffect(() => {
    if (offline) setLendingOpen(false);
  }, [offline]);

  const disabled = saving || offline;

  const handleSetStatus = async (status: ReadingStatus) => {
    if (disabled || book.reading_status === status) return;
    setSaving(true);
    try {
      const patch: Partial<Book> = {
        reading_status: status,
        finished_at: status === 'finished' ? book.finished_at || todayIso() : ''
      };
      if (status === 'finished') patch.reading_progress = 100;
      await onQuickUpdateBook(book, patch);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmLend = async (e: React.FormEvent) => {
    e.preventDefault();
    const who = borrowerName.trim();
    if (!who || disabled) return;
    setSaving(true);
    try {
      await onQuickUpdateBook(book, { lent_to: who, lent_at: todayIso() });
      setLendingOpen(false);
      setBorrowerName('');
    } finally {
      setSaving(false);
    }
  };

  const handleMarkReturned = async () => {
    if (disabled) return;
    setSaving(true);
    try {
      await onQuickUpdateBook(book, { lent_to: '', lent_at: '' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap">
      <div
        role="group"
        aria-label="Reading status"
        className={`inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/12 rounded-md p-[2px] gap-0.5 ${
          offline ? 'opacity-70' : ''
        }`}
      >
        {STATUSES.map(({ id, label }) => {
          const active = book.reading_status === id;
          return (
            <button
              key={id}
              type="button"
              disabled={disabled}
              onClick={() => handleSetStatus(id)}
              aria-pressed={active}
              title={offline ? 'Connect to server to update reading status' : undefined}
              className={`${
                compact ? 'px-2.5 sm:px-2' : 'px-3 sm:px-2.5'
              } min-h-[40px] sm:min-h-[28px] py-1 rounded text-[11px] sm:text-[10.5px] font-mono-editorial tracking-[0.04em] border-0 cursor-pointer disabled:cursor-not-allowed transition-colors ${
                active
                  ? id === 'reading'
                    ? 'bg-[#a8385f] text-[#f4f1ea]'
                    : id === 'finished'
                      ? 'bg-[#2b4d3b] text-[#d5f2e1]'
                      : 'bg-[#262421] text-[#f4f1ea]'
                  : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea] disabled:hover:text-[#968f84]'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {book.lent_to ? (
        <div className="inline-flex items-center gap-2 min-h-[40px] sm:min-h-[30px] bg-[#f3efe8]/10 border border-[#f3efe8]/20 rounded-md px-2.5 py-1 text-[11px] font-mono-editorial text-[#f3efe8]">
          <span>
            Lent to <strong>{book.lent_to}</strong>
            {book.lent_at ? ` · ${book.lent_at}` : ''}
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={handleMarkReturned}
            title={offline ? 'Connect to server to mark returned' : undefined}
            className="min-h-[32px] sm:min-h-0 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] rounded px-2 sm:px-1.5 py-1 sm:py-0.5 border-0 text-[10.5px] sm:text-[10px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Returned
          </button>
        </div>
      ) : lendingOpen && !offline ? (
        <form onSubmit={handleConfirmLend} className="inline-flex items-center gap-1.5 flex-wrap max-w-full">
          <input
            type="text"
            value={borrowerName}
            onChange={(e) => setBorrowerName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setLendingOpen(false);
                setBorrowerName('');
              }
            }}
            placeholder="Lent to whom…"
            aria-label="Borrower name"
            maxLength={80}
            autoFocus
            className="flex-1 min-w-[140px] max-w-[200px] min-h-[40px] sm:min-h-[30px] bg-[#12110f] border border-[#f4f1ea]/20 rounded-md px-2.5 py-1 text-[12px] text-[#f4f1ea] placeholder:text-[#8c8579] focus:outline-none focus:border-[#e2729b]"
          />
          <button
            type="submit"
            disabled={disabled || !borrowerName.trim()}
            className="min-h-[40px] sm:min-h-[30px] bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] rounded-md px-3 sm:px-2.5 py-1 font-mono-editorial text-[11px] sm:text-[10.5px] border-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Lend
          </button>
          <button
            type="button"
            onClick={() => {
              setLendingOpen(false);
              setBorrowerName('');
            }}
            className="min-w-[40px] min-h-[40px] sm:min-w-[30px] sm:min-h-[30px] grid place-items-center bg-transparent text-[#968f84] hover:text-[#f4f1ea] border-0 rounded-md cursor-pointer transition-colors"
            aria-label="Cancel lending"
          >
            <X size={14} />
          </button>
        </form>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => setLendingOpen(true)}
          title={offline ? 'Connect to server to lend out books' : undefined}
          className="inline-flex items-center gap-1 min-h-[40px] sm:min-h-[30px] bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 rounded-md px-3 sm:px-2.5 py-1 font-mono-editorial text-[11px] sm:text-[10.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[#c9c4ba] transition-colors"
        >
          <HandArrowDown size={12} /> Lend out
        </button>
      )}

      {offline && (
        <span className="font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#8c8579]">
          Offline · read-only
        </span>
      )}
    </div>
  );
};
