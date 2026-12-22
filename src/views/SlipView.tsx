import React, { useState } from 'react';
import { Book3D } from '../components/Book3D';
import { LibrarySlip } from '../components/LibrarySlip';
import type { Book } from '../types';

interface SlipViewProps {
  book: Book | null;
  onSendKindle: (book: Book) => Promise<void>;
  onUpdateProgress: (book: Book, progress: number) => void;
  sendingId: string | null;
}

const STEPS = [
  {
    num: '01',
    label: 'Look up an ISBN or search public directories',
    detail:
      'Scan or type the ISBN on the back of any physical book, or search Standard Ebooks, Project Gutenberg, OpenLibrary, and custom OPDS catalogs out of the box.'
  },
  {
    num: '02',
    label: 'Pull clean EPUBs (public, OPDS, or optional *arr)',
    detail:
      'Folio downloads clean EPUB3 files straight into your home server. Add Shelfmark or Readarr + Prowlarr anytime with a single Docker profile.'
  },
  {
    num: '03',
    label: 'Shelf it in your virtual home library',
    detail:
      'Every edition maps to its real room, bookcase, and slot—displayed with its own matching clothbound 3D spine and personal marginalia.'
  },
  {
    num: '04',
    label: 'Deliver wirelessly to Kindle',
    detail:
      'Hand off to Calibre-Web-Automated or email straight via built-in SMTP so every EPUB lands cleanly in your @kindle.com library.'
  }
];

export const SlipView: React.FC<SlipViewProps> = ({
  book,
  onSendKindle,
  onUpdateProgress,
  sendingId
}) => {
  const [activeStep, setActiveStep] = useState(3);

  return (
    <section className="relative py-4 sm:py-7">
      <div
        className="pointer-events-none absolute -inset-6 opacity-90"
        style={{
          background: 'radial-gradient(circle at 70% 48%, rgba(168, 56, 95, 0.14), transparent 54%)'
        }}
      />

      <div className="relative z-10 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)] gap-8 items-center">
        <div>
          <div className="inline-flex items-center gap-2 font-mono-editorial text-[9.5px] tracking-[0.14em] text-[#8f887d] uppercase mb-3">
            <span className="w-1.5 h-1.5 rounded-full bg-[#e2729b]" />
            SIDE A · DOCKER HOME SERVER
          </div>

          <h2 className="text-[34px] sm:text-[44px] leading-[0.98] font-bold tracking-[-0.048em] text-[#f4f1ea] mb-6 m-0">
            From the shelf
            <br />
            to your Kindle.
          </h2>

          <div className="flex flex-col gap-3.5 mb-6">
            {STEPS.map((st, i) => {
              const on = i === activeStep;
              return (
                <div key={st.num}>
                  <button
                    type="button"
                    onClick={() => setActiveStep(i)}
                    aria-expanded={on}
                    className={`bg-transparent border-0 text-left cursor-pointer flex items-baseline gap-3 transition-colors ${
                      on ? 'text-[#f4f1ea]' : 'text-[#6f6a62] hover:text-[#c9c4ba]'
                    }`}
                  >
                    <span className={`font-mono-editorial text-[10px] shrink-0 ${on ? 'text-[#e2729b]' : ''}`}>
                      {st.num}
                    </span>
                    <span className={`text-[15px] tracking-[-0.015em] ${on ? 'font-semibold' : 'font-medium'}`}>
                      {st.label}
                    </span>
                  </button>
                  {on && (
                    <p className="text-[12.5px] text-[#8f887d] mt-1.5 ml-6 leading-[1.52] max-w-[300px]">
                      {st.detail}
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          <div
            className="h-px w-[84%]"
            style={{ background: 'linear-gradient(90deg, #e2729b, transparent)' }}
          />
        </div>

        {book && (
          <div className="flex flex-col items-center gap-6">
            <div className="relative min-h-[365px] w-full flex items-center justify-center">
              <div
                className="absolute left-0 sm:left-3 top-6 opacity-85 brightness-90"
                style={{ transform: 'rotate(-6deg)' }}
              >
                <Book3D
                  title={book.title}
                  coverUrl={book.cover_url}
                  spineColor={book.spine_color}
                  spineDark={book.spine_dark}
                  pages={book.pages}
                  size="md"
                  pose="resting"
                  interactive={false}
                />
              </div>

              <div className="ml-12 sm:ml-20 mt-7">
                <LibrarySlip
                  book={book}
                  sending={sendingId === book.id}
                  onSendKindle={() => onSendKindle(book)}
                />
              </div>
            </div>

            {/* Live Reading Progress Scrubber */}
            <div className="w-full max-w-[340px] flex items-center gap-3 pt-2 border-t border-[#f4f1ea]/10">
              <span className="font-mono-editorial text-[9.5px] tracking-[0.08em] text-[#8f887d] uppercase whitespace-nowrap">
                Progress
              </span>
              <input
                type="range"
                min={0}
                max={100}
                value={book.reading_progress}
                onChange={(e) => onUpdateProgress(book, Number(e.target.value))}
                aria-label="Reading progress"
                className="flex-1 accent-[#e2729b] cursor-pointer"
              />
              <span className="font-mono-editorial text-[11px] text-[#f4f1ea] w-9 text-right">
                {book.reading_progress}%
              </span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
