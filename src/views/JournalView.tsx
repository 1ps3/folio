import React, { useState } from 'react';
import { api } from '../api';
import { Book3D } from '../components/Book3D';
import { fileKind, fileSizeLabel } from '../format';
import type { Book } from '../types';

interface JournalViewProps {
  books: Book[];
  activeBook: Book | null;
  onSelectBook: (book: Book) => void;
  onSendKindle: (book: Book) => Promise<void>;
  /** Resolves to true once the note is saved. */
  onUpdateMarginalia: (book: Book, note: string) => Promise<boolean>;
  onOpenSlip: () => void;
  onOpenAdd: () => void;
  onEditBook: (book: Book) => void;
  /** Opens the book's EPUB for reading. */
  onPreviewBook: (book: Book) => void;
  sendingId: string | null;
}

/** Today as 12.22.2026, with day, month and year in the reader's own order. */
function mastheadDate() {
  return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', year: 'numeric' })
    .formatToParts(new Date())
    .filter((part) => part.type === 'day' || part.type === 'month' || part.type === 'year')
    .map((part) => part.value)
    .join('.');
}

export const JournalView: React.FC<JournalViewProps> = ({
  books,
  activeBook,
  onSelectBook,
  onSendKindle,
  onUpdateMarginalia,
  onOpenSlip,
  onOpenAdd,
  onEditBook,
  onPreviewBook,
  sendingId
}) => {
  const [turned, setTurned] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const kindleCount = books.filter((b) => b.kindle_status === 'sent').length;
  const waitingCount = Math.max(0, books.length - kindleCount);
  const today = mastheadDate();

  const book = activeBook || books[0] || null;

  const startEditNote = () => {
    if (!book) return;
    setDraftNote(book.marginalia || '');
    setEditingNote(true);
  };

  const saveNote = async () => {
    if (!book || savingNote) return;
    setSavingNote(true);
    // If saving fails the editor stays open, so nothing typed is lost.
    const saved = await onUpdateMarginalia(book, draftNote.trim());
    setSavingNote(false);
    if (saved) setEditingNote(false);
  };

  const kind = book ? fileKind(book) : 'EPUB';
  const sizeLabel = (book && fileSizeLabel(book)) || 'PHYSICAL EDITION';

  return (
    <section>
      <div className="flex items-center justify-between font-mono-editorial text-[9.5px] tracking-[0.14em] text-[#6f6a62] py-2 border-y border-[#f4f1ea]/10">
        <span>VOL. 1</span>
        <span>{book?.catalog_no || 'NO. 0001'}</span>
        <span>{today}</span>
      </div>

      <header className="text-center pt-5 pb-6 sm:pt-6 sm:pb-7">
        <h1 className="text-[38px] sm:text-[54px] leading-[0.96] font-bold tracking-[-0.048em] text-[#f4f1ea] m-0">
          The folio
          <em className="font-serif-editorial font-normal italic text-[#e2729b] tracking-[-0.025em] ml-1.5 text-[1.07em]">
            journal
          </em>
        </h1>
        <p className="mt-2.5 font-serif-editorial italic text-[13.5px] text-[#8f887d]">
          Notes from your shelves. {kindleCount} on Kindle, {waitingCount} waiting to be opened.
        </p>
      </header>

      {book ? (
        <div className="grid grid-cols-1 sm:grid-cols-[224px_minmax(0,1fr)] gap-6 sm:gap-9 items-center pt-1 pb-8 text-center sm:text-left">
          <div className="flex flex-col items-center gap-1.5">
            <Book3D
              title={book.title}
              coverUrl={book.cover_url}
              spineColor={book.spine_color}
              spineDark={book.spine_dark}
              pages={book.pages}
              size="hero"
              pose={turned ? 'turned' : 'hero'}
              onClick={() => setTurned((v) => !v)}
            />
            <button
              type="button"
              onClick={() => setTurned((v) => !v)}
              className="bg-transparent border-0 cursor-pointer font-mono-editorial text-[9.5px] tracking-[0.09em] uppercase text-[#6f6a62] hover:text-[#c9c4ba] py-1 px-2 transition-colors"
            >
              {turned ? 'Show front cover ↻' : 'Inspect spine ↻'}
            </button>
          </div>

          <div className="flex flex-col gap-1.5 min-w-0">
            <div className="font-mono-editorial text-[10.5px] tracking-[0.14em] text-[#e2729b] uppercase">
              {(book.shelf_name || 'Personal Shelf').toUpperCase()} ·{' '}
              {book.kindle_status === 'sent'
                ? 'ON KINDLE'
                : book.kindle_status === 'ready'
                  ? `${kind} READY`
                  : 'PHYSICAL'}
            </div>

            <h2 className="font-serif-editorial italic font-normal text-[30px] sm:text-[38px] leading-[1.06] tracking-[-0.02em] text-[#f4f1ea] m-0">
              {book.title}
            </h2>

            <div className="text-[13.5px] text-[#8f887d] mb-1.5">
              {book.author}
              {book.year ? ` · ${book.year}` : ''}
            </div>

            {editingNote ? (
              <div className="mb-2 flex flex-col gap-2">
                <textarea
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  rows={3}
                  maxLength={4000}
                  autoFocus
                  aria-label="Marginalia note"
                  placeholder="Write a personal note about where you found this book or why it stayed with you…"
                  className="w-full rounded-md bg-[#12110f] border border-[#f4f1ea]/15 px-3 py-2 font-serif-editorial italic text-[14.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
                />
                <div className="flex items-center justify-center sm:justify-start gap-3">
                  <button
                    type="button"
                    onClick={saveNote}
                    disabled={savingNote}
                    className="bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[11px] font-medium px-3 py-1.5 rounded-md border-0 cursor-pointer"
                  >
                    {savingNote ? 'Saving…' : 'Save note'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingNote(false)}
                    className="bg-transparent text-[#8f887d] hover:text-[#f4f1ea] text-[11px] border-0 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <p
                onClick={startEditNote}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    startEditNote();
                  }
                }}
                role="button"
                tabIndex={0}
                title="Click to edit marginalia"
                className="font-serif-editorial italic text-[16px] leading-[1.44] text-[#c9c4ba] mb-2 cursor-pointer hover:text-[#f4f1ea] transition-colors"
              >
                {book.marginalia
                  ? `“${book.marginalia}”`
                  : '“Tap to write a note about this book…”'}
              </p>
            )}

            <div className="font-mono-editorial text-[10px] tracking-[0.11em] text-[#6f6a62] uppercase mb-3">
              {sizeLabel} · {book.source_name} · {book.pages} PAGES
            </div>

            <div className="inline-flex items-center justify-center sm:justify-start gap-5 flex-wrap">
              <button
                type="button"
                disabled={sendingId === book.id}
                onClick={() => onSendKindle(book)}
                className={`bg-transparent border-0 border-b-[1.5px] pb-1 text-[13px] font-medium cursor-pointer transition-colors ${
                  book.kindle_status === 'sent'
                    ? 'text-[#86efac] border-[#86efac]'
                    : 'text-[#f4f1ea] border-[#e2729b] hover:text-[#e2729b]'
                }`}
              >
                {sendingId === book.id
                  ? 'Sending to Kindle…'
                  : book.kindle_status === 'sent'
                    ? 'Send to Kindle again →'
                    : `Send ${kind} to Kindle →`}
              </button>

              <button
                type="button"
                onClick={onOpenSlip}
                className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Open library slip
              </button>

              {book.epub_path &&
                (kind === 'PDF' ? (
                  <a
                    href={api.fileUrl(book.id, true)}
                    target="_blank"
                    rel="noreferrer"
                    className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] no-underline transition-colors"
                  >
                    Open PDF
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => onPreviewBook(book)}
                    className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
                  >
                    Preview
                  </button>
                ))}

              <button
                type="button"
                onClick={() => onEditBook(book)}
                className="bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[13px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
              >
                Edit details
              </button>

              {book.epub_path && (
                <a
                  href={api.fileUrl(book.id)}
                  className="border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] pb-1 text-[12px] font-mono-editorial text-[#8f887d] hover:text-[#f4f1ea] no-underline transition-colors"
                >
                  Download {kind}
                </a>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="py-12 text-center">
          <p className="font-serif-editorial italic text-[#8f887d] mb-4">Your shelves are empty.</p>
          <button
            type="button"
            onClick={onOpenAdd}
            className="bg-[#a8385f] text-[#f4f1ea] text-[13px] px-4 py-2 rounded-lg border-0 cursor-pointer"
          >
            + Add your first book
          </button>
        </div>
      )}

      {/* Still waiting on the shelf (3D visible-spine horizontal strip) */}
      <div className="border-t border-[#f4f1ea]/10 pt-5">
        <div className="flex items-baseline justify-between mb-4 gap-3">
          <div>
            <div className="font-mono-editorial text-[9px] tracking-[0.14em] text-[#e2729b] uppercase mb-0.5">
              YOUR COLLECTION
            </div>
            <h3 className="font-serif-editorial italic font-normal text-[21px] text-[#f4f1ea] m-0">
              Still waiting on the shelf
            </h3>
          </div>
          <span className="font-mono-editorial text-[9.5px] tracking-[0.1em] text-[#6f6a62] shrink-0">
            {books.length} VOLUMES
          </span>
        </div>

        <div className="flex gap-5 overflow-x-auto no-scrollbar pt-2 pb-3 px-1 snap-x">
          {books.map((item) => {
            const isActive = book?.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTurned(false);
                  setEditingNote(false);
                  onSelectBook(item);
                }}
                className="bg-transparent border-0 cursor-pointer flex-none flex flex-col items-center gap-2 snap-start w-[100px] group"
              >
                <div className={isActive ? '-translate-y-1 transition-transform' : 'transition-transform'}>
                  <Book3D
                    title={item.title}
                    coverUrl={item.cover_url}
                    spineColor={item.spine_color}
                    spineDark={item.spine_dark}
                    pages={item.pages}
                    size="xs"
                    pose="angled"
                  />
                </div>
                <span
                  className={`text-[11px] w-full text-center truncate pb-0.5 border-b-[1.5px] transition-colors ${
                    isActive
                      ? 'text-[#f4f1ea] font-medium border-[#e2729b]'
                      : 'text-[#c9c4ba] border-transparent group-hover:text-[#f4f1ea]'
                  }`}
                >
                  {item.title}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
};
