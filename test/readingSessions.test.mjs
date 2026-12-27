// Unit tests for wall-clock reading sessions, 7-day cadence aggregation, and resilient storage.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadTsModule } from './helpers.mjs';

const {
  MAX_SESSION_DURATION_MS,
  MAX_STORED_SESSIONS,
  MIN_SESSION_MS,
  READING_SESSIONS_STORAGE_KEY,
  TIMER_PRESETS,
  boundHistory,
  computeReadingCadence,
  discardSession,
  emptyReadingStore,
  finishSession,
  formatClock,
  formatDurationQuiet,
  getCompletionTimestamp,
  getElapsedMs,
  getRawElapsedMs,
  getRemainingMs,
  isSessionComplete,
  linkActiveBook,
  loadReadingStore,
  localDateKey,
  mergeReadingHistory,
  parseReadingStore,
  pauseSession,
  reconcileStore,
  resumeSession,
  saveReadingStore,
  startSession
} = await loadTsModule('src/lib/readingSessions.ts');

const MIN = 60_000;
const SEC = 1_000;

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    }
  };
}

describe('readingSessions presets and wall-clock math', () => {
  test('exposes exact 15m, 25m, 45m countdown presets and open stopwatch', () => {
    assert.deepEqual(
      TIMER_PRESETS.map((p) => ({ id: p.id, mode: p.mode, targetMs: p.targetMs })),
      [
        { id: '15m', mode: 'countdown', targetMs: 15 * MIN },
        { id: '25m', mode: 'countdown', targetMs: 25 * MIN },
        { id: '45m', mode: 'countdown', targetMs: 45 * MIN },
        { id: 'open', mode: 'stopwatch', targetMs: null }
      ]
    );
  });

  test('computes wall-clock elapsed and remaining accurately without interval drift', () => {
    const t0 = new Date(2026, 11, 20, 9, 0, 0).getTime();
    const { store } = startSession(
      emptyReadingStore(),
      { presetId: '25m', bookId: 'bk-1', bookTitle: 'Piranesi' },
      t0
    );

    assert.equal(getElapsedMs(store.active, t0), 0);
    assert.equal(getRemainingMs(store.active, t0), 25 * MIN);
    assert.equal(isSessionComplete(store.active, t0), false);

    // 10 minutes + 15 seconds later
    const t1 = t0 + 10 * MIN + 15 * SEC;
    assert.equal(getElapsedMs(store.active, t1), 10 * MIN + 15 * SEC);
    assert.equal(getRemainingMs(store.active, t1), 14 * MIN + 45 * SEC);

    // Backward system clock jump never produces negative elapsed time
    assert.equal(getElapsedMs(store.active, t0 - 5 * MIN), 0);
    assert.equal(getRemainingMs(store.active, t0 - 5 * MIN), 25 * MIN);
  });

  test('handles tab sleep past countdown target cleanly without inflating reading duration', () => {
    const t0 = new Date(2026, 11, 20, 20, 0, 0).getTime();
    const { store } = startSession(
      emptyReadingStore(),
      { presetId: '25m', bookId: 'bk-1', bookTitle: 'The Count of Monte Cristo' },
      t0
    );

    // Laptop slept for 3 hours
    const wake = t0 + 180 * MIN;
    assert.equal(getElapsedMs(store.active, wake), 25 * MIN);
    assert.equal(getRemainingMs(store.active, wake), 0);
    assert.equal(isSessionComplete(store.active, wake), true);
    assert.equal(getCompletionTimestamp(store.active, wake), t0 + 25 * MIN);

    const { store: settled, recorded } = reconcileStore(store, wake);
    assert.equal(settled.active, null);
    assert.ok(recorded);
    assert.equal(recorded.durationMs, 25 * MIN);
    assert.equal(recorded.endedAt, t0 + 25 * MIN);
    assert.equal(recorded.completed, true);
    assert.equal(recorded.bookTitle, 'The Count of Monte Cristo');
    assert.equal(settled.history.length, 1);
  });

  test('open stopwatch tracks multi-hour wall-clock elapsed time and formats clocks cleanly', () => {
    const t0 = new Date(2026, 11, 20, 14, 0, 0).getTime();
    const { store } = startSession(
      emptyReadingStore(),
      { presetId: 'open', bookId: 'bk-2', bookTitle: 'Middlemarch' },
      t0
    );

    const t1 = t0 + 75 * MIN + 9 * SEC;
    assert.equal(getElapsedMs(store.active, t1), 75 * MIN + 9 * SEC);
    assert.equal(getRemainingMs(store.active, t1), null);
    assert.equal(isSessionComplete(store.active, t1), false);
    assert.equal(formatClock(getElapsedMs(store.active, t1)), '1:15:09');
    assert.equal(formatClock(24 * MIN + 1, { ceilSeconds: true }), '24:01');
    assert.equal(formatDurationQuiet(75 * MIN), '1h 15m');
    assert.equal(formatDurationQuiet(120 * MIN), '2h');
    assert.equal(formatDurationQuiet(25 * MIN), '25 min');
  });
});

describe('readingSessions pause/resume accumulation and completion thresholds', () => {
  test('pause and resume accumulate only active reading segments and stay idempotent', () => {
    const t0 = new Date(2026, 11, 21, 10, 0, 0).getTime();
    let { store } = startSession(
      emptyReadingStore(),
      { presetId: '45m', bookId: 'bk-1', bookTitle: 'Jane Eyre' },
      t0
    );

    // Read 8 min, pause for 30 min
    store = pauseSession(store, t0 + 8 * MIN).store;
    assert.equal(store.active.runningSince, null);
    assert.equal(store.active.accumulatedMs, 8 * MIN);
    // Repeated pause is a no-op
    assert.equal(pauseSession(store, t0 + 20 * MIN).store.active.accumulatedMs, 8 * MIN);

    // Resume at t0 + 38 min
    store = resumeSession(store, t0 + 38 * MIN).store;
    assert.equal(store.active.runningSince, t0 + 38 * MIN);
    // Repeated resume is a no-op
    assert.equal(resumeSession(store, t0 + 40 * MIN).store.active.runningSince, t0 + 38 * MIN);

    // Read 12 more min (total active = 20 min), pause for 15 min
    store = pauseSession(store, t0 + 50 * MIN).store;
    assert.equal(store.active.accumulatedMs, 20 * MIN);
    assert.equal(getRemainingMs(store.active, t0 + 60 * MIN), 25 * MIN);

    // Resume at t0 + 65 min and read remaining 25 min -> completes at exact t0 + 90 min
    store = resumeSession(store, t0 + 65 * MIN).store;
    const end = t0 + 90 * MIN;
    assert.equal(isSessionComplete(store.active, end), true);
    const { store: done, recorded } = reconcileStore(store, end + 10 * MIN);
    assert.equal(done.active, null);
    assert.equal(recorded.durationMs, 45 * MIN);
    assert.equal(recorded.endedAt, end);
    assert.equal(recorded.completed, true);
  });

  test('enforces MIN_SESSION_MS threshold on early stop, discards cleanly, and settles prior sessions on restart', () => {
    const t0 = new Date(2026, 11, 21, 12, 0, 0).getTime();
    const { store: shortRun } = startSession(
      emptyReadingStore(),
      { presetId: '15m', bookId: 'bk-1', bookTitle: 'Frankenstein' },
      t0
    );

    // Stopping below 30s does not pollute history
    const early = finishSession(shortRun, t0 + MIN_SESSION_MS - 1);
    assert.equal(early.recorded, null);
    assert.equal(early.store.active, null);
    assert.equal(early.store.history.length, 0);

    // Stopping at or above 30s logs partial reading session
    const { store: partialRun } = startSession(
      emptyReadingStore(),
      { presetId: '15m', bookId: 'bk-1', bookTitle: 'Frankenstein' },
      t0
    );
    const partial = finishSession(partialRun, t0 + 6 * MIN);
    assert.ok(partial.recorded);
    assert.equal(partial.recorded.durationMs, 6 * MIN);
    assert.equal(partial.recorded.completed, false);
    assert.equal(partial.store.history.length, 1);

    // Discarding an active session clears it without adding to history
    const { store: toDiscard } = startSession(
      partial.store,
      { presetId: 'open', bookId: 'bk-2', bookTitle: 'Wuthering Heights' },
      t0 + 10 * MIN
    );
    const relinked = linkActiveBook(toDiscard, 'bk-3', 'Les Misérables');
    assert.equal(relinked.active.bookTitle, 'Les Misérables');
    const discarded = discardSession(relinked);
    assert.equal(discarded.active, null);
    assert.equal(discarded.history.length, 1);

    // Starting a new session while an active session >= 30s exists logs the previous session first
    const { store: firstActive } = startSession(
      emptyReadingStore(),
      { presetId: 'open', bookId: 'bk-1', bookTitle: 'First Book' },
      t0
    );
    const restarted = startSession(
      firstActive,
      { presetId: '15m', bookId: 'bk-2', bookTitle: 'Second Book' },
      t0 + 5 * MIN
    );
    assert.ok(restarted.settledPrevious);
    assert.equal(restarted.settledPrevious.bookTitle, 'First Book');
    assert.equal(restarted.settledPrevious.durationMs, 5 * MIN);
    assert.equal(restarted.store.active.bookTitle, 'Second Book');
    assert.equal(restarted.store.history.length, 1);
  });
});

describe('readingSessions 7-day cadence aggregation', () => {
  test('aggregates local calendar days cleanly across month/year boundary and includes live active time', () => {
    // Anchor at 2027-01-03 18:00 local -> 7-day window is 2026-12-28 .. 2027-01-03
    const anchor = new Date(2027, 0, 3, 18, 0, 0).getTime();
    const dayAt = (offsetDays, hour = 10) =>
      new Date(2027, 0, 3 - offsetDays, hour, 0, 0).getTime();

    const makeCompleted = (id, offsetDays, mins) => {
      const end = dayAt(offsetDays, 12);
      return {
        id,
        bookId: 'bk-1',
        bookTitle: 'The Left Hand of Darkness',
        mode: 'countdown',
        presetId: '25m',
        targetMs: 25 * MIN,
        startedAt: end - mins * MIN,
        endedAt: end,
        durationMs: mins * MIN,
        dateKey: localDateKey(end),
        completed: true
      };
    };

    const history = [
      makeCompleted('old-outside', 7, 45), // 8th day back -> outside 7-day window
      makeCompleted('d6', 6, 15),          // 2026-12-28
      makeCompleted('d2-a', 2, 25),        // 2027-01-01
      makeCompleted('d2-b', 2, 20),        // 2027-01-01 (same day sums to 45m)
      makeCompleted('today-a', 0, 15)      // 2027-01-03
    ];

    const summary = computeReadingCadence(history, null, anchor, 7);
    assert.equal(summary.days.length, 7);
    assert.equal(summary.days[0].dateKey, '2026-12-28');
    assert.equal(summary.days[6].dateKey, '2027-01-03');
    assert.equal(summary.days[6].isToday, true);
    assert.equal(summary.days.filter((d) => d.isToday).length, 1);

    assert.equal(summary.days[0].minutes, 15);
    assert.equal(summary.days[4].dateKey, '2027-01-01');
    assert.equal(summary.days[4].minutes, 45);
    assert.equal(summary.days[4].sessionCount, 2);
    assert.equal(summary.todayMinutes, 15);
    assert.equal(summary.weekMinutes, 75);
    assert.equal(summary.maxDayMs, 45 * MIN);

    // Live active session (10 min elapsed right now) adds cleanly into today's total
    const { store: running } = startSession(
      emptyReadingStore(),
      { presetId: 'open', bookId: 'bk-1', bookTitle: 'The Left Hand of Darkness' },
      anchor - 10 * MIN
    );
    const liveSummary = computeReadingCadence(history, running.active, anchor, 7);
    assert.equal(liveSummary.todayMinutes, 25);
    assert.equal(liveSummary.weekMinutes, 85);
  });
});

describe('readingSessions corrupt storage recovery and bounded retention', () => {
  test('recovers cleanly from malformed JSON, wrong shapes, and partially corrupt entries', () => {
    for (const bad of [null, '', '{not valid json', 'null', '[]', '"text"', '42']) {
      assert.deepEqual(parseReadingStore(bad), emptyReadingStore());
    }

    const baseTime = new Date(2026, 11, 22, 15, 0, 0).getTime();
    const partialPayload = JSON.stringify({
      version: 1,
      active: {
        id: 'bad-active',
        mode: 'countdown',
        presetId: '25m',
        targetMs: 0, // invalid for countdown
        startedAt: baseTime,
        accumulatedMs: -5,
        runningSince: baseTime
      },
      history: [
        null,
        { id: 'nan-row', mode: 'open', presetId: 'open', startedAt: baseTime, endedAt: baseTime, durationMs: 'bad' },
        { id: 'neg-row', mode: 'stopwatch', presetId: 'open', startedAt: baseTime, endedAt: baseTime, durationMs: -10 },
        { id: 'huge-ts', mode: 'stopwatch', presetId: 'open', startedAt: 1e18, endedAt: 1e18, durationMs: 5 * MIN },
        {
          id: 'valid-row',
          bookId: 'bk-1',
          bookTitle: '  Frankenstein  ',
          mode: 'countdown',
          presetId: '25m',
          targetMs: 25 * MIN,
          startedAt: baseTime - 25 * MIN,
          endedAt: baseTime,
          durationMs: 25 * MIN,
          dateKey: 'not-a-date', // repaired automatically from endedAt
          completed: true
        }
      ]
    });

    const recovered = parseReadingStore(partialPayload);
    assert.equal(recovered.active, null, 'corrupt active session is dropped');
    assert.equal(recovered.history.length, 1, 'only valid history entry survives');
    assert.equal(recovered.history[0].id, 'valid-row');
    assert.equal(recovered.history[0].bookTitle, 'Frankenstein');
    assert.equal(recovered.history[0].dateKey, localDateKey(baseTime));
  });

  test('round-trips via storage safely and never throws when storage fails', () => {
    const storage = memoryStorage();
    const t0 = new Date(2026, 11, 22, 18, 0, 0).getTime();
    const { store } = startSession(
      emptyReadingStore(),
      { presetId: '25m', bookId: 'bk-1', bookTitle: 'Piranesi' },
      t0
    );

    assert.equal(saveReadingStore(store, storage), true);
    assert.ok(storage.getItem(READING_SESSIONS_STORAGE_KEY));

    const loaded = loadReadingStore(storage);
    assert.equal(loaded.active?.bookTitle, 'Piranesi');
    assert.equal(loaded.active?.startedAt, t0);

    const brokenStorage = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      }
    };
    assert.deepEqual(loadReadingStore(brokenStorage), emptyReadingStore());
    assert.equal(saveReadingStore(store, brokenStorage), false);
  });

  test('enforces bounded retention of last MAX_STORED_SESSIONS (200) completed sessions', () => {
    assert.equal(MAX_STORED_SESSIONS, 200);
    const t0 = new Date(2026, 5, 1, 8, 0, 0).getTime();

    const many = Array.from({ length: 245 }, (_, i) => ({
      id: `s-${i}`,
      bookId: 'bk-1',
      bookTitle: `Book ${i}`,
      mode: 'countdown',
      presetId: '15m',
      targetMs: 15 * MIN,
      startedAt: t0 + i * 20 * MIN,
      endedAt: t0 + i * 20 * MIN + 15 * MIN,
      durationMs: 15 * MIN,
      dateKey: localDateKey(t0 + i * 20 * MIN + 15 * MIN),
      completed: true
    }));

    // boundHistory drops the oldest 45 and keeps s-45 .. s-244
    const bounded = boundHistory(many);
    assert.equal(bounded.length, MAX_STORED_SESSIONS);
    assert.equal(bounded[0].id, 's-45');
    assert.equal(bounded[bounded.length - 1].id, 's-244');

    // Recording one more session over 200 drops s-45 and retains 200 total
    const baseStore = { version: 1, active: null, history: bounded };
    const nextStart = t0 + 300 * 20 * MIN;
    const { store: started } = startSession(
      baseStore,
      { presetId: '15m', bookId: 'bk-new', bookTitle: 'Newest Volume' },
      nextStart
    );
    const { store: afterFinish, recorded } = finishSession(started, nextStart + 15 * MIN);
    assert.ok(recorded);
    assert.equal(afterFinish.history.length, MAX_STORED_SESSIONS);
    assert.equal(afterFinish.history[0].id, 's-46');
    assert.equal(afterFinish.history[afterFinish.history.length - 1].bookTitle, 'Newest Volume');

    // Parsing oversized JSON also trims cleanly to 200
    const parsed = parseReadingStore(JSON.stringify({ version: 1, active: null, history: many }));
    assert.equal(parsed.history.length, MAX_STORED_SESSIONS);
    assert.equal(parsed.history[0].id, 's-45');
  });

  test('enforces 24h duration caps (1e308 overflow), NaN guards, and backward clock endedAt >= startedAt', () => {
    const t0 = new Date(2026, 11, 22, 10, 0, 0).getTime();

    // Open stopwatch elapsed and logged duration cap cleanly at MAX_SESSION_DURATION_MS (24h)
    const { store: openRun } = startSession(
      emptyReadingStore(),
      { presetId: 'open', bookId: 'bk-1', bookTitle: 'War and Peace' },
      t0
    );
    const wayLater = t0 + 1e308;
    assert.equal(getRawElapsedMs(openRun.active, wayLater), MAX_SESSION_DURATION_MS);
    assert.equal(getElapsedMs(openRun.active, wayLater), MAX_SESSION_DURATION_MS);

    const threeDaysLater = t0 + 72 * 60 * MIN;
    assert.equal(getElapsedMs(openRun.active, threeDaysLater), MAX_SESSION_DURATION_MS);
    const { recorded: cappedRecord } = finishSession(openRun, threeDaysLater);
    assert.equal(cappedRecord.durationMs, MAX_SESSION_DURATION_MS);

    // NaN inputs never yield NaN durations or timestamps
    const nanActive = { ...openRun.active, accumulatedMs: Number.NaN };
    assert.equal(getRawElapsedMs(nanActive, Number.NaN), 0);
    assert.equal(getElapsedMs(nanActive, Number.NaN), 0);
    assert.equal(getCompletionTimestamp(nanActive, Number.NaN), t0);
    assert.equal(Number.isFinite(pauseSession(openRun, Number.NaN).store.active.accumulatedMs), true);

    // Backward clock jump before startedAt clamps endedAt >= startedAt
    const { store: run15 } = startSession(
      emptyReadingStore(),
      { presetId: '15m', bookId: 'bk-1', bookTitle: 'Piranesi' },
      t0
    );
    const paused = pauseSession(run15, t0 + 2 * MIN).store;
    const backwardNow = t0 - 30 * MIN;
    assert.ok(getCompletionTimestamp(paused.active, backwardNow) >= paused.active.startedAt);
    const { recorded: backRecorded } = finishSession(paused, backwardNow);
    assert.ok(backRecorded);
    assert.equal(backRecorded.durationMs, 2 * MIN);
    assert.ok(backRecorded.endedAt >= backRecorded.startedAt);

    // Sanitizers reject >24h / 1e308 durations, accumulatedMs, and targetMs
    const overflowJson = JSON.stringify({
      version: 1,
      active: {
        id: 'overflow-active',
        bookId: 'bk-1',
        bookTitle: 'Overflow',
        mode: 'countdown',
        presetId: '25m',
        targetMs: 1e308,
        startedAt: t0,
        accumulatedMs: 1e308,
        runningSince: t0
      },
      history: [
        {
          id: 'overflow-hist',
          bookId: 'bk-1',
          bookTitle: 'Overflow',
          mode: 'stopwatch',
          presetId: 'open',
          targetMs: null,
          startedAt: t0,
          endedAt: t0 + 10 * MIN,
          durationMs: 1e308,
          dateKey: localDateKey(t0),
          completed: true
        }
      ]
    });
    assert.deepEqual(parseReadingStore(overflowJson), emptyReadingStore());
  });

  test('rejects mode/presetId mismatches, deduplicates duplicate IDs, and resists prototype pollution', () => {
    const t0 = new Date(2026, 11, 22, 12, 0, 0).getTime();

    // mode/presetId mismatches in both active and history are dropped
    const mismatchJson = JSON.stringify({
      version: 1,
      active: {
        id: 'm1',
        bookId: 'bk-1',
        bookTitle: 'Mismatch Active',
        mode: 'stopwatch',
        presetId: '25m',
        targetMs: null,
        startedAt: t0,
        accumulatedMs: 1000,
        runningSince: null
      },
      history: [
        {
          id: 'm2',
          bookId: 'bk-1',
          bookTitle: 'Mismatch History',
          mode: 'countdown',
          presetId: 'open',
          targetMs: 15 * MIN,
          startedAt: t0,
          endedAt: t0 + 15 * MIN,
          durationMs: 15 * MIN,
          dateKey: localDateKey(t0),
          completed: true
        }
      ]
    });
    assert.deepEqual(parseReadingStore(mismatchJson), emptyReadingStore());

    // Duplicate ID deduplication in boundHistory & mergeReadingHistory
    const dupA = {
      id: 'same-session',
      bookId: 'bk-1',
      bookTitle: 'Piranesi',
      mode: 'countdown',
      presetId: '25m',
      targetMs: 25 * MIN,
      startedAt: t0,
      endedAt: t0 + 25 * MIN,
      durationMs: 25 * MIN,
      dateKey: localDateKey(t0),
      completed: true
    };
    const dupB = { ...dupA, endedAt: t0 + 25 * MIN + 1000 };
    const deduped = boundHistory([dupA, dupB]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].endedAt, dupB.endedAt);

    const merged = mergeReadingHistory([dupA], [dupB]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].endedAt, dupB.endedAt);

    // Prototype pollution JSON payload does not pollute Object.prototype or spoof fields
    const pollutedJson =
      '{"__proto__":{"folioPolluted":true},"version":1,"active":{"__proto__":{"mode":"stopwatch","presetId":"open","startedAt":1700000000000,"accumulatedMs":0,"runningSince":null}},"history":[{"__proto__":{"id":"p","mode":"stopwatch","presetId":"open","startedAt":1700000000000,"endedAt":1700000060000,"durationMs":60000}}]}';
    const parsed = parseReadingStore(pollutedJson);
    assert.equal(({}).folioPolluted, undefined);
    assert.equal(parsed.active, null);
    assert.equal(parsed.history.length, 0);
  });
});
