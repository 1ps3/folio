import React, { useEffect, useRef } from 'react';
import { X } from '@phosphor-icons/react';
import { useDialogFocus } from '../dialog';
import type { Book, Shelf } from '../types';
import { AddBookForm } from './AddBookForm';

interface AddBookModalProps {
  open: boolean;
  books: Book[];
  shelves: Shelf[];
  offline?: boolean;
  onClose: () => void;
  onCreated: (book: Book) => void;
  onNotify: (msg: string) => void;
}

/** The add form as a dialog over Dig. It stays mounted, so closing it by accident loses nothing that was typed. */
export const AddBookModal: React.FC<AddBookModalProps> = ({
  open,
  books,
  shelves,
  offline = false,
  onClose,
  onCreated,
  onNotify
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, open);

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
      aria-hidden={!open}
      className={`${open ? 'flex' : 'hidden'} fixed inset-0 z-50 bg-black/70 backdrop-blur-sm items-end sm:items-center justify-center p-0 sm:p-4`}
      onMouseDown={(e) => {
        // A press on the dimmed backdrop itself, not one that started inside the dialog.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role={open ? 'dialog' : undefined}
        aria-modal={open ? 'true' : undefined}
        aria-labelledby="add-book-title"
        tabIndex={-1}
        className="w-full sm:max-w-[460px] max-h-[calc(100dvh-env(safe-area-inset-top,0px)-12px)] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-5 shadow-2xl focus:outline-none"
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <h3 id="add-book-title" className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
            Add to your shelf
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-11 h-11 sm:w-9 sm:h-9 -mr-2 grid place-items-center rounded-lg bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        <AddBookForm
          active={open}
          offline={offline}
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
