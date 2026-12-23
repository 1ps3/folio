import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowsInSimple,
  ArrowsOutSimple,
  ListBullets,
  MagnifyingGlass,
  TextAa,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { errorText } from '../format';
import type { Book, BookPreview, PreviewChapter, ReadingPlace } from '../types';
import { PAPER, SEPIA, TextBlock, languageTag } from './BookText';

interface ReaderSheetProps {
  book: Book;
  onClose: () => void;
}

/** A book often opens with a cover and a title page that hold only pictures; that many are stepped over. */
const EMPTY_OPENING_PAGES = 4;

const iconBtn =
  'shrink-0 w-9 h-9 grid place-items-center rounded-lg bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 disabled:hover:bg-transparent border border-transparent hover:border-[var(--r-rule)] text-[var(--r-text)] cursor-pointer disabled:cursor-default transition-colors';
const note = 'm-0 font-mono-editorial text-[11px] leading-[16px] uppercase tracking-[0.1em] text-[var(--r-muted)]';

// ── How the page looks, kept on this device ──

const TEXT_SIZES = [14, 15, 16.5, 18, 20, 22, 24.5, 28];
const LINE_HEIGHTS = [
  { id: 'tight', label: 'Compact', value: 1.5 },
  { id: 'book', label: 'Book', value: 1.7 },
  { id: 'airy', label: 'Airy', value: 1.92 }
] as const;
const MEASURES = [
  { id: 'narrow', label: 'Narrow', value: '54ch' },
  { id: 'medium', label: 'Medium', value: '64ch' },
  { id: 'wide', label: 'Wide', value: '76ch' }
] as const;

type ThemeId = 'dark' | 'sepia' | 'paper';
type SpacingId = (typeof LINE_HEIGHTS)[number]['id'];
type MeasureId = (typeof MEASURES)[number]['id'];
type FontId = 'serif' | 'sans';
type ParaId = 'spaced' | 'indented';

const LOOK_KEY = 'folio-reader';
interface Look {
  size: number;
  theme: ThemeId;
  spacing: SpacingId;
  measure: MeasureId;
  font: FontId;
  para: ParaId;
  wide: boolean;
}

function storedLook(): Look {
  const look: Look = {
    size: 3,
    theme: 'dark',
    spacing: 'book',
    measure: 'medium',
    font: 'serif',
    para: 'spaced',
    wide: false
  };
  try {
    const saved = JSON.parse(window.localStorage.getItem(LOOK_KEY) ?? '{}');
    if (Number.isInteger(saved.size) && TEXT_SIZES[saved.size]) look.size = saved.size;
    if (saved.theme === 'dark' || saved.theme === 'sepia' || saved.theme === 'paper') look.theme = saved.theme;
    else if (saved.paper === true) look.theme = 'paper';
    if (LINE_HEIGHTS.some((l) => l.id === saved.spacing)) look.spacing = saved.spacing;
    if (MEASURES.some((m) => m.id === saved.measure)) look.measure = saved.measure;
    if (saved.font === 'serif' || saved.font === 'sans') look.font = saved.font;
    if (saved.para === 'spaced' || saved.para === 'indented') look.para = saved.para;
    if (typeof saved.wide === 'boolean') look.wide = saved.wide;
  } catch {
    // Storage is off or holds something else: the usual look.
  }
  return look;
}

const DARK = {
  '--r-page': '#171614',
  '--r-ink': '#f4f1ea',
  '--r-text': '#cfc9be',
  '--r-muted': '#8f887d',
  '--r-accent': '#e2729b',
  '--r-rule': 'rgba(244, 241, 234, 0.13)',
  '--r-chip': '#201f1c',
  '--r-chip-hover': '#292723',
  colorScheme: 'dark'
} as React.CSSProperties;

const THEMES: Array<{ id: ThemeId; label: string; bg: string; fg: string; vars: React.CSSProperties }> = [
  { id: 'dark', label: 'Espresso', bg: '#171614', fg: '#f4f1ea', vars: DARK },
  { id: 'sepia', label: 'Sepia', bg: '#ece2cf', fg: '#1d1711', vars: SEPIA },
  { id: 'paper', label: 'Paper', bg: '#f3efe8', fg: '#171614', vars: PAPER }
];

/** Scrolling stops for this long before the place is saved. */
const SAVE_AFTER_MS = 700;

function countWords(blocks: PreviewChapter['blocks']): number {
  let total = 0;
  for (const b of blocks) {
    if (!b.text) continue;
    const parts = b.text.trim().split(/\s+/);
    if (parts[0]) total += parts.length;
  }
  return total;
}

/**
 * Reading a stored EPUB, a chapter at a time. The typography and page theme are
 * kept on this device; the place in the book is kept on the server, so any
 * device opens it there. The server sends plain text only: none of the book's
 * own markup, styles or scripts reach this page.
 */
export const ReaderSheet: React.FC<ReaderSheetProps> = ({ book, onClose }) => {
  const [info, setInfo] = useState<BookPreview | null>(null);
  const [index, setIndex] = useState(0);
  const [chapter, setChapter] = useState<PreviewChapter | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [tocOpen, setTocOpen] = useState(false);
  const [tocFilter, setTocFilter] = useState('');
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [scrollRatio, setScrollRatio] = useState(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const activeTocRef = useRef<HTMLButtonElement>(null);
  // Answers come back in any order; only the one asked for last is shown.
  const asked = useRef(0);

  const [look, setLook] = useState(storedLook);
  const changeLook = useCallback((change: Partial<Look>) => {
    setLook((prev) => {
      const next = { ...prev, ...change };
      try {
        window.localStorage.setItem(LOOK_KEY, JSON.stringify(next));
      } catch {
        // Storage is off: the look lasts until the page is closed.
      }
      return next;
    });
  }, []);

  // ── The place in the book ──
  const place = useRef<ReadingPlace>({ chapter: 0, block: 0 });
  const savedPlace = useRef('');
  const saveTimer = useRef<number | undefined>(undefined);
  const saveNow = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    const now = JSON.stringify(place.current);
    if (savedPlace.current === '' || savedPlace.current === now) return;
    savedPlace.current = now;
    api.savePlace(book.id, place.current).catch(() => {});
  }, [book.id]);

  const measureProgress = useCallback(() => {
    const page = pageRef.current;
    if (!page) return;
    const max = page.scrollHeight - page.clientHeight;
    setScrollRatio(max <= 4 ? 1 : Math.min(1, Math.max(0, page.scrollTop / max)));
  }, []);

  const goToBlock = useCallback(
    (block: number) => {
      const page = pageRef.current;
      const target = block > 0 && page?.querySelector<HTMLElement>(`[data-block="${block}"]`);
      if (!page) return;
      page.scrollTop = target ? page.scrollTop + target.getBoundingClientRect().top - page.getBoundingClientRect().top - 16 : 0;
      measureProgress();
    },
    [measureProgress]
  );

  // Before the page is painted, so it never shows the top first. Larger text moves everything: stay at the same paragraph.
  useLayoutEffect(() => {
    if (chapter) goToBlock(place.current.block);
  }, [chapter, look.size, look.spacing, look.measure, look.font, look.para, look.wide, goToBlock]);

  // Keep active chapter centered when opening the TOC drawer.
  useEffect(() => {
    if (tocOpen) {
      requestAnimationFrame(() => activeTocRef.current?.scrollIntoView({ block: 'center' }));
    } else {
      setTocFilter('');
    }
  }, [tocOpen]);

  const handleScroll = () => {
    const page = pageRef.current;
    if (!page || !chapter || loading) return;
    measureProgress();
    const top = page.getBoundingClientRect().top + 20;
    const blocks = page.querySelectorAll<HTMLElement>('[data-block]');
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
    setTocOpen(false);
    setPrefsOpen(false);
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
  }, [book.id]);

  const chapters = info?.chapters ?? [];
  const count = chapters.length;
  const canStep = (to: number) => !loading && to >= 0 && to < count;
  const step = (by: -1 | 1) => {
    if (canStep(index + by)) open(index + by);
  };

  const chapterWords = useMemo(() => (chapter ? countWords(chapter.blocks) : 0), [chapter]);
  const minutesLeft = useMemo(() => {
    if (!chapterWords) return 0;
    const remainingWords = Math.max(0, Math.round(chapterWords * (1 - scrollRatio)));
    return remainingWords < 30 ? 0 : Math.max(1, Math.round(remainingWords / 230));
  }, [chapterWords, scrollRatio]);

  const bookPercent = count > 0 ? Math.min(100, Math.round(((index + scrollRatio) / count) * 100)) : 0;
  const currentTitle = chapters[index]?.title || chapter?.title || (count > 0 ? `Section ${index + 1}` : '');
  const prevChapter = index > 0 ? chapters[index - 1] : null;
  const nextChapter = index + 1 < count ? chapters[index + 1] : null;

  const filteredToc = useMemo(() => {
    const q = tocFilter.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter((c) => (c.title || `section ${c.index + 1}`).toLowerCase().includes(q));
  }, [chapters, tocFilter]);

  const themeVars = THEMES.find((t) => t.id === look.theme)?.vars ?? DARK;
  const lineHeight = LINE_HEIGHTS.find((l) => l.id === look.spacing)?.value ?? 1.7;
  const maxWidth = MEASURES.find((m) => m.id === look.measure)?.value ?? '64ch';

  // Keys are taken before anything underneath sees them: this sheet can lie on top of another one.
  const keys = useRef({ step, onClose, tocOpen, prefsOpen, look, changeLook });
  useEffect(() => {
    keys.current = { step, onClose, tocOpen, prefsOpen, look, changeLook };
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (keys.current.tocOpen) setTocOpen(false);
        else if (keys.current.prefsOpen) setPrefsOpen(false);
        else keys.current.onClose();
        return;
      }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'ArrowLeft') keys.current.step(-1);
      else if (e.key === 'ArrowRight') keys.current.step(1);
      else if (e.key === 't' || e.key === 'T') {
        setPrefsOpen(false);
        setTocOpen((v) => !v);
      } else if (e.key === 'f' || e.key === 'F') {
        keys.current.changeLook({ wide: !keys.current.look.wide });
      } else if (e.key === '[') {
        keys.current.changeLook({ size: Math.max(0, keys.current.look.size - 1) });
      } else if (e.key === ']') {
        keys.current.changeLook({ size: Math.min(TEXT_SIZES.length - 1, keys.current.look.size + 1) });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  return (
    <div
      style={themeVars}
      className={`fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-stretch sm:items-center justify-center ${
        look.wide ? 'p-0' : 'p-0 sm:p-4'
      }`}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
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
        className={`relative w-full h-full flex flex-col bg-[var(--r-page)] text-[var(--r-text)] shadow-2xl overflow-hidden focus:outline-none transition-[max-width,height,border-radius] duration-200 ${
          look.wide
            ? 'max-w-none rounded-none border-0'
            : 'sm:max-w-[820px] sm:h-[min(900px,100%)] sm:border border-[var(--r-rule)] sm:rounded-2xl'
        }`}
      >
        {/* Minimal Editorial Top Bar */}
        <header className="relative z-20 shrink-0 flex items-center justify-between gap-2 px-3 sm:px-5 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] sm:pt-3 pb-2.5 border-b border-[var(--r-rule)]">
          <div className="flex items-center gap-2 min-w-0">
            {count > 0 && (
              <button
                type="button"
                onClick={() => {
                  setPrefsOpen(false);
                  setTocOpen((v) => !v);
                }}
                aria-expanded={tocOpen}
                aria-label="Table of contents"
                title="Contents (T)"
                className={`${iconBtn} ${tocOpen ? 'bg-[var(--r-chip)] border-[var(--r-rule)] text-[var(--r-accent)]' : ''}`}
              >
                <ListBullets size={17} />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (count > 0) {
                  setPrefsOpen(false);
                  setTocOpen((v) => !v);
                }
              }}
              className="min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer group"
            >
              <h3
                id="preview-title"
                className="font-serif-editorial italic font-normal text-[17px] sm:text-[18px] leading-tight text-[var(--r-ink)] m-0 truncate group-hover:text-[var(--r-accent)] transition-colors"
              >
                {book.title}
              </h3>
              <div className="font-mono-editorial text-[10px] tracking-[0.08em] uppercase text-[var(--r-muted)] truncate mt-0.5">
                {currentTitle || book.author}
              </div>
            </button>
          </div>

          <div className="shrink-0 flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setTocOpen(false);
                setPrefsOpen((v) => !v);
              }}
              aria-expanded={prefsOpen}
              aria-label="Reading settings"
              title="Typography & theme"
              className={`${iconBtn} ${prefsOpen ? 'bg-[var(--r-chip)] border-[var(--r-rule)] text-[var(--r-accent)]' : ''}`}
            >
              <TextAa size={17} />
            </button>
            <button
              type="button"
              onClick={() => changeLook({ wide: !look.wide })}
              aria-label={look.wide ? 'Exit fullscreen' : 'Fullscreen reader'}
              title={look.wide ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
              className={`hidden sm:grid ${iconBtn}`}
            >
              {look.wide ? <ArrowsInSimple size={16} /> : <ArrowsOutSimple size={16} />}
            </button>
            <button type="button" onClick={onClose} aria-label="Close the book" title="Close (Esc)" className={iconBtn}>
              <X size={17} />
            </button>
          </div>
        </header>

        {/* Razor-thin chapter reading progress hairline */}
        <div className="shrink-0 h-[2px] w-full bg-[var(--r-rule)]/40 overflow-hidden" aria-hidden="true">
          <div
            className="h-full bg-[var(--r-accent)] transition-[width] duration-150"
            style={{ width: `${Math.round(scrollRatio * 100)}%` }}
          />
        </div>

        <div className="relative flex-1 min-h-0 flex flex-col">
        {/* Typography & Theme Popover */}
        {prefsOpen && (
          <div
            className="absolute right-3 sm:right-5 top-2 z-30 w-[290px] max-w-[calc(100%-24px)] rounded-xl bg-[var(--r-page)] border border-[var(--r-rule)] shadow-2xl p-4 flex flex-col gap-3.5"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div>
              <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-2">
                Page
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {THEMES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => changeLook({ theme: t.id })}
                    style={{ background: t.bg, color: t.fg }}
                    className={`h-9 rounded-lg text-[11.5px] font-medium cursor-pointer transition-all ${
                      look.theme === t.id
                        ? 'ring-2 ring-[var(--r-accent)] border-0'
                        : 'border border-[var(--r-rule)] opacity-85 hover:opacity-100'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-2">
                <span>Text size</span>
                <span>{TEXT_SIZES[look.size]}px</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => changeLook({ size: Math.max(0, look.size - 1) })}
                  disabled={look.size === 0}
                  aria-label="Smaller text"
                  className="h-9 rounded-lg bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] disabled:opacity-35 border border-[var(--r-rule)] text-[var(--r-ink)] font-serif-editorial text-[14px] cursor-pointer"
                >
                  A−
                </button>
                <button
                  type="button"
                  onClick={() => changeLook({ size: Math.min(TEXT_SIZES.length - 1, look.size + 1) })}
                  disabled={look.size === TEXT_SIZES.length - 1}
                  aria-label="Larger text"
                  className="h-9 rounded-lg bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] disabled:opacity-35 border border-[var(--r-rule)] text-[var(--r-ink)] font-serif-editorial text-[19px] cursor-pointer"
                >
                  A+
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Typeface
                </div>
                <div className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]">
                  {(['serif', 'sans'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => changeLook({ font: f })}
                      className={`h-7 rounded-md text-[11px] border-0 cursor-pointer ${
                        f === 'serif' ? 'font-serif-editorial' : 'font-sans'
                      } ${
                        look.font === f
                          ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                          : 'bg-transparent text-[var(--r-muted)]'
                      }`}
                    >
                      {f === 'serif' ? 'Serif' : 'Sans'}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Paragraphs
                </div>
                <div className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]">
                  {(['spaced', 'indented'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => changeLook({ para: p })}
                      className={`h-7 rounded-md text-[11px] border-0 cursor-pointer ${
                        look.para === p
                          ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                          : 'bg-transparent text-[var(--r-muted)]'
                      }`}
                    >
                      {p === 'spaced' ? 'Spaced' : 'Print'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div>
              <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                Line spacing
              </div>
              <div className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]">
                {LINE_HEIGHTS.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => changeLook({ spacing: l.id })}
                    className={`h-7 rounded-md text-[11px] border-0 cursor-pointer ${
                      look.spacing === l.id
                        ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                        : 'bg-transparent text-[var(--r-muted)]'
                    }`}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                Column width
              </div>
              <div className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]">
                {MEASURES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => changeLook({ measure: m.id })}
                    className={`h-7 rounded-md text-[11px] border-0 cursor-pointer ${
                      look.measure === m.id
                        ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                        : 'bg-transparent text-[var(--r-muted)]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Slide-Over Table of Contents Drawer */}
        {tocOpen && count > 0 && (
          <div className="absolute inset-0 z-30 flex">
            <aside
              aria-label="Table of contents"
              className="w-[min(320px,86%)] h-full bg-[var(--r-page)] border-r border-[var(--r-rule)] shadow-2xl flex flex-col"
            >
              <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-[var(--r-rule)]">
                <span className="font-mono-editorial text-[10.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
                  Contents · {count} {count === 1 ? 'chapter' : 'chapters'}
                </span>
                <button
                  type="button"
                  onClick={() => setTocOpen(false)}
                  aria-label="Close contents"
                  className="w-7 h-7 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] border-0 text-[var(--r-muted)] cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              {count > 12 && (
                <div className="shrink-0 px-3 py-2 border-b border-[var(--r-rule)]">
                  <div className="relative">
                    <MagnifyingGlass
                      size={13}
                      className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--r-muted)] pointer-events-none"
                    />
                    <input
                      type="text"
                      value={tocFilter}
                      onChange={(e) => setTocFilter(e.target.value)}
                      placeholder="Filter chapters…"
                      aria-label="Filter chapters"
                      className="w-full h-8 bg-[var(--r-chip)] border border-[var(--r-rule)] rounded-lg pl-8 pr-2.5 text-[12px] text-[var(--r-ink)] placeholder:text-[var(--r-muted)] focus:outline-none focus:border-[var(--r-accent)]"
                    />
                  </div>
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain py-1.5">
                {filteredToc.length === 0 ? (
                  <p className="m-0 px-4 py-6 text-center font-serif-editorial italic text-[13px] text-[var(--r-muted)]">
                    No matching chapters.
                  </p>
                ) : (
                  filteredToc.map((entry) => {
                    const active = entry.index === index;
                    return (
                      <button
                        key={entry.index}
                        ref={active ? activeTocRef : undefined}
                        type="button"
                        onClick={() => open(entry.index)}
                        className={`w-full flex items-baseline gap-3 px-4 py-2.5 text-left border-0 cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--r-chip)] text-[var(--r-ink)] font-medium'
                            : 'bg-transparent text-[var(--r-text)] hover:bg-[var(--r-chip)]/60'
                        }`}
                      >
                        <span
                          className={`font-mono-editorial text-[10px] shrink-0 w-6 ${
                            active ? 'text-[var(--r-accent)]' : 'text-[var(--r-muted)]'
                          }`}
                        >
                          {String(entry.index + 1).padStart(2, '0')}
                        </span>
                        <span className="font-serif-editorial text-[14px] leading-snug line-clamp-2">
                          {entry.title || `Section ${entry.index + 1}`}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </aside>
            <div className="flex-1 bg-black/45" onMouseDown={() => setTocOpen(false)} />
          </div>
        )}

        {/* Main Reading Canvas */}
        <div
          ref={pageRef}
          onScroll={handleScroll}
          onMouseDown={() => {
            if (prefsOpen) setPrefsOpen(false);
          }}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
        >
          <article
            lang={languageTag(info?.language ?? '')}
            aria-busy={loading}
            style={{
              fontSize: TEXT_SIZES[look.size],
              lineHeight,
              maxWidth
            }}
            className={`mx-auto px-6 sm:px-10 pt-8 sm:pt-10 pb-14 text-[var(--r-text)] transition-opacity ${
              look.font === 'serif' ? 'font-serif-editorial' : 'font-sans'
            } ${loading && chapter ? 'opacity-45' : ''}`}
          >
            {problem ? (
              <p role="alert" className="m-0 py-14 text-center italic text-[var(--r-muted)]">
                {problem}
              </p>
            ) : !chapter ? (
              <p className={`${note} py-14 text-center`}>Opening…</p>
            ) : (
              <>
                {chapter.blocks.length === 0 ? (
                  <p className="m-0 py-14 text-center italic text-[var(--r-muted)]">
                    There is nothing to read on this page. It may hold only a picture.
                  </p>
                ) : (
                  chapter.blocks.map((block, i) => {
                    const prev = i > 0 ? chapter.blocks[i - 1] : null;
                    const shouldIndent =
                      look.para === 'indented' && block.type === 'paragraph' && prev?.type === 'paragraph';
                    return <TextBlock key={i} block={block} index={i} indented={shouldIndent} />;
                  })
                )}

                {chapter.truncated && (
                  <p className={`${note} mt-6 text-center`}>This chapter is too long to show in full. It stops here.</p>
                )}

                {/* End-of-chapter transition */}
                <div className="mt-12 pt-6 border-t border-[var(--r-rule)] flex items-center justify-between gap-4">
                  {prevChapter ? (
                    <button
                      type="button"
                      onClick={() => step(-1)}
                      disabled={!canStep(index - 1)}
                      className="min-w-0 max-w-[46%] text-left bg-transparent border-0 p-0 cursor-pointer group disabled:opacity-40"
                    >
                      <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
                        ← Previous
                      </div>
                      <div className="font-serif-editorial italic text-[14.5px] text-[var(--r-ink)] group-hover:text-[var(--r-accent)] truncate mt-0.5 transition-colors">
                        {prevChapter.title || `Section ${prevChapter.index + 1}`}
                      </div>
                    </button>
                  ) : (
                    <span />
                  )}

                  {nextChapter ? (
                    <button
                      type="button"
                      onClick={() => step(1)}
                      disabled={!canStep(index + 1)}
                      className="min-w-0 max-w-[46%] text-right bg-transparent border-0 p-0 cursor-pointer group disabled:opacity-40"
                    >
                      <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
                        Next →
                      </div>
                      <div className="font-serif-editorial italic text-[14.5px] text-[var(--r-ink)] group-hover:text-[var(--r-accent)] truncate mt-0.5 transition-colors">
                        {nextChapter.title || `Section ${nextChapter.index + 1}`}
                      </div>
                    </button>
                  ) : (
                    <span className="font-serif-editorial italic text-[13.5px] text-[var(--r-muted)]">Finis</span>
                  )}
                </div>
              </>
            )}
          </article>
        </div>

        {/* Quiet Editorial Running Footer */}
        {count > 0 && (
          <footer className="shrink-0 flex items-center justify-between gap-3 px-4 sm:px-5 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] sm:py-2 border-t border-[var(--r-rule)] font-mono-editorial text-[10.5px] tracking-[0.06em] text-[var(--r-muted)]">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => step(-1)}
                disabled={!canStep(index - 1)}
                aria-label="Previous chapter"
                className="w-7 h-7 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default"
              >
                <ArrowLeft size={13} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setPrefsOpen(false);
                  setTocOpen((v) => !v);
                }}
                className="bg-transparent border-0 px-1.5 py-1 rounded-md hover:bg-[var(--r-chip)] text-[var(--r-text)] cursor-pointer font-mono-editorial text-[10.5px]"
              >
                {index + 1} / {count}
              </button>
              <button
                type="button"
                onClick={() => step(1)}
                disabled={!canStep(index + 1)}
                aria-label="Next chapter"
                className="w-7 h-7 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default"
              >
                <ArrowRight size={13} />
              </button>
            </div>

            <div className="flex items-center gap-3 truncate">
              {minutesLeft > 0 && <span>~{minutesLeft} min left</span>}
              <span>{bookPercent}% of book</span>
            </div>
          </footer>
        )}
        </div>
      </div>
    </div>
  );
};
