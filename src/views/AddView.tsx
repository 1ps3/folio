import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowsClockwise, Barcode, FileCsv, PencilSimple, UploadSimple } from '@phosphor-icons/react';
import { api } from '../api';
import { AddBookForm } from '../components/AddBookForm';
import type { BookDraft } from '../components/AddBookForm';
import { Book3D } from '../components/Book3D';
import { FolioSelect } from '../components/FolioSelect';
import type { FolioSelectOption } from '../components/FolioSelect';
import { CLOTHS } from '../cover';
import { errorText, sizeLabel } from '../format';
import type { Book, CsvImportResult, Shelf } from '../types';

export type AddFocusMode = 'isbn' | 'upload' | 'manual' | 'csv';

export interface AddViewProps {
  books: Book[];
  shelves: Shelf[];
  initialMode?: AddFocusMode;
  offline?: boolean;
  onCreated: (book: Book) => void;
  onImported: () => Promise<void>;
  onEditBook: (book: Book) => void;
  onNotify: (msg: string) => void;
}

const MODE_TABS: ReadonlyArray<{
  id: AddFocusMode;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'isbn', label: 'ISBN & Scan', icon: <Barcode size={14} /> },
  { id: 'upload', label: 'Upload', icon: <UploadSimple size={14} /> },
  { id: 'manual', label: 'Manual', icon: <PencilSimple size={14} /> },
  { id: 'csv', label: 'CSV', icon: <FileCsv size={14} /> }
];

const INITIAL_DRAFT: BookDraft = {
  title: '',
  author: '',
  year: '',
  isbn: '',
  coverUrl: '',
  pages: 320,
  spineColor: CLOTHS[0].cloth[0],
  spineDark: CLOTHS[0].cloth[1],
  shelfId: '',
  fileName: '',
  fileSize: 0,
  mode: 'isbn'
};

/** Scan, upload, catalog by hand, or import CSV—with a live interactive 3D edition preview beside the form. */
export const AddView: React.FC<AddViewProps> = ({
  books,
  shelves,
  initialMode = 'isbn',
  offline = false,
  onCreated,
  onImported,
  onEditBook,
  onNotify
}) => {
  const [activeMode, setActiveMode] = useState<AddFocusMode>(initialMode);
  const [draft, setDraft] = useState<BookDraft>(INITIAL_DRAFT);
  const [flipped, setFlipped] = useState(false);
  const [addedIds, setAddedIds] = useState<string[]>([]);
  const [importShelfId, setImportShelfId] = useState<string>('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [importSummary, setImportSummary] = useState<CsvImportResult | null>(null);
  const importingCsvRef = useRef(false);
  const importShelfLabelId = useId();

  useEffect(() => {
    setActiveMode(initialMode);
  }, [initialMode]);

  const effectiveImportShelf = shelves.some((s) => s.id === importShelfId)
    ? importShelfId
    : shelves[0]?.id || '';

  const shelfOptions = useMemo<ReadonlyArray<FolioSelectOption>>(
    () =>
      shelves.map((s) => ({
        value: s.id,
        label: s.name,
        dot: s.color || '#e2729b',
        subtitle: s.room || undefined
      })),
    [shelves]
  );

  const handleImportCsv = async (file: File) => {
    if (importingCsvRef.current || offline) return;
    importingCsvRef.current = true;
    setImportingCsv(true);
    setImportSummary(null);
    try {
      const result = await api.importCsv(file, effectiveImportShelf || undefined);
      setImportSummary(result);
      await onImported();
      if (result.books.length > 0) {
        setAddedIds((prev) => [
          ...result.books.map((b) => b.id),
          ...prev.filter((id) => !result.books.some((b) => b.id === id))
        ]);
      }
      onNotify(
        result.imported > 0
          ? `Imported ${result.imported} ${result.imported === 1 ? 'book' : 'books'} from ${result.format}`
          : `All ${result.skipped} books from that ${result.format} file are already on your shelves`
      );
    } catch (err) {
      onNotify(errorText(err, 'Could not import that CSV file'));
    } finally {
      importingCsvRef.current = false;
      setImportingCsv(false);
    }
  };

  // Newest session additions first, falling back to recent books on the shelf so the left column stays balanced.
  const sessionAdded = useMemo(
    () => addedIds.flatMap((id) => books.find((b) => b.id === id) ?? []),
    [addedIds, books]
  );

  const recentlyAdded = useMemo(() => {
    if (sessionAdded.length >= 6) return sessionAdded.slice(0, 6);
    const seen = new Set(sessionAdded.map((b) => b.id));
    const latestFromShelf = [...books]
      .filter((b) => !seen.has(b.id))
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
      .slice(0, Math.max(0, 4 - sessionAdded.length));
    return [...sessionAdded, ...latestFromShelf];
  }, [sessionAdded, books]);

  // Derive Live Edition Preview state from active mode, live draft, or CSV import result.
  const csvSampleBook = importSummary?.books[0] ?? null;
  const isCsvMode = activeMode === 'csv';
  const hasDraftContent = Boolean(
    draft.title.trim() || draft.author.trim() || draft.coverUrl || draft.fileName
  );
  const isBlankPreview = isCsvMode ? !csvSampleBook : !hasDraftContent;

  const previewTitle = isCsvMode
    ? csvSampleBook?.title || 'Goodreads & StoryGraph'
    : draft.title.trim() || 'Untitled Edition';
  const previewAuthor = isCsvMode
    ? csvSampleBook?.author || 'Bulk CSV library import'
    : draft.author.trim();
  const previewYear = isCsvMode ? csvSampleBook?.year || '' : draft.year.trim();
  const previewPages = isCsvMode ? csvSampleBook?.pages || 320 : draft.pages || 320;
  const previewCover = isCsvMode
    ? csvSampleBook?.cover_url || ''
    : draft.coverUrl
      ? api.searchCoverSrc(draft.coverUrl)
      : '';
  const previewSpineColor = isCsvMode
    ? csvSampleBook?.spine_color || '#4a243b'
    : isBlankPreview
      ? activeMode === 'manual'
        ? draft.spineColor
        : '#2b2824'
      : draft.spineColor || CLOTHS[0].cloth[0];
  const previewSpineDark = isCsvMode
    ? csvSampleBook?.spine_dark || '#27111e'
    : isBlankPreview
      ? activeMode === 'manual'
        ? draft.spineDark
        : '#181614'
      : draft.spineDark || CLOTHS[0].cloth[1];

  const targetShelfId = isCsvMode ? effectiveImportShelf : draft.shelfId || shelves[0]?.id || '';
  const targetShelf = shelves.find((s) => s.id === targetShelfId) ?? shelves[0] ?? null;
  const clothName =
    CLOTHS.find((c) => c.cloth[0].toLowerCase() === previewSpineColor.toLowerCase())?.name ?? null;

  const metaBits: string[] = [];
  if (previewYear) metaBits.push(previewYear);
  if (!isBlankPreview && previewPages > 0) metaBits.push(`${previewPages} pp`);
  if (!isCsvMode && draft.isbn.trim()) metaBits.push(`ISBN ${draft.isbn.trim()}`);
  if (!isCsvMode && draft.mode === 'upload' && draft.fileName) {
    const ext = /\.pdf$/i.test(draft.fileName) ? 'PDF' : 'EPUB';
    metaBits.push(draft.fileSize > 0 ? `${ext} · ${sizeLabel(draft.fileSize)}` : ext);
  }
  if (isCsvMode && importSummary) {
    metaBits.push(`${importSummary.imported} imported`);
  }

  return (
    <section className="folio-page">
      <header className="folio-page-header">
        <div>
          <div className="folio-eyebrow">SCAN, UPLOAD OR CATALOG</div>
          <h1 className="folio-page-title">
            Add a <em className="font-serif-editorial italic font-normal text-[#e2729b]">book.</em>
          </h1>
        </div>
      </header>

      {/* Unified 4-mode switcher placed cleanly ABOVE the 2-column split */}
      <div className="mb-5">
        <div
          role="tablist"
          aria-label="How to add a book"
          className="grid grid-cols-2 sm:inline-flex items-center bg-[#12110f] border border-[#f4f1ea]/12 rounded-xl p-1 gap-1"
        >
          {MODE_TABS.map((tab) => {
            const active = activeMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveMode(tab.id)}
                className={`touch-target h-11 md:h-9 inline-flex items-center justify-center gap-1.5 px-3.5 rounded-lg border-0 font-mono-editorial text-[11px] tracking-[0.04em] cursor-pointer transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-[#262421] text-[#f4f1ea] shadow-sm'
                    : 'bg-transparent text-[#968f84] hover:text-[#f4f1ea]'
                }`}
              >
                <span className={active ? 'text-[#e2729b]' : 'opacity-80'}>{tab.icon}</span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2-Column Balanced Desktop Layout (>= 1080px so sidebar + padding leave >= 796px) */}
      <div className="flex flex-col min-[1080px]:flex-row items-start gap-6 xl:gap-8">
        {/* Left Column: Active Mode Form Card + RECENTLY ADDED directly below */}
        <div className="flex-1 w-full min-w-0 min-[1080px]:min-w-[420px] flex flex-col gap-6">
          {/* Active Mode Form Card */}
          <div className="bg-[#12110f]/75 border border-[#f4f1ea]/10 rounded-2xl p-4 sm:p-5">
            <div className={isCsvMode ? 'hidden' : ''}>
              <AddBookForm
                roomy
                hideTabs
                offline={offline}
                active={!isCsvMode}
                mode={isCsvMode ? 'isbn' : activeMode}
                books={books}
                shelves={shelves}
                onDraft={setDraft}
                onCreated={(book) => {
                  setAddedIds((prev) => [book.id, ...prev.filter((id) => id !== book.id)]);
                  onCreated(book);
                }}
                onNotify={onNotify}
              />
            </div>

            {isCsvMode && (
              <div className="flex flex-col gap-4">
                <div>
                  <div className="flex items-center gap-2 font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#e2729b] mb-1">
                    <FileCsv size={14} />
                    Import from Goodreads or StoryGraph
                  </div>
                  <p className="text-[13px] text-[#968f84] m-0 leading-relaxed">
                    Bring over your entire library CSV in one go—reading status, finish dates, series, tags, and reviews are preserved and duplicates are automatically skipped.
                  </p>
                </div>

                <label
                  title={offline ? 'Connect to the server to import a CSV' : undefined}
                  onDragOver={(e) => {
                    if (!offline) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (offline) return;
                    const dropped = e.dataTransfer.files[0];
                    if (dropped) void handleImportCsv(dropped);
                  }}
                  className={`w-full border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-xl text-center cursor-pointer bg-[#12110f] transition-colors flex flex-col items-center gap-2 py-8 px-4 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#e2729b] ${
                    importingCsv || offline ? 'opacity-50 pointer-events-none' : ''
                  }`}
                >
                  <UploadSimple size={28} weight="light" className="text-[#e2729b]" />
                  <span className="text-[13px] text-[#c9c4ba]">
                    {importingCsv
                      ? 'Importing your CSV…'
                      : offline
                        ? 'CSV import requires your Folio server'
                        : 'Drop a Goodreads or StoryGraph .csv file here, or click to browse'}
                  </span>
                  <span className="font-mono-editorial text-[10.5px] text-[#8c8579]">
                    Supports standard Goodreads &amp; StoryGraph library exports
                  </span>
                  <input
                    type="file"
                    accept=".csv,text/csv"
                    disabled={importingCsv || offline}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void handleImportCsv(file);
                    }}
                    className="sr-only"
                  />
                </label>

                <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                  {shelves.length > 0 && (
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <label
                        id={importShelfLabelId}
                        htmlFor="csv-import-shelf"
                        className="font-mono-editorial text-[10.5px] uppercase tracking-[0.1em] text-[#968f84] whitespace-nowrap"
                      >
                        Target shelf
                      </label>
                      <FolioSelect
                        id="csv-import-shelf"
                        ariaLabelledBy={importShelfLabelId}
                        variant="default"
                        size="sm"
                        value={effectiveImportShelf}
                        disabled={importingCsv || offline}
                        onChange={setImportShelfId}
                        options={shelfOptions}
                        className="flex-1 max-w-[240px]"
                        menuMinWidth={200}
                      />
                    </div>
                  )}

                  <label
                    title={offline ? 'Connect to the server to import a CSV' : undefined}
                    className={`touch-target inline-flex items-center gap-1.5 h-11 md:h-9 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[12px] font-medium px-3.5 rounded-lg cursor-pointer transition-colors shrink-0 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#e2729b] ${
                      importingCsv || offline ? 'opacity-50 pointer-events-none' : ''
                    }`}
                  >
                    <UploadSimple size={14} weight="bold" />
                    {importingCsv ? 'Importing…' : offline ? 'Unavailable offline' : 'Choose CSV file'}
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      disabled={importingCsv || offline}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void handleImportCsv(file);
                      }}
                      className="sr-only"
                    />
                  </label>
                </div>

                {importSummary && (
                  <div className="pt-3 border-t border-[#f4f1ea]/10 font-mono-editorial text-[11.5px] text-[#86efac]">
                    ✓ Imported {importSummary.imported} {importSummary.imported === 1 ? 'book' : 'books'} from{' '}
                    {importSummary.format}
                    {importSummary.skipped > 0 ? ` · ${importSummary.skipped} already on your shelves` : ''}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* RECENTLY ADDED directly below the active form card inside the left column */}
          <div className="border-t border-[#f4f1ea]/10 pt-5">
            <div className="flex items-center justify-between gap-2 mb-3.5">
              <h2 className="font-mono-editorial font-normal text-[10.5px] tracking-[0.12em] text-[#968f84] uppercase m-0">
                RECENTLY ADDED{sessionAdded.length > 0 ? ` · ${sessionAdded.length} NEW` : ''}
              </h2>
              {recentlyAdded.length > 0 && (
                <span className="font-mono-editorial text-[10px] text-[#8c8579]">
                  Tap Edit to refine cover or shelf
                </span>
              )}
            </div>

            {recentlyAdded.length === 0 ? (
              <div className="py-5 font-serif-editorial italic text-[13.5px] text-[#8c8579]">
                Books you scan, upload, or catalog will appear right here.
              </div>
            ) : (
              <ul className="list-none m-0 p-0 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {recentlyAdded.map((book) => {
                  const isSessionNew = addedIds.includes(book.id);
                  return (
                    <li
                      key={book.id}
                      className="flex items-center gap-3.5 p-3 rounded-xl bg-[#12110f]/60 border border-[#f4f1ea]/10 hover:border-[#f4f1ea]/18 transition-colors min-w-0"
                    >
                      <div className="shrink-0">
                        <Book3D
                          title={book.title}
                          author={book.author}
                          bookId={book.id}
                          coverUrl={book.cover_url}
                          spineColor={book.spine_color}
                          spineDark={book.spine_dark}
                          pages={book.pages}
                          dims={{ bw: 44, bh: 66, bd: 9 }}
                          pose="angled"
                          interactive={false}
                          decorative
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          {isSessionNew && (
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-[#e2729b] shrink-0"
                              title="Added this session"
                            />
                          )}
                          <div className="font-serif-editorial italic text-[14.5px] leading-snug text-[#f4f1ea] truncate">
                            {book.title}
                          </div>
                        </div>
                        <div className="text-[11.5px] text-[#968f84] truncate mt-0.5">
                          {book.author || book.shelf_name || 'Personal Library'}
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-2">
                          <span className="font-mono-editorial text-[10px] text-[#8c8579] truncate">
                            {book.shelf_name || 'Shelf'}
                          </span>
                          <button
                            type="button"
                            onClick={() => onEditBook(book)}
                            className="touch-target min-h-11 md:min-h-0 inline-flex items-center bg-transparent border-0 p-0 font-mono-editorial text-[10.5px] text-[#c9c4ba] hover:text-[#e2729b] cursor-pointer whitespace-nowrap transition-colors"
                          >
                            <span className="border-b border-[#f4f1ea]/20 hover:border-[#e2729b] pb-0.5">Edit details</span>
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Right Column: Sticky LIVE EDITION PREVIEW aligned flush with the top edge of the left form card */}
        <aside className="w-full min-[1080px]:w-[336px] xl:w-[368px] shrink-0 min-[1080px]:sticky min-[1080px]:top-[72px]">
          <div className="relative overflow-hidden bg-[#12110f]/80 border border-[#f4f1ea]/10 rounded-2xl p-5 flex flex-col">
            {/* Subtle radial spine-color halo behind the 3D book */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-10 mx-auto w-60 h-60 rounded-full blur-3xl transition-all duration-500"
              style={{
                opacity: isBlankPreview && activeMode !== 'manual' ? 0.14 : 0.34,
                background: `radial-gradient(circle, ${previewSpineColor} 0%, transparent 72%)`
              }}
            />

            {/* Header Row */}
            <div className="relative z-10 flex items-center justify-between gap-2 mb-5">
              <span className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#968f84]">
                LIVE EDITION PREVIEW
              </span>
              <span className="inline-flex items-center gap-1 font-mono-editorial text-[10px] text-[#8c8579]">
                <ArrowsClockwise size={11} />
                {flipped ? 'Spine view' : 'Click to flip'}
              </span>
            </div>

            {/* Interactive 3D Book (flips cover ↔ spine on click) */}
            <div className="relative z-10 flex justify-center py-4 min-h-[280px] items-center">
              <button
                type="button"
                onClick={() => setFlipped((f) => !f)}
                aria-pressed={flipped}
                aria-label={flipped ? 'Show front cover' : 'Turn book to inspect cloth spine'}
                title="Click to flip between front cover and spine"
                className={`bg-transparent border-0 p-2 cursor-pointer rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#e2729b] transition-opacity duration-300 ${
                  isBlankPreview && activeMode !== 'manual' ? 'opacity-75 hover:opacity-95' : ''
                }`}
              >
                <Book3D
                  title={previewTitle}
                  coverUrl={previewCover}
                  spineColor={previewSpineColor}
                  spineDark={previewSpineDark}
                  pages={previewPages}
                  size="md"
                  pose={flipped ? 'turned' : 'angled'}
                  interactive
                  decorative
                />
              </button>
            </div>

            {/* Crisp Edition Metadata & Target Shelf Badge */}
            <div className="relative z-10 border-t border-[#f4f1ea]/10 pt-4 mt-2 flex flex-col gap-2">
              <div>
                <div
                  className={`font-serif-editorial italic text-[19px] leading-snug line-clamp-2 ${
                    isBlankPreview ? 'text-[#968f84]' : 'text-[#f4f1ea]'
                  }`}
                >
                  {previewTitle}
                </div>
                <div className="text-[12.5px] text-[#968f84] truncate mt-0.5">
                  {previewAuthor || (isBlankPreview ? 'Scan an ISBN, upload a file, or enter details' : 'Author not specified')}
                </div>
              </div>

              {metaBits.length > 0 && (
                <div className="font-mono-editorial text-[10.5px] tracking-[0.06em] text-[#8c8579] flex flex-wrap gap-x-2 gap-y-0.5">
                  {metaBits.map((bit, i) => (
                    <React.Fragment key={bit}>
                      {i > 0 && <span aria-hidden="true">·</span>}
                      <span>{bit}</span>
                    </React.Fragment>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                {targetShelf && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1e1d1b] border border-[#f4f1ea]/12 font-mono-editorial text-[10.5px] text-[#c9c4ba] max-w-full">
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: targetShelf.color || '#e2729b' }}
                    />
                    <span className="truncate">{targetShelf.name}</span>
                  </span>
                )}
                {clothName && (activeMode === 'manual' || !previewCover) && (
                  <span className="inline-flex items-center gap-1.5 font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#968f84]">
                    <span
                      className="w-2.5 h-2.5 rounded-full border border-[#f4f1ea]/25"
                      style={{ backgroundColor: previewSpineColor }}
                    />
                    {clothName} cloth
                  </span>
                )}
              </div>
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
};
