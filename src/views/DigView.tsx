import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Barcode,
  CaretDown,
  Check,
  CircleNotch,
  Globe,
  ListBullets,
  MagnifyingGlass,
  SlidersHorizontal,
  SquaresFour,
  UsersThree,
  X
} from '@phosphor-icons/react';
import { api, totalPollVotes } from '../api';
import { Book3D } from '../components/Book3D';
import { BookPeek } from '../components/BookPeek';
import { DigTabs } from '../components/DigTabs';
import { downloadShare } from '../components/DownloadBar';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { ResultActions, liveVersion } from '../components/ResultActions';
import type { Desk } from '../components/ResultActions';
import { useDialogFocus } from '../dialog';
import { groupEditions } from '../editions';
import type { Edition } from '../editions';
import { errorText } from '../format';
import type {
  ClubPoll,
  ClubSummary,
  DigSearchCache,
  DirectorySource,
  SearchResult,
  SearchScope,
  SearchSourceStatus
} from '../types';

export interface DigViewProps {
  /** What to search for on arrival; blank opens on the general listing. */
  initialQuery: string;
  /** Hears of every search, so that coming back from the TBR list repeats the last one. */
  onSearched: (query: string) => void;
  onOpenTab: (view: 'dig' | 'tbr') => void;
  desk: Desk;
  directories: DirectorySource[];
  onOpenDirectories: () => void;
  onOpenScanner: () => void;
  modalSuspended?: boolean;
  /** Optional joined Book Clubs for nominating search results to open club polls. */
  clubs?: ClubSummary[];
  /** Called after a search result is nominated to a club poll. */
  onNominatedToClub?: (clubName: string, bookTitle: string) => void;
  offline?: boolean;
  cachedSearch?: DigSearchCache | null;
  onCacheSearch?: (cache: DigSearchCache | null) => void;
}

const formatWord = (format: string) => (/pdf/i.test(format) ? 'PDF' : 'EPUB');

const PAGE_SIZE = 24;
const titleButton =
  'bg-transparent border-0 p-0 font-serif-editorial italic leading-tight text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors';

const SEARCH_SCOPES: ReadonlyArray<{ id: SearchScope; label: string; placeholder: string }> = [
  { id: 'all', label: 'All fields', placeholder: 'Search title, author, or ISBN across your directories…' },
  { id: 'title', label: 'Title', placeholder: 'Search by book title across your directories…' },
  { id: 'author', label: 'Author', placeholder: 'Search by author name across your directories…' },
  { id: 'isbn', label: 'ISBN', placeholder: 'Search by 10- or 13-digit ISBN…' }
];

const SEARCH_SCOPE_OPTIONS: ReadonlyArray<FolioSelectOption> = SEARCH_SCOPES.map((s) => ({
  value: s.id,
  label: s.label
}));

const LAYOUT_KEY = 'folio-dig-layout';
type Layout = 'grid' | 'list';

function storedLayout(): Layout {
  try {
    return window.localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

interface NominateDialogProps {
  result: SearchResult;
  clubs: ClubSummary[];
  onNominated: (clubName: string, bookTitle: string) => void;
  onClose: () => void;
}

/** Compact club poll picker for nominating a Dig search result directly to an open poll. */
const NominateDialog: React.FC<NominateDialogProps> = ({ result, clubs, onNominated, onClose }) => {
  const titleId = useId();
  const clubLabelId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [selectedClubId, setSelectedClubId] = useState(clubs[0]?.id ?? '');
  const [polls, setPolls] = useState<ClubPoll[]>([]);
  const [loadingPolls, setLoadingPolls] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [coverFailed, setCoverFailed] = useState(false);
  const submittingRef = useRef(false);
  const loadSeqRef = useRef(0);

  useDialogFocus(dialogRef);

  useEffect(() => {
    setCoverFailed(false);
  }, [result.coverUrl]);

  const busy = submittingId !== null;
  const activeClub = clubs.find((c) => c.id === selectedClubId) ?? clubs[0] ?? null;
  const clubOptions = useMemo<ReadonlyArray<FolioSelectOption>>(
    () =>
      clubs.map((c) => ({
        value: c.id,
        label: c.name,
        dot: c.accent_color || '#e2729b',
        subtitle: c.current_pick?.title
          ? c.current_pick.title
          : `${c.member_count} ${c.member_count === 1 ? 'member' : 'members'}`
      })),
    [clubs]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || dialogRef.current?.inert || dialogRef.current?.closest('[inert]')) return;
        if (document.querySelector('[data-folio-select-listbox]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  useEffect(() => {
    if (!activeClub) {
      setPolls([]);
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoadingPolls(true);
    setLoadError(null);
    setSubmitError(null);
    api
      .getClubPolls(activeClub.id)
      .then((list) => {
        if (seq !== loadSeqRef.current) return;
        setPolls(list.filter((p) => p.status === 'open'));
      })
      .catch((err) => {
        if (seq !== loadSeqRef.current) return;
        setPolls([]);
        setLoadError(errorText(err, 'Could not load polls for this club.'));
      })
      .finally(() => {
        if (seq === loadSeqRef.current) setLoadingPolls(false);
      });
    return () => {
      loadSeqRef.current += 1;
    };
  }, [activeClub?.id]);

  const nominationPayload = {
    title: result.title,
    author: result.author,
    cover_url: result.coverUrl ? api.searchCoverSrc(result.coverUrl) : '',
    source_name: result.sourceName,
    download_url: result.downloadUrl,
    spine_color: result.spineColor || '#7d1d1c'
  };

  const handleNominateToPoll = async (poll: ClubPoll) => {
    if (!activeClub || submittingRef.current) return;
    submittingRef.current = true;
    setSubmittingId(poll.id);
    setSubmitError(null);
    try {
      await api.addClubPollOption(activeClub.id, poll.id, nominationPayload);
      onNominated(activeClub.name, result.title);
      onClose();
    } catch (err) {
      setSubmitError(errorText(err, 'Could not add this book to the poll.'));
    } finally {
      submittingRef.current = false;
      setSubmittingId(null);
    }
  };

  const handleCreatePollAndNominate = async () => {
    if (!activeClub || submittingRef.current) return;
    submittingRef.current = true;
    setSubmittingId('__new__');
    setSubmitError(null);
    try {
      await api.createClubPoll(activeClub.id, {
        title: 'Next Pick',
        options: [nominationPayload]
      });
      onNominated(activeClub.name, result.title);
      onClose();
    } catch (err) {
      setSubmitError(errorText(err, 'Could not start a poll in this club.'));
    } finally {
      submittingRef.current = false;
      setSubmittingId(null);
    }
  };

  const coverSrc = result.coverUrl ? api.searchCoverSrc(result.coverUrl) : '';

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full sm:max-w-[440px] max-h-[88dvh] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/14 rounded-t-2xl sm:rounded-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-5 shadow-2xl focus:outline-none"
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <div>
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#6f6a62]">
              BOOK CLUB POLL
            </div>
            <h3 id={titleId} className="font-serif-editorial italic text-[21px] text-[#f4f1ea] m-0">
              Nominate this book
            </h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close"
            className="touch-target-sq w-11 h-11 md:w-8 md:h-8 rounded-full grid place-items-center bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.1] border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-40"
          >
            <X size={15} />
          </button>
        </div>

        {/* Book Preview Strip */}
        <div className="flex items-center gap-3 p-2.5 rounded-xl bg-[#12110f] border border-[#f4f1ea]/10 mb-4">
          <div
            className="w-8 h-12 rounded-[3px] shrink-0 overflow-hidden border border-[#f4f1ea]/15"
            style={{
              background: `linear-gradient(155deg, ${result.spineColor || '#7d1d1c'}, ${result.spineDark || '#430d0c'})`
            }}
          >
            {coverSrc && !coverFailed && (
              <img
                src={coverSrc}
                alt=""
                onError={() => setCoverFailed(true)}
                className="w-full h-full object-cover block"
                referrerPolicy="no-referrer"
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-serif-editorial italic text-[14.5px] leading-snug text-[#f4f1ea] truncate">
              {result.title}
            </div>
            <div className="text-[11.5px] text-[#8f887d] truncate">
              {result.author || 'Unknown author'}
            </div>
          </div>
        </div>

        {/* Club Selector */}
        {clubs.length > 1 && (
          <div className="mb-4">
            <label
              id={clubLabelId}
              htmlFor="dig-nominate-club"
              className="block font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#6f6a62] mb-1.5"
            >
              Book club
            </label>
            <FolioSelect
              id="dig-nominate-club"
              ariaLabelledBy={clubLabelId}
              variant="default"
              value={activeClub?.id ?? ''}
              disabled={busy}
              onChange={setSelectedClubId}
              options={clubOptions}
            />
          </div>
        )}

        {/* Active Open Polls */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#6f6a62]">
              Open polls{activeClub ? ` · ${activeClub.name}` : ''}
            </span>
          </div>

          {loadingPolls ? (
            <div className="py-6 flex items-center justify-center gap-2 text-[12.5px] text-[#8f887d]">
              <CircleNotch size={15} className="animate-spin text-[#e2729b]" />
              <span>Loading polls…</span>
            </div>
          ) : loadError ? (
            <div
              role="alert"
              className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea]"
            >
              {loadError}
            </div>
          ) : polls.length === 0 ? (
            <div className="rounded-xl bg-[#12110f] border border-[#f4f1ea]/10 p-3.5 text-center flex flex-col items-center gap-2.5">
              <p className="m-0 text-[12.5px] text-[#8f887d]">
                No open polls in <span className="text-[#f4f1ea]">{activeClub?.name}</span> yet.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={handleCreatePollAndNominate}
                className="touch-target h-11 md:h-9 px-3.5 rounded-xl bg-[#a8385f] hover:bg-[#be406c] border border-[#e2729b]/45 text-[#f4f1ea] text-[12px] font-medium cursor-pointer transition-colors disabled:opacity-50"
              >
                {submittingId === '__new__' ? 'Starting poll…' : 'Start “Next Pick” poll & nominate'}
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 max-h-[220px] overflow-y-auto">
              {polls.map((poll) => {
                const adding = submittingId === poll.id;
                const total = totalPollVotes(poll);
                return (
                  <button
                    key={poll.id}
                    type="button"
                    disabled={busy}
                    onClick={() => handleNominateToPoll(poll)}
                    className="w-full min-h-11 flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/10 hover:border-[#e2729b]/50 text-left cursor-pointer transition-colors disabled:opacity-50"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-[#f4f1ea] truncate">{poll.title}</div>
                      <div className="font-mono-editorial text-[10px] text-[#8f887d]">
                        {poll.options.length} {poll.options.length === 1 ? 'nominee' : 'nominees'} · {total}{' '}
                        {total === 1 ? 'vote' : 'votes'}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono-editorial text-[10.5px] text-[#e2729b] whitespace-nowrap">
                      {adding ? 'Adding…' : '+ Nominate'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="rounded-xl bg-[#a8385f]/18 border border-[#e2729b]/40 px-3 py-2 text-[12px] text-[#f4f1ea] mt-1"
            >
              {submitError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const DigView: React.FC<DigViewProps> = ({
  initialQuery,
  onSearched,
  onOpenTab,
  desk,
  directories,
  onOpenDirectories,
  onOpenScanner,
  modalSuspended = false,
  clubs,
  onNominatedToClub,
  offline,
  cachedSearch,
  onCacheSearch
}) => {
  const isOffline = Boolean(offline || desk.offline);
  const effectiveDesk = useMemo<Desk>(
    () => (desk.offline === isOffline ? desk : { ...desk, offline: isOffline }),
    [desk, isOffline]
  );
  const enabledDirs = useMemo(() => directories.filter((d) => d.enabled), [directories]);
  const cachedSourceValid =
    !cachedSearch ||
    cachedSearch.selectedSource === 'all' ||
    directories.length === 0 ||
    enabledDirs.some((d) => d.id === cachedSearch.selectedSource);
  const canUseCache = Boolean(cachedSearch && cachedSearch.query === initialQuery && cachedSourceValid);

  const [query, setQuery] = useState(() => (canUseCache ? cachedSearch!.query : initialQuery));
  const [activeQuery, setActiveQuery] = useState(() => (canUseCache ? cachedSearch!.query : initialQuery));
  const [scope, setScope] = useState<SearchScope>(() => (canUseCache ? cachedSearch!.scope : 'all'));
  const [activeScope, setActiveScope] = useState<SearchScope>(() => (canUseCache ? cachedSearch!.scope : 'all'));
  const [selectedSource, setSelectedSource] = useState(() => (canUseCache ? cachedSearch!.selectedSource : 'all'));
  const [activeSource, setActiveSource] = useState(() => (canUseCache ? cachedSearch!.selectedSource : 'all'));
  const [results, setResults] = useState<SearchResult[]>(() => (canUseCache ? cachedSearch!.results : []));
  const [sourceStats, setSourceStats] = useState<SearchSourceStatus[]>(() =>
    canUseCache ? cachedSearch!.sourceStats : []
  );
  const [suggestion, setSuggestion] = useState<string | null>(() => (canUseCache ? cachedSearch!.suggestion : null));
  const [shown, setShown] = useState(() => (canUseCache ? Math.max(PAGE_SIZE, cachedSearch!.shown) : PAGE_SIZE));
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [layout, setLayout] = useState(storedLayout);
  const [dirMenuOpen, setDirMenuOpen] = useState(false);
  const [nominateTarget, setNominateTarget] = useState<SearchResult | null>(null);

  /** The book that was picked up, and the element it was picked up from. */
  const [held, setHeld] = useState<{ edition: Edition; origin: HTMLElement | null } | null>(null);
  const putBack = useCallback(() => setHeld(null), []);
  const places = useRef(new Map<string, HTMLElement>());
  const dirMenuRef = useRef<HTMLDivElement>(null);
  const dirTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const editions = useMemo(() => groupEditions(results), [results]);
  const { queue, tbr } = desk;

  const statBySourceId = useMemo(() => {
    const map = new Map<string, SearchSourceStatus>();
    for (const s of sourceStats) map.set(s.sourceId, s);
    return map;
  }, [sourceStats]);

  // Dismiss Directories dropdown on Escape or outside tap/click.
  useEffect(() => {
    if (!dirMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDirMenuOpen(false);
        dirTriggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: Event) => {
      if (dirMenuRef.current && !dirMenuRef.current.contains(e.target as Node)) {
        setDirMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [dirMenuOpen]);

  // Searches can overlap (typing, then tapping a source). Only the newest one may fill the page.
  const latestSearch = useRef(0);
  const hasLoaded = useRef(canUseCache);

  const runSearch = async (q = query, src = selectedSource, nextScope = scope) => {
    if (isOffline) return;
    const validSrc =
      src === 'all' || directories.length === 0 || enabledDirs.some((d) => d.id === src) ? src : 'all';
    if (validSrc !== src) setSelectedSource(validSrc);
    hasLoaded.current = true;
    const ticket = ++latestSearch.current;
    onSearched(q);
    setSearching(true);
    setSearchError(null);
    setSuggestion(null);
    try {
      const data = await api.search(q, validSrc, nextScope);
      if (ticket !== latestSearch.current) return;
      const nextSuggestion = data.suggestion ?? null;
      setActiveQuery(q);
      setActiveScope(nextScope);
      setActiveSource(validSrc);
      setResults(data.results);
      setSourceStats(data.sources);
      setSuggestion(nextSuggestion);
      setShown(PAGE_SIZE);
      onCacheSearch?.({
        query: q,
        scope: nextScope,
        selectedSource: validSrc,
        results: data.results,
        sourceStats: data.sources,
        suggestion: nextSuggestion,
        shown: PAGE_SIZE
      });
    } catch (err) {
      if (ticket !== latestSearch.current) return;
      setResults([]);
      setSourceStats([]);
      setSuggestion(null);
      setShown(PAGE_SIZE);
      setSearchError(errorText(err, 'The search did not complete'));
      onCacheSearch?.(null);
    } finally {
      if (ticket === latestSearch.current) setSearching(false);
    }
  };

  useEffect(() => {
    if (canUseCache) {
      onSearched(cachedSearch!.query);
    }
    // An answer that arrives after leaving this view is ignored.
    return () => {
      latestSearch.current += 1;
    };
  }, []);

  useEffect(() => {
    if (
      directories.length > 0 &&
      selectedSource !== 'all' &&
      !enabledDirs.some((d) => d.id === selectedSource)
    ) {
      setSelectedSource('all');
    }
  }, [directories.length, enabledDirs, selectedSource]);

  useEffect(() => {
    if (!isOffline && !hasLoaded.current) {
      void runSearch(initialQuery, selectedSource, scope);
    }
  }, [isOffline]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isOffline) return;
    void runSearch(query, selectedSource, scope);
  };

  const handleShowMore = () => {
    const next = shown + PAGE_SIZE;
    setShown(next);
    onCacheSearch?.({
      query: activeQuery,
      scope: activeScope,
      selectedSource: activeSource,
      results,
      sourceStats,
      suggestion,
      shown: next
    });
  };

  const searchByAuthor = (author: string) => {
    if (isOffline) return;
    const clean = author.trim();
    if (!clean || /^unknown\b/i.test(clean)) return;
    setQuery(clean);
    setScope('author');
    void runSearch(clean, selectedSource, 'author');
  };

  const selectDirectorySource = (sourceId: string) => {
    setSelectedSource(sourceId);
    setDirMenuOpen(false);
    if (!isOffline) void runSearch(query, sourceId, scope);
  };

  const handleScopeChange = (nextVal: string) => {
    const next = nextVal as SearchScope;
    setScope(next);
    if (query.trim() && !isOffline) void runSearch(query, selectedSource, next);
  };

  const activeScopeMeta = SEARCH_SCOPES.find((s) => s.id === scope) ?? SEARCH_SCOPES[0];
  const visibleEditions = editions.slice(0, shown);
  const remainingCount = editions.length - visibleEditions.length;
  const offlineTitle = 'Available when connected to your Folio server';

  const pickLayout = (next: Layout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Storage is off: the choice lasts until the page is closed.
    }
  };

  const pickUp = (edition: Edition) => setHeld({ edition, origin: places.current.get(edition.id) ?? null });
  const placeRef = (id: string) => (element: HTMLElement | null) => {
    if (element) places.current.set(id, element);
    else places.current.delete(id);
  };
  const offeredBy = ({ versions }: Edition) =>
    versions.length > 1 ? `${versions.length} copies` : `${versions[0].sourceName} · ${versions[0].format}`;

  // Active source label, status dot, and count badge for the Directories dropdown trigger.
  const activeDir = selectedSource === 'all' ? null : enabledDirs.find((d) => d.id === selectedSource) ?? null;
  const effectiveSource = activeDir ? activeDir.id : 'all';
  const totalResultCount = sourceStats.reduce((sum, s) => sum + (s.ok ? s.count : 0), 0);
  const allDotClass =
    sourceStats.length === 0
      ? enabledDirs.length > 0
        ? 'bg-[#7fa886]'
        : 'bg-[#6f6a62]'
      : sourceStats.some((s) => s.ok)
        ? 'bg-[#7fa886]'
        : 'bg-[#f87171]';
  const activeStat = activeDir ? statBySourceId.get(activeDir.id) : undefined;
  const triggerLabel = activeDir ? activeDir.name : 'All Directories';
  const triggerDotClass = activeDir
    ? activeStat
      ? activeStat.ok
        ? 'bg-[#7fa886]'
        : 'bg-[#f87171]'
      : 'bg-[#6f6a62]'
    : allDotClass;
  const triggerCount = activeDir
    ? activeStat
      ? activeStat.ok
        ? String(activeStat.count)
        : '!'
      : '—'
    : sourceStats.length > 0
      ? String(totalResultCount)
      : String(enabledDirs.length);

  const failedSources = sourceStats.filter((s) => !s.ok);
  const canNominate = Boolean(clubs && clubs.length > 0);

  return (
    <section className="folio-page">
      {/* Row 1: Unified Folio Page Header (matches Shelves pixel-for-pixel) */}
      <header className="folio-page-header">
        <div>
          <div className="folio-eyebrow">PUBLIC DIRECTORIES · OPDS · CATALOGS</div>
          <h1 className="folio-page-title">
            Dig <em className="font-serif-editorial italic font-normal text-[#e2729b]">next.</em>
          </h1>
        </div>
      </header>

      {/* Row 2: [Search | TBR (N)] leading · Directories trailing */}
      <div className="flex items-center justify-between gap-2 min-h-11 md:min-h-9 mb-3.5">
        <DigTabs current="dig" tbrCount={tbr.length} onOpen={onOpenTab} />
        <button
          type="button"
          onClick={onOpenDirectories}
          className="touch-target h-11 md:h-9 inline-flex items-center gap-2 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/14 rounded-lg px-3 font-mono-editorial text-[11px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors whitespace-nowrap shrink-0"
        >
          <Globe size={14} className="text-[#c9c4ba] shrink-0" />
          <span>Directories</span>
          {enabledDirs.length > 0 && (
            <span
              className="w-1.5 h-1.5 rounded-full bg-[#7fa886] shrink-0"
              title={`${enabledDirs.length} connected`}
              aria-hidden="true"
            />
          )}
        </button>
      </div>

      {isOffline && (
        <div
          role="status"
          className="mb-4 px-3.5 py-2 rounded-lg bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[11px] text-[#968f84]"
        >
          Offline · saved view — searching directories, fetching files, and barcode scanning require your Folio server.
        </div>
      )}

      {/* Row 3 (wide >= 1100px: Search + Dig + Directories dropdown + [grid|list] all inline; narrow < 1100px: Search on Row 3, controls cleanly on Row 4) */}
      <div className="flex flex-col min-[1100px]:flex-row min-[1100px]:items-center gap-2.5 mb-5">
        <form onSubmit={handleSubmit} className="flex items-center gap-2 flex-1 min-w-0">
          <div className="touch-group flex-1 min-w-0 min-h-11 md:min-h-0 md:h-10 flex items-center gap-2 bg-[#12110f] border border-[#f4f1ea]/15 rounded-[10px] pl-3 pr-0.5 md:pr-1.5 shadow-[inset_0_2px_5px_rgba(0,0,0,0.24)] focus-within:border-[#e2729b] focus-within:shadow-[0_0_0_3px_rgba(226,114,155,0.14)] transition-all">
            <MagnifyingGlass size={15} className="text-[#e2729b] shrink-0 pointer-events-none" />
            <div className="hidden sm:flex items-center h-8 touch-group shrink-0">
              <FolioSelect
                variant="ghost"
                align="left"
                menuMinWidth={168}
                value={scope}
                disabled={isOffline}
                onChange={handleScopeChange}
                options={SEARCH_SCOPE_OPTIONS}
                ariaLabel="Search field"
              />
            </div>
            <span className="hidden sm:block w-px h-[18px] bg-[#f4f1ea]/12 shrink-0" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              data-folio-search="true"
              value={query}
              disabled={isOffline}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  e.preventDefault();
                  setQuery('');
                }
              }}
              placeholder={activeScopeMeta.placeholder}
              aria-label="Search your directories"
              maxLength={200}
              enterKeyHint="search"
              className="flex-1 min-w-0 bg-transparent text-[#f4f1ea] placeholder:text-[#968f84] border-0 py-2 md:py-1.5 text-[13px] focus:outline-none disabled:opacity-55 disabled:cursor-not-allowed"
            />
            {query && !isOffline && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
                title="Clear search"
                className="touch-target-sq w-11 h-11 md:w-8 md:h-8 rounded-[7px] border-0 bg-transparent hover:bg-[#1e1d1b] text-[#968f84] hover:text-[#f4f1ea] grid place-items-center cursor-pointer shrink-0 transition-colors"
              >
                <X size={14} />
              </button>
            )}
            <span className="w-px h-[20px] bg-[#f4f1ea]/12 shrink-0" aria-hidden="true" />
            <button
              type="button"
              disabled={isOffline}
              onClick={onOpenScanner}
              title={isOffline ? offlineTitle : 'Scan a barcode or upload a file'}
              aria-label="Scan a barcode or upload a file"
              className="touch-target-sq w-11 h-11 md:w-8 md:h-8 rounded-[7px] border-0 bg-transparent hover:bg-[#1e1d1b] text-[#968f84] hover:text-[#f4f1ea] grid place-items-center cursor-pointer shrink-0 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Barcode size={17} />
            </button>
          </div>

          {/* Dig CTA with centered spinner overlay over invisible text -> zero width jump */}
          <button
            type="submit"
            disabled={searching || isOffline}
            title={isOffline ? 'Searching directories requires your Folio server' : undefined}
            aria-label={searching ? 'Searching directories' : 'Dig'}
            className="touch-target relative h-11 md:h-10 min-w-11 inline-flex items-center justify-center bg-[#a8385f]/20 hover:bg-[#a8385f] border border-[#e2729b]/40 hover:border-[#e2729b] text-[#e99ab5] hover:text-[#f4f1ea] text-[13px] font-medium px-4 rounded-[10px] cursor-pointer whitespace-nowrap shrink-0 transition-colors disabled:opacity-55 disabled:cursor-not-allowed"
          >
            <span className={searching ? 'invisible' : ''}>Dig</span>
            {searching && (
              <span className="absolute inset-0 grid place-items-center" aria-hidden="true">
                <CircleNotch size={16} weight="bold" className="animate-spin text-[#e2729b]" />
              </span>
            )}
          </button>
        </form>

        {/* Directories Dropdown Menu + Mobile Scope Select (< sm) + [grid | list] Toggle */}
        <div className="flex flex-wrap sm:flex-nowrap items-center justify-between min-[1100px]:justify-end gap-2 shrink-0 min-w-0">
          <div ref={dirMenuRef} className="relative min-w-0 basis-full sm:basis-auto flex-1 min-[1100px]:flex-initial">
            <button
              ref={dirTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={dirMenuOpen}
              onClick={() => setDirMenuOpen((open) => !open)}
              className="touch-target h-11 md:h-10 w-full min-[1100px]:w-auto min-[1100px]:max-w-[220px] inline-flex items-center justify-between gap-2 bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/15 hover:border-[#f4f1ea]/25 rounded-[10px] px-3 font-mono-editorial text-[11px] text-[#f4f1ea] cursor-pointer transition-colors min-w-0"
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${triggerDotClass}`} aria-hidden="true" />
                <span className="truncate min-w-0">{triggerLabel}</span>
              </span>
              <span className="inline-flex items-center gap-1.5 shrink-0">
                <span className="text-[10.5px] text-[#8f887d] tabular-nums">{triggerCount}</span>
                <CaretDown
                  size={12}
                  className={`text-[#8f887d] transition-transform ${dirMenuOpen ? 'rotate-180' : ''}`}
                />
              </span>
            </button>

            {dirMenuOpen && (
              <div
                role="menu"
                aria-label="Filter by directory"
                className="absolute left-0 min-[1100px]:left-auto min-[1100px]:right-0 top-[calc(100%+6px)] z-30 w-[min(290px,calc(100vw-32px))] rounded-xl bg-[#1e1d1b] border border-[#f4f1ea]/14 shadow-2xl p-1.5"
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={effectiveSource === 'all'}
                  onClick={() => selectDirectorySource('all')}
                  className={`touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2.5 px-2.5 py-2 rounded-lg border-0 text-left cursor-pointer transition-colors ${
                    effectiveSource === 'all'
                      ? 'bg-[#262421] text-[#f4f1ea]'
                      : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                  }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${allDotClass}`} aria-hidden="true" />
                  <span className="text-[12.5px] font-medium truncate min-w-0 flex-1">All Directories</span>
                  <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                    {sourceStats.length > 0 ? totalResultCount : enabledDirs.length}
                  </span>
                  <span className="w-3.5 shrink-0 grid place-items-center text-[#e2729b]">
                    {effectiveSource === 'all' && <Check size={13} weight="bold" />}
                  </span>
                </button>

                {enabledDirs.length > 0 && <div className="h-px bg-[#f4f1ea]/10 my-1" />}

                <div className="max-h-[250px] overflow-y-auto flex flex-col gap-0.5">
                  {enabledDirs.map((dir) => {
                    const stat = statBySourceId.get(dir.id);
                    const dotClass = stat
                      ? stat.ok
                        ? 'bg-[#7fa886]'
                        : 'bg-[#f87171]'
                      : 'bg-[#6f6a62]';
                    const active = effectiveSource === dir.id;
                    return (
                      <button
                        key={dir.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        title={stat && !stat.ok ? `${dir.name}: ${stat.error || 'offline'}` : dir.name}
                        onClick={() => selectDirectorySource(dir.id)}
                        className={`touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2.5 px-2.5 py-2 rounded-lg border-0 text-left cursor-pointer transition-colors ${
                          active
                            ? 'bg-[#262421] text-[#f4f1ea]'
                            : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                        }`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
                        <span className="text-[12.5px] truncate min-w-0 flex-1">{dir.name}</span>
                        <span
                          className={`font-mono-editorial text-[10.5px] tabular-nums shrink-0 ${
                            stat && !stat.ok ? 'text-[#f87171]' : 'text-[#8f887d]'
                          }`}
                        >
                          {stat ? (stat.ok ? stat.count : 'err') : '—'}
                        </span>
                        <span className="w-3.5 shrink-0 grid place-items-center text-[#e2729b]">
                          {active && <Check size={13} weight="bold" />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="h-px bg-[#f4f1ea]/10 my-1" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDirMenuOpen(false);
                    onOpenDirectories();
                  }}
                  className="touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2 px-2.5 py-2 rounded-lg border-0 bg-transparent hover:bg-[#f4f1ea]/[0.05] font-mono-editorial text-[11px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  <SlidersHorizontal size={12} className="shrink-0" />
                  <span className="truncate">Manage directories…</span>
                </button>
              </div>
            )}
          </div>

          <FolioSelect
            variant="compact"
            className="sm:hidden flex-1 min-w-0"
            triggerClassName="w-full h-10"
            menuMinWidth={168}
            value={scope}
            disabled={isOffline}
            onChange={handleScopeChange}
            options={SEARCH_SCOPE_OPTIONS}
            ariaLabel="Search field"
          />

          {/* [grid | list] Layout Toggle */}
          <div
            role="group"
            aria-label="Layout"
            className="touch-group min-h-11 md:min-h-0 md:h-10 shrink-0 inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/12 rounded-[10px] p-0.5 md:p-[3px] gap-0.5"
          >
            {(['grid', 'list'] as const).map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => pickLayout(id)}
                aria-pressed={layout === id}
                aria-label={id === 'grid' ? 'Show as a grid' : 'Show as a list'}
                title={id === 'grid' ? 'Grid' : 'List'}
                className={`touch-target-sq w-11 h-11 md:w-8 md:h-full grid place-items-center rounded-[7px] border-0 cursor-pointer transition-colors ${
                  layout === id ? 'bg-[#262421] text-[#f4f1ea]' : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
                }`}
              >
                {id === 'grid' ? <SquaresFour size={15} /> : <ListBullets size={15} />}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Quiet warning only when one or more directories failed to respond */}
      {failedSources.length > 0 && !searching && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-4 font-mono-editorial text-[10.5px] text-[#f87171]"
        >
          {failedSources.map((s) => (
            <span key={s.sourceId} className="inline-flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-[#f87171]" />
              {s.sourceName}: {s.error || 'offline'}
            </span>
          ))}
        </div>
      )}

      {/* Result Count Readout */}
      {!searching && editions.length > 0 && (
        <div className="mb-3 font-mono-editorial tabular-nums text-[11px] text-[#968f84]">
          Showing {visibleEditions.length} of {editions.length} {editions.length === 1 ? 'book' : 'books'}
        </div>
      )}

      {/* Spelling suggestion when a typo hit fewer catalogs */}
      {suggestion && !searching && (
        <div className="flex items-center gap-2 mb-4 text-[12.5px] text-[#968f84]">
          <span>Did you mean</span>
          <button
            type="button"
            disabled={isOffline}
            onClick={() => {
              if (isOffline) return;
              setQuery(suggestion);
              void runSearch(suggestion, selectedSource, scope);
            }}
            className="touch-target min-h-11 md:min-h-0 bg-[#e2729b]/12 hover:bg-[#e2729b]/22 border border-[#e2729b]/40 rounded-full px-3.5 md:px-3 py-1 md:py-0.5 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {suggestion}
          </button>
          <span>?</span>
        </div>
      )}

      {/* Search Results as Living 3D Hardcovers */}
      {searching ? (
        <div
          role="status"
          aria-label="Searching your connected book directories"
          className="md:max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] md:overflow-y-auto md:overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 py-5 mb-7"
        >
          {layout === 'list' ? (
            <ul className="list-none m-0 p-0">
              {Array.from({ length: 6 }, (_, i) => (
                <li
                  key={i}
                  className={`flex items-center gap-4 sm:gap-5 py-3.5 ${i < 5 ? 'border-b border-[#f4f1ea]/10' : ''}`}
                >
                  <div
                    aria-hidden="true"
                    className="shrink-0 w-[56px] h-[84px] rounded-[2px_4px_4px_2px] bg-gradient-to-br from-[#262421] to-[#1e1d1b] border-l-[6px] border-[#12110f] shadow-[0_6px_12px_rgba(0,0,0,0.35)] motion-safe:animate-pulse"
                  />
                  <div className="min-w-0 flex-1 flex flex-col gap-2 motion-safe:animate-pulse">
                    <div className="h-4 w-48 max-w-[75%] rounded bg-[#262421]" />
                    <div className="h-3 w-32 max-w-[50%] rounded bg-[#1e1d1b]" />
                    <div className="h-2.5 w-24 rounded bg-[#1e1d1b] mt-0.5" />
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-5 gap-y-7">
              {Array.from({ length: 10 }, (_, i) => (
                <div key={i} className="flex flex-col items-center text-center gap-2 motion-safe:animate-pulse">
                  <div
                    aria-hidden="true"
                    className="w-[112px] h-[168px] rounded-[2px_5px_5px_2px] bg-gradient-to-br from-[#262421] to-[#1e1d1b] border-l-[8px] border-[#12110f] shadow-[0_10px_18px_rgba(0,0,0,0.42)]"
                    style={{ transform: 'perspective(800px) rotateY(16deg)' }}
                  />
                  <div className="h-2.5 w-20 rounded bg-[#1e1d1b] mt-1" />
                  <div className="h-3.5 w-28 max-w-[85%] rounded bg-[#262421]" />
                  <div className="h-2.5 w-20 rounded bg-[#1e1d1b]" />
                </div>
              ))}
            </div>
          )}
        </div>
      ) : searchError ? (
        <div role="alert" className="py-12 text-center font-serif-editorial italic text-[#968f84]">
          {searchError}
        </div>
      ) : results.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#968f84]">
          {isOffline
            ? 'You are offline. Reconnect to your Folio server to search your directories.'
            : 'No matches yet. Try searching an author like “Jane Austen”, “Verne”, or “Dumas”, or add another OPDS directory.'}
        </div>
      ) : layout === 'list' ? (
        <div className="md:max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] md:overflow-y-auto md:overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 mb-7">
          <ul className="list-none m-0 p-0">
            {visibleEditions.map((edition, idx, arr) => {
              const [best] = edition.versions;
              const year = edition.versions.find((version) => version.year)?.year;
              const about = edition.versions.find((version) => version.summary)?.summary;
              return (
                <li
                  key={edition.id}
                  className={`flex items-center gap-4 sm:gap-5 py-3.5 ${idx < arr.length - 1 ? 'border-b border-[#f4f1ea]/10' : ''}`}
                >
                  <div ref={placeRef(edition.id)} className="shrink-0">
                    <Book3D
                      title={best.title}
                      author={best.author}
                      coverUrl={api.searchCoverSrc(best.coverUrl)}
                      spineColor={best.spineColor}
                      spineDark={best.spineDark}
                      dims={{ bw: 56, bh: 84, bd: 10 }}
                      pose="angled"
                      decorative
                      ariaLabel={`Look inside ${best.title}`}
                      onClick={() => pickUp(edition)}
                    />
                  </div>
                  <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-6">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => pickUp(edition)}
                        className={`${titleButton} text-left text-[16px] line-clamp-2`}
                      >
                        {best.title}
                      </button>
                      <div className="text-[12px] text-[#968f84] truncate mt-0.5">
                        {best.author && !/^unknown\b/i.test(best.author) && !isOffline ? (
                          <button
                            type="button"
                            onClick={() => searchByAuthor(best.author)}
                            title={`Search books by ${best.author}`}
                            className="bg-transparent border-0 p-0 text-[12px] text-[#968f84] hover:text-[#e2729b] cursor-pointer transition-colors"
                          >
                            {best.author}
                          </button>
                        ) : (
                          best.author
                        )}
                        {year ? ` · ${year}` : ''}
                      </div>
                      {about && (
                        <p className="hidden sm:[display:-webkit-box] text-[12.5px] leading-snug text-[#968f84] m-0 mt-1.5 line-clamp-2">
                          {about}
                        </p>
                      )}
                      <div className="font-mono-editorial text-[10px] tracking-[0.08em] text-[#e2729b] uppercase mt-1.5">
                        {offeredBy(edition)}
                      </div>
                    </div>
                    <div className="shrink-0 mt-2 sm:mt-0 sm:w-[196px] flex flex-col items-start gap-1.5">
                      <ResultActions item={liveVersion(edition.versions, effectiveDesk)} desk={effectiveDesk} align="start" />
                      {canNominate && (
                        <button
                          type="button"
                          disabled={isOffline}
                          onClick={() => setNominateTarget(best)}
                          title={isOffline ? offlineTitle : 'Nominate to a Book Club poll'}
                          className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1 bg-transparent border-0 p-0 font-mono-editorial text-[10.5px] text-[#968f84] hover:text-[#e2729b] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                        >
                          <UsersThree size={12} />
                          <span>Nominate</span>
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {remainingCount > 0 && (
            <div className="flex flex-col items-center gap-2 py-5 border-t border-[#f4f1ea]/10">
              <span className="font-mono-editorial tabular-nums text-[11px] text-[#8c8579]">
                Showing {visibleEditions.length} of {editions.length}
              </span>
              <button
                type="button"
                onClick={handleShowMore}
                className="touch-target min-h-11 md:min-h-0 md:h-[34px] px-4 py-1.5 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 hover:border-[#e2729b]/50 font-mono-editorial tabular-nums text-[11px] text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Show more ({Math.min(PAGE_SIZE, remainingCount)} more)
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="md:max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] md:overflow-y-auto md:overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 py-5 mb-7">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-5 gap-y-7">
            {visibleEditions.map((edition) => {
              const [best] = edition.versions;
              return (
                <div key={edition.id} className="flex flex-col items-center text-center gap-1.5">
                  <div ref={placeRef(edition.id)}>
                    <Book3D
                      title={best.title}
                      author={best.author}
                      coverUrl={api.searchCoverSrc(best.coverUrl)}
                      spineColor={best.spineColor}
                      spineDark={best.spineDark}
                      pages={best.pages}
                      size="sm"
                      pose="angled"
                      decorative
                      ariaLabel={`Look inside ${best.title}`}
                      onClick={() => pickUp(edition)}
                    />
                  </div>
                  <div className="font-mono-editorial text-[10px] tracking-[0.08em] text-[#e2729b] uppercase mt-0.5">
                    {offeredBy(edition)}
                  </div>
                  <button type="button" onClick={() => pickUp(edition)} className={`${titleButton} text-[14.5px] line-clamp-2`}>
                    {best.title}
                  </button>
                  {best.author && !/^unknown\b/i.test(best.author) && !isOffline ? (
                    <button
                      type="button"
                      onClick={() => searchByAuthor(best.author)}
                      title={`Search books by ${best.author}`}
                      className="bg-transparent border-0 p-0 text-[11px] text-[#968f84] hover:text-[#e2729b] truncate w-full cursor-pointer transition-colors"
                    >
                      {best.author}
                    </button>
                  ) : (
                    <div className="text-[11px] text-[#968f84] truncate w-full">{best.author}</div>
                  )}
                  <ResultActions item={liveVersion(edition.versions, effectiveDesk)} desk={effectiveDesk} />
                  {canNominate && (
                    <button
                      type="button"
                      disabled={isOffline}
                      onClick={() => setNominateTarget(best)}
                      title={isOffline ? offlineTitle : 'Nominate to a Book Club poll'}
                      className="touch-target min-h-11 md:min-h-0 inline-flex items-center gap-1 bg-transparent border-0 p-0 font-mono-editorial text-[10px] text-[#8c8579] hover:text-[#e2729b] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                    >
                      <UsersThree size={11} />
                      <span>Nominate</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {remainingCount > 0 && (
            <div className="flex flex-col items-center gap-2 pt-6 pb-2 border-t border-[#f4f1ea]/10 mt-6">
              <span className="font-mono-editorial tabular-nums text-[11px] text-[#8c8579]">
                Showing {visibleEditions.length} of {editions.length}
              </span>
              <button
                type="button"
                onClick={handleShowMore}
                className="touch-target min-h-11 md:min-h-0 md:h-[34px] px-4 py-1.5 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 hover:border-[#e2729b]/50 font-mono-editorial tabular-nums text-[11px] text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Show more ({Math.min(PAGE_SIZE, remainingCount)} more)
              </button>
            </div>
          )}
        </div>
      )}

      {held && (
        <BookPeek
          key={held.edition.id}
          versions={held.edition.versions}
          origin={held.origin}
          desk={effectiveDesk}
          onClose={putBack}
          suspended={modalSuspended}
        />
      )}

      {nominateTarget && clubs && clubs.length > 0 && (
        <NominateDialog
          result={nominateTarget}
          clubs={clubs}
          onNominated={(clubName, bookTitle) => onNominatedToClub?.(clubName, bookTitle)}
          onClose={() => setNominateTarget(null)}
        />
      )}

      {/* Kindle Acquisition Ledger */}
      <div className="border-t border-[#f4f1ea]/10 pt-5">
        <div className="flex justify-between items-center font-mono-editorial text-[10.5px] tracking-[0.12em] text-[#8c8579] uppercase mb-2.5 flex-wrap gap-2">
          <span>KINDLE ACQUISITION LEDGER</span>
          <span>DOWNLOAD → CALIBRE FIX → @KINDLE.COM</span>
        </div>

        {queue.length === 0 ? (
          <div className="py-6 font-serif-editorial italic text-[13.5px] text-[#8c8579] border-t border-[#f4f1ea]/10">
            No recent downloads yet. Tap “+ Fetch EPUB →” on any book above to pull it straight to your home server.
          </div>
        ) : (
          <div className="md:max-h-[240px] md:overflow-y-auto md:overscroll-contain">
            {queue.map((job) => (
              <div
                key={job.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1.5fr)_130px_130px_54px] gap-2 items-center py-2.5 border-t border-[#f4f1ea]/10 text-[12.5px]"
              >
                <div className="min-w-0">
                  <div className="truncate">
                    <strong className="font-medium text-[#f4f1ea]">{job.title}</strong>{' '}
                    <span className="text-[11px] text-[#968f84]">· {job.author}</span>
                  </div>
                  {job.error && (
                    <div className="font-mono-editorial text-[11px] text-[#f87171] mt-0.5 break-words">
                      {job.error}
                    </div>
                  )}
                </div>
                <span className="hidden sm:inline font-mono-editorial text-[11px] text-[#968f84] truncate">
                  {job.source_name}
                </span>
                <span
                  className={`font-mono-editorial text-[11px] whitespace-nowrap ${
                    job.status === 'sent_to_kindle' || job.status === 'ready' || job.status === 'cataloged'
                      ? 'text-[#86efac]'
                      : job.status === 'failed'
                        ? 'text-[#f87171]'
                        : 'text-[#e2729b]'
                  }`}
                >
                  {job.status === 'sent_to_kindle'
                    ? '● Sent to Kindle'
                    : job.status === 'ready'
                      ? `● ${formatWord(job.format)} Saved`
                      : job.status === 'cataloged'
                        ? '● Added to Shelf'
                        : job.status === 'failed'
                          ? '✕ Failed'
                          : `↓ ${job.status}`}
                </span>
                <span className="hidden sm:inline font-mono-editorial tabular-nums text-[11px] text-[#8c8579] text-right">
                  {downloadShare(job) > 0 && `${downloadShare(job)}%`}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
