import React, { useEffect, useMemo } from 'react';
import { Trash } from '@phosphor-icons/react';
import { BrassBookend } from './ShelfDecor';
import { useArmedConfirm } from '../motion';
import { getUserEmptyScene } from '../shelfPrefs';
import type { CabinetStyle, EmptySceneVariant } from '../shelfPrefs';

interface EmptyShelfSceneProps {
  /** True when the entire library has 0 books; false when only the selected room shelf is empty. */
  isWholeLibraryEmpty: boolean;
  cabinetStyle: CabinetStyle;
  shelfName?: string;
  offline?: boolean;
  onSearchDig: () => void;
  onUploadBook: () => void;
  onImportCsv: () => void;
  onShowAllRooms?: () => void;
  onRemoveShelf?: () => void;
}

const HEADLINES: Record<EmptySceneVariant, string> = {
  waiting: 'Every library starts with one book.',
  candle: 'There’s room for a story.',
  moth: 'A little quiet in here.',
  bookshop: 'An empty walnut shelf, waiting for its first spine.'
};

export const EmptyShelfScene: React.FC<EmptyShelfSceneProps> = ({
  isWholeLibraryEmpty,
  cabinetStyle,
  shelfName,
  offline = false,
  onSearchDig,
  onUploadBook,
  onImportCsv,
  onShowAllRooms,
  onRemoveShelf
}) => {
  const variant = useMemo(() => getUserEmptyScene(), []);
  const {
    armed: confirmingRemove,
    arm: armRemove,
    disarm: disarmRemove,
    containerRef: removeBtnRef
  } = useArmedConfirm<HTMLButtonElement>();

  useEffect(() => {
    disarmRemove();
  }, [shelfName, offline, disarmRemove]);

  const handleRemoveClick = () => {
    if (offline || !onRemoveShelf) return;
    if (!confirmingRemove) {
      armRemove();
      return;
    }
    disarmRemove();
    onRemoveShelf();
  };
  const headline = isWholeLibraryEmpty
    ? HEADLINES[variant]
    : shelfName
      ? `${shelfName} is waiting for a book.`
      : 'This shelf is waiting for a book.';

  const showWebTL = variant !== 'candle';
  const showWebTR = variant === 'candle';
  const showBookend = variant === 'waiting' || variant === 'bookshop';
  const showCandle = variant === 'candle';
  const showMoth = variant === 'moth';
  const showBookshopExtras = variant === 'bookshop';

  return (
    <div className="bg-[#141210] border border-[#f4f1ea]/10 rounded-[10px] overflow-hidden">
      <div
        className={`shelf-tier-row cabinet-${cabinetStyle} relative min-h-[242px] px-6 sm:px-10 py-10 flex flex-col items-center justify-center text-center`}
      >
        {/* Top-left delicate editorial cobweb */}
        {showWebTL && (
          <svg
            className="empty-cobweb-tl"
            viewBox="0 0 108 82"
            fill="none"
            stroke="#d9cbb4"
            strokeWidth="0.75"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M1 1L102 3 M1 1L83 26 M1 1L57 48 M1 1L28 67 M1 1L3 79" />
            <path d="M22 1 Q19 4 18 6 Q15 7 13 11 Q9 11 7 15 Q4 14 1 18" />
            <path d="M44 2 Q38 8 35 12 Q29 14 25 21 Q18 20 13 30 Q7 28 2 35" />
            <path d="M70 2 Q60 12 57 19 Q48 21 39 33 Q28 33 20 47 Q10 44 2 56" />
            <path d="M102 3 Q89 15 83 26 Q69 29 57 48 Q40 46 28 67 Q13 64 3 79" />
            <path d="M57 48 Q56 58 59 64" opacity="0.55" />
          </svg>
        )}

        {/* Mirrored top-right cobweb (for Candle scene) */}
        {showWebTR && (
          <svg
            className="empty-cobweb-tr"
            viewBox="0 0 108 82"
            fill="none"
            stroke="#d9cbb4"
            strokeWidth="0.75"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M1 1L102 3 M1 1L83 26 M1 1L57 48 M1 1L28 67 M1 1L3 79" />
            <path d="M22 1 Q19 4 18 6 Q15 7 13 11 Q9 11 7 15 Q4 14 1 18" />
            <path d="M44 2 Q38 8 35 12 Q29 14 25 21 Q18 20 13 30 Q7 28 2 35" />
            <path d="M70 2 Q60 12 57 19 Q48 21 39 33 Q28 33 20 47 Q10 44 2 56" />
            <path d="M102 3 Q89 15 83 26 Q69 29 57 48 Q40 46 28 67 Q13 64 3 79" />
          </svg>
        )}

        {/* Secondary delicate cobweb reaching toward the right bookend */}
        {showBookshopExtras && (
          <svg
            className="hidden sm:block absolute right-7 bottom-0 w-[70px] h-[90px] pointer-events-none z-[3]"
            viewBox="0 0 70 90"
            fill="none"
            stroke="#d9cbb4"
            strokeWidth="0.65"
            strokeLinecap="round"
            opacity="0.26"
            aria-hidden="true"
          >
            <path d="M54 18 Q40 34 26 42 M54 18 Q44 50 38 66 M54 18 Q58 52 64 78" />
            <path d="M40 31 Q46 39 54 44 M32 39 Q43 52 58 58 M26 42 Q42 62 63 72" />
          </svg>
        )}

        {/* Quiet static dust motes suspended in the overhead lamp wash */}
        <span className="empty-dust-mote" style={{ width: 2, height: 2, left: '34%', top: '20%', opacity: 0.22 }} />
        <span className="empty-dust-mote" style={{ width: 1.5, height: 1.5, left: '58%', top: '17%', opacity: 0.18 }} />
        <span className="empty-dust-mote" style={{ width: 2, height: 2, left: '66%', top: '34%', opacity: 0.15 }} />
        <span className="empty-dust-mote" style={{ width: 1.5, height: 1.5, left: '41%', top: '42%', opacity: 0.19 }} />
        <span className="empty-dust-mote" style={{ width: 2, height: 2, left: '24%', top: '48%', opacity: 0.16 }} />

        {/* Peripheral shelf props (hidden on tiny screens where they'd crowd the buttons) */}
        {showBookend && (
          <div className="hidden sm:block absolute right-9 bottom-0 pointer-events-none z-[3]">
            <BrassBookend />
          </div>
        )}

        {showBookshopExtras && (
          <div className="hidden sm:block empty-flat-card" aria-hidden="true" />
        )}

        {showCandle && (
          <div className="hidden sm:flex flex-col items-center absolute left-11 bottom-0 pointer-events-none z-[3]" aria-hidden="true">
            <div className="empty-candle-glow" />
            <svg width="26" height="32" viewBox="0 0 26 32" fill="none">
              <path d="M13 2 C15 6, 15.5 8.5, 13 10.5 C10.5 8.5, 11 6, 13 2 Z" fill="#ffd485" />
              <path d="M13 5 C14 7, 14 8.5, 13 9.5 C12 8.5, 12 7, 13 5 Z" fill="#fff6d6" />
              <rect
                x="4"
                y="12"
                width="18"
                height="20"
                rx="2.5"
                fill="#633a18"
                stroke="rgba(255,214,150,0.32)"
                strokeWidth="1"
              />
              <rect x="6" y="16" width="14" height="14" rx="1" fill="rgba(255,190,105,0.22)" />
            </svg>
          </div>
        )}

        {showMoth && (
          <svg
            className="hidden sm:block absolute left-[16%] bottom-0 pointer-events-none z-[3]"
            viewBox="0 0 30 18"
            width="28"
            fill="#ad956e"
            stroke="#d7c19a"
            strokeWidth="0.55"
            opacity="0.82"
            aria-hidden="true"
          >
            <path d="M15 7 Q6 -1 2 5 Q5 14 14 15Z" />
            <path d="M15 7 Q24 -1 28 5 Q25 14 16 15Z" />
            <path d="M15 5V15 M15 6Q12 1 10 2 M15 6Q18 1 20 2" fill="none" />
            <path d="M5 6L12 12 M25 6L18 12" fill="none" />
          </svg>
        )}

        {/* Foreground editorial copy & direct shortcuts */}
        <h3 className="relative z-[4] font-serif-editorial italic font-normal text-[23px] sm:text-[26px] text-[#e8dfcf] m-0 mb-4 max-w-[460px]">
          {headline}
        </h3>

        <div className="relative z-[4] flex items-center justify-center gap-2.5 flex-wrap">
          <button
            type="button"
            disabled={offline}
            title={offline ? 'Available when online' : undefined}
            onClick={onSearchDig}
            className="bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12.5px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            Search Dig Next →
          </button>
          <button
            type="button"
            disabled={offline}
            title={offline ? 'Available when online' : undefined}
            onClick={onUploadBook}
            className="bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#f4f1ea] text-[12.5px] px-3.5 py-2 rounded-lg cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            Upload EPUB / PDF
          </button>
          {!isWholeLibraryEmpty && onShowAllRooms && (
            <button
              type="button"
              onClick={onShowAllRooms}
              className="bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/12 text-[#c9c4ba] text-[12.5px] px-3.5 py-2 rounded-lg cursor-pointer transition-colors"
            >
              Browse other rooms
            </button>
          )}
        </div>

        <div className="relative z-[4] mt-3 flex items-center justify-center gap-4 flex-wrap">
          <button
            type="button"
            disabled={offline}
            title={offline ? 'Available when online' : undefined}
            onClick={onImportCsv}
            className="bg-transparent border-0 border-b border-[#f4f1ea]/25 hover:border-[#e2729b] pb-0.5 text-[12px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            Import Goodreads or StoryGraph CSV
          </button>
          {onRemoveShelf && (
            <button
              ref={removeBtnRef}
              type="button"
              disabled={offline}
              title={offline ? 'Available when online' : 'Remove this empty shelf'}
              onClick={handleRemoveClick}
              className={`inline-flex items-center gap-1 font-mono-editorial text-[10.5px] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                confirmingRemove
                  ? 'bg-[#f87171]/10 border border-[#f87171]/70 text-[#f87171] rounded-md px-2.5 py-1.5'
                  : 'bg-transparent border-0 text-[#968f84] hover:text-[#f87171] py-1.5'
              }`}
            >
              <Trash size={11} />
              {confirmingRemove ? 'Tap again to remove shelf' : 'Remove this empty shelf'}
            </button>
          )}
        </div>

        {offline && (
          <p className="relative z-[4] mt-3 mb-0 font-mono-editorial text-[10.5px] tracking-[0.08em] uppercase text-[#8c8579]">
            Offline · saved copy — reconnect to add books or edit shelves.
          </p>
        )}
      </div>

      <div className="walnut-plank" />
      <div className="walnut-plank-shadow" />
    </div>
  );
};
