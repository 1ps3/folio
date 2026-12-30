import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Globe, MagnifyingGlass, X } from '@phosphor-icons/react';
import { Book3D } from '../components/Book3D';
import { BookPeek } from '../components/BookPeek';
import { DigTabs } from '../components/DigTabs';
import { DownloadBar, isActiveJob } from '../components/DownloadBar';
import type { Desk } from '../components/ResultActions';
import { canLookInside, isFetchable } from '../editions';
import { cleanIsbn, parseSearchQuery, scoreQueryAgainstFields } from '../fuzzy';
import type { DirectorySource, TbrItem } from '../types';

export interface TbrViewProps {
  desk: Desk;
  onOpenTab: (view: 'dig' | 'tbr') => void;
  /** Looks for a copy in the directories; for an entry that came without a download link. */
  onFind: (item: TbrItem) => void;
  onRemove: (item: TbrItem) => void | Promise<void>;
  /** Optional directory list so Row 2 mirrors DigView's Directories button identically. */
  directories?: DirectorySource[];
  onOpenDirectories?: () => void;
  modalSuspended?: boolean;
  offline?: boolean;
}

/** Books to be read: saved from a search, fetched whenever their turn comes. */
export const TbrView: React.FC<TbrViewProps> = ({
  desk,
  onOpenTab,
  onFind,
  onRemove,
  directories,
  onOpenDirectories,
  modalSuspended = false,
  offline
}) => {
  const { tbr: items, queue } = desk;
  const isOffline = Boolean(offline || desk.offline);
  const effectiveDesk = useMemo<Desk>(
    () => (desk.offline === isOffline ? desk : { ...desk, offline: isOffline }),
    [desk, isOffline]
  );
  const [query, setQuery] = useState('');
  /** The book that was picked up to look inside. */
  const [held, setHeld] = useState<{ item: TbrItem; origin: HTMLElement | null } | null>(null);
  const putBack = useCallback(() => setHeld(null), []);
  const places = useRef(new Map<string, HTMLElement>());
  const removingRef = useRef<Set<string>>(new Set());
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(() => new Set());

  const handleRemove = async (item: TbrItem) => {
    if (isOffline || removingRef.current.has(item.id)) return;
    removingRef.current.add(item.id);
    setRemovingIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    try {
      await Promise.resolve(onRemove(item));
    } finally {
      removingRef.current.delete(item.id);
      setRemovingIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  const enabledCount = useMemo(
    () => (directories ? directories.filter((d) => d.enabled).length : 0),
    [directories]
  );

  const visibleItems = useMemo(() => {
    const { filters, freeText } = parseSearchQuery(query);
    if (filters.length === 0 && !freeText) return items;
    const scored: Array<{ item: TbrItem; score: number; idx: number }> = [];
    items.forEach((item, idx) => {
      let total = 0;
      for (const { field, value } of filters) {
        if (field === 'author') {
          const s = scoreQueryAgainstFields(value, [{ value: item.author, weight: 1.25 }]);
          if (s <= 0) return;
          total += s;
        } else if (field === 'title') {
          const s = scoreQueryAgainstFields(value, [{ value: item.title, weight: 1.35 }]);
          if (s <= 0) return;
          total += s;
        } else if (field === 'isbn') {
          const wanted = cleanIsbn(value);
          if (wanted && !cleanIsbn(item.isbn).includes(wanted)) return;
          total += 100;
        } else if (field === 'year') {
          if (!item.year.includes(value)) return;
          total += 100;
        }
      }
      if (freeText) {
        const s = scoreQueryAgainstFields(freeText, [
          { value: item.title, weight: 1.35 },
          { value: item.author, weight: 1.2 },
          { value: item.sourceName, weight: 0.7 },
          { value: item.year, weight: 0.8 },
          { value: item.isbn, weight: 1.1 },
          { value: cleanIsbn(item.isbn), weight: 1.1 }
        ]);
        if (s <= 0) return;
        total += s;
      }
      scored.push({ item, score: total, idx });
    });
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map(({ item }) => item);
  }, [items, query]);

  return (
    <section className="folio-page">
      {/* Row 1: Unified Folio Page Header (matches Dig Next & Shelves pixel-for-pixel) */}
      <header className="folio-page-header">
        <div>
          <div className="folio-eyebrow">SAVED FOR LATER</div>
          <h1 className="folio-page-title">
            To be <em className="font-serif-editorial italic font-normal text-[#e2729b]">read.</em>
          </h1>
        </div>
      </header>

      {/* Row 2: [Search | TBR (N)] leading · Directories trailing */}
      <div className="flex items-center justify-between gap-2 min-h-11 md:min-h-9 mb-3.5">
        <DigTabs current="tbr" tbrCount={items.length} onOpen={onOpenTab} />
        {onOpenDirectories && (
          <button
            type="button"
            onClick={onOpenDirectories}
            className="touch-target h-11 md:h-9 inline-flex items-center gap-2 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/14 rounded-lg px-3 font-mono-editorial text-[11px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer transition-colors whitespace-nowrap shrink-0"
          >
            <Globe size={14} className="text-[#c9c4ba] shrink-0" />
            <span>Directories</span>
            {enabledCount > 0 && (
              <span
                className="w-1.5 h-1.5 rounded-full bg-[#7fa886] shrink-0"
                title={`${enabledCount} connected`}
                aria-hidden="true"
              />
            )}
          </button>
        )}
      </div>

      {isOffline && (
        <div
          role="status"
          className="mb-4 px-3.5 py-2 rounded-lg bg-[#1e1d1b] border border-[#f4f1ea]/10 font-mono-editorial text-[11px] text-[#968f84]"
        >
          Offline · saved view — fetching files and editing your TBR require your Folio server.
        </div>
      )}

      {items.length > 0 && (
        <div className="relative mb-5">
          <MagnifyingGlass
            size={15}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[#e2729b] pointer-events-none"
          />
          <input
            type="text"
            role="searchbox"
            data-folio-search="true"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
            placeholder="Filter your TBR by title, author, or author:…"
            aria-label="Filter your to be read list"
            maxLength={200}
            autoComplete="off"
            className="touch-target touch-pr-11 w-full min-h-11 md:min-h-0 md:h-10 bg-[#12110f] border border-[#f4f1ea]/15 rounded-[10px] pl-9 pr-11 md:pr-9 text-[13px] text-[#f4f1ea] placeholder:text-[#968f84] focus:outline-none focus:border-[#e2729b]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear filter"
              className="touch-target-sq absolute right-0 top-0 w-11 h-11 md:w-10 md:h-10 grid place-items-center bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      {items.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#968f84]">
          Nothing on your TBR yet. Search for a book and tap “+ TBR” to save it here without downloading it.
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#968f84]">
          Nothing on your TBR matches that search.
          <div className="mt-3 not-italic font-sans">
            <button
              type="button"
              onClick={() => setQuery('')}
              className="touch-target min-h-11 md:min-h-0 bg-transparent border border-[#f4f1ea]/15 rounded-lg px-3.5 py-2 md:py-1.5 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer"
            >
              Clear filter
            </button>
          </div>
        </div>
      ) : (
        <div className="md:max-h-[min(68dvh,680px)] lg:max-h-[min(72dvh,820px)] md:overflow-y-auto md:overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 py-5 mb-8">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-5 gap-y-7">
            {visibleItems.map((item) => {
              const job = item.downloadUrl ? queue.find((j) => j.download_url === item.downloadUrl) : undefined;
              const previewable = canLookInside(item);
              return (
                <div key={item.id} className="flex flex-col items-center text-center gap-1.5">
                  <div
                    ref={(element) => {
                      if (element) places.current.set(item.id, element);
                      else places.current.delete(item.id);
                    }}
                  >
                    <Book3D
                      title={item.title}
                      author={item.author}
                      coverUrl={item.coverUrl}
                      spineColor={item.spineColor || undefined}
                      spineDark={item.spineDark || undefined}
                      pages={item.pages}
                      size="sm"
                      pose="angled"
                      decorative
                      ariaLabel={previewable ? `Look inside ${item.title}` : undefined}
                      onClick={
                        previewable ? () => setHeld({ item, origin: places.current.get(item.id) ?? null }) : undefined
                      }
                    />
                  </div>
                  <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] line-clamp-2 mt-0.5">
                    {item.title}
                  </div>
                  <div className="text-[11px] text-[#968f84] truncate w-full">{item.author}</div>
                  {job && isActiveJob(job) ? (
                    <DownloadBar job={job} className="mt-1" />
                  ) : (
                    <>
                      {job?.status === 'failed' && (
                        <div className="font-mono-editorial text-[11px] leading-snug text-[#f87171] line-clamp-3">
                          {job.error || 'The download failed.'}
                        </div>
                      )}
                      <div className="flex items-center gap-3 mt-0.5">
                        <button
                          type="button"
                          disabled={isOffline}
                          title={isOffline ? 'Available when connected to your Folio server' : undefined}
                          onClick={() => {
                            if (isOffline) return;
                            if (isFetchable(item)) void desk.onAcquire(item);
                            else onFind(item);
                          }}
                          className="touch-target min-h-11 md:min-h-0 inline-flex items-center bg-transparent border-0 p-0 font-mono-editorial text-[11px] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                        >
                          <span className="border-b border-[#e2729b] pb-0.5">
                            {!isFetchable(item) ? 'Find a copy →' : job?.status === 'failed' ? 'Try again →' : 'Get it →'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={isOffline || removingIds.has(item.id)}
                          onClick={() => void handleRemove(item)}
                          aria-label={`Take “${item.title}” off your TBR`}
                          title={isOffline ? 'Available when connected to your Folio server' : 'Take it off the list'}
                          className="touch-target-sq grid place-items-center w-11 h-11 md:w-8 md:h-8 rounded-md bg-transparent border border-[#f4f1ea]/10 hover:border-[#f87171] text-[#968f84] hover:text-[#f87171] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <X size={13} className="md:w-3 md:h-3" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {held && (
        <BookPeek
          key={held.item.id}
          versions={[held.item]}
          origin={held.origin}
          desk={effectiveDesk}
          onClose={putBack}
          suspended={modalSuspended}
        />
      )}
    </section>
  );
};
