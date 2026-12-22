import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, X } from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { errorText } from '../format';
import type { Book, BookPreview, PreviewChapter } from '../types';

interface PreviewSheetProps {
  book: Book;
  onClose: () => void;
}

/** A book often opens with a cover and a title page that hold only pictures; that many are stepped over. */
const EMPTY_OPENING_PAGES = 4;

const stepButton =
  'shrink-0 w-9 h-9 grid place-items-center rounded-lg bg-[#1e1d1b] hover:bg-[#262421] disabled:opacity-40 disabled:hover:bg-[#1e1d1b] border border-[#f4f1ea]/10 text-[#c9c4ba] cursor-pointer disabled:cursor-default';
const note = 'm-0 font-mono-editorial text-[10px] leading-[16px] uppercase tracking-[0.1em] text-[#8f887d]';

/** The language a book declares, when it looks like a real language tag. It sets hyphenation and the reading voice. */
const languageTag = (value: string) => (/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value) ? value : undefined);

function Block({ block }: { block: PreviewChapter['blocks'][number] }) {
  switch (block.type) {
    case 'heading':
      return (
        <h4 className="font-serif-editorial italic font-normal text-[22px] leading-snug text-[#f4f1ea] text-center mt-9 first:mt-0 mb-5 whitespace-pre-wrap">
          {block.text}
        </h4>
      );
    case 'quote':
      return (
        <blockquote className="my-4 ml-1 pl-4 border-l border-[#f4f1ea]/20 italic whitespace-pre-wrap">
          {block.text}
        </blockquote>
      );
    case 'break':
      return <hr className="w-12 mx-auto my-7 border-0 border-t border-[#f4f1ea]/20" />;
    default:
      return <p className="m-0 mb-[0.85em] whitespace-pre-wrap">{block.text}</p>;
  }
}

/**
 * A stored EPUB, a chapter at a time, to check that it is the right book and a
 * readable copy before it goes to the Kindle. The server sends plain text only:
 * none of the book's own markup, styles or scripts reach this page.
 */
export const PreviewSheet: React.FC<PreviewSheetProps> = ({ book, onClose }) => {
  const [info, setInfo] = useState<BookPreview | null>(null);
  const [index, setIndex] = useState(0);
  const [chapter, setChapter] = useState<PreviewChapter | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  // Answers come back in any order; only the one asked for last is shown.
  const asked = useRef(0);

  useDialogFocus(dialogRef);

  const open = async (target: number, skipEmptyPages = false) => {
    const ticket = ++asked.current;
    setIndex(target);
    setLoading(true);
    setProblem('');
    try {
      let loaded = await api.getPreviewChapter(book.id, target);
      while (
        skipEmptyPages &&
        ticket === asked.current &&
        loaded.blocks.length === 0 &&
        loaded.index + 1 < loaded.chapterCount &&
        loaded.index - target < EMPTY_OPENING_PAGES
      ) {
        loaded = await api.getPreviewChapter(book.id, loaded.index + 1);
      }
      if (ticket !== asked.current) return;
      setChapter(loaded);
      setIndex(loaded.index);
      pageRef.current?.scrollTo({ top: 0 });
    } catch (err) {
      if (ticket !== asked.current) return;
      setChapter(null);
      setProblem(errorText(err, 'Could not open this chapter'));
    }
    if (ticket === asked.current) setLoading(false);
  };

  useEffect(() => {
    let closed = false;
    const load = async () => {
      try {
        const details = await api.getPreview(book.id);
        if (closed) return;
        setInfo(details);
        if (details.chapters.length > 0) return open(0, true);
        setProblem('This book has no text to preview.');
      } catch (err) {
        if (closed) return;
        setProblem(errorText(err, 'Could not open this book'));
      }
      setLoading(false);
    };
    load();
    return () => {
      closed = true;
      asked.current += 1;
    };
    // Only a different book starts over: `open` reads nothing else that changes.
  }, [book.id]);

  const count = info?.chapters.length ?? 0;
  const canStep = (to: number) => !loading && to >= 0 && to < count;
  const step = (by: -1 | 1) => {
    if (canStep(index + by)) open(index + by);
  };

  // Keys are taken before anything underneath sees them: this sheet can lie on top of another one.
  const keys = useRef({ step, onClose });
  useEffect(() => {
    keys.current = { step, onClose };
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        keys.current.onClose();
        return;
      }
      if (e.target instanceof HTMLSelectElement || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'ArrowLeft') keys.current.step(-1);
      else if (e.key === 'ArrowRight') keys.current.step(1);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm flex items-stretch sm:items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // Otherwise the press itself would take the keyboard away from the button it returns to.
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="preview-title"
        tabIndex={-1}
        className="w-full sm:max-w-[720px] h-full sm:h-[min(880px,100%)] flex flex-col bg-[#171614] sm:border border-[#f4f1ea]/15 sm:rounded-2xl shadow-2xl overflow-hidden focus:outline-none"
      >
        <header className="shrink-0 flex items-start justify-between gap-3 px-5 pt-[calc(1rem+env(safe-area-inset-top,0px))] sm:pt-4 pb-3 border-b border-[#f4f1ea]/10">
          <div className="min-w-0">
            <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
              Preview · EPUB
            </div>
            <h3
              id="preview-title"
              className="font-serif-editorial italic font-normal text-[20px] leading-tight text-[#f4f1ea] m-0 truncate"
            >
              {book.title}
            </h3>
            <div className="text-[12px] text-[#8f887d] truncate">{book.author}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close the preview"
            className="shrink-0 bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer p-1"
          >
            <X size={18} />
          </button>
        </header>

        {count > 0 && (
          <div className="shrink-0 flex items-center gap-2 px-5 py-2.5 border-b border-[#f4f1ea]/10">
            <button
              type="button"
              onClick={() => step(-1)}
              disabled={!canStep(index - 1)}
              aria-label="Previous chapter"
              className={stepButton}
            >
              <ArrowLeft size={14} />
            </button>
            <select
              value={index}
              onChange={(e) => open(Number(e.target.value))}
              aria-label="Chapter"
              className="flex-1 min-w-0 h-9 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            >
              {info?.chapters.map((entry) => (
                <option key={entry.index} value={entry.index}>
                  {entry.title || `Section ${entry.index + 1}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => step(1)}
              disabled={!canStep(index + 1)}
              aria-label="Next chapter"
              className={stepButton}
            >
              <ArrowRight size={14} />
            </button>
          </div>
        )}

        <div ref={pageRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <article
            lang={languageTag(info?.language ?? '')}
            aria-busy={loading}
            className={`max-w-[62ch] mx-auto px-5 sm:px-8 pt-7 pb-[calc(2rem+env(safe-area-inset-bottom,0px))] font-serif-editorial text-[16.5px] leading-[1.62] text-[#c9c4ba] transition-opacity ${
              loading && chapter ? 'opacity-50' : ''
            }`}
          >
            {problem ? (
              <p role="alert" className="m-0 py-10 text-center italic text-[#8f887d]">
                {problem}
              </p>
            ) : !chapter ? (
              <p className={`${note} py-10 text-center`}>Opening…</p>
            ) : (
              <>
                {chapter.blocks.length === 0 ? (
                  <p className="m-0 py-10 text-center italic text-[#8f887d]">
                    There is nothing to read on this page. It may hold only a picture.
                  </p>
                ) : (
                  chapter.blocks.map((block, i) => <Block key={i} block={block} />)
                )}
                {chapter.truncated && (
                  <p className={`${note} mt-6 text-center`}>This chapter is long. The preview stops here.</p>
                )}
                <div className="flex items-center justify-between gap-3 mt-9 pt-4 border-t border-[#f4f1ea]/10 font-mono-editorial text-[10px] uppercase tracking-[0.1em]">
                  <button
                    type="button"
                    onClick={() => step(-1)}
                    disabled={!canStep(index - 1)}
                    className="bg-transparent border-0 p-0 min-h-10 text-[#8f887d] hover:text-[#f4f1ea] disabled:opacity-40 disabled:hover:text-[#8f887d] cursor-pointer disabled:cursor-default uppercase tracking-[0.1em]"
                  >
                    ← Previous
                  </button>
                  <span className="text-[#6f6a62]">
                    {chapter.index + 1} of {chapter.chapterCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => step(1)}
                    disabled={!canStep(index + 1)}
                    className="bg-transparent border-0 p-0 min-h-10 text-[#8f887d] hover:text-[#f4f1ea] disabled:opacity-40 disabled:hover:text-[#8f887d] cursor-pointer disabled:cursor-default uppercase tracking-[0.1em]"
                  >
                    Next →
                  </button>
                </div>
              </>
            )}
          </article>
        </div>
      </div>
    </div>
  );
};
