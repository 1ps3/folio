import React, { useCallback, useRef, useState } from 'react';
import { X } from '@phosphor-icons/react';
import { Book3D } from '../components/Book3D';
import { BookPeek } from '../components/BookPeek';
import { DigTabs } from '../components/DigTabs';
import { DownloadBar, isActiveJob } from '../components/DownloadBar';
import type { Desk } from '../components/ResultActions';
import { canLookInside, isFetchable } from '../editions';
import type { TbrItem } from '../types';

interface TbrViewProps {
  desk: Desk;
  onOpenTab: (view: 'dig' | 'tbr') => void;
  /** Looks for a copy in the directories; for an entry that came without a download link. */
  onFind: (item: TbrItem) => void;
  onRemove: (item: TbrItem) => void;
}

/** Books to be read: saved from a search, fetched whenever their turn comes. */
export const TbrView: React.FC<TbrViewProps> = ({ desk, onOpenTab, onFind, onRemove }) => {
  const { tbr: items, queue } = desk;
  /** The book that was picked up to look inside. */
  const [held, setHeld] = useState<{ item: TbrItem; origin: HTMLElement | null } | null>(null);
  const putBack = useCallback(() => setHeld(null), []);
  const places = useRef(new Map<string, HTMLElement>());

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-5 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            SAVED FOR LATER
          </div>
          <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            To be <em className="font-serif-editorial italic font-normal text-[#e2729b]">read.</em>
          </h2>
        </div>
        <DigTabs current="tbr" tbrCount={items.length} onOpen={onOpenTab} />
      </div>

      {items.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
          Nothing on your TBR yet. Search for a book and tap “+ TBR” to save it here without downloading it.
        </div>
      ) : (
        <div className="max-h-[min(68dvh,680px)] overflow-y-auto overscroll-contain rounded-[10px] border border-[#f4f1ea]/10 bg-[#12110f]/45 px-4 sm:px-5 py-5 mb-8">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7">
            {items.map((item) => {
              const job = item.downloadUrl ? queue.find((j) => j.download_url === item.downloadUrl) : undefined;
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
                      onClick={
                        canLookInside(item) ? () => setHeld({ item, origin: places.current.get(item.id) ?? null }) : undefined
                      }
                    />
                  </div>
                  <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] line-clamp-2 mt-0.5">
                    {item.title}
                  </div>
                  <div className="text-[11px] text-[#8f887d] truncate w-full">{item.author}</div>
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
                          onClick={() => (isFetchable(item) ? desk.onAcquire(item) : onFind(item))}
                          className="bg-transparent border-0 border-b border-[#e2729b] pb-0.5 font-mono-editorial text-[11px] text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer transition-colors"
                        >
                          {!isFetchable(item) ? 'Find a copy →' : job?.status === 'failed' ? 'Try again →' : 'Get it →'}
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemove(item)}
                          aria-label={`Take “${item.title}” off your TBR`}
                          title="Take it off the list"
                          className="grid place-items-center w-8 h-8 rounded-md bg-transparent border border-[#f4f1ea]/10 hover:border-[#f87171] text-[#8f887d] hover:text-[#f87171] cursor-pointer"
                        >
                          <X size={12} />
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
        <BookPeek key={held.item.id} versions={[held.item]} origin={held.origin} desk={desk} onClose={putBack} />
      )}
    </section>
  );
};
