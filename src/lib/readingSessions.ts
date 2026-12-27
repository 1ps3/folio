// Pure wall-clock reading session tracker, 7-day cadence aggregator, and resilient localStorage codec.
// Zero React/DOM dependencies so Node tests and browser views share the exact same logic.

export const READING_SESSIONS_STORAGE_KEY = 'folio-reading-sessions-v1';
export const MAX_STORED_SESSIONS = 200;
/** Minimum reading duration (30s) required to log an early-stopped session into history. */
export const MIN_SESSION_MS = 30_000;

export type TimerMode = 'countdown' | 'stopwatch';
export type TimerPresetId = '15m' | '25m' | '45m' | 'open';

export interface TimerPreset {
  id: TimerPresetId;
  label: string;
  shortLabel: string;
  mode: TimerMode;
  targetMs: number | null;
}

export const TIMER_PRESETS: readonly TimerPreset[] = [
  { id: '15m', label: '15 min', shortLabel: '15m', mode: 'countdown', targetMs: 15 * 60_000 },
  { id: '25m', label: '25 min', shortLabel: '25m', mode: 'countdown', targetMs: 25 * 60_000 },
  { id: '45m', label: '45 min', shortLabel: '45m', mode: 'countdown', targetMs: 45 * 60_000 },
  { id: 'open', label: 'Open', shortLabel: 'Open', mode: 'stopwatch', targetMs: null }
] as const;

export interface ActiveReadingSession {
  id: string;
  bookId: string | null;
  bookTitle: string;
  mode: TimerMode;
  presetId: TimerPresetId;
  targetMs: number | null;
  /** Epoch ms when the session began. */
  startedAt: number;
  /** Elapsed ms accumulated across prior running segments. */
  accumulatedMs: number;
  /** Epoch ms when the current running segment began, or null when paused. */
  runningSince: number | null;
}

export interface CompletedReadingSession {
  id: string;
  bookId: string | null;
  bookTitle: string;
  mode: TimerMode;
  presetId: TimerPresetId;
  targetMs: number | null;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  /** Local YYYY-MM-DD calendar date. */
  dateKey: string;
  completed: boolean;
}

export interface ReadingSessionStore {
  version: 1;
  active: ActiveReadingSession | null;
  history: CompletedReadingSession[];
}

export interface CadenceDay {
  dateKey: string;
  label: string;
  isToday: boolean;
  totalMs: number;
  minutes: number;
  sessionCount: number;
}

export interface ReadingCadenceSummary {
  todayMs: number;
  todayMinutes: number;
  weekMs: number;
  weekMinutes: number;
  maxDayMs: number;
  days: CadenceDay[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const VALID_PRESETS = new Set<string>(TIMER_PRESETS.map((p) => p.id));
const VALID_MODES = new Set<string>(['countdown', 'stopwatch']);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MAX_TITLE_LEN = 240;
/** Valid JS Date epoch ceiling (~8.64e15 ms), rejecting out-of-range corrupt timestamps. */
const MAX_VALID_EPOCH_MS = 8.64e15;

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_VALID_EPOCH_MS;
}

export function emptyReadingStore(): ReadingSessionStore {
  return { version: 1, active: null, history: [] };
}

export function presetById(id: TimerPresetId): TimerPreset {
  return TIMER_PRESETS.find((p) => p.id === id) ?? TIMER_PRESETS[1];
}

/** Local calendar date YYYY-MM-DD for an epoch timestamp. */
export function localDateKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Rounds milliseconds to quiet whole reading minutes. */
export function msToMinutes(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms / 60_000);
}

/** Unclamped wall-clock elapsed reading time (excludes paused intervals). */
export function getRawElapsedMs(session: ActiveReadingSession, now = Date.now()): number {
  const acc = Number.isFinite(session.accumulatedMs) ? Math.max(0, session.accumulatedMs) : 0;
  if (session.runningSince === null || !Number.isFinite(session.runningSince)) return acc;
  return acc + Math.max(0, now - session.runningSince);
}

/** Effective elapsed reading time; countdown timers clamp cleanly at targetMs across tab sleep. */
export function getElapsedMs(session: ActiveReadingSession, now = Date.now()): number {
  const raw = getRawElapsedMs(session, now);
  if (session.mode === 'countdown' && session.targetMs !== null) {
    return Math.min(raw, session.targetMs);
  }
  return raw;
}

/** Remaining milliseconds for countdown timers, or null for open stopwatch. */
export function getRemainingMs(session: ActiveReadingSession, now = Date.now()): number | null {
  if (session.mode !== 'countdown' || session.targetMs === null) return null;
  return Math.max(0, session.targetMs - getRawElapsedMs(session, now));
}

/** True when a countdown session has reached or passed its target duration. */
export function isSessionComplete(session: ActiveReadingSession, now = Date.now()): boolean {
  return (
    session.mode === 'countdown' &&
    session.targetMs !== null &&
    getRawElapsedMs(session, now) >= session.targetMs
  );
}

/** Exact wall-clock timestamp when a countdown session reached its target. */
export function getCompletionTimestamp(session: ActiveReadingSession, now = Date.now()): number {
  if (
    session.mode === 'countdown' &&
    session.targetMs !== null &&
    session.runningSince !== null &&
    Number.isFinite(session.runningSince)
  ) {
    const needed = Math.max(0, session.targetMs - Math.max(0, session.accumulatedMs));
    const exactEnd = session.runningSince + needed;
    return Math.min(now, Math.max(session.startedAt, exactEnd));
  }
  return now;
}

/** Keeps the most recent MAX_STORED_SESSIONS completed sessions ordered oldest -> newest. */
export function boundHistory(
  history: CompletedReadingSession[],
  maxCount = MAX_STORED_SESSIONS
): CompletedReadingSession[] {
  const cap = Math.max(0, Math.floor(maxCount));
  if (cap === 0) return [];
  const sorted = [...history].sort((a, b) => a.endedAt - b.endedAt || a.startedAt - b.startedAt);
  return sorted.length > cap ? sorted.slice(sorted.length - cap) : sorted;
}

function makeSessionId(now: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `rs-${now.toString(36)}-${rand}`;
}

function cleanBookTitle(title: string | null | undefined): string {
  const trimmed = String(title ?? '').trim();
  return trimmed ? trimmed.slice(0, MAX_TITLE_LEN) : 'Quiet reading';
}

export interface SettleResult {
  store: ReadingSessionStore;
  recorded: CompletedReadingSession | null;
}

/**
 * Finishes and clears the active session.
 * Records into bounded history if the countdown reached its target or durationMs >= minRecordMs.
 */
export function finishSession(
  store: ReadingSessionStore,
  now = Date.now(),
  options: { minRecordMs?: number } = {}
): SettleResult {
  const active = store.active;
  if (!active) return { store, recorded: null };

  const threshold = options.minRecordMs ?? MIN_SESSION_MS;
  const durationMs = getElapsedMs(active, now);
  const reachedTarget = isSessionComplete(active, now);

  if (!reachedTarget && durationMs < threshold) {
    return {
      store: { version: 1, active: null, history: store.history },
      recorded: null
    };
  }

  const endedAt = reachedTarget ? getCompletionTimestamp(active, now) : now;
  const recorded: CompletedReadingSession = {
    id: active.id,
    bookId: active.bookId,
    bookTitle: active.bookTitle,
    mode: active.mode,
    presetId: active.presetId,
    targetMs: active.targetMs,
    startedAt: active.startedAt,
    endedAt,
    durationMs,
    dateKey: localDateKey(endedAt),
    completed: reachedTarget || active.mode === 'stopwatch'
  };

  return {
    store: {
      version: 1,
      active: null,
      history: boundHistory([...store.history, recorded])
    },
    recorded
  };
}

/** Auto-logs a running countdown if its wall-clock target has elapsed (e.g. after tab sleep). */
export function reconcileStore(store: ReadingSessionStore, now = Date.now()): SettleResult {
  if (!store.active || !isSessionComplete(store.active, now)) {
    return { store, recorded: null };
  }
  return finishSession(store, now);
}

/** Starts a fresh reading session, cleanly settling any prior active session first. */
export function startSession(
  store: ReadingSessionStore,
  options: {
    presetId: TimerPresetId;
    bookId?: string | null;
    bookTitle?: string | null;
  },
  now = Date.now()
): { store: ReadingSessionStore; settledPrevious: CompletedReadingSession | null } {
  const settled = store.active ? finishSession(store, now) : { store, recorded: null };
  const preset = presetById(options.presetId);
  const active: ActiveReadingSession = {
    id: makeSessionId(now),
    bookId: options.bookId ?? null,
    bookTitle: cleanBookTitle(options.bookTitle),
    mode: preset.mode,
    presetId: preset.id,
    targetMs: preset.targetMs,
    startedAt: now,
    accumulatedMs: 0,
    runningSince: now
  };

  return {
    store: {
      version: 1,
      active,
      history: settled.store.history
    },
    settledPrevious: settled.recorded
  };
}

/** Pauses an active running session using exact wall-clock accumulation. */
export function pauseSession(store: ReadingSessionStore, now = Date.now()): SettleResult {
  const active = store.active;
  if (!active) return { store, recorded: null };
  if (isSessionComplete(active, now)) return finishSession(store, now);
  if (active.runningSince === null) return { store, recorded: null };

  const elapsed = getElapsedMs(active, now);
  return {
    store: {
      version: 1,
      active: {
        ...active,
        accumulatedMs: elapsed,
        runningSince: null
      },
      history: store.history
    },
    recorded: null
  };
}

/** Resumes a paused session from the exact wall-clock instant `now`. */
export function resumeSession(store: ReadingSessionStore, now = Date.now()): SettleResult {
  const active = store.active;
  if (!active) return { store, recorded: null };
  if (isSessionComplete(active, now)) return finishSession(store, now);
  if (active.runningSince !== null) return { store, recorded: null };

  return {
    store: {
      version: 1,
      active: {
        ...active,
        runningSince: now
      },
      history: store.history
    },
    recorded: null
  };
}

/** Discards the active session without recording it in history. */
export function discardSession(store: ReadingSessionStore): ReadingSessionStore {
  if (!store.active) return store;
  return { version: 1, active: null, history: store.history };
}

/** Updates the linked book on the active session. */
export function linkActiveBook(
  store: ReadingSessionStore,
  bookId: string | null,
  bookTitle: string | null
): ReadingSessionStore {
  if (!store.active) return store;
  const nextTitle = cleanBookTitle(bookTitle);
  if (store.active.bookId === bookId && store.active.bookTitle === nextTitle) return store;
  return {
    version: 1,
    active: {
      ...store.active,
      bookId,
      bookTitle: nextTitle
    },
    history: store.history
  };
}

/**
 * Aggregates reading minutes across a rolling N-day local calendar window (default 7 days).
 * Uses calendar-day stepping (`new Date(y, m, d - offset)`) so DST transitions never skip/duplicate days.
 */
export function computeReadingCadence(
  history: readonly CompletedReadingSession[],
  active: ActiveReadingSession | null = null,
  now = Date.now(),
  dayCount = 7
): ReadingCadenceSummary {
  const count = Math.max(1, Math.floor(dayCount));
  const todayDate = new Date(now);
  const year = todayDate.getFullYear();
  const month = todayDate.getMonth();
  const date = todayDate.getDate();

  const bucketMap = new Map<string, CadenceDay>();
  const days: CadenceDay[] = [];

  for (let offset = count - 1; offset >= 0; offset--) {
    const d = new Date(year, month, date - offset);
    const key = localDateKey(d.getTime());
    const entry: CadenceDay = {
      dateKey: key,
      label: WEEKDAY_SHORT[d.getDay()],
      isToday: offset === 0,
      totalMs: 0,
      minutes: 0,
      sessionCount: 0
    };
    bucketMap.set(key, entry);
    days.push(entry);
  }

  for (const session of history) {
    if (!session || !Number.isFinite(session.durationMs) || session.durationMs <= 0) continue;
    const key = DATE_KEY_RE.test(session.dateKey) ? session.dateKey : localDateKey(session.endedAt);
    const bucket = bucketMap.get(key);
    if (!bucket) continue;
    bucket.totalMs += session.durationMs;
    bucket.sessionCount += 1;
  }

  const todayKey = localDateKey(now);
  if (active) {
    const activeMs = getElapsedMs(active, now);
    const todayBucket = bucketMap.get(todayKey);
    if (todayBucket && activeMs > 0) {
      todayBucket.totalMs += activeMs;
    }
  }

  let weekMs = 0;
  let maxDayMs = 0;
  for (const day of days) {
    day.minutes = msToMinutes(day.totalMs);
    weekMs += day.totalMs;
    if (day.totalMs > maxDayMs) maxDayMs = day.totalMs;
  }

  const todayBucket = days[days.length - 1];
  const todayMs = todayBucket?.totalMs ?? 0;

  return {
    todayMs,
    todayMinutes: msToMinutes(todayMs),
    weekMs,
    weekMinutes: msToMinutes(weekMs),
    maxDayMs,
    days
  };
}

/** Formats milliseconds as MM:SS (or H:MM:SS at >= 1 hour). */
export function formatClock(ms: number, options: { ceilSeconds?: boolean } = {}): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = options.ceilSeconds ? Math.ceil(safe / 1000) : Math.floor(safe / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** Quiet editorial duration summary ("0 min", "25 min", "1h 15m", "2h"). */
export function formatDurationQuiet(ms: number): string {
  const mins = msToMinutes(ms);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

// ── Resilient JSON parsing & localStorage persistence ──

function sanitizeActive(raw: unknown): ActiveReadingSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === 'string' && VALID_MODES.has(obj.mode) ? (obj.mode as TimerMode) : null;
  const presetId =
    typeof obj.presetId === 'string' && VALID_PRESETS.has(obj.presetId)
      ? (obj.presetId as TimerPresetId)
      : null;
  if (!mode || !presetId) return null;

  const startedAt = isValidTimestamp(obj.startedAt) ? obj.startedAt : null;
  const accumulatedMs =
    typeof obj.accumulatedMs === 'number' && Number.isFinite(obj.accumulatedMs) && obj.accumulatedMs >= 0
      ? obj.accumulatedMs
      : null;
  const runningSince =
    obj.runningSince === null
      ? null
      : isValidTimestamp(obj.runningSince)
        ? obj.runningSince
        : undefined;
  const targetMs =
    mode === 'stopwatch'
      ? null
      : typeof obj.targetMs === 'number' && Number.isFinite(obj.targetMs) && obj.targetMs > 0
        ? obj.targetMs
        : null;

  if (startedAt === null || accumulatedMs === null || runningSince === undefined) return null;
  if (mode === 'countdown' && targetMs === null) return null;

  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 80) : makeSessionId(startedAt),
    bookId: typeof obj.bookId === 'string' && obj.bookId.trim() ? obj.bookId.trim().slice(0, 120) : null,
    bookTitle: cleanBookTitle(typeof obj.bookTitle === 'string' ? obj.bookTitle : ''),
    mode,
    presetId,
    targetMs,
    startedAt,
    accumulatedMs,
    runningSince
  };
}

function sanitizeCompleted(raw: unknown): CompletedReadingSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === 'string' && VALID_MODES.has(obj.mode) ? (obj.mode as TimerMode) : null;
  const presetId =
    typeof obj.presetId === 'string' && VALID_PRESETS.has(obj.presetId)
      ? (obj.presetId as TimerPresetId)
      : null;
  if (!mode || !presetId) return null;

  const startedAt = isValidTimestamp(obj.startedAt) ? obj.startedAt : null;
  const endedAt = isValidTimestamp(obj.endedAt) ? obj.endedAt : null;
  const durationMs =
    typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs > 0
      ? obj.durationMs
      : null;
  if (startedAt === null || endedAt === null || durationMs === null) return null;

  const targetMs =
    mode === 'stopwatch'
      ? null
      : typeof obj.targetMs === 'number' && Number.isFinite(obj.targetMs) && obj.targetMs > 0
        ? obj.targetMs
        : null;
  const dateKey =
    typeof obj.dateKey === 'string' && DATE_KEY_RE.test(obj.dateKey)
      ? obj.dateKey
      : localDateKey(endedAt);

  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 80) : makeSessionId(endedAt),
    bookId: typeof obj.bookId === 'string' && obj.bookId.trim() ? obj.bookId.trim().slice(0, 120) : null,
    bookTitle: cleanBookTitle(typeof obj.bookTitle === 'string' ? obj.bookTitle : ''),
    mode,
    presetId,
    targetMs,
    startedAt,
    endedAt,
    durationMs,
    dateKey,
    completed: Boolean(obj.completed)
  };
}

/** Parses serialized storage text defensively, recovering valid entries and dropping corrupt fields. */
export function parseReadingStore(raw: string | null): ReadingSessionStore {
  if (!raw || typeof raw !== 'string') return emptyReadingStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyReadingStore();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyReadingStore();
  }
  const obj = parsed as Record<string, unknown>;
  const active = sanitizeActive(obj.active);
  const rawHistory = Array.isArray(obj.history) ? obj.history : [];
  const validHistory: CompletedReadingSession[] = [];
  for (const item of rawHistory) {
    const clean = sanitizeCompleted(item);
    if (clean) validHistory.push(clean);
  }
  return {
    version: 1,
    active,
    history: boundHistory(validHistory)
  };
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadReadingStore(storage: StorageLike | null = defaultStorage()): ReadingSessionStore {
  if (!storage) return emptyReadingStore();
  try {
    return parseReadingStore(storage.getItem(READING_SESSIONS_STORAGE_KEY));
  } catch {
    return emptyReadingStore();
  }
}

export function saveReadingStore(
  store: ReadingSessionStore,
  storage: StorageLike | null = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    const payload: ReadingSessionStore = {
      version: 1,
      active: store.active,
      history: boundHistory(store.history)
    };
    storage.setItem(READING_SESSIONS_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
