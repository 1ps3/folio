import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Books,
  MagnifyingGlass,
  NotePencil,
  PlugsConnected,
  Plus,
  Receipt
} from '@phosphor-icons/react';
import { api } from './api';
import { AddBookModal } from './components/AddBookModal';
import { EditBookSheet } from './components/EditBookSheet';
import { PreviewSheet } from './components/PreviewSheet';
import { JournalView } from './views/JournalView';
import { LibraryView } from './views/LibraryView';
import { DigView } from './views/DigView';
import { SlipView } from './views/SlipView';
import { DirectoriesView } from './views/DirectoriesView';
import { errorText } from './format';
import { startOffline, useOffline } from './offline';
import { placeBeside } from './shelfOrder';
import type { DropTarget } from './shelfOrder';
import { VIEW_IDS } from './types';
import type {
  AppSettings,
  Book,
  DirectorySource,
  QueueJob,
  SearchResult,
  Shelf,
  ViewId
} from './types';

/** The view named in the address bar (#/library), so a reload or the back button keeps your place. */
function viewFromHash(): ViewId {
  const name = window.location.hash.replace(/^#\/?/, '');
  return (VIEW_IDS as readonly string[]).includes(name) ? (name as ViewId) : 'journal';
}

startOffline();

const isActiveJob = (job: QueueJob) =>
  job.status === 'queued' || job.status === 'downloading' || job.status === 'processing';

export const App: React.FC = () => {
  const [view, setView] = useState<ViewId>(viewFromHash);
  const [books, setBooks] = useState<Book[]>([]);
  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [directories, setDirectories] = useState<DirectorySource[]>([]);
  const [queue, setQueue] = useState<QueueJob[]>([]);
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
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const { offline, returns } = useOffline();

  const toastTimer = useRef<number | undefined>(undefined);
  const notify = useCallback((msg: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(msg);
    // Longer messages (mostly errors) stay up long enough to be read.
    toastTimer.current = window.setTimeout(() => setToast(null), Math.min(9000, Math.max(3400, msg.length * 70)));
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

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
    const onHashChange = () => setView(viewFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // While a download is running, refresh the ledger and the shelves. One request
  // at a time: the next is scheduled only after the previous has answered.
  const hasActiveJob = queue.some(isActiveJob);
  useEffect(() => {
    if (!hasActiveJob) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        // The ledger first, the shelves second: a job seen finished in the one has its book in the other.
        const q = await api.getQueue();
        const seen = local.current.changes;
        const b = await api.getBooks();
        if (cancelled) return;
        const fresh = local.current.unanswered === 0 && local.current.changes === seen;
        if (fresh) setBooks(b);
        // Without a fresh list the ledger is not allowed to end the refreshing yet.
        if (fresh || q.some(isActiveJob)) setQueue(q);
      } catch {
        // The server may be restarting; try again on the next tick.
      }
      if (!cancelled) timer = window.setTimeout(tick, 1800);
    };
    timer = window.setTimeout(tick, 1800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasActiveJob]);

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

  // The slider moves the number at once; the server hears about it when the dragging pauses.
  const progressTimers = useRef(new Map<string, number>());
  const handleUpdateProgress = (book: Book, progress: number) => {
    commitBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, reading_progress: progress } : b)));
    const timers = progressTimers.current;
    const waiting = timers.get(book.id);
    if (waiting === undefined) local.current.unanswered += 1;
    else window.clearTimeout(waiting);
    timers.set(
      book.id,
      window.setTimeout(() => {
        timers.delete(book.id);
        api
          .updateBook(book.id, { reading_progress: progress })
          .catch((err) => notify(errorText(err, 'Could not save reading progress')))
          .finally(() => {
            local.current.unanswered -= 1;
            local.current.changes += 1;
          });
      }, 350)
    );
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
  const placing = useRef({ last: Promise.resolve(), pending: 0, failed: false, before: books });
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
          const latest = await api.getBooks();
          if (drops.pending === 0) commitBooks(latest);
        } catch {
          // The server is out of reach. After a failed move, at least put the books back.
          if (drops.failed && drops.pending === 0) commitBooks(drops.before);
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

  /** Resolves to true once the request is in the queue. */
  const handleAcquire = async (item: SearchResult) => {
    try {
      const job = await api.acquire(item);
      // Asking twice for a download that is still running returns the same job.
      setQueue((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      notify(
        /^(https?|local):/i.test(item.downloadUrl)
          ? `Fetching “${item.title}” from ${item.sourceName}`
          : `Adding “${item.title}” to your shelf`
      );
      return true;
    } catch (err) {
      notify(errorText(err, 'Could not start that request'));
      return false;
    }
  };

  const goToView = (v: ViewId) => {
    if (viewFromHash() !== v) window.location.hash = `/${v}`;
    setView(v);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const navItems: Array<{ id: ViewId; label: string; mobileLabel: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'journal', label: 'Journal', mobileLabel: 'Journal', icon: <NotePencil size={16} /> },
    { id: 'library', label: 'Library', mobileLabel: 'Shelves', icon: <Books size={16} />, badge: books.length },
    { id: 'dig', label: 'Dig next', mobileLabel: 'Dig', icon: <MagnifyingGlass size={16} /> },
    { id: 'slip', label: 'Shelf slip', mobileLabel: 'Slip', icon: <Receipt size={16} /> },
    {
      id: 'directories',
      label: 'Directories',
      mobileLabel: 'Sources',
      icon: <PlugsConnected size={16} />,
      badge: directories.filter((d) => d.enabled).length
    }
  ];

  return (
    <div className="min-h-screen bg-[#171614] text-[#f4f1ea]">
      {/* Mobile Sticky Header (below 768px) */}
      <header className="md:hidden sticky top-0 z-40 flex items-center justify-between px-4 py-3 bg-[#171614]/90 backdrop-blur-md border-b border-[#f4f1ea]/10">
        <div className="flex items-center gap-2 font-semibold text-[15px] tracking-[-0.025em]">
          <span className="w-5 h-5 rounded-[4px] bg-[#f4f1ea] text-[#12110f] grid place-items-center">
            <BookOpen size={12} weight="bold" />
          </span>
          folio
        </div>

        <div className="flex items-center gap-2">
          {offline && (
            <span className="font-mono-editorial text-[9px] uppercase tracking-[0.08em] text-[#8f887d] whitespace-nowrap">
              {offlineLabel}
            </span>
          )}
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="inline-flex items-center gap-1 bg-[#1e1d1b] border border-[#f4f1ea]/15 rounded-lg px-2.5 py-1.5 font-mono-editorial text-[10px] text-[#f4f1ea] cursor-pointer"
          >
            <Plus size={12} /> Add
          </button>
        </div>
      </header>

      <div className="grid grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)] min-h-screen">
        {/* Tablet / Desktop Quiet Left Rail */}
        <aside className="hidden md:flex flex-col justify-between bg-[#12110f] border-r border-[#f4f1ea]/10 px-3.5 pt-5 pb-4 sticky top-0 h-screen overflow-y-auto">
          <div>
            <div className="flex items-center justify-between px-2 pb-5">
              <div className="flex items-center gap-2 font-semibold text-[15px] tracking-[-0.025em]">
                <span className="w-5 h-5 rounded-[4px] bg-[#f4f1ea] text-[#12110f] grid place-items-center">
                  <BookOpen size={12} weight="bold" />
                </span>
                folio
              </div>
              <button
                type="button"
                onClick={() => setAddOpen(true)}
                title="Add book by ISBN or upload EPUB"
                aria-label="Add book by ISBN or upload EPUB"
                className="w-6 h-6 rounded-md bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 text-[#c9c4ba] grid place-items-center cursor-pointer"
              >
                <Plus size={13} />
              </button>
            </div>

            <nav aria-label="Primary navigation" className="flex flex-col gap-0.5">
              {navItems.map((item) => {
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => goToView(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex items-center gap-2.5 px-2.5 py-2 rounded-[7px] text-[13px] border-0 cursor-pointer text-left transition-colors ${
                      active
                        ? 'bg-[#1e1d1b] text-[#f4f1ea] font-medium'
                        : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea] hover:bg-[#f4f1ea]/[0.04]'
                    }`}
                  >
                    <span className={active ? 'text-[#e2729b]' : 'opacity-75'}>{item.icon}</span>
                    <span>{item.label}</span>
                    {item.badge !== undefined && (
                      <span className="ml-auto font-mono-editorial text-[10px] text-[#6f6a62]">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            <div className="h-px bg-[#f4f1ea]/10 my-4 mx-1.5" />
            <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] text-[#6f6a62] uppercase px-2.5 pb-1.5">
              Home Shelves
            </div>

            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setSelectedShelfId('all');
                  goToView('library');
                }}
                className={`flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
                  view === 'library' && selectedShelfId === 'all'
                    ? 'bg-[#1e1d1b] text-[#f4f1ea]'
                    : 'bg-transparent text-[#c9c4ba] hover:bg-[#1e1d1b]'
                }`}
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#8f887d]" />
                  All books
                </span>
                <span className="font-mono-editorial text-[10px] text-[#6f6a62]">{books.length}</span>
              </button>

              {shelves.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setSelectedShelfId(s.id);
                    goToView('library');
                  }}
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
                  <span className="font-mono-editorial text-[10px] text-[#6f6a62]">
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
                <span className="font-mono-editorial text-[10px] text-[#6f6a62]">
                  {books.filter((b) => b.kindle_status === 'sent').length}
                </span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2.5 p-2.5 rounded-lg bg-[#f4f1ea]/[0.03] border border-[#f4f1ea]/10">
            <div className="w-6 h-6 rounded-full bg-gradient-to-br from-[#3a312c] to-[#1e1a18] border border-[#f4f1ea]/15 grid place-items-center font-serif-editorial italic text-[12px]">
              F
            </div>
            <div className="min-w-0">
              <div className="text-[12px] font-medium truncate">Home Server</div>
              <div className="font-mono-editorial text-[9px] text-[#6f6a62] flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${offline ? 'bg-[#6f6a62]' : 'bg-[#86efac]'}`} />
                {offline ? <span className="whitespace-nowrap tracking-[-0.02em]">{offlineLabel}</span> : `${directories.filter((d) => d.enabled).length} sources live`}
              </div>
            </div>
          </div>
        </aside>

        {/* Main Content Canvas */}
        <main className="min-w-0 w-full max-w-[960px] mx-auto px-4 sm:px-8 pt-4 sm:pt-6 pb-24 md:pb-12">
          {view === 'journal' && (
            <JournalView
              books={books}
              activeBook={activeBook}
              onSelectBook={(b) => setActiveBookId(b.id)}
              onSendKindle={handleSendKindle}
              onUpdateMarginalia={handleUpdateMarginalia}
              onOpenSlip={() => goToView('slip')}
              onOpenAdd={() => setAddOpen(true)}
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
              onSelectShelf={setSelectedShelfId}
              onSelectBook={(b) => setActiveBookId(b.id)}
              onOpenJournalWith={(b) => {
                setActiveBookId(b.id);
                goToView('journal');
              }}
              onOpenSlip={() => goToView('slip')}
              onSendKindle={handleSendKindle}
              onMoveBookShelf={handleMoveBookShelf}
              onReorderBook={handleReorderBook}
              onPlaceBook={handlePlaceBook}
              onDeleteBook={handleDeleteBook}
              onEditBook={(b) => setEditingId(b.id)}
              onPreviewBook={(b) => setPreviewId(b.id)}
              onCreateShelf={handleCreateShelf}
              onDeleteShelf={handleDeleteShelf}
              sendingId={sendingId}
            />
          )}

          {view === 'dig' && (
            <DigView
              directories={directories}
              queue={queue}
              onAcquire={handleAcquire}
              onOpenDirectories={() => goToView('directories')}
              onOpenScanner={() => setAddOpen(true)}
            />
          )}

          {view === 'slip' && (
            <SlipView
              book={activeBook}
              onSendKindle={handleSendKindle}
              onUpdateProgress={handleUpdateProgress}
              sendingId={sendingId}
            />
          )}

          {view === 'directories' && (
            <DirectoriesView
              directories={directories}
              settings={settings}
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
        className="md:hidden fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 bg-[#12110f]/95 backdrop-blur-md border-t border-[#f4f1ea]/10 pt-2 pb-[calc(10px+env(safe-area-inset-bottom,0px))] px-1"
      >
        {navItems.map((item) => {
          const active = view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => goToView(item.id)}
              aria-current={active ? 'page' : undefined}
              className={`bg-transparent border-0 flex flex-col items-center gap-1 font-mono-editorial text-[8.5px] tracking-[0.03em] cursor-pointer ${
                active ? 'text-[#f4f1ea]' : 'text-[#6f6a62]'
              }`}
            >
              <span className={active ? 'text-[#e2729b]' : ''}>{item.icon}</span>
              <span>{item.mobileLabel}</span>
            </button>
          );
        })}
      </nav>

      {/* Add Book / ISBN / Upload Modal */}
      <AddBookModal
        open={addOpen}
        shelves={shelves}
        onClose={() => setAddOpen(false)}
        onCreated={async (created) => {
          setActiveBookId(created.id);
          // An upload that matched a book already on a shelf went to that book.
          notify(
            created.filled_existing
              ? `Added the file to “${created.title}”, already on your shelf`
              : `Shelved “${created.title}”`
          );
          try {
            commitBooks(await api.getBooks());
          } catch {
            // The book is saved; the list catches up on the next refresh.
            commitBooks((prev) =>
              prev.some((b) => b.id === created.id)
                ? prev.map((b) => (b.id === created.id ? created : b))
                : [...prev, created]
            );
          }
        }}
        onNotify={notify}
      />

      {/* Edit sheet for one book, and the EPUB preview that can lie on top of it */}
      {editingBook && (
        <EditBookSheet
          key={editingBook.id}
          book={editingBook}
          shelves={shelves}
          onClose={closeEdit}
          onChanged={handleBookChanged}
          onDelete={handleDeleteBook}
          onPreview={(b) => setPreviewId(b.id)}
          onNotify={notify}
        />
      )}
      {previewBook && <PreviewSheet key={previewBook.id} book={previewBook} onClose={closePreview} />}

      {/* Quiet Editorial Toast. It never takes a tap: buttons underneath it (Save, bottom nav) stay usable. */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-20 md:bottom-6 right-4 z-[70] max-w-[320px] bg-[#f3efe8] text-[#171614] px-3.5 py-2.5 rounded-lg shadow-2xl font-mono-editorial text-[10.5px] border border-[#171614]/15"
        >
          {toast}
        </div>
      )}
    </div>
  );
};
