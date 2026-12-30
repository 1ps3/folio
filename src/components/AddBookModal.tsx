import React, { useEffect, useRef } from 'react';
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
  const dialogRef = useRef<HTMLDivElement>(null);

  // Move focus into the dialog on open and restore it to the opener on close (stays mounted while hidden).
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);

  // Escape closes the dialog, like tapping outside it, unless a portaled FolioSelect is open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || document.querySelector('[data-folio-select-listbox]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  return (
    <div
      className={`${open ? 'flex' : 'hidden'} fixed inset-0 z-50 bg-black/70 backdrop-blur-sm items-end sm:items-center justify-center p-0 sm:p-5`}
      onMouseDown={(e) => {
        // A press on the dimmed backdrop itself, not one that started inside the dialog.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-book-title"
        tabIndex={-1}
        className="w-full sm:max-w-[468px] max-h-[92dvh] sm:max-h-[min(90dvh,820px)] flex flex-col overflow-hidden bg-[#171614] border border-[#f4f1ea]/15 rounded-t-[24px] sm:rounded-[24px] shadow-2xl focus:outline-none"
      >
        <div className="shrink-0 flex items-center justify-between gap-3 pl-5 pr-3.5 pt-3.5 pb-3.5 sm:pl-6 sm:pr-4 sm:pt-4 sm:pb-4 border-b border-[#f4f1ea]/10">
          <h3 id="add-book-title" className="font-serif-editorial italic text-[22px] leading-tight text-[#f4f1ea] m-0">
            Add to your shelf
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="touch-target-sq shrink-0 w-11 h-11 md:w-9 md:h-9 grid place-items-center rounded-full bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.11] border border-[#f4f1ea]/10 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
          >
            <X size={17} />
          </button>
        </div>

        <AddBookForm
          active={open}
          modalFooter
          onCancel={onClose}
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
