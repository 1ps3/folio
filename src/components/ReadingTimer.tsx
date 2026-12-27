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
  finishSession,
  formatClock,
  formatDurationQuiet,
  getElapsedMs,
  getRemainingMs,
  linkActiveBook,
  loadReadingStore,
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
  ReadingCadenceSummary,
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
  displayClock: string;
  elapsedMs: number;
  progressRatio: number;
  cadence: ReadingCadenceSummary;
  linkedBookTitle: string;
  canSwitchBook: boolean;
  switchBookTitle: string;
  commandSummary: string;
  lastNotice: string;
  start: (presetId?: TimerPresetId) => void;
  pause: () => void;
  resume: () => void;
  finish: () => void;
  discard: () => void;
  switchBook: () => void;
  refreshNow: () => void;
}

/**
 * Wall-clock reading session controller shared across the Reader HUD, Journal desk,
 * sidebar indicator, and Command Palette.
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
  const [now, setNow] = useState<number>(() => Date.now());
  const [lastNotice, setLastNotice] = useState('');

  const notifyRef = useRef(onQuietNotice);
  notifyRef.current = onQuietNotice;
  const storeRef = useRef(store);
  storeRef.current = store;

  const commit = useCallback((next: ReadingSessionStore) => {
    storeRef.current = next;
    saveReadingStore(next);
    setStore(next);
  }, []);

  const announceLogged = useCallback((recorded: CompletedReadingSession | null) => {
    if (!recorded) return;
    const msg = `Logged ${formatDurationQuiet(recorded.durationMs)} · ${recorded.bookTitle}`;
    setLastNotice(msg);
    notifyRef.current?.(msg);
  }, []);

  const reconcileNow = useCallback(
    (current: number) => {
      setNow(current);
      const prev = storeRef.current;
      const { store: reconciled, recorded } = reconcileStore(prev, current);
      if (reconciled === prev) return;
      commit(reconciled);
      if (recorded) announceLogged(recorded);
    },
    [commit, announceLogged]
  );

  const active = store.active;
  const isRunning = Boolean(active && active.runningSince !== null);
  const isPaused = Boolean(active && active.runningSince === null);

  // Tick every 500ms only while a session is actively running, using Date.now() for zero drift.
  useEffect(() => {
    if (!isRunning) return;
    const tick = () => reconcileNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [isRunning, reconcileNow]);

  // Reconcile immediately when returning from tab sleep or device lock.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      reconcileNow(Date.now());
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reconcileNow]);

  // Keep open tabs synchronized if the reading timer changes in another tab.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== READING_SESSIONS_STORAGE_KEY) return;
      const current = Date.now();
      setNow(current);
      const loaded = loadReadingStore();
      const { store: reconciled } = reconcileStore(loaded, current);
      storeRef.current = reconciled;
      setStore(reconciled);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const start = useCallback(
    (presetOverride?: TimerPresetId) => {
      const preset = presetOverride ?? selectedPreset;
      setSelectedPreset(preset);
      const current = Date.now();
      setNow(current);
      setLastNotice('');
      const { store: next, settledPrevious } = startSession(
        storeRef.current,
        {
          presetId: preset,
          bookId: activeBook?.id ?? null,
          bookTitle: activeBook?.title ?? 'Quiet reading'
        },
        current
      );
      commit(next);
      if (settledPrevious) announceLogged(settledPrevious);
    },
    [selectedPreset, activeBook, commit, announceLogged]
  );

  const pause = useCallback(() => {
    const current = Date.now();
    setNow(current);
    const { store: next, recorded } = pauseSession(storeRef.current, current);
    commit(next);
    if (recorded) announceLogged(recorded);
  }, [commit, announceLogged]);

  const resume = useCallback(() => {
    const current = Date.now();
    setNow(current);
    const { store: next, recorded } = resumeSession(storeRef.current, current);
    commit(next);
    if (recorded) announceLogged(recorded);
  }, [commit, announceLogged]);

  const finish = useCallback(() => {
    const current = Date.now();
    setNow(current);
    const { store: next, recorded } = finishSession(storeRef.current, current);
    commit(next);
    if (recorded) {
      announceLogged(recorded);
    } else {
      setLastNotice('Session under 30s cleared without logging.');
    }
  }, [commit, announceLogged]);

  const discard = useCallback(() => {
    setNow(Date.now());
    setLastNotice('');
    commit(discardSession(storeRef.current));
  }, [commit]);

  const switchBook = useCallback(() => {
    if (!activeBook) return;
    commit(linkActiveBook(storeRef.current, activeBook.id, activeBook.title));
  }, [activeBook, commit]);

  const refreshNow = useCallback(() => {
    reconcileNow(Date.now());
  }, [reconcileNow]);

  const elapsedMs = active ? getElapsedMs(active, now) : 0;
  const remainingMs = active ? getRemainingMs(active, now) : null;

  const displayClock = useMemo(() => {
    if (!active) {
      const preset = presetById(selectedPreset);
      return preset.targetMs !== null
        ? formatClock(preset.targetMs, { ceilSeconds: true })
        : '00:00';
    }
    if (active.mode === 'countdown' && remainingMs !== null) {
      return formatClock(remainingMs, { ceilSeconds: true });
    }
    return formatClock(elapsedMs, { ceilSeconds: false });
  }, [active, selectedPreset, remainingMs, elapsedMs]);

  const progressRatio = useMemo(() => {
    if (!active || active.mode !== 'countdown' || !active.targetMs) return 0;
    return Math.min(1, Math.max(0, elapsedMs / active.targetMs));
  }, [active, elapsedMs]);

  const cadence = useMemo(
    () => computeReadingCadence(store.history, active, now, 7),
    [store.history, active, now]
  );

  const linkedBookTitle = active?.bookTitle || activeBook?.title || 'Quiet reading';
  const canSwitchBook = Boolean(active && activeBook && active.bookId !== activeBook.id);
  const switchBookTitle = activeBook?.title ?? '';

  const commandSummary = useMemo(() => {
    if (active) {
      const state = isRunning ? 'Running' : 'Paused';
      const detail = active.mode === 'countdown' ? `${displayClock} remaining` : `${displayClock} elapsed`;
      return `${state} · ${detail} · ${active.bookTitle}`;
    }
    if (cadence.todayMinutes > 0) {
      return `Today · ${formatDurationQuiet(cadence.todayMs)}`;
    }
    return '';
  }, [active, isRunning, displayClock, cadence.todayMinutes, cadence.todayMs]);

  return {
    store,
    active,
    isRunning,
    isPaused,
    selectedPreset,
    setSelectedPreset,
    displayClock,
    elapsedMs,
    progressRatio,
    cadence,
    linkedBookTitle,
    canSwitchBook,
    switchBookTitle,
    commandSummary,
    lastNotice,
    start,
    pause,
    resume,
    finish,
    discard,
    switchBook,
    refreshNow
  };
}

interface ReadingTimerPanelProps {
  timer: ReadingTimerController;
  variant?: 'desk' | 'reader';
  onClose?: () => void;
}

/**
 * Quiet editorial reading desk timer & 7-day cadence popover body.
 * Supports both the espresso desk palette (`desk`) and Reader theme variables (`reader`).
 */
export const ReadingTimerPanel: React.FC<ReadingTimerPanelProps> = ({
  timer,
  variant = 'desk',
  onClose
}) => {
  const isReader = variant === 'reader';
  const {
    active,
    isRunning,
    isPaused,
    selectedPreset,
    setSelectedPreset,
    displayClock,
    elapsedMs,
    progressRatio,
    cadence,
    linkedBookTitle,
    canSwitchBook,
    switchBookTitle,
    lastNotice,
    start,
    pause,
    resume,
    finish,
    discard,
    switchBook,
    refreshNow,
    store
  } = timer;

  useEffect(() => {
    refreshNow();
  }, [refreshNow]);

  const recentSessions = useMemo(
    () => [...store.history].slice(-2).reverse(),
    [store.history]
  );

  const canLogOnFinish = elapsedMs >= MIN_SESSION_MS;

  const textInk = isReader ? 'text-[var(--r-ink)]' : 'text-[#f4f1ea]';
  const hoverTextInk = isReader ? 'hover:text-[var(--r-ink)]' : 'hover:text-[#f4f1ea]';
  const textBody = isReader ? 'text-[var(--r-text)]' : 'text-[#c9c4ba]';
  const textMuted = isReader ? 'text-[var(--r-muted)]' : 'text-[#8f887d]';
  const textAccent = isReader ? 'text-[var(--r-accent)]' : 'text-[#e2729b]';
  const borderRule = isReader ? 'border-[var(--r-rule)]' : 'border-[#f4f1ea]/10';
  const trackBg = isReader ? 'bg-[var(--r-rule)]' : 'bg-[#f4f1ea]/10';
  const chipBg = isReader ? 'bg-[var(--r-chip)]' : 'bg-[#12110f]';
  const chipHover = isReader ? 'hover:bg-[var(--r-chip-hover)]' : 'hover:bg-[#1e1d1b]';
  const activeTabBg = isReader ? 'bg-[var(--r-page)]' : 'bg-[#262421]';
  const logAccent = isReader ? 'text-[var(--r-accent)]' : 'text-[#e4cfa5]';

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
              className={`mt-1 bg-transparent border-0 p-0 font-mono-editorial text-[9.5px] tracking-[0.04em] ${textMuted} hover:text-[#e2729b] cursor-pointer text-left truncate max-w-full transition-colors`}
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
            className={`shrink-0 w-7 h-7 grid place-items-center rounded-md bg-transparent ${chipHover} border-0 ${textMuted} cursor-pointer transition-colors`}
          >
            <X size={14} />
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
                className={`w-1.5 h-1.5 rounded-full ${
                  isRunning ? 'bg-[#e2729b]' : 'bg-[#d4b47c]'
                }`}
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
              className="h-full bg-[#e2729b] transition-[width] duration-300"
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
                className={`h-8 rounded-md font-mono-editorial text-[11px] border-0 cursor-pointer transition-colors ${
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
            type="button"
            onClick={() => start()}
            className="flex-1 h-9 inline-flex items-center justify-center gap-2 rounded-lg bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium border-0 cursor-pointer transition-colors"
          >
            <Play size={13} weight="fill" />
            Begin session
          </button>
        ) : (
          <>
            {isRunning ? (
              <button
                type="button"
                onClick={pause}
                className={`flex-1 h-9 inline-flex items-center justify-center gap-1.5 rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${textInk} text-[12.5px] font-medium cursor-pointer transition-colors`}
              >
                <Pause size={13} weight="fill" />
                Pause
              </button>
            ) : (
              <button
                type="button"
                onClick={resume}
                className="flex-1 h-9 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12.5px] font-medium border-0 cursor-pointer transition-colors"
              >
                <Play size={13} weight="fill" />
                Resume
              </button>
            )}
            <button
              type="button"
              onClick={finish}
              title={canLogOnFinish ? 'Finish and log session' : 'Stop session'}
              className={`h-9 px-3 inline-flex items-center justify-center gap-1.5 rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${
                canLogOnFinish ? logAccent : textMuted
              } text-[12px] font-mono-editorial cursor-pointer transition-colors`}
            >
              <Check size={13} />
              {canLogOnFinish ? 'Log' : 'Stop'}
            </button>
            {isPaused && (
              <button
                type="button"
                onClick={discard}
                aria-label="Discard session"
                title="Discard without logging"
                className={`w-9 h-9 grid place-items-center rounded-lg ${chipBg} ${chipHover} border ${borderRule} ${textMuted} cursor-pointer transition-colors`}
              >
                <ArrowCounterClockwise size={14} />
              </button>
            )}
          </>
        )}
      </div>

      {lastNotice && (
        <p className={`m-0 font-serif-editorial italic text-[12.5px] ${textMuted} text-center`}>
          {lastNotice}
        </p>
      )}

      {/* Calm Today Summary Pill & 7-Day Quiet Reading Cadence */}
      <div className={`pt-3 border-t ${borderRule}`}>
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${chipBg} border ${borderRule} font-mono-editorial text-[10px] tracking-[0.06em] ${textInk}`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-[#e2729b]" aria-hidden="true" />
            Today · {formatDurationQuiet(cadence.todayMs)}
          </span>
          <span className={`font-mono-editorial text-[10px] tracking-[0.06em] ${textMuted}`}>
            7 days · {formatDurationQuiet(cadence.weekMs)}
          </span>
        </div>

        <div
          role="group"
          aria-label="7-day reading cadence"
          className="grid grid-cols-7 gap-1.5 items-end pt-1"
        >
          {cadence.days.map((day) => {
            const scaleBase = Math.max(cadence.maxDayMs, 15 * 60_000);
            const pct = day.totalMs > 0 ? Math.max(12, Math.round((day.totalMs / scaleBase) * 100)) : 0;
            const label = `${day.label} (${day.dateKey}): ${day.minutes} ${day.minutes === 1 ? 'minute' : 'minutes'}`;
            return (
              <div
                key={day.dateKey}
                title={label}
                aria-label={label}
                className="flex flex-col items-center gap-1"
              >
                <div
                  className={`w-full h-11 rounded-[4px] ${chipBg} border ${borderRule} flex items-end overflow-hidden p-[2px]`}
                >
                  {pct > 0 && (
                    <div
                      className="w-full rounded-[2px] transition-[height] duration-300"
                      style={{
                        height: `${pct}%`,
                        background: day.isToday
                          ? 'linear-gradient(180deg, #e2729b, #a8385f)'
                          : 'linear-gradient(180deg, #e4cfa5, #b49359)'
                      }}
                    />
                  )}
                </div>
                <span
                  className={`font-mono-editorial text-[9.5px] tracking-[0.04em] ${
                    day.isToday ? `${textAccent} font-medium` : textMuted
                  }`}
                >
                  {day.label.slice(0, 2)}
                </span>
              </div>
            );
          })}
        </div>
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
  /** Suspends Escape handling while a higher modal (e.g. Command Palette) is open above it. */
  suspended?: boolean;
}

/** Standalone archival Reading Desk Timer dialog (from Journal, Sidebar, or ⌘K). */
export const ReadingTimerDialog: React.FC<ReadingTimerDialogProps> = ({
  timer,
  onClose,
  suspended = false
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  useEffect(() => {
    if (suspended) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, suspended]);

  return (
    <div
      className="fixed inset-0 z-[55] bg-black/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Reading desk timer"
        tabIndex={-1}
        className="w-full sm:max-w-[348px] max-h-[88dvh] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] sm:pb-4 shadow-2xl focus:outline-none"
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
  const { active, isRunning, displayClock, cadence } = timer;
  const label = active
    ? `${displayClock}`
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
      className={`inline-flex items-center gap-1.5 rounded-full border font-mono-editorial text-[10.5px] tracking-[0.06em] cursor-pointer transition-colors ${
        active
          ? 'bg-[#1e1d1b] border-[#e2729b]/50 text-[#f4f1ea] hover:border-[#e2729b]'
          : 'bg-transparent hover:bg-[#1e1d1b] border-[#f4f1ea]/15 hover:border-[#e2729b]/60 text-[#c9c4ba] hover:text-[#f4f1ea]'
      } ${compact ? 'px-2.5 py-1' : 'px-3 py-1'}`}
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
