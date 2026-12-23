import React, { useState } from 'react';
import { AddBookForm } from '../components/AddBookForm';
import type { BookDraft } from '../components/AddBookForm';
import { Book3D } from '../components/Book3D';
import { STOCK_COVER } from '../cover';
import type { Book, Shelf } from '../types';

interface AddViewProps {
  books: Book[];
  shelves: Shelf[];
  onCreated: (book: Book) => void;
  onEditBook: (book: Book) => void;
  onNotify: (msg: string) => void;
}

/** Scan, type or upload one book after another; each one added stands below the form. */
export const AddView: React.FC<AddViewProps> = ({ books, shelves, onCreated, onEditBook, onNotify }) => {
  const [draft, setDraft] = useState<BookDraft>({ title: '', coverUrl: '', pages: 320 });
  const [addedIds, setAddedIds] = useState<string[]>([]);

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
            coverUrl={started ? draft.coverUrl || STOCK_COVER : ''}
            pages={draft.pages}
            size="md"
            pose="angled"
            interactive={false}
          />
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
