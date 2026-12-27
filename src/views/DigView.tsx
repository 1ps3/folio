import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Barcode, ListBullets, MagnifyingGlass, SlidersHorizontal, SquaresFour, X } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { BookPeek } from '../components/BookPeek';
import { DigTabs } from '../components/DigTabs';
import { downloadShare } from '../components/DownloadBar';
import { ResultActions, liveVersion } from '../components/ResultActions';
import type { Desk } from '../components/ResultActions';
import { groupEditions } from '../editions';
import type { Edition } from '../editions';
import { errorText } from '../format';
import type { DigSearchCache, DirectorySource, SearchResult, SearchScope, SearchSourceStatus } from '../types';

interface DigViewProps {
  /** What to search for on arrival; blank opens on the general listing. */
  initialQuery: string;
  /** Hears of every search, so that coming back from the TBR list repeats the last one. */
  onSearched: (query: string) => void;
  onOpenTab: (view: 'dig' | 'tbr') => void;
  desk: Desk;
  directories: DirectorySource[];
  onOpenDirectories: () => void;
  onOpenScanner: () => void;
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

const LAYOUT_KEY = 'folio-dig-layout';
type Layout = 'grid' | 'list';

function storedLayout(): Layout {
  try {
    return window.localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

export const DigView: React.FC<DigViewProps> = ({
  initialQuery,
  onSearched,
  onOpenTab,
  desk,
  directories,
  onOpenDirectories,
  onOpenScanner,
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
  /** The book that was picked up, and the element it was picked up from. */
  const [held, setHeld] = useState<{ edition: Edition; origin: HTMLElement | null } | null>(null);
  const putBack = useCallback(() => setHeld(null), []);
  const places = useRef(new Map<string, HTMLElement>());
  const searchInputRef = useRef<HTMLInputElement>(null);

  const editions = useMemo(() => groupEditions(results), [results]);
  const statById = useMemo(() => new Map(sourceStats.map((s) => [s.sourceId, s])), [sourceStats]);
  const failedSources = useMemo(() => sourceStats.filter((s) => !s.ok), [sourceStats]);
  const { queue, tbr } = desk;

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
    runSearch(query, selectedSource, scope);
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
    runSearch(clean, selectedSource, 'author');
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

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-5 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            PUBLIC DIRECTORIES + CUSTOM OPDS + OPTIONAL *ARR
          </div>
          <h1 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Dig <em className="font-serif-editorial italic font-normal text-[#e2729b]">next.</em>
          </h1>
        </div>

        <DigTabs current="dig" tbrCount={tbr.length} onOpen={onOpenTab} />
      </div>

      {isOffline && (
        <div
          role="status"
          className="mb-4 px-3.5 py-2 rounded-lg bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[11px] text-[#968f84]"
        >
          Offline · saved view — searching directories, fetching files, and barcode scanning require your Folio server.
        </div>
      )}

      {/* Integrated Search Rail (2B) with pink magnifying glass, responsive field scope & Dig submit */}
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5 sm:gap-2 mb-2.5 sm:mb-3">
        <div className="flex-1 min-w-0 h-11 flex items-center gap-1.5 sm:gap-2 bg-[#12110f] border border-[#f4f1ea]/15 rounded-[10px] pl-2.5 sm:pl-3.5 pr-0.5 sm:pr-1.5 shadow-[inset_0_2px_5px_rgba(0,0,0,0.24)] focus-within:border-[#e2729b] focus-within:shadow-[0_0_0_3px_rgba(226,114,155,0.14)] transition-all">
          <MagnifyingGlass size={16} className="text-[#e2729b] shrink-0 pointer-events-none" />
          <select
            value={scope}
            disabled={isOffline}
            onChange={(e) => {
              const next = e.target.value as SearchScope;
              setScope(next);
              if (query.trim() && !isOffline) runSearch(query, selectedSource, next);
            }}
            aria-label="Search field"
            className="hidden sm:block bg-transparent border-0 text-[#c9c4ba] hover:text-[#f4f1ea] font-mono-editorial text-[11px] py-1 cursor-pointer focus:outline-none shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {SEARCH_SCOPES.map((s) => (
              <option key={s.id} value={s.id} className="bg-[#191714] text-[#f4f1ea]">
                {s.label}
              </option>
            ))}
          </select>
          <span className="hidden sm:block w-px h-[20px] bg-[#f4f1ea]/12 shrink-0" aria-hidden="true" />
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
            className="flex-1 min-w-0 bg-transparent text-[#f4f1ea] placeholder:text-[#968f84] border-0 py-2 text-[13px] focus:outline-none disabled:opacity-55 disabled:cursor-not-allowed"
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
              className="w-10 h-10 sm:w-8 sm:h-8 rounded-[7px] border-0 bg-transparent hover:bg-[#1e1d1b] text-[#968f84] hover:text-[#f4f1ea] grid place-items-center cursor-pointer shrink-0 transition-colors"
            >
              <X size={14} />
            </button>
          )}
          <span className="hidden sm:block w-px h-[22px] bg-[#f4f1ea]/12 shrink-0" aria-hidden="true" />
          <button
            type="button"
            disabled={isOffline}
            onClick={onOpenScanner}
            title={isOffline ? offlineTitle : 'Scan a barcode or upload a file'}
            aria-label="Scan a barcode or upload a file"
            className="w-10 h-10 sm:w-8 sm:h-8 [@media(pointer:coarse)]:w-10 [@media(pointer:coarse)]:h-10 rounded-[7px] border-0 bg-transparent hover:bg-[#1e1d1b] text-[#968f84] hover:text-[#f4f1ea] grid place-items-center cursor-pointer shrink-0 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <Barcode size={18} />
          </button>
        </div>
        <button
          type="submit"
          disabled={searching || isOffline}
          title={isOffline ? 'Searching directories requires your Folio server' : undefined}
          className="h-11 bg-[#a8385f]/20 hover:bg-[#a8385f] border border-[#e2729b]/40 hover:border-[#e2729b] text-[#e99ab5] hover:text-[#f4f1ea] text-[13px] font-medium px-3 sm:px-4 rounded-[10px] cursor-pointer whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {searching ? 'Digging…' : 'Dig →'}
        </button>
      </form>

      {/* Mobile Scope Pills (keeps the <input> wide on 375px phones) */}
      <div
        role="group"
        aria-label="Search field"
        className="flex sm:hidden items-center gap-1.5 overflow-x-auto no-scrollbar mb-3"
      >
        <span className="font-mono-editorial text-[10px] tracking-[0.08em] uppercase text-[#8c8579] shrink-0 mr-0.5">
          Field
        </span>
        {SEARCH_SCOPES.map((s) => {
          const active = scope === s.id;
          return (
            <button
              key={s.id}
              type="button"
              disabled={isOffline}
              aria-pressed={active}
              onClick={() => {
                setScope(s.id);
                if (query.trim() && !isOffline) runSearch(query, selectedSource, s.id);
              }}
              className={`inline-flex items-center min-h-[40px] px-3 py-1.5 rounded-full border font-mono-editorial text-[11px] whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                active
                  ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-transparent border-[#f4f1ea]/10 text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              {s.label}
            </button>
          );
        })}
      </div>

      {/* Consolidated Directory Filter Pills with Embedded Telemetry Dots + Hit Counts */}
      <div
        role="group"
        aria-label="Directory sources"
        className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-3.5 mb-4 border-b border-[#f4f1ea]/10"
      >
        <button
          type="button"
          disabled={isOffline}
          aria-pressed={selectedSource === 'all'}
          onClick={() => {
            setSelectedSource('all');
            runSearch(query, 'all', scope);
          }}
          className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 [@media(pointer:coarse)]:min-h-[40px] font-mono-editorial tabular-nums text-[11px] px-3 sm:px-2.5 py-2 sm:py-1 rounded-full border whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            selectedSource === 'all'
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-transparent border-[#f4f1ea]/10 text-[#968f84] hover:text-[#f4f1ea]'
          }`}
        >
          <span>All Sources</span>
          <span className={selectedSource === 'all' ? 'text-[#c9c4ba]' : 'text-[#8c8579]'}>({enabledDirs.length})</span>
        </button>

        {enabledDirs.map((dir) => {
          const stat = statById.get(dir.id);
          const active = selectedSource === dir.id;
          return (
            <button
              key={dir.id}
              type="button"
              disabled={isOffline}
              aria-pressed={active}
              title={stat && !stat.ok ? `${dir.name}: ${stat.error || 'offline'}` : undefined}
              onClick={() => {
                setSelectedSource(dir.id);
                runSearch(query, dir.id, scope);
              }}
              className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 [@media(pointer:coarse)]:min-h-[40px] font-mono-editorial tabular-nums text-[11px] px-3 sm:px-2.5 py-2 sm:py-1 rounded-full border whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                active
                  ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-transparent border-[#f4f1ea]/10 text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              {stat && (
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${stat.ok ? 'bg-[#86efac]' : 'bg-[#f87171]'}`}
                />
              )}
              <span>{dir.name}</span>
              {stat &&
                (stat.ok ? (
                  <span className={active ? 'text-[#c9c4ba]' : 'text-[#8c8579]'}>{stat.count}</span>
                ) : (
                  <span className="text-[#f87171]">err</span>
                ))}
            </button>
          );
        })}

        <button
          type="button"
          onClick={onOpenDirectories}
          className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 [@media(pointer:coarse)]:min-h-[40px] font-mono-editorial text-[11px] px-3 sm:px-2.5 py-2 sm:py-1 rounded-full border border-dashed border-[#f4f1ea]/20 text-[#968f84] hover:text-[#f4f1ea] hover:border-[#f4f1ea]/40 whitespace-nowrap cursor-pointer bg-transparent transition-colors"
        >
          <SlidersHorizontal size={12} /> Manage
        </button>
      </div>

      {/* Compact single-line error notice whenever any source returned !s.ok */}
      {failedSources.length > 0 && !searching && (
        <div
          role="status"
          className="flex items-center gap-2 mb-4 px-3 py-1.5 rounded-md bg-[#f87171]/[0.07] border border-[#f87171]/20 font-mono-editorial text-[11px] text-[#c9c4ba] overflow-hidden"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#f87171] shrink-0" aria-hidden="true" />
          <span className="truncate">
            {failedSources.map((s) => `${s.sourceName}: ${s.error || 'offline'}`).join(' · ')}
          </span>
        </div>
      )}

      {/* Result Count + Layout Switcher */}
      <div className="flex items-center justify-between gap-4 mb-4">
        <div className="font-mono-editorial tabular-nums text-[11px] text-[#968f84]">
          {searching ? (
            'Searching connected directories…'
          ) : editions.length > 0 ? (
            <>
              Showing {visibleEditions.length} of {editions.length} {editions.length === 1 ? 'book' : 'books'}
            </>
          ) : (
            <span className="text-[#8c8579]">
              {isOffline ? 'Reconnect to search' : `${enabledDirs.length} ${enabledDirs.length === 1 ? 'source' : 'sources'} ready`}
            </span>
          )}
        </div>
        <div
          role="group"
          aria-label="Layout"
          className="shrink-0 inline-flex bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5"
        >
          {(['grid', 'list'] as const).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => pickLayout(id)}
              aria-pressed={layout === id}
              aria-label={id === 'grid' ? 'Show as a grid' : 'Show as a list'}
              title={id === 'grid' ? 'Grid' : 'List'}
              className={`w-10 h-10 sm:w-9 sm:h-8 [@media(pointer:coarse)]:w-10 [@media(pointer:coarse)]:h-10 grid place-items-center rounded-md border-0 cursor-pointer transition-colors ${
                layout === id ? 'bg-[#262421] text-[#f4f1ea]' : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
              }`}
            >
              {id === 'grid' ? <SquaresFour size={16} /> : <ListBullets size={16} />}
            </button>
          ))}
        </div>
      </div>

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
              runSearch(suggestion, selectedSource, scope);
            }}
            className="bg-[#e2729b]/12 hover:bg-[#e2729b]/22 border border-[#e2729b]/40 rounded-full px-3 py-0.5 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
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
          className="max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain border-y border-[#f4f1ea]/10 bg-[#171614] scroll-fade-y px-1 sm:px-2 py-5 mb-7"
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
        <div className="max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain border-y border-[#f4f1ea]/10 bg-[#171614] scroll-fade-y px-1 sm:px-2 py-5 mb-7">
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
                    <div className="shrink-0 mt-2 sm:mt-0 sm:w-[190px]">
                      <ResultActions item={liveVersion(edition.versions, effectiveDesk)} desk={effectiveDesk} align="start" />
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
                className="min-h-[40px] sm:min-h-[34px] px-4 py-1.5 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 hover:border-[#e2729b]/50 font-mono-editorial tabular-nums text-[11px] text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Show more ({Math.min(PAGE_SIZE, remainingCount)} more)
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="max-h-[min(60dvh,620px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain border-y border-[#f4f1ea]/10 bg-[#171614] scroll-fade-y px-1 sm:px-2 py-5 mb-7">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-5 gap-y-7">
            {visibleEditions.map((edition) => {
              const [best] = edition.versions;
              return (
                <div key={edition.id} className="flex flex-col items-center text-center gap-1.5">
                  <div ref={placeRef(edition.id)}>
                    <Book3D
                      title={best.title}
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
                className="min-h-[40px] sm:min-h-[34px] px-4 py-1.5 rounded-lg bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 hover:border-[#e2729b]/50 font-mono-editorial tabular-nums text-[11px] text-[#f4f1ea] cursor-pointer transition-colors"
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
          <div className="max-h-[240px] overflow-y-auto overscroll-contain">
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
