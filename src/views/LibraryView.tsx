import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Plus, Trash } from '@phosphor-icons/react';
import { api } from '../api';
import { Book3D, getBook3DDimensions } from '../components/Book3D';
import { ShelfDragLayer, ShelfSpine } from '../components/ShelfDragLayer';
import { fileKind, fileSizeLabel } from '../format';
import type { DropTarget } from '../shelfOrder';
import type { Book, Shelf } from '../types';

interface LibraryViewProps {
  books: Book[];
  shelves: Shelf[];
  activeBook: Book | null;
  selectedShelfId: string;
  onSelectShelf: (id: string) => void;
  onSelectBook: (book: Book) => void;
  onOpenJournalWith: (book: Book) => void;
  onOpenSlip: () => void;
  onSendKindle: (book: Book) => Promise<void>;
  onMoveBookShelf: (book: Book, shelfId: string) => Promise<void>;
  onReorderBook: (book: Book, delta: -1 | 1) => Promise<void>;
  /** A spine was dropped right before or after another one. */
  onPlaceBook: (book: Book, target: DropTarget) => void;
  /** Resolves to true once the book is gone. */
  onDeleteBook: (book: Book) => Promise<boolean>;
  onEditBook: (book: Book) => void;
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  /** Resolves to true once the shelf exists. */
  onCreateShelf: (name: string, room: string) => Promise<boolean>;
  onDeleteShelf: (shelf: Shelf) => Promise<void>;
  sendingId: string | null;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  books,
  shelves,
  activeBook,
  selectedShelfId,
  onSelectShelf,
  onSelectBook,
  onOpenJournalWith,
  onOpenSlip,
  onSendKindle,
  onMoveBookShelf,
  onReorderBook,
  onPlaceBook,
  onDeleteBook,
  onEditBook,
  onPreviewBook,
  onCreateShelf,
  onDeleteShelf,
  sendingId
}) => {
  const [viewMode, setViewMode] = useState<'grid' | 'spine'>('spine');
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [savingShelf, setSavingShelf] = useState(false);
  // The bookcase comes and goes (empty shelf, 3D Covers mode), so it is tracked
  // as state: the measuring below restarts whenever a new one is mounted.
  const [bookcaseEl, setBookcaseEl] = useState<HTMLDivElement | null>(null);
  const [shelfWidth, setShelfWidth] = useState(520);
  // Removing a book asks once more before it happens.
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    if (!bookcaseEl) return;
    const measure = () => {
      const inner = Math.max(220, bookcaseEl.clientWidth - 40);
      setShelfWidth(inner);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bookcaseEl);
    return () => ro.disconnect();
  }, [bookcaseEl]);

  const filtered = useMemo(
    () =>
      books.filter((b) => {
        if (selectedShelfId === 'all') return true;
        if (selectedShelfId === 'kindle') return b.kindle_status === 'sent';
        return b.shelf_id === selectedShelfId;
      }),
    [books, selectedShelfId]
  );

  const pulledBook =
    (activeBook && filtered.find((b) => b.id === activeBook.id)) || filtered[0] || null;
  const pulledId = pulledBook?.id ?? null;

  // The "are you sure" state belongs to one book; pulling another one cancels it.
  useEffect(() => {
    setConfirmRemoveId(null);
  }, [pulledId]);

  // Automatically pack books across real wrapped walnut shelf tiers based on measured width
  const shelfRows = useMemo(() => {
    const rows: Book[][] = [];
    let current: Book[] = [];
    let used = 0;
    const GAP = 7;
    const PULL_RESERVE = 68; // Guarantee room for any pulled book on this row without overflowing
    const maxRowWidth = Math.max(180, shelfWidth - PULL_RESERVE);

    for (const b of filtered) {
      const { bd } = getBook3DDimensions('shelf', b.pages);
      const nextWidth = current.length === 0 ? bd : used + GAP + bd;
      if (current.length > 0 && nextWidth > maxRowWidth) {
        rows.push(current);
        current = [b];
        used = bd;
      } else {
        current.push(b);
        used = nextWidth;
      }
    }
    if (current.length > 0) rows.push(current);
    return rows;
  }, [filtered, shelfWidth]);

  const activeShelfObj = shelves.find((s) => s.id === selectedShelfId);
  const bayHeading =
    selectedShelfId === 'all'
      ? `ALL HOME ROOMS · ${filtered.length} VOLUMES`
      : selectedShelfId === 'kindle'
        ? `ON KINDLE · ${filtered.length} SYNCED EPUBS`
        : `${(activeShelfObj?.name || 'SHELF').toUpperCase()} · ${filtered.length} VOLUMES`;

  // An empty shelf can be taken down, as long as it is not the only one.
  const removableShelf = activeShelfObj && filtered.length === 0 && shelves.length > 1 ? activeShelfObj : null;

  const handleAddShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newShelfName.trim();
    if (!name || savingShelf) return;
    setSavingShelf(true);
    const created = await onCreateShelf(name, name.split('·')[0].trim() || name);
    setSavingShelf(false);
    if (!created) return;
    setNewShelfName('');
    setAddingShelf(false);
  };

  const handleRemoveBook = async (book: Book) => {
    if (removing) return;
    if (confirmRemoveId !== book.id) {
      setConfirmRemoveId(book.id);
      return;
    }
    setRemoving(true);
    await onDeleteBook(book);
    setRemoving(false);
    setConfirmRemoveId(null);
  };

  return (
    <section>
      <div className="flex items-end justify-between gap-3 pb-4 border-b border-[#f4f1ea]/10 mb-4 flex-wrap">
        <div>
          <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
            VIRTUAL HOME MIRROR
          </div>
          <h2 className="text-[28px] sm:text-[34px] font-bold tracking-[-0.04em] leading-none m-0">
            Your{' '}
            <em className="font-serif-editorial italic font-normal text-[#e2729b]">shelves.</em>
          </h2>
        </div>

        <div className="inline-flex bg-[#12110f] border border-[#f4f1ea]/10 rounded-lg p-[3px] gap-0.5">
          <button
            type="button"
            onClick={() => setViewMode('grid')}
            aria-pressed={viewMode === 'grid'}
            className={`font-mono-editorial text-[10px] tracking-[0.04em] px-2.5 py-1.5 rounded-md border-0 cursor-pointer transition-colors ${
              viewMode === 'grid'
                ? 'bg-[#262421] text-[#f4f1ea]'
                : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            3D Covers
          </button>
          <button
            type="button"
            onClick={() => setViewMode('spine')}
            aria-pressed={viewMode === 'spine'}
            className={`font-mono-editorial text-[10px] tracking-[0.04em] px-2.5 py-1.5 rounded-md border-0 cursor-pointer transition-colors ${
              viewMode === 'spine'
                ? 'bg-[#262421] text-[#f4f1ea]'
                : 'bg-transparent text-[#8f887d] hover:text-[#f4f1ea]'
            }`}
          >
            Spine Shelf
          </button>
        </div>
      </div>

      {/* Room / Bookcase filter bar */}
      <div className="flex items-center gap-4 overflow-x-auto no-scrollbar pb-3.5 mb-5 border-b border-[#f4f1ea]/10">
        <button
          type="button"
          onClick={() => onSelectShelf('all')}
          className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[10px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
            selectedShelfId === 'all'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          All Rooms ({books.length})
        </button>

        {shelves.map((shelf) => (
          <button
            key={shelf.id}
            type="button"
            onClick={() => onSelectShelf(shelf.id)}
            className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[10px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
              selectedShelfId === shelf.id
                ? 'text-[#f4f1ea] border-[#e2729b]'
                : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
            }`}
          >
            {shelf.name} ({books.filter((b) => b.shelf_id === shelf.id).length})
          </button>
        ))}

        <button
          type="button"
          onClick={() => onSelectShelf('kindle')}
          className={`bg-transparent border-0 border-b-[1.5px] pb-1 font-mono-editorial text-[10px] tracking-[0.08em] uppercase whitespace-nowrap cursor-pointer ${
            selectedShelfId === 'kindle'
              ? 'text-[#f4f1ea] border-[#e2729b]'
              : 'text-[#8f887d] border-transparent hover:text-[#f4f1ea]'
          }`}
        >
          On Kindle ({books.filter((b) => b.kindle_status === 'sent').length})
        </button>

        <button
          type="button"
          onClick={() => setAddingShelf((v) => !v)}
          aria-expanded={addingShelf}
          className="ml-auto inline-flex items-center gap-1 bg-transparent border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-md px-2 py-1 font-mono-editorial text-[9.5px] text-[#8f887d] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer shrink-0"
        >
          <Plus size={11} /> New shelf
        </button>
      </div>

      {addingShelf && (
        <form onSubmit={handleAddShelf} className="flex gap-2 mb-5">
          <input
            type="text"
            value={newShelfName}
            onChange={(e) => setNewShelfName(e.target.value)}
            placeholder="e.g. Office · Top Walnut Shelf"
            aria-label="New shelf name"
            maxLength={80}
            autoFocus
            className="flex-1 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          />
          <button
            type="submit"
            disabled={savingShelf}
            className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[12px] font-medium px-4 py-2 rounded-lg border-0 cursor-pointer"
          >
            Add
          </button>
        </form>
      )}

      {filtered.length === 0 ? (
        <div className="py-12 text-center font-serif-editorial italic text-[#8f887d]">
          No books shelved here yet. Move one here or search Dig Next to add an EPUB.
          {removableShelf && (
            <div className="mt-4">
              <button
                type="button"
                onClick={() => onDeleteShelf(removableShelf)}
                className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial not-italic text-[9.5px] text-[#c9c4ba] cursor-pointer"
              >
                <Trash size={11} /> Remove this empty shelf
              </button>
            </div>
          )}
        </div>
      ) : viewMode === 'grid' ? (
        /* MODE A: Living 3D Visible-Spine Cover Grid */
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-5 gap-y-7 pt-2 pb-4">
          {filtered.map((b) => (
            <div
              key={b.id}
              onClick={() => onOpenJournalWith(b)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenJournalWith(b);
                }
              }}
              role="button"
              tabIndex={0}
              className="flex flex-col items-center text-center cursor-pointer group"
            >
              <Book3D
                title={b.title}
                coverUrl={b.cover_url}
                spineColor={b.spine_color}
                spineDark={b.spine_dark}
                pages={b.pages}
                size="sm"
                pose="angled"
              />
              <div
                className="w-full h-[2px] -mt-2.5 mb-3"
                style={{
                  background:
                    'linear-gradient(90deg, transparent, rgba(244,241,234,0.14) 20%, rgba(244,241,234,0.14) 80%, transparent)'
                }}
              />
              <div className="font-serif-editorial italic text-[14.5px] leading-tight text-[#f4f1ea] group-hover:text-[#e2729b] transition-colors">
                {b.title}
              </div>
              <div className="font-mono-editorial text-[9px] text-[#8f887d] mt-1 tracking-[0.06em] uppercase">
                {(b.shelf_room || 'Home').toUpperCase()} ·{' '}
                {b.kindle_status === 'sent' ? 'ON KINDLE' : b.kindle_status === 'ready' ? fileKind(b) : 'PRINT'}
              </div>
            </div>
          ))}
        </div>
      ) : (
        /* MODE B: Living Multi-Tier Wrapping Spine Bookcase — Uses the EXACT SAME 3D Book Spine! */
        <div className="flex flex-col gap-5">
          <div
            ref={setBookcaseEl}
            className="bg-gradient-to-b from-[#131210] to-[#191714] border border-[#f4f1ea]/10 rounded-[10px] pt-5 overflow-hidden"
          >
            <div className="flex justify-between items-center font-mono-editorial text-[9px] tracking-[0.1em] text-[#6f6a62] px-4 mb-2 gap-2">
              <span className="truncate">{bayHeading}</span>
              <span className="shrink-0 hidden sm:inline">TAP A SPINE TO PULL · DRAG TO REARRANGE</span>
            </div>

            <ShelfDragLayer bookcase={bookcaseEl} books={filtered} pulledId={pulledId} onPlaceBook={onPlaceBook}>
              {shelfRows.map((rowBooks, rowIndex) => (
                <div key={rowIndex} data-shelf-tier="" className={rowIndex > 0 ? 'pt-2' : ''}>
                  <div className="flex items-end gap-[7px] px-5 pt-7 min-h-[218px]">
                    {rowBooks.map((b) => (
                      <ShelfSpine key={b.id} book={b} pulled={b.id === pulledId} onClick={() => onSelectBook(b)} />
                    ))}
                  </div>
                  <div className="walnut-plank" />
                </div>
              ))}
            </ShelfDragLayer>
          </div>

          {/* Pulled-from-Shelf Focal 3D Inspector */}
          {pulledBook && (
            <div className="grid grid-cols-1 sm:grid-cols-[148px_minmax(0,1fr)] gap-5 sm:gap-7 items-center py-5 px-2 sm:px-4 border-y border-[#f4f1ea]/10 text-center sm:text-left">
              <div className="flex justify-center">
                <Book3D
                  title={pulledBook.title}
                  coverUrl={pulledBook.cover_url}
                  spineColor={pulledBook.spine_color}
                  spineDark={pulledBook.spine_dark}
                  pages={pulledBook.pages}
                  size="sm"
                  pose="angled"
                  onClick={() => onOpenJournalWith(pulledBook)}
                />
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <div className="font-mono-editorial text-[10px] tracking-[0.14em] text-[#e2729b] uppercase">
                  {(pulledBook.shelf_name || 'Unassigned').toUpperCase()} · SLOT #{pulledBook.slot_index + 1}
                </div>
                <h3 className="font-serif-editorial italic font-normal text-[25px] leading-tight text-[#f4f1ea] m-0">
                  {pulledBook.title}
                </h3>
                <div className="text-[13px] text-[#8f887d]">
                  {pulledBook.author}
                  {pulledBook.year ? ` · ${pulledBook.year}` : ''}
                </div>
                <div className="font-mono-editorial text-[9.5px] tracking-[0.1em] text-[#6f6a62] uppercase mb-2">
                  {fileSizeLabel(pulledBook) ?? 'PHYSICAL EDITION'}{' '}
                  · {pulledBook.source_name}
                </div>

                <div className="flex items-center justify-center sm:justify-start gap-4 flex-wrap mb-3">
                  <button
                    type="button"
                    disabled={sendingId === pulledBook.id}
                    onClick={() => onSendKindle(pulledBook)}
                    className="bg-transparent border-0 border-b-[1.5px] border-[#e2729b] pb-0.5 text-[12.5px] font-medium text-[#f4f1ea] hover:text-[#e2729b] cursor-pointer"
                  >
                    {sendingId === pulledBook.id ? 'Sending…' : `Send ${fileKind(pulledBook)} to Kindle →`}
                  </button>
                  <button
                    type="button"
                    onClick={onOpenSlip}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                  >
                    View library slip
                  </button>
                  {pulledBook.epub_path &&
                    (fileKind(pulledBook) === 'PDF' ? (
                      <a
                        href={api.fileUrl(pulledBook.id, true)}
                        target="_blank"
                        rel="noreferrer"
                        className="border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] no-underline"
                      >
                        Open PDF
                      </a>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onPreviewBook(pulledBook)}
                        className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                      >
                        Preview
                      </button>
                    ))}
                  <button
                    type="button"
                    onClick={() => onEditBook(pulledBook)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer"
                  >
                    Edit details
                  </button>
                </div>

                {/* Physical Shelf Position Controls */}
                <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap pt-2 border-t border-[#f4f1ea]/10">
                  <select
                    value={pulledBook.shelf_id || ''}
                    onChange={(e) => onMoveBookShelf(pulledBook, e.target.value)}
                    aria-label="Move book to room shelf"
                    className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-md px-2.5 py-1 font-mono-editorial text-[10px] text-[#c9c4ba] focus:outline-none focus:border-[#e2729b]"
                  >
                    {shelves.map((s) => (
                      <option key={s.id} value={s.id}>
                        Move to: {s.name}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => onReorderBook(pulledBook, -1)}
                    title="Shift left on physical shelf"
                    className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[9.5px] text-[#c9c4ba] cursor-pointer"
                  >
                    <ArrowLeft size={11} /> Left
                  </button>
                  <button
                    type="button"
                    onClick={() => onReorderBook(pulledBook, 1)}
                    title="Shift right on physical shelf"
                    className="inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 rounded-md px-2 py-1 font-mono-editorial text-[9.5px] text-[#c9c4ba] cursor-pointer"
                  >
                    Right <ArrowRight size={11} />
                  </button>

                  {/* Remove from the library: a second tap confirms, tapping elsewhere backs out */}
                  <button
                    type="button"
                    onClick={() => handleRemoveBook(pulledBook)}
                    onBlur={() => setConfirmRemoveId(null)}
                    disabled={removing}
                    title={
                      pulledBook.epub_path
                        ? 'Remove this book and its stored file from Folio'
                        : 'Remove this book from Folio'
                    }
                    className={`inline-flex items-center gap-1 bg-[#1e1d1b] hover:bg-[#262421] border rounded-md px-2 py-1 font-mono-editorial text-[9.5px] cursor-pointer ${
                      confirmRemoveId === pulledBook.id
                        ? 'border-[#f87171] text-[#f87171]'
                        : 'border-[#f4f1ea]/10 text-[#c9c4ba]'
                    }`}
                  >
                    <Trash size={11} />
                    {removing ? 'Removing…' : confirmRemoveId === pulledBook.id ? 'Tap again to remove' : 'Remove'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
