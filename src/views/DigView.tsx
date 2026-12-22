import React, { useEffect, useRef, useState } from 'react';
import { Barcode, Plus, SlidersHorizontal } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { errorText } from '../format';
import type { DirectorySource, QueueJob, SearchResult, SearchSourceStatus } from '../types';

interface DigViewProps {
  directories: DirectorySource[];
  queue: QueueJob[];
  /** Resolves to true once the request is in the queue. */
  onAcquire: (item: SearchResult) => Promise<boolean>;
  onOpenDirectories: () => void;
  onOpenScanner: () => void;
}

/** Folio downloads http(s) links and copies local files; anything else is shelved as a catalog record. */
const isFetchable = (item: SearchResult) => /^(https?|local):/i.test(item.downloadUrl);
const formatWord = (format: string) => (/pdf/i.test(format) ? 'PDF' : 'EPUB');

export const DigView: React.FC<DigViewProps> = ({
  directories,
  queue,
  onAcquire,
  onOpenDirectories,
  onOpenScanner
}) => {
  const [query, setQuery] = useState('');
  const [selectedSource, setSelectedSource] = useState('all');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [sourceStats, setSourceStats] = useState<SearchSourceStatus[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [requestedIds, setRequestedIds] = useState<Record<string, boolean>>({});

  const enabledDirs = directories.filter((d) => d.enabled);

  // Searches can overlap (typing, then tapping a source). Only the newest one may fill the page.
  const latestSearch = useRef(0);

  const runSearch = async (q = query, src = selectedSource) => {
    const ticket = ++latestSearch.current;
    setSearching(true);
    setSearchError(null);
    try {
      const data = await api.search(q, src);
      if (ticket !== latestSearch.current) return;
      setResults(data.results);
      setSourceStats(data.sources);
    } catch (err) {
      if (ticket !== latestSearch.current) return;
      setResults([]);
      setSourceStats([]);
      setSearchError(errorText(err, 'The search did not complete'));
    } finally {
      if (ticket === latestSearch.current) setSearching(false);
    }
  };

  useEffect(() => {
    runSearch('', 'all');
    // An answer that arrives after leaving this view is ignored.
    return () => {
      latestSearch.current += 1;
    };
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(query, selectedSource);
  };

  /** True when the last fetch of this result failed, so it can be tried again. */
  const fetchFailed = (item: SearchResult) =>
    Boolean(item.downloadUrl) && queue.find((job) => job.download_url === item.downloadUrl)?.status === 'failed';

  const handleAcquire = async (item: SearchResult) => {
    setRequestedIds((prev) => ({ ...prev, [item.id]: true }));
    const queued = await onAcquire(item);
    if (!queued) setRequestedIds((prev) => ({ ...prev, [item.id]: false }));
  };

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-5 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            PUBLIC DIRECTORIES + CUSTOM OPDS + OPTIONAL *ARR
          </div>
          <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Dig <em className="font-serif-editorial italic font-normal text-[#e2729b]">next.</em>
          </h2>
        </div>

        <button
          type="button"
          onClick={onOpenDirectories}
          className="inline-flex items-center gap-1.5 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 rounded-lg px-3 py-1.5 font-mono-editorial text-[10px] text-[#c9c4ba] cursor-pointer transition-colors"
        >
          <Plus size={12} /> Add directory
        </button>
      </div>

      {/* Search + ISBN Barcode Scan */}
      <form onSubmit={handleSubmit} className="flex gap-2 mb-3">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search title, author, or ISBN across your directories…"
          aria-label="Search your directories"
          maxLength={200}
          enterKeyHint="search"
          className="flex-1 min-w-0 bg-[#f3efe8] text-[#171614] placeholder:text-[#8c8478] border-0 rounded-lg px-3.5 py-2.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-[#e2729b]"
        />
        <button
          type="button"
          onClick={onOpenScanner}
          title="Scan or type the ISBN of a physical book"
          aria-label="Add a physical book by its ISBN"
          className="w-10 h-10 rounded-lg border border-[#f4f1ea]/15 bg-[#1e1d1b] hover:bg-[#262421] text-[#c9c4ba] grid place-items-center cursor-pointer shrink-0"
        >
          <Barcode size={18} />
        </button>
        <button
          type="submit"
          disabled={searching}
          className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[13px] font-medium px-4 rounded-lg border-0 cursor-pointer whitespace-nowrap transition-colors"
        >
          {searching ? 'Digging…' : 'Search →'}
        </button>
      </form>

      {/* Dynamic Directory Filter Pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-4 mb-5 border-b border-[#f4f1ea]/10">
        <button
          type="button"
          onClick={() => {
            setSelectedSource('all');
            runSearch(query, 'all');
          }}
          className={`font-mono-editorial text-[10px] px-2.5 py-1 rounded-full border whitespace-nowrap cursor-pointer transition-colors ${
            selectedSource === 'all'
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-transparent border-[#f4f1ea]/10 text-[#8f887d] hover:text-[#f4f1ea]'
          }`}
        >
          All Sources ({enabledDirs.length})
        </button>

        {enabledDirs.map((dir) => (
          <button
            key={dir.id}
            type="button"
            onClick={() => {
              setSelectedSource(dir.id);
              runSearch(query, dir.id);
            }}
            className={`font-mono-editorial text-[10px] px-2.5 py-1 rounded-full border whitespace-nowrap cursor-pointer transition-colors ${
              selectedSource === dir.id
                ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                : 'bg-transparent border-[#f4f1ea]/10 text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            {dir.name}
          </button>
        ))}

        <button
          type="button"
          onClick={onOpenDirectories}
          className="inline-flex items-center gap-1 font-mono-editorial text-[10px] px-2.5 py-1 rounded-full border border-dashed border-[#f4f1ea]/20 text-[#8f887d] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer bg-transparent"
        >
          <SlidersHorizontal size={11} /> Manage
        </button>
      </div>

      {/* Live Source Status Telemetry */}
      {sourceStats.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 mb-5 font-mono-editorial text-[9.5px] text-[#6f6a62]">
          {sourceStats.map((s) => (
            <span key={s.sourceId} className="inline-flex items-center gap-1.5">
              <span
                className={`w-1.5 h-1.5 rounded-full ${s.ok ? 'bg-[#86efac]' : 'bg-[#f87171]'}`}
              />
              {s.sourceName}: {s.ok ? `${s.count}` : s.error || 'offline'}
            </span>
          ))}
        </div>
      )}

      {/* Search Results as Living 3D Hardcovers */}
      {searching ? (
        <div className="py-14 text-center font-serif-editorial italic text-[#8f887d]">
          Searching your connected book directories…
        </div>
      ) : searchError ? (
        <div role="alert" className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
          {searchError}
        </div>
      ) : results.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
          No matches yet. Try searching an author like “Jane Austen”, “Verne”, or “Dumas”, or add another OPDS directory.
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7 mb-8">
          {results.slice(0, 16).map((item) => {
            const done = Boolean(requestedIds[item.id]) && !fetchFailed(item);
            return (
              <div key={item.id} className="flex flex-col items-center text-center gap-1.5">
                <Book3D
                  title={item.title}
                  coverUrl={api.searchCoverSrc(item.coverUrl)}
                  spineColor={item.spineColor}
                  spineDark={item.spineDark}
                  pages={item.pages}
                  size="sm"
                  pose="angled"
                />
                <div className="font-mono-editorial text-[8.5px] tracking-[0.08em] text-[#e2729b] uppercase mt-0.5">
                  {item.sourceName} · {item.format}
                </div>
                <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] line-clamp-2">
                  {item.title}
                </div>
                <div className="text-[11px] text-[#8f887d] truncate w-full">{item.author}</div>
                <button
                  type="button"
                  disabled={done}
                  onClick={() => handleAcquire(item)}
                  className={`bg-transparent border-0 border-b pb-0.5 font-mono-editorial text-[10px] mt-0.5 cursor-pointer transition-colors ${
                    done
                      ? 'text-[#86efac] border-[#86efac] cursor-default'
                      : 'text-[#f4f1ea] border-[#e2729b] hover:text-[#e2729b]'
                  }`}
                >
                  {done
                    ? 'Queued ✓'
                    : isFetchable(item)
                      ? `+ Fetch ${formatWord(item.format)} →`
                      : '+ Add to Shelf →'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Kindle Acquisition Ledger */}
      <div className="border-t border-[#f4f1ea]/10 pt-5">
        <div className="flex justify-between items-center font-mono-editorial text-[9.5px] tracking-[0.12em] text-[#6f6a62] uppercase mb-2.5 flex-wrap gap-2">
          <span>KINDLE ACQUISITION LEDGER</span>
          <span>DOWNLOAD → CALIBRE FIX → @KINDLE.COM</span>
        </div>

        {queue.length === 0 ? (
          <div className="py-6 font-serif-editorial italic text-[13.5px] text-[#6f6a62] border-t border-[#f4f1ea]/10">
            No recent downloads yet. Tap “+ Fetch EPUB →” on any book above to pull it straight to your home server.
          </div>
        ) : (
          <div>
            {queue.map((job) => (
              <div
                key={job.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1.5fr)_130px_130px_54px] gap-2 items-center py-2.5 border-t border-[#f4f1ea]/10 text-[12.5px]"
              >
                <div className="min-w-0">
                  <div className="truncate">
                    <strong className="font-medium text-[#f4f1ea]">{job.title}</strong>{' '}
                    <span className="text-[11px] text-[#8f887d]">· {job.author}</span>
                  </div>
                  {job.error && (
                    <div className="font-mono-editorial text-[10px] text-[#f87171] mt-0.5 break-words">
                      {job.error}
                    </div>
                  )}
                </div>
                <span className="hidden sm:inline font-mono-editorial text-[10px] text-[#8f887d] truncate">
                  {job.source_name}
                </span>
                <span
                  className={`font-mono-editorial text-[10px] whitespace-nowrap ${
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
                <span className="hidden sm:inline font-mono-editorial text-[10px] text-[#6f6a62] text-right">
                  {job.progress}%
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
