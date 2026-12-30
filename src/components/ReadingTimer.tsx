import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowCounterClockwise,
  Check,
  Pause,
  Play,
  Timer,
  X
} from '@phosphor-icons/react';
import { useDialogFocus } from '../dialog';
import {
  MIN_SESSION_MS,
  READING_SESSIONS_STORAGE_KEY,
  TIMER_PRESETS,
  computeReadingCadence,
  discardSession,
  emptyReadingStore,
  finishSession,
  formatClock,
  formatDurationQuiet,
  getElapsedMs,
  getRemainingMs,
  linkActiveBook,
  loadReadingStore,
  mergeReadingHistory,
  parseReadingStore,
  pauseSession,
  presetById,
  reconcileStore,
  resumeSession,
  saveReadingStore,
  startSession
} from '../lib/readingSessions';
import type {
  ActiveReadingSession,
  CompletedReadingSession,
  ReadingSessionStore,
  TimerPresetId
} from '../lib/readingSessions';
import type { Book } from '../types';

export interface ReadingTimerController {
  store: ReadingSessionStore;
  active: ActiveReadingSession | null;
  isRunning: boolean;
  isPaused: boolean;
  selectedPreset: TimerPresetId;
  setSelectedPreset: (preset: TimerPresetId) => void;
  linkedBookTitle: string;
  canSwitchBook: boolean;
  switchBookTitle: string;
  lastNotice: string;
  clearNotice: () => void;
  start: (presetId?: TimerPresetId) => void;
  pause: () => void;
  resume: () => void;
  finish: () => void;
  discard: () => void;
  switchBook: () => void;
  reconcileNow: () => void;
}

/**
 * Leaf-scoped live clock timestamp. Only mounted leaf timer widgets subscribe to 500ms ticks
 * while a session is running, preventing root-level App re-renders.
 */
export function useLiveNow(running: boolean): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [running]);
  return now;
}

/** Computes formatted MM:SS / H:MM:SS display clock for a given instant. */
export function formatSessionClock(
  active: ActiveReadingSession | null,
  selectedPreset: TimerPresetId,
  now: number
): string {
  if (!active) {
    const preset = presetById(selectedPreset);
    return preset.targetMs !== null
      ? formatClock(preset.targetMs, { ceilSeconds: true })
      : '00:00';
  }
  if (active.mode === 'countdown') {
    const remaining = getRemainingMs(active, now);
    if (remaining !== null) return formatClock(remaining, { ceilSeconds: true });
  }
  return formatClock(getElapsedMs(active, now), { ceilSeconds: false });
}

/** Concise status string for the Command Palette's Open Reading Desk Timer row. */
export function formatCommandTimerSummary(
  store: ReadingSessionStore,
  selectedPreset: TimerPresetId,
  now: number
): string {
  const active = store.active;
  if (active) {
    const running = active.runningSince !== null;
    const clock = formatSessionClock(active, selectedPreset, now);
    const detail = active.mode === 'countdown' ? `${clock} remaining` : `${clock} elapsed`;
    return `${running ? 'Running' : 'Paused'} · ${detail} · ${active.bookTitle}`;
  }
  const cadence = computeReadingCadence(store.history, null, now, 7);
  if (cadence.todayMinutes > 0) {
    return `Today · ${formatDurationQuiet(cadence.todayMs)}`;
  }
  return '';
}

/**
 * Reads the latest localStorage snapshot if accessible, falling back to the in-memory store
 * when storage is disabled or throws. Distinguishes "unreadable" from "cleared / absent".
 */
function readLatestFromStorage(fallback: ReadingSessionStore): {
  disk: ReadingSessionStore | null;
  mergedHistory: CompletedReadingSession[];
} {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { disk: null, mergedHistory: fallback.history };
    }
    const raw = window.localStorage.getItem(READING_SESSIONS_STORAGE_KEY);
    if (raw === null) {
      return { disk: null, mergedHistory: fallback.history };
    }
    const disk = parseReadingStore(raw);
    return {
      disk,
      mergedHistory: mergeReadingHistory(disk.history, fallback.history)
    };
  } catch {
    return { disk: null, mergedHistory: fallback.history };
  }
}

/**
 * Wall-clock reading session controller shared across the Reader HUD, Journal desk,
 * sidebar indicator, and Command Palette.
 *
 * Updates root state ONLY on state transitions (start/pause/resume/finish/discard/storage/
 * exact countdown target completion) — never on a 500ms interval.
 */
export function useReadingTimer(
  activeBook: Book | null,
  onQuietNotice?: (message: string) => void
): ReadingTimerController {
  const [store, setStore] = useState<ReadingSessionStore>(() => {
    const loaded = loadReadingStore();
    const { store: reconciled } = reconcileStore(loaded, Date.now());
    if (reconciled !== loaded) saveReadingStore(reconciled);
    return reconciled;
  });
  const [selectedPreset, setSelectedPreset] = useState<TimerPresetId>('25m');
  const [lastNotice, setLastNotice] = useState('');

  const notifyRef = useRef(onQuietNotice);
  notifyRef.current = onQuietNotice;
  const storeRef = useRef(store);
  storeRef.current = store;
  const noticeTimerRef = useRef<number | undefined>(undefined);

  const clearNotice = useCallback(() => {
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = undefined;
    setLastNotice('');
  }, []);

  const showNotice = useCallback((msg: string, alsoToast = false) => {
    window.clearTimeout(noticeTimerRef.current);
    setLastNotice(msg);
    noticeTimerRef.current = window.setTimeout(() => {
      setLastNotice('');
      noticeTimerRef.current = undefined;
    }, 6000);
    if (alsoToast) notifyRef.current?.(msg);
  }, []);

  useEffect(() => () => window.clearTimeout(noticeTimerRef.current), []);

  const storageSyncedRef = useRef(true);

  const commit = useCallback((next: ReadingSessionStore) => {
    if (next === storeRef.current) return;
    storeRef.current = next;
    storageSyncedRef.current = saveReadingStore(next);
    setStore(next);
  }, []);

  const announceLogged = useCallback(
    (recorded: CompletedReadingSession | null) => {
      if (!recorded) return;
      showNotice(`Logged ${formatDurationQuiet(recorded.durationMs)} · ${recorded.bookTitle}`, true);
    },
    [showNotice]
  );

  /**
   * Reconciles a completed countdown while deduplicating across tabs:
   * if another tab already settled `active.id` in storage, sync quietly without re-announcing.
   * When local persistence failed (e.g. QuotaExceededError), never let stale disk state wipe in-memory `active`.
   */
  const reconcileAt = useCallback(
    (current: number) => {
      const local = storeRef.current;
      const { disk, mergedHistory } = readLatestFromStorage(local);

      if (storageSyncedRef.current && disk && local.active) {
        const settledElsewhere =
          disk.history.some((h) => h.id === local.active!.id) ||
          disk.active?.id !== local.active.id;
        if (settledElsewhere) {
          const synced: ReadingSessionStore = {
            version: 1,
            active: disk.active,
            history: mergedHistory
          };
          storeRef.current = synced;
          setStore(synced);
          return;
        }
      }

      const base: ReadingSessionStore =
        mergedHistory === local.history
          ? local
          : { version: 1, active: local.active, history: mergedHistory };

      const { store: reconciled, recorded } = reconcileStore(base, current);
      if (reconciled === base) {
        if (base !== local) {
          storeRef.current = base;
          setStore(base);
        }
        return;
      }
      commit(reconciled);
      if (recorded) announceLogged(recorded);
    },
    [commit, announceLogged]
  );

  const reconcileNow = useCallback(() => reconcileAt(Date.now()), [reconcileAt]);

  const active = store.active;
  const isRunning = Boolean(active && active.runningSince !== null);
  const isPaused = Boolean(active && active.runningSince === null);

  // Re-arming countdown timer: fires once near `targetMs` and re-arms if wall-clock slewed early.
  useEffect(() => {
    if (!active || active.runningSince === null || active.mode !== 'countdown') return;
    let timeoutId: number | undefined;
    let cancelled = false;

    const schedule = () => {
      if (cancelled) return;
      const now = Date.now();
      const remaining = getRemainingMs(active, now);
      if (remaining === null) return;
      if (remaining <= 0) {
        reconcileAt(now);
        return;
      }
      // Cap single timeout delay to 2^31 - 1 ms just in case, and add 40ms slack.
      const delay = Math.min(remaining + 40, 2_147_483_647);
      timeoutId = window.setTimeout(schedule, delay);
    };

    schedule();
    return () => {
      cancelled = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, [active, reconcileAt]);

  // Reconcile immediately when returning from tab sleep or device lock.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      reconcileAt(Date.now());
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reconcileAt]);

  // Keep open tabs synchronized on storage updates AND localStorage.clear() (e.key === null).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      try {
        if (e.storageArea && e.storageArea !== window.localStorage) return;
      } catch {
        return;
      }
      if (e.key !== null && e.key !== READING_SESSIONS_STORAGE_KEY) return;
      storageSyncedRef.current = true;
      const current = Date.now();
      const loaded = e.key === null ? emptyReadingStore() : loadReadingStore();
      const { store: reconciled } = reconcileStore(loaded, current);
      storeRef.current = reconciled;
      setStore(reconciled);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  /** Builds a fresh merged base store before mutating so concurrent tabs never lose history or resurrect settled sessions. */
  const latestBase = (): ReadingSessionStore => {
    const local = storeRef.current;
    const { disk, mergedHistory } = readLatestFromStorage(local);
    if (!disk) return local;
    return {
      version: 1,
      active: storageSyncedRef.current ? disk.active : local.active,
      history: mergedHistory
    };
  };

  const start = useCallback(
    (presetOverride?: TimerPresetId) => {
      const preset = presetOverride ?? selectedPreset;
      setSelectedPreset(preset);
      clearNotice();
      const base = latestBase();
      const { store: next, settledPrevious } = startSession(
        base,
        {
          presetId: preset,
          bookId: activeBook?.id ?? null,
          bookTitle: activeBook?.title ?? 'Quiet reading'
        },
        Date.now()
      );
      commit(next);
      if (settledPrevious) announceLogged(settledPrevious);
    },
    [selectedPreset, activeBook, commit, announceLogged, clearNotice]
  );

  const pause = useCallback(() => {
    const local = storeRef.current;
    if (!local.active) return;
    const base = latestBase();
    if (!base.active) {
      storeRef.current = base;
      setStore(base);
      return;
    }
    const { store: next, recorded } = pauseSession(base, Date.now());
    if (next === base && base === local) return;
    commit(next);
    if (recorded) announceLogged(recorded);
  }, [commit, announceLogged]);

  const resume = useCallback(() => {
    const local = storeRef.current;
    if (!local.active) return;
    const base = latestBase();
    if (!base.active) {
      storeRef.current = base;
      setStore(base);
      return;
    }
    const { store: next, recorded } = resumeSession(base, Date.now());
    if (next === base && base === local) return;
    commit(next);
    if (recorded) announceLogged(recorded);
  }, [commit, announceLogged]);

  const finish = useCallback(() => {
    const local = storeRef.current;
    if (!local.active) return;
    const { disk, mergedHistory } = readLatestFromStorage(local);
    if (disk && (disk.history.some((h) => h.id === local.active!.id) || disk.active?.id !== local.active.id)) {
      const synced: ReadingSessionStore = {
        version: 1,
        active: disk.active,
        history: mergedHistory
      };
      storeRef.current = synced;
      setStore(synced);
      return;
    }
    const base: ReadingSessionStore = {
      version: 1,
      active: local.active,
      history: mergedHistory
    };
    const { store: next, recorded } = finishSession(base, Date.now());
    commit(next);
    if (recorded) {
      announceLogged(recorded);
    } else {
      showNotice('Session under 30s cleared without logging.', false);
    }
  }, [commit, announceLogged, showNotice]);

  const discard = useCallback(() => {
    const local = storeRef.current;
    if (!local.active) return;
    clearNotice();
    const { disk, mergedHistory } = readLatestFromStorage(local);
    if (disk && (disk.history.some((h) => h.id === local.active!.id) || disk.active?.id !== local.active.id)) {
      const synced: ReadingSessionStore = {
        version: 1,
        active: disk.active,
        history: mergedHistory
      };
      storeRef.current = synced;
      setStore(synced);
      return;
    }
    const base: ReadingSessionStore = {
      version: 1,
      active: local.active,
      history: mergedHistory
    };
    commit(discardSession(base));
  }, [commit, clearNotice]);

  const switchBook = useCallback(() => {
    if (!activeBook || !storeRef.current.active) return;
    const base = latestBase();
    const next = linkActiveBook(base, activeBook.id, activeBook.title);
    if (next === base) return;
    commit(next);
  }, [activeBook, commit]);

  const linkedBookTitle = active?.bookTitle || activeBook?.title || 'Quiet reading';
  const canSwitchBook = Boolean(active && activeBook && active.bookId !== activeBook.id);
  const switchBookTitle = activeBook?.title ?? '';

  return {
    store,
    active,
    isRunning,
    isPaused,
    selectedPreset,
    setSelectedPreset,
    linkedBookTitle,
    canSwitchBook,
    switchBookTitle,
    lastNotice,
    clearNotice,
    start,
    pause,
    resume,
    finish,
    discard,
    switchBook,
    reconcileNow
  };
}

function cadenceBarAriaLabel(label: string, dateKey: string, totalMs: number, minutes: number): string {
  if (totalMs <= 0) return `${label} (${dateKey}): 0 minutes`;
  if (minutes === 0) {
    const secs = Math.max(1, Math.floor(totalMs / 1000));
    return `${label} (${dateKey}): <1 min (${secs}s)`;
  }
  return `${label} (${dateKey}): ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

interface ReadingTimerPanelProps {
  timer: ReadingTimerController;
  variant?: 'desk' | 'reader';
  onClose?: () => void;
}

/**
 * Quiet editorial reading desk timer & 7-day cadence popover body.
 * Supports both the espresso desk palette (`desk`) and Reader theme variables (`reader`)
 * with full WCAG contrast across Espresso, Sepia, and Paper themes.
 */
export const ReadingTimerPanel: React.FC<ReadingTimerPanelProps> = ({
  timer,
  variant = 'desk',
  onClose
}) => {
  const isReader = variant === 'reader';
  const {
    store,
    active,
    isRunning,
    isPaused,
    selectedPreset,
    setSelectedPreset,
    linkedBookTitle,
    canSwitchBook,
    switchBookTitle,
    lastNotice,
    clearNotice,
    start,
    pause,
    resume,
    finish,
    discard,
    switchBook,
    reconcileNow
  } = timer;

  const now = useLiveNow(isRunning);
  const primaryBtnRef = useRef<HTMLButtonElement>(null);
  const [focusNonce, setFocusNonce] = useState(0);

  // Reconcile on mount and clear any stale notice on unmount so reopening starts clean.
  useEffect(() => {
    reconcileNow();
    return () => clearNotice();
  }, [reconcileNow, clearNotice]);

  // Preserve keyboard focus onto the replacement primary button when Begin/Pause/Resume/Log swaps DOM nodes.
  useEffect(() => {
    if (focusNonce === 0) return;
    primaryBtnRef.current?.focus({ preventScroll: true });
  }, [focusNonce]);

  const runActionAndKeepFocus = (fn: () => void) => {
    fn();
    setFocusNonce((n) => n + 1);
  };

  const elapsedMs = active ? getElapsedMs(active, now) : 0;
  const displayClock = formatSessionClock(active, selectedPreset, now);
  const progressRatio =
    active && active.mode === 'countdown' && active.targetMs
      ? Math.min(1, Math.max(0, elapsedMs / active.targetMs))
      : 0;
  const cadence = useMemo(
    () => computeReadingCadence(store.history, active, now, 7),
    [store.history, active, now]
  );

  const recentSessions = useMemo(
    () => [...store.history].slice(-2).reverse(),
    [store.history]
  );

  const canLogOnFinish = elapsedMs >= MIN_SESSION_MS;

  const textInk = isReader ? 'text-[var(--r-ink)]' : 'text-[#f4f1ea]';
  const hoverTextInk = isReader ? 'hover:text-[var(--r-ink)]' : 'hover:text-[#f4f1ea]';
  const textBody = isReader ? 'text-[var(--r-text)]' : 'text-[#c9c4ba]';
  const textMuted = isReader ? 'text-[var(--r-muted)]' : 'text-[#968f84]';
  const textAccent = isReader ? 'text-[var(--r-accent)]' : 'text-[#e2729b]';
  const hoverTextAccent = isReader ? 'hover:text-[var(--r-accent)]' : 'hover:text-[#e2729b]';
  const borderRule = isReader ? 'border-[var(--r-rule)]' : 'border-[#f4f1ea]/10';
  const trackBg = isReader ? 'bg-[var(--r-rule)]' : 'bg-[#f4f1ea]/10';
  const chipBg = isReader ? 'bg-[var(--r-chip)]' : 'bg-[#12110f]';
  const chipHover = isReader ? 'hover:bg-[var(--r-chip-hover)]' : 'hover:bg-[#1e1d1b]';
  const activeTabBg = isReader ? 'bg-[var(--r-page)]' : 'bg-[#262421]';
  const logAccent = isReader ? 'text-[var(--r-accent)]' : 'text-[#e4cfa5]';
  const accentDotBg = isReader ? 'bg-[var(--r-accent)]' : 'bg-[#e2729b]';
  const pausedDotBg = isReader ? 'bg-[var(--r-brass)]' : 'bg-[#d4b47c]';

  return (
    <div className="flex flex-col gap-3.5">
      {/* Header linked to active book */}
      <div className={`flex items-start justify-between gap-2 pb-2.5 border-b ${borderRule}`}>
        <div className="min-w-0">
          <div className={`font-mono-editorial text-[9.5px] uppercase tracking-[0.14em] ${textAccent}`}>
            Reading desk
          </div>
          <div
            className={`font-serif-editorial italic text-[17px] leading-snug truncate mt-0.5 ${textInk}`}
            title={linkedBookTitle}
          >
            {linkedBookTitle}
          </div>
          {canSwitchBook && (
            <button
              type="button"
              onClick={switchBook}
              className={`touch-target min-h-11 md:min-h-0 inline-flex items-center mt-0.5 md:mt-1 bg-transparent border-0 p-0 font-mono-editorial text-[10px] md:text-[9.5px] tracking-[0.04em] ${textMuted} ${hoverTextAccent} cursor-pointer text-left truncate max-w-full transition-colors`}
            >
              Link to “{switchBookTitle}”
            </button>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close reading desk timer"
            className={`touch-target-sq shrink-0 w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-md bg-transparent ${chipHover} border-0 ${textMuted} cursor-pointer transition-colors`}
          >
            <X size={16} className="md:w-3.5 md:h-3.5" />
          </button>
        )}
      </div>

      {/* Quiet Clock Readout */}
      <div className={`rounded-xl ${chipBg} border ${borderRule} px-4 py-3.5 text-center`}>
        <div
          aria-live="off"
          className={`font-mono-editorial tabular-nums text-[34px] leading-none tracking-[-0.02em] font-medium ${textInk}`}
        >
          {displayClock}
        </div>
        <div className={`mt-1.5 font-mono-editorial text-[10px] uppercase tracking-[0.12em] ${textMuted}`}>
          {active ? (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full ${isRunning ? accentDotBg : pausedDotBg}`}
              />
              {isRunning
                ? active.mode === 'countdown'
                  ? `${presetById(active.presetId).label} session`
                  : 'Open stopwatch'
                : 'Paused'}
            </span>
          ) : (
            <span>
              {selectedPreset === 'open'
                ? 'Open stopwatch · counts up'
                : `${presetById(selectedPreset).label} quiet session`}
            </span>
          )}
        </div>

        {/* Subtle progress hairline for active countdown */}
        {active && active.mode === 'countdown' && (
          <div className={`mt-3 h-[2px] w-full rounded-full ${trackBg} overflow-hidden`} aria-hidden="true">
            <div
              className={`h-full ${accentDotBg} transition-[width] duration-300`}
              style={{ width: `${Math.round(progressRatio * 100)}%` }}
            />
          </div>
        )}
      </div>

      {/* Presets (15m / 25m / 45m / Open) */}
      {!active && (
        <div
          role="group"
          aria-label="Reading session presets"
          className={`grid grid-cols-4 gap-1 p-1 rounded-lg ${chipBg} border ${borderRule}`}
        >
          {TIMER_PRESETS.map((preset) => {
            const chosen = selectedPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => setSelectedPreset(preset.id)}
                aria-pressed={chosen}
                className={`touch-target h-11 md:h-8 rounded-md font-mono-editorial text-[11px] border-0 cursor-pointer transition-colors ${
                  chosen
                    ? `${activeTabBg} ${textInk} font-medium shadow-xs`
                    : `bg-transparent ${textMuted} ${hoverTextInk}`
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Session Controls */}
      <div className="flex items-center gap-2">
        {!active ? (
          <button
            ref={primaryBtnRef}
            type="button"
            onClick={() => runActionAndKeepFocus(() => start())}
            className="touch-target flex-1 h-11 md:h-9 inline-flex items-center justify-center gap-2 rounded-lg bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium border-0 cursor-pointer transition-colors"
          >
            <Play size={13} weight="fill" />
            Begin session
          </button>
        ) : (
          <>
            {isRunning ? (
              <button
                ref={primaryBtnRef}
                type="button"
                onClick={() => runActionAndKeepFocus(pause)}
                className={`touch-target flex-1 h-11 md:h-9 inline-flex items-center justify-center gap-1.5 rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${textInk} text-[12.5px] font-medium cursor-pointer transition-colors`}
              >
                <Pause size={13} weight="fill" />
                Pause
              </button>
            ) : (
              <button
                ref={primaryBtnRef}
                type="button"
                onClick={() => runActionAndKeepFocus(resume)}
                className="touch-target flex-1 h-11 md:h-9 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium border-0 cursor-pointer transition-colors"
              >
                <Play size={13} weight="fill" />
                Resume
              </button>
            )}
            <button
              type="button"
              onClick={() => runActionAndKeepFocus(finish)}
              title={canLogOnFinish ? 'Finish and log session' : 'Stop session'}
              className={`touch-target min-w-11 md:min-w-0 h-11 md:h-9 px-3.5 md:px-3 inline-flex items-center justify-center gap-1.5 rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${
                canLogOnFinish ? logAccent : textMuted
              } text-[12px] font-mono-editorial cursor-pointer transition-colors`}
            >
              <Check size={13} />
              {canLogOnFinish ? 'Log' : 'Stop'}
            </button>
            {isPaused && (
              <button
                type="button"
                onClick={() => runActionAndKeepFocus(discard)}
                aria-label="Discard session"
                title="Discard without logging"
                className={`touch-target-sq w-11 h-11 md:w-9 md:h-9 grid place-items-center rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${textMuted} cursor-pointer transition-colors`}
              >
                <ArrowCounterClockwise size={15} className="md:w-3.5 md:h-3.5" />
              </button>
            )}
          </>
        )}
      </div>

      <p
        role="status"
        aria-live="polite"
        className={`m-0 font-serif-editorial italic text-[12.5px] ${textMuted} text-center ${
          lastNotice ? '' : 'sr-only'
        }`}
      >
        {lastNotice}
      </p>

      {/* Calm Today Summary Pill & 7-Day Quiet Reading Cadence */}
      <div className={`pt-3 border-t ${borderRule}`}>
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${chipBg} border ${borderRule} font-mono-editorial text-[10px] tracking-[0.06em] ${textInk}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${accentDotBg}`} aria-hidden="true" />
            Today · {formatDurationQuiet(cadence.todayMs)}
          </span>
          <span className={`font-mono-editorial text-[10px] tracking-[0.06em] ${textMuted}`}>
            7 days · {formatDurationQuiet(cadence.weekMs)}
          </span>
        </div>

        <ul
          role="list"
          aria-label="7-day reading cadence"
          className="list-none m-0 p-0 grid grid-cols-7 gap-1.5 items-end pt-1"
        >
          {cadence.days.map((day) => {
            const scaleBase = Math.max(cadence.maxDayMs, 15 * 60_000);
            const pct = day.totalMs > 0 ? Math.max(12, Math.round((day.totalMs / scaleBase) * 100)) : 0;
            const label = cadenceBarAriaLabel(day.label, day.dateKey, day.totalMs, day.minutes);
            return (
              <li
                key={day.dateKey}
                title={label}
                className="flex flex-col items-center gap-1"
              >
                <span className="sr-only">{label}</span>
                <div
                  aria-hidden="true"
                  className={`w-full h-11 rounded-[4px] ${chipBg} border ${borderRule} flex items-end overflow-hidden p-[2px]`}
                >
                  {pct > 0 && (
                    <div
                      className="w-full rounded-[2px] transition-[height] duration-300"
                      style={{
                        height: `${pct}%`,
                        background: day.isToday
                          ? isReader
                            ? 'linear-gradient(180deg, var(--r-accent), #832546)'
                            : 'linear-gradient(180deg, #e2729b, #a8385f)'
                          : isReader
                            ? 'linear-gradient(180deg, var(--r-brass), var(--r-brass-deep))'
                            : 'linear-gradient(180deg, #e4cfa5, #b49359)'
                      }}
                    />
                  )}
                </div>
                <span
                  aria-hidden="true"
                  className={`font-mono-editorial text-[9.5px] tracking-[0.04em] ${
                    day.isToday ? `${textAccent} font-medium` : textMuted
                  }`}
                >
                  {day.label.slice(0, 2)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Quiet Recent Sessions Ledger */}
      {recentSessions.length > 0 && (
        <div className={`pt-2.5 border-t ${borderRule} flex flex-col gap-1`}>
          <div className={`font-mono-editorial text-[9px] uppercase tracking-[0.12em] ${textMuted}`}>
            Recent desk notes
          </div>
          {recentSessions.map((entry) => (
            <div
              key={entry.id}
              className="flex items-baseline justify-between gap-2 text-[11.5px]"
            >
              <span className={`font-serif-editorial italic truncate ${textBody}`}>
                {entry.bookTitle}
              </span>
              <span className={`shrink-0 font-mono-editorial text-[10px] ${textMuted}`}>
                {formatDurationQuiet(entry.durationMs)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

interface ReadingTimerDialogProps {
  timer: ReadingTimerController;
  onClose: () => void;
  /** Suspends Escape & Tab trapping while a higher modal (e.g. Command Palette) is open above it. */
  suspended?: boolean;
}

/** Standalone archival Reading Desk Timer dialog (from Journal, Sidebar, or ⌘K). */
export const ReadingTimerDialog: React.FC<ReadingTimerDialogProps> = ({
  timer,
  onClose,
  suspended = false
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useDialogFocus(dialogRef);

  useEffect(() => {
    if (suspended) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), a[href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const activeEl = document.activeElement;
        const inside = activeEl instanceof Node && dialogRef.current.contains(activeEl);
        if (!inside) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (e.shiftKey && (activeEl === first || activeEl === dialogRef.current)) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!e.shiftKey && activeEl === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [suspended]);

  return (
    <div
      className="fixed inset-0 z-[55] bg-black/65 backdrop-blur-sm flex items-end sm:items-center justify-center pt-[env(safe-area-inset-top,0px)] sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onCloseRef.current();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Reading desk timer"
        tabIndex={-1}
        className="w-full sm:max-w-[348px] max-h-[min(88dvh,calc(100dvh-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px)))] overflow-y-auto overscroll-contain bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl pt-4 pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] pb-[calc(1rem+env(safe-area-inset-bottom,0px))] shadow-2xl focus:outline-none"
      >
        <ReadingTimerPanel timer={timer} variant="desk" onClose={onClose} />
      </div>
    </div>
  );
};

interface ReadingTimerChipProps {
  timer: ReadingTimerController;
  onClick: () => void;
  compact?: boolean;
}

/** Subtle inline archival pill showing live session clock or today's quiet reading minutes. */
export const ReadingTimerChip: React.FC<ReadingTimerChipProps> = ({
  timer,
  onClick,
  compact = false
}) => {
  const { store, active, isRunning, selectedPreset } = timer;
  const now = useLiveNow(isRunning);
  const displayClock = formatSessionClock(active, selectedPreset, now);
  const cadence = useMemo(
    () => computeReadingCadence(store.history, active, now, 7),
    [store.history, active, now]
  );

  const label = active
    ? displayClock
    : cadence.todayMinutes > 0
      ? `Desk · ${formatDurationQuiet(cadence.todayMs)}`
      : 'Desk timer';

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={
        active
          ? `Reading desk timer (${isRunning ? 'running' : 'paused'}, ${displayClock})`
          : `Open reading desk timer (${cadence.todayMinutes} minutes today)`
      }
      className={`touch-target shrink-0 min-h-11 min-w-11 md:min-h-0 md:min-w-0 inline-flex items-center justify-center gap-1.5 rounded-full border font-mono-editorial text-[10.5px] tracking-[0.06em] cursor-pointer transition-colors ${
        active
          ? 'bg-[#1e1d1b] border-[#e2729b]/50 text-[#f4f1ea] hover:border-[#e2729b]'
          : 'bg-transparent hover:bg-[#1e1d1b] border-[#f4f1ea]/15 hover:border-[#e2729b]/60 text-[#c9c4ba] hover:text-[#f4f1ea]'
      } ${compact ? 'px-3 md:px-2.5 py-1' : 'px-3.5 md:px-3 py-1'}`}
    >
      {active ? (
        <span
          aria-hidden="true"
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            isRunning ? 'bg-[#e2729b]' : 'bg-[#d4b47c]'
          }`}
        />
      ) : (
        <Timer size={12} className="text-[#e4cfa5] shrink-0" />
      )}
      <span className="tabular-nums whitespace-nowrap">{label}</span>
    </button>
  );
};

interface SidebarReadingStatusProps {
  timer: ReadingTimerController;
  onClick: () => void;
}

/** Leaf-scoped sidebar status bar so live 500ms ticks never re-render the App shell. */
export const SidebarReadingStatus: React.FC<SidebarReadingStatusProps> = ({ timer, onClick }) => {
  const { store, active, isRunning, selectedPreset, linkedBookTitle } = timer;
  const now = useLiveNow(isRunning);
  const cadence = useMemo(
    () => computeReadingCadence(store.history, active, now, 7),
    [store.history, active, now]
  );

  if (!active && cadence.todayMinutes <= 0) return null;

  const displayClock = formatSessionClock(active, selectedPreset, now);

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Open reading desk timer"
      className={`touch-target w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-left cursor-pointer transition-colors ${
        active
          ? 'bg-[#1e1d1b] border-[#e2729b]/35 hover:border-[#e2729b]/65'
          : 'bg-[#f4f1ea]/[0.025] border-[#f4f1ea]/10 hover:bg-[#1e1d1b]'
      }`}
    >
      <div className="min-w-0 flex items-center gap-2">
        {active ? (
          <span
            aria-hidden="true"
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              isRunning ? 'bg-[#e2729b]' : 'bg-[#d4b47c]'
            }`}
          />
        ) : (
          <Timer size={13} className="shrink-0 text-[#e4cfa5]" />
        )}
        <div className="min-w-0">
          <div className="font-mono-editorial text-[10.5px] tabular-nums text-[#f4f1ea] leading-tight">
            {active ? displayClock : formatDurationQuiet(cadence.todayMs)}
          </div>
          <div className="font-serif-editorial italic text-[11px] text-[#8f887d] truncate leading-tight">
            {active ? linkedBookTitle : 'Read today'}
          </div>
        </div>
      </div>
    </button>
  );
};

interface ReaderTimerHudButtonProps {
  timer: ReadingTimerController;
  timerOpen: boolean;
  onClick: () => void;
  buttonRef?: React.Ref<HTMLButtonElement>;
  iconBtnClassName: string;
}

/** Leaf-scoped Reader HUD trigger button/pill so live clock ticks stay isolated from ReaderSheet. */
export const ReaderTimerHudButton: React.FC<ReaderTimerHudButtonProps> = ({
  timer,
  timerOpen,
  onClick,
  buttonRef,
  iconBtnClassName
}) => {
  const { active, isRunning, selectedPreset } = timer;
  const now = useLiveNow(isRunning);
  const displayClock = formatSessionClock(active, selectedPreset, now);

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      aria-expanded={timerOpen}
      aria-label={
        active
          ? `Reading desk timer (${isRunning ? 'running' : 'paused'}, ${displayClock})`
          : 'Reading desk timer'
      }
      title="Reading desk timer"
      className={
        active
          ? `touch-target shrink-0 h-11 min-w-11 md:h-9 md:min-w-0 px-3 md:px-2.5 inline-flex items-center justify-center gap-1.5 rounded-xl border font-mono-editorial text-[11px] tabular-nums cursor-pointer transition-colors ${
              timerOpen
                ? 'bg-[var(--r-chip)] border-[var(--r-accent)] text-[var(--r-ink)]'
                : 'bg-[var(--r-chip)] hover:bg-[var(--r-chip-hover)] border-[var(--r-rule)] text-[var(--r-ink)]'
            }`
          : `${iconBtnClassName} ${
              timerOpen ? 'bg-[var(--r-chip)] border-[var(--r-rule)] text-[var(--r-accent)]' : ''
            }`
      }
    >
      {active ? (
        <>
          <span
            aria-hidden="true"
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              isRunning ? 'bg-[var(--r-accent)]' : 'bg-[var(--r-brass)]'
            }`}
          />
          <span>{displayClock}</span>
        </>
      ) : (
        <Timer size={17} />
      )}
    </button>
  );
};
