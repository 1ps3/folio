import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { previewRoom } from '../../lib/roomExchange';
import { preset } from '../../lib/roomPresets';
import { parseRoom, ROOM_LIMIT, validateRoom } from '../../lib/roomValidator.mjs';
import type { Room } from '../../lib/roomSchema';
import type { Book, Shelf } from '../../types';

const cacheKey = 'folio.room.v2';
// One storage write commits both the draft and its retry flag, even on quota errors.
export interface RoomSnapshot {
  value: Room | null;
  pending: boolean;
}
export type EditMode = 'commit' | 'preview' | 'end';

let memory: RoomSnapshot | undefined;
let writes = Promise.resolve();
type Change = Room | ((draft: Room) => void);

export function offlineFallback(local: RoomSnapshot): {
  saved: Room | null | undefined;
  latest: Room | null | undefined;
  status: string;
} {
  // Never synthesize a blank starter room over an unreachable server room when
  // no local snapshot or queued write exists yet.
  if (!local.value && !local.pending) {
    return { saved: undefined, latest: undefined, status: 'Offline · Retry' };
  }
  return {
    saved: local.value,
    latest: local.pending ? local.value : undefined,
    status: 'Local only · Retry'
  };
}

function cached(): RoomSnapshot {
  if (memory) return memory;
  try {
    const raw = localStorage.getItem(cacheKey);
    if (raw) {
      const snapshot = JSON.parse(raw);
      return {
        value: snapshot.value === null ? null : parseRoom(JSON.stringify(snapshot.value)),
        pending: snapshot.pending === true
      };
    }
  } catch {
    /* Storage may be blocked or the draft may be corrupt. */
  }
  return { value: null, pending: false };
}

function cache(value: Room | null, pending: boolean) {
  const snapshot = { value, pending };
  try {
    if (!value && !pending) localStorage.removeItem(cacheKey);
    else localStorage.setItem(cacheKey, JSON.stringify(snapshot));
    memory = undefined;
    return true;
  } catch {
    // Preserve an oversized draft across view switches while this tab is alive.
    memory = snapshot;
    return false;
  }
}

export function useRoom(books: Book[], shelves: Shelf[]) {
  // undefined = loading, null = no saved room. Derive the starter as the
  // catalogue arrives, without ever writing it over a late GET response.
  const [saved, setSaved] = useState<Room | null>();
  const savedRef = useRef<Room | null | undefined>(saved);
  savedRef.current = saved;
  const [status, setStatus] = useState('Opening room…');
  const [error, setError] = useState('');
  const [past, setPast] = useState<(Room | null)[]>([]);
  const [future, setFuture] = useState<(Room | null)[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef<Room | null | undefined>(undefined);
  const version = useRef(0);
  const dragBase = useRef<{ active: boolean; value: Room | null }>({ active: false, value: null });
  const [attempt, reload] = useState(0);
  const room = useMemo(() => {
    if (!saved) return preset('study_alcove', books, shelves);
    return saved.books.length ? previewRoom(saved, books).room : saved;
  }, [saved, books, shelves]);

  function flush() {
    window.clearTimeout(timer.current);
    const value = latest.current;
    if (value === undefined) return;
    latest.current = undefined;
    const revision = version.current;
    writes = writes.then(async () => {
      try {
        if (value) await api.saveRoom(value);
        else await api.deleteRoom();
        if (revision !== version.current) return;
        if (JSON.stringify(cached().value) === JSON.stringify(value)) cache(value, false);
        setStatus('Saved');
      } catch (e) {
        if (revision !== version.current) return;
        if (e instanceof ApiError && e.status === 401) {
          cache(null, false);
          setStatus('Sign in to sync');
          return;
        }
        if (latest.current === undefined) {
          latest.current = value;
          setStatus(cache(value, true) ? 'Saved locally · Retry' : 'Unsaved · Retry');
        }
      }
    });
  }

  function queue(value: Room | null) {
    version.current++;
    savedRef.current = value;
    setSaved(value);
    latest.current = value;
    setStatus(cache(value, true) ? 'Saving…' : 'Saving · local storage full');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 500);
  }

  function retry() {
    if (latest.current !== undefined) flush();
    else reload((n) => n + 1);
  }

  const flushRef = useRef(flush);
  flushRef.current = flush;
  const retryRef = useRef(retry);
  retryRef.current = retry;

  useEffect(() => {
    let live = true;
    const revision = version.current;
    async function load() {
      if (savedRef.current === undefined) setStatus('Opening room…');
      await writes;
      if (!live || revision !== version.current) return;
      try {
        const { room: remote } = await api.getRoom();
        if (!live || revision !== version.current) return;
        if (remote !== null && !validateRoom(remote)) throw new Error('Unrecognized room');
        const local = cached();
        if (local.pending) {
          queue(local.value);
          return;
        }
        savedRef.current = remote;
        setSaved(remote);
        setStatus(remote ? 'Saved' : 'Ready');
        cache(remote, false);
      } catch (e) {
        if (!live || revision !== version.current) return;
        if (e instanceof ApiError && e.status === 401) {
          cache(null, false);
          setStatus('Sign in to load your room');
          return;
        }
        const fallback = offlineFallback(cached());
        if (fallback.saved !== undefined) {
          savedRef.current = fallback.saved;
          setSaved(fallback.saved);
        }
        latest.current = fallback.latest;
        setStatus(fallback.status);
      }
    }
    void load();
    const onOnline = () => retryRef.current();
    const onPageHide = () => flushRef.current();
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      live = false;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onPageHide);
      flushRef.current();
    };
  }, [attempt]);

  function commit(change: Change | null, mode: EditMode = 'commit'): boolean {
    const currentSaved = savedRef.current;
    if (currentSaved === undefined) return false;
    let next: Room | null;
    if (typeof change === 'function') {
      const baseRoom =
        currentSaved === null
          ? preset('study_alcove', books, shelves)
          : currentSaved.books.length
            ? previewRoom(currentSaved, books).room
            : currentSaved;
      next = structuredClone(baseRoom);
      change(next);
    } else next = change;
    if (next && (!validateRoom(next) || new TextEncoder().encode(JSON.stringify(next)).length > ROOM_LIMIT)) {
      setError('Room limit reached. Reduce the number of items or shorten the text.');
      return false;
    }
    setError('');
    if (mode === 'preview') {
      if (!dragBase.current.active) dragBase.current = { active: true, value: currentSaved };
      savedRef.current = next;
      setSaved(next);
      return true;
    }
    const undoEntry = dragBase.current.active ? dragBase.current.value : currentSaved;
    const wasDrag = dragBase.current.active;
    dragBase.current = { active: false, value: null };
    if (wasDrag && undoEntry !== null && next !== null && JSON.stringify(undoEntry) === JSON.stringify(next)) {
      savedRef.current = undoEntry;
      setSaved(undoEntry);
      return true;
    }
    setPast((prev) => [...prev.slice(-79), undoEntry]);
    setFuture([]);
    queue(next);
    return true;
  }
  function rewind(redo = false) {
    if (dragBase.current.active) dragBase.current = { active: false, value: null };
    const stack = redo ? future : past;
    if (!stack.length || savedRef.current === undefined) return;
    const current = savedRef.current;
    const target = stack.at(-1)!;
    if (redo) {
      setPast((prev) => [...prev, current]);
      setFuture((prev) => prev.slice(0, -1));
    } else {
      setFuture((prev) => [...prev, current]);
      setPast((prev) => prev.slice(0, -1));
    }
    queue(target);
  }
  return {
    room,
    ready: saved !== undefined,
    commit,
    rewind,
    undo: !!past.length,
    redo: !!future.length,
    status,
    error,
    setError,
    retry
  };
}
