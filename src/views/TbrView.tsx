import React, { useCallback, useMemo, useRef, useState } from 'react';
import { MagnifyingGlass, X } from '@phosphor-icons/react';
import { Book3D } from '../components/Book3D';
import { BookPeek } from '../components/BookPeek';
import { DigTabs } from '../components/DigTabs';
import { DownloadBar, isActiveJob } from '../components/DownloadBar';
import type { Desk } from '../components/ResultActions';
import { canLookInside, isFetchable } from '../editions';
import { cleanIsbn, parseSearchQuery, scoreQueryAgainstFields } from '../fuzzy';
import type { TbrItem } from '../types';

interface TbrViewProps {
  desk: Desk;
  onOpenTab: (view: 'dig' | 'tbr') => void;
  /** Looks for a copy in the directories; for an entry that came without a download link. */
  onFind: (item: TbrItem) => void;
  onRemove: (item: TbrItem) => void;
  offline?: boolean;
}

/** Books to be read: saved from a search, fetched whenever their turn comes. */
export const TbrView: React.FC<TbrViewProps> = ({ desk, onOpenTab, onFind, onRemove, offline }) => {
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
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-5 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            SAVED FOR LATER
          </div>
          <h1 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            To be <em className="font-serif-editorial italic font-normal text-[#e2729b]">read.</em>
          </h1>
        </div>
        <DigTabs current="tbr" tbrCount={items.length} onOpen={onOpenTab} />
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
        <div className="relative mb-4">
          <MagnifyingGlass
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[#968f84] pointer-events-none"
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
            className="w-full h-11 sm:h-10 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg pl-9 pr-11 sm:pr-9 text-[13px] text-[#f4f1ea] placeholder:text-[#968f84] focus:outline-none focus:border-[#e2729b]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear filter"
              className="absolute right-0 top-0 w-11 h-11 sm:w-10 sm:h-10 grid place-items-center bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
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
              className="bg-transparent border border-[#f4f1ea]/15 rounded-lg px-3.5 py-1.5 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer"
            >
              Clear filter
            </button>
          </div>
        </div>
      ) : (
        <div className="max-h-[min(68dvh,680px)] lg:max-h-[min(72dvh,820px)] overflow-y-auto overscroll-contain border-y border-[#f4f1ea]/10 bg-[#171614] scroll-fade-y px-1 sm:px-2 py-5 mb-8">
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
                      <div className="flex items-center gap-2.5 sm:gap-3 mt-0.5">
                        <button
                          type="button"
                          disabled={isOffline}
                          title={isOffline ? 'Available when connected to your Folio server' : undefined}
                          onClick={() => {
                            if (isOffline) return;
                            if (isFetchable(item)) void desk.onAcquire(item);
                            else onFind(item);
                          }}
                          className="inline-flex items-center min-h-[40px] sm:min-h-0 [@media(pointer:coarse)]:min-h-[42px] py-2 sm:py-0 px-1 sm:px-0 bg-transparent border-0 font-mono-editorial text-[11px] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <span className="border-b border-[#e2729b] pb-0.5">
                            {!isFetchable(item) ? 'Find a copy →' : job?.status === 'failed' ? 'Try again →' : 'Get it →'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={isOffline}
                          onClick={() => {
                            if (!isOffline) onRemove(item);
                          }}
                          aria-label={`Take “${item.title}” off your TBR`}
                          title={isOffline ? 'Available when connected to your Folio server' : 'Take it off the list'}
                          className="grid place-items-center w-11 h-11 sm:w-8 sm:h-8 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-md bg-transparent border border-[#f4f1ea]/10 hover:border-[#f87171] text-[#968f84] hover:text-[#f87171] cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <X size={13} />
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
        <BookPeek key={held.item.id} versions={[held.item]} origin={held.origin} desk={effectiveDesk} onClose={putBack} />
      )}
    </section>
  );
};
