import React from 'react';

interface DigTabsProps {
  current: 'dig' | 'tbr';
  tbrCount: number;
  onOpen: (view: 'dig' | 'tbr') => void;
}

/** Dig next has two sides: searching, and the books saved to be read. */
export const DigTabs: React.FC<DigTabsProps> = ({ current, tbrCount, onOpen }) => (
  <div
    role="group"
    aria-label="Discovery view"
    className="touch-group min-h-11 md:min-h-0 md:h-9 inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-0.5 md:p-[3px] gap-0.5 shrink-0"
  >
    {(['dig', 'tbr'] as const).map((view) => (
      <button
        key={view}
        type="button"
        onClick={() => onOpen(view)}
        aria-pressed={current === view}
        className={`touch-target-sq min-h-11 md:min-h-0 md:h-full min-w-11 inline-flex items-center justify-center font-mono-editorial tabular-nums text-[11px] tracking-[0.04em] px-3 md:px-2.5 rounded-md border-0 cursor-pointer transition-colors whitespace-nowrap ${
          current === view ? 'bg-[#262421] text-[#f4f1ea]' : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
        }`}
      >
        {view === 'dig' ? 'Search' : `TBR (${tbrCount})`}
      </button>
    ))}
  </div>
);
