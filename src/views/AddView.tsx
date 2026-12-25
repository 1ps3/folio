import React, { useEffect, useRef, useState } from 'react';
import { FileCsv, UploadSimple } from '@phosphor-icons/react';
import { api } from '../api';
import { AddBookForm } from '../components/AddBookForm';
import type { BookDraft } from '../components/AddBookForm';
import { Book3D } from '../components/Book3D';
import { STOCK_COVER } from '../cover';
import { errorText } from '../format';
import type { Book, CsvImportResult, Shelf } from '../types';

export type AddFocusMode = 'isbn' | 'upload' | 'csv';

interface AddViewProps {
  books: Book[];
  shelves: Shelf[];
  initialMode?: AddFocusMode;
  onCreated: (book: Book) => void;
  onImported: () => Promise<void>;
  onEditBook: (book: Book) => void;
  onNotify: (msg: string) => void;
}

/** Scan, type or upload one book after another; each one added stands below the form. */
export const AddView: React.FC<AddViewProps> = ({
  books,
  shelves,
  initialMode = 'isbn',
  onCreated,
  onImported,
  onEditBook,
  onNotify
}) => {
  const [draft, setDraft] = useState<BookDraft>({ title: '', coverUrl: '', pages: 320 });
  const [addedIds, setAddedIds] = useState<string[]>([]);
  const [importShelfId, setImportShelfId] = useState<string>('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [importSummary, setImportSummary] = useState<CsvImportResult | null>(null);
  const csvCardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialMode === 'csv') {
      csvCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [initialMode]);

  const effectiveImportShelf = shelves.some((s) => s.id === importShelfId) ? importShelfId : shelves[0]?.id || '';

  const handleImportCsv = async (file: File) => {
    if (importingCsv) return;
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
      setImportingCsv(false);
    }
  };

  // Newest first, and without the ones removed since.
  const added = addedIds.flatMap((id) => books.find((b) => b.id === id) ?? []);
  const started = Boolean(draft.title || draft.coverUrl);

  return (
    <section>
      <div className="pb-4 border-b border-[#f4f1ea]/10 mb-5">
        <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
          SCAN, TYPE OR UPLOAD
        </div>
        <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
          Add a <em className="font-serif-editorial italic font-normal text-[#e2729b]">book.</em>
        </h2>
      </div>

      <div className="grid md:grid-cols-[minmax(0,1fr)_240px] gap-6 md:gap-10 items-center">
        <div className="min-w-0 order-2 md:order-1">
          <AddBookForm
            roomy
            initialTab={initialMode === 'upload' ? 'upload' : 'isbn'}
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

        {/* The book as it will stand on the shelf. A phone shows it once a cover has been found. */}
        <div
          aria-hidden="true"
          className={`order-1 md:order-2 justify-center transition-opacity duration-300 md:flex ${
            draft.coverUrl ? 'flex' : 'hidden'
          } ${started ? '' : 'opacity-35'}`}
        >
          <Book3D
            title={draft.title}
            coverUrl={started ? (draft.coverUrl ? api.searchCoverSrc(draft.coverUrl) : STOCK_COVER) : ''}
            pages={draft.pages}
            size="md"
            pose="angled"
            interactive={false}
          />
        </div>
      </div>

      {/* Bulk CSV Import (Goodreads / StoryGraph) */}
      <div ref={csvCardRef} className="mt-8 pt-6 border-t border-[#f4f1ea]/10">
        <div className="bg-[#12110f] border border-[#f4f1ea]/10 rounded-xl p-4 sm:p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#e2729b] mb-1">
                <FileCsv size={14} />
                Import from Goodreads or StoryGraph
              </div>
              <p className="text-[12.5px] text-[#8f887d] m-0 max-w-[520px]">
                Bring over your entire library CSV in one go—reading status, finish dates, series, tags, and reviews are preserved and duplicates are automatically skipped.
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap shrink-0">
              {shelves.length > 0 && (
                <select
                  value={effectiveImportShelf}
                  onChange={(e) => setImportShelfId(e.target.value)}
                  aria-label="Shelf for imported CSV books"
                  className="h-9 bg-[#171614] border border-[#f4f1ea]/15 rounded-lg px-2.5 text-[12px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
                >
                  {shelves.map((s) => (
                    <option key={s.id} value={s.id}>
                      Shelf: {s.name}
                    </option>
                  ))}
                </select>
              )}

              <label
                className={`inline-flex items-center gap-1.5 h-9 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12px] font-medium px-3.5 rounded-lg cursor-pointer transition-colors ${
                  importingCsv ? 'opacity-60 pointer-events-none' : ''
                }`}
              >
                <UploadSimple size={14} weight="bold" />
                {importingCsv ? 'Importing…' : 'Choose CSV file'}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  disabled={importingCsv}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) handleImportCsv(file);
                  }}
                  className="sr-only"
                />
              </label>
            </div>
          </div>

          {importSummary && (
            <div className="mt-3 pt-3 border-t border-[#f4f1ea]/10 font-mono-editorial text-[11.5px] text-[#86efac]">
              ✓ Imported {importSummary.imported} {importSummary.imported === 1 ? 'book' : 'books'} from{' '}
              {importSummary.format}
              {importSummary.skipped > 0 ? ` · ${importSummary.skipped} already on your shelves` : ''}
            </div>
          )}
        </div>
      </div>

      {added.length > 0 && (
        <div className="mt-8 pt-5 border-t border-[#f4f1ea]/10">
          <h3 className="font-mono-editorial font-normal text-[10.5px] tracking-[0.12em] text-[#8f887d] uppercase m-0 mb-4">
            Just added ({added.length})
          </h3>
          <ul className="list-none m-0 p-0 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7">
            {added.map((book) => (
              <li key={book.id} className="flex flex-col items-center text-center gap-1.5">
                <Book3D
                  title={book.title}
                  coverUrl={book.cover_url}
                  spineColor={book.spine_color}
                  spineDark={book.spine_dark}
                  pages={book.pages}
                  size="sm"
                  pose="angled"
                />
                <div className="font-serif-editorial italic text-[14.5px] leading-tight line-clamp-2 mt-0.5">
                  {book.title}
                </div>
                <div className="text-[11px] text-[#8f887d] truncate w-full">{book.shelf_name || book.author}</div>
                <button
                  type="button"
                  onClick={() => onEditBook(book)}
                  className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-0.5 font-mono-editorial text-[11px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                >
                  Edit details
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
