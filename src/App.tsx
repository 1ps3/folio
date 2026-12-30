import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Barcode,
  Books,
  ChatCircleText,
  House,
  ListChecks,
  MagnifyingGlass,
  Newspaper,
  NotePencil,
  PlugsConnected,
  SpeakerHigh,
  SpeakerSlash
} from '@phosphor-icons/react';
import { api } from './api';
import { AddBookModal } from './components/AddBookModal';
import {
  ClubProfileModal,
  CreateClubModal,
  JoinClubModal
} from './components/ClubModals';
import { CommandPalette } from './components/CommandPalette';
import { isActiveJob } from './components/DownloadBar';
import { EditBookSheet } from './components/EditBookSheet';
import { LibrarySlip } from './components/LibrarySlip';
import { NowReadingPill } from './components/NowReadingPill';
import { ReaderSheet } from './components/ReaderSheet';
import {
  ReadingTimerChip,
  ReadingTimerDialog,
  SidebarReadingStatus,
  useReadingTimer
} from './components/ReadingTimer';
import { requestKey } from './components/ResultActions';
import type { Desk } from './components/ResultActions';
import { ShareToClubModal } from './components/ShareToClubModal';
import { SpaceSwitcher } from './components/SpaceSwitcher';
import { isSameBook } from './duplicates';
import { playShelfSlide, useFoley } from './foley';
import { errorText, fileKind, isKindleConfigured, isOnKindle, todayIso } from './format';
import type { CommandItem } from './lib/commandSearch';
import { scrollBehavior } from './motion';
import { startOffline, useOffline } from './offline';
import { receiptRows, storeReceipt, storedReceipt } from './receipt';
import type { ReceiptEntry } from './receipt';
import { placeBeside } from './shelfOrder';
import type { DropTarget } from './shelfOrder';
import { VIEW_IDS } from './types';
import type {
  AppSettings,
  Book,
  ClubAuthConfig,
  ClubPick,
  ClubProfile,
  ClubSummary,
  ClubTab,
  DigSearchCache,
  DirectorySource,
  HealthInfo,
  LibraryFilterState,
  QueueJob,
  ReadingStatus,
  Shelf,
  TbrItem,
  ViewId,
  WantedBook
} from './types';
import { AddView } from './views/AddView';
import type { AddFocusMode } from './views/AddView';
import { ClubView } from './views/ClubView';
import { DigView } from './views/DigView';
import { DirectoriesView } from './views/DirectoriesView';
import { JournalView } from './views/JournalView';
import { LedgerView } from './views/LedgerView';
import { TbrView } from './views/TbrView';

type ParsedHash =
  | { kind: 'personal'; view: ViewId }
  | { kind: 'club'; clubId: string; tab: ClubTab }
  | { kind: 'join'; code: string };

type ClubIntent = { type: 'create' } | { type: 'join'; code?: string };

const LibraryCreator = lazy(() => import('./views/LibraryCreator'));

type ClubModalState =
  | null
  | { kind: 'profile'; afterSave?: ClubIntent }
  | { kind: 'create' }
  | { kind: 'join'; initialCode?: string };

interface ToastState {
  message: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

const CLUB_TABS: readonly ClubTab[] = ['club', 'chat', 'polls', 'shelf'];

/** Parses the URL hash into a personal view, a Book Club tab, or an invite join code. */
function parseHash(hash = window.location.hash): ParsedHash {
  const raw = hash.replace(/^#\/?/, '').trim();
  if (!raw) return { kind: 'personal', view: 'journal' };
  const parts = raw.split('/').filter(Boolean);
  const head = (parts[0] || '').toLowerCase();

  if (head === 'join' && parts[1]) {
    let code = parts[1];
    try {
      code = decodeURIComponent(parts[1]);
    } catch {
      // Keep raw code if malformed URI sequence.
    }
    return { kind: 'join', code: code.trim().toUpperCase() };
  }

  if (head === 'club' && parts[1]) {
    let clubId = parts[1];
    try {
      clubId = decodeURIComponent(parts[1]);
    } catch {
      // Keep raw id if malformed URI sequence.
    }
    const maybeTab = (parts[2] || 'club').toLowerCase() as ClubTab;
    const tab: ClubTab = CLUB_TABS.includes(maybeTab) ? maybeTab : 'club';
    return { kind: 'club', clubId, tab };
  }

  // The Add page took the place of the slip page; old bookmarks still lead somewhere.
  if (head === 'slip') return { kind: 'personal', view: 'add' };
  if ((VIEW_IDS as readonly string[]).includes(head)) {
    return { kind: 'personal', view: head as ViewId };
  }
  return { kind: 'personal', view: 'journal' };
}

function clubHash(clubId: string, tab: ClubTab): string {
  const base = `/club/${encodeURIComponent(clubId)}`;
  return tab === 'club' ? base : `${base}/${tab}`;
}

function setHashIfDifferent(path: string) {
  const target = `#${path.startsWith('/') ? path : `/${path}`}`;
  if (window.location.hash !== target) {
    window.location.hash = target;
  }
}

/** Only allows local stock or cached cover paths (/covers/... or /data/covers/...). */
function safeLocalCoverUrl(coverUrl: string): string {
  const raw = (coverUrl || '').trim();
  return /^\/(?:data\/)?covers\/[a-zA-Z0-9._-]+$/.test(raw) && !raw.includes('..') ? raw : '';
}

function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

startOffline();

export const App: React.FC = () => {
  const [initialHash] = useState<ParsedHash>(() => parseHash());

  const [view, setView] = useState<ViewId>(
    initialHash.kind === 'personal' ? initialHash.view : 'journal'
  );
  const [activeClubId, setActiveClubId] = useState<string | null>(
    initialHash.kind === 'club' ? initialHash.clubId : null
  );
  const [clubTab, setClubTab] = useState<ClubTab>(
    initialHash.kind === 'club' ? initialHash.tab : 'club'
  );
  const [pendingClubIntent, setPendingClubIntent] = useState<ClubIntent | null>(
    initialHash.kind === 'join' ? { type: 'join', code: initialHash.code } : null
  );
  const [clubModal, setClubModal] = useState<ClubModalState>(null);
  const [shareToClubPayload, setShareToClubPayload] = useState<{
    quote: string;
    chapter?: string;
    bookTitle?: string;
  } | null>(null);

  /** The title "Find this book" is looking for in Dig. */
  const [digQuery, setDigQuery] = useState('');
  /** Optional focus mode when jumping to Add a book (ISBN / Upload / Manual / CSV import). */
  const [addMode, setAddMode] = useState<{ mode: AddFocusMode; nonce: number }>({ mode: 'isbn', nonce: 0 });
  const [books, setBooks] = useState<Book[]>([]);
  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [directories, setDirectories] = useState<DirectorySource[]>([]);
  const [queue, setQueue] = useState<QueueJob[]>([]);
  const [tbr, setTbr] = useState<TbrItem[]>([]);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [clubProfile, setClubProfile] = useState<ClubProfile | null>(null);
  const [clubAuthConfig, setClubAuthConfig] = useState<ClubAuthConfig | null>(null);
  const [clubProfileLoaded, setClubProfileLoaded] = useState(false);
  const [clubs, setClubs] = useState<ClubSummary[]>([]);
  const [clubProgressSyncVersion, setClubProgressSyncVersion] = useState(0);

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
  const [sendingIds, setSendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const sendingIdsRef = useRef<Set<string>>(new Set());
  const togglingTbrRef = useRef<Set<string>>(new Set());
  const readerProgressSeqRef = useRef<Map<string, number>>(new Map());
  const clubProfileLoadedRef = useRef(false);
  const profileFetchPromiseRef = useRef<Promise<boolean> | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [receipt, setReceipt] = useState<ReceiptEntry[]>(storedReceipt);
  const [receiptOpen, setReceiptOpen] = useState(false);
  useEffect(() => storeReceipt(receipt), [receipt]);
  const { offline, returns } = useOffline();
  const { enabled: soundOn, toggle: toggleSound } = useFoley();

  const viewRef = useRef(view);
  viewRef.current = view;
  const booksRef = useRef(books);
  booksRef.current = books;
  const clubsRef = useRef(clubs);
  clubsRef.current = clubs;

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

  // A change made on this device is ahead of the server for a moment. A background
  // refresh that overlaps one would put the older list back, so it is dropped:
  // `changes` counts every such change, `unanswered` those the server has yet to confirm.
  const local = useRef({ changes: 0, unanswered: 0 });
  /** Shows a book list that a change on this device produced. */
  const commitBooks = useCallback((next: React.SetStateAction<Book[]>) => {
    local.current.changes += 1;
    setBooks(next);
  }, []);

  const refreshClubs = useCallback(async (): Promise<boolean> => {
    const [profileRes, clubsRes] = await Promise.allSettled([
      api.getClubProfile(),
      api.getClubs()
    ]);
    let loaded = false;
    if (profileRes.status === 'fulfilled') {
      setClubProfile(profileRes.value.profile);
      setClubAuthConfig(profileRes.value.authConfig);
      loaded = true;
    }
    if (clubsRes.status === 'fulfilled') {
      setClubs(clubsRes.value.clubs);
      if (profileRes.status !== 'fulfilled') {
        setClubProfile(clubsRes.value.profile);
      }
      loaded = true;
    }
    if (loaded) {
      clubProfileLoadedRef.current = true;
      setClubProfileLoaded(true);
    }
    return loaded;
  }, []);

  const refreshAll = useCallback(async () => {
    // Offline only the books and shelves are answered. The rest keeps the values it
    // has, and does not hold up the shelves while it waits for a silent server.
    const rest = Promise.allSettled([
      api.getHealth().then(setHealth),
      api.getDirectories().then(setDirectories),
      api.getQueue().then(setQueue),
      api.getTbr().then(setTbr),
      api.getSettings().then(setSettings),
      api.getClubProfile().then((res) => {
        setClubProfile(res.profile);
        setClubAuthConfig(res.authConfig);
        clubProfileLoadedRef.current = true;
        setClubProfileLoaded(true);
      }),
      api.getClubs().then((res) => {
        setClubs(res.clubs);
        setClubProfile((cur) => cur ?? res.profile);
        clubProfileLoadedRef.current = true;
        setClubProfileLoaded(true);
      })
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

  const triggerClubIntent = useCallback(
    (intent: ClubIntent) => {
      setPendingClubIntent(intent);
      if (clubProfileLoadedRef.current) return;
      if (offline) {
        setPendingClubIntent(null);
        notify('Book Clubs require a live connection to your Folio server.');
        return;
      }
      if (!profileFetchPromiseRef.current) {
        profileFetchPromiseRef.current = refreshClubs().finally(() => {
          profileFetchPromiseRef.current = null;
        });
      }
      profileFetchPromiseRef.current.then((loaded) => {
        if (!loaded) {
          setPendingClubIntent(null);
          notify('Could not reach the Folio server to load your Book Club profile.');
        }
      });
    },
    [offline, refreshClubs, notify]
  );

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHash();
      if (parsed.kind === 'club') {
        setActiveClubId(parsed.clubId);
        setClubTab(parsed.tab);
      } else if (parsed.kind === 'join') {
        triggerClubIntent({ type: 'join', code: parsed.code });
      } else {
        setActiveClubId(null);
        if (parsed.view === 'dig') setDigQuery(lastSearch.current);
        setView(parsed.view);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [triggerClubIntent]);

  // Quiet `/` shortcut focuses the active view's primary search input when no dialog or input is active.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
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
      if (document.querySelector('[data-folio-select-listbox]')) return;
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

  // Resolve pending create/join club intents once profile status is loaded so existing
  // members jump straight into Create/Join and newcomers seamlessly set up their profile first.
  useEffect(() => {
    if (!pendingClubIntent || !clubProfileLoaded) return;
    const intent = pendingClubIntent;
    setPendingClubIntent(null);
    if (!clubProfile) {
      setClubModal({ kind: 'profile', afterSave: intent });
    } else if (intent.type === 'create') {
      setClubModal({ kind: 'create' });
    } else {
      setClubModal({ kind: 'join', initialCode: intent.code || '' });
    }
  }, [pendingClubIntent, clubProfileLoaded, clubProfile]);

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
  const kindleConfigured = isKindleConfigured(settings, health);

  const activeBook = books.find((b) => b.id === activeBookId) || books[0] || null;
  const bestReadingBook = books.reduce<Book | null>((best, candidate) => {
    if (candidate.reading_status !== 'reading') return best;
    if (!best) return candidate;
    const bestHasFile = Boolean(best.epub_path);
    const candHasFile = Boolean(candidate.epub_path);
    if (candHasFile !== bestHasFile) return candHasFile ? candidate : best;
    return (candidate.reading_progress ?? 0) > (best.reading_progress ?? 0) ? candidate : best;
  }, null);
  const nowReadingBook =
    (activeBook && activeBook.reading_status === 'reading' ? activeBook : null) ||
    bestReadingBook ||
    activeBook ||
    null;
  const isLibraryCanvas = !activeClubId && view === 'library';
  const activeClub = activeClubId ? clubs.find((c) => c.id === activeClubId) ?? null : null;
  const editingBook = (editingId && books.find((b) => b.id === editingId)) || null;
  const previewBook = (previewId && books.find((b) => b.id === previewId)) || null;
  const closeEdit = useCallback(() => setEditingId(null), []);
  const closePreview = useCallback(() => {
    setPreviewId(null);
    setTimerOpen(false);
  }, []);
  const shareToClubOpen = Boolean(shareToClubPayload && clubs.length > 0);
  const timer = useReadingTimer(previewBook || activeBook, notify);
  const isMac = isApplePlatform();
  const shortcutLabel = isMac ? '⌘K' : 'Ctrl+K';

  // Global ⌘K / Ctrl+K bookshop command palette shortcut.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.altKey || e.shiftKey) return;
      if (e.metaKey === e.ctrlKey) return;
      if (e.key.toLowerCase() !== 'k') return;
      if (document.querySelector('[data-folio-select-listbox]')) return;
      const target = e.target;
      if (
        target instanceof HTMLSelectElement ||
        (target instanceof Element && target.closest('select'))
      ) {
        return;
      }
      // On macOS, keep Ctrl+K available inside editable text inputs (kill-to-end-of-line).
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (isMac && e.ctrlKey && !e.metaKey && isEditable) return;

      e.preventDefault();
      if (e.repeat) return;
      setPaletteOpen((open) => !open);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMac]);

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
    if (sendingIdsRef.current.has(book.id)) return;
    sendingIdsRef.current.add(book.id);
    setSendingIds((prev) => new Set(prev).add(book.id));
    try {
      const res = await api.sendToKindle(book.id);
      commitBooks((prev) => prev.map((b) => (b.id === book.id ? { ...b, kindle_status: 'sent' } : b)));
      notify(res.message);
    } catch (err) {
      notify(errorText(err, 'Kindle delivery failed'));
    } finally {
      sendingIdsRef.current.delete(book.id);
      setSendingIds((prev) => {
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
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

  /** Quick inline updates (reading status, lending) directly from Journal, Library, Ledger, or Now Reading pill. */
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

  /** Updates the book's reading progress and auto-syncs to any joined club currently reading it. */
  const handleReaderProgressChange = useCallback(
    (bookId: string, pct: number) => {
      const clamped = Math.min(100, Math.max(0, Math.round(pct)));
      const targetBook = booksRef.current.find((b) => b.id === bookId);
      if (!targetBook) return;

      const seq = (readerProgressSeqRef.current.get(bookId) ?? 0) + 1;
      readerProgressSeqRef.current.set(bookId, seq);

      // Never downgrade a book that is already marked finished when reopened.
      const alreadyFinished = targetBook.reading_status === 'finished';
      const nextStatus: ReadingStatus = alreadyFinished
        ? 'finished'
        : clamped >= 99
          ? 'finished'
          : 'reading';
      const nextProgress = alreadyFinished
        ? Math.max(clamped, targetBook.reading_progress || 100)
        : clamped;

      const patch: Partial<Book> = {
        reading_progress: nextProgress,
        reading_status: nextStatus
      };
      if (nextStatus === 'finished' && !targetBook.finished_at) {
        patch.finished_at = todayIso();
      }

      if (
        targetBook.reading_progress !== nextProgress ||
        targetBook.reading_status !== nextStatus ||
        (patch.finished_at && patch.finished_at !== targetBook.finished_at)
      ) {
        commitBooks((prev) => prev.map((b) => (b.id === bookId ? { ...b, ...patch } : b)));
        api
          .updateBook(bookId, patch)
          .then((updated) => {
            if (readerProgressSeqRef.current.get(bookId) !== seq) return;
            commitBooks((prev) => prev.map((b) => (b.id === bookId ? updated : b)));
          })
          .catch(() => {});
      }

      const matchingClubs = clubsRef.current.filter((club) => {
        const pick = club.current_pick;
        if (!pick) return false;
        if (pick.book_id && pick.book_id === bookId) return true;
        return isSameBook(targetBook, {
          title: pick.title,
          author: pick.author || '',
          isbn: pick.isbn
        });
      });

      for (const club of matchingClubs) {
        const clubAlreadyFinished = club.my_status === 'finished';
        const nextClubStatus: ReadingStatus = clubAlreadyFinished ? 'finished' : nextStatus;
        const nextClubProgress = clubAlreadyFinished
          ? Math.max(club.my_progress, nextProgress)
          : nextProgress;
        if (club.my_progress === nextClubProgress && club.my_status === nextClubStatus) continue;

        api
          .updateClubProgress(club.id, {
            reading_progress: nextClubProgress,
            reading_status: nextClubStatus
          })
          .then((member) => {
            if (readerProgressSeqRef.current.get(bookId) !== seq) return;
            setClubs((prev) =>
              prev.map((c) =>
                c.id === club.id
                  ? {
                      ...c,
                      my_progress: member.reading_progress ?? nextClubProgress,
                      my_status: member.reading_status ?? nextClubStatus
                    }
                  : c
              )
            );
            setClubProgressSyncVersion((v) => v + 1);
          })
          .catch(() => {});
      }
    },
    [commitBooks]
  );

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

  /** Adds a Book Club pick to the user's personal library (confirming external http(s) download host, else shelving catalog entry). */
  const handleShelveClubPick = async (pick: ClubPick) => {
    const safeCover = safeLocalCoverUrl(pick.cover_url || '');
    const rawDownloadUrl = (pick.download_url || '').trim();
    if (/^https?:\/\//i.test(rawDownloadUrl)) {
      let sourceHost = pick.source_name || rawDownloadUrl;
      try {
        const parsed = new URL(rawDownloadUrl);
        sourceHost = parsed.host || `${parsed.protocol}//`;
      } catch {
        // Keep fallback label if malformed URL.
      }
      const allowExternalFetch = window.confirm(
        `Fetch “${pick.title}” from ${sourceHost}?\n\nSelect OK to download from ${sourceHost}, or Cancel to shelve the catalog entry without downloading.`
      );
      if (allowExternalFetch) {
        const wanted: WantedBook = {
          id: `club-pick-${rawDownloadUrl}`,
          title: pick.title,
          author: pick.author || '',
          year: pick.year || '',
          isbn: pick.isbn || '',
          pages: pick.pages || 320,
          coverUrl: safeCover,
          downloadUrl: rawDownloadUrl,
          format: /\.pdf(\?|$)/i.test(rawDownloadUrl) ? 'PDF' : 'EPUB',
          sourceId: 'club',
          sourceName: pick.source_name || 'Book Club',
          spineColor: pick.spine_color || '#7d1d1c',
          spineDark: pick.spine_dark || '#430d0c'
        };
        const ok = await handleAcquire(wanted);
        if (ok) {
          api.getBooks().then(commitBooks, () => {});
        }
        return;
      }
    }

    try {
      const created = await api.createBook({
        title: pick.title,
        author: pick.author || '',
        year: pick.year || '',
        isbn: pick.isbn || '',
        pages: pick.pages || 320,
        cover_url: safeCover,
        spine_color: pick.spine_color || '#7d1d1c',
        spine_dark: pick.spine_dark || '#430d0c',
        source_name: pick.source_name || 'Book Club',
        shelf_id: shelves[0]?.id ?? null
      });
      await handleCreated(created);
    } catch (err) {
      notify(errorText(err, 'Could not shelve that club pick'));
    }
  };

  const handleToggleTbr = async (item: WantedBook, saved: TbrItem | undefined) => {
    const key = saved?.id || requestKey(item);
    if (togglingTbrRef.current.has(key)) return;
    togglingTbrRef.current.add(key);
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
    } finally {
      togglingTbrRef.current.delete(key);
    }
  };

  const upsertClubSummary = useCallback((updated: ClubSummary) => {
    setClubs((prev) =>
      prev.some((c) => c.id === updated.id)
        ? prev.map((c) => (c.id === updated.id ? updated : c))
        : [...prev, updated]
    );
  }, []);

  const goToView = (v: ViewId, search?: string) => {
    setActiveClubId(null);
    if (v === 'dig') setDigQuery(search !== undefined ? search : lastSearch.current);
    if (v === 'add') setAddMode((prev) => ({ mode: 'isbn', nonce: prev.nonce }));
    setHashIfDifferent(`/${v}`);
    setView(v);
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const goPersonal = useCallback(() => {
    setActiveClubId(null);
    setClubTab('club');
    setHashIfDifferent(`/${viewRef.current}`);
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  }, []);

  const openClub = useCallback((clubId: string, nextTab: ClubTab = 'club') => {
    setActiveClubId(clubId);
    setClubTab(nextTab);
    setHashIfDifferent(clubHash(clubId, nextTab));
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  }, []);

  const handleClubLeftOrDeleted = useCallback((clubId: string) => {
    setClubs((prev) => prev.filter((c) => c.id !== clubId));
    setActiveClubId((cur) => (cur === clubId ? null : cur));
    setClubTab('club');
    setHashIfDifferent(`/${viewRef.current}`);
  }, []);

  const requestCreateClub = useCallback(() => {
    triggerClubIntent({ type: 'create' });
  }, [triggerClubIntent]);

  const requestJoinClub = useCallback(
    (code?: string) => {
      triggerClubIntent({ type: 'join', code });
    },
    [triggerClubIntent]
  );

  const activeSendingId =
    activeBook && sendingIds.has(activeBook.id)
      ? activeBook.id
      : (sendingIds.values().next().value ?? null);

  const closeClubModal = useCallback(() => {
    setClubModal(null);
    if (parseHash().kind === 'join') {
      const fallback = activeClubId ? clubHash(activeClubId, clubTab) : `/${viewRef.current}`;
      window.history.replaceState(null, '', `#${fallback}`);
    }
  }, [activeClubId, clubTab]);

  const jobFor = (book: Book) =>
    book.epub_path ? undefined : queue.find((job) => isActiveJob(job) && isSameBook(book, job));

  const desk: Desk = { books, queue, tbr, requested, offline, onAcquire: handleAcquire, onToggleTbr: handleToggleTbr };

  const rows = receiptRows(receipt, queue, books);

  const openAddMode = (mode: AddFocusMode) => {
    setActiveClubId(null);
    setAddMode((prev) => ({ mode, nonce: prev.nonce + 1 }));
    setHashIfDifferent('/add');
    setView('add');
    if (mode !== 'csv') window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const handleOpenBookFromReceipt = useCallback((bookId: string) => {
    setActiveBookId(bookId);
    setActiveClubId(null);
    if (window.innerWidth < 768) setReceiptOpen(false);
    setHashIfDifferent('/journal');
    setView('journal');
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  }, []);

  const handleFindBook = (book: Book) => {
    setDigCache(null);
    goToView('dig', book.title);
  };

  const openDigTab = (v: 'dig' | 'tbr') => goToView(v, v === 'dig' ? lastSearch.current : '');

  const handlePullOneGlobal = () => {
    if (books.length === 0) return;
    const unread = books.filter((b) => b.reading_status !== 'finished' && !b.lent_to);
    const available = unread.length > 0 ? unread : books.filter((b) => !b.lent_to);
    const pool = available.length > 0 ? available : books;
    const choices = pool.length > 1 && activeBook ? pool.filter((b) => b.id !== activeBook.id) : pool;
    const pick = choices[Math.floor(Math.random() * choices.length)] || pool[0];
    if (!pick) return;
    playShelfSlide();
    setEditingId(null);
    setAddOpen(false);
    setPreviewId(null);
    setTimerOpen(false);
    setShareToClubPayload(null);
    setClubModal(null);
    setActiveBookId(pick.id);
    if (!activeClubId && view === 'library') {
      const hiddenByKindle = selectedShelfId === 'kindle' && !isOnKindle(pick);
      const hiddenByShelf =
        selectedShelfId !== 'all' && selectedShelfId !== 'kindle' && selectedShelfId !== pick.shelf_id;
      if (hiddenByKindle || hiddenByShelf) {
        setSelectedShelfId(pick.shelf_id || 'all');
      }
    } else {
      goToView('journal');
    }
    notify(`Pulled “${pick.title}” from ${pick.shelf_name || 'your shelves'}`);
  };

  const handleCommandSelect = (item: CommandItem) => {
    if (item.category === 'view') {
      setEditingId(null);
      setAddOpen(false);
      setPreviewId(null);
      setTimerOpen(false);
      setShareToClubPayload(null);
      setClubModal(null);
      goToView(item.viewId);
      return;
    }

    if (item.category === 'shelf') {
      setEditingId(null);
      setAddOpen(false);
      setPreviewId(null);
      setTimerOpen(false);
      setShareToClubPayload(null);
      setClubModal(null);
      setSelectedShelfId(item.shelfId);
      goToView('library');
      return;
    }

    if (item.category === 'book') {
      const target = item.book;
      setEditingId(null);
      setAddOpen(false);
      setActiveBookId(target.id);
      setTimerOpen(false);
      setShareToClubPayload(null);
      setClubModal(null);
      const inLibrary = !activeClubId && view === 'library';
      const alignLibraryShelf = () => {
        const hiddenByKindle = selectedShelfId === 'kindle' && !isOnKindle(target);
        const hiddenByShelf =
          selectedShelfId !== 'all' && selectedShelfId !== 'kindle' && selectedShelfId !== target.shelf_id;
        if (hiddenByKindle || hiddenByShelf) {
          setSelectedShelfId(target.shelf_id || 'all');
        }
      };
      if (target.epub_path && fileKind(target) === 'EPUB') {
        if (inLibrary) alignLibraryShelf();
        setPreviewId(target.id);
        return;
      }
      if (target.epub_path && fileKind(target) === 'PDF') {
        setPreviewId(null);
        window.open(api.fileUrl(target.id, true), '_blank', 'noopener,noreferrer');
        if (inLibrary) alignLibraryShelf();
        else if (activeClubId || view !== 'journal') goToView('journal');
        return;
      }
      setPreviewId(null);
      if (inLibrary) alignLibraryShelf();
      else goToView('journal');
      return;
    }

    // Quick Actions
    if (item.actionId === 'pull-random') {
      handlePullOneGlobal();
    } else if (item.actionId === 'open-timer') {
      setShareToClubPayload(null);
      setTimerOpen(true);
    } else if (item.actionId === 'toggle-reader') {
      if (previewBook) {
        setShareToClubPayload(null);
        closePreview();
      } else if (activeBook) {
        if (activeBook.epub_path && fileKind(activeBook) === 'EPUB') {
          setTimerOpen(false);
          setShareToClubPayload(null);
          setPreviewId(activeBook.id);
        } else if (activeBook.epub_path && fileKind(activeBook) === 'PDF') {
          setTimerOpen(false);
          window.open(api.fileUrl(activeBook.id, true), '_blank', 'noopener,noreferrer');
        } else {
          setEditingId(null);
          setAddOpen(false);
          setPreviewId(null);
          setTimerOpen(false);
          setShareToClubPayload(null);
          setClubModal(null);
          setDigCache(null);
          goToView('dig', activeBook.title);
          notify(`No file attached to “${activeBook.title}” yet — searching catalogs`);
        }
      }
    }
  };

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

  const clubNavItems: Array<{
    id: ClubTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    { id: 'club', label: 'Club', icon: <House size={16} /> },
    {
      id: 'chat',
      label: 'Chat',
      icon: <ChatCircleText size={16} />,
      badge: activeClub?.unread_count || undefined
    },
    { id: 'polls', label: 'Polls', icon: <ListChecks size={16} /> },
    { id: 'shelf', label: 'Shelf', icon: <Books size={16} /> }
  ];

  return (
    <div className={`${isLibraryCanvas ? 'h-dvh flex flex-col overflow-hidden' : 'min-h-dvh'} bg-[#171614] text-[#f4f1ea]`}>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80] focus:px-3.5 focus:py-2 focus:rounded-lg focus:bg-[#f3efe8] focus:text-[#171614] focus:font-mono-editorial focus:text-[11px] focus:uppercase focus:tracking-[0.08em] focus:shadow-2xl focus:border focus:border-[#171614]/20"
      >
        Skip to main content
      </a>

      {/* Mobile Sticky Header (below 768px): SpaceSwitcher + active timer chip + command palette trigger */}
      <header
        className={`md:hidden ${isLibraryCanvas ? 'shrink-0' : 'sticky top-0'} z-40 flex items-center justify-between gap-2 pt-[calc(0.5rem+env(safe-area-inset-top,0px))] pb-2 pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] bg-[#171614]/90 backdrop-blur-md border-b border-[#f4f1ea]/10`}
      >
        <div className="min-w-0">
          <SpaceSwitcher
            activeClubId={activeClubId}
            clubs={clubs}
            bookCount={books.length}
            onSelectPersonal={goPersonal}
            onOpenLedger={() => goToView('ledger')}
            isLedgerActive={!activeClubId && view === 'ledger'}
            onSelectClub={(id) => openClub(id, 'club')}
            onCreateClub={requestCreateClub}
            onJoinClub={() => requestJoinClub()}
            compact
          />
        </div>

        <div className="min-w-0 flex items-center gap-1.5 shrink-0">
          {offline && (
            <span className="max-w-[120px] truncate font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#8f887d] px-2.5 py-1 rounded-full bg-[#f4f1ea]/[0.05] border border-[#f4f1ea]/10 whitespace-nowrap">
              {offlineLabel}
            </span>
          )}
          {timer.active && (
            <ReadingTimerChip timer={timer} onClick={() => setTimerOpen(true)} compact />
          )}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
            title={`Command palette (${shortcutLabel})`}
            className="touch-target-sq shrink-0 w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-lg bg-transparent hover:bg-[#f4f1ea]/[0.06] border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
          >
            <MagnifyingGlass size={17} />
          </button>
        </div>
      </header>

      <div
        className={
          isLibraryCanvas
            ? 'flex-1 min-h-0 flex flex-col md:grid md:grid-cols-[204px_minmax(0,1fr)]'
            : 'grid grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)] min-h-dvh'
        }
      >
        {/* Tablet / Desktop Quiet Left Rail */}
        <aside className="hidden md:flex flex-col justify-between bg-[#12110f] border-r border-[#f4f1ea]/10 px-3.5 pt-5 pb-4 sticky top-0 self-start h-dvh overflow-y-auto">
          <div>
            <div className="flex items-center justify-between gap-1.5 px-1 pb-5">
              <div className="min-w-0 flex-1">
                <SpaceSwitcher
                  activeClubId={activeClubId}
                  clubs={clubs}
                  bookCount={books.length}
                  onSelectPersonal={goPersonal}
                  onOpenLedger={() => goToView('ledger')}
                  isLedgerActive={!activeClubId && view === 'ledger'}
                  onSelectClub={(id) => openClub(id, 'club')}
                  onCreateClub={requestCreateClub}
                  onJoinClub={() => requestJoinClub()}
                />
              </div>
              <button
                type="button"
                onClick={toggleSound}
                aria-pressed={soundOn}
                aria-label={soundOn ? 'Mute bookshop sounds' : 'Unmute bookshop sounds'}
                title={soundOn ? 'Bookshop sounds on' : 'Bookshop sounds muted'}
                className={`touch-target-sq w-7 h-7 shrink-0 grid place-items-center rounded-md bg-transparent hover:bg-[#1e1d1b] border-0 cursor-pointer transition-colors ${
                  soundOn ? 'text-[#8f887d] hover:text-[#f4f1ea]' : 'text-[#6f6a62] hover:text-[#c9c4ba]'
                }`}
              >
                {soundOn ? <SpeakerHigh size={14} /> : <SpeakerSlash size={14} />}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open bookshop command palette"
              title={`Command palette (${shortcutLabel})`}
              className="touch-target w-full mb-3 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[7px] bg-[#171614] hover:bg-[#1e1d1b] border border-[#f4f1ea]/10 hover:border-[#e2729b]/45 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              <span className="inline-flex items-center gap-2 text-[12px] truncate">
                <MagnifyingGlass size={13} className="shrink-0 opacity-80" />
                <span>Jump to…</span>
              </span>
              <kbd className="font-mono-editorial text-[10px] tracking-[0.04em] px-1.5 py-0.5 rounded bg-[#12110f] border border-[#f4f1ea]/12 text-[#8f887d] shrink-0">
                {shortcutLabel}
              </kbd>
            </button>

            {activeClubId ? (
              <>
                <div className="font-mono-editorial text-[10px] tracking-[0.12em] text-[#6f6a62] uppercase px-2.5 pb-1.5">
                  Book Club
                </div>
                <nav aria-label="Book club navigation" className="flex flex-col gap-0.5">
                  {clubNavItems.map((item) => {
                    const active = clubTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => openClub(activeClubId, item.id)}
                        aria-current={active ? 'page' : undefined}
                        className={`touch-target flex items-center gap-2.5 px-2.5 py-2 rounded-[7px] text-[13px] border-0 cursor-pointer text-left transition-colors ${
                          active
                            ? 'bg-[#1e1d1b] text-[#f4f1ea] font-medium'
                            : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea] hover:bg-[#f4f1ea]/[0.04]'
                        }`}
                      >
                        <span className={active ? 'text-[#e2729b]' : 'opacity-75'}>{item.icon}</span>
                        <span>{item.label}</span>
                        {item.badge !== undefined && (
                          <span className="ml-auto font-mono-editorial text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-[#e2729b]/20 text-[#e2729b]">
                            {item.badge > 99 ? '99+' : item.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </nav>

                <div className="h-px bg-[#f4f1ea]/10 my-4 mx-1.5" />

                <button
                  type="button"
                  onClick={goPersonal}
                  className="touch-target w-full flex items-center gap-2 px-2.5 py-2 rounded-[7px] bg-transparent hover:bg-[#1e1d1b] border-0 text-[12px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer text-left transition-colors"
                >
                  <ArrowLeft size={13} className="shrink-0" />
                  <span className="truncate">Back to my folio</span>
                </button>
              </>
            ) : (
              <>
                <nav aria-label="Primary navigation" className="flex flex-col gap-0.5">
                  {navItems.map((item) => {
                    const active = view === item.id || (view === 'tbr' && item.id === 'dig');
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => goToView(item.id)}
                        aria-current={active ? 'page' : undefined}
                        className={`touch-target flex items-center gap-2.5 px-2.5 py-2 rounded-[7px] text-[13px] border-0 cursor-pointer text-left transition-colors ${
                          active
                            ? 'bg-[#1e1d1b] text-[#f4f1ea] font-medium'
                            : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea] hover:bg-[#f4f1ea]/[0.04]'
                        }`}
                      >
                        <span className={active ? 'text-[#e2729b]' : 'opacity-75'}>{item.icon}</span>
                        <span>{item.label}</span>
                        {item.badge !== undefined && (
                          <span className="ml-auto font-mono-editorial text-[11px] text-[#6f6a62]">
                            {item.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </nav>

                <div className="h-px bg-[#f4f1ea]/10 my-4 mx-1.5" />
                <div className="font-mono-editorial text-[10.5px] tracking-[0.12em] text-[#6f6a62] uppercase px-2.5 pb-1.5">
                  Home Shelves
                </div>

                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedShelfId('all');
                      goToView('library');
                    }}
                    aria-current={view === 'library' && selectedShelfId === 'all' ? 'true' : undefined}
                    className={`touch-target flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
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
                      className={`touch-target flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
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
                    className={`touch-target flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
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
                    className={`touch-target flex items-center justify-between px-2.5 py-1.5 rounded-md text-[12px] border-0 cursor-pointer transition-colors ${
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
              </>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <SidebarReadingStatus timer={timer} onClick={() => setTimerOpen(true)} />

            <div className="flex items-center gap-2.5 p-2.5 rounded-lg bg-[#f4f1ea]/[0.03] border border-[#f4f1ea]/10">
              <div className="w-6 h-6 rounded-full bg-gradient-to-br from-[#3a312c] to-[#1e1a18] border border-[#f4f1ea]/15 grid place-items-center font-serif-editorial italic text-[12px]">
                F
              </div>
              <div className="min-w-0">
                <div className="text-[12px] font-medium truncate">Home Server</div>
                <div className="font-mono-editorial text-[10px] text-[#6f6a62] flex items-center gap-1.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${offline ? 'bg-[#6f6a62]' : 'bg-[#86efac]'}`} />
                  {offline ? (
                    <span className="whitespace-nowrap tracking-[-0.02em]">{offlineLabel}</span>
                  ) : (
                    `${directories.filter((d) => d.enabled).length} sources live`
                  )}
                </div>
              </div>
            </div>
          </div>
        </aside>

        {/* Main Content Canvas — every view owns its own flush-left .folio-page container */}
        <main
          id="main-content"
          tabIndex={-1}
          className={`min-w-0 w-full focus:outline-none ${
            isLibraryCanvas
              ? 'flex-1 min-h-0 md:h-dvh overflow-hidden'
              : rows.length > 0
                ? 'pb-[calc(8.5rem+env(safe-area-inset-bottom,0px))] md:pb-24'
                : 'pb-[calc(6rem+env(safe-area-inset-bottom,0px))] md:pb-8'
          }`}
        >
          {activeClubId ? (
            <ClubView
              key={activeClubId}
              clubId={activeClubId}
              tab={clubTab}
              onSelectTab={(nextTab) => openClub(activeClubId, nextTab)}
              profile={clubProfile}
              profileLoaded={clubProfileLoaded}
              progressSyncVersion={clubProgressSyncVersion}
              books={books}
              onOpenProfileModal={() => setClubModal({ kind: 'profile' })}
              onOpenReader={(b) => setPreviewId(b.id)}
              onShelvePick={handleShelveClubPick}
              onClubUpdated={upsertClubSummary}
              onClubLeftOrDeleted={handleClubLeftOrDeleted}
              onNotify={notify}
              onRefreshClubs={async () => {
                await refreshClubs();
              }}
            />
          ) : (
            <>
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
                  timer={timer}
                  onOpenTimer={() => setTimerOpen(true)}
                  sendingId={activeSendingId}
                  sendingIds={sendingIds}
                  kindleConfigured={kindleConfigured}
                  canShareToClub={clubs.length > 0}
                  onShareMarginaliaToClub={(payload) => setShareToClubPayload(payload)}
                />
              )}

              {view === 'library' && (
                <Suspense fallback={<p className="p-8">Opening library…</p>}>
                  <LibraryCreator
                    onUpdateMarginalia={handleUpdateMarginalia}
                    kindleConfigured={kindleConfigured}
                    onAdded={added => commitBooks(prev => [...prev, ...added.filter(b => !prev.some(t => t.id === b.id))])}
                    books={books}
                    shelves={shelves}
                    activeBook={nowReadingBook}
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
                    onImported={(shelf, added) => {
                      setShelves(prev => prev.some(s => s.id === shelf.id) ? prev : [...prev, shelf]);
                      commitBooks(prev => {
                        const ids = new Set(prev.map(b => b.id));
                        return [...prev, ...added.filter(b => !ids.has(b.id))];
                      });
                      setSelectedShelfId(shelf.id);
                    }}
                    onDeleteShelf={handleDeleteShelf}
                    onOpenDig={() => goToView('dig')}
                    onOpenAddUpload={() => openAddMode('upload')}
                    onOpenAddCsv={() => openAddMode('csv')}
                    onOpenDirectories={() => goToView('directories')}
                    sendingId={activeSendingId}
                    sendingIds={sendingIds}
                  />
                </Suspense>
              )}

              {view === 'ledger' && (
                <LedgerView
                  books={books}
                  offline={offline}
                  onOpenBook={(b) => {
                    setActiveBookId(b.id);
                    goToView('journal');
                  }}
                  onQuickUpdateBook={handleQuickUpdateBook}
                  onReturnBook={(b) => handleQuickUpdateBook(b, { lent_to: '', lent_at: '' })}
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
                  modalSuspended={paletteOpen || timerOpen || Boolean(previewBook) || shareToClubOpen}
                  clubs={clubs}
                  onNominatedToClub={(clubName, bookTitle) => {
                    notify(`Nominated “${bookTitle}” in ${clubName}`);
                    refreshClubs();
                  }}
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
                  directories={directories}
                  onOpenDirectories={() => goToView('directories')}
                  modalSuspended={paletteOpen || timerOpen || Boolean(previewBook) || shareToClubOpen}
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
                  health={health}
                  onRefreshDirectories={async () => setDirectories(await api.getDirectories())}
                  onSaveSettings={async (patch) => {
                    const saved = await api.saveSettings(patch);
                    setSettings(saved);
                    api.getHealth().then(setHealth, () => {});
                  }}
                  onNotify={notify}
                  clubProfile={clubProfile}
                  clubAuthConfig={clubAuthConfig}
                  clubs={clubs}
                  onClubProfileUpdated={(profile) => {
                    setClubProfile(profile);
                    refreshClubs();
                  }}
                  onOpenClub={(clubId) => openClub(clubId, 'club')}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Desktop Top-Right Floating Now Reading Pill */}
      <NowReadingPill
        book={nowReadingBook}
        hidden={Boolean(previewBook)}
        onRead={(b) => setPreviewId(b.id)}
        onFind={handleFindBook}
        onEdit={(b) => setEditingId(b.id)}
        onQuickUpdate={handleQuickUpdateBook}
        onSaveMarginalia={handleUpdateMarginalia}
      />

      {/* Mobile Bottom Navigation (below 768px): flex bottom bar in Library canvas mode, fixed on scrolling routes */}
      {activeClubId ? (
        <nav
          aria-label="Book club navigation"
          className="md:hidden fixed inset-x-0 bottom-0 z-40 grid grid-cols-4 bg-[#12110f]/95 backdrop-blur-md border-t border-[#f4f1ea]/10 pt-1 pb-[calc(6px+env(safe-area-inset-bottom,0px))] pl-[max(0.25rem,env(safe-area-inset-left,0px))] pr-[max(0.25rem,env(safe-area-inset-right,0px))]"
        >
          {clubNavItems.map((item) => {
            const active = clubTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => openClub(activeClubId, item.id)}
                aria-current={active ? 'page' : undefined}
                className={`relative min-h-11 min-w-11 py-1 bg-transparent border-0 flex flex-col items-center justify-center gap-1 font-mono-editorial text-[10px] tracking-[0.03em] cursor-pointer ${
                  active ? 'text-[#f4f1ea]' : 'text-[#6f6a62]'
                }`}
              >
                <span className={`relative ${active ? 'text-[#e2729b]' : ''}`}>
                  {item.icon}
                  {item.badge !== undefined && (
                    <span
                      className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-[#e2729b]"
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      ) : (
        <nav
          aria-label="Primary navigation"
          className={`md:hidden ${isLibraryCanvas ? 'shrink-0 relative' : 'fixed inset-x-0 bottom-0'} z-40 grid grid-cols-5 bg-[#12110f]/95 backdrop-blur-md border-t border-[#f4f1ea]/10 pt-1 pb-[calc(6px+env(safe-area-inset-bottom,0px))] pl-[max(0.25rem,env(safe-area-inset-left,0px))] pr-[max(0.25rem,env(safe-area-inset-right,0px))]`}
        >
          {navItems
            .filter((item) => !item.desktopOnly)
            .map((item) => {
              const active =
                view === item.id ||
                (view === 'tbr' && item.id === 'dig') ||
                (view === 'ledger' && item.id === 'journal');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => goToView(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`min-h-11 min-w-11 py-1 bg-transparent border-0 flex flex-col items-center justify-center gap-1 font-mono-editorial text-[10px] tracking-[0.03em] cursor-pointer ${
                    active ? 'text-[#f4f1ea]' : 'text-[#6f6a62]'
                  }`}
                >
                  <span className={active ? 'text-[#e2729b]' : ''}>{item.icon}</span>
                  <span>{item.mobileLabel}</span>
                </button>
              );
            })}
        </nav>
      )}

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
          timer={timer}
          timerOpen={timerOpen}
          onToggleTimer={setTimerOpen}
          suspended={paletteOpen || shareToClubOpen}
          canShareToClub={clubs.length > 0}
          onShareToClub={(payload) => setShareToClubPayload(payload)}
          onProgressChange={handleReaderProgressChange}
        />
      )}

      {/* Standalone Reading Desk Timer dialog (when opened outside the Reader) */}
      {timerOpen && !previewBook && (
        <ReadingTimerDialog
          timer={timer}
          onClose={() => setTimerOpen(false)}
          suspended={paletteOpen || shareToClubOpen}
        />
      )}

      {/* Book Club Modals */}
      {shareToClubPayload && clubs.length > 0 && (
        <ShareToClubModal
          clubs={clubs}
          defaultClubId={activeClubId}
          initialQuote={shareToClubPayload.quote}
          initialChapter={shareToClubPayload.chapter}
          bookTitle={shareToClubPayload.bookTitle}
          suspended={paletteOpen}
          onShared={(clubName) => {
            setShareToClubPayload(null);
            notify(`Shared to ${clubName}`);
            refreshClubs();
          }}
          onClose={() => setShareToClubPayload(null)}
        />
      )}

      {/* Global ⌘K / Ctrl+K Bookshop Command Palette */}
      {paletteOpen && (
        <CommandPalette
          books={books}
          shelves={shelves}
          activeBook={previewBook || activeBook}
          readerOpen={Boolean(previewBook)}
          timer={timer}
          onSelectItem={handleCommandSelect}
          onDigQuery={(q) => {
            setEditingId(null);
            setAddOpen(false);
            setPreviewId(null);
            setTimerOpen(false);
            setShareToClubPayload(null);
            setClubModal(null);
            setDigCache(null);
            goToView('dig', q);
          }}
          onClose={() => setPaletteOpen(false)}
        />
      )}

      {clubModal?.kind === 'profile' && (
        <ClubProfileModal
          initialProfile={clubProfile}
          authConfig={clubAuthConfig}
          onSaved={(profile) => {
            setClubProfile(profile);
            clubProfileLoadedRef.current = true;
            setClubProfileLoaded(true);
            const next = clubModal.afterSave;
            if (next?.type === 'create') {
              setClubModal({ kind: 'create' });
            } else if (next?.type === 'join') {
              setClubModal({ kind: 'join', initialCode: next.code || '' });
            } else {
              setClubModal(null);
              notify('Saved reader profile');
            }
            refreshClubs();
          }}
          onClose={closeClubModal}
        />
      )}

      {clubModal?.kind === 'create' && (
        <CreateClubModal
          books={books}
          onCreated={(detail) => {
            upsertClubSummary(detail.club);
            setClubModal(null);
            openClub(detail.club.id, 'club');
            notify(`Created “${detail.club.name}”`);
          }}
          onClose={closeClubModal}
        />
      )}

      {clubModal?.kind === 'join' && (
        <JoinClubModal
          initialCode={clubModal.initialCode}
          onJoined={(detail) => {
            upsertClubSummary(detail.club);
            setClubModal(null);
            openClub(detail.club.id, 'club');
            notify(`Joined “${detail.club.name}”`);
          }}
          onClose={closeClubModal}
        />
      )}

      {/* Quiet Editorial Toast — clears mobile nav, top-right NowReadingPill, BatchBar & LibrarySlip */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`folio-toast ${
            toast.action ? 'pointer-events-auto' : 'pointer-events-none'
          } bg-[#f3efe8] text-[#171614] px-3.5 py-2.5 rounded-lg shadow-2xl font-mono-editorial text-[11px] border border-[#171614]/15 flex items-center gap-3`}
        >
          <span>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              onClick={toast.action.onClick}
              className="touch-target-sq min-h-11 min-w-11 md:min-h-0 md:min-w-0 inline-flex items-center justify-center -my-2.5 -mr-2 px-2.5 md:m-0 md:p-0 shrink-0 bg-transparent border-0 font-mono-editorial text-[11px] font-semibold uppercase tracking-[0.06em] text-[#a8385f] hover:text-[#171614] underline underline-offset-2 cursor-pointer transition-colors"
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
