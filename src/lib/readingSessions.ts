// Pure wall-clock reading session tracker, 7-day cadence aggregator, and resilient localStorage codec.
// Zero React/DOM dependencies so Node tests and browser views share the exact same logic.

export const READING_SESSIONS_STORAGE_KEY = 'folio-reading-sessions-v1';
export const MAX_STORED_SESSIONS = 200;
/** Minimum reading duration (30s) required to log an early-stopped session into history. */
export const MIN_SESSION_MS = 30_000;
/** Hard upper ceiling (24 hours) for any single reading session duration, accumulated time, or target. */
export const MAX_SESSION_DURATION_MS = 24 * 60 * 60_000;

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

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_VALID_EPOCH_MS;
}

function isValidPositiveDuration(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_SESSION_DURATION_MS
  );
}

function isValidAccumulated(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SESSION_DURATION_MS
  );
}

function clampDuration(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(MAX_SESSION_DURATION_MS, ms);
}

export function emptyReadingStore(): ReadingSessionStore {
  return { version: 1, active: null, history: [] };
}

export function presetById(id: TimerPresetId): TimerPreset {
  return TIMER_PRESETS.find((p) => p.id === id) ?? TIMER_PRESETS[1];
}

/** Local calendar date YYYY-MM-DD for an epoch timestamp. */
export function localDateKey(timestampMs: number): string {
  const safe = isValidTimestamp(timestampMs) ? timestampMs : Date.now();
  const d = new Date(safe);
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

/** Unclamped-by-target wall-clock elapsed reading time (excludes paused intervals, capped at 24h). */
export function getRawElapsedMs(session: ActiveReadingSession, now = Date.now()): number {
  const acc = clampDuration(session.accumulatedMs);
  if (
    session.runningSince === null ||
    !Number.isFinite(session.runningSince) ||
    !Number.isFinite(now)
  ) {
    return acc;
  }
  const live = Math.max(0, now - session.runningSince);
  return clampDuration(acc + live);
}

/** Effective elapsed reading time; countdown timers clamp cleanly at targetMs across tab sleep. */
export function getElapsedMs(session: ActiveReadingSession, now = Date.now()): number {
  const raw = getRawElapsedMs(session, now);
  if (session.mode === 'countdown' && session.targetMs !== null && Number.isFinite(session.targetMs)) {
    const cap = clampDuration(session.targetMs);
    return Math.min(raw, cap);
  }
  return raw;
}

/** Remaining milliseconds for countdown timers, or null for open stopwatch. */
export function getRemainingMs(session: ActiveReadingSession, now = Date.now()): number | null {
  if (session.mode !== 'countdown' || session.targetMs === null || !Number.isFinite(session.targetMs)) {
    return null;
  }
  const cap = clampDuration(session.targetMs);
  return Math.max(0, cap - getRawElapsedMs(session, now));
}

/** True when a countdown session has reached or passed its target duration. */
export function isSessionComplete(session: ActiveReadingSession, now = Date.now()): boolean {
  return (
    session.mode === 'countdown' &&
    session.targetMs !== null &&
    Number.isFinite(session.targetMs) &&
    session.targetMs > 0 &&
    getRawElapsedMs(session, now) >= clampDuration(session.targetMs)
  );
}

/** Exact wall-clock timestamp when a countdown session reached its target, clamped >= startedAt. */
export function getCompletionTimestamp(session: ActiveReadingSession, now = Date.now()): number {
  const safeStart = isValidTimestamp(session.startedAt) ? session.startedAt : 0;
  const safeNow = isValidTimestamp(now) ? now : safeStart;
  const clampedNow = Math.max(safeStart, safeNow);

  if (
    session.mode === 'countdown' &&
    session.targetMs !== null &&
    Number.isFinite(session.targetMs) &&
    session.runningSince !== null &&
    Number.isFinite(session.runningSince)
  ) {
    const acc = clampDuration(session.accumulatedMs);
    const target = clampDuration(session.targetMs);
    const needed = Math.max(0, target - acc);
    const exactEnd = session.runningSince + needed;
    return Math.max(safeStart, Math.min(clampedNow, exactEnd));
  }
  return clampedNow;
}

/**
 * Deduplicates completed sessions by `id` (keeping the latest/longest version) and retains
 * the most recent MAX_STORED_SESSIONS ordered oldest -> newest.
 */
export function boundHistory(
  history: readonly CompletedReadingSession[],
  maxCount = MAX_STORED_SESSIONS
): CompletedReadingSession[] {
  const cap = Math.max(0, Math.floor(maxCount));
  if (cap === 0) return [];

  const byId = new Map<string, CompletedReadingSession>();
  for (const entry of history) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const prev = byId.get(entry.id);
    if (
      !prev ||
      entry.endedAt > prev.endedAt ||
      (entry.endedAt === prev.endedAt && entry.durationMs >= prev.durationMs)
    ) {
      byId.set(entry.id, entry);
    }
  }

  const sorted = [...byId.values()].sort(
    (a, b) => a.endedAt - b.endedAt || a.startedAt - b.startedAt
  );
  return sorted.length > cap ? sorted.slice(sorted.length - cap) : sorted;
}

/** Unions two history arrays safely across tabs, deduplicating by `id` and enforcing bounds. */
export function mergeReadingHistory(
  primary: readonly CompletedReadingSession[],
  secondary: readonly CompletedReadingSession[],
  maxCount = MAX_STORED_SESSIONS
): CompletedReadingSession[] {
  return boundHistory([...primary, ...secondary], maxCount);
}

function makeSessionId(now: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `rs-${Math.max(0, Math.floor(now)).toString(36)}-${rand}`;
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

  const safeNow = isValidTimestamp(now) ? now : active.startedAt;
  const threshold = options.minRecordMs ?? MIN_SESSION_MS;
  const durationMs = getElapsedMs(active, safeNow);
  const reachedTarget = isSessionComplete(active, safeNow);

  if (!reachedTarget && durationMs < threshold) {
    return {
      store: { version: 1, active: null, history: store.history },
      recorded: null
    };
  }

  const rawEndedAt = reachedTarget ? getCompletionTimestamp(active, safeNow) : safeNow;
  const endedAt = Math.max(active.startedAt, rawEndedAt);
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
  const safeNow = isValidTimestamp(now) ? now : Date.now();
  const settled = store.active ? finishSession(store, safeNow) : { store, recorded: null };
  const preset = presetById(options.presetId);
  const active: ActiveReadingSession = {
    id: makeSessionId(safeNow),
    bookId: options.bookId ?? null,
    bookTitle: cleanBookTitle(options.bookTitle),
    mode: preset.mode,
    presetId: preset.id,
    targetMs: preset.targetMs,
    startedAt: safeNow,
    accumulatedMs: 0,
    runningSince: safeNow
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
  const safeNow = isValidTimestamp(now) ? now : active.startedAt;
  if (isSessionComplete(active, safeNow)) return finishSession(store, safeNow);
  if (active.runningSince === null) return { store, recorded: null };

  const elapsed = getElapsedMs(active, safeNow);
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
  const safeNow = isValidTimestamp(now) ? now : Date.now();
  if (isSessionComplete(active, safeNow)) return finishSession(store, safeNow);
  if (active.runningSince !== null) return { store, recorded: null };

  return {
    store: {
      version: 1,
      active: {
        ...active,
        runningSince: safeNow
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
  const safeNow = isValidTimestamp(now) ? now : Date.now();
  const count = Math.max(1, Math.floor(dayCount));
  const todayDate = new Date(safeNow);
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
    if (!session || !isValidPositiveDuration(session.durationMs)) continue;
    const key = DATE_KEY_RE.test(session.dateKey) ? session.dateKey : localDateKey(session.endedAt);
    const bucket = bucketMap.get(key);
    if (!bucket) continue;
    bucket.totalMs += session.durationMs;
    bucket.sessionCount += 1;
  }

  const todayKey = localDateKey(safeNow);
  if (active) {
    const activeMs = getElapsedMs(active, safeNow);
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
  const rawMode = own(obj, 'mode');
  const rawPreset = own(obj, 'presetId');
  const mode = typeof rawMode === 'string' && VALID_MODES.has(rawMode) ? (rawMode as TimerMode) : null;
  const presetId =
    typeof rawPreset === 'string' && VALID_PRESETS.has(rawPreset)
      ? (rawPreset as TimerPresetId)
      : null;
  if (!mode || !presetId || presetById(presetId).mode !== mode) return null;

  const rawStarted = own(obj, 'startedAt');
  const rawAcc = own(obj, 'accumulatedMs');
  const rawRunning = own(obj, 'runningSince');
  const rawTarget = own(obj, 'targetMs');

  const startedAt = isValidTimestamp(rawStarted) ? rawStarted : null;
  const accumulatedMs = isValidAccumulated(rawAcc) ? rawAcc : null;
  const runningSince =
    rawRunning === null ? null : isValidTimestamp(rawRunning) ? rawRunning : undefined;
  const targetMs =
    mode === 'stopwatch' ? null : isValidPositiveDuration(rawTarget) ? rawTarget : null;

  if (startedAt === null || accumulatedMs === null || runningSince === undefined) return null;
  if (mode === 'countdown' && targetMs === null) return null;

  const rawId = own(obj, 'id');
  const rawBookId = own(obj, 'bookId');
  const rawTitle = own(obj, 'bookTitle');

  return {
    id: typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 80) : makeSessionId(startedAt),
    bookId: typeof rawBookId === 'string' && rawBookId.trim() ? rawBookId.trim().slice(0, 120) : null,
    bookTitle: cleanBookTitle(typeof rawTitle === 'string' ? rawTitle : ''),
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
  const rawMode = own(obj, 'mode');
  const rawPreset = own(obj, 'presetId');
  const mode = typeof rawMode === 'string' && VALID_MODES.has(rawMode) ? (rawMode as TimerMode) : null;
  const presetId =
    typeof rawPreset === 'string' && VALID_PRESETS.has(rawPreset)
      ? (rawPreset as TimerPresetId)
      : null;
  if (!mode || !presetId || presetById(presetId).mode !== mode) return null;

  const rawStarted = own(obj, 'startedAt');
  const rawEnded = own(obj, 'endedAt');
  const rawDuration = own(obj, 'durationMs');
  const rawTarget = own(obj, 'targetMs');

  const startedAt = isValidTimestamp(rawStarted) ? rawStarted : null;
  const rawEndedAt = isValidTimestamp(rawEnded) ? rawEnded : null;
  const durationMs = isValidPositiveDuration(rawDuration) ? rawDuration : null;
  if (startedAt === null || rawEndedAt === null || durationMs === null) return null;

  const targetMs =
    mode === 'stopwatch' ? null : isValidPositiveDuration(rawTarget) ? rawTarget : null;
  if (mode === 'countdown' && targetMs === null) return null;

  const endedAt = Math.max(startedAt, rawEndedAt);
  const rawDateKey = own(obj, 'dateKey');
  const dateKey =
    typeof rawDateKey === 'string' && DATE_KEY_RE.test(rawDateKey)
      ? rawDateKey
      : localDateKey(endedAt);

  const rawId = own(obj, 'id');
  const rawBookId = own(obj, 'bookId');
  const rawTitle = own(obj, 'bookTitle');
  const rawCompleted = own(obj, 'completed');

  return {
    id: typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 80) : makeSessionId(endedAt),
    bookId: typeof rawBookId === 'string' && rawBookId.trim() ? rawBookId.trim().slice(0, 120) : null,
    bookTitle: cleanBookTitle(typeof rawTitle === 'string' ? rawTitle : ''),
    mode,
    presetId,
    targetMs,
    startedAt,
    endedAt,
    durationMs,
    dateKey,
    completed: Boolean(rawCompleted)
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
  const active = sanitizeActive(own(obj, 'active'));
  const rawHistoryVal = own(obj, 'history');
  const rawHistory = Array.isArray(rawHistoryVal) ? rawHistoryVal : [];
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
