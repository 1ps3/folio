import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowsInSimple,
  ArrowsOutSimple,
  CaretLeft,
  CaretRight,
  Check,
  ListBullets,
  MagnifyingGlass,
  TextAa,
  X
} from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { playBookOpen, playPageTurn, useFoley } from '../foley';
import { errorText, todayIso } from '../format';
import { prefersReducedMotion } from '../motion';
import type { Book, BookPreview, PreviewChapter, ReadingPlace } from '../types';
import { PAPER, SEPIA, TextBlock, languageTag } from './BookText';

interface ReaderSheetProps {
  book: Book;
  onClose: () => void;
  onQuickUpdateBook?: (book: Book, patch: Partial<Book>) => Promise<void>;
  offline?: boolean;
}

/** A book often opens with a cover and a title page that hold only pictures; that many are stepped over. */
const EMPTY_OPENING_PAGES = 4;
const COL_GAP = 48;

const iconBtn =
  'shrink-0 min-w-11 min-h-11 sm:min-w-9 sm:min-h-9 w-10 h-10 sm:w-9 sm:h-9 grid place-items-center rounded-lg bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 disabled:hover:bg-transparent border border-transparent hover:border-[var(--r-rule)] text-[var(--r-text)] cursor-pointer disabled:cursor-default transition-colors';
const note = 'm-0 font-mono-editorial text-[11px] leading-[16px] uppercase tracking-[0.1em] text-[var(--r-muted)]';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusablesIn(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  );
}

// ── How the page looks, kept on this device ──

const TEXT_SIZES = [14, 15, 16.5, 18, 20, 22, 24.5, 28];
const LINE_HEIGHTS = [
  { id: 'tight', label: 'Compact', value: 1.5 },
  { id: 'book', label: 'Book', value: 1.7 },
  { id: 'airy', label: 'Airy', value: 1.92 }
] as const;
const MEASURES = [
  { id: 'narrow', label: 'Narrow', ch: '54ch', chNum: 54, px: 520 },
  { id: 'medium', label: 'Medium', ch: '64ch', chNum: 64, px: 620 },
  { id: 'wide', label: 'Wide', ch: '76ch', chNum: 76, px: 740 }
] as const;

type ThemeId = 'dark' | 'sepia' | 'paper';
type SpacingId = (typeof LINE_HEIGHTS)[number]['id'];
type MeasureId = (typeof MEASURES)[number]['id'];
type FontId = 'serif' | 'sans';
type ParaId = 'spaced' | 'indented';
type AlignId = 'ragged' | 'justified';
type FlowId = 'pages' | 'scroll';
type SpreadId = 1 | 2;

const LOOK_KEY = 'folio-reader';
interface Look {
  size: number;
  theme: ThemeId;
  spacing: SpacingId;
  measure: MeasureId;
  font: FontId;
  para: ParaId;
  align: AlignId;
  flow: FlowId;
  spread: SpreadId;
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
    align: 'ragged',
    flow: 'pages',
    spread: 2,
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
    if (saved.align === 'ragged' || saved.align === 'justified') look.align = saved.align;
    if (saved.flow === 'pages' || saved.flow === 'scroll') look.flow = saved.flow;
    if (saved.spread === 1 || saved.spread === 2) look.spread = saved.spread;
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
  '--r-muted': '#968f84',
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

/** Scrolling or turning pauses for this long before the place is saved. */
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
 * Reading a stored EPUB in either paginated book mode (default, with optional
 * 2-page open-book spread in wide fullscreen) or continuous scroll mode.
 * Typography and layout stay on this device; the reading place syncs to the
 * server so any device opens at the same paragraph.
 */
export const ReaderSheet: React.FC<ReaderSheetProps> = ({ book, onClose, onQuickUpdateBook, offline = false }) => {
  const [info, setInfo] = useState<BookPreview | null>(null);
  const [index, setIndex] = useState(0);
  const [chapter, setChapter] = useState<PreviewChapter | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [tocOpen, setTocOpen] = useState(false);
  const [tocFilter, setTocFilter] = useState('');
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [scrollRatio, setScrollRatio] = useState(0);
  const [finishing, setFinishing] = useState(false);

  // Paginated mode state (pageIdx is the 0-indexed left-most visible column)
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const [wideViewport, setWideViewport] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1180px)').matches
      : typeof window !== 'undefined'
        ? window.innerWidth >= 1180
        : false
  );
  const [pageIdx, setPageIdx] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [animateTurn, setAnimateTurn] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const activeTocRef = useRef<HTMLButtonElement>(null);
  const tocTriggerRef = useRef<HTMLButtonElement>(null);
  const prefsTriggerRef = useRef<HTMLButtonElement>(null);
  const tocPanelRef = useRef<HTMLElement>(null);
  const tocFilterRef = useRef<HTMLInputElement>(null);
  const tocCloseRef = useRef<HTMLButtonElement>(null);
  const prefsPanelRef = useRef<HTMLDivElement>(null);

  const pendingEnd = useRef<number | null>(null);
  const wheelState = useRef({ lastTurnAt: 0, lastEventAt: 0, lastAbs: 0, lastSign: 0, turnedInStream: false });
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  // Answers come back in any order; only the one asked for last is shown.
  const asked = useRef(0);
  // Track genuine reading progression before auto-promoting Unread -> Reading.
  const pageTurnsRef = useRef(0);
  const promotedRef = useRef(false);
  const initialChapterRef = useRef<number | null>(null);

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

  const closeToc = useCallback((restoreFocus = true) => {
    setTocOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => tocTriggerRef.current?.focus());
    }
  }, []);

  const closePrefs = useCallback((restoreFocus = true) => {
    setPrefsOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => prefsTriggerRef.current?.focus());
    }
  }, []);

  const setChromeHiddenSafe = useCallback((next: boolean) => {
    if (next) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !stageRef.current?.contains(active)) {
        dialogRef.current?.focus({ preventScroll: true });
      }
    }
    setChromeHidden(next);
  }, []);

  const openToc = useCallback(() => {
    setChromeHidden(false);
    setPrefsOpen(false);
    setTocOpen(true);
  }, []);

  const openPrefs = useCallback(() => {
    setChromeHidden(false);
    setTocOpen(false);
    setPrefsOpen(true);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1180px)');
    setWideViewport(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setWideViewport(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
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

  const fontSize = TEXT_SIZES[look.size] ?? 18;
  const measureDef = MEASURES.find((m) => m.id === look.measure) ?? MEASURES[1];
  const canSpread = isPages && look.wide && viewport.w >= 1180;
  const isSpread = canSpread && look.spread === 2;
  const wideCapable = canSpread || (isPages && wideViewport);

  const padX = viewport.w < 640 ? 22 : isSpread ? 64 : 44;
  const padY = viewport.h < 560 ? 18 : 30;
  // Gently scale column measure with chosen font size (ch × fontSize) while clamping cleanly to viewport.
  const desiredColW = Math.round(measureDef.chNum * fontSize * 0.54);
  const maxSingleW = Math.max(220, viewport.w - padX * 2);
  const maxSpreadColW = Math.max(220, Math.floor((viewport.w - padX * 2 - COL_GAP) / 2));
  const pageW = isSpread
    ? Math.max(220, Math.min(maxSpreadColW, desiredColW))
    : Math.max(220, Math.min(maxSingleW, desiredColW));
  const pageH = Math.max(180, viewport.h - padY * 2);
  const colStride = pageW + COL_GAP;
  const pagesPerView = isSpread ? 2 : 1;
  const stride = colStride * pagesPerView;
  const frameW = isSpread ? pageW * 2 + COL_GAP : pageW;

  // ── The place in the book ──
  const place = useRef<ReadingPlace>({ chapter: 0, block: 0 });
  const savedPlace = useRef('');
  const saveTimer = useRef<number | undefined>(undefined);
  const saveNow = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    if (offline) return;
    const now = JSON.stringify(place.current);
    if (savedPlace.current === '' || savedPlace.current === now) return;
    savedPlace.current = now;
    api.savePlace(book.id, place.current).catch(() => {});
  }, [book.id, offline]);

  const queueSave = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    if (offline) return;
    saveTimer.current = window.setTimeout(saveNow, SAVE_AFTER_MS);
  }, [saveNow, offline]);

  const maybePromoteReading = useCallback(() => {
    if (promotedRef.current || offline || !onQuickUpdateBook) return;
    if (book.reading_status !== 'unread') {
      promotedRef.current = true;
      return;
    }
    promotedRef.current = true;
    onQuickUpdateBook(book, { reading_status: 'reading' }).catch(() => {
      promotedRef.current = false;
    });
  }, [book, offline, onQuickUpdateBook]);

  const handleMarkFinished = async () => {
    if (!onQuickUpdateBook || offline || finishing || book.reading_status === 'finished') return;
    setFinishing(true);
    try {
      await onQuickUpdateBook(book, {
        reading_status: 'finished',
        finished_at: book.finished_at || todayIso(),
        reading_progress: 100
      });
    } finally {
      setFinishing(false);
    }
  };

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

  /**
   * Finds the first block standing on column `p` (always the left-hand column
   * in 2-page spread mode) so reading progress never drifts across layouts.
   */
  const syncBlockForPage = useCallback(
    (p: number, chapterIndex: number) => {
      const article = articleRef.current;
      if (!article) return;
      const originX = article.getBoundingClientRect().left;
      const pageLeft = p * colStride - 4;
      const nextPageLeft = (p + 1) * colStride - 4;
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
        if (spanningInCol === null && (left >= pageLeft || right > p * colStride + 4)) {
          spanningInCol = idx;
        }
      }
      place.current = { chapter: chapterIndex, block: startingInCol ?? spanningInCol ?? lastSeen };
      queueSave();
    },
    [colStride, queueSave]
  );

  // Measure pages & restore reading position whenever chapter, viewport, or typography changes.
  useLayoutEffect(() => {
    if (!chapter) return;
    if (!isPages) {
      goToBlockScroll(place.current.block);
      return;
    }
    const article = articleRef.current;
    if (!article || viewport.w === 0 || viewport.h === 0) return;

    const total = Math.max(1, Math.round((article.scrollWidth + COL_GAP) / colStride));
    setPageCount(total);

    let targetPage = 0;
    const wasPendingEnd = pendingEnd.current === chapter.index;
    if (wasPendingEnd) {
      targetPage = isSpread ? Math.floor((total - 1) / 2) * 2 : total - 1;
      pendingEnd.current = null;
    } else if (place.current.block > 0) {
      const targetEl = article.querySelector<HTMLElement>(`[data-block="${place.current.block}"]`);
      if (targetEl) {
        const relLeft = targetEl.getBoundingClientRect().left - article.getBoundingClientRect().left;
        const rawCol = Math.max(0, Math.min(total - 1, Math.floor((relLeft + 4) / colStride)));
        targetPage = isSpread ? Math.floor(rawCol / 2) * 2 : rawCol;
      }
    }

    setAnimateTurn(false);
    setPageIdx(targetPage);
    if (wasPendingEnd) {
      syncBlockForPage(targetPage, chapter.index);
    }
  }, [
    chapter,
    isPages,
    isSpread,
    viewport.w,
    viewport.h,
    pageW,
    pageH,
    colStride,
    stride,
    look.size,
    look.spacing,
    look.measure,
    look.font,
    look.para,
    look.align,
    look.spread,
    look.wide,
    goToBlockScroll,
    syncBlockForPage
  ]);

  // Move keyboard focus cleanly into the TOC drawer when opened and scroll active chapter into view.
  useEffect(() => {
    if (tocOpen) {
      requestAnimationFrame(() => {
        activeTocRef.current?.scrollIntoView({ block: 'center' });
        if (tocFilterRef.current) tocFilterRef.current.focus();
        else if (activeTocRef.current) activeTocRef.current.focus();
        else tocCloseRef.current?.focus();
      });
    } else {
      setTocFilter('');
    }
  }, [tocOpen]);

  // Move keyboard focus cleanly into the Typography popover when opened.
  useEffect(() => {
    if (!prefsOpen) return;
    requestAnimationFrame(() => {
      const items = focusablesIn(prefsPanelRef.current);
      (items[0] ?? prefsPanelRef.current)?.focus();
    });
  }, [prefsOpen]);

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

  const open = async (
    target: number,
    { skipEmptyPages = false, block = 0, startAtEnd = false, userInitiated = false } = {}
  ) => {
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
      if (initialChapterRef.current === null) {
        initialChapterRef.current = loaded.index;
      } else if (userInitiated && loaded.index !== initialChapterRef.current) {
        maybePromoteReading();
      }
      place.current = { chapter: loaded.index, block };
      pendingEnd.current = startAtEnd ? loaded.index : null;
      setChapter(loaded);
      setIndex(loaded.index);
      if (!startAtEnd) saveNow();
      if (userInitiated) {
        requestAnimationFrame(() => dialogRef.current?.focus());
      }
    } catch (err) {
      if (ticket !== asked.current) return;
      pendingEnd.current = null;
      setAnimateTurn(false);
      setPageIdx(0);
      setPageCount(1);
      setChapter(null);
      setProblem(
        offline
          ? 'You are offline. Reconnect to your home server to open this chapter.'
          : errorText(err, 'Could not open this chapter')
      );
    }
    if (ticket === asked.current) setLoading(false);
  };

  useEffect(() => {
    pageTurnsRef.current = 0;
    promotedRef.current = false;
    initialChapterRef.current = null;
    setFinishing(false);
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
        setProblem(
          offline
            ? 'You are offline. Reconnect to your home server to read this book.'
            : errorText(err, 'Could not open this book')
        );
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
    if (canStepChapter(index + by)) open(index + by, { startAtEnd, userInitiated: true });
  };

  /** Turns one page (or one 2-page spread) in Pages mode, or steps chapter in Scroll mode. */
  const turnPage = (by: -1 | 1) => {
    if (loading) return;
    if (!isPages || !chapter) {
      if (canStepChapter(index + by)) {
        playPageTurn();
        pageTurnsRef.current += 1;
        if (pageTurnsRef.current >= 2) maybePromoteReading();
        stepChapter(by, isPages && by === -1);
      }
      return;
    }
    const next = pageIdx + by * pagesPerView;
    if (next >= 0 && next < pageCount) {
      playPageTurn();
      pageTurnsRef.current += 1;
      if (pageTurnsRef.current >= 2) maybePromoteReading();
      setAnimateTurn(!prefersReducedMotion());
      setPageIdx(next);
      syncBlockForPage(next, chapter.index);
    } else if (by === 1 && canStepChapter(index + 1)) {
      playPageTurn();
      pageTurnsRef.current += 1;
      if (pageTurnsRef.current >= 2) maybePromoteReading();
      stepChapter(1, false);
    } else if (by === -1 && canStepChapter(index - 1)) {
      playPageTurn();
      pageTurnsRef.current += 1;
      if (pageTurnsRef.current >= 2) maybePromoteReading();
      stepChapter(-1, true);
    }
  };

  const canGoPrev = isPages && chapter ? !loading && (pageIdx > 0 || index > 0) : canStepChapter(index - 1);
  const canGoNext =
    isPages && chapter ? !loading && (pageIdx + pagesPerView < pageCount || index + 1 < count) : canStepChapter(index + 1);

  const chapterProgress = !chapter
    ? 0
    : isPages
      ? pageCount <= pagesPerView
        ? 1
        : Math.min(1, (pageIdx + pagesPerView) / pageCount)
      : scrollRatio;
  const chapterWords = useMemo(() => (chapter ? countWords(chapter.blocks) : 0), [chapter]);
  const minutesLeft = useMemo(() => {
    if (!chapterWords) return 0;
    const fracLeft = isPages ? Math.max(0, (pageCount - pageIdx) / Math.max(1, pageCount)) : Math.max(0, 1 - scrollRatio);
    const remainingWords = Math.round(chapterWords * fracLeft);
    return remainingWords < 25 ? 0 : Math.max(1, Math.round(remainingWords / 230));
  }, [chapterWords, isPages, pageCount, pageIdx, scrollRatio]);

  const bookPercent =
    count > 0 ? Math.min(100, Math.round(((index + chapterProgress) / count) * 100)) : 0;

  const currentTitle = chapters[index]?.title || chapter?.title || (count > 0 ? `Section ${index + 1}` : '');
  const prevChapter = index > 0 ? chapters[index - 1] : null;
  const nextChapter = index + 1 < count ? chapters[index + 1] : null;
  const isFinished = book.reading_status === 'finished';

  const filteredToc = useMemo(() => {
    const q = tocFilter.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter((c) => (c.title || `section ${c.index + 1}`).toLowerCase().includes(q));
  }, [chapters, tocFilter]);

  const themeVars = THEMES.find((t) => t.id === look.theme)?.vars ?? DARK;
  const lineHeight = LINE_HEIGHTS.find((l) => l.id === look.spacing)?.value ?? 1.7;

  // Dual running page numbers in 2-page spread mode (handling odd final page cleanly).
  const pageReadout = useMemo(() => {
    if (!isPages || !chapter) return `Ch ${index + 1} of ${count}`;
    if (isSpread) {
      const leftPg = pageIdx + 1;
      const rightPg = Math.min(pageCount, pageIdx + 2);
      const pagesStr = rightPg > leftPg ? `pp. ${leftPg}–${rightPg} of ${pageCount}` : `p. ${leftPg} of ${pageCount}`;
      return `${pagesStr} · Ch ${index + 1}/${count}`;
    }
    return `Page ${pageIdx + 1} of ${pageCount} · Ch ${index + 1}/${count}`;
  }, [isPages, chapter, isSpread, pageIdx, pageCount, index, count]);

  // Keys are taken before anything underneath sees them: this sheet can lie on top of another one.
  const keys = useRef({
    turnPage,
    stepChapter,
    onClose,
    closeToc,
    closePrefs,
    openToc,
    setChromeHiddenSafe,
    tocOpen,
    prefsOpen,
    chromeHidden,
    look,
    changeLook,
    count
  });
  useEffect(() => {
    keys.current = {
      turnPage,
      stepChapter,
      onClose,
      closeToc,
      closePrefs,
      openToc,
      setChromeHiddenSafe,
      tocOpen,
      prefsOpen,
      chromeHidden,
      look,
      changeLook,
      count
    };
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Trap Tab inside open TOC drawer or Typography popover so keyboard users stay oriented.
      if (e.key === 'Tab' && (keys.current.tocOpen || keys.current.prefsOpen)) {
        const panel = keys.current.tocOpen ? tocPanelRef.current : prefsPanelRef.current;
        const items = focusablesIn(panel);
        if (items.length > 0) {
          const first = items[0];
          const last = items[items.length - 1];
          const active = document.activeElement as HTMLElement | null;
          if (e.shiftKey) {
            if (!active || active === first || !panel?.contains(active)) {
              e.preventDefault();
              e.stopPropagation();
              last.focus();
            }
          } else if (!active || active === last || !panel?.contains(active)) {
            e.preventDefault();
            e.stopPropagation();
            first.focus();
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        e.stopPropagation();
        if (keys.current.tocOpen) keys.current.closeToc(true);
        else if (keys.current.prefsOpen) keys.current.closePrefs(true);
        else if (keys.current.chromeHidden) setChromeHidden(false);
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
        if (keys.current.count > 0) {
          if (keys.current.tocOpen) keys.current.closeToc(true);
          else keys.current.openToc();
        }
        return;
      }
      if (keys.current.tocOpen || keys.current.prefsOpen) return;
      if (e.key === 'h' || e.key === 'H') {
        keys.current.setChromeHiddenSafe(!keys.current.chromeHidden);
        return;
      }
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
      closePrefs(false);
      return;
    }
    if (tocOpen) return;
    // Ignore clicks on buttons/links or when the reader just selected text to copy.
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea, [role="button"]')) return;
    if (window.getSelection()?.toString().trim()) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    if (isPages) {
      if (relX < 0.25) turnPage(-1);
      else if (relX > 0.75) turnPage(1);
      else setChromeHiddenSafe(!chromeHidden);
    } else if (relX >= 0.25 && relX <= 0.75) {
      setChromeHiddenSafe(!chromeHidden);
    }
  };

  /**
   * Momentum-aware wheel handler (~550ms lock + decaying-delta suppression) so a
   * single precision trackpad swipe turns exactly one page or spread.
   */
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!isPages || tocOpen || prefsOpen) return;
    const dominant = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const abs = Math.abs(dominant);
    const sign = dominant > 0 ? 1 : dominant < 0 ? -1 : 0;
    if (sign === 0) return;

    const now = Date.now();
    const st = wheelState.current;
    const gap = now - st.lastEventAt;
    const prevAbs = st.lastAbs;
    const prevSign = st.lastSign;
    const sameStream = gap < 140 && sign === prevSign;
    if (!sameStream) st.turnedInStream = false;

    st.lastEventAt = now;
    st.lastAbs = abs;
    st.lastSign = sign;

    if (abs < 18) return;
    if (now - st.lastTurnAt < 550) return;
    if (sameStream && st.turnedInStream && abs <= prevAbs * 1.15) return;

    st.lastTurnAt = now;
    st.turnedInStream = true;
    turnPage(sign > 0 ? 1 : -1);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isPages || e.touches.length !== 1) return;
    touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isPages || !touchStart.current || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStart.current.x;
    const dy = e.changedTouches[0].clientY - touchStart.current.y;
    touchStart.current = null;
    if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      turnPage(dx < 0 ? 1 : -1);
    }
  };

  const reduced = prefersReducedMotion();
  const chromeClass = chromeHidden
    ? 'opacity-0 invisible pointer-events-none'
    : 'opacity-100 visible';

  const loadingSkeleton = (
    <div
      role="status"
      aria-label="Opening chapter"
      className="w-full max-w-[540px] mx-auto py-10 px-2 flex flex-col gap-5"
    >
      <span className="sr-only">Opening…</span>
      <div className="w-2/5 h-5 mx-auto rounded bg-[var(--r-chip)] motion-safe:animate-pulse mb-2" />
      <div className="flex flex-col gap-3">
        {[100, 96, 91, 98, 72].map((w, idx) => (
          <div
            key={`s1-${idx}`}
            style={{ width: `${w}%` }}
            className="h-3.5 rounded bg-[var(--r-chip)] motion-safe:animate-pulse"
          />
        ))}
      </div>
      <div className="flex flex-col gap-3 mt-2">
        {[98, 94, 100, 88, 60].map((w, idx) => (
          <div
            key={`s2-${idx}`}
            style={{ width: `${w}%` }}
            className="h-3.5 rounded bg-[var(--r-chip)] motion-safe:animate-pulse"
          />
        ))}
      </div>
    </div>
  );

  const endOffscreen = isPages && pageIdx + pagesPerView < pageCount;

  const finisAction = !nextChapter ? (
    onQuickUpdateBook && !offline && !isFinished ? (
      <button
        type="button"
        disabled={finishing}
        tabIndex={endOffscreen ? -1 : undefined}
        onClick={handleMarkFinished}
        className="inline-flex items-center gap-1.5 min-h-9 px-3 py-1.5 rounded-lg bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] border border-[var(--r-rule)] text-[var(--r-ink)] hover:text-[var(--r-accent)] font-mono-editorial text-[10.5px] uppercase tracking-[0.09em] cursor-pointer disabled:opacity-50 transition-colors"
      >
        <Check size={12} weight="bold" aria-hidden="true" />
        {finishing ? 'Saving…' : 'Mark as finished'}
      </button>
    ) : isFinished ? (
      <span className="inline-flex items-center gap-1 font-mono-editorial text-[10px] uppercase tracking-[0.1em] text-[var(--r-muted)]">
        <Check size={11} aria-hidden="true" />
        Finished
      </span>
    ) : null
  ) : null;

  const articleBody = problem ? (
    <p role="alert" className="m-0 py-14 text-center italic text-[var(--r-muted)]">
      {problem}
    </p>
  ) : !chapter ? (
    loadingSkeleton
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
          return (
            <TextBlock
              key={i}
              block={block}
              index={i}
              indented={shouldIndent}
              justify={look.align === 'justified'}
            />
          );
        })
      )}

      {chapter.truncated && (
        <p className={`${note} mt-6 text-center`}>This chapter is too long to show in full. It stops here.</p>
      )}

      {/* End-of-chapter ornament / link */}
      {isPages ? (
        <div className="mt-8 pt-4 border-t border-[var(--r-rule)] flex items-center justify-between gap-3 flex-wrap break-inside-avoid">
          <span className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)]">
            {nextChapter ? 'End of chapter' : 'Finis'}
          </span>
          {nextChapter ? (
            <button
              type="button"
              tabIndex={endOffscreen ? -1 : undefined}
              onClick={() => stepChapter(1)}
              className="bg-transparent border-0 p-0 text-right cursor-pointer group min-w-0 max-w-[65%]"
            >
              <span className="font-serif-editorial italic text-[14px] text-[var(--r-ink)] group-hover:text-[var(--r-accent)] truncate block transition-colors">
                {nextChapter.title || `Section ${nextChapter.index + 1}`} →
              </span>
            </button>
          ) : (
            finisAction
          )}
        </div>
      ) : (
        <div className="mt-12 pt-6 border-t border-[var(--r-rule)] flex items-center justify-between gap-4 flex-wrap">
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
            <div className="flex items-center gap-3">
              <span className="font-serif-editorial italic text-[13.5px] text-[var(--r-muted)]">Finis</span>
              {finisAction}
            </div>
          )}
        </div>
      )}
    </>
  );

  const articleTypographyStyle = {
    fontSize,
    lineHeight,
    hyphens: 'auto',
    WebkitHyphens: 'auto',
    textWrap: 'pretty',
    orphans: 2,
    widows: 2
  } as React.CSSProperties;

  const spreadIdx = isSpread ? Math.floor(pageIdx / 2) : pageIdx;
  const gutterBackground =
    look.theme === 'dark'
      ? 'linear-gradient(90deg, transparent, rgba(0,0,0,0.26) 50%, transparent)'
      : 'linear-gradient(90deg, transparent, rgba(0,0,0,0.12) 50%, transparent)';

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
        className={`relative w-full h-full flex flex-col bg-[var(--r-page)] text-[var(--r-text)] shadow-2xl overflow-hidden focus:outline-none motion-safe:transition-[max-width,height,border-radius] motion-safe:duration-200 ${
          look.wide
            ? 'max-w-none rounded-none border-0'
            : 'sm:max-w-[840px] sm:h-[min(900px,100%)] sm:border border-[var(--r-rule)] sm:rounded-2xl'
        }`}
      >
        {chromeHidden && (
          <div role="status" aria-live="polite" className="sr-only">
            Reading controls hidden. Press H, Escape, or tap the center of the page to restore controls.
          </div>
        )}

        {/* Minimal Editorial Top Bar */}
        <header
          aria-hidden={chromeHidden}
          inert={chromeHidden}
          className={`relative z-20 shrink-0 flex items-center justify-between gap-2 px-2.5 sm:px-5 pt-[calc(0.5rem+env(safe-area-inset-top,0px))] sm:pt-3 pb-2 border-b border-[var(--r-rule)] motion-safe:transition-opacity motion-safe:duration-200 ${chromeClass}`}
        >
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            {count > 0 && (
              <button
                ref={tocTriggerRef}
                type="button"
                onClick={() => (tocOpen ? closeToc(true) : openToc())}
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
                  if (tocOpen) closeToc(true);
                  else openToc();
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

          <div className="shrink-0 flex items-center gap-0.5 sm:gap-1">
            <button
              ref={prefsTriggerRef}
              type="button"
              onClick={() => (prefsOpen ? closePrefs(true) : openPrefs())}
              aria-expanded={prefsOpen}
              aria-label="Reading settings"
              title="Typography & layout"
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
        <div
          className={`shrink-0 h-[2px] w-full bg-[var(--r-rule)]/40 overflow-hidden motion-safe:transition-opacity motion-safe:duration-200 ${
            chromeHidden ? 'opacity-25' : 'opacity-100'
          }`}
          aria-hidden="true"
        >
          <div
            className="h-full bg-[var(--r-accent)] motion-safe:transition-[width] motion-safe:duration-200"
            style={{ width: `${Math.round(chapterProgress * 100)}%` }}
          />
        </div>

        {offline && (
          <div
            role="status"
            aria-hidden={chromeHidden}
            className={`shrink-0 px-4 py-1.5 bg-[var(--r-chip)] border-b border-[var(--r-rule)] font-mono-editorial text-[10px] uppercase tracking-[0.1em] text-[var(--r-muted)] text-center motion-safe:transition-opacity motion-safe:duration-200 ${chromeClass}`}
          >
            Offline · reading place and new chapters sync when your server is back.
          </div>
        )}

        <div className="relative flex-1 min-h-0 flex flex-col">
          {/* Typography & Layout Popover */}
          {prefsOpen && (
            <div
              ref={prefsPanelRef}
              role="region"
              aria-label="Typography and layout settings"
              tabIndex={-1}
              className="absolute right-3 sm:right-5 top-2 z-30 w-[304px] max-w-[calc(100%-24px)] max-h-[calc(100%-16px)] overflow-y-auto rounded-xl bg-[var(--r-page)] border border-[var(--r-rule)] shadow-2xl p-4 flex flex-col gap-3.5 focus:outline-none"
              onMouseDown={(e) => e.stopPropagation()}
            >
              {/* Pages vs Scroll toggle */}
              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Reading flow
                </div>
                <div
                  role="group"
                  aria-label="Reading flow"
                  className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                >
                  {([
                    ['pages', 'Pages'],
                    ['scroll', 'Scroll']
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={look.flow === id}
                      onClick={() => changeLook({ flow: id })}
                      className={`h-9 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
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

              {/* 1-page / 2-page open-book spread toggle on wide viewports */}
              {wideCapable && (
                <div>
                  <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                    Page spread
                  </div>
                  <div
                    role="group"
                    aria-label="Page spread"
                    className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                  >
                    {([
                      [1, '1-page'],
                      [2, '2-page']
                    ] as const).map(([id, label]) => {
                      const active = id === 2 ? isSpread : !isSpread;
                      return (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            id === 2
                              ? changeLook({ spread: 2, wide: true })
                              : changeLook({ spread: 1 })
                          }
                          className={`h-9 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                            active
                              ? 'bg-[var(--r-page)] text-[var(--r-ink)] font-medium shadow-xs'
                              : 'bg-transparent text-[var(--r-muted)] hover:text-[var(--r-ink)]'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5">
                  Page
                </div>
                <div role="group" aria-label="Page theme" className="grid grid-cols-3 gap-1.5">
                  {THEMES.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      aria-pressed={look.theme === t.id}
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
                <div className="flex items-center justify-between font-mono-editorial text-[9.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] mb-1.5 tabular-nums">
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
                  <div
                    role="group"
                    aria-label="Typeface"
                    className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                  >
                    {(['serif', 'sans'] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        aria-pressed={look.font === f}
                        onClick={() => changeLook({ font: f })}
                        className={`h-9 rounded-md text-[11px] border-0 cursor-pointer ${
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
                  <div
                    role="group"
                    aria-label="Paragraph style"
                    className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                  >
                    {(['spaced', 'indented'] as const).map((p) => (
                      <button
                        key={p}
                        type="button"
                        aria-pressed={look.para === p}
                        onClick={() => changeLook({ para: p })}
                        className={`h-9 rounded-md text-[11px] border-0 cursor-pointer ${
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
                  Alignment
                </div>
                <div
                  role="group"
                  aria-label="Text alignment"
                  className="grid grid-cols-2 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                >
                  {([
                    ['ragged', 'Ragged'],
                    ['justified', 'Justified']
                  ] as const).map(([a, label]) => (
                    <button
                      key={a}
                      type="button"
                      aria-pressed={look.align === a}
                      onClick={() => changeLook({ align: a })}
                      className={`h-9 rounded-md text-[11.5px] border-0 cursor-pointer transition-colors ${
                        look.align === a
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
                  Line spacing
                </div>
                <div
                  role="group"
                  aria-label="Line spacing"
                  className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                >
                  {LINE_HEIGHTS.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      aria-pressed={look.spacing === l.id}
                      onClick={() => changeLook({ spacing: l.id })}
                      className={`h-9 rounded-md text-[11px] border-0 cursor-pointer ${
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
                <div
                  role="group"
                  aria-label="Column width"
                  className="grid grid-cols-3 gap-1 bg-[var(--r-chip)] p-0.5 rounded-lg border border-[var(--r-rule)]"
                >
                  {MEASURES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      aria-pressed={look.measure === m.id}
                      onClick={() => changeLook({ measure: m.id })}
                      className={`h-9 rounded-md text-[11px] border-0 cursor-pointer ${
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
                  className={`h-9 px-3.5 rounded-full text-[11.5px] border cursor-pointer transition-colors ${
                    soundOn
                      ? 'bg-[var(--r-chip)] border-[var(--r-accent)] text-[var(--r-ink)] font-medium'
                      : 'bg-transparent border-[var(--r-rule)] text-[var(--r-muted)]'
                  }`}
                >
                  {soundOn ? 'On' : 'Muted'}
                </button>
              </div>

              <div className="hidden sm:block font-mono-editorial text-[9.5px] tracking-[0.06em] text-[var(--r-muted)] pt-1 border-t border-[var(--r-rule)]/60">
                T contents · F fullscreen · H hide chrome
              </div>
            </div>
          )}

          {/* Slide-Over Table of Contents Drawer */}
          {tocOpen && count > 0 && (
            <div className="absolute inset-0 z-30 flex">
              <aside
                ref={tocPanelRef}
                aria-label="Table of contents"
                className="w-[min(320px,86%)] h-full bg-[var(--r-page)] border-r border-[var(--r-rule)] shadow-2xl flex flex-col"
              >
                <div className="shrink-0 flex items-center justify-between px-4 py-2.5 border-b border-[var(--r-rule)]">
                  <span className="font-mono-editorial text-[10.5px] uppercase tracking-[0.12em] text-[var(--r-muted)] tabular-nums">
                    Contents · {count} {count === 1 ? 'chapter' : 'chapters'}
                  </span>
                  <button
                    ref={tocCloseRef}
                    type="button"
                    onClick={() => closeToc(true)}
                    aria-label="Close contents"
                    className="w-10 h-10 sm:w-8 sm:h-8 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] border-0 text-[var(--r-muted)] cursor-pointer"
                  >
                    <X size={15} />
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
                        ref={tocFilterRef}
                        type="text"
                        value={tocFilter}
                        onChange={(e) => setTocFilter(e.target.value)}
                        placeholder="Filter chapters…"
                        aria-label="Filter chapters"
                        className="w-full h-9 bg-[var(--r-chip)] border border-[var(--r-rule)] rounded-lg pl-8 pr-2.5 text-[12px] text-[var(--r-ink)] placeholder:text-[var(--r-muted)] focus:outline-none focus:border-[var(--r-accent)]"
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
                          aria-current={active ? 'true' : undefined}
                          onClick={() => open(entry.index, { userInitiated: true })}
                          className={`w-full flex items-baseline gap-3 px-4 py-2.5 text-left border-0 cursor-pointer transition-colors ${
                            active
                              ? 'bg-[var(--r-chip)] text-[var(--r-ink)] font-medium'
                              : 'bg-transparent text-[var(--r-text)] hover:bg-[var(--r-chip)]/60'
                          }`}
                        >
                          <span
                            className={`font-mono-editorial text-[10px] shrink-0 w-6 tabular-nums ${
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
              <div className="flex-1 bg-black/45" onMouseDown={() => closeToc(true)} />
            </div>
          )}

          {/* Main Reading Canvas: Paginated Book Columns (1-page or 2-page spread) OR Continuous Scroll */}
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
                {/* Subtle desktop hover/focus arrows on left/right margins */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    turnPage(-1);
                  }}
                  disabled={!canGoPrev}
                  aria-label="Previous page"
                  className="hidden sm:grid place-items-center absolute left-2 top-1/2 -translate-y-1/2 z-10 w-10 h-16 rounded-xl bg-transparent hover:bg-[var(--r-chip)]/80 border-0 text-[var(--r-muted)] hover:text-[var(--r-ink)] opacity-0 group-hover/stage:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 cursor-pointer transition-opacity"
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
                  className="hidden sm:grid place-items-center absolute right-2 top-1/2 -translate-y-1/2 z-10 w-10 h-16 rounded-xl bg-transparent hover:bg-[var(--r-chip)]/80 border-0 text-[var(--r-muted)] hover:text-[var(--r-ink)] opacity-0 group-hover/stage:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 cursor-pointer transition-opacity"
                >
                  <CaretRight size={20} />
                </button>

                {!chapter || problem ? (
                  <div className="w-full flex items-center justify-center px-6" style={{ maxWidth: frameW }}>
                    {articleBody}
                  </div>
                ) : (
                  /* Clipped single-page or 2-page spread viewport frame */
                  <div className="relative overflow-clip" style={{ width: frameW, height: pageH }}>
                    {isSpread && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 z-10"
                        style={{ width: COL_GAP, background: gutterBackground }}
                      />
                    )}
                    <article
                      ref={articleRef}
                      lang={languageTag(info?.language ?? '')}
                      aria-busy={loading}
                      style={{
                        ...articleTypographyStyle,
                        width: pageW,
                        height: pageH,
                        columnWidth: `${pageW}px`,
                        columnGap: `${COL_GAP}px`,
                        columnFill: 'auto',
                        transform: `translateX(-${spreadIdx * stride}px)`,
                        transition:
                          animateTurn && !reduced ? 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none'
                      }}
                      className={`text-[var(--r-text)] break-words ${
                        look.font === 'serif' ? 'font-serif-editorial' : 'font-sans'
                      } ${loading ? 'opacity-45' : ''}`}
                    >
                      {articleBody}
                    </article>
                  </div>
                )}
              </>
            ) : (
              <article
                ref={articleRef}
                lang={languageTag(info?.language ?? '')}
                aria-busy={loading}
                style={{
                  ...articleTypographyStyle,
                  maxWidth: measureDef.ch
                }}
                className={`mx-auto px-6 sm:px-10 pt-8 sm:pt-10 pb-14 text-[var(--r-text)] break-words motion-safe:transition-opacity ${
                  look.font === 'serif' ? 'font-serif-editorial' : 'font-sans'
                } ${loading && chapter ? 'opacity-45' : ''}`}
              >
                {articleBody}
              </article>
            )}
          </div>

          {/* Quiet Editorial Running Footer */}
          {count > 0 && (
            <footer
              aria-hidden={chromeHidden}
              inert={chromeHidden}
              className={`shrink-0 flex items-center justify-between gap-2 sm:gap-3 px-2.5 sm:px-5 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom,0px))] sm:py-2 border-t border-[var(--r-rule)] font-mono-editorial text-[10.5px] tracking-[0.06em] text-[var(--r-muted)] tabular-nums motion-safe:transition-opacity motion-safe:duration-200 ${chromeClass}`}
            >
              <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
                <button
                  type="button"
                  onClick={() => turnPage(-1)}
                  disabled={!canGoPrev}
                  aria-label={isPages ? 'Previous page' : 'Previous chapter'}
                  className="min-w-11 min-h-11 sm:min-w-0 sm:min-h-0 w-10 h-10 sm:w-8 sm:h-8 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default shrink-0"
                >
                  <ArrowLeft size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => (tocOpen ? closeToc(true) : openToc())}
                  className="min-h-11 sm:min-h-8 bg-transparent border-0 px-2 py-1 rounded-md hover:bg-[var(--r-chip)] text-[var(--r-text)] cursor-pointer font-mono-editorial text-[10.5px] tabular-nums truncate"
                >
                  {pageReadout}
                </button>
                <button
                  type="button"
                  onClick={() => turnPage(1)}
                  disabled={!canGoNext}
                  aria-label={isPages ? 'Next page' : 'Next chapter'}
                  className="min-w-11 min-h-11 sm:min-w-0 sm:min-h-0 w-10 h-10 sm:w-8 sm:h-8 grid place-items-center rounded-md bg-transparent hover:bg-[var(--r-chip)] disabled:opacity-35 border-0 text-[var(--r-text)] cursor-pointer disabled:cursor-default shrink-0"
                >
                  <ArrowRight size={14} />
                </button>
              </div>

              <div className="flex items-center gap-3 shrink-0 tabular-nums">
                {minutesLeft > 0 && <span className="hidden sm:inline">~{minutesLeft} min left</span>}
                <span>{bookPercent}% of book</span>
              </div>
            </footer>
          )}
        </div>
      </div>
    </div>
  );
};
