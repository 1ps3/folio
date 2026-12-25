import React, { useEffect, useRef, useState } from 'react';
import { Barcode, UploadSimple } from '@phosphor-icons/react';
import { ApiError, api } from '../api';
import { STOCK_COVER } from '../cover';
import { findOwnedCopy } from '../duplicates';
import { BOOK_FILE_TYPES, MAX_UPLOAD_BYTES, errorText } from '../format';
import type { Book, Shelf } from '../types';
import { BarcodeScanner } from './BarcodeScanner';

/** What the form holds so far, for a picture of the book beside it. */
export interface BookDraft {
  title: string;
  coverUrl: string;
  pages: number;
}

interface AddBookFormProps {
  /** False while the dialog around the form is closed: the camera must not stay on. */
  active?: boolean;
  /** On the Add page the scanner gets a large button of its own. */
  roomy?: boolean;
  /** Start on either the ISBN scanner/manual form or the EPUB/PDF file upload tab. */
  initialTab?: 'isbn' | 'upload';
  books: Book[];
  shelves: Shelf[];
  onDraft?: (draft: BookDraft) => void;
  onCreated: (book: Book) => void;
  /** The form is finished with: a book was added, or the second copy was turned down. */
  onDone?: () => void;
  onNotify: (msg: string) => void;
}

const dropArea =
  'w-full border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-lg text-center cursor-pointer bg-[#12110f] transition-colors';

/** Adds a book by its ISBN (typed or scanned), by hand, or by uploading its file. */
export const AddBookForm: React.FC<AddBookFormProps> = ({
  active = true,
  roomy = false,
  initialTab = 'isbn',
  books,
  shelves,
  onDraft,
  onCreated,
  onDone,
  onNotify
}) => {
  const [tab, setTab] = useState<'isbn' | 'upload'>(initialTab);
  const [isbn, setIsbn] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [scanning, setScanning] = useState(false);
  const scanButtonRef = useRef<HTMLButtonElement>(null);
  const lookedUpIsbn = useRef('');
  const lookupSeq = useRef(0);
  const autoFilled = useRef<{ title: string; author: string } | null>(null);
  const manualEdits = useRef<{ title: boolean; author: boolean }>({ title: false, author: false });
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [year, setYear] = useState('');
  const [pages, setPages] = useState('320');
  const [coverUrl, setCoverUrl] = useState('');
  const [shelfId, setShelfId] = useState('');
  const [marginalia, setMarginalia] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  /** Title of the shelved book that this one would double, while the question is open. */
  const [duplicate, setDuplicate] = useState<string | null>(null);

  const cancelPendingLookup = () => {
    lookupSeq.current += 1;
    setLookingUp(false);
  };

  useEffect(() => {
    cancelPendingLookup();
    setTab(initialTab);
  }, [initialTab]);

  // The question was about what the form held then.
  useEffect(() => setDuplicate(null), [active, tab, title, author, isbn, file]);

  // The form stays mounted while its dialog is closed; without this it would reopen with the camera on.
  useEffect(() => {
    if (!active) {
      setScanning(false);
      cancelPendingLookup();
    }
  }, [active]);

  useEffect(() => {
    onDraft?.({ title, coverUrl, pages: Number(pages) || 320 });
  }, [onDraft, title, coverUrl, pages]);

  // The shelf picked earlier may have been removed since; fall back to the first one.
  const chosenShelfId = shelves.some((s) => s.id === shelfId) ? shelfId : shelves[0]?.id || '';

  const clearLookupFields = () => {
    if (autoFilled.current) {
      if (title === autoFilled.current.title) setTitle('');
      if (author === autoFilled.current.author) setAuthor('');
      autoFilled.current = null;
    }
    setYear('');
    setPages('320');
    setCoverUrl('');
    lookedUpIsbn.current = '';
  };

  const lookUp = async (number: string) => {
    if (!number) return;
    if (lookedUpIsbn.current && number !== lookedUpIsbn.current) {
      clearLookupFields();
    }
    const seq = ++lookupSeq.current;
    manualEdits.current = { title: false, author: false };
    // A number is on its way, typed or scanned, so the camera has nothing left to do.
    setScanning(false);
    setLookingUp(true);
    try {
      const info = await api.lookupIsbn(number);
      if (seq !== lookupSeq.current) return;
      if (!manualEdits.current.title) setTitle(info.title);
      if (!manualEdits.current.author) setAuthor(info.author);
      setYear(info.year);
      setPages(String(info.pages));
      setCoverUrl(info.coverUrl);
      lookedUpIsbn.current = number;
      autoFilled.current = {
        title: manualEdits.current.title ? '' : info.title,
        author: manualEdits.current.author ? '' : info.author
      };
      onNotify(`Found “${info.title}” via OpenLibrary`);
    } catch (err) {
      if (seq !== lookupSeq.current) return;
      onNotify(errorText(err, 'ISBN not found'));
    } finally {
      if (seq === lookupSeq.current) setLookingUp(false);
    }
  };

  const handleLookupIsbn = () => lookUp(isbn.trim());

  const handleScanned = (scanned: string) => {
    setIsbn(scanned);
    lookUp(scanned);
  };

  const resetForm = () => {
    cancelPendingLookup();
    autoFilled.current = null;
    manualEdits.current = { title: false, author: false };
    setIsbn('');
    setTitle('');
    setAuthor('');
    setYear('');
    setPages('320');
    setCoverUrl('');
    lookedUpIsbn.current = '';
    setMarginalia('');
    setFile(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void save(false);
  };

  const save = async (secondCopy: boolean) => {
    if (saving) return;
    if (tab === 'upload') {
      if (!file) {
        onNotify('Choose an .epub or .pdf file first');
        return;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        onNotify('That file is larger than the 100 MB upload limit.');
        return;
      }
    }
    if (tab === 'isbn' && !secondCopy) {
      const owned = findOwnedCopy({ title, author, isbn }, books, false);
      if (owned) {
        setDuplicate(owned.title);
        return;
      }
    }
    setSaving(true);
    try {
      let created: Book;
      if (tab === 'upload' && file) {
        const fd = new FormData();
        if (title.trim()) fd.append('title', title.trim());
        if (author.trim()) fd.append('author', author.trim());
        if (chosenShelfId) fd.append('shelf_id', chosenShelfId);
        // Only the server can read what the file calls itself, so the server compares.
        if (!secondCopy) fd.append('on_duplicate', 'ask');
        fd.append('file', file);
        created = await api.uploadBook(fd);
      } else {
        created = await api.createBook({
          title,
          author,
          year,
          isbn,
          pages: Number(pages) || 320,
          cover_url: coverUrl || STOCK_COVER,
          shelf_id: chosenShelfId || null,
          marginalia,
          source_name: isbn ? 'ISBN Physical Shelf' : 'Personal Library'
        });
      }
      onCreated(created);
      resetForm();
      onDone?.();
    } catch (err) {
      if (err instanceof ApiError && err.data.duplicate) setDuplicate(err.data.duplicate.title);
      else onNotify(errorText(err, 'Could not add book'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="flex gap-2 mb-4">
        <button
          type="button"
          onClick={() => {
            cancelPendingLookup();
            setTab('isbn');
          }}
          aria-pressed={tab === 'isbn'}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[11px] uppercase border cursor-pointer ${
            tab === 'isbn'
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
          }`}
        >
          <Barcode size={14} /> Scan / ISBN
        </button>
        <button
          type="button"
          onClick={() => {
            cancelPendingLookup();
            setTab('upload');
            setScanning(false);
          }}
          aria-pressed={tab === 'upload'}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[11px] uppercase border cursor-pointer ${
            tab === 'upload'
              ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
              : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
          }`}
        >
          <UploadSimple size={14} /> Upload a file
        </button>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {roomy && tab === 'isbn' && !scanning && (
          <button
            ref={scanButtonRef}
            type="button"
            onClick={() => setScanning(true)}
            disabled={lookingUp}
            className={`${dropArea} flex flex-col items-center gap-2 py-7 text-[13px] text-[#c9c4ba]`}
          >
            <Barcode size={30} weight="light" className="text-[#e2729b]" />
            {lookingUp ? 'Looking it up…' : 'Scan the barcode on the back'}
          </button>
        )}

        {tab === 'isbn' ? (
          <div className="flex gap-2">
            <input
              type="text"
              value={isbn}
              onChange={(e) => {
                const val = e.target.value;
                setIsbn(val);
                // Invalidate any in-flight lookup so stale responses cannot overwrite the new draft.
                lookupSeq.current += 1;
                setLookingUp(false);
                if (lookedUpIsbn.current && val.trim() !== lookedUpIsbn.current) {
                  clearLookupFields();
                }
              }}
              onKeyDown={(e) => {
                // Enter in this box looks the number up; it does not submit a half-filled form.
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleLookupIsbn();
                }
              }}
              placeholder="13-digit ISBN"
              aria-label="ISBN"
              enterKeyHint="search"
              maxLength={20}
              className="flex-1 min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
            {!roomy && (
              <button
                ref={scanButtonRef}
                type="button"
                onClick={() => setScanning(!scanning)}
                disabled={lookingUp}
                aria-expanded={scanning}
                aria-label="Scan the barcode"
                className={`min-h-10 inline-flex items-center gap-1.5 font-mono-editorial text-[11px] px-3 rounded-lg border cursor-pointer ${
                  scanning
                    ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                    : 'bg-[#262421] hover:bg-[#312e2a] border-[#f4f1ea]/10 text-[#f4f1ea]'
                }`}
              >
                <Barcode size={14} /> Scan
              </button>
            )}
            <button
              type="button"
              onClick={handleLookupIsbn}
              disabled={lookingUp}
              className="bg-[#262421] hover:bg-[#312e2a] text-[#f4f1ea] font-mono-editorial text-[11px] px-3 rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
            >
              {lookingUp ? '…' : 'Lookup'}
            </button>
          </div>
        ) : (
          <label
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = e.dataTransfer.files[0];
              if (dropped) setFile(dropped);
            }}
            className={`${dropArea} ${roomy ? 'flex flex-col items-center gap-2 py-7' : 'block p-4'}`}
          >
            {roomy && <UploadSimple size={30} weight="light" className="text-[#e2729b]" />}
            <input
              type="file"
              accept={BOOK_FILE_TYPES}
              onChange={(e) => {
                const picked = e.target.files?.[0];
                e.target.value = '';
                if (picked) setFile(picked);
              }}
              className="hidden"
            />
            <span className={`text-[#c9c4ba] break-all ${roomy ? 'text-[13px]' : 'font-mono-editorial text-[11px]'}`}>
              {file ? `Selected: ${file.name}` : 'Choose an .epub or .pdf file'}
            </span>
          </label>
        )}

        {tab === 'isbn' && scanning && (
          <BarcodeScanner
            onDetected={handleScanned}
            onClose={() => {
              setScanning(false);
              scanButtonRef.current?.focus();
            }}
          />
        )}

        <input
          type="text"
          value={title}
          onChange={(e) => {
            manualEdits.current.title = true;
            setTitle(e.target.value);
          }}
          placeholder="Book title"
          aria-label="Book title"
          maxLength={300}
          required={tab === 'isbn'}
          className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[13px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
        />

        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={author}
            onChange={(e) => {
              manualEdits.current.author = true;
              setAuthor(e.target.value);
            }}
            placeholder="Author"
            aria-label="Author"
            maxLength={200}
            className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          />
          <select
            value={chosenShelfId}
            onChange={(e) => setShelfId(e.target.value)}
            aria-label="Shelf"
            className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          >
            {shelves.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        {tab === 'isbn' && (
          <textarea
            rows={2}
            value={marginalia}
            onChange={(e) => setMarginalia(e.target.value)}
            placeholder="Optional memory or marginalia note…"
            aria-label="Marginalia note"
            maxLength={4000}
            className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          />
        )}

        {duplicate ? (
          <div role="alert" className="mt-1 flex flex-col gap-3 border-t border-[#f4f1ea]/10 pt-3 text-center">
            <div className="text-[13px] text-[#c9c4ba]">
              <em className="font-serif-editorial text-[15px] text-[#f4f1ea]">{duplicate}</em> is already in your library.
              Add a second copy?
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                autoFocus
                onClick={() => {
                  resetForm();
                  onDone?.();
                }}
                className="flex-1 min-h-10 bg-[#262421] hover:bg-[#312e2a] text-[#f4f1ea] text-[13px] font-medium rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
              >
                No, keep one
              </button>
              <button
                type="button"
                onClick={() => save(true)}
                disabled={saving}
                className="flex-1 min-h-10 bg-transparent hover:text-[#f4f1ea] text-[#8f887d] text-[13px] rounded-lg border border-[#f4f1ea]/15 cursor-pointer"
              >
                {saving ? 'Shelving…' : 'Yes, add it'}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="submit"
            disabled={saving}
            className="mt-1 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[13px] font-medium py-2.5 rounded-lg border-0 cursor-pointer"
          >
            {saving ? 'Shelving…' : tab === 'upload' ? 'Upload and shelve it' : 'Add to your shelf'}
          </button>
        )}
      </form>
    </>
  );
};
