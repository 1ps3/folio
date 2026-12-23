import React, { useEffect } from 'react';
import { X } from '@phosphor-icons/react';
import type { Book, Shelf } from '../types';
import { AddBookForm } from './AddBookForm';

interface AddBookModalProps {
  open: boolean;
  books: Book[];
  shelves: Shelf[];
  onClose: () => void;
  onCreated: (book: Book) => void;
  onNotify: (msg: string) => void;
}

/** The add form as a dialog over Dig. It stays mounted, so closing it by accident loses nothing that was typed. */
export const AddBookModal: React.FC<AddBookModalProps> = ({ open, books, shelves, onClose, onCreated, onNotify }) => {
  // Escape closes the dialog, like tapping outside it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  return (
    <div
      className={`${open ? 'flex' : 'hidden'} fixed inset-0 z-50 bg-black/70 backdrop-blur-sm items-end sm:items-center justify-center p-0 sm:p-4`}
      onMouseDown={(e) => {
        // A press on the dimmed backdrop itself, not one that started inside the dialog.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-book-title"
        className="w-full sm:max-w-[460px] max-h-full overflow-y-auto bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <h3 id="add-book-title" className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
            Add to your shelf
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer p-1"
          >
            <X size={18} />
          </button>
        </div>

        <AddBookForm
          active={open}
          books={books}
          shelves={shelves}
          onCreated={onCreated}
          onDone={onClose}
          onNotify={onNotify}
        />
      </div>
    </div>
  );
};
