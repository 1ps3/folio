import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { previewRoom } from '../../lib/roomExchange';
import { preset } from '../../lib/roomPresets';
import { parseRoom, ROOM_LIMIT, validateRoom } from '../../lib/roomValidator.mjs';
import type { Room } from '../../lib/roomSchema';
import type { Book, Shelf } from '../../types';

const cacheKey = 'folio.room.v2';
// One storage write commits both the draft and its retry flag, even on quota errors.
interface Snapshot {
  value: Room | null;
  pending: boolean;
}
let memory: Snapshot | undefined;
let writes = Promise.resolve();
type Change = Room | ((draft: Room) => void);

function cached(): Snapshot {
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
  const [status, setStatus] = useState('Opening room…');
  const [error, setError] = useState('');
  const [past, setPast] = useState<(Room | null)[]>([]);
  const [future, setFuture] = useState<(Room | null)[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef<Room | null | undefined>(undefined);
  const version = useRef(0);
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

  useEffect(() => {
    let live = true;
    const revision = version.current;
    async function load() {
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
        const local = cached();
        setSaved(local.value);
        latest.current = local.pending ? local.value : undefined;
        setStatus('Local only · Retry');
      }
    }
    void load();
    window.addEventListener('online', retry);
    window.addEventListener('pagehide', flush);
    return () => {
      live = false;
      window.removeEventListener('online', retry);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [attempt]);

  function commit(change: Change | null) {
    if (saved === undefined) return;
    let next: Room | null;
    if (typeof change === 'function') {
      next = structuredClone(room);
      change(next);
    } else next = change;
    if (next && (!validateRoom(next) || new TextEncoder().encode(JSON.stringify(next)).length > ROOM_LIMIT)) {
      setError('Room limit reached. Reduce the number of items or shorten the text.');
      return;
    }
    setError('');
    setPast([...past.slice(-79), saved]);
    setFuture([]);
    queue(next);
  }
  function rewind(redo = false) {
    const stack = redo ? future : past;
    if (!stack.length || saved === undefined) return;
    if (redo) {
      setPast([...past, saved]);
      setFuture(stack.slice(0, -1));
    } else {
      setFuture([...future, saved]);
      setPast(stack.slice(0, -1));
    }
    queue(stack.at(-1)!);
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
