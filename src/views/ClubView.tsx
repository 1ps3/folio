import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  BookmarkSimple,
  Books,
  CalendarBlank,
  ChatCircleText,
  Check,
  Copy,
  Crown,
  Eye,
  EyeSlash,
  GearSix,
  HandArrowDown,
  House,
  ListChecks,
  Lock,
  PaperPlaneTilt,
  Plus,
  Quotes,
  SignOut,
  Trash,
  Trophy,
  User,
  X
} from '@phosphor-icons/react';
import { ApiError, api, clubEventTypes, totalPollVotes } from '../api';
import { Book3D } from '../components/Book3D';
import { EditClubModal, NominateBookModal } from '../components/ClubModals';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { clothFrom } from '../cover';
import { isSameBook } from '../duplicates';
import { playShelfSlide } from '../foley';
import { clubInviteUrl, errorText, fileKind } from '../format';
import type {
  Book,
  ClubCopy,
  ClubDetail,
  ClubMessage,
  ClubPick,
  ClubPoll,
  ClubPollOption,
  ClubProfile,
  ClubSummary,
  ClubTab,
  ClubThread,
  ReadingStatus
} from '../types';

export interface ClubViewProps {
  clubId: string;
  tab: ClubTab;
  onSelectTab: (tab: ClubTab) => void;
  profile: ClubProfile | null;
  profileLoaded?: boolean;
  progressSyncVersion?: number;
  books: Book[];
  onOpenProfileModal: () => void;
  onOpenReader: (book: Book) => void;
  onShelvePick: (pick: ClubPick) => Promise<void>;
  onClubUpdated: (club: ClubSummary) => void;
  onClubLeftOrDeleted: (clubId: string) => void;
  onNotify: (msg: string) => void;
  onRefreshClubs: () => Promise<void>;
}

const POLL_FALLBACK_POLL_MS = 15_000;
const SSE_MAX_ERRORS = 3;

const CLUB_TAB_EYEBROW: Record<ClubTab, string> = {
  club: 'BOOK CLUB · HOME',
  chat: 'BOOK CLUB · CHAT',
  polls: 'BOOK CLUB · POLLS',
  shelf: 'BOOK CLUB · COPIES'
};

const fieldClass =
  'w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-xl px-3 py-2 text-[13px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b] transition-colors';

function clubSummarySignature(c: ClubSummary): string {
  return JSON.stringify([
    c.id,
    c.name,
    c.accent_color,
    c.invite_code,
    c.meeting_at,
    c.checkpoint_label,
    c.role,
    c.member_count,
    c.unread_count,
    c.my_progress,
    c.my_status,
    c.share_progress,
    c.current_pick?.title ?? '',
    c.current_pick?.author ?? '',
    c.current_pick?.cover_url ?? ''
  ]);
}

function sortThreads(threads: ClubThread[]): ClubThread[] {
  return [...threads].sort((a, b) => {
    if (a.is_general !== b.is_general) return a.is_general ? -1 : 1;
    if (a.min_progress_pct !== b.min_progress_pct) return a.min_progress_pct - b.min_progress_pct;
    return a.created_at.localeCompare(b.created_at);
  });
}

function sortPolls(polls: ClubPoll[]): ClubPoll[] {
  return [...polls].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    return b.created_at.localeCompare(a.created_at);
  });
}

function formatMessageTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(d);
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(d);
}

function initialOf(name: string): string {
  return (name.trim()[0] || 'R').toUpperCase();
}

function statusLabel(status: ReadingStatus): string {
  if (status === 'reading') return 'Reading';
  if (status === 'finished') return 'Finished';
  return 'Unread';
}

export function leadingOptionOf(poll: ClubPoll): ClubPollOption | null {
  const topVotes = Math.max(0, ...poll.options.map((option) => option.vote_count));
  if (topVotes === 0) return null;
  const leaders = poll.options.filter((option) => option.vote_count === topVotes);
  return leaders.length === 1 ? leaders[0] : null;
}

export const ClubView: React.FC<ClubViewProps> = ({
  clubId,
  tab,
  onSelectTab,
  profile,
  profileLoaded,
  progressSyncVersion = 0,
  books,
  onOpenProfileModal,
  onOpenReader,
  onShelvePick,
  onClubUpdated,
  onClubLeftOrDeleted,
  onNotify,
  onRefreshClubs
}) => {
  // ── Core Club Detail State ──
  const [detail, setDetail] = useState<ClubDetail | null>(null);
  const detailRef = useRef<ClubDetail | null>(null);
  detailRef.current = detail;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [liveMode, setLiveMode] = useState<'connecting' | 'live' | 'polling'>('connecting');

  // ── Header / Modal / Action State ──
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [turnedPick, setTurnedPick] = useState(false);
  const [shelvingPick, setShelvingPick] = useState(false);

  // ── Pacing State ──
  const [draftProgress, setDraftProgress] = useState(0);
  const [progressDirty, setProgressDirty] = useState(false);
  const [progressSaving, setProgressSaving] = useState(false);

  // ── Chat & Spoiler Shield State ──
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [mobileChatPane, setMobileChatPane] = useState<'threads' | 'messages'>('threads');
  const [peekedThreads, setPeekedThreads] = useState<ReadonlySet<string>>(() => new Set());
  const [messages, setMessages] = useState<ClubMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [newThreadMinPct, setNewThreadMinPct] = useState(25);
  const [creatingThread, setCreatingThread] = useState(false);
  const [msgBody, setMsgBody] = useState('');
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [quoteText, setQuoteText] = useState('');
  const [quoteChapter, setQuoteChapter] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);

  // ── Polls State ──
  const [newPollTitle, setNewPollTitle] = useState('');
  const [creatingPoll, setCreatingPoll] = useState(false);
  const [nominatePollId, setNominatePollId] = useState<string | null>(null);
  const [votingPollIds, setVotingPollIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmPromoteKey, setConfirmPromoteKey] = useState<string | null>(null);
  const [promotingPollId, setPromotingPollId] = useState<string | null>(null);
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());

  // ── Shelf Copies State ──
  const [copyBookId, setCopyBookId] = useState('');
  const [copyTitle, setCopyTitle] = useState('');
  const [copyAuthor, setCopyAuthor] = useState('');
  const [copyCondition, setCopyCondition] = useState('');
  const [creatingCopy, setCreatingCopy] = useState(false);
  const [lendingCopyId, setLendingCopyId] = useState<string | null>(null);
  const [lendingBorrower, setLendingBorrower] = useState('');
  const [confirmRemoveCopyId, setConfirmRemoveCopyId] = useState<string | null>(null);
  const [busyCopyIds, setBusyCopyIds] = useState<ReadonlySet<string>>(() => new Set());

  // ── Refs for Race Safety & Double-Submit Guards ──
  const activeClubIdRef = useRef(clubId);
  activeClubIdRef.current = clubId;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const selectedThreadIdRef = useRef<string | null>(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;
  const progressDirtyRef = useRef(progressDirty);
  progressDirtyRef.current = progressDirty;

  const detailReqRef = useRef(0);
  const messagesReqRef = useRef(0);
  const messagesThreadIdRef = useRef<string | null>(null);
  const markedSeenKeyRef = useRef('');
  const lastReportedClubSigRef = useRef('');
  const copyTimerRef = useRef<number | undefined>(undefined);
  const feedEndRef = useRef<HTMLDivElement>(null);

  const shelvingRef = useRef(false);
  const leavingRef = useRef(false);
  const progressSavingRef = useRef(false);
  const creatingThreadRef = useRef(false);
  const sendingMessageRef = useRef(false);
  const creatingPollRef = useRef(false);
  const votingPollsRef = useRef(new Set<string>());
  const promotingPollRef = useRef(false);
  const creatingCopyRef = useRef(false);
  const busyCopiesRef = useRef(new Set<string>());
  const markingSeenRef = useRef(false);

  const onClubUpdatedRef = useRef(onClubUpdated);
  onClubUpdatedRef.current = onClubUpdated;
  const onClubLeftOrDeletedRef = useRef(onClubLeftOrDeleted);
  onClubLeftOrDeletedRef.current = onClubLeftOrDeleted;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const onRefreshClubsRef = useRef(onRefreshClubs);
  onRefreshClubsRef.current = onRefreshClubs;
  const removedClubRef = useRef<string | null>(null);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  // ── Reset Per-Club Local State When Switching Clubs ──
  useEffect(() => {
    detailReqRef.current += 1;
    messagesReqRef.current += 1;
    messagesThreadIdRef.current = null;
    markedSeenKeyRef.current = '';
    lastReportedClubSigRef.current = '';
    removedClubRef.current = null;

    detailRef.current = null;
    setDetail(null);
    setLoading(true);
    setLoadError(null);
    setLiveMode('connecting');

    setCopiedInvite(false);
    setEditModalOpen(false);
    setConfirmLeave(false);
    setLeaving(false);
    leavingRef.current = false;
    setTurnedPick(false);
    setShelvingPick(false);
    shelvingRef.current = false;

    setDraftProgress(0);
    setProgressDirty(false);
    setProgressSaving(false);
    progressSavingRef.current = false;

    setSelectedThreadId(null);
    setMobileChatPane('threads');
    setPeekedThreads(new Set());
    setMessages([]);
    setMessagesLoading(false);
    setMessagesError(null);
    setNewThreadOpen(false);
    setNewThreadTitle('');
    setNewThreadMinPct(25);
    setCreatingThread(false);
    creatingThreadRef.current = false;
    setMsgBody('');
    setQuoteOpen(false);
    setQuoteText('');
    setQuoteChapter('');
    setSendingMessage(false);
    sendingMessageRef.current = false;

    setNewPollTitle('');
    setCreatingPoll(false);
    creatingPollRef.current = false;
    setNominatePollId(null);
    setVotingPollIds(new Set());
    votingPollsRef.current.clear();
    setConfirmPromoteKey(null);
    setPromotingPollId(null);
    promotingPollRef.current = false;

    setCopyBookId('');
    setCopyTitle('');
    setCopyAuthor('');
    setCopyCondition('');
    setCreatingCopy(false);
    creatingCopyRef.current = false;
    setLendingCopyId(null);
    setLendingBorrower('');
    setConfirmRemoveCopyId(null);
    setBusyCopyIds(new Set());
    busyCopiesRef.current.clear();
    markingSeenRef.current = false;
  }, [clubId]);

  // ── Race-Safe Club Detail Loader ──
  const fetchClubDetail = useCallback(
    async (targetClubId: string, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const ticket = ++detailReqRef.current;
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await api.getClub(targetClubId);
        if (ticket !== detailReqRef.current || activeClubIdRef.current !== targetClubId) return;
        detailRef.current = next;
        setDetail(next);
        setLoadError(null);
        if (!silent) setLoading(false);

        if (!progressDirtyRef.current && !progressSavingRef.current) {
          setDraftProgress(next.club.my_progress);
        }

        setSelectedThreadId((cur) => {
          if (cur && next.threads.some((t) => t.id === cur)) return cur;
          const general = next.threads.find((t) => t.is_general);
          return general?.id ?? next.threads[0]?.id ?? null;
        });

        const sig = clubSummarySignature(next.club);
        if (lastReportedClubSigRef.current && lastReportedClubSigRef.current !== sig) {
          onClubUpdatedRef.current(next.club);
        }
        lastReportedClubSigRef.current = sig;
      } catch (err) {
        if (ticket !== detailReqRef.current || activeClubIdRef.current !== targetClubId) return;
        const errCode =
          err instanceof ApiError ? (err.data as { code?: unknown } | undefined)?.code : undefined;
        const clubRevokedOrDeleted =
          err instanceof ApiError &&
          (err.status === 404 || (err.status === 403 && errCode !== 'CLUB_PROFILE_REQUIRED'));

        if (silent && clubRevokedOrDeleted) {
          if (removedClubRef.current !== targetClubId) {
            removedClubRef.current = targetClubId;
            detailRef.current = null;
            setDetail(null);
            setLoading(false);
            setLoadError('This book club is no longer available.');
            onNotifyRef.current('This book club is no longer available.');
            onClubLeftOrDeletedRef.current(targetClubId);
          }
          return;
        }

        if (!silent) {
          setLoadError(errorText(err, 'Could not load this book club.'));
          setLoading(false);
        }
      }
    },
    []
  );

  // Gate club fetch until profile check settles and a Book Club profile exists.
  const profileId = profile?.id ?? null;
  const profileDisplayName = profile?.display_name ?? '';
  const profileAvatarColor = profile?.avatar_color ?? '';
  const canFetchClub = profileLoaded !== false && Boolean(profileId);
  useEffect(() => {
    if (!canFetchClub) {
      detailReqRef.current += 1;
      if (profileLoaded !== false && !profileId) {
        detailRef.current = null;
        setDetail(null);
        setLoading(false);
        setLoadError(null);
      }
      return;
    }
    void fetchClubDetail(clubId, { silent: false });
  }, [clubId, canFetchClub, profileLoaded, profileId, fetchClubDetail]);

  // Refresh club detail when ReaderSheet syncs private-pacing progress in App.tsx.
  const prevProgressSyncRef = useRef(progressSyncVersion);
  useEffect(() => {
    if (progressSyncVersion === prevProgressSyncRef.current) return;
    prevProgressSyncRef.current = progressSyncVersion;
    if (!canFetchClub || progressSyncVersion <= 0) return;
    void fetchClubDetail(clubId, { silent: true });
  }, [clubId, canFetchClub, progressSyncVersion, fetchClubDetail]);

  // ── Race-Safe Thread Messages Loader ──
  const fetchThreadMessages = useCallback(
    async (
      targetClubId: string,
      threadId: string,
      opts?: { silent?: boolean; peek?: boolean }
    ) => {
      const silent = Boolean(opts?.silent);
      const peek = Boolean(opts?.peek);
      const ticket = ++messagesReqRef.current;
      if (!silent) {
        setMessagesLoading(true);
        setMessagesError(null);
      }
      try {
        const res = await api.getClubMessages(targetClubId, threadId, peek);
        if (
          ticket !== messagesReqRef.current ||
          activeClubIdRef.current !== targetClubId ||
          selectedThreadIdRef.current !== threadId
        ) {
          return;
        }
        setMessages(res.messages);
        messagesThreadIdRef.current = res.locked && !peek ? null : threadId;
        setMessagesError(null);
        if (!silent) setMessagesLoading(false);
        setDetail((prev) =>
          prev && prev.club.id === targetClubId
            ? {
                ...prev,
                threads: prev.threads.map((t) => (t.id === res.thread.id ? res.thread : t))
              }
            : prev
        );
      } catch (err) {
        if (
          ticket !== messagesReqRef.current ||
          activeClubIdRef.current !== targetClubId ||
          selectedThreadIdRef.current !== threadId
        ) {
          return;
        }
        if (!silent) {
          setMessagesError(errorText(err, 'Could not load messages for this thread.'));
          setMessagesLoading(false);
        }
      }
    },
    []
  );

  // Reset transient confirmations when switching tabs
  useEffect(() => {
    setConfirmLeave(false);
    setConfirmPromoteKey(null);
    setConfirmRemoveCopyId(null);
    setLendingCopyId(null);
    setLendingBorrower('');
  }, [tab]);

  // ── Derived Current-Club Slice (prevents flashing previous club on clubId change) ──
  const currentDetail = detail && detail.club.id === clubId ? detail : null;
  const hasLoadedClub = currentDetail !== null;
  const unreadCount = currentDetail?.club.unread_count ?? 0;

  // ── Mark Club Seen Cleanly When Visiting `club` or `chat` Tab ──
  const markSeenQuietly = useCallback(async (targetClubId: string) => {
    if (markingSeenRef.current) return;
    markingSeenRef.current = true;
    try {
      await api.markClubSeen(targetClubId);
      if (activeClubIdRef.current !== targetClubId) return;
      const current = detailRef.current;
      if (current && current.club.id === targetClubId && current.club.unread_count > 0) {
        const updatedClub: ClubSummary = { ...current.club, unread_count: 0 };
        detailRef.current = { ...current, club: updatedClub };
        setDetail((prev) =>
          prev && prev.club.id === targetClubId
            ? { ...prev, club: { ...prev.club, unread_count: 0 } }
            : prev
        );
        lastReportedClubSigRef.current = clubSummarySignature(updatedClub);
        onClubUpdatedRef.current(updatedClub);
        void onRefreshClubsRef.current().catch(() => {});
      }
    } catch {
      // Seen marker is best-effort; ignore transient network errors.
    } finally {
      markingSeenRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!hasLoadedClub) return;
    if (tab !== 'club' && tab !== 'chat') {
      markedSeenKeyRef.current = '';
      return;
    }
    const key = `${clubId}:${tab}`;
    if (markedSeenKeyRef.current === key && unreadCount === 0) return;
    markedSeenKeyRef.current = key;
    void markSeenQuietly(clubId);
  }, [clubId, tab, hasLoadedClub, unreadCount, markSeenQuietly]);

  // ── Active Thread Resolution & Message Fetching ──
  const activeThread = useMemo(() => {
    if (!currentDetail) return null;
    if (selectedThreadId) {
      const exact = currentDetail.threads.find((t) => t.id === selectedThreadId);
      if (exact) return exact;
    }
    return currentDetail.threads.find((t) => t.is_general) ?? currentDetail.threads[0] ?? null;
  }, [currentDetail, selectedThreadId]);

  const activeThreadId = activeThread?.id ?? null;
  const activeThreadPeeking =
    Boolean(activeThread?.locked_for_me) && Boolean(activeThreadId && peekedThreads.has(activeThreadId));
  const activeThreadLocked = Boolean(activeThread?.locked_for_me) && !activeThreadPeeking;
  const activeThreadLockedRef = useRef(activeThreadLocked);
  activeThreadLockedRef.current = activeThreadLocked;
  const activeThreadPeekingRef = useRef(activeThreadPeeking);
  activeThreadPeekingRef.current = activeThreadPeeking;

  // Refresh club detail (and open chat feed) when the user renames their profile or changes avatar color.
  const prevProfileMetaRef = useRef({
    id: profileId,
    name: profileDisplayName,
    color: profileAvatarColor
  });
  useEffect(() => {
    const prev = prevProfileMetaRef.current;
    prevProfileMetaRef.current = {
      id: profileId,
      name: profileDisplayName,
      color: profileAvatarColor
    };
    if (
      !canFetchClub ||
      !profileId ||
      prev.id !== profileId ||
      (prev.name === profileDisplayName && prev.color === profileAvatarColor)
    ) {
      return;
    }
    void fetchClubDetail(clubId, { silent: true });
    const tid = selectedThreadIdRef.current;
    if (tid && tabRef.current === 'chat' && !activeThreadLockedRef.current) {
      void fetchThreadMessages(clubId, tid, {
        silent: true,
        peek: activeThreadPeekingRef.current
      });
    }
  }, [
    clubId,
    canFetchClub,
    profileId,
    profileDisplayName,
    profileAvatarColor,
    fetchClubDetail,
    fetchThreadMessages
  ]);

  useEffect(() => {
    if (!hasLoadedClub || tab !== 'chat' || !activeThreadId) return;
    if (activeThreadLocked) {
      messagesReqRef.current += 1;
      messagesThreadIdRef.current = null;
      setMessages([]);
      setMessagesLoading(false);
      setMessagesError(null);
      return;
    }
    const alreadyLoaded = messagesThreadIdRef.current === activeThreadId;
    if (!alreadyLoaded) {
      setMessages([]);
    }
    void fetchThreadMessages(clubId, activeThreadId, {
      silent: alreadyLoaded,
      peek: activeThreadPeeking
    });
  }, [
    clubId,
    tab,
    hasLoadedClub,
    activeThreadId,
    activeThreadLocked,
    activeThreadPeeking,
    fetchThreadMessages
  ]);

  // Scroll to bottom when switching to a newly loaded thread or receiving new messages
  const lastMsgId = messages[messages.length - 1]?.id ?? '';
  useEffect(() => {
    if (tab === 'chat' && !activeThreadLocked && messages.length > 0) {
      feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [tab, activeThreadId, activeThreadLocked, lastMsgId, messages.length]);

  // ── Live Updates via SSE (`EventSource`) + 15s Visibility-Gated Fallback Polling ──
  useEffect(() => {
    if (!hasLoadedClub) return;
    let closed = false;
    let es: EventSource | null = null;
    let debounceTimer: number | undefined;
    let pollTimer: number | undefined;
    let fallbackActive = false;
    let sseErrors = 0;
    let needMessagesRefresh = false;

    const runRefresh = (withMessages: boolean) => {
      if (closed) return;
      void fetchClubDetail(clubId, { silent: true });
      const tid = selectedThreadIdRef.current;
      if (withMessages && tid && tabRef.current === 'chat' && !activeThreadLockedRef.current) {
        void fetchThreadMessages(clubId, tid, {
          silent: true,
          peek: activeThreadPeekingRef.current
        });
        if (document.visibilityState === 'visible') {
          void api.markClubSeen(clubId).catch(() => {});
        }
      }
    };

    const scheduleRefresh = (withMessages: boolean) => {
      if (closed) return;
      if (withMessages) needMessagesRefresh = true;
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        if (closed) return;
        const loadMsgs = needMessagesRefresh;
        needMessagesRefresh = false;
        runRefresh(loadMsgs);
      }, 180);
    };

    const stopPolling = () => {
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
        pollTimer = undefined;
      }
      fallbackActive = false;
    };

    const startFallbackPolling = () => {
      if (closed || fallbackActive) return;
      fallbackActive = true;
      setLiveMode('polling');
      pollTimer = window.setInterval(() => {
        if (closed || document.visibilityState !== 'visible') return;
        runRefresh(true);
      }, POLL_FALLBACK_POLL_MS);
    };

    const onVisibility = () => {
      if (closed || document.visibilityState !== 'visible') return;
      runRefresh(tabRef.current === 'chat');
    };
    document.addEventListener('visibilitychange', onVisibility);

    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(api.clubEventsUrl(clubId));
        es.addEventListener('open', () => {
          if (closed) return;
          sseErrors = 0;
          stopPolling();
          setLiveMode('live');
        });
        const onClubEvent = (ev: Event) => {
          if (closed) return;
          let payload: { type: string; club_id: string; thread_id?: string };
          try {
            payload = JSON.parse((ev as MessageEvent<string>).data);
          } catch {
            return;
          }
          if (payload?.club_id !== clubId || payload.type !== ev.type) return;
          const isMsgEvent = payload.type === 'message_created';
          const isMemberEvent = payload.type === 'member_updated';
          const matchesActiveThread =
            !payload.thread_id || payload.thread_id === selectedThreadIdRef.current;
          scheduleRefresh((isMsgEvent && matchesActiveThread) || isMemberEvent);
        };
        for (const type of clubEventTypes) es.addEventListener(type, onClubEvent);
        es.addEventListener('evicted', () => {
          if (closed) return;
          if (es) {
            es.close();
            es = null;
          }
          startFallbackPolling();
        });
        es.onerror = () => {
          if (closed) return;
          sseErrors += 1;
          startFallbackPolling();
          if (es && (es.readyState === EventSource.CLOSED || sseErrors >= SSE_MAX_ERRORS)) {
            es.close();
            es = null;
          }
        };
      } catch {
        startFallbackPolling();
      }
    } else {
      startFallbackPolling();
    }

    return () => {
      closed = true;
      window.clearTimeout(debounceTimer);
      stopPolling();
      document.removeEventListener('visibilitychange', onVisibility);
      if (es) {
        es.close();
        es = null;
      }
    };
  }, [clubId, hasLoadedClub, fetchClubDetail, fetchThreadMessages]);

  // ── Derived Data ──
  const club = currentDetail?.club ?? null;
  const members = currentDetail?.members ?? [];
  const threads = currentDetail?.threads ?? [];
  const polls = currentDetail?.polls ?? [];
  const copies = currentDetail?.copies ?? [];

  const matchedPickBook = useMemo(() => {
    const pick = club?.current_pick;
    if (!pick) return null;
    if (pick.book_id) {
      const byId = books.find((b) => b.id === pick.book_id);
      if (byId) return byId;
    }
    const matches = books.filter((b) =>
      isSameBook({ title: pick.title, author: pick.author || '', isbn: pick.isbn }, b)
    );
    return matches.find((b) => Boolean(b.epub_path)) ?? matches[0] ?? null;
  }, [books, club?.current_pick]);

  const openPolls = useMemo(() => polls.filter((p) => p.status === 'open'), [polls]);
  const closedPolls = useMemo(() => polls.filter((p) => p.status === 'closed'), [polls]);
  const availableCopiesCount = useMemo(
    () => copies.filter((c) => c.status === 'available').length,
    [copies]
  );

  const previewThreads = useMemo(() => {
    return [...threads]
      .sort((a, b) => {
        const at = a.last_message_at || a.created_at;
        const bt = b.last_message_at || b.created_at;
        return bt.localeCompare(at);
      })
      .slice(0, 3);
  }, [threads]);

  const previewPoll = openPolls[0] ?? polls[0] ?? null;

  const copyLibraryOptions = useMemo<FolioSelectOption[]>(
    () => [
      { value: '', label: 'Enter manually…' },
      ...books.map((b) => ({
        value: b.id,
        label: b.title,
        subtitle: b.author || undefined,
        dot: b.spine_color || '#7d1d1c'
      }))
    ],
    [books]
  );

  // ── Header Actions ──
  const handleCopyInvite = async () => {
    if (!club) return;
    const url = clubInviteUrl(club.invite_code);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedInvite(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedInvite(false), 2200);
    } catch {
      onNotify(`Invite link: ${url}`);
    }
  };

  const handleLeaveClub = async () => {
    if (!club || leavingRef.current) return;
    if (!confirmLeave) {
      setConfirmLeave(true);
      return;
    }
    const targetId = club.id;
    const targetName = club.name;
    leavingRef.current = true;
    setLeaving(true);
    try {
      const res = await api.leaveClub(targetId);
      onNotify(res.deleted ? `Left and closed “${targetName}”` : `Left “${targetName}”`);
      onClubLeftOrDeleted(targetId);
    } catch (err) {
      onNotify(errorText(err, 'Could not leave this book club.'));
      setConfirmLeave(false);
    } finally {
      leavingRef.current = false;
      setLeaving(false);
    }
  };

  const handleShelveCurrentPick = async () => {
    const pick = club?.current_pick;
    if (!pick || shelvingRef.current) return;
    shelvingRef.current = true;
    setShelvingPick(true);
    try {
      await onShelvePick(pick);
    } catch (err) {
      onNotify(errorText(err, 'Could not shelve the club pick.'));
    } finally {
      shelvingRef.current = false;
      setShelvingPick(false);
    }
  };

  // ── Pacing Update Handler ──
  const commitProgress = async (patch: {
    reading_progress?: number;
    reading_status?: ReadingStatus;
    share_progress?: boolean;
  }) => {
    if (!club || progressSavingRef.current) return;
    const targetId = club.id;
    progressSavingRef.current = true;
    setProgressSaving(true);
    try {
      const updatedMember = await api.updateClubProgress(targetId, patch);
      if (activeClubIdRef.current !== targetId) return;

      const current = detailRef.current;
      if (!current || current.club.id !== targetId) return;

      const nextPct = updatedMember.reading_progress ?? current.club.my_progress;
      const nextStatus = updatedMember.reading_status ?? current.club.my_status;
      const nextShare = updatedMember.share_progress;

      setDraftProgress(nextPct);
      setProgressDirty(false);

      const nextSummary: ClubSummary = {
        ...current.club,
        my_progress: nextPct,
        my_status: nextStatus,
        share_progress: nextShare
      };

      detailRef.current = {
        ...current,
        club: nextSummary,
        members: current.members.map((m) =>
          m.profile_id === updatedMember.profile_id ? updatedMember : m
        ),
        threads: current.threads.map((t) => ({
          ...t,
          locked_for_me: !t.is_general && t.min_progress_pct > nextPct
        }))
      };

      setDetail((prev) => {
        if (!prev || prev.club.id !== targetId) return prev;
        return {
          ...prev,
          club: {
            ...prev.club,
            my_progress: nextPct,
            my_status: nextStatus,
            share_progress: nextShare
          },
          members: prev.members.map((m) =>
            m.profile_id === updatedMember.profile_id ? updatedMember : m
          ),
          threads: prev.threads.map((t) => ({
            ...t,
            locked_for_me: !t.is_general && t.min_progress_pct > nextPct
          }))
        };
      });

      lastReportedClubSigRef.current = clubSummarySignature(nextSummary);
      onClubUpdatedRef.current(nextSummary);
      void onRefreshClubsRef.current().catch(() => {});
      void fetchClubDetail(targetId, { silent: true });
    } catch (err) {
      onNotify(errorText(err, 'Could not update your reading pace.'));
      if (club) {
        setDraftProgress(club.my_progress);
        setProgressDirty(false);
      }
    } finally {
      progressSavingRef.current = false;
      setProgressSaving(false);
    }
  };

  const handleStepProgress = (delta: number) => {
    if (!club || progressSavingRef.current) return;
    const nextPct = Math.max(0, Math.min(100, draftProgress + delta));
    setDraftProgress(nextPct);
    const nextStatus: ReadingStatus =
      nextPct === 100
        ? 'finished'
        : nextPct === 0
          ? 'unread'
          : club.my_status === 'unread' || club.my_status === 'finished'
            ? 'reading'
            : club.my_status;
    void commitProgress({ reading_progress: nextPct, reading_status: nextStatus });
  };

  const handleCommitSlider = () => {
    if (!club || !progressDirty || progressSavingRef.current) return;
    const nextPct = Math.max(0, Math.min(100, draftProgress));
    const nextStatus: ReadingStatus =
      nextPct === 100
        ? 'finished'
        : nextPct === 0
          ? 'unread'
          : club.my_status === 'unread' || club.my_status === 'finished'
            ? 'reading'
            : club.my_status;
    void commitProgress({ reading_progress: nextPct, reading_status: nextStatus });
  };

  const handleStatusChange = (nextStatus: ReadingStatus) => {
    if (!club || progressSavingRef.current) return;
    const patch: { reading_status: ReadingStatus; reading_progress?: number } = {
      reading_status: nextStatus
    };
    if (nextStatus === 'finished') {
      patch.reading_progress = 100;
      setDraftProgress(100);
    } else if (nextStatus === 'unread') {
      patch.reading_progress = 0;
      setDraftProgress(0);
    } else if (club.my_progress === 100) {
      patch.reading_progress = 95;
      setDraftProgress(95);
    }
    void commitProgress(patch);
  };

  // ── Thread & Chat Handlers ──
  const handleSelectThread = (thread: ClubThread) => {
    setSelectedThreadId(thread.id);
    setMobileChatPane('messages');
  };

  const handleTogglePeek = (threadId: string) => {
    setPeekedThreads((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  };

  const handleCreateThread = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newThreadTitle.trim();
    if (!club || !title || creatingThreadRef.current) return;
    const targetId = club.id;
    creatingThreadRef.current = true;
    setCreatingThread(true);
    try {
      const created = await api.createClubThread(targetId, {
        title,
        min_progress_pct: Math.max(0, Math.min(100, Math.round(newThreadMinPct)))
      });
      if (activeClubIdRef.current !== targetId) return;
      setDetail((prev) =>
        prev && prev.club.id === targetId
          ? { ...prev, threads: sortThreads([...prev.threads.filter((t) => t.id !== created.id), created]) }
          : prev
      );
      setSelectedThreadId(created.id);
      setMobileChatPane('messages');
      setNewThreadTitle('');
      setNewThreadMinPct(25);
      setNewThreadOpen(false);
      onNotify(`Created thread “${created.title}”`);
    } catch (err) {
      onNotify(errorText(err, 'Could not create that checkpoint thread.'));
    } finally {
      creatingThreadRef.current = false;
      setCreatingThread(false);
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!club || !activeThread || sendingMessageRef.current) return;
    const body = msgBody.trim();
    const qText = quoteOpen ? quoteText.trim() : '';
    const qChap = quoteOpen ? quoteChapter.trim() : '';
    if (!body && !qText) return;

    const targetClubId = club.id;
    const targetThreadId = activeThread.id;
    sendingMessageRef.current = true;
    setSendingMessage(true);
    try {
      const posted = await api.postClubMessage(targetClubId, targetThreadId, {
        body,
        ...(qText ? { quote_text: qText } : {}),
        ...(qText && qChap ? { quote_chapter: qChap } : {})
      });
      if (activeClubIdRef.current !== targetClubId) return;
      if (selectedThreadIdRef.current === targetThreadId) {
        setMessages((prev) => (prev.some((m) => m.id === posted.id) ? prev : [...prev, posted]));
      }
      const preview = (posted.body || posted.quote_text).replace(/\s+/g, ' ').trim().slice(0, 120);
      setDetail((prev) =>
        prev && prev.club.id === targetClubId
          ? {
              ...prev,
              threads: prev.threads.map((t) =>
                t.id === targetThreadId
                  ? {
                      ...t,
                      message_count: t.message_count + 1,
                      last_message_at: posted.created_at,
                      last_preview: preview
                    }
                  : t
              )
            }
          : prev
      );
      setMsgBody('');
      setQuoteText('');
      setQuoteChapter('');
      setQuoteOpen(false);
    } catch (err) {
      onNotify(errorText(err, 'Could not send message.'));
    } finally {
      sendingMessageRef.current = false;
      setSendingMessage(false);
    }
  };

  // ── Polls Handlers ──
  const handleCreatePoll = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newPollTitle.trim();
    if (!club || !title || creatingPollRef.current) return;
    const targetId = club.id;
    creatingPollRef.current = true;
    setCreatingPoll(true);
    try {
      const created = await api.createClubPoll(targetId, { title });
      if (activeClubIdRef.current !== targetId) return;
      setDetail((prev) =>
        prev && prev.club.id === targetId
          ? { ...prev, polls: sortPolls([created, ...prev.polls.filter((p) => p.id !== created.id)]) }
          : prev
      );
      setNewPollTitle('');
      onNotify(`Started poll “${created.title}”`);
    } catch (err) {
      onNotify(errorText(err, 'Could not create poll.'));
    } finally {
      creatingPollRef.current = false;
      setCreatingPoll(false);
    }
  };

  const handleVotePoll = async (poll: ClubPoll, optionId: string) => {
    if (!club || poll.status !== 'open' || votingPollsRef.current.has(poll.id)) return;
    const targetId = club.id;
    const isUnvoting = poll.my_vote_option_id === optionId;
    votingPollsRef.current.add(poll.id);
    setVotingPollIds(new Set(votingPollsRef.current));
    try {
      const updated = isUnvoting
        ? await api.unvoteClubPoll(targetId, poll.id)
        : await api.voteClubPoll(targetId, poll.id, optionId);
      if (activeClubIdRef.current !== targetId) return;
      setDetail((prev) =>
        prev && prev.club.id === targetId
          ? { ...prev, polls: prev.polls.map((p) => (p.id === updated.id ? updated : p)) }
          : prev
      );
    } catch (err) {
      onNotify(
        errorText(err, isUnvoting ? 'Could not remove your vote.' : 'Could not record your vote.')
      );
    } finally {
      votingPollsRef.current.delete(poll.id);
      setVotingPollIds(new Set(votingPollsRef.current));
    }
  };

  const handlePromotePoll = async (poll: ClubPoll, optionId?: string) => {
    if (!club || club.role !== 'host' || promotingPollRef.current) return;
    const confirmKey = optionId ? `${poll.id}:${optionId}` : poll.id;
    if (confirmPromoteKey !== confirmKey) {
      setConfirmPromoteKey(confirmKey);
      return;
    }
    const targetId = club.id;
    promotingPollRef.current = true;
    setPromotingPollId(poll.id);
    try {
      const res = await api.promoteClubPoll(targetId, poll.id, optionId);
      if (activeClubIdRef.current !== targetId) return;
      setDetail((prev) =>
        prev && prev.club.id === targetId
          ? {
              ...prev,
              club: res.club,
              polls: sortPolls(prev.polls.map((p) => (p.id === res.poll.id ? res.poll : p)))
            }
          : prev
      );
      lastReportedClubSigRef.current = clubSummarySignature(res.club);
      onClubUpdated(res.club);
      setConfirmPromoteKey(null);
      onNotify(
        res.club.current_pick
          ? `Promoted “${res.club.current_pick.title}” to Club Pick`
          : 'Updated Club Pick'
      );
    } catch (err) {
      onNotify(errorText(err, 'Could not promote that poll winner.'));
      setConfirmPromoteKey(null);
    } finally {
      promotingPollRef.current = false;
      setPromotingPollId(null);
    }
  };

  // ── Shelf Copies Handlers ──
  const handleCreateCopy = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = copyTitle.trim();
    if (!club || !title || creatingCopyRef.current) return;
    const targetId = club.id;
    creatingCopyRef.current = true;
    setCreatingCopy(true);
    try {
      const created = await api.createClubCopy(targetId, {
        book_id: copyBookId || null,
        title,
        author: copyAuthor.trim(),
        condition_note: copyCondition.trim()
      });
      if (activeClubIdRef.current !== targetId) return;
      setDetail((prev) =>
        prev && prev.club.id === targetId
          ? { ...prev, copies: [created, ...prev.copies.filter((c) => c.id !== created.id)] }
          : prev
      );
      setCopyBookId('');
      setCopyTitle('');
      setCopyAuthor('');
      setCopyCondition('');
      onNotify(`Shared “${created.title}” on the club shelf`);
    } catch (err) {
      onNotify(errorText(err, 'Could not share that physical copy.'));
    } finally {
      creatingCopyRef.current = false;
      setCreatingCopy(false);
    }
  };

  const runCopyAction = async (copyId: string, fn: () => Promise<void>) => {
    if (busyCopiesRef.current.has(copyId)) return;
    busyCopiesRef.current.add(copyId);
    setBusyCopyIds(new Set(busyCopiesRef.current));
    try {
      await fn();
    } finally {
      busyCopiesRef.current.delete(copyId);
      setBusyCopyIds(new Set(busyCopiesRef.current));
    }
  };

  const handleBorrowCopy = (copy: ClubCopy, borrowerOverride?: string) => {
    if (!club) return;
    const targetId = club.id;
    void runCopyAction(copy.id, async () => {
      try {
        const updated = await api.updateClubCopy(targetId, copy.id, {
          status: 'lent',
          ...(borrowerOverride ? { borrower_name: borrowerOverride } : {})
        });
        if (activeClubIdRef.current !== targetId) return;
        setDetail((prev) =>
          prev && prev.club.id === targetId
            ? { ...prev, copies: prev.copies.map((c) => (c.id === updated.id ? updated : c)) }
            : prev
        );
        setLendingCopyId(null);
        setLendingBorrower('');
        onNotify(`Marked “${updated.title}” lent to ${updated.borrower_name}`);
      } catch (err) {
        onNotify(errorText(err, 'Could not borrow that copy.'));
      }
    });
  };

  const handleReturnCopy = (copy: ClubCopy) => {
    if (!club) return;
    const targetId = club.id;
    void runCopyAction(copy.id, async () => {
      try {
        const updated = await api.updateClubCopy(targetId, copy.id, { status: 'available' });
        if (activeClubIdRef.current !== targetId) return;
        setDetail((prev) =>
          prev && prev.club.id === targetId
            ? { ...prev, copies: prev.copies.map((c) => (c.id === updated.id ? updated : c)) }
            : prev
        );
        onNotify(`Marked “${updated.title}” returned`);
      } catch (err) {
        onNotify(errorText(err, 'Could not mark that copy returned.'));
      }
    });
  };

  const handleRemoveCopy = (copy: ClubCopy) => {
    if (!club) return;
    if (confirmRemoveCopyId !== copy.id) {
      setConfirmRemoveCopyId(copy.id);
      return;
    }
    const targetId = club.id;
    void runCopyAction(copy.id, async () => {
      try {
        await api.deleteClubCopy(targetId, copy.id);
        if (activeClubIdRef.current !== targetId) return;
        setDetail((prev) =>
          prev && prev.club.id === targetId
            ? { ...prev, copies: prev.copies.filter((c) => c.id !== copy.id) }
            : prev
        );
        setConfirmRemoveCopyId(null);
        onNotify(`Removed “${copy.title}” from club copies`);
      } catch (err) {
        onNotify(errorText(err, 'Could not remove that copy.'));
        setConfirmRemoveCopyId(null);
      }
    });
  };

  // ── Missing Profile / Loading / Error States ──
  if (profileLoaded !== false && !profile) {
    return (
      <section className="folio-page">
        <header className="folio-page-header">
          <div>
            <div className="folio-eyebrow">BOOK CLUB IDENTITY</div>
            <h1 className="folio-page-title">Set up your reader profile</h1>
          </div>
        </header>
        <div className="max-w-lg rounded-2xl bg-[#1e1d1b]/70 border border-[#f4f1ea]/10 p-6 flex flex-col gap-3.5">
          <p className="m-0 font-serif-editorial italic text-[17px] text-[#f4f1ea] leading-snug">
            Introduce yourself to the club before opening the reading room.
          </p>
          <p className="m-0 text-[13.5px] text-[#8f887d] leading-relaxed">
            Pick a display name and cloth avatar so your pacing, spoiler unlocks, poll votes, and
            shared copies stay tied to you on this Folio server.
          </p>
          <div className="flex items-center gap-2.5 flex-wrap pt-1">
            <button
              type="button"
              onClick={onOpenProfileModal}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors"
            >
              <User size={14} weight="bold" />
              <span>Create reader profile</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (!club && (profileLoaded === false || loading || !loadError)) {
    return (
      <section className="folio-page">
        <header className="folio-page-header">
          <div>
            <div className="folio-eyebrow">BOOK CLUB</div>
            <div className="h-[30px] md:h-[36px] w-52 rounded-lg bg-[#1e1d1b] animate-pulse" />
          </div>
        </header>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6">
          <div className="h-56 md:col-span-3 rounded-2xl bg-[#1e1d1b]/60 animate-pulse" />
          <div className="h-36 rounded-2xl bg-[#1e1d1b]/45 animate-pulse" />
          <div className="h-36 rounded-2xl bg-[#1e1d1b]/45 animate-pulse" />
          <div className="h-36 rounded-2xl bg-[#1e1d1b]/45 animate-pulse" />
        </div>
      </section>
    );
  }

  if (!club) {
    return (
      <section className="folio-page">
        <header className="folio-page-header">
          <div>
            <div className="folio-eyebrow">BOOK CLUB</div>
            <h1 className="folio-page-title">Could not open club</h1>
          </div>
        </header>
        <div className="max-w-lg rounded-2xl bg-[#1e1d1b]/70 border border-[#f4f1ea]/10 p-6 flex flex-col gap-3">
          <p className="m-0 text-[14px] text-[#c9c4ba] leading-relaxed">
            {loadError || 'This book club is unavailable or you are no longer a member.'}
          </p>
          <div className="flex items-center gap-2.5 flex-wrap pt-1">
            <button
              type="button"
              onClick={() => void fetchClubDetail(clubId, { silent: false })}
              className="h-9 px-3.5 rounded-xl bg-[#262421] hover:bg-[#2f2c28] border border-[#f4f1ea]/14 text-[#f4f1ea] text-[12.5px] cursor-pointer transition-colors"
            >
              Try again
            </button>
          </div>
        </div>
      </section>
    );
  }

  const subTabs: ReadonlyArray<{ id: ClubTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'club', label: 'Club', icon: <House size={14} /> },
    {
      id: 'chat',
      label: 'Chat',
      icon: <ChatCircleText size={14} />,
      badge: club.unread_count > 0 ? club.unread_count : undefined
    },
    {
      id: 'polls',
      label: 'Polls',
      icon: <ListChecks size={14} />,
      badge: openPolls.length > 0 ? openPolls.length : undefined
    },
    {
      id: 'shelf',
      label: 'Shelf',
      icon: <Books size={14} />,
      badge: availableCopiesCount > 0 ? availableCopiesCount : undefined
    }
  ];

  const pick = club.current_pick;
  const pickSpineDark =
    pick?.spine_dark || (pick?.spine_color ? clothFrom(pick.spine_color)?.[1] : undefined) || '#430d0c';

  return (
    <section className="folio-page">
      {/* ══════════════════════════════════════════════════
          CLUB HEADER & SUB-TAB NAVIGATION
      ══════════════════════════════════════════════════ */}
      <header className="folio-page-header">
        <div className="min-w-0 flex-1">
          <div className="folio-eyebrow flex items-center gap-2 whitespace-nowrap truncate">
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor: club.accent_color || '#e2729b',
                boxShadow: `0 0 0 2px ${club.accent_color || '#e2729b'}26`
              }}
            />
            <span className="truncate">{CLUB_TAB_EYEBROW[tab]}</span>
          </div>
          <h1 className="folio-page-title truncate">{club.name}</h1>
        </div>
      </header>

      {/* Club Actions + Desktop Sub-tab Pills Strip */}
      <div className="flex flex-col gap-3 mb-5 md:mb-6">
        <div className="flex items-center justify-between gap-2.5 flex-wrap">
          <div
            role="tablist"
            aria-label="Book club sections"
            className="hidden md:inline-flex items-center gap-1 p-1 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10 overflow-x-auto max-w-full no-scrollbar"
          >
            {subTabs.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onSelectTab(item.id)}
                  className={`touch-target inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border-0 text-[12.5px] cursor-pointer whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-[#262421] text-[#f4f1ea] font-medium shadow-sm'
                      : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
                  }`}
                >
                  <span className={active ? 'text-[#e2729b]' : 'opacity-75'}>{item.icon}</span>
                  <span>{item.label}</span>
                  {item.badge !== undefined && (
                    <span
                      className={`font-mono-editorial text-[10px] px-1.5 py-0.5 rounded-full leading-none ${
                        item.id === 'chat' && club.unread_count > 0
                          ? 'bg-[#a8385f] text-[#f4f1ea]'
                          : 'bg-[#f4f1ea]/10 text-[#c9c4ba]'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={handleCopyInvite}
              className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] tracking-[0.04em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              {copiedInvite ? <Check size={13} className="text-[#7fa886]" /> : <Copy size={13} />}
              <span>{copiedInvite ? 'Copied ✓' : 'Copy Invite Link'}</span>
            </button>

            {club.role === 'host' && (
              <button
                type="button"
                onClick={() => setEditModalOpen(true)}
                className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] tracking-[0.04em] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                <GearSix size={13} className="text-[#e2729b]" />
                <span>Edit club</span>
              </button>
            )}

            {confirmLeave ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={leaving}
                  onClick={handleLeaveClub}
                  className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b] font-mono-editorial text-[10.5px] tracking-[0.04em] text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50"
                >
                  <SignOut size={13} />
                  <span>{leaving ? 'Leaving…' : 'Confirm leave'}</span>
                </button>
                <button
                  type="button"
                  disabled={leaving}
                  onClick={() => setConfirmLeave(false)}
                  aria-label="Cancel leaving club"
                  className="touch-target-sq w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-lg bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  <X size={13} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleLeaveClub}
                className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-transparent hover:bg-[#1e1d1b] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] tracking-[0.04em] text-[#8f887d] hover:text-[#e2729b] hover:border-[#e2729b]/40 cursor-pointer transition-colors"
              >
                <SignOut size={13} />
                <span>Leave club</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center gap-2 h-8 px-2.5 rounded-full bg-[#12110f] border border-[#f4f1ea]/10 font-mono-editorial text-[10px] tracking-[0.08em] uppercase text-[#8f887d]">
            <span>
              {club.member_count} {club.member_count === 1 ? 'reader' : 'readers'}
            </span>
            <span aria-hidden="true" className="text-[#f4f1ea]/20">
              ·
            </span>
            <span className={club.role === 'host' ? 'text-[#e2729b]' : 'text-[#c9c4ba]'}>
              {club.role === 'host' ? 'Host' : 'Member'}
            </span>
            <span aria-hidden="true" className="text-[#f4f1ea]/20">
              ·
            </span>
            <span className="inline-flex items-center gap-1.5 text-[#c9c4ba]">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  liveMode === 'live'
                    ? 'bg-[#7fa886]'
                    : liveMode === 'polling'
                      ? 'bg-[#d4a854]'
                      : 'bg-[#6f6a62]'
                }`}
              />
              <span>
                {liveMode === 'live' ? 'Live' : liveMode === 'polling' ? 'Sync' : 'Connecting'}
              </span>
            </span>
          </div>

          {profile && (
            <button
              type="button"
              onClick={onOpenProfileModal}
              title="Edit your reader profile"
              className="touch-target inline-flex items-center gap-2 h-11 md:h-8 pl-2 md:pl-1.5 pr-3 rounded-full bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/10 text-[12px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
            >
              <span
                className="w-5 h-5 rounded-full grid place-items-center font-serif-editorial italic text-[11px] font-semibold text-[#171614]"
                style={{ backgroundColor: profile.avatar_color || '#e2729b' }}
              >
                {initialOf(profile.display_name)}
              </span>
              <span className="max-w-[140px] truncate">{profile.display_name}</span>
            </button>
          )}
        </div>
      </div>

      {/* ══════════════════════════════════════════════════
          SUB-VIEW 1: CLUB HOME
      ══════════════════════════════════════════════════ */}
      {tab === 'club' && (
        <div className="flex flex-col gap-7">
          {/* Current Club Pick Hero Card */}
          <div className="rounded-2xl bg-[#1e1d1b]/65 border border-[#f4f1ea]/10 p-5 sm:p-7">
            {pick ? (
              <div className="grid grid-cols-1 sm:grid-cols-[200px_minmax(0,1fr)] md:grid-cols-1 lg:grid-cols-[200px_minmax(0,1fr)] gap-6 sm:gap-9 md:gap-6 lg:gap-9 items-center text-center sm:text-left md:text-center lg:text-left">
                <div className="flex flex-col items-center gap-1.5">
                  <Book3D
                    title={pick.title}
                    author={pick.author}
                    coverUrl={pick.cover_url || undefined}
                    spineColor={pick.spine_color || '#7d1d1c'}
                    spineDark={pickSpineDark}
                    pages={pick.pages || 320}
                    size="md"
                    pose={turnedPick ? 'turned' : 'hero'}
                    onClick={() => {
                      playShelfSlide();
                      setTurnedPick((v) => !v);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      playShelfSlide();
                      setTurnedPick((v) => !v);
                    }}
                    className="touch-target min-h-11 md:min-h-0 inline-flex items-center bg-transparent border-0 cursor-pointer font-mono-editorial text-[10px] tracking-[0.09em] uppercase text-[#6f6a62] hover:text-[#c9c4ba] py-1 px-3 md:px-2 transition-colors"
                  >
                    {turnedPick ? 'Show front cover ↻' : 'Inspect spine ↻'}
                  </button>
                </div>

                <div className="flex flex-col gap-2 min-w-0">
                  <div className="font-mono-editorial text-[10.5px] tracking-[0.14em] uppercase text-[#e2729b]">
                    CURRENT CLUB PICK
                    {pick.year ? ` · ${pick.year}` : ''}
                    {pick.pages ? ` · ${pick.pages} PAGES` : ''}
                  </div>

                  <h2 className="font-serif-editorial italic font-normal text-[30px] sm:text-[38px] leading-[1.06] tracking-[-0.02em] text-[#f4f1ea] m-0">
                    {pick.title}
                  </h2>

                  {pick.author && (
                    <div className="text-[14px] text-[#c9c4ba]">
                      {pick.author}
                      {pick.source_name ? (
                        <span className="text-[#6f6a62]"> · {pick.source_name}</span>
                      ) : null}
                    </div>
                  )}

                  {(club.meeting_at || club.checkpoint_label) && (
                    <div className="flex items-center justify-center sm:justify-start md:justify-center lg:justify-start gap-2 flex-wrap pt-1">
                      {club.meeting_at && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#12110f] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] text-[#e4cfa5]">
                          <CalendarBlank size={12} />
                          <span>{club.meeting_at}</span>
                        </span>
                      )}
                      {club.checkpoint_label && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#a8385f]/15 border border-[#e2729b]/35 font-mono-editorial text-[10.5px] text-[#f4f1ea]">
                          <BookmarkSimple size={12} className="text-[#e2729b]" />
                          <span>{club.checkpoint_label}</span>
                        </span>
                      )}
                    </div>
                  )}

                  <div className="flex items-center justify-center sm:justify-start md:justify-center lg:justify-start gap-3 flex-wrap pt-3">
                    {matchedPickBook?.epub_path ? (
                      fileKind(matchedPickBook) === 'PDF' ? (
                        <a
                          href={api.fileUrl(matchedPickBook.id, true)}
                          target="_blank"
                          rel="noreferrer"
                          className="touch-target inline-flex items-center gap-2 h-11 md:h-10 px-5 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[13px] font-medium no-underline cursor-pointer transition-colors"
                        >
                          <BookOpen size={15} weight="bold" />
                          <span>Open PDF</span>
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onOpenReader(matchedPickBook)}
                          className="touch-target inline-flex items-center gap-2 h-11 md:h-10 px-5 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[13px] font-medium cursor-pointer transition-colors"
                        >
                          <BookOpen size={15} weight="bold" />
                          <span>Read</span>
                        </button>
                      )
                    ) : matchedPickBook ? (
                      <span className="inline-flex items-center gap-1.5 h-11 md:h-10 px-4 rounded-xl bg-[#7fa886]/15 border border-[#7fa886]/35 font-mono-editorial text-[11px] tracking-[0.06em] uppercase text-[#a6cca9]">
                        <Check size={14} weight="bold" />
                        <span>On your shelf</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={shelvingPick}
                        onClick={handleShelveCurrentPick}
                        className="touch-target inline-flex items-center gap-2 h-11 md:h-10 px-5 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[13px] font-medium cursor-pointer transition-colors disabled:opacity-50"
                      >
                        <Plus size={15} weight="bold" />
                        <span>{shelvingPick ? 'Shelving…' : 'Shelve copy'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onSelectTab('chat')}
                      className="touch-target inline-flex items-center gap-1.5 h-11 md:h-10 px-4 rounded-xl bg-[#12110f] hover:bg-[#262421] border border-[#f4f1ea]/12 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                    >
                      <ChatCircleText size={14} />
                      <span>Join discussion</span>
                    </button>

                    {club.role === 'host' && (
                      <button
                        type="button"
                        onClick={() => setEditModalOpen(true)}
                        className="touch-target min-h-11 md:min-h-0 inline-flex items-center bg-transparent border-0 text-[12px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                      >
                        <span className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-0.5">Change pick</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#6f6a62] mb-1.5">
                    CURRENT CLUB PICK
                  </div>
                  <h2 className="font-serif-editorial italic font-normal text-[26px] text-[#f4f1ea] m-0">
                    No book on the table yet.
                  </h2>
                  <p className="mt-1.5 mb-0 text-[13.5px] text-[#8f887d] max-w-xl">
                    {club.role === 'host'
                      ? 'Choose a book directly from your shelves or open a poll so everyone can nominate the next read.'
                      : 'Wait for your host to set a pick, or kick off a poll to nominate books together.'}
                  </p>
                </div>
                <div className="flex items-center gap-2.5 flex-wrap shrink-0">
                  {club.role === 'host' && (
                    <button
                      type="button"
                      onClick={() => setEditModalOpen(true)}
                      className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors"
                    >
                      Set a pick
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onSelectTab('polls')}
                    className="touch-target h-11 md:h-9 px-4 rounded-xl bg-[#12110f] hover:bg-[#262421] border border-[#f4f1ea]/14 text-[#f4f1ea] text-[12.5px] cursor-pointer transition-colors"
                  >
                    Start a poll →
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Opt-in Member Pacing Strip */}
          <div className="border-t border-[#f4f1ea]/10 pt-6 flex flex-col gap-5">
            <div className="flex items-baseline justify-between gap-3 flex-wrap">
              <div>
                <div className="folio-eyebrow">READING PACE &amp; SPOILER UNLOCKS</div>
                <h3 className="font-serif-editorial italic font-normal text-[22px] text-[#f4f1ea] m-0">
                  Club pacing
                </h3>
              </div>
              <span className="font-mono-editorial text-[10.5px] text-[#8f887d]">
                Your progress unlocks spoiler-gated chat threads
              </span>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-5">
              {/* Your Own Progress Control */}
              <div className="rounded-2xl bg-[#1e1d1b]/65 border border-[#f4f1ea]/10 p-4 sm:p-5 flex flex-col gap-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                      YOUR PROGRESS
                    </span>
                    {progressSaving && (
                      <span className="font-mono-editorial text-[10px] text-[#e2729b]">Saving…</span>
                    )}
                  </div>
                  <span className="font-mono-editorial text-[18px] font-semibold text-[#f4f1ea] tabular-nums">
                    {draftProgress}%
                  </span>
                </div>

                {/* Slider + Stepper */}
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={progressSaving || draftProgress <= 0}
                    onClick={() => handleStepProgress(-5)}
                    aria-label="Decrease reading progress by 5 percent"
                    className="touch-target-sq h-11 min-w-11 md:h-8 md:min-w-0 px-2.5 rounded-lg bg-[#12110f] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[11px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer disabled:opacity-35 transition-colors"
                  >
                    −5%
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={draftProgress}
                    disabled={progressSaving}
                    aria-label="Your reading progress percentage"
                    onChange={(e) => {
                      setDraftProgress(Number(e.target.value));
                      setProgressDirty(true);
                    }}
                    onPointerUp={handleCommitSlider}
                    onTouchEnd={handleCommitSlider}
                    onKeyUp={(e) => {
                      if (
                        e.key === 'ArrowLeft' ||
                        e.key === 'ArrowRight' ||
                        e.key === 'ArrowUp' ||
                        e.key === 'ArrowDown' ||
                        e.key === 'Home' ||
                        e.key === 'End'
                      ) {
                        handleCommitSlider();
                      }
                    }}
                    onBlur={handleCommitSlider}
                    className="flex-1 accent-[#e2729b] cursor-pointer"
                  />
                  <button
                    type="button"
                    disabled={progressSaving || draftProgress >= 100}
                    onClick={() => handleStepProgress(5)}
                    aria-label="Increase reading progress by 5 percent"
                    className="touch-target-sq h-11 min-w-11 md:h-8 md:min-w-0 px-2.5 rounded-lg bg-[#12110f] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[11px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer disabled:opacity-35 transition-colors"
                  >
                    +5%
                  </button>
                </div>

                {progressDirty && (
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      disabled={progressSaving}
                      onClick={handleCommitSlider}
                      className="touch-target h-11 md:h-7 px-3.5 md:px-3 rounded-lg bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] font-mono-editorial text-[10.5px] cursor-pointer transition-colors disabled:opacity-50"
                    >
                      Save {draftProgress}%
                    </button>
                  </div>
                )}

                {/* Reading Status Switcher (Folio editorial tabs) */}
                <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                  <div className="folio-status-tabs" role="group" aria-label="Your reading status">
                    {(['unread', 'reading', 'finished'] as ReadingStatus[]).map((st) => {
                      const active = club.my_status === st;
                      return (
                        <button
                          key={st}
                          type="button"
                          data-status={st}
                          aria-pressed={active}
                          disabled={progressSaving}
                          onClick={() => handleStatusChange(st)}
                        >
                          {statusLabel(st)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Share Progress Opt-In Toggle */}
                <div className="flex items-center justify-between gap-3 pt-3 border-t border-[#f4f1ea]/10">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[#f4f1ea]">
                      Share progress with club
                    </div>
                    <div className="text-[11px] text-[#8f887d]">
                      {club.share_progress
                        ? 'Clubmates can see your progress bar'
                        : 'Private — your % still unlocks spoiler shields for you'}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={club.share_progress}
                    aria-label="Share progress with club"
                    disabled={progressSaving}
                    onClick={() => void commitProgress({ share_progress: !club.share_progress })}
                    className="touch-target-sq relative shrink-0 min-w-11 min-h-11 md:min-h-6 inline-flex items-center justify-center bg-transparent border-0 p-0 cursor-pointer disabled:opacity-50"
                  >
                    <span
                      className={`relative block w-11 h-6 rounded-full border transition-colors ${
                        club.share_progress
                          ? 'bg-[#a8385f] border-[#e2729b]/60'
                          : 'bg-[#12110f] border-[#f4f1ea]/20'
                      }`}
                    >
                      <span
                        className={`block w-4 h-4 mt-[3px] rounded-full bg-[#f4f1ea] transition-transform ${
                          club.share_progress ? 'translate-x-5' : 'translate-x-0.5'
                        }`}
                      />
                    </span>
                  </button>
                </div>
              </div>

              {/* Member Pacing List */}
              <div className="rounded-2xl bg-[#12110f]/80 border border-[#f4f1ea]/10 p-4 sm:p-5 flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                    MEMBERS ({members.length})
                  </span>
                  <button
                    type="button"
                    onClick={onOpenProfileModal}
                    className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1 bg-transparent border-0 px-1 md:p-0 font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#8f887d] hover:text-[#e2729b] cursor-pointer transition-colors"
                  >
                    <User size={11} />
                    <span>Edit profile</span>
                  </button>
                </div>

                <div className="flex flex-col gap-2.5 max-h-[260px] overflow-y-auto pr-1">
                  {members.map((member) => {
                    const isPrivateForOthers = member.is_me && !member.share_progress;
                    return (
                      <div
                        key={member.profile_id}
                        className="flex items-center gap-3 py-1.5 border-b border-[#f4f1ea]/[0.06] last:border-b-0"
                      >
                        <div
                          className="w-7 h-7 rounded-full grid place-items-center font-serif-editorial italic text-[13px] font-semibold text-[#171614] shrink-0"
                          style={{ backgroundColor: member.avatar_color || '#e2729b' }}
                        >
                          {initialOf(member.display_name)}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[13px] font-medium text-[#f4f1ea] truncate">
                                {member.display_name}
                              </span>
                              {member.is_me && (
                                <span className="font-mono-editorial text-[9px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded bg-[#f4f1ea]/10 text-[#c9c4ba] shrink-0">
                                  You
                                </span>
                              )}
                              {member.role === 'host' && (
                                <span className="inline-flex items-center gap-0.5 font-mono-editorial text-[9px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded bg-[#a8385f]/20 text-[#e2729b] shrink-0">
                                  <Crown size={9} weight="fill" />
                                  Host
                                </span>
                              )}
                            </div>

                            {member.reading_progress !== null ? (
                              <span className="font-mono-editorial text-[11px] text-[#c9c4ba] shrink-0 tabular-nums">
                                {member.reading_status === 'finished'
                                  ? 'Finished · 100%'
                                  : `${member.reading_progress}%`}
                                {isPrivateForOthers ? ' · Private' : ''}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 font-serif-editorial italic text-[12px] text-[#6f6a62] shrink-0">
                                <EyeSlash size={11} />
                                Private pacing
                              </span>
                            )}
                          </div>

                          {member.reading_progress !== null ? (
                            <div className="h-1.5 w-full rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                              <div
                                className="h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${Math.max(0, Math.min(100, member.reading_progress))}%`,
                                  backgroundColor:
                                    member.reading_status === 'finished'
                                      ? '#7fa886'
                                      : club.accent_color || '#e2729b'
                                }}
                              />
                            </div>
                          ) : (
                            <div className="h-1 w-full rounded-full bg-[#f4f1ea]/[0.04]" />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Quick Previews Grid (3-col desktop / 1-col mobile) */}
          <div className="border-t border-[#f4f1ea]/10 pt-6 grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Preview 1: Active Conversations */}
            <div className="rounded-2xl bg-[#1e1d1b]/55 border border-[#f4f1ea]/10 p-4 flex flex-col justify-between gap-4">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                    CONVERSATIONS
                  </span>
                  <span className="font-mono-editorial text-[10px] text-[#6f6a62]">
                    {threads.length} {threads.length === 1 ? 'thread' : 'threads'}
                  </span>
                </div>

                {previewThreads.length === 0 ? (
                  <p className="m-0 font-serif-editorial italic text-[13.5px] text-[#8f887d]">
                    No threads yet.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {previewThreads.map((t) => {
                      const locked = t.locked_for_me && !peekedThreads.has(t.id);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => {
                            setSelectedThreadId(t.id);
                            setMobileChatPane('messages');
                            onSelectTab('chat');
                          }}
                          className="w-full text-left p-2.5 rounded-xl bg-[#12110f]/75 hover:bg-[#262421] border border-[#f4f1ea]/[0.07] cursor-pointer transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2 mb-0.5">
                            <span className="text-[12.5px] font-medium text-[#f4f1ea] truncate">
                              {t.title}
                            </span>
                            <span className="font-mono-editorial text-[9.5px] uppercase text-[#8f887d] shrink-0">
                              {locked
                                ? `🔒 ${t.min_progress_pct}%`
                                : t.is_general
                                  ? 'General'
                                  : `${t.min_progress_pct}%`}
                            </span>
                          </div>
                          {locked ? (
                            <div className="text-[11.5px] text-[#8f887d] truncate">
                              <span aria-hidden="true" className="folio-club-spoiler-blur">
                                Spoiler-protected conversation
                              </span>
                              <span className="sr-only">
                                Spoiler-protected thread. Unlocks at {t.min_progress_pct}% reading
                                progress.
                              </span>
                            </div>
                          ) : (
                            <div className="text-[11.5px] text-[#8f887d] truncate">
                              {t.last_preview || 'No messages yet'}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => onSelectTab('chat')}
                className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 self-start bg-transparent border-0 p-0 font-mono-editorial text-[11px] tracking-[0.06em] uppercase text-[#e2729b] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                <span>Open chat</span>
                <ArrowRight size={12} />
              </button>
            </div>

            {/* Preview 2: Active Poll */}
            <div className="rounded-2xl bg-[#1e1d1b]/55 border border-[#f4f1ea]/10 p-4 flex flex-col justify-between gap-4">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                    NEXT-PICK POLL
                  </span>
                  {previewPoll && (
                    <span className="font-mono-editorial text-[10px] uppercase text-[#e2729b]">
                      {previewPoll.status === 'open' ? 'Open' : 'Closed'}
                    </span>
                  )}
                </div>

                {previewPoll ? (
                  <div className="flex flex-col gap-2">
                    <div className="text-[14px] font-medium text-[#f4f1ea] leading-snug">
                      {previewPoll.title}
                    </div>
                    {(() => {
                      const leader = leadingOptionOf(previewPoll);
                      const total = totalPollVotes(previewPoll);
                      if (!leader) {
                        return (
                          <div className="font-serif-editorial italic text-[13px] text-[#8f887d]">
                            {previewPoll.options.length === 0
                              ? 'No books nominated'
                              : total === 0 ? 'No votes cast' : 'Tied for first place'}
                          </div>
                        );
                      }
                      const pct = Math.round((leader.vote_count / total) * 100);
                      return (
                        <div className="p-2.5 rounded-xl bg-[#12110f]/75 border border-[#f4f1ea]/[0.07]">
                          <div className="font-serif-editorial italic text-[15px] text-[#f4f1ea] truncate">
                            {leader.title}
                          </div>
                          {leader.author && (
                            <div className="text-[11.5px] text-[#8f887d] truncate">
                              {leader.author}
                            </div>
                          )}
                          <div className="mt-2 flex items-center justify-between font-mono-editorial text-[10px] text-[#c9c4ba]">
                            <span>
                              {leader.vote_count} {leader.vote_count === 1 ? 'vote' : 'votes'}
                            </span>
                            <span>
                              {total} total · {pct}%
                            </span>
                          </div>
                          <div className="mt-1 h-1 rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-[#e2729b] transition-[width] duration-300"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                ) : (
                  <p className="m-0 font-serif-editorial italic text-[13.5px] text-[#8f887d]">
                    No polls open yet. Start one to vote on the club’s next book.
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => onSelectTab('polls')}
                className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 self-start bg-transparent border-0 p-0 font-mono-editorial text-[11px] tracking-[0.06em] uppercase text-[#e2729b] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                <span>Open polls</span>
                <ArrowRight size={12} />
              </button>
            </div>

            {/* Preview 3: Club Copies */}
            <div className="rounded-2xl bg-[#1e1d1b]/55 border border-[#f4f1ea]/10 p-4 flex flex-col justify-between gap-4">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                    CLUB COPIES
                  </span>
                  <span className="font-mono-editorial text-[10px] text-[#7fa886]">
                    {availableCopiesCount} available
                  </span>
                </div>

                {copies.length === 0 ? (
                  <p className="m-0 font-serif-editorial italic text-[13.5px] text-[#8f887d]">
                    No physical editions shared yet. Pass along a paperback or hardcover to your club.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {copies.slice(0, 3).map((copy) => (
                      <div
                        key={copy.id}
                        className="p-2.5 rounded-xl bg-[#f3efe8] text-[#171614] flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-serif-editorial italic text-[13.5px] leading-tight truncate">
                            {copy.title}
                          </div>
                          <div className="font-mono-editorial text-[9.5px] text-[#5e584f] truncate">
                            {copy.owner_name}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 font-mono-editorial text-[9px] uppercase tracking-[0.06em] px-1.5 py-0.5 rounded border ${
                            copy.status === 'available'
                              ? 'border-[#2b6342]/45 bg-[#2b6342]/10 text-[#215235]'
                              : 'border-[#8c6420]/45 bg-[#b38632]/15 text-[#6b4910]'
                          }`}
                        >
                          {copy.status === 'available' ? 'Available' : 'Lent'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => onSelectTab('shelf')}
                className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1.5 self-start bg-transparent border-0 p-0 font-mono-editorial text-[11px] tracking-[0.06em] uppercase text-[#e2729b] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                <span>Open club shelf</span>
                <ArrowRight size={12} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════
          SUB-VIEW 2: SPOILER-GATED CONVERSATIONS (CHAT)
      ══════════════════════════════════════════════════ */}
      {tab === 'chat' && (
        <div className="grid grid-cols-1 lg:grid-cols-[290px_minmax(0,1fr)] gap-5 items-start">
          {/* Left Column: Checkpoint Threads Sidebar */}
          <aside
            aria-label="Checkpoint threads"
            className={`${
              mobileChatPane === 'messages' ? 'hidden lg:flex' : 'flex'
            } flex-col gap-3 rounded-2xl bg-[#12110f] border border-[#f4f1ea]/10 p-3.5`}
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <div>
                <div className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#8f887d]">
                  CHECKPOINT THREADS
                </div>
                <div className="font-mono-editorial text-[10px] text-[#6f6a62]">
                  Your pace: {club.my_progress}%
                </div>
              </div>
              <button
                type="button"
                onClick={() => setNewThreadOpen((v) => !v)}
                className="touch-target inline-flex items-center gap-1 h-11 md:h-7 px-3 md:px-2.5 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/12 font-mono-editorial text-[10px] text-[#f4f1ea] cursor-pointer transition-colors"
              >
                {newThreadOpen ? <X size={11} /> : <Plus size={11} className="text-[#e2729b]" />}
                <span>{newThreadOpen ? 'Close' : 'New thread'}</span>
              </button>
            </div>

            {newThreadOpen && (
              <form
                onSubmit={handleCreateThread}
                className="p-3 rounded-xl bg-[#1e1d1b] border border-[#f4f1ea]/12 flex flex-col gap-2.5"
              >
                <div className="font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#e2729b]">
                  NEW CHECKPOINT THREAD
                </div>
                <input
                  type="text"
                  required
                  maxLength={120}
                  value={newThreadTitle}
                  disabled={creatingThread}
                  onChange={(e) => setNewThreadTitle(e.target.value)}
                  placeholder="e.g. Through Part II"
                  aria-label="Thread title"
                  className={fieldClass}
                />
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between font-mono-editorial text-[10px] text-[#8f887d]">
                    <label htmlFor="new-thread-pct">Spoiler threshold</label>
                    <span className="text-[#f4f1ea] tabular-nums">
                      {newThreadMinPct === 0 ? 'Open (0%)' : `Unlocks at ${newThreadMinPct}%`}
                    </span>
                  </div>
                  <input
                    id="new-thread-pct"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={newThreadMinPct}
                    disabled={creatingThread}
                    onChange={(e) => setNewThreadMinPct(Number(e.target.value))}
                    className="w-full accent-[#e2729b] cursor-pointer"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!newThreadTitle.trim() || creatingThread}
                  className="touch-target h-11 md:h-8 px-3 rounded-lg bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12px] font-medium cursor-pointer transition-colors disabled:opacity-45"
                >
                  {creatingThread ? 'Creating…' : 'Create thread'}
                </button>
              </form>
            )}

            <div className="flex flex-col gap-1.5 max-h-[540px] overflow-y-auto">
              {threads.map((thread) => {
                const selected = activeThread?.id === thread.id;
                const locked = thread.locked_for_me && !peekedThreads.has(thread.id);
                return (
                  <button
                    key={thread.id}
                    type="button"
                    onClick={() => handleSelectThread(thread)}
                    aria-current={selected ? 'true' : undefined}
                    className={`w-full text-left p-2.5 rounded-xl border cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#262421] border-[#e2729b]/45'
                        : 'bg-[#171614]/60 hover:bg-[#1e1d1b] border-[#f4f1ea]/[0.07]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <span className="text-[13px] font-medium text-[#f4f1ea] leading-snug truncate">
                        {thread.title}
                      </span>
                      <span className="font-mono-editorial text-[10px] text-[#6f6a62] shrink-0 tabular-nums">
                        {thread.message_count}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
                      {locked ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#a8385f]/20 border border-[#e2729b]/35 font-mono-editorial text-[9.5px] text-[#f4f1ea]">
                          🔒 Unlocks at {thread.min_progress_pct}%
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[#f4f1ea]/[0.07] font-mono-editorial text-[9.5px] uppercase tracking-[0.06em] text-[#c9c4ba]">
                          {thread.is_general ? 'General' : `${thread.min_progress_pct}%`}
                        </span>
                      )}
                      {thread.locked_for_me && peekedThreads.has(thread.id) && (
                        <span className="font-mono-editorial text-[9px] uppercase text-[#e2729b]">
                          Peeking
                        </span>
                      )}
                    </div>

                    {locked ? (
                      <div className="text-[11.5px] text-[#8f887d] truncate">
                        <span aria-hidden="true" className="folio-club-spoiler-blur">
                          Spoiler-protected conversation
                        </span>
                        <span className="sr-only">
                          Spoiler-protected thread. Unlocks at {thread.min_progress_pct}% reading
                          progress.
                        </span>
                      </div>
                    ) : (
                      <div className="text-[11.5px] text-[#8f887d] truncate">
                        {thread.last_preview || 'No notes yet'}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Right Column: Active Thread Feed & Composer */}
          <div
            className={`${
              mobileChatPane === 'threads' ? 'hidden lg:flex' : 'flex'
            } flex-col rounded-2xl bg-[#1e1d1b]/55 border border-[#f4f1ea]/10 lg:min-h-[460px] overflow-hidden`}
          >
            {activeThread ? (
              <>
                {/* Thread Top Bar */}
                <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[#f4f1ea]/10 bg-[#171614]/60">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => setMobileChatPane('threads')}
                      aria-label="Back to threads"
                      className="touch-target lg:hidden inline-flex items-center gap-1 h-11 md:h-8 px-3 md:px-2.5 rounded-lg bg-[#1e1d1b] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer shrink-0"
                    >
                      <ArrowLeft size={12} />
                      <span>Threads</span>
                    </button>
                    <div className="min-w-0">
                      <h2 className="font-serif-editorial italic font-normal text-[21px] leading-tight text-[#f4f1ea] m-0 truncate">
                        {activeThread.title}
                      </h2>
                      <div className="font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#8f887d]">
                        {activeThread.is_general
                          ? 'General conversation'
                          : `Checkpoint · ${activeThread.min_progress_pct}%`}{' '}
                        · {activeThread.message_count}{' '}
                        {activeThread.message_count === 1 ? 'note' : 'notes'}
                      </div>
                    </div>
                  </div>

                  {activeThread.locked_for_me && peekedThreads.has(activeThread.id) && (
                    <button
                      type="button"
                      onClick={() => handleTogglePeek(activeThread.id)}
                      className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3 rounded-lg bg-[#a8385f]/18 hover:bg-[#a8385f]/30 border border-[#e2729b]/40 font-mono-editorial text-[10px] text-[#f4f1ea] cursor-pointer shrink-0 transition-colors"
                    >
                      <EyeSlash size={12} />
                      <span>Re-hide spoilers</span>
                    </button>
                  )}
                </div>

                {/* Spoiler Shield OR Message Feed */}
                {activeThreadLocked ? (
                  <div className="flex-1 grid place-items-center p-6 sm:p-10 text-center">
                    <div className="max-w-md rounded-2xl bg-[#12110f] border border-[#e2729b]/30 p-6 flex flex-col items-center gap-3.5 shadow-xl">
                      <span className="w-11 h-11 rounded-full bg-[#a8385f]/20 border border-[#e2729b]/40 grid place-items-center text-[#e2729b]">
                        <Lock size={20} />
                      </span>
                      <div className="font-mono-editorial text-[10.5px] tracking-[0.1em] uppercase text-[#e2729b]">
                        Spoiler shield · Unlocks at {activeThread.min_progress_pct}% (you&apos;re at{' '}
                        {club.my_progress}%)
                      </div>
                      <p className="m-0 font-serif-editorial italic text-[16px] text-[#c9c4ba] leading-relaxed">
                        Notes in “{activeThread.title}” stay veiled until your reading progress
                        reaches {activeThread.min_progress_pct}%.
                      </p>
                      <div className="flex items-center justify-center gap-2.5 flex-wrap pt-1">
                        <button
                          type="button"
                          onClick={() => handleTogglePeek(activeThread.id)}
                          className="touch-target inline-flex items-center gap-1.5 h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors"
                        >
                          <Eye size={14} />
                          <span>Peek anyway</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onSelectTab('club')}
                          className="touch-target inline-flex items-center gap-1.5 h-11 md:h-9 px-4 rounded-xl bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/14 text-[#c9c4ba] hover:text-[#f4f1ea] text-[12.5px] cursor-pointer transition-colors"
                        >
                          <span>Update progress</span>
                          <ArrowRight size={13} />
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Message Feed */}
                    <div className="flex-1 p-4 sm:p-5 flex flex-col gap-4 max-h-[clamp(100px,30dvh,280px)] min-h-[110px] lg:max-h-[520px] lg:min-h-[300px] overflow-y-auto overscroll-contain">
                      {messagesLoading && messages.length === 0 ? (
                        <div className="py-12 text-center font-mono-editorial text-[11px] uppercase tracking-[0.1em] text-[#6f6a62]">
                          Loading notes…
                        </div>
                      ) : messagesError ? (
                        <div className="py-10 text-center flex flex-col items-center gap-2.5">
                          <div className="text-[13px] text-[#e2729b]">{messagesError}</div>
                          <button
                            type="button"
                            onClick={() =>
                              void fetchThreadMessages(clubId, activeThread.id, {
                                silent: false,
                                peek: activeThreadPeeking
                              })
                            }
                            className="touch-target h-11 md:h-8 px-3 rounded-lg bg-[#262421] border border-[#f4f1ea]/14 text-[12px] text-[#f4f1ea] cursor-pointer"
                          >
                            Retry
                          </button>
                        </div>
                      ) : messages.length === 0 ? (
                        <div className="py-12 text-center font-serif-editorial italic text-[15px] text-[#8f887d]">
                          No notes in “{activeThread.title}” yet. Share a thought or attach a book
                          quote below.
                        </div>
                      ) : (
                        messages.map((msg) => (
                          <article key={msg.id} className="flex items-start gap-3">
                            <div
                              className="w-7 h-7 mt-0.5 rounded-full grid place-items-center font-serif-editorial italic text-[13px] font-semibold text-[#171614] shrink-0"
                              style={{ backgroundColor: msg.author_color || '#e2729b' }}
                            >
                              {initialOf(msg.author_name)}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-baseline gap-2 mb-1 flex-wrap">
                                <span className="text-[13px] font-semibold text-[#f4f1ea]">
                                  {msg.author_name}
                                </span>
                                <span className="font-mono-editorial text-[10px] text-[#6f6a62]">
                                  {formatMessageTime(msg.created_at)}
                                </span>
                              </div>

                              {msg.quote_text && (
                                <blockquote className="folio-quote-card m-0 mb-2">
                                  <p className="folio-quote-card-text">“{msg.quote_text}”</p>
                                  {msg.quote_chapter && (
                                    <span className="folio-quote-card-chapter">
                                      {msg.quote_chapter}
                                    </span>
                                  )}
                                </blockquote>
                              )}

                              {msg.body && (
                                <p className="m-0 text-[13.5px] leading-relaxed text-[#c9c4ba] whitespace-pre-wrap break-words">
                                  {msg.body}
                                </p>
                              )}
                            </div>
                          </article>
                        ))
                      )}
                      <div ref={feedEndRef} />
                    </div>

                    {/* Message Composer */}
                    <form
                      onSubmit={handleSendMessage}
                      className="p-3.5 sm:p-4 border-t border-[#f4f1ea]/10 bg-[#12110f]/80 flex flex-col gap-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setQuoteOpen((v) => !v)}
                          aria-expanded={quoteOpen}
                          className={`touch-target inline-flex items-center gap-1.5 h-11 md:h-7 px-3 md:px-2.5 rounded-lg border font-mono-editorial text-[10px] uppercase tracking-[0.06em] cursor-pointer transition-colors ${
                            quoteOpen
                              ? 'bg-[#a8385f]/20 border-[#e2729b]/45 text-[#f4f1ea]'
                              : 'bg-transparent border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea]'
                          }`}
                        >
                          <Quotes size={12} className="text-[#e2729b]" />
                          <span>{quoteOpen ? 'Remove quote' : 'Attach book quote'}</span>
                        </button>
                        <span className="hidden sm:inline font-mono-editorial text-[9.5px] text-[#6f6a62]">
                          Enter to send · Shift+Enter for new line
                        </span>
                      </div>

                      {quoteOpen && (
                        <div className="folio-quote-card flex flex-col gap-2">
                          <textarea
                            rows={2}
                            maxLength={1500}
                            value={quoteText}
                            disabled={sendingMessage}
                            onChange={(e) => setQuoteText(e.target.value)}
                            placeholder="Paste or type a passage from the book…"
                            aria-label="Book quote text"
                            className="w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/12 rounded-lg px-2.5 py-2 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b]"
                          />
                          <input
                            type="text"
                            maxLength={160}
                            value={quoteChapter}
                            disabled={sendingMessage}
                            onChange={(e) => setQuoteChapter(e.target.value)}
                            placeholder="Chapter or page (optional), e.g. Ch. 4 · p. 82"
                            aria-label="Quote chapter or page"
                            className="w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/12 rounded-lg px-2.5 py-1.5 font-mono-editorial text-[11px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b]"
                          />
                        </div>
                      )}

                      <div className="flex items-end gap-2">
                        <textarea
                          rows={2}
                          maxLength={4000}
                          value={msgBody}
                          disabled={sendingMessage}
                          onChange={(e) => setMsgBody(e.target.value)}
                          onKeyDown={(e) => {
                            if (
                              e.key === 'Enter' &&
                              !e.shiftKey &&
                              !e.nativeEvent.isComposing
                            ) {
                              e.preventDefault();
                              void handleSendMessage();
                            }
                          }}
                          placeholder={`Write a note in ${activeThread.title}…`}
                          aria-label="Message"
                          className={`${fieldClass} flex-1 resize-none`}
                        />
                        <button
                          type="submit"
                          disabled={
                            sendingMessage ||
                            (!msgBody.trim() && !(quoteOpen && quoteText.trim()))
                          }
                          aria-label="Send message"
                          className="touch-target inline-flex items-center gap-1.5 h-11 md:h-10 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer shrink-0 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <PaperPlaneTilt size={14} weight="fill" />
                          <span>{sendingMessage ? 'Sending…' : 'Send'}</span>
                        </button>
                      </div>
                    </form>
                  </>
                )}
              </>
            ) : (
              <div className="flex-1 grid place-items-center p-8 font-serif-editorial italic text-[#8f887d]">
                Choose a thread to start reading notes.
              </div>
            )}
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════
          SUB-VIEW 3: NEXT-PICK POLLS
      ══════════════════════════════════════════════════ */}
      {tab === 'polls' && (
        <div className="flex flex-col gap-6">
          {/* Inline New Poll Creator */}
          <form
            onSubmit={handleCreatePoll}
            className="rounded-2xl bg-[#1e1d1b]/65 border border-[#f4f1ea]/10 p-4 sm:p-5 flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
          >
            <div className="flex-1 min-w-0">
              <label
                htmlFor="new-club-poll-title"
                className="block font-mono-editorial text-[9.5px] tracking-[0.12em] uppercase text-[#8f887d] mb-1.5"
              >
                NEW POLL
              </label>
              <input
                id="new-club-poll-title"
                type="text"
                maxLength={160}
                value={newPollTitle}
                disabled={creatingPoll}
                onChange={(e) => setNewPollTitle(e.target.value)}
                placeholder="e.g. Next month’s pick — Translated Fiction"
                className={fieldClass}
              />
            </div>
            <button
              type="submit"
              disabled={!newPollTitle.trim() || creatingPoll}
              className="touch-target sm:self-end inline-flex items-center justify-center gap-1.5 h-11 md:h-10 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Plus size={14} weight="bold" />
              <span>{creatingPoll ? 'Creating…' : 'Create poll'}</span>
            </button>
          </form>

          {polls.length === 0 ? (
            <div className="py-12 text-center rounded-2xl bg-[#12110f]/70 border border-[#f4f1ea]/10 px-6">
              <p className="font-serif-editorial italic text-[18px] text-[#c9c4ba] m-0">
                No polls yet.
              </p>
              <p className="mt-1.5 mb-0 text-[13px] text-[#8f887d]">
                Start a poll above so club members can nominate books from Dig or by hand and vote
                on the next read.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              {[
                { heading: null, list: openPolls, muted: false },
                { heading: 'CLOSED POLLS', list: closedPolls, muted: true }
              ].map(({ heading, list, muted }) => {
                if (list.length === 0) return null;
                return (
                  <div key={heading ?? 'open'} className="flex flex-col gap-4">
                    {heading && (
                      <div className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#6f6a62] pt-2 border-t border-[#f4f1ea]/10">
                        {heading}
                      </div>
                    )}

                    {list.map((poll) => {
                      const isOpen = poll.status === 'open';
                      const total = totalPollVotes(poll);
                      const voting = votingPollIds.has(poll.id);
                      const promoting = promotingPollId === poll.id;
                      const leader = leadingOptionOf(poll);
                      const confirmingDefaultPromote = confirmPromoteKey === poll.id;

                      return (
                        <section
                          key={poll.id}
                          className={`rounded-2xl border p-4 sm:p-5 flex flex-col gap-4 transition-opacity ${
                            muted
                              ? 'bg-[#12110f]/70 border-[#f4f1ea]/[0.07] opacity-80'
                              : 'bg-[#1e1d1b]/65 border-[#f4f1ea]/12'
                          }`}
                        >
                          {/* Poll Header */}
                          <div className="flex items-start justify-between gap-3 flex-wrap">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 mb-1 flex-wrap">
                                <span
                                  className={`font-mono-editorial text-[9.5px] uppercase tracking-[0.1em] px-2 py-0.5 rounded-full ${
                                    isOpen
                                      ? 'bg-[#7fa886]/20 text-[#a6cca9]'
                                      : 'bg-[#f4f1ea]/10 text-[#8f887d]'
                                  }`}
                                >
                                  {isOpen ? 'Open' : 'Closed'}
                                </span>
                                <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums">
                                  {total} {total === 1 ? 'vote' : 'votes'}
                                </span>
                              </div>
                              <h3 className="font-serif-editorial italic font-normal text-[23px] leading-snug text-[#f4f1ea] m-0">
                                {poll.title}
                              </h3>
                            </div>

                            {isOpen && (
                              <button
                                type="button"
                                onClick={() => setNominatePollId(poll.id)}
                                className="touch-target inline-flex items-center gap-1.5 h-11 md:h-9 px-3.5 rounded-xl bg-[#12110f] hover:bg-[#262421] border border-[#e2729b]/40 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer shrink-0 transition-colors"
                              >
                                <Plus size={13} weight="bold" className="text-[#e2729b]" />
                                <span>Nominate a book</span>
                              </button>
                            )}
                          </div>

                          {/* Poll Options */}
                          {poll.options.length === 0 ? (
                            <div className="py-6 text-center rounded-xl bg-[#12110f]/60 border border-dashed border-[#f4f1ea]/12 font-serif-editorial italic text-[14px] text-[#8f887d]">
                              No books nominated yet. Tap “+ Nominate a book” to add the first
                              contender.
                            </div>
                          ) : (
                            <div className="flex flex-col gap-2.5">
                              {poll.options.map((opt) => {
                                const pct = total > 0 ? Math.round((opt.vote_count / total) * 100) : 0;
                                const isMyVote = opt.voted_by_me;
                                const isLeader = leader?.id === opt.id;
                                const coverFailed = opt.cover_url ? failedImages.has(opt.cover_url) : true;
                                const cloth = opt.spine_color ? clothFrom(opt.spine_color) : null;
                                const optPromoteKey = `${poll.id}:${opt.id}`;

                                return (
                                  <div
                                    key={opt.id}
                                    className={`rounded-xl p-3 border transition-colors ${
                                      isMyVote
                                        ? 'bg-[#a8385f]/12 border-[#e2729b]/45'
                                        : 'bg-[#12110f]/80 border-[#f4f1ea]/[0.08]'
                                    }`}
                                  >
                                    <div className="flex items-start gap-3">
                                      {/* Mini Cover / Spine Swatch */}
                                      <div
                                        className="w-10 h-14 rounded-[3px] shrink-0 overflow-hidden border border-[#f4f1ea]/15"
                                        style={{
                                          background: cloth
                                            ? `linear-gradient(155deg, ${opt.spine_color}, ${cloth[1]})`
                                            : 'linear-gradient(155deg, #7d1d1c, #430d0c)'
                                        }}
                                      >
                                        {opt.cover_url && !coverFailed && (
                                          <img
                                            src={opt.cover_url}
                                            alt=""
                                            loading="lazy"
                                            referrerPolicy="no-referrer"
                                            onError={() =>
                                              setFailedImages((prev) => new Set(prev).add(opt.cover_url))
                                            }
                                            className="w-full h-full object-cover block"
                                          />
                                        )}
                                      </div>

                                      <div className="min-w-0 flex-1">
                                        <div className="flex items-start justify-between gap-2 flex-wrap">
                                          <div className="min-w-0">
                                            <div className="flex items-center gap-2 flex-wrap">
                                              <span className="font-serif-editorial italic text-[17px] leading-snug text-[#f4f1ea]">
                                                {opt.title}
                                              </span>
                                              {isLeader && (
                                                <span className="inline-flex items-center gap-1 font-mono-editorial text-[9px] uppercase tracking-[0.08em] px-1.5 py-0.5 rounded bg-[#d4a854]/20 text-[#e4cfa5]">
                                                  <Trophy size={9} weight="fill" />
                                                  {isOpen ? 'Leading' : 'Winner'}
                                                </span>
                                              )}
                                            </div>
                                            <div className="text-[12px] text-[#c9c4ba] truncate">
                                              {opt.author || 'Unknown author'}
                                            </div>
                                            {opt.nominated_by_name && (
                                              <div className="font-mono-editorial text-[9.5px] uppercase tracking-[0.06em] text-[#6f6a62] mt-0.5">
                                                Nominated by {opt.nominated_by_name}
                                                {opt.source_name ? ` · ${opt.source_name}` : ''}
                                              </div>
                                            )}
                                          </div>

                                          {/* Vote & Optional Per-Option Host Promote */}
                                          <div className="flex items-center gap-1.5 shrink-0">
                                            {isOpen ? (
                                              <button
                                                type="button"
                                                disabled={voting || promoting}
                                                onClick={() => void handleVotePoll(poll, opt.id)}
                                                aria-pressed={isMyVote}
                                                aria-busy={voting || undefined}
                                                aria-label={
                                                  isMyVote
                                                    ? `Remove vote for ${opt.title}`
                                                    : `Vote for ${opt.title}`
                                                }
                                                title={
                                                  isMyVote
                                                    ? 'Click to remove your vote'
                                                    : poll.my_vote_option_id
                                                      ? 'Click to switch your vote'
                                                      : 'Vote for this book'
                                                }
                                                className={`touch-target inline-flex items-center justify-center gap-1.5 h-11 md:h-8 w-[104px] md:w-[100px] px-2.5 rounded-lg border text-[11.5px] leading-none font-medium whitespace-nowrap select-none transition-colors ${
                                                  promoting
                                                    ? 'opacity-50 cursor-not-allowed'
                                                    : voting
                                                      ? 'cursor-wait'
                                                      : 'cursor-pointer'
                                                } ${
                                                  isMyVote
                                                    ? 'bg-[#a8385f] hover:bg-[#8e2d4f] border-[#e2729b]/65 text-[#f4f1ea]'
                                                    : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/15 text-[#c9c4ba] hover:text-[#f4f1ea]'
                                                }`}
                                              >
                                                {isMyVote && (
                                                  <Check size={12} weight="bold" aria-hidden="true" className="shrink-0" />
                                                )}
                                                <span>
                                                  {isMyVote
                                                    ? 'Voted'
                                                    : poll.my_vote_option_id
                                                      ? 'Switch vote'
                                                      : 'Vote'}
                                                </span>
                                              </button>
                                            ) : isMyVote ? (
                                              <span className="inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-lg bg-[#a8385f]/20 border border-[#e2729b]/45 text-[11px] leading-none font-medium text-[#f4f1ea] whitespace-nowrap">
                                                <Check size={11} weight="bold" aria-hidden="true" />
                                                <span>Voted</span>
                                              </span>
                                            ) : null}

                                            {isOpen && club.role === 'host' && (
                                              <button
                                                type="button"
                                                disabled={promoting}
                                                onClick={() => void handlePromotePoll(poll, opt.id)}
                                                title={`Set “${opt.title}” as Club Pick`}
                                                className={`touch-target-sq h-11 md:h-8 min-w-11 md:min-w-0 px-3 md:px-2.5 rounded-lg border font-mono-editorial text-[10px] cursor-pointer transition-colors disabled:opacity-50 ${
                                                  confirmPromoteKey === optPromoteKey
                                                    ? 'bg-[#a8385f] border-[#e2729b] text-[#f4f1ea]'
                                                    : 'bg-transparent hover:bg-[#1e1d1b] border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#e4cfa5]'
                                                }`}
                                              >
                                                {confirmPromoteKey === optPromoteKey
                                                  ? 'Confirm pick'
                                                  : 'Pick'}
                                              </button>
                                            )}
                                          </div>
                                        </div>

                                        {/* Animated Tally Bar */}
                                        <div className="mt-2.5 flex items-center gap-2.5">
                                          <div className="flex-1 h-1.5 rounded-full bg-[#f4f1ea]/10 overflow-hidden">
                                            <div
                                              className="h-full rounded-full transition-[width] duration-500 ease-out"
                                              style={{
                                                width: `${pct}%`,
                                                backgroundColor: isMyVote
                                                  ? '#e2729b'
                                                  : isLeader
                                                    ? '#d4a854'
                                                    : '#8f887d'
                                              }}
                                            />
                                          </div>
                                          <span className="font-mono-editorial text-[10.5px] text-[#c9c4ba] tabular-nums min-w-[78px] text-right shrink-0">
                                            {opt.vote_count} {opt.vote_count === 1 ? 'vote' : 'votes'} ·{' '}
                                            {pct}%
                                          </span>
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Host Promote Winner Bar */}
                          {isOpen && club.role === 'host' && poll.options.length > 0 && leader && (
                            <div className="flex items-center justify-between gap-3 flex-wrap pt-3 border-t border-[#f4f1ea]/10">
                              <div className="font-mono-editorial text-[10.5px] text-[#8f887d] truncate">
                                Current leader:{' '}
                                <span className="text-[#f4f1ea]">{leader.title}</span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={promoting}
                                  onClick={() => void handlePromotePoll(poll)}
                                  className={`touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3.5 rounded-lg border text-[12px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                                    confirmingDefaultPromote
                                      ? 'bg-[#a8385f] hover:bg-[#be406c] border-[#e2729b] text-[#f4f1ea]'
                                      : 'bg-[#262421] hover:bg-[#312e2a] border-[#d4a854]/45 text-[#e4cfa5]'
                                  }`}
                                >
                                  <Trophy size={13} weight="fill" />
                                  <span>
                                    {promoting
                                      ? 'Promoting…'
                                      : confirmingDefaultPromote
                                        ? `Confirm “${leader.title}”`
                                        : 'Promote winner to Club Pick'}
                                  </span>
                                </button>
                                {confirmingDefaultPromote && (
                                  <button
                                    type="button"
                                    disabled={promoting}
                                    onClick={() => setConfirmPromoteKey(null)}
                                    aria-label="Cancel promote winner"
                                    className="touch-target-sq w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-lg bg-transparent hover:bg-[#12110f] border border-[#f4f1ea]/12 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                                  >
                                    <X size={13} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </section>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════
          SUB-VIEW 4: CLUB COPIES (ARCHIVAL LENDING SLIPS)
      ══════════════════════════════════════════════════ */}
      {tab === 'shelf' && (
        <div className="flex flex-col gap-6">
          {/* Compact Share a Physical Copy Form */}
          <form
            onSubmit={handleCreateCopy}
            className="rounded-2xl bg-[#1e1d1b]/65 border border-[#f4f1ea]/10 p-4 sm:p-5 flex flex-col gap-3.5"
          >
            <div>
              <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#e2729b] mb-0.5">
                LENDING SHELF
              </div>
              <h2 className="font-serif-editorial italic font-normal text-[21px] text-[#f4f1ea] m-0">
                Share a physical copy
              </h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="flex flex-col gap-1 min-w-0">
                <label
                  id="club-copy-library-label"
                  htmlFor="club-copy-library-select"
                  className="font-mono-editorial text-[9.5px] tracking-[0.1em] uppercase text-[#8f887d]"
                >
                  From your library
                </label>
                <FolioSelect
                  id="club-copy-library-select"
                  ariaLabelledBy="club-copy-library-label"
                  variant="default"
                  value={copyBookId}
                  disabled={creatingCopy}
                  options={copyLibraryOptions}
                  placeholder="Enter manually…"
                  onChange={(id) => {
                    setCopyBookId(id);
                    const found = books.find((b) => b.id === id);
                    if (found) {
                      setCopyTitle(found.title);
                      setCopyAuthor(found.author || '');
                    }
                  }}
                  triggerClassName="rounded-xl!"
                />
              </div>

              <div className="flex flex-col gap-1 min-w-0">
                <label
                  htmlFor="club-copy-title"
                  className="font-mono-editorial text-[9.5px] tracking-[0.1em] uppercase text-[#8f887d]"
                >
                  Book title
                </label>
                <input
                  id="club-copy-title"
                  type="text"
                  required
                  maxLength={300}
                  value={copyTitle}
                  disabled={creatingCopy}
                  onChange={(e) => {
                    setCopyTitle(e.target.value);
                    setCopyBookId('');
                  }}
                  placeholder="Title…"
                  className={fieldClass}
                />
              </div>

              <div className="flex flex-col gap-1 min-w-0">
                <label
                  htmlFor="club-copy-author"
                  className="font-mono-editorial text-[9.5px] tracking-[0.1em] uppercase text-[#8f887d]"
                >
                  Author
                </label>
                <input
                  id="club-copy-author"
                  type="text"
                  maxLength={200}
                  value={copyAuthor}
                  disabled={creatingCopy}
                  onChange={(e) => {
                    setCopyAuthor(e.target.value);
                    setCopyBookId('');
                  }}
                  placeholder="Author name…"
                  className={fieldClass}
                />
              </div>

              <div className="flex flex-col gap-1 min-w-0">
                <label
                  htmlFor="club-copy-condition"
                  className="font-mono-editorial text-[9.5px] tracking-[0.1em] uppercase text-[#8f887d]"
                >
                  Condition note
                </label>
                <input
                  id="club-copy-condition"
                  type="text"
                  maxLength={400}
                  value={copyCondition}
                  disabled={creatingCopy}
                  onChange={(e) => setCopyCondition(e.target.value)}
                  placeholder="Hardcover · slight dog-ear"
                  className={fieldClass}
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={!copyTitle.trim() || creatingCopy}
                className="touch-target inline-flex items-center gap-1.5 h-11 md:h-9 px-4 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12.5px] font-medium cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Plus size={14} weight="bold" />
                <span>{creatingCopy ? 'Sharing…' : 'Share physical copy'}</span>
              </button>
            </div>
          </form>

          {/* Archival Paper Lending Slips Grid */}
          {copies.length === 0 ? (
            <div className="py-12 text-center rounded-2xl bg-[#12110f]/70 border border-[#f4f1ea]/10 px-6">
              <p className="font-serif-editorial italic text-[18px] text-[#c9c4ba] m-0">
                No physical copies on the club shelf yet.
              </p>
              <p className="mt-1.5 mb-0 text-[13px] text-[#8f887d]">
                Share a paperback or hardcover from your home library so clubmates can borrow it.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-5 items-start">
              {copies.map((copy) => {
                const busy = busyCopyIds.has(copy.id);
                const isOwnerOrHost = copy.is_mine || club.role === 'host';
                const isCurrentBorrower = copy.status === 'lent' && Boolean(copy.is_borrowed_by_me);
                const canReturn = copy.status === 'lent' && (isOwnerOrHost || isCurrentBorrower);
                const isLendingThis = lendingCopyId === copy.id;
                const confirmingRemove = confirmRemoveCopyId === copy.id;

                return (
                  <article
                    key={copy.id}
                    className="flex flex-col"
                    style={{
                      filter:
                        'drop-shadow(0 12px 22px rgba(0, 0, 0, 0.42)) drop-shadow(0 2px 6px rgba(0, 0, 0, 0.28))'
                    }}
                  >
                    <div className="bg-[#f3efe8] text-[#171614] rounded-t-[12px] px-4 pt-3.5 pb-4 flex flex-col gap-3">
                      {/* Slip Header & Editorial Rubber Stamp */}
                      <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-dashed border-[#171614]/20">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0 border border-[#171614]/20"
                            style={{ backgroundColor: copy.owner_color || '#a8385f' }}
                          />
                          <span className="font-mono-editorial text-[10px] tracking-[0.06em] uppercase text-[#5e584f] truncate">
                            {copy.is_mine ? 'Your copy' : copy.owner_name}
                          </span>
                        </div>

                        {copy.status === 'available' ? (
                          <span className="shrink-0 font-mono-editorial text-[9.5px] font-bold tracking-[0.1em] uppercase px-2 py-0.5 rounded-[3px] border border-[#2b6342]/50 bg-[#2b6342]/10 text-[#1f4f32] -rotate-1">
                            Available
                          </span>
                        ) : (
                          <span className="shrink-0 max-w-[165px] truncate font-mono-editorial text-[9.5px] font-bold tracking-[0.08em] uppercase px-2 py-0.5 rounded-[3px] border border-[#8c6420]/55 bg-[#b38632]/15 text-[#6b4910] rotate-1">
                            Lent to {copy.borrower_name || 'member'}
                          </span>
                        )}
                      </div>

                      {/* Title, Author, Condition Note */}
                      <div className="flex flex-col gap-1 min-w-0">
                        <h3 className="font-serif-editorial italic font-normal text-[21px] leading-[1.15] text-[#171614] m-0 break-words">
                          {copy.title}
                        </h3>
                        {copy.author && (
                          <div className="text-[12.5px] text-[#524c44]">{copy.author}</div>
                        )}
                        {copy.condition_note && (
                          <p className="mt-1.5 mb-0 pl-2.5 border-l-2 border-[#a8385f]/45 font-mono-editorial text-[11px] leading-snug text-[#5e584f]">
                            {copy.condition_note}
                          </p>
                        )}
                      </div>

                      {/* Slip Actions */}
                      <div className="pt-2.5 mt-0.5 border-t border-dashed border-[#171614]/20 flex flex-col gap-2">
                        {copy.status === 'available' && copy.is_mine && isLendingThis ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              const who = lendingBorrower.trim();
                              if (!who) return;
                              handleBorrowCopy(copy, who);
                            }}
                            className="flex items-center gap-1.5"
                          >
                            <input
                              type="text"
                              autoFocus
                              maxLength={80}
                              value={lendingBorrower}
                              disabled={busy}
                              onChange={(e) => setLendingBorrower(e.target.value)}
                              placeholder="Borrower name…"
                              aria-label="Borrower name"
                              className="touch-target flex-1 min-w-0 min-h-11 md:min-h-0 md:h-8 px-2.5 py-2 md:py-0 rounded-lg bg-[#fffdf9] border border-[#171614]/25 text-[12px] text-[#171614] placeholder:text-[#7c7469] focus:outline-none focus:border-[#a8385f]"
                            />
                            <button
                              type="submit"
                              disabled={busy || !lendingBorrower.trim()}
                              className="touch-target h-11 md:h-8 px-3 md:px-2.5 rounded-lg bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] border-0 font-mono-editorial text-[10.5px] cursor-pointer disabled:opacity-45"
                            >
                              {busy ? '…' : 'Mark lent'}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setLendingCopyId(null);
                                setLendingBorrower('');
                              }}
                              aria-label="Cancel lending"
                              className="touch-target-sq w-11 h-11 md:w-7 md:h-8 grid place-items-center rounded-lg bg-transparent hover:bg-[#171614]/10 border-0 text-[#5e584f] cursor-pointer shrink-0"
                            >
                              <X size={13} />
                            </button>
                          </form>
                        ) : (
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2">
                              {copy.status === 'available' &&
                                (copy.is_mine ? (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      setLendingCopyId(copy.id);
                                      setLendingBorrower('');
                                    }}
                                    className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3.5 md:px-3 rounded-full bg-[#171614] hover:bg-[#2a2824] text-[#f3efe8] border-0 text-[11.5px] font-medium cursor-pointer transition-colors disabled:opacity-45"
                                  >
                                    <HandArrowDown size={13} />
                                    <span>Lend copy</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => handleBorrowCopy(copy)}
                                    className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3.5 rounded-full bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] border-0 text-[11.5px] font-medium cursor-pointer transition-colors disabled:opacity-45"
                                  >
                                    <HandArrowDown size={13} />
                                    <span>{busy ? 'Borrowing…' : 'Borrow copy'}</span>
                                  </button>
                                ))}

                              {canReturn && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleReturnCopy(copy)}
                                  className="touch-target inline-flex items-center gap-1.5 h-11 md:h-8 px-3.5 rounded-full bg-[#171614] hover:bg-[#2a2824] text-[#f3efe8] border-0 text-[11.5px] font-medium cursor-pointer transition-colors disabled:opacity-45"
                                >
                                  <Check size={13} weight="bold" />
                                  <span>{busy ? 'Updating…' : 'Mark returned'}</span>
                                </button>
                              )}
                            </div>

                            {isOwnerOrHost && (
                              <div className="flex items-center gap-1 ml-auto">
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleRemoveCopy(copy)}
                                  className={`touch-target inline-flex items-center gap-1 h-11 md:h-8 px-3 md:px-2.5 rounded-full border font-mono-editorial text-[10px] uppercase tracking-[0.04em] cursor-pointer transition-colors disabled:opacity-45 ${
                                    confirmingRemove
                                      ? 'bg-[#a8385f] border-[#a8385f] text-[#f4f1ea]'
                                      : 'bg-transparent border-[#171614]/20 hover:border-[#a8385f] text-[#5e584f] hover:text-[#a8385f]'
                                  }`}
                                >
                                  <Trash size={11} />
                                  <span>{confirmingRemove ? 'Confirm remove' : 'Remove'}</span>
                                </button>
                                {confirmingRemove && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setConfirmRemoveCopyId(null)}
                                    aria-label="Cancel remove copy"
                                    className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center rounded-full bg-transparent hover:bg-[#171614]/10 border-0 text-[#5e584f] cursor-pointer"
                                  >
                                    <X size={12} />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Crisp Vector Perforated Tear Edge matching LibrarySlip */}
                    <svg
                      className="block w-full h-[7px]"
                      viewBox="0 0 240 8"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <polygon
                        fill="#f3efe8"
                        points="0,0 240,0 240,1 234,7 228,1 222,7 216,1 210,7 204,1 198,7 192,1 186,7 180,1 174,7 168,1 162,7 156,1 150,7 144,1 138,7 132,1 126,7 120,1 114,7 108,1 102,7 96,1 90,7 84,1 78,7 72,1 66,7 60,1 54,7 48,1 42,7 36,1 30,7 24,1 18,7 12,1 6,7 0,1"
                      />
                    </svg>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════
          MODALS
      ══════════════════════════════════════════════════ */}
      {editModalOpen && club.role === 'host' && (
        <EditClubModal
          club={club}
          books={books}
          onUpdated={(updated) => {
            setDetail((prev) =>
              prev && prev.club.id === updated.id ? { ...prev, club: updated } : prev
            );
            lastReportedClubSigRef.current = clubSummarySignature(updated);
            onClubUpdated(updated);
            setEditModalOpen(false);
            void onRefreshClubs().catch(() => {});
          }}
          onDeleted={() => {
            setEditModalOpen(false);
            onNotify(`Deleted “${club.name}”`);
            onClubLeftOrDeleted(club.id);
          }}
          onClose={() => setEditModalOpen(false)}
        />
      )}

      {nominatePollId && (
        <NominateBookModal
          clubId={club.id}
          pollId={nominatePollId}
          onNominated={(updatedPoll) => {
            setDetail((prev) =>
              prev && prev.club.id === club.id
                ? {
                    ...prev,
                    polls: prev.polls.map((p) => (p.id === updatedPoll.id ? updatedPoll : p))
                  }
                : prev
            );
            setNominatePollId(null);
            onNotify('Nominated book for the poll');
          }}
          onClose={() => setNominatePollId(null)}
        />
      )}
    </section>
  );
};
