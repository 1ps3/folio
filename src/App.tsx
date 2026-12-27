import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Books,
  MagnifyingGlass,
  Newspaper,
  NotePencil,
  PlugsConnected,
  Plus,
  Barcode,
  SpeakerHigh,
  SpeakerSlash
} from '@phosphor-icons/react';
import { api } from './api';
import { AddBookModal } from './components/AddBookModal';
import { LibrarySlip } from './components/LibrarySlip';
import { EditBookSheet } from './components/EditBookSheet';
import { isActiveJob } from './components/DownloadBar';
import { requestKey } from './components/ResultActions';
import type { Desk } from './components/ResultActions';
import { ReaderSheet } from './components/ReaderSheet';
import { JournalView } from './views/JournalView';
import { LibraryView } from './views/LibraryView';
import { LedgerView } from './views/LedgerView';
import { DigView } from './views/DigView';
import { TbrView } from './views/TbrView';
import { AddView } from './views/AddView';
import type { AddFocusMode } from './views/AddView';
import { DirectoriesView } from './views/DirectoriesView';
import { isSameBook } from './duplicates';
import { useFoley } from './foley';
import { errorText, isOnKindle } from './format';
import { scrollBehavior } from './motion';
import { receiptRows, storeReceipt, storedReceipt } from './receipt';
import type { ReceiptEntry } from './receipt';
import { startOffline, useOffline } from './offline';
import { placeBeside } from './shelfOrder';
import type { DropTarget } from './shelfOrder';
import { VIEW_IDS } from './types';
import type {
  AppSettings,
  Book,
  DigSearchCache,
  DirectorySource,
  LibraryFilterState,
  QueueJob,
  Shelf,
  TbrItem,
  ViewId,
  WantedBook
} from './types';

interface ToastState {
  message: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

/** The view named in the address bar (#/library), so a reload or the back button keeps your place. */
function viewFromHash(): ViewId {
  const name = window.location.hash.replace(/^#\/?/, '');
  // The Add page took the place of the slip page; old bookmarks still lead somewhere.
  if (name === 'slip') return 'add';
  return (VIEW_IDS as readonly string[]).includes(name) ? (name as ViewId) : 'journal';
}

startOffline();

export const App: React.FC = () => {
  const [view, setView] = useState<ViewId>(viewFromHash);
  /** The title "Find this book" is looking for in Dig. */
  const [digQuery, setDigQuery] = useState('');
  /** Optional focus mode when jumping to Add a book (ISBN / Upload / CSV import). */
  const [addMode, setAddMode] = useState<{ mode: AddFocusMode; nonce: number }>({ mode: 'isbn', nonce: 0 });
  const [books, setBooks] = useState<Book[]>([]);
  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [directories, setDirectories] = useState<DirectorySource[]>([]);
  const [queue, setQueue] = useState<QueueJob[]>([]);
  const [tbr, setTbr] = useState<TbrItem[]>([]);
  /** The last search in Dig, repeated when someone comes back to it from the TBR list. */
  const lastSearch = useRef('');
  const [settings, setSettings] = useState<AppSettings>({
    kindleEmail: '',
    smtpHost: '',
    smtpPort: '587',
    smtpUser: '',
    smtpPass: '',
    smtpFrom: '',
    cwaIngestDir: '',
    autoSendKindle: 'false'
  });

  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [selectedShelfId, setSelectedShelfId] = useState<string>('all');
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [libraryFilters, setLibraryFilters] = useState<LibraryFilterState>({
    query: '',
    chosenFacet: null,
    statusFilter: 'all'
  });
  const [digCache, setDigCache] = useState<DigSearchCache | null>(null);
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [newShelfRoom, setNewShelfRoom] = useState('');
  const [creatingShelf, setCreatingShelf] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [receipt, setReceipt] = useState<ReceiptEntry[]>(storedReceipt);
  const [receiptOpen, setReceiptOpen] = useState(false);
  useEffect(() => storeReceipt(receipt), [receipt]);
  const { offline, returns } = useOffline();
  const { enabled: soundOn, toggle: toggleSound } = useFoley();

  const toastTimer = useRef<number | undefined>(undefined);
  const notify = useCallback((msg: string, action?: ToastState['action']) => {
    window.clearTimeout(toastTimer.current);
    setToast({ message: msg, action });
    // Longer messages (mostly errors) and undo toasts stay up long enough to act on.
    const minDuration = action ? 6000 : 3400;
    toastTimer.current = window.setTimeout(
      () => setToast(null),
      Math.min(9000, Math.max(minDuration, msg.length * 70))
    );
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  useEffect(() => {
    if (offline) setAddingShelf(false);
  }, [offline]);

  // A change made on this device is ahead of the server for a moment. A background
  // refresh that overlaps one would put the older list back, so it is dropped:
  // `changes` counts every such change, `unanswered` those the server has yet to confirm.
  const local = useRef({ changes: 0, unanswered: 0 });
  /** Shows a book list that a change on this device produced. */
  const commitBooks = useCallback((next: React.SetStateAction<Book[]>) => {
    local.current.changes += 1;
    setBooks(next);
  }, []);

  const refreshAll = useCallback(async () => {
    // Offline only the books and shelves are answered. The rest keeps the values it
    // has, and does not hold up the shelves while it waits for a silent server.
    const rest = Promise.allSettled([
      api.getDirectories().then(setDirectories),
      api.getQueue().then(setQueue),
      api.getTbr().then(setTbr),
      api.getSettings().then(setSettings)
    ]);
    const seen = local.current.changes;
    const [b, s] = await Promise.all([api.getBooks(), api.getShelves()]);
    // A change made here while the list was on its way is newer than the list.
    if (local.current.unanswered === 0 && local.current.changes === seen) setBooks(b);
    setShelves(s);
    setActiveBookId((cur) => cur || b[0]?.id || null);
    await rest;
  }, []);

  // First load, and again each time the server comes back. If it is not up yet, say so once and keep trying.
  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;
    let warned = false;
    const load = async () => {
      try {
        await refreshAll();
      } catch (err) {
        if (cancelled) return;
        if (!warned) notify(errorText(err, 'Could not reach the Folio server'));
        warned = true;
        retry = window.setTimeout(load, 5000);
      } finally {
        if (!cancelled) setInitialLoaded(true);
      }
    };
    load();
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, [refreshAll, notify, returns]);

  // The shelves change from other devices too. Coming back to this page (another
  // tab, a phone unlocked again, the installed app reopened) reads them again,
  // quietly: if that fails, the page keeps what it shows.
  useEffect(() => {
    // Out of reach there is nothing new to read, and the server's return starts a full load above.
    if (offline) return;
    let reading = false;
    const onReturn = async () => {
      if (document.visibilityState !== 'visible' || reading) return;
      reading = true;
      await refreshAll().catch(() => {});
      reading = false;
    };
    document.addEventListener('visibilitychange', onReturn);
    return () => document.removeEventListener('visibilitychange', onReturn);
  }, [refreshAll, offline]);

  useEffect(() => {
    const onHashChange = () => {
      const next = viewFromHash();
      if (next === 'dig') setDigQuery(lastSearch.current);
      setView(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Quiet `/` shortcut focuses the active view's primary search input when no dialog or input is active.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const hasOpenDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some(
        (el) => el.offsetParent !== null || el.getClientRects().length > 0
      );
      if (hasOpenDialog) return;
      const search = document.querySelector<HTMLInputElement>('[data-folio-search="true"]');
      if (!search || search.disabled) return;
      e.preventDefault();
      search.focus();
      search.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // While a download is running, refresh the ledger and the shelves. One request
  // at a time: the next is scheduled only after the previous has answered.
  const requests = useRef(0);
  const hasActiveJob = queue.some(isActiveJob);
  useEffect(() => {
    if (!hasActiveJob) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        // The ledger first, the shelves second: a job seen finished in the one has its book in the other.
        const asked = requests.current;
        const q = await api.getQueue();
        const seen = local.current.changes;
        const b = await api.getBooks();
        if (cancelled) return;
        const fresh = local.current.unanswered === 0 && local.current.changes === seen;
        if (fresh) setBooks(b);
        // Without a fresh list the ledger is not allowed to end the refreshing yet.
        // Nor may a ledger from before a new request, which would leave that request out.
        if (requests.current === asked && (fresh || q.some(isActiveJob))) setQueue(q);
      } catch {
        // The server may be restarting; try again on the next tick.
      }
      if (!cancelled) timer = window.setTimeout(tick, 800);
    };
    timer = window.setTimeout(tick, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasActiveJob]);

  // A book leaves the TBR list on the server once its file has arrived.
  const refreshTbr = useCallback(() => {
    api.getTbr().then(setTbr, () => {});
  }, []);
  const finishedJobs = queue.filter((job) => !isActiveJob(job)).map((job) => job.id).join(' ');
  useEffect(() => {
    if (finishedJobs) refreshTbr();
  }, [finishedJobs, refreshTbr]);

  // A shelf filter that points at a shelf which no longer exists falls back to everything.
  useEffect(() => {
    const isShelf = selectedShelfId !== 'all' && selectedShelfId !== 'kindle';
    if (isShelf && shelves.length > 0 && !shelves.some((s) => s.id === selectedShelfId)) {
      setSelectedShelfId('all');
    }
  }, [shelves, selectedShelfId]);

  const offlineLabel = books.length > 0 ? 'Offline · saved copy' : 'Offline';

  const activeBook = books.find((b) => b.id === activeBookId) || books[0] || null;
  const editingBook = (editingId && books.find((b) => b.id === editingId)) || null;
  const previewBook = (previewId && books.find((b) => b.id === previewId)) || null;
  const closeEdit = useCallback(() => setEditingId(null), []);
  const closePreview = useCallback(() => setPreviewId(null), []);

  /** What was asked for since the page was opened, mapped to its job id (null while the POST is in flight). */
  const [requested, setRequested] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const markRequested = (item: WantedBook, jobId: string | null | undefined) =>
    setRequested((prev) => {
      const next = new Map(prev);
      if (jobId === undefined) next.delete(requestKey(item));
      else next.set(requestKey(item), jobId);
      return next;
    });
  const pruneRequestedForBooks = (bookIds: ReadonlySet<string>) => {
    if (bookIds.size === 0) return;
    const staleJobIds = new Set(
      queueRef.current.filter((job) => job.book_id && bookIds.has(job.book_id)).map((job) => job.id)
    );
    if (staleJobIds.size === 0) return;
    setRequested((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [key, jobId] of prev) {
        if (jobId && staleJobIds.has(jobId)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const handleSendKindle = async (book: Book) => {
    setSendingId(book.id);
    try {
      const res = await api.sendToKindle(book.id);
      commitBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, kindle_status: 'sent' } : b)));
      notify(res.message);
    } catch (err) {
      notify(errorText(err, 'Kindle delivery failed'));
    } finally {
      setSendingId(null);
    }
  };

  /**
   * Does one thing to several books, one after the other, telling onStep which
   * one it is at. Resolves to the books it did not work for, and the first reason.
   */
  const forEachBook = async (list: Book[], onStep: (at: number) => void, act: (book: Book) => Promise<void>) => {
    const failed: Book[] = [];
    let reason = '';
    for (const [i, book] of list.entries()) {
      onStep(i + 1);
      try {
        await act(book);
      } catch (err) {
        failed.push(book);
        reason ||= `“${book.title}”: ${errorText(err, 'it did not work')}`;
      }
    }
    return { failed: failed.map((book) => book.id), reason };
  };
  const countOf = (n: number) => `${n} ${n === 1 ? 'book' : 'books'}`;

  // Each of these three resolves to the ids of the books it did not work for.
  const handleSendMany = async (list: Book[], onStep: (at: number) => void) => {
    const ready = list.filter((b) => b.epub_path);
    const without = list.length - ready.length;
    const { failed, reason } = await forEachBook(ready, onStep, async (book) => {
      await api.sendToKindle(book.id);
      commitBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, kindle_status: 'sent' } : b)));
    });
    const sent = ready.length - failed.length;
    notify(
      [
        sent > 0 && `Sent ${countOf(sent)} to your Kindle.`,
        failed.length > 0 && `${countOf(failed.length)} did not go. ${reason}`,
        without > 0 && `${countOf(without)} ${without === 1 ? 'has' : 'have'} no file yet.`
      ]
        .filter(Boolean)
        .join(' ')
    );
    return failed;
  };

  const handleMoveMany = async (list: Book[], shelfId: string, onStep: (at: number) => void) => {
    const moving = list.filter((b) => b.shelf_id !== shelfId);
    const { failed, reason } = await forEachBook(moving, onStep, async (book) => {
      await api.updateBook(book.id, { shelf_id: shelfId });
    });
    await api.getBooks().then(commitBooks, () => {});
    const name = shelves.find((s) => s.id === shelfId)?.name || 'that shelf';
    notify(
      failed.length > 0
        ? `${countOf(failed.length)} did not move. ${reason}`
        : moving.length === 0
          ? `Already on ${name}`
          : `Moved ${countOf(moving.length)} to ${name}`
    );
    return failed;
  };

  const handleRemoveMany = async (list: Book[], onStep: (at: number) => void) => {
    const { failed, reason } = await forEachBook(list, onStep, async (book) => {
      await api.deleteBook(book.id);
      commitBooks((prev) => prev.filter((b) => b.id !== book.id));
      pruneRequestedForBooks(new Set([book.id]));
    });
    await api.getBooks().then(commitBooks, () => {});
    notify(
      failed.length > 0
        ? `${countOf(failed.length)} could not be removed. ${reason}`
        : `Removed ${countOf(list.length)} from your shelves`
    );
    return failed;
  };

  /** Resolves to true once the note is saved. */
  const handleUpdateMarginalia = async (book: Book, note: string) => {
    try {
      const updated = await api.updateBook(book.id, { marginalia: note });
      commitBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
      notify('Saved marginalia note');
      return true;
    } catch (err) {
      notify(errorText(err, 'Could not save the note'));
      return false;
    }
  };

  /** Quick inline updates (reading status, lending) directly from Journal or Library. */
  const handleQuickUpdateBook = async (book: Book, patch: Partial<Book>) => {
    try {
      const updated = await api.updateBook(book.id, patch);
      commitBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
      if ('lent_to' in patch) {
        notify(patch.lent_to ? `Lent “${book.title}” to ${patch.lent_to}` : `Marked “${book.title}” returned`);
      } else if ('reading_status' in patch) {
        const label =
          patch.reading_status === 'reading'
            ? 'Currently reading'
            : patch.reading_status === 'finished'
              ? 'Finished'
              : 'Unread';
        notify(`“${book.title}” → ${label}`);
      }
    } catch (err) {
      notify(errorText(err, 'Could not update that book'));
    }
  };

  const handleMoveBookShelf = async (book: Book, shelfId: string) => {
    if (!shelfId || shelfId === book.shelf_id) return;
    try {
      const updated = await api.updateBook(book.id, { shelf_id: shelfId });
      // The books left behind close the gap, so take the whole list again.
      commitBooks(await api.getBooks());
      notify(`Moved “${book.title}” to ${updated.shelf_name || 'shelf'}`);
    } catch (err) {
      notify(errorText(err, 'Could not move that book'));
    }
  };

  const handleReorderBook = async (book: Book, delta: -1 | 1) => {
    const sameShelf = books
      .filter((b) => b.shelf_id === book.shelf_id)
      .sort((a, b) => a.slot_index - b.slot_index);
    const pos = sameShelf.findIndex((b) => b.id === book.id);
    const targetPos = pos + delta;
    if (pos < 0 || targetPos < 0 || targetPos >= sameShelf.length) return;
    try {
      await api.reorderBook(book.id, delta);
      commitBooks(await api.getBooks());
    } catch (err) {
      notify(errorText(err, 'Could not move that book'));
    }
  };

  // A dropped book stays where it was put while the server hears about it. Drops
  // are sent one at a time, in order, and the last one takes the server's list.
  const placing = useRef({ last: Promise.resolve(), pending: 0, failed: false, before: books, changes: 0 });
  const handlePlaceBook = (book: Book, target: DropTarget) => {
    const placement = placeBeside(books, book.id, target);
    if (!placement) return;
    const { shelf_id, shelf_name, slot_index } = placement.book;
    const drops = placing.current;
    if (drops.pending === 0) {
      drops.failed = false;
      drops.before = books;
    }
    drops.pending += 1;
    local.current.unanswered += 1;
    commitBooks(placement.books);
    drops.changes = local.current.changes;
    drops.last = drops.last.then(async () => {
      try {
        if (placement.changesShelf) {
          await api.updateBook(book.id, { shelf_id, slot_index });
          notify(`Moved “${book.title}” to ${shelf_name || 'shelf'}`);
        } else {
          await api.placeBook(book.id, slot_index);
        }
      } catch (err) {
        drops.failed = true;
        notify(errorText(err, 'Could not move that book'));
      }
      drops.pending -= 1;
      if (drops.pending === 0) {
        try {
          for (let tries = 0; tries < 3 && drops.pending === 0; tries++) {
            const seen = local.current.changes;
            const latest = await api.getBooks();
            if (drops.pending !== 0) break;
            if (local.current.changes === seen) {
              commitBooks(latest);
              break;
            }
          }
        } catch {
          // The server is out of reach. After a failed move, at least put the books back.
          if (drops.failed && drops.pending === 0 && local.current.changes === drops.changes) {
            commitBooks(drops.before);
          }
        }
      }
      local.current.unanswered -= 1;
    });
  };

  /** Resolves to true once the book is gone. */
  const handleDeleteBook = async (book: Book) => {
    try {
      await api.deleteBook(book.id);
    } catch (err) {
      notify(errorText(err, 'Could not remove that book'));
      return false;
    }
    pruneRequestedForBooks(new Set([book.id]));
    notify(`Removed “${book.title}” from your shelves`);
    try {
      commitBooks(await api.getBooks());
    } catch {
      // It is gone on the server; drop it here until the list can be taken again.
      commitBooks((prev) => prev.filter((b) => b.id !== book.id));
    }
    return true;
  };

  /** The edit sheet saved a change. The book may have changed shelf, so the whole list is taken again. */
  const handleBookChanged = async (updated: Book) => {
    commitBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    refreshTbr();
    try {
      commitBooks(await api.getBooks());
    } catch {
      // The change is saved; the list catches up on the next refresh.
    }
  };

  /** Resolves to true once the shelf exists. */
  const handleCreateShelf = async (name: string, room: string) => {
    try {
      const created = await api.createShelf({ name, room });
      setShelves((prev) => [...prev, created]);
      setSelectedShelfId(created.id);
      notify(`Created shelf “${created.name}”`);
      return true;
    } catch (err) {
      notify(errorText(err, 'Could not create that shelf'));
      return false;
    }
  };

  const handleDeleteShelf = async (shelf: Shelf) => {
    try {
      await api.deleteShelf(shelf.id);
      setShelves(await api.getShelves());
      setSelectedShelfId('all');
      notify(`Removed shelf “${shelf.name}”`);
    } catch (err) {
      notify(errorText(err, 'Could not remove that shelf'));
    }
  };

  /** Adds a line to the receipt. A new receipt comes up open; one that was folded away stays folded. */
  const addToReceipt = (entry: ReceiptEntry) => {
    if (receiptRows(receipt, queue, books).length === 0) setReceiptOpen(true);
    setReceipt((prev) => [
      // Trying a failed download again replaces its line.
      ...prev.filter(
        (e) =>
          e.id !== entry.id &&
          !(
            entry.item &&
            e.item?.downloadUrl === entry.item.downloadUrl &&
            queue.some((job) => job.id === e.id && job.status === 'failed')
          )
      ),
      entry
    ]);
  };

  /** Resolves to true once the request is in the queue. */
  const handleAcquire = async (item: WantedBook) => {
    markRequested(item, null);
    try {
      const job = await api.acquire(item);
      markRequested(item, job.id);
      // Asking twice for a download that is still running returns the same job.
      requests.current += 1;
      setQueue((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      if (/^(https?|local):/i.test(item.downloadUrl)) {
        addToReceipt({ id: job.id, bookId: job.book_id, title: job.title, author: job.author, item });
      } else {
        notify(`Adding “${item.title}” to your shelf`);
      }
      return true;
    } catch (err) {
      markRequested(item, undefined);
      notify(errorText(err, 'Could not start that request'));
      return false;
    }
  };

  /** A book was added by hand, by scanning, or by uploading its file. */
  const handleCreated = async (created: Book) => {
    setActiveBookId(created.id);
    refreshTbr();
    commitBooks((prev) =>
      prev.some((b) => b.id === created.id)
        ? prev.map((b) => (b.id === created.id ? created : b))
        : [...prev, created]
    );
    if (created.epub_path) {
      addToReceipt({ id: created.id, bookId: created.id, title: created.title, author: created.author });
    }
    // An upload that matched a book already on a shelf went to that book.
    if (created.filled_existing) notify(`Added the file to “${created.title}”, already on your shelf`);
    else if (!created.epub_path) notify(`Shelved “${created.title}”`);
    try {
      commitBooks(await api.getBooks());
    } catch {
      // The book is saved; the list catches up on the next refresh.
    }
  };

  const handleToggleTbr = async (item: WantedBook, saved: TbrItem | undefined) => {
    try {
      if (saved) {
        await api.removeFromTbr(saved.id);
        setTbr((prev) => prev.filter((entry) => entry.id !== saved.id));
        const { created_at: _createdAt, ...wanted } = saved;
        let clicked = false;
        notify(`Took “${saved.title}” off your TBR`, {
          label: 'Undo',
          onClick: () => {
            if (clicked) return;
            clicked = true;
            window.clearTimeout(toastTimer.current);
            setToast(null);
            void (async () => {
              try {
                const restored = await api.addToTbr(wanted);
                setTbr((prev) => [restored, ...prev.filter((other) => other.id !== restored.id)]);
                notify(`Restored “${restored.title}” to your TBR`);
              } catch (err) {
                notify(errorText(err, 'Could not restore to your TBR'));
                refreshTbr();
              }
            })();
          }
        });
      } else {
        const entry = await api.addToTbr(item);
        setTbr((prev) => [entry, ...prev.filter((other) => other.id !== entry.id)]);
        notify(`Saved “${entry.title}” to your TBR`);
      }
    } catch (err) {
      notify(errorText(err, 'Could not change your TBR'));
      refreshTbr();
    }
  };

  const jobFor = (book: Book) =>
    book.epub_path ? undefined : queue.find((job) => isActiveJob(job) && isSameBook(book, job));

  const desk: Desk = { books, queue, tbr, requested, offline, onAcquire: handleAcquire, onToggleTbr: handleToggleTbr };

  const rows = receiptRows(receipt, queue, books);

  const goToView = (v: ViewId, search?: string) => {
    if (v === 'dig') setDigQuery(search !== undefined ? search : lastSearch.current);
    if (v === 'add') setAddMode((prev) => ({ mode: 'isbn', nonce: prev.nonce }));
    if (viewFromHash() !== v) window.location.hash = `/${v}`;
    setView(v);
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const openAddMode = (mode: AddFocusMode) => {
    setAddMode((prev) => ({ mode, nonce: prev.nonce + 1 }));
    if (viewFromHash() !== 'add') window.location.hash = '/add';
    setView('add');
    if (mode !== 'csv') window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const handleOpenBookFromReceipt = useCallback((bookId: string) => {
    setActiveBookId(bookId);
    if (window.innerWidth < 768) setReceiptOpen(false);
    if (viewFromHash() !== 'journal') window.location.hash = '/journal';
    setView('journal');
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  }, []);

  const handleFindBook = (book: Book) => {
    setDigCache(null);
    goToView('dig', book.title);
  };

  const openDigTab = (v: 'dig' | 'tbr') => goToView(v, v === 'dig' ? lastSearch.current : '');

  const navItems: Array<{
    id: ViewId;
    label: string;
    mobileLabel: string;
    icon: React.ReactNode;
    badge?: number;
    desktopOnly?: boolean;
  }> = [
    { id: 'journal', label: 'Journal', mobileLabel: 'Journal', icon: <NotePencil size={16} /> },
    { id: 'library', label: 'Library', mobileLabel: 'Shelves', icon: <Books size={16} />, badge: books.length },
    {
      id: 'ledger',
      label: 'Ledger',
      mobileLabel: 'Ledger',
      icon: <Newspaper size={16} />,
      badge: books.filter((b) => b.reading_status === 'finished').length || undefined,
      desktopOnly: true
    },
    { id: 'dig', label: 'Dig next', mobileLabel: 'Dig', icon: <MagnifyingGlass size={16} /> },
    { id: 'add', label: 'Add a book', mobileLabel: 'Add', icon: <Barcode size={16} /> },
    {
      id: 'directories',
      label: 'Directories',
      mobileLabel: 'Sources',
      icon: <PlugsConnected size={16} />,
      badge: directories.filter((d) => d.enabled).length
    }
  ];

  const wideMain = view === 'library' || view === 'dig' || view === 'tbr';

  return (
    <div className="min-h-screen bg-[#171614] text-[#f4f1ea]">
      <div id="folio-app-shell">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80] focus:px-3.5 focus:py-2 focus:rounded-lg focus:bg-[#f3efe8] focus:text-[#171614] focus:font-mono-editorial focus:text-[11px] focus:uppercase focus:tracking-[0.08em] focus:shadow-2xl focus:border focus:border-[#171614]/20"
        >
          Skip to main content
        </a>

        {/* Mobile Sticky Header (below 768px) */}
        <header className="md:hidden sticky top-0 z-40 flex items-center justify-between px-4 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] pb-3 bg-[#171614]/90 backdrop-blur-md border-b border-[#f4f1ea]/10">
          <button
            type="button"
            onClick={() => goToView('journal')}
            aria-label="Folio — go to Journal"
            className="flex items-center gap-2 min-h-[44px] -my-2 bg-transparent border-0 p-0 font-semibold text-[15px] tracking-[-0.025em] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors"
          >
            <span className="w-5 h-5 rounded-[4px] bg-[#f4f1ea] text-[#12110f] grid place-items-center">
              <BookOpen size={12} weight="bold" />
            </span>
            folio
          </button>

          <div className="flex items-center gap-0.5 -mr-2">
            {offline && (
              <span className="font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#968f84] whitespace-nowrap mr-1.5">
                {offlineLabel}
              </span>
            )}
            <button
              type="button"
              onClick={() => goToView('ledger')}
              aria-current={view === 'ledger' ? 'page' : undefined}
              aria-label="Reading Ledger"
              title="Reading Ledger"
              className={`w-11 h-11 grid place-items-center rounded-md border-0 cursor-pointer transition-colors ${
                view === 'ledger'
                  ? 'bg-[#1e1d1b] text-[#e2729b]'
                  : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              <Newspaper size={18} weight={view === 'ledger' ? 'fill' : 'regular'} />
            </button>
            <button
              type="button"
              onClick={toggleSound}
              aria-pressed={soundOn}
              aria-label={soundOn ? 'Mute bookshop sounds' : 'Unmute bookshop sounds'}
              title={soundOn ? 'Sound on' : 'Sound muted'}
              className={`w-11 h-11 grid place-items-center rounded-md bg-transparent border-0 cursor-pointer transition-colors ${
                soundOn ? 'text-[#968f84] hover:text-[#f4f1ea]' : 'text-[#8c8579] hover:text-[#c9c4ba]'
              }`}
            >
              {soundOn ? <SpeakerHigh size={17} /> : <SpeakerSlash size={17} />}
            </button>
          </div>
        </header>

        <div className="grid grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)] min-h-screen">
          {/* Tablet / Desktop Quiet Left Rail */}
          <aside className="hidden md:flex flex-col justify-between bg-[#12110f] border-r border-[#f4f1ea]/10 px-3.5 pt-5 pb-4 sticky top-0 self-start h-dvh overflow-y-auto">
            <div>
              <div className="flex items-center justify-between px-2 pb-5">
                <button
                  type="button"
                  onClick={() => goToView('journal')}
                  aria-label="Folio — go to Journal"
                  className="flex items-center gap-2 bg-transparent border-0 p-0 font-semibold text-[15px] tracking-[-0.025em] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors"
                >
                  <span className="w-5 h-5 rounded-[4px] bg-[#f4f1ea] text-[#12110f] grid place-items-center">
                    <BookOpen size={12} weight="bold" />
                  </span>
                  folio
                </button>
                <button
                  type="button"
                  onClick={toggleSound}
                  aria-pressed={soundOn}
                  aria-label={soundOn ? 'Mute bookshop sounds' : 'Unmute bookshop sounds'}
                  title={soundOn ? 'Bookshop sounds on' : 'Bookshop sounds muted'}
                  className={`w-7 h-7 grid place-items-center rounded-md bg-transparent hover:bg-[#1e1d1b] border-0 cursor-pointer transition-colors ${
                    soundOn ? 'text-[#968f84] hover:text-[#f4f1ea]' : 'text-[#8c8579] hover:text-[#c9c4ba]'
                  }`}
                >
                  {soundOn ? <SpeakerHigh size={14} /> : <SpeakerSlash size={14} />}
                </button>
              </div>

              <nav aria-label="Primary navigation" className="flex flex-col gap-0.5">
                {navItems.map((item) => {
                  const active = view === item.id || (view === 'tbr' && item.id === 'dig');
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => goToView(item.id)}
                      aria-current={active ? 'page' : undefined}
                      className={`flex items-center gap-2.5 px-2.5 py-2 rounded-[7px] text-[13px] border-0 cursor-pointer text-left transition-colors ${
                        active
                          ? 'bg-[#1e1d1b] text-[#f4f1ea] font-medium'
                          : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea] hover:bg-[#f4f1ea]/[0.04]'
                      }`}
                    >
                      <span className={active ? 'text-[#e2729b]' : 'opacity-75'}>{item.icon}</span>
                      <span>{item.label}</span>
                      {item.badge !== undefined && (
                        <span className="ml-auto font-mono-editorial text-[11px] tabular-nums text-[#8c8579]">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>

              <div className="h-px bg-[#f4f1ea]/10 my-4 mx-1.5" />
              <div className="flex items-center justify-between px-2.5 pb-1.5">
                <div className="font-mono-editorial text-[10.5px] tracking-[0.12em] text-[#8c8579] uppercase">
                  Home Shelves
                </div>
                <button
                  type="button"
                  disabled={offline}
                  onClick={() => setAddingShelf((v) => !v)}
                  aria-expanded={addingShelf}
                  aria-label="New shelf"
                  title={offline ? 'Connect to the server to create a shelf' : 'Create a new shelf'}
                  className="inline-flex items-center gap-0.5 bg-transparent border-0 px-1 py-0.5 rounded font-mono-editorial text-[10px] tracking-[0.04em] text-[#968f84] hover:text-[#e2729b] disabled:opacity-40 disabled:cursor-default cursor-pointer transition-colors"
                >
                  <Plus size={11} /> New shelf
                </button>
              </div>

              {addingShelf && !offline && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const cleanName = newShelfName.trim();
                    if (!cleanName || creatingShelf) return;
                    setCreatingShelf(true);
                    const ok = await handleCreateShelf(cleanName, newShelfRoom.trim() || 'Home');
                    setCreatingShelf(false);
                    if (ok) {
                      setNewShelfName('');
                      setNewShelfRoom('');
                      setAddingShelf(false);
                      goToView('library');
                    }
                  }}
                  className="mx-1 mb-2 p-2 rounded-lg bg-[#171614] border border-[#f4f1ea]/12 flex flex-col gap-1.5"
                >
                  <input
                    type="text"
                    value={newShelfName}
                    onChange={(e) => setNewShelfName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setAddingShelf(false);
                        setNewShelfName('');
                        setNewShelfRoom('');
                      }
                    }}
                    placeholder="Shelf name"
                    aria-label="New shelf name"
                    maxLength={60}
                    autoFocus
                    required
                    className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded px-2 py-1 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                  />
                  <input
                    type="text"
                    value={newShelfRoom}
                    onChange={(e) => setNewShelfRoom(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setAddingShelf(false);
                        setNewShelfName('');
                        setNewShelfRoom('');
                      }
                    }}
                    placeholder="Room (optional)"
                    aria-label="Room name"
                    maxLength={40}
                    className="w-full bg-[#12110f] border border-[#f4f1ea]/15 rounded px-2 py-1 text-[11.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                  />
                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setAddingShelf(false);
                        setNewShelfName('');
                        setNewShelfRoom('');
                      }}
                      className="bg-transparent border-0 px-2 py-1 font-mono-editorial text-[10px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={creatingShelf || !newShelfName.trim()}
                      className="bg-[#a8385f] hover:bg-[#b63b66] disabled:opacity-45 border-0 rounded px-2.5 py-1 font-mono-editorial text-[10px] text-[#f4f1ea] cursor-pointer"
                    >
                      {creatingShelf ? 'Adding…' : 'Create'}
                    </button>
                  </div>
                </form>
              )}

              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedShelfId('all');
                    goToView('library');
                  }}
                  aria-current={view === 'library' && selectedShelfId === 'all' ? 'true' : undefined}
                  className={`flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                    view === 'library' && selectedShelfId === 'all'
                      ? 'bg-[#1e1d1b] text-[#f4f1ea]'
                      : 'bg-transparent text-[#c9c4ba] hover:bg-[#1e1d1b]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 truncate">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#968f84]" />
                    All books
                  </span>
                  <span className="font-mono-editorial text-[11px] tabular-nums text-[#8c8579]">{books.length}</span>
                </button>

                {shelves.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setSelectedShelfId(s.id);
                      goToView('library');
                    }}
                    aria-current={view === 'library' && selectedShelfId === s.id ? 'true' : undefined}
                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                      view === 'library' && selectedShelfId === s.id
                        ? 'bg-[#1e1d1b] text-[#f4f1ea]'
                        : 'bg-transparent text-[#c9c4ba] hover:bg-[#1e1d1b]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 truncate">
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: s.color }} />
                      <span className="truncate">{s.name}</span>
                    </span>
                    <span className="font-mono-editorial text-[11px] tabular-nums text-[#8c8579]">
                      {books.filter((b) => b.shelf_id === s.id).length}
                    </span>
                  </button>
                ))}

                <button
                  type="button"
                  onClick={() => {
                    setSelectedShelfId('kindle');
                    goToView('library');
                  }}
                  aria-current={view === 'library' && selectedShelfId === 'kindle' ? 'true' : undefined}
                  className={`flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                    view === 'library' && selectedShelfId === 'kindle'
                      ? 'bg-[#1e1d1b] text-[#f4f1ea]'
                      : 'bg-transparent text-[#c9c4ba] hover:bg-[#1e1d1b]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#86efac]" />
                    On Kindle
                  </span>
                  <span className="font-mono-editorial text-[11px] tabular-nums text-[#8c8579]">
                    {books.filter(isOnKindle).length}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => goToView('tbr')}
                  aria-current={view === 'tbr' ? 'true' : undefined}
                  className={`flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                    view === 'tbr' ? 'bg-[#1e1d1b] text-[#f4f1ea]' : 'bg-transparent text-[#c9c4ba] hover:bg-[#1e1d1b]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#c9c4ba]" />
                    TBR
                  </span>
                  <span className="font-mono-editorial text-[11px] tabular-nums text-[#8c8579]">{tbr.length}</span>
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2.5 p-2.5 rounded-lg bg-[#f4f1ea]/[0.03] border border-[#f4f1ea]/10">
              <div className="w-6 h-6 rounded-full bg-gradient-to-br from-[#3a312c] to-[#1e1a18] border border-[#f4f1ea]/15 grid place-items-center font-serif-editorial italic text-[12px]">
                F
              </div>
              <div className="min-w-0">
                <div className="text-[12px] font-medium truncate">Home Server</div>
                <div className="font-mono-editorial text-[10px] text-[#8c8579] flex items-center gap-1.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${offline ? 'bg-[#8c8579]' : 'bg-[#86efac]'}`} />
                  {offline ? (
                    <span className="whitespace-nowrap tracking-[-0.02em]">{offlineLabel}</span>
                  ) : (
                    `${directories.filter((d) => d.enabled).length} sources live`
                  )}
                </div>
              </div>
            </div>
          </aside>

          {/* Main Content Canvas */}
          <main
            id="main-content"
            tabIndex={-1}
            className={`min-w-0 w-full ${
              wideMain ? 'max-w-[960px] xl:max-w-[1180px]' : 'max-w-[960px]'
            } mx-auto px-4 sm:px-8 pt-4 sm:pt-6 focus:outline-none ${rows.length > 0 ? 'pb-40 md:pb-28' : 'pb-24 md:pb-12'}`}
          >
            {offline && (
              <div
                role="status"
                className="mb-4 px-3.5 py-2.5 rounded-lg bg-[#1e1d1b] border border-[#f4f1ea]/12 flex items-center justify-between gap-2 flex-wrap"
              >
                <span className="font-mono-editorial text-[10.5px] uppercase tracking-[0.1em] text-[#e2729b]">
                  {offlineLabel}
                </span>
                <span className="text-[12.5px] text-[#c9c4ba]">
                  Browsing your saved shelves. Server actions will resume once Folio reconnects.
                </span>
              </div>
            )}

            {view === 'journal' && (
              <JournalView
                books={books}
                activeBook={activeBook}
                initialLoaded={initialLoaded}
                offline={offline}
                onSelectBook={(b) => setActiveBookId(b.id)}
                onSendKindle={handleSendKindle}
                onFindBook={handleFindBook}
                onUpdateMarginalia={handleUpdateMarginalia}
                onQuickUpdateBook={handleQuickUpdateBook}
                onOpenLedger={() => goToView('ledger')}
                onOpenAdd={() => goToView('add')}
                jobFor={jobFor}
                onEditBook={(b) => setEditingId(b.id)}
                onPreviewBook={(b) => setPreviewId(b.id)}
                sendingId={sendingId}
              />
            )}

            {view === 'library' && (
              <LibraryView
                books={books}
                shelves={shelves}
                activeBook={activeBook}
                selectedShelfId={selectedShelfId}
                initialLoaded={initialLoaded}
                offline={offline}
                filters={libraryFilters}
                onFiltersChange={setLibraryFilters}
                onSelectShelf={setSelectedShelfId}
                onSelectBook={(b) => setActiveBookId(b.id)}
                onOpenJournalWith={(b) => {
                  setActiveBookId(b.id);
                  goToView('journal');
                }}
                onSendKindle={handleSendKindle}
                onFindBook={handleFindBook}
                onMoveBookShelf={handleMoveBookShelf}
                onReorderBook={handleReorderBook}
                onPlaceBook={handlePlaceBook}
                onDeleteBook={handleDeleteBook}
                onEditBook={(b) => setEditingId(b.id)}
                onQuickUpdateBook={handleQuickUpdateBook}
                onPreviewBook={(b) => setPreviewId(b.id)}
                jobFor={jobFor}
                onSendMany={handleSendMany}
                onMoveMany={handleMoveMany}
                onRemoveMany={handleRemoveMany}
                onCreateShelf={handleCreateShelf}
                onDeleteShelf={handleDeleteShelf}
                onOpenDig={() => goToView('dig')}
                onOpenAddUpload={() => openAddMode('upload')}
                onOpenAddCsv={() => openAddMode('csv')}
                sendingId={sendingId}
              />
            )}

            {view === 'ledger' && (
              <LedgerView
                books={books}
                onOpenBook={(b) => {
                  setActiveBookId(b.id);
                  goToView('journal');
                }}
                onBackToJournal={() => goToView('journal')}
                onNotify={notify}
              />
            )}

            {view === 'dig' && (
              <DigView
                // Looking for another title starts over, also from inside this view.
                key={digQuery}
                initialQuery={digQuery}
                offline={offline}
                cachedSearch={digCache}
                onCacheSearch={setDigCache}
                onSearched={(q) => {
                  lastSearch.current = q;
                }}
                onOpenTab={openDigTab}
                desk={desk}
                directories={directories}
                onOpenDirectories={() => goToView('directories')}
                onOpenScanner={() => setAddOpen(true)}
              />
            )}

            {view === 'tbr' && (
              <TbrView
                desk={desk}
                offline={offline}
                onOpenTab={openDigTab}
                onFind={(item) => {
                  setDigCache(null);
                  goToView('dig', item.title);
                }}
                onRemove={(item) => handleToggleTbr(item, item)}
              />
            )}

            {view === 'add' && (
              <AddView
                key={addMode.nonce}
                books={books}
                shelves={shelves}
                initialMode={addMode.mode}
                offline={offline}
                onCreated={handleCreated}
                onImported={refreshAll}
                onEditBook={(b) => setEditingId(b.id)}
                onNotify={notify}
              />
            )}

            {view === 'directories' && (
              <DirectoriesView
                directories={directories}
                settings={settings}
                offline={offline}
                onRefreshDirectories={async () => setDirectories(await api.getDirectories())}
                onSaveSettings={async (patch) => setSettings(await api.saveSettings(patch))}
                onNotify={notify}
              />
            )}
          </main>
        </div>

        {/* Mobile Fixed Bottom Navigation (below 768px) */}
        <nav
          aria-label="Primary navigation"
          className="md:hidden fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 bg-[#12110f]/95 backdrop-blur-md border-t border-[#f4f1ea]/10 pt-1 pb-[calc(6px+env(safe-area-inset-bottom,0px))] px-1"
        >
          {navItems
            .filter((item) => !item.desktopOnly)
            .map((item) => {
              const active = view === item.id || (view === 'tbr' && item.id === 'dig');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => goToView(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`min-h-[44px] bg-transparent border-0 flex flex-col items-center justify-center gap-1 font-mono-editorial text-[10px] tracking-[0.03em] cursor-pointer ${
                    active ? 'text-[#f4f1ea]' : 'text-[#8c8579]'
                  }`}
                >
                  <span className={active ? 'text-[#e2729b]' : ''}>{item.icon}</span>
                  <span>{item.mobileLabel}</span>
                </button>
              );
            })}
        </nav>
      </div>

      {/* The add form over Dig */}
      <AddBookModal
        open={addOpen}
        books={books}
        shelves={shelves}
        offline={offline}
        onClose={() => setAddOpen(false)}
        onCreated={handleCreated}
        onNotify={notify}
      />

      <LibrarySlip
        rows={rows}
        open={receiptOpen}
        offline={offline}
        onOpen={setReceiptOpen}
        onSend={handleSendMany}
        onRetry={({ entry }) => entry.item && handleAcquire(entry.item)}
        onDone={(done) => setReceipt((prev) => prev.filter((e) => !done.some((row) => row.entry.id === e.id)))}
        onOpenBook={handleOpenBookFromReceipt}
      />

      {/* Edit sheet for one book, and the reader that can lie on top of it */}
      {editingBook && (
        <EditBookSheet
          key={editingBook.id}
          book={editingBook}
          books={books}
          shelves={shelves}
          offline={offline}
          onClose={closeEdit}
          onChanged={handleBookChanged}
          onDelete={handleDeleteBook}
          onPreview={(b) => setPreviewId(b.id)}
          onNotify={notify}
        />
      )}
      {previewBook && (
        <ReaderSheet
          key={previewBook.id}
          book={previewBook}
          offline={offline}
          onQuickUpdateBook={handleQuickUpdateBook}
          onClose={closePreview}
        />
      )}

      {/* Quiet Editorial Toast. Plain toasts never take a tap; undo toasts allow clicking their action. */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`${
            toast.action ? 'pointer-events-auto' : 'pointer-events-none'
          } fixed top-[calc(60px+env(safe-area-inset-top,0px))] md:top-5 inset-x-4 mx-auto w-fit z-[70] max-w-[380px] bg-[#f3efe8] text-[#171614] px-3.5 py-2.5 rounded-lg shadow-2xl font-mono-editorial text-[11px] border border-[#171614]/15 flex items-center gap-3`}
        >
          <span>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              onClick={toast.action.onClick}
              className="shrink-0 bg-transparent border-0 p-0 font-mono-editorial text-[11px] font-semibold uppercase tracking-[0.06em] text-[#a8385f] hover:text-[#171614] underline underline-offset-2 cursor-pointer transition-colors"
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
