import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowsInSimple,
  ArrowsOutSimple,
  CaretLeft,
  CaretRight,
  ChatsCircle,
  ListBullets,
  MagnifyingGlass,
  TextAa,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { playBookOpen, playPageTurn, useFoley } from '../foley';
import { errorText } from '../format';
import type { Book, BookPreview, PreviewChapter, ReadingPlace } from '../types';
import { PAPER, SEPIA, TextBlock, languageTag } from './BookText';
import { ReaderTimerHudButton, ReadingTimerPanel } from './ReadingTimer';
import type { ReadingTimerController } from './ReadingTimer';

export interface ReaderSharePayload {
  quote: string;
  chapter: string;
  bookTitle: string;
}

export interface ReaderSheetProps {
  book: Book;
  onClose: () => void;
  timer?: ReadingTimerController;
  timerOpen?: boolean;
  onToggleTimer?: (open: boolean) => void;
  canShareToClub?: boolean;
  onShareToClub?: (payload: ReaderSharePayload) => void;
  onProgressChange?: (bookId: string, progressPct: number) => void;
  /** When another modal (e.g. Command Palette or ShareToClubModal) sits above the reader, pause capture-phase keyboard shortcuts. */
  suspended?: boolean;
}

/** A book often opens with a cover and a title page that hold only pictures; that many are stepped over. */
const EMPTY_OPENING_PAGES = 4;
const COL_GAP = 48;

const iconBtnBase =
  'touch-target-sq shrink-0 w-11 h-11 md:w-9 md:h-9 grid place-items-center rounded-xl disabled:opacity-35 border cursor-pointer disabled:cursor-default transition-colors';
const iconBtn = `${iconBtnBase} bg-transparent hover:bg-[var(--r-chip)] disabled:hover:bg-transparent border-transparent hover:border-[var(--r-rule)] text-[var(--r-text)]`;
const cornerBtn = `${iconBtnBase} bg-[var(--r-chip)]/65 hover:bg-[var(--r-chip)] border-[var(--r-rule)]/75 text-[var(--r-text)] hover:text-[var(--r-ink)]`;
const note = 'm-0 font-mono-editorial text-[11px] leading-[16px] uppercase tracking-[0.1em] text-[var(--r-muted)]';

// ── How the page looks, kept on this device ──

const TEXT_SIZES = [14, 15, 16.5, 18, 20, 22, 24.5, 28];
const LINE_HEIGHTS = [
  { id: 'tight', label: 'Compact', value: 1.5 },
  { id: 'book', label: 'Book', value: 1.7 },
  { id: 'airy', label: 'Airy', value: 1.92 }
] as const;
const MEASURES = [
  { id: 'narrow', label: 'Narrow', ch: '54ch', px: 520 },
  { id: 'medium', label: 'Medium', ch: '64ch', px: 620 },
  { id: 'wide', label: 'Wide', ch: '76ch', px: 740 }
] as const;

type ThemeId = 'dark' | 'sepia' | 'paper';
type SpacingId = (typeof LINE_HEIGHTS)[number]['id'];
type MeasureId = (typeof MEASURES)[number]['id'];
type FontId = 'serif' | 'sans';
type ParaId = 'spaced' | 'indented';
type FlowId = 'pages' | 'scroll';

const LOOK_KEY = 'folio-reader';
interface Look {
  size: number;
  theme: ThemeId;
  spacing: SpacingId;
  measure: MeasureId;
  font: FontId;
  para: ParaId;
  flow: FlowId;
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
    flow: 'pages',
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
    if (saved.flow === 'pages' || saved.flow === 'scroll') look.flow = saved.flow;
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
  '--r-brass': '#e4cfa5',
  '--r-brass-deep': '#b49359',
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

/** Scrolling or turning pauses for this long before the place is saved. */
const SAVE_AFTER_MS = 700;
/** Debounce reading-progress sync as the user turns pages or scrolls. */
const PROGRESS_DEBOUNCE_MS = 500;

function countWords(blocks: PreviewChapter['blocks']): number {
  let total = 0;
  for (const b of blocks) {
    if (!b.text) continue;
    const parts = b.text.trim().split(/\s+/);
    if (parts[0]) total += parts.length;
  }
  return total;
}

function extractFallbackQuote(chapter: PreviewChapter | null): string {
  if (!chapter || chapter.blocks.length === 0) return '';
  const substantial = chapter.blocks.find(
    (b) => (b.type === 'paragraph' || b.type === 'quote') && b.text.trim().length >= 24
  );
  const candidate =
    substantial?.text.trim() ||
    chapter.blocks.find((b) => (b.type === 'paragraph' || b.type === 'quote') && b.text.trim())?.text.trim() ||
    chapter.blocks.find((b) => b.text.trim())?.text.trim() ||
    '';
  if (candidate.length <= 420) return candidate;
  const cut = candidate.slice(0, 420);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 240 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Reading a stored EPUB in either paginated book mode (default) or continuous
 * scroll mode. Typography and layout stay on this device; the reading place
 * syncs to the server so any device opens at the same paragraph.
 */
export const ReaderSheet: React.FC<ReaderSheetProps> = ({
  book,
  onClose,
  timer,
  timerOpen = false,
  onToggleTimer,
  canShareToClub = false,
  onShareToClub,
  onProgressChange,
  suspended = false
}) => {
  const [info, setInfo] = useState<BookPreview | null>(null);
  const [index, setIndex] = useState(0);
  const [chapter, setChapter] = useState<PreviewChapter | null>(null);
  const [measuredChapter, setMeasuredChapter] = useState<PreviewChapter | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [tocOpen, setTocOpen] = useState(false);
  const [tocFilter, setTocFilter] = useState('');
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [scrollRatio, setScrollRatio] = useState(0);

  // Paginated mode state
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const [pageIdx, setPageIdx] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [animateTurn, setAnimateTurn] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const activeTocRef = useRef<HTMLButtonElement>(null);
  const timerPopoverRef = useRef<HTMLDivElement>(null);
  const timerBtnRef = useRef<HTMLButtonElement>(null);
  const pendingEnd = useRef<number | null>(null);
  const wheelLock = useRef(0);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  // Answers come back in any order; only the one asked for last is shown.
  const asked = useRef(0);

  const [look, setLook] = useState(storedLook);
  const { enabled: soundOn, toggle: toggleSound } = useFoley();
  const isPages = look.flow === 'pages';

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

  // Measure the reading canvas so CSS columns fit the exact viewport without ever clipping a line.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.clientWidth);
      const h = Math.floor(el.clientHeight);
      setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const measureDef = MEASURES.find((m) => m.id === look.measure) ?? MEASURES[1];
  const padX = viewport.w < 640 ? 22 : 44;
  const padY = viewport.h < 560 ? 18 : 30;
  const pageW = Math.max(220, Math.min(Math.max(220, viewport.w - padX * 2), measureDef.px));
  const pageH = Math.max(180, viewport.h - padY * 2);
  const stride = pageW + COL_GAP;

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

  const queueSave = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(saveNow, SAVE_AFTER_MS);
  }, [saveNow]);

  const measureScrollProgress = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    setScrollRatio(max <= 4 ? 1 : Math.min(1, Math.max(0, el.scrollTop / max)));
  }, []);

  const goToBlockScroll = useCallback(
    (block: number) => {
      const el = stageRef.current;
      const target = block > 0 && el?.querySelector<HTMLElement>(`[data-block="${block}"]`);
      if (!el) return;
      el.scrollTop = target ? el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 16 : 0;
      measureScrollProgress();
    },
    [measureScrollProgress]
  );

  /** Finds the first block standing on column `p` so reading place stays synced across devices & layouts. */
  const syncBlockForPage = useCallback(
    (p: number, chapterIndex: number) => {
      const article = articleRef.current;
      if (!article) return;
      const originX = article.getBoundingClientRect().left;
      const pageLeft = p * stride - 4;
      const nextPageLeft = (p + 1) * stride - 4;
      const blocks = article.querySelectorAll<HTMLElement>('[data-block]');
      let startingInCol: number | null = null;
      let spanningInCol: number | null = null;
      let lastSeen = 0;
      for (const el of blocks) {
        const rect = el.getBoundingClientRect();
        const left = rect.left - originX;
        const right = rect.right - originX;
        const idx = Number(el.dataset.block ?? 0);
        lastSeen = idx;
        if (left >= pageLeft && left < nextPageLeft) {
          startingInCol = idx;
          break;
        }
        if (spanningInCol === null && (left >= pageLeft || right > p * stride + 4)) {
          spanningInCol = idx;
        }
      }
      place.current = { chapter: chapterIndex, block: startingInCol ?? spanningInCol ?? lastSeen };
      queueSave();
    },
    [stride, queueSave]
  );

  // Measure pages & restore reading position whenever chapter, viewport, or typography changes.
  useLayoutEffect(() => {
    if (!chapter) return;
    if (!isPages) {
      goToBlockScroll(place.current.block);
      setMeasuredChapter(chapter);
      return;
    }
    const article = articleRef.current;
    if (!article || viewport.w === 0 || viewport.h === 0) return;

    const total = Math.max(1, Math.round((article.scrollWidth + COL_GAP) / stride));
    setPageCount(total);

    let targetPage = 0;
    const wasPendingEnd = pendingEnd.current === chapter.index;
    if (wasPendingEnd) {
      targetPage = total - 1;
      pendingEnd.current = null;
    } else if (place.current.block > 0) {
      const targetEl = article.querySelector<HTMLElement>(`[data-block="${place.current.block}"]`);
      if (targetEl) {
        const relLeft = targetEl.getBoundingClientRect().left - article.getBoundingClientRect().left;
        targetPage = Math.max(0, Math.min(total - 1, Math.floor((relLeft + 4) / stride)));
      }
    }

    setAnimateTurn(false);
    setPageIdx(targetPage);
    setMeasuredChapter(chapter);
    if (wasPendingEnd) {
      syncBlockForPage(targetPage, chapter.index);
    }
  }, [
    chapter,
    isPages,
    viewport.w,
    viewport.h,
    pageW,
    pageH,
    stride,
    look.size,
    look.spacing,
    look.measure,
    look.font,
    look.para,
    look.wide,
    goToBlockScroll,
    syncBlockForPage
  ]);

  // Keep active chapter centered when opening the TOC drawer.
  useEffect(() => {
    if (tocOpen) {
      requestAnimationFrame(() => activeTocRef.current?.scrollIntoView({ block: 'center' }));
    } else {
      setTocFilter('');
    }
  }, [tocOpen]);

  // Opening the timer (including via ⌘K) dismisses Typography/TOC and focuses the timer popover.
  const wasTimerOpenRef = useRef(false);
  useEffect(() => {
    if (timerOpen) {
      setPrefsOpen(false);
      setTocOpen(false);
      if (!suspended) {
        requestAnimationFrame(() => timerPopoverRef.current?.focus({ preventScroll: true }));
      }
    } else if (wasTimerOpenRef.current) {
      const activeEl = document.activeElement;
      if (!activeEl || activeEl === document.body || timerPopoverRef.current?.contains(activeEl)) {
        timerBtnRef.current?.focus({ preventScroll: true });
      }
    }
    wasTimerOpenRef.current = timerOpen;
  }, [timerOpen, suspended]);

  const handleScroll = () => {
    if (isPages) return;
    const el = stageRef.current;
    if (!el || !chapter || loading) return;
    measureScrollProgress();
    const top = el.getBoundingClientRect().top + 20;
    const blocks = el.querySelectorAll<HTMLElement>('[data-block]');
    let from = 0;
    let to = blocks.length - 1;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (blocks[middle].getBoundingClientRect().bottom > top) to = middle;
      else from = middle + 1;
    }
    place.current = { chapter: chapter.index, block: Number(blocks[from]?.dataset.block ?? 0) };
    queueSave();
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

  const open = async (target: number, { skipEmptyPages = false, block = 0, startAtEnd = false } = {}) => {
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
      pendingEnd.current = startAtEnd ? loaded.index : null;
      setChapter(loaded);
      setIndex(loaded.index);
      if (!startAtEnd) saveNow();
    } catch (err) {
      if (ticket !== asked.current) return;
      pendingEnd.current = null;
      setAnimateTurn(false);
      setPageIdx(0);
      setPageCount(1);
      setChapter(null);
      setMeasuredChapter(null);
      setProblem(errorText(err, 'Could not open this chapter'));
    }
    if (ticket === asked.current) setLoading(false);
  };

  useEffect(() => {
    playBookOpen();
    let closed = false;
    const load = async () => {
      try {
        const details = await api.getPreview(book.id);
        if (closed) return;
        setInfo(details);
        const left = details.place ?? { chapter: 0, block: 0 };
        savedPlace.current = JSON.stringify(left);
        const validChapter = left.chapter >= 0 && left.chapter < details.chapters.length;
        const startChapter = validChapter ? left.chapter : 0;
        const startBlock = validChapter ? left.block : 0;
        if (details.chapters.length > 0) {
          return open(startChapter, { skipEmptyPages: startChapter === 0 && startBlock === 0, block: startBlock });
        }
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

  const canStepChapter = (to: number) => !loading && to >= 0 && to < count;
  const stepChapter = (by: -1 | 1, startAtEnd = false) => {
    if (canStepChapter(index + by)) open(index + by, { startAtEnd });
  };

  /** Turns one page in Pages mode (crossing cleanly into adjacent chapters), or steps chapter in Scroll mode. */
  const turnPage = (by: -1 | 1) => {
    if (loading) return;
    if (!isPages || !chapter) {
      if (canStepChapter(index + by)) {
        playPageTurn();
        stepChapter(by, isPages && by === -1);
      }
      return;
    }
    const next = pageIdx + by;
    if (next >= 0 && next < pageCount) {
      playPageTurn();
      setAnimateTurn(true);
      setPageIdx(next);
      syncBlockForPage(next, chapter.index);
    } else if (by === 1 && canStepChapter(index + 1)) {
      playPageTurn();
      stepChapter(1, false);
    } else if (by === -1 && canStepChapter(index - 1)) {
      playPageTurn();
      stepChapter(-1, true);
    }
  };

  const canGoPrev = isPages && chapter ? !loading && (pageIdx > 0 || index > 0) : canStepChapter(index - 1);
  const canGoNext = isPages && chapter ? !loading && (pageIdx + 1 < pageCount || index + 1 < count) : canStepChapter(index + 1);

  const isMeasured = Boolean(chapter && measuredChapter === chapter);
  const chapterProgress = !isMeasured ? 0 : isPages ? (pageCount <= 1 ? 1 : (pageIdx + 1) / pageCount) : scrollRatio;
  const chapterWords = useMemo(() => (chapter ? countWords(chapter.blocks) : 0), [chapter]);
  const minutesLeft = useMemo(() => {
    if (!chapterWords) return 0;
    const fracLeft = isPages ? Math.max(0, (pageCount - pageIdx) / Math.max(1, pageCount)) : Math.max(0, 1 - scrollRatio);
    const remainingWords = Math.round(chapterWords * fracLeft);
    return remainingWords < 25 ? 0 : Math.max(1, Math.round(remainingWords / 230));
  }, [chapterWords, isPages, pageCount, pageIdx, scrollRatio]);

  const activeChapterIndex = chapter ? chapter.index : index;
  const bookPercent =
    count > 0 ? Math.min(100, Math.round(((activeChapterIndex + chapterProgress) / count) * 100)) : 0;

  // Report real bookPercent (debounced ~500ms) and only emit 100 once the reader reaches the last page/end of the final chapter.
  const canReportProgress = isMeasured && !loading && count > 0 && chapter !== null && chapter.blocks.length > 0;
  const atEndOfFinalChapter =
    canReportProgress &&
    chapter.index === count - 1 &&
    (isPages ? pageIdx >= pageCount - 1 : scrollRatio >= 0.98);
  const emittableProgress = !canReportProgress
    ? null
    : atEndOfFinalChapter
      ? 100
      : Math.min(98, Math.max(1, bookPercent));

  const onProgressChangeRef = useRef(onProgressChange);
  onProgressChangeRef.current = onProgressChange;
  const lastReportedProgress = useRef<{ bookId: string; pct: number } | null>(null);
  const pendingProgressRef = useRef<{ bookId: string; pct: number } | null>(null);
  const progressTimerRef = useRef<number | undefined>(undefined);

  const flushProgress = useCallback(() => {
    window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = undefined;
    const next = pendingProgressRef.current;
    if (!next) return;
    pendingProgressRef.current = null;
    const prev = lastReportedProgress.current;
    if (prev && prev.bookId === next.bookId && prev.pct === next.pct) return;
    lastReportedProgress.current = next;
    onProgressChangeRef.current?.(next.bookId, next.pct);
  }, []);

  useEffect(() => {
    if (emittableProgress === null) return;
    const prev = lastReportedProgress.current;
    if (prev && prev.bookId === book.id && prev.pct === emittableProgress) {
      window.clearTimeout(progressTimerRef.current);
      progressTimerRef.current = undefined;
      pendingProgressRef.current = null;
      return;
    }
    pendingProgressRef.current = { bookId: book.id, pct: emittableProgress };
    window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(flushProgress, PROGRESS_DEBOUNCE_MS);
  }, [book.id, emittableProgress, flushProgress]);

  useEffect(() => {
    return () => flushProgress();
  }, [flushProgress]);

  const currentTitle = chapters[index]?.title || chapter?.title || (count > 0 ? `Section ${index + 1}` : '');
  const prevChapter = index > 0 ? chapters[index - 1] : null;
  const nextChapter = index + 1 < count ? chapters[index + 1] : null;

  const handleShareToClub = () => {
    if (!onShareToClub) return;
    const selected = window.getSelection()?.toString().trim() || '';
    const quote = selected
      ? selected.length > 1400
        ? `${selected.slice(0, 1400).trimEnd()}…`
        : selected
      : extractFallbackQuote(chapter);
    onShareToClub({
      quote,
      chapter: currentTitle || (count > 0 ? `Chapter ${index + 1}` : ''),
      bookTitle: book.title
    });
  };

  const filteredToc = useMemo(() => {
    const q = tocFilter.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter((c) => (c.title || `section ${c.index + 1}`).toLowerCase().includes(q));
  }, [chapters, tocFilter]);

  const themeVars = THEMES.find((t) => t.id === look.theme)?.vars ?? DARK;
  const lineHeight = LINE_HEIGHTS.find((l) => l.id === look.spacing)?.value ?? 1.7;

  // Keys are taken before anything underneath sees them: this sheet can lie on top of another one.
  const keys = useRef({
    turnPage,
    stepChapter,
    onClose,
    tocOpen,
    prefsOpen,
    timerOpen,
    onToggleTimer,
    suspended,
    look,
    changeLook
  });
  useEffect(() => {
    keys.current = {
      turnPage,
      stepChapter,
      onClose,
      tocOpen,
      prefsOpen,
      timerOpen,
      onToggleTimer,
      suspended,
      look,
      changeLook
    };
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (keys.current.suspended) return;
      if (e.key === 'Escape') {
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.stopPropagation();
        if (keys.current.tocOpen) setTocOpen(false);
        else if (keys.current.prefsOpen) setPrefsOpen(false);
        else if (keys.current.timerOpen) keys.current.onToggleTimer?.(false);
        else keys.current.onClose();
        return;
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable) ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      ) {
        return;
      }
      if (e.key === 't' || e.key === 'T') {
        setPrefsOpen(false);
        keys.current.onToggleTimer?.(false);
        setTocOpen((v) => !v);
        return;
      }
      if (keys.current.tocOpen || keys.current.prefsOpen || keys.current.timerOpen) return;
      if (e.key === 'ArrowLeft') {
        if (e.shiftKey) keys.current.stepChapter(-1);
        else keys.current.turnPage(-1);
      } else if (e.key === 'ArrowRight') {
        if (e.shiftKey) keys.current.stepChapter(1);
        else keys.current.turnPage(1);
      } else if (keys.current.look.flow === 'pages' && (e.key === ' ' || e.key === 'PageDown' || e.key === 'PageUp')) {
        if (e.key === ' ' && e.target instanceof Element && e.target.closest('button, a, [role="button"], summary')) {
          return;
        }
        e.preventDefault();
        keys.current.turnPage(e.key === 'PageUp' || (e.key === ' ' && e.shiftKey) ? -1 : 1);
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

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (prefsOpen) {
      setPrefsOpen(false);
      return;
    }
    if (timerOpen) {
      onToggleTimer?.(false);
      return;
    }
    if (!isPages || tocOpen) return;
    // Ignore clicks on buttons/links or when the reader just selected text to copy.
    if ((e.target as HTMLElement).closest('button, a')) return;
    if (window.getSelection()?.toString().trim()) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    if (relX < 0.25) turnPage(-1);
    else if (relX > 0.75) turnPage(1);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!isPages || tocOpen || prefsOpen || timerOpen) return;
    const dominant = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(dominant) < 18) return;
    const now = Date.now();
    if (now - wheelLock.current < 320) return;
    wheelLock.current = now;
    turnPage(dominant > 0 ? 1 : -1);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isPages || tocOpen || prefsOpen || timerOpen || e.touches.length !== 1) return;
    touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isPages || tocOpen || prefsOpen || timerOpen || !touchStart.current || e.changedTouches.length !== 1) {
      touchStart.current = null;
      return;
    }
    const dx = e.changedTouches[0].clientX - touchStart.current.x;
    const dy = e.changedTouches[0].clientY - touchStart.current.y;
    touchStart.current = null;
    if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      turnPage(dx < 0 ? 1 : -1);
    }
  };

  const articleBody = problem ? (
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
          const shouldIndent = look.para === 'indented' && block.type === 'paragraph' && prev?.type === 'paragraph';
          return <TextBlock key={i} block={block} index={i} indented={shouldIndent} />;
        })
      )}

      {chapter.truncated && (
        <p className={`${note} mt-6 text-center`}>This chapter is too long to show in full. It stops here.</p>
      )}

      {/* End-of-chapter ornament / link */}
      {isPages ? (
        <div className="mt-8 pt-4 border-t border-[var(--r-rule)] flex items-center justify-between gap-3 break-inside-avoid">
          <span className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
            {nextChapter ? 'End of chapter' : 'Finis'}
          </span>
          {nextChapter && (
            <button
              type="button"
              onClick={() => stepChapter(1)}
              className="bg-transparent border-0 p-0 text-right cursor-pointer group min-w-0 max-w-[65%]"
            >
              <span className="font-serif-editorial italic text-[14px] text-[var(--r-ink)] group-hover:text-[var(--r-accent)] truncate block transition-colors">
                {nextChapter.title || `Section ${nextChapter.index + 1}`} →
              </span>
            </button>
          )}
        </div>
      ) : (
        <div className="mt-12 pt-6 border-t border-[var(--r-rule)] flex items-center justify-between gap-4">
          {prevChapter ? (
            <button
              type="button"
              onClick={() => stepChapter(-1)}
              disabled={!canStepChapter(index - 1)}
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
              onClick={() => stepChapter(1)}
              disabled={!canStepChapter(index + 1)}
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
      )}
    </>
  );

  return (
    <div
      style={themeVars}
      className={`fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-stretch sm:items-center justify-center ${
        look.wide ? 'p-0' : 'p-0 sm:p-5'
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
            : 'sm:max-w-[860px] sm:h-[min(900px,100%)] sm:border border-[var(--r-rule)] sm:rounded-[24px]'
        }`}
      >
        {/* Concentric Editorial Top Bar */}
        <header
          className={`relative z-20 shrink-0 flex items-center justify-between gap-2.5 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] pb-3 border-b border-[var(--r-rule)] ${
            look.wide
              ? 'pl-[max(0.875rem,env(safe-area-inset-left,0px))] pr-[max(0.875rem,env(safe-area-inset-right,0px))] sm:pl-[max(1.25rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.25rem,env(safe-area-inset-right,0px))]'
              : 'pl-[max(0.875rem,env(safe-area-inset-left,0px))] pr-[max(0.875rem,env(safe-area-inset-right,0px))] sm:pl-[max(0.75rem,env(safe-area-inset-left,0px))] sm:pr-[max(0.75rem,env(safe-area-inset-right,0px))]'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            {count > 0 && (
              <button
                type="button"
                onClick={() => {
                  setPrefsOpen(false);
                  onToggleTimer?.(false);
                  setTocOpen((v) => !v);
                }}
                aria-expanded={tocOpen}
                aria-label="Table of contents"
                title="Contents (T)"
                className={
                  tocOpen
                    ? `${iconBtnBase} bg-[var(--r-chip)] border-[var(--r-accent)]/55 text-[var(--r-accent)]`
                    : cornerBtn
                }
              >
                <ListBullets size={17} />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (count > 0) {
                  setPrefsOpen(false);
                  onToggleTimer?.(false);
                  setTocOpen((v) => !v);
                }
              }}
              className={`touch-target min-w-0 min-h-11 md:min-h-0 flex flex-col justify-center text-left bg-transparent border-0 p-0 cursor-pointer group ${count === 0 ? 'pl-1.5' : ''}`}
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

          <div className="shrink-0 flex items-center gap-1.5">
            {timer && (
              <ReaderTimerHudButton
                timer={timer}
                timerOpen={timerOpen}
                buttonRef={timerBtnRef}
                iconBtnClassName={iconBtn}
                onClick={() => {
                  setTocOpen(false);
                  setPrefsOpen(false);
                  onToggleTimer?.(!timerOpen);
                }}
              />
            )}
            {canShareToClub && onShareToClub && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  handleShareToClub();
                  setTocOpen(false);
                  setPrefsOpen(false);
                  onToggleTimer?.(false);
                }}
                aria-label="Share quote to Book Club"
                title="Share highlighted text or chapter quote to your Book Club"
                className="touch-target shrink-0 h-11 w-11 sm:w-auto sm:px-3 md:h-9 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] border border-[var(--r-rule)] hover:border-[var(--r-accent)]/55 text-[var(--r-ink)] text-[12px] font-medium whitespace-nowrap cursor-pointer transition-colors"
              >
                <ChatsCircle size={16} className="shrink-0 text-[var(--r-accent)]" />
                <span className="hidden sm:inline">Share to Club</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setTocOpen(false);
                onToggleTimer?.(false);
                setPrefsOpen((v) => !v);
              }}
              aria-expanded={prefsOpen}
              aria-label="Reading settings"
              title="Typography & layout"
              className={
                prefsOpen
                  ? `${iconBtnBase} bg-[var(--r-chip)] border-[var(--r-accent)]/55 text-[var(--r-accent)]`
                  : iconBtn
              }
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
            <button type="button" onClick={onClose} aria-label="Close the book" title="Close (Esc)" className={cornerBtn}>
              <X size={17} />
            </button>
          </div>
        </header>

        {/* Razor-thin chapter reading progress hairline */}
        <div className="shrink-0 h-[2px] w-full bg-[var(--r-rule)]/40 overflow-hidden" aria-hidden="true">
          <div
            className="h-full bg-[var(--r-accent)] transition-[width] duration-200"
            style={{ width: `${Math.round(chapterProgress * 100)}%` }}
          />
        </div>

        <div className="relative flex-1 min-h-0 flex flex-col">
          {/* Quiet Reading Desk Timer Popover */}
          {timer && timerOpen && (
            <div
              ref={timerPopoverRef}
              role="region"
              aria-label="Reading desk timer"
              tabIndex={-1}
              className="absolute right-[max(0.75rem,env(safe-area-inset-right,0px))] sm:right-[max(1.25rem,env(safe-area-inset-right,0px))] top-3 z-30 w-[312px] max-w-[calc(100%-1.5rem-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px))] max-h-[calc(100%-24px)] overflow-y-auto overscroll-contain rounded-[20px] bg-[var(--r-page)] border border-[var(--r-rule)] shadow-2xl p-4 focus:outline-none"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <ReadingTimerPanel
                timer={timer}
                variant="reader"
                onClose={() => onToggleTimer?.(false)}
              />
            </div>
          )}

          {/* Typography & Layout Popover */}
          {prefsOpen && (
            <div
              className="absolute right-3 top-3 z-30 w-[296px] max-w-[calc(100%-24px)] max-h-[calc(100%-24px)] overflow-y-auto rounded-[20px] bg-[var(--r-page)] border border-[var(--r-rule)] shadow-2xl p-4 flex flex-col gap-3.5"
              onMouseDown={(e) => e.stopPropagation()}
            >
              {/* Pages vs Scroll toggle */}
              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Reading flow
                </div>
                <div className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-1 rounded-xl border border-[var(--r-rule)]">
                  {([
                    ['pages', 'Pages'],
                    ['scroll', 'Scroll']
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => changeLook({ flow: id })}
                      className={`touch-target h-11 md:h-8 rounded-lg text-[12px] border-0 cursor-pointer transition-colors ${
                        look.flow === id
                          ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                          : 'bg-transparent text-[var(--r-muted)] hover:text-[var(--r-ink)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Page
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {THEMES.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => changeLook({ theme: t.id })}
                      style={{ background: t.bg, color: t.fg }}
                      className={`touch-target h-11 md:h-9 rounded-xl text-[11.5px] font-medium cursor-pointer transition-all ${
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
                <div className="flex items-center justify-between font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  <span>Text size</span>
                  <span>{TEXT_SIZES[look.size]}px</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => changeLook({ size: Math.max(0, look.size - 1) })}
                    disabled={look.size === 0}
                    aria-label="Smaller text"
                    className="touch-target h-11 md:h-9 rounded-xl bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] disabled:opacity-35 border border-[var(--r-rule)] text-[var(--r-ink)] font-serif-editorial text-[14px] cursor-pointer transition-colors"
                  >
                    A−
                  </button>
                  <button
                    type="button"
                    onClick={() => changeLook({ size: Math.min(TEXT_SIZES.length - 1, look.size + 1) })}
                    disabled={look.size === TEXT_SIZES.length - 1}
                    aria-label="Larger text"
                    className="touch-target h-11 md:h-9 rounded-xl bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] disabled:opacity-35 border border-[var(--r-rule)] text-[var(--r-ink)] font-serif-editorial text-[19px] cursor-pointer transition-colors"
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
                  <div className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-1 rounded-xl border border-[var(--r-rule)]">
                    {(['serif', 'sans'] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => changeLook({ font: f })}
                        className={`touch-target h-11 md:h-7 rounded-lg text-[11px] border-0 cursor-pointer transition-colors ${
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
                  <div className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-1 rounded-xl border border-[var(--r-rule)]">
                    {(['spaced', 'indented'] as const).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => changeLook({ para: p })}
                        className={`touch-target h-11 md:h-7 rounded-lg text-[11px] border-0 cursor-pointer transition-colors ${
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
                <div className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-1 rounded-xl border border-[var(--r-rule)]">
                  {LINE_HEIGHTS.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() => changeLook({ spacing: l.id })}
                      className={`touch-target h-11 md:h-7 rounded-lg text-[11px] border-0 cursor-pointer transition-colors ${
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
                <div className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-1 rounded-xl border border-[var(--r-rule)]">
                  {MEASURES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => changeLook({ measure: m.id })}
                      className={`touch-target h-11 md:h-7 rounded-lg text-[11px] border-0 cursor-pointer transition-colors ${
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

              <div className="flex items-center justify-between pt-2 border-t border-[var(--r-rule)]">
                <span className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
                  Bookshop sound
                </span>
                <button
                  type="button"
                  onClick={toggleSound}
                  aria-pressed={soundOn}
                  className={`touch-target-sq min-w-11 md:min-w-0 h-11 md:h-7 px-3.5 md:px-3 rounded-full text-[11px] border cursor-pointer transition-colors ${
                    soundOn
                      ? 'bg-[var(--r-chip)] border-[var(--r-accent)] text-[var(--r-ink)] font-medium'
                      : 'bg-transparent border-[var(--r-rule)] text-[var(--r-muted)]'
                  }`}
                >
                  {soundOn ? 'On' : 'Muted'}
                </button>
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
                    className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] border-0 text-[var(--r-muted)] cursor-pointer"
                  >
                    <X size={16} className="md:w-3.5 md:h-3.5" />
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
                        className="touch-target w-full min-h-11 md:min-h-0 md:h-8 bg-[var(--r-chip)] border border-[var(--r-rule)] rounded-lg pl-8 pr-2.5 py-2 md:py-0 text-[12px] text-[var(--r-ink)] placeholder:text-[var(--r-muted)] focus:outline-none focus:border-[var(--r-accent)]"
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
                          className={`touch-target w-full min-h-11 md:min-h-0 flex items-baseline gap-3 px-4 py-2.5 text-left border-0 cursor-pointer transition-colors ${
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

          {/* Main Reading Canvas: Paginated Book Columns OR Continuous Scroll */}
          <div
            ref={stageRef}
            onScroll={handleScroll}
            onClick={handleStageClick}
            onWheel={handleWheel}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            className={`relative flex-1 min-h-0 ${
              isPages
                ? 'overflow-hidden flex items-center justify-center select-text group/stage'
                : 'overflow-y-auto overscroll-contain'
            }`}
          >
            {isPages ? (
              <>
                {/* Subtle desktop hover arrows on left/right margins */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    turnPage(-1);
                  }}
                  disabled={!canGoPrev}
                  aria-label="Previous page"
                  className="hidden sm:grid place-items-center absolute left-2 top-1/2 -translate-y-1/2 z-10 touch-target-sq w-11 md:w-9 h-16 rounded-xl bg-transparent hover:bg-[var(--r-chip)]/80 border-0 text-[var(--r-muted)] hover:text-[var(--r-ink)] opacity-0 group-hover/stage:opacity-100 disabled:!opacity-0 cursor-pointer transition-opacity"
                >
                  <CaretLeft size={20} />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    turnPage(1);
                  }}
                  disabled={!canGoNext}
                  aria-label="Next page"
                  className="hidden sm:grid place-items-center absolute right-2 top-1/2 -translate-y-1/2 z-10 touch-target-sq w-11 md:w-9 h-16 rounded-xl bg-transparent hover:bg-[var(--r-chip)]/80 border-0 text-[var(--r-muted)] hover:text-[var(--r-ink)] opacity-0 group-hover/stage:opacity-100 disabled:!opacity-0 cursor-pointer transition-opacity"
                >
                  <CaretRight size={20} />
                </button>

                {/* Clipped single-page viewport frame */}
                <div className="overflow-hidden" style={{ width: pageW, height: pageH }}>
                  <article
                    ref={articleRef}
                    lang={languageTag(info?.language ?? '')}
                    aria-busy={loading}
                    style={{
                      width: pageW,
                      height: pageH,
                      columnWidth: `${pageW}px`,
                      columnGap: `${COL_GAP}px`,
                      columnFill: 'auto',
                      fontSize: TEXT_SIZES[look.size],
                      lineHeight,
                      transform: chapter ? `translateX(-${pageIdx * stride}px)` : 'none',
                      transition: animateTurn ? 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none'
                    }}
                    className={`text-[var(--r-text)] break-words ${
                      look.font === 'serif' ? 'font-serif-editorial' : 'font-sans'
                    } ${loading && chapter ? 'opacity-45' : ''}`}
                  >
                    {articleBody}
                  </article>
                </div>
              </>
            ) : (
              <article
                ref={articleRef}
                lang={languageTag(info?.language ?? '')}
                aria-busy={loading}
                style={{
                  fontSize: TEXT_SIZES[look.size],
                  lineHeight,
                  maxWidth: measureDef.ch
                }}
                className={`mx-auto pl-[max(1.5rem,env(safe-area-inset-left,0px))] pr-[max(1.5rem,env(safe-area-inset-right,0px))] sm:pl-[max(2.5rem,env(safe-area-inset-left,0px))] sm:pr-[max(2.5rem,env(safe-area-inset-right,0px))] pt-8 sm:pt-10 pb-[calc(3.5rem+env(safe-area-inset-bottom,0px))] text-[var(--r-text)] break-words transition-opacity ${
                  look.font === 'serif' ? 'font-serif-editorial' : 'font-sans'
                } ${loading && chapter ? 'opacity-45' : ''}`}
              >
                {articleBody}
              </article>
            )}
          </div>

          {/* Concentric Editorial Running Footer */}
          {count > 0 && (
            <footer
              className={`shrink-0 flex items-center justify-between gap-2.5 pt-2.5 sm:pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] border-t border-[var(--r-rule)] font-mono-editorial text-[10.5px] tracking-[0.06em] text-[var(--r-muted)] ${
                look.wide
                  ? 'pl-[max(0.875rem,env(safe-area-inset-left,0px))] pr-[max(0.875rem,env(safe-area-inset-right,0px))] sm:pl-[max(1.25rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.25rem,env(safe-area-inset-right,0px))]'
                  : 'pl-[max(0.875rem,env(safe-area-inset-left,0px))] pr-[max(0.875rem,env(safe-area-inset-right,0px))] sm:pl-[max(0.75rem,env(safe-area-inset-left,0px))] sm:pr-[max(0.75rem,env(safe-area-inset-right,0px))]'
              }`}
            >
              <div className="flex items-center gap-0.5 min-w-0 p-1 rounded-xl bg-[var(--r-chip)]/75 border border-[var(--r-rule)]">
                <button
                  type="button"
                  onClick={() => turnPage(-1)}
                  disabled={!canGoPrev}
                  aria-label={isPages ? 'Previous page' : 'Previous chapter'}
                  className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-lg bg-transparent hover:bg-[var(--r-page)] disabled:opacity-35 disabled:hover:bg-transparent border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default shrink-0 transition-colors"
                >
                  <ArrowLeft size={14} className="md:w-[13px] md:h-[13px]" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPrefsOpen(false);
                    onToggleTimer?.(false);
                    setTocOpen((v) => !v);
                  }}
                  className="touch-target h-11 md:h-7 bg-transparent border-0 px-2.5 md:px-2 rounded-lg hover:bg-[var(--r-page)] text-[var(--r-text)] cursor-pointer font-mono-editorial text-[10.5px] truncate transition-colors"
                >
                  {isPages && chapter
                    ? `Page ${pageIdx + 1} of ${pageCount} · Ch ${index + 1}/${count}`
                    : `Ch ${index + 1} of ${count}`}
                </button>
                <button
                  type="button"
                  onClick={() => turnPage(1)}
                  disabled={!canGoNext}
                  aria-label={isPages ? 'Next page' : 'Next chapter'}
                  className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-lg bg-transparent hover:bg-[var(--r-page)] disabled:opacity-35 disabled:hover:bg-transparent border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default shrink-0 transition-colors"
                >
                  <ArrowRight size={14} className="md:w-[13px] md:h-[13px]" />
                </button>
              </div>

              <div className="flex items-center gap-2.5 shrink-0 tabular-nums">
                {minutesLeft > 0 && <span className="hidden sm:inline">~{minutesLeft} min left</span>}
                <span className="h-9 inline-flex items-center px-3 rounded-xl bg-[var(--r-chip)]/55 border border-[var(--r-rule)]/75 text-[var(--r-text)] whitespace-nowrap">
                  {bookPercent}%<span className="hidden min-[420px]:inline">&nbsp;of book</span>
                </span>
              </div>
            </footer>
          )}
        </div>
      </div>
    </div>
  );
};
