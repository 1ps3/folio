import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Moon, Sun, X } from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { errorText } from '../format';
import type { Book, BookPreview, PreviewChapter, ReadingPlace } from '../types';
import { PAPER, TextBlock, languageTag } from './BookText';

interface ReaderSheetProps {
  book: Book;
  onClose: () => void;
}

/** A book often opens with a cover and a title page that hold only pictures; that many are stepped over. */
const EMPTY_OPENING_PAGES = 4;

const stepButton =
  'shrink-0 w-9 h-9 grid place-items-center rounded-lg bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] disabled:opacity-40 disabled:hover:bg-[var(--r-chip)] border border-[var(--r-rule)] text-[var(--r-text)] cursor-pointer disabled:cursor-default';
const note = 'm-0 font-mono-editorial text-[11px] leading-[16px] uppercase tracking-[0.1em] text-[var(--r-muted)]';

// ── How the page looks, kept on this device ──

const TEXT_SIZES = [14, 15, 16.5, 18, 20, 22.5, 25, 28];
const LOOK_KEY = 'folio-reader';
interface Look {
  size: number;
  paper: boolean;
}

function storedLook(): Look {
  const look: Look = { size: 2, paper: false };
  try {
    const saved = JSON.parse(window.localStorage.getItem(LOOK_KEY) ?? '{}');
    if (Number.isInteger(saved.size) && TEXT_SIZES[saved.size]) look.size = saved.size;
    look.paper = saved.paper === true;
  } catch {
    // Storage is off or holds something else: the usual look.
  }
  return look;
}

const DARK = {
  '--r-page': '#171614', '--r-ink': '#f4f1ea', '--r-text': '#c9c4ba', '--r-muted': '#8f887d', '--r-accent': '#e2729b',
  '--r-rule': 'rgba(244, 241, 234, 0.15)', '--r-chip': '#1e1d1b', '--r-chip-hover': '#262421', colorScheme: 'dark'
} as React.CSSProperties;
/** Scrolling stops for this long before the place is saved. */
const SAVE_AFTER_MS = 700;

/**
 * Reading a stored EPUB, a chapter at a time. The size of the text and the colour
 * of the page are kept on this device; the place in the book is kept on the
 * server, so any device opens it there. The server sends plain text only:
 * none of the book's own markup, styles or scripts reach this page.
 */
export const ReaderSheet: React.FC<ReaderSheetProps> = ({ book, onClose }) => {
  const [info, setInfo] = useState<BookPreview | null>(null);
  const [index, setIndex] = useState(0);
  const [chapter, setChapter] = useState<PreviewChapter | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  // Answers come back in any order; only the one asked for last is shown.
  const asked = useRef(0);

  const [look, setLook] = useState(storedLook);
  const changeLook = (change: Partial<Look>) => {
    const next = { ...look, ...change };
    setLook(next);
    try {
      window.localStorage.setItem(LOOK_KEY, JSON.stringify(next));
    } catch {
      // Storage is off: the look lasts until the page is closed.
    }
  };

  // ── The place in the book ──
  const place = useRef<ReadingPlace>({ chapter: 0, block: 0 });
  const savedPlace = useRef('');
  const saveTimer = useRef<number | undefined>(undefined);
  const saveNow = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    const now = JSON.stringify(place.current);
    if (savedPlace.current === '' || savedPlace.current === now) return;
    savedPlace.current = now;
    // Losing a place is not worth a message in the middle of a page.
    api.savePlace(book.id, place.current).catch(() => {});
  }, [book.id]);

  const goToBlock = (block: number) => {
    const page = pageRef.current;
    const target = block > 0 && page?.querySelector<HTMLElement>(`[data-block="${block}"]`);
    if (!page) return;
    page.scrollTop = target ? page.scrollTop + target.getBoundingClientRect().top - page.getBoundingClientRect().top - 12 : 0;
  };
  // Before the page is painted, so it never shows the top first. Larger text moves everything: stay at the same paragraph.
  useLayoutEffect(() => {
    if (chapter) goToBlock(place.current.block);
  }, [chapter, look.size]);

  const handleScroll = () => {
    const page = pageRef.current;
    if (!page || !chapter || loading) return;
    const top = page.getBoundingClientRect().top + 16;
    const blocks = page.querySelectorAll<HTMLElement>('[data-block]');
    // The first one that is still at least partly on screen; there can be thousands.
    let from = 0;
    let to = blocks.length - 1;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (blocks[middle].getBoundingClientRect().bottom > top) to = middle;
      else from = middle + 1;
    }
    place.current = { chapter: chapter.index, block: Number(blocks[from]?.dataset.block ?? 0) };
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(saveNow, SAVE_AFTER_MS);
  };

  // A phone may never come back to a page it puts in the background.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      saveNow();
    };
  }, [saveNow]);

  useDialogFocus(dialogRef);

  const open = async (target: number, { skipEmptyPages = false, block = 0 } = {}) => {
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
      place.current = { chapter: loaded.index, block };
      setChapter(loaded);
      setIndex(loaded.index);
      saveNow();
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
        const left = details.place ?? { chapter: 0, block: 0 };
        savedPlace.current = JSON.stringify(left);
        if (left.chapter > 0 && left.chapter < details.chapters.length) return open(left.chapter, { block: left.block });
        if (details.chapters.length > 0) return open(0, { skipEmptyPages: left.block === 0, block: left.block });
        setProblem('This book has no text to read.');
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
      style={look.paper ? PAPER : DARK}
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
        className="w-full sm:max-w-[720px] h-full sm:h-[min(880px,100%)] flex flex-col bg-[var(--r-page)] sm:border border-[var(--r-rule)] sm:rounded-2xl shadow-2xl overflow-hidden focus:outline-none"
      >
        <header className="shrink-0 flex items-start justify-between gap-3 px-5 pt-[calc(1rem+env(safe-area-inset-top,0px))] sm:pt-4 pb-3 border-b border-[var(--r-rule)]">
          <div className="min-w-0">
            <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[var(--r-accent)] uppercase mb-0.5">
              {count > 0 ? `Reading · ${index + 1} of ${count}` : 'Reading'}
            </div>
            <h3
              id="preview-title"
              className="font-serif-editorial italic font-normal text-[20px] leading-tight text-[var(--r-ink)] m-0 truncate"
            >
              {book.title}
            </h3>
            <div className="text-[12px] text-[var(--r-muted)] truncate">{book.author}</div>
          </div>
          <div className="shrink-0 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => changeLook({ size: look.size - 1 })}
            disabled={look.size === 0}
            aria-label="Smaller text"
            className={stepButton}
          >
            <span className="font-serif-editorial text-[13px] leading-none">A</span>
          </button>
          <button
            type="button"
            onClick={() => changeLook({ size: look.size + 1 })}
            disabled={look.size === TEXT_SIZES.length - 1}
            aria-label="Larger text"
            className={stepButton}
          >
            <span className="font-serif-editorial text-[20px] leading-none">A</span>
          </button>
          <button
            type="button"
            onClick={() => changeLook({ paper: !look.paper })}
            aria-label={look.paper ? 'Dark page' : 'Light page'}
            className={stepButton}
          >
            {look.paper ? <Moon size={15} /> : <Sun size={15} />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close the book"
            className={stepButton}
          >
            <X size={16} />
          </button>
          </div>
        </header>

        {count > 0 && (
          <div className="shrink-0 flex items-center gap-2 px-5 py-2.5 border-b border-[var(--r-rule)]">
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
              className="flex-1 min-w-0 h-9 bg-[var(--r-chip)] border border-[var(--r-rule)] rounded-lg px-3 text-[12.5px] text-[var(--r-ink)] focus:outline-none focus:border-[#e2729b]"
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

        <div ref={pageRef} onScroll={handleScroll} className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <article
            lang={languageTag(info?.language ?? '')}
            aria-busy={loading}
            style={{ fontSize: TEXT_SIZES[look.size] }}
            className={`max-w-[62ch] mx-auto px-5 sm:px-8 pt-7 pb-[calc(2rem+env(safe-area-inset-bottom,0px))] font-serif-editorial leading-[1.62] text-[var(--r-text)] transition-opacity ${
              loading && chapter ? 'opacity-50' : ''
            }`}
          >
            {problem ? (
              <p role="alert" className="m-0 py-10 text-center italic text-[var(--r-muted)]">
                {problem}
              </p>
            ) : !chapter ? (
              <p className={`${note} py-10 text-center`}>Opening…</p>
            ) : (
              <>
                {chapter.blocks.length === 0 ? (
                  <p className="m-0 py-10 text-center italic text-[var(--r-muted)]">
                    There is nothing to read on this page. It may hold only a picture.
                  </p>
                ) : (
                  chapter.blocks.map((block, i) => <TextBlock key={i} block={block} index={i} />)
                )}
                {chapter.truncated && (
                  <p className={`${note} mt-6 text-center`}>This chapter is too long to show in full. It stops here.</p>
                )}
                <div className="flex items-center justify-between gap-3 mt-9 pt-4 border-t border-[var(--r-rule)] font-mono-editorial text-[11px] uppercase tracking-[0.1em]">
                  <button
                    type="button"
                    onClick={() => step(-1)}
                    disabled={!canStep(index - 1)}
                    className="bg-transparent border-0 p-0 min-h-10 text-[var(--r-muted)] hover:text-[var(--r-ink)] disabled:opacity-40 disabled:hover:text-[var(--r-muted)] cursor-pointer disabled:cursor-default uppercase tracking-[0.1em]"
                  >
                    ← Previous
                  </button>
                  <span className="text-[var(--r-muted)]">
                    {chapter.index + 1} of {chapter.chapterCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => step(1)}
                    disabled={!canStep(index + 1)}
                    className="bg-transparent border-0 p-0 min-h-10 text-[var(--r-muted)] hover:text-[var(--r-ink)] disabled:opacity-40 disabled:hover:text-[var(--r-muted)] cursor-pointer disabled:cursor-default uppercase tracking-[0.1em]"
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
