import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Palette, Trash, X } from '@phosphor-icons/react';
import { api } from '../api';
import { CLOTHS, STOCK_COVER, clothFrom, clothFromPicture } from '../cover';
import { useDialogFocus } from '../dialog';
import type { Cloth } from '../cover';
import { BOOK_FILE_TYPES, MAX_UPLOAD_BYTES, errorText, fileKind, fileSizeLabel, todayIso } from '../format';
import { facetsOf, sameWords, tagsOf } from '../libraryList';
import type { Book, ReadingStatus, Shelf } from '../types';
import { Book3D } from './Book3D';
import { CoverTrimmer } from './CoverTrimmer';
import { FolioSelect, type FolioSelectOption } from './FolioSelect';

interface EditBookSheetProps {
  book: Book;
  /** The whole library, for the series and tags already in use. */
  books: Book[];
  shelves: Shelf[];
  onClose: () => void;
  /** The server's copy of the book, after a change to it was saved. */
  onChanged: (book: Book) => void;
  /** Resolves to true once the book is gone. */
  onDelete: (book: Book) => Promise<boolean>;
  /** Opens the EPUB for reading, on top of this sheet. */
  onPreview: (book: Book) => void;
  onNotify: (msg: string) => void;
}

/** The fields that are typed, as the text in their boxes. */
interface Draft {
  title: string;
  author: string;
  year: string;
  isbn: string;
  pages: string;
  edition_label: string;
  shelf_id: string;
  spine_color: string;
  spine_dark: string;
  series: string;
  series_no: string;
  tags: string;
  reading_status: ReadingStatus;
  finished_at: string;
  lent_to: string;
  lent_at: string;
}

const draftOf = (book: Book): Draft => ({
  title: book.title,
  author: book.author,
  year: book.year,
  isbn: book.isbn,
  pages: String(book.pages),
  edition_label: book.edition_label,
  shelf_id: book.shelf_id || '',
  spine_color: book.spine_color,
  spine_dark: book.spine_dark,
  series: book.series,
  series_no: book.series_no,
  tags: book.tags,
  reading_status: book.reading_status || 'unread',
  finished_at: book.finished_at || '',
  lent_to: book.lent_to || '',
  lent_at: book.lent_at || ''
});

const sameColour = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const label = 'font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#6f6a62]';
const field =
  'w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-xl px-3 py-2 text-[13px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b] transition-colors';
// The two below also dress <label>s that hold a hidden file or colour input, hence focus-within.
const chip =
  'touch-target relative inline-flex items-center gap-1 min-h-11 md:min-h-8 bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/10 focus-within:border-[#e2729b] rounded-lg px-3 md:px-2.5 font-mono-editorial text-[10.5px] text-[#c9c4ba] cursor-pointer transition-colors';
const quietLink =
  'touch-target relative inline-flex items-center min-h-11 md:min-h-0 bg-transparent border-0 border-b border-[#f4f1ea]/20 hover:border-[#f4f1ea] focus-within:border-[#e2729b] p-0 pb-0.5 text-[12.5px] text-[#8f887d] hover:text-[#f4f1ea] no-underline cursor-pointer transition-colors';

/** What a colour box can show: it takes nothing but #rrggbb. */
const pickerValue = (colour: string) => (/^#[0-9a-f]{6}$/i.test(colour) ? colour.toLowerCase() : '#7d1d1c');

const READING_STATUS_OPTIONS: ReadonlyArray<FolioSelectOption> = [
  { value: 'unread', label: 'Unread', dot: '#8f887d' },
  { value: 'reading', label: 'Reading', subtitle: 'Ribbon on shelf', dot: '#e2729b' },
  { value: 'finished', label: 'Finished', dot: '#7fa886' }
];

/**
 * Everything about one shelved book that can be changed: its details, the
 * cloth of its spine, its cover picture and its file. Details, cloth and cover
 * are saved together by "Save changes"; a file is stored as soon as it is chosen.
 */
export const EditBookSheet: React.FC<EditBookSheetProps> = ({
  book,
  books,
  shelves,
  onClose,
  onChanged,
  onDelete,
  onPreview,
  onNotify
}) => {
  const [draft, setDraft] = useState<Draft>(() => draftOf(book));
  // A new cover waits here until the changes are saved.
  const [newCover, setNewCover] = useState<Blob | null>(null);
  const [newCoverUrl, setNewCoverUrl] = useState('');
  const [stockCover, setStockCover] = useState(false);
  // The picture on the trimming table: a chosen file, or the address of the current cover.
  const [trimming, setTrimming] = useState<Blob | string | null>(null);
  const [spineOut, setSpineOut] = useState(false);
  const [saving, setSaving] = useState(false);
  const [storingFile, setStoringFile] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const formId = useId();
  const shelfSelectId = useId();
  const shelfLabelId = `${shelfSelectId}-label`;
  const statusSelectId = useId();
  const statusLabelId = `${statusSelectId}-label`;

  const shelfOptions = useMemo<FolioSelectOption[]>(
    () =>
      shelves.map((s) => ({
        value: s.id,
        label: s.name,
        subtitle: s.room || undefined,
        dot: s.color || undefined
      })),
    [shelves]
  );

  const set = (changes: Partial<Draft>) => setDraft((current) => ({ ...current, ...changes }));

  // The book can change underneath the sheet: a file just attached brings a year
  // or an ISBN with it. A box nobody has typed in follows; an edited one is left alone.
  const shown = useRef(book);
  useEffect(() => {
    const before = draftOf(shown.current);
    const now = draftOf(book);
    shown.current = book;
    setDraft((current) => {
      const next: Draft = { ...current };
      for (const key of Object.keys(now) as Array<keyof Draft>) {
        if (current[key] === before[key]) {
          (next as Record<keyof Draft, string>)[key] = now[key];
        }
      }
      return next;
    });
  }, [book]);

  useEffect(() => {
    if (!newCover) {
      setNewCoverUrl('');
      return;
    }
    const url = URL.createObjectURL(newCover);
    setNewCoverUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [newCover]);

  useDialogFocus(dialogRef);

  // Escape backs out one step: off an open select, off the trimming table, then out of the sheet.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[data-folio-select-listbox]')) return;
      if (trimming) setTrimming(null);
      else onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [trimming, onClose]);

  const original = draftOf(book);
  const changed = (Object.keys(original) as Array<keyof Draft>).filter((key) =>
    key === 'spine_color' || key === 'spine_dark'
      ? !sameColour(draft[key], original[key])
      : draft[key].trim() !== original[key]
  );
  const dirty = changed.length > 0 || newCover !== null || stockCover;

  const coverSrc = newCoverUrl || (stockCover ? STOCK_COVER : book.cover_url);
  const hasOwnPicture = book.cover_url.startsWith('/data/covers/');
  const pages = Math.min(20000, Math.max(1, Math.round(Number(draft.pages)) || book.pages));
  const kind = fileKind(book);
  const hasFile = Boolean(book.epub_path);
  const busy = saving || storingFile || removing;

  const inUse = facetsOf(books);
  const ownTags = tagsOf(draft);
  const otherTags = inUse
    .filter(({ kind, value }) => kind === 'tag' && !ownTags.some((tag) => sameWords(tag, value)))
    .slice(0, 12);

  const pickCloth = ([spine, dark]: Cloth) => {
    set({ spine_color: spine, spine_dark: dark });
    setSpineOut(true);
  };

  const matchCover = async () => {
    const picture = new Image();
    picture.src = coverSrc;
    const cloth = await picture.decode().then(() => clothFromPicture(picture), () => null);
    if (cloth) pickCloth(cloth);
    else onNotify('Could not read a colour from this cover.');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!dirty) return onClose();

    const changes: Partial<Book> = {};
    for (const key of changed) {
      if (key === 'pages') changes.pages = pages;
      else if (key === 'reading_status') changes.reading_status = draft.reading_status;
      else changes[key] = draft[key].trim();
    }
    if (stockCover) changes.cover_url = '';

    setSaving(true);
    let latest: Book | null = null;
    try {
      if (Object.keys(changes).length > 0) latest = await api.updateBook(book.id, changes);
      if (newCover) latest = await api.uploadCover(book.id, newCover);
      if (latest) onChanged(latest);
      onNotify(`Saved “${(latest ?? book).title}”`);
      onClose();
    } catch (err) {
      // The details may be saved even though the cover was refused; show what the server has.
      if (latest) onChanged(latest);
      onNotify(errorText(err, 'Could not save the changes'));
    } finally {
      setSaving(false);
    }
  };

  const handleFile = async (file: File) => {
    if (busy) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      onNotify('That file is larger than the 100 MB upload limit.');
      return;
    }
    setStoringFile(true);
    try {
      const updated = await api.attachFile(book.id, file);
      onChanged(updated);
      onNotify(
        hasFile
          ? `Replaced the file for “${updated.title}”`
          : `Added the ${fileKind(updated)} to “${updated.title}”`
      );
    } catch (err) {
      onNotify(errorText(err, 'Could not store that file'));
    } finally {
      setStoringFile(false);
    }
  };

  const handleRemove = async () => {
    if (busy) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setRemoving(true);
    const gone = await onDelete(book);
    setRemoving(false);
    setConfirmRemove(false);
    if (gone) onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-5"
      onMouseDown={(e) => {
        // A press on the dimmed backdrop closes the sheet, unless that would throw work away.
        if (e.target !== e.currentTarget || dirty || trimming || busy) return;
        // Otherwise the press itself would take the keyboard away from the button it returns to.
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-book-title"
        tabIndex={-1}
        className="w-full sm:max-w-[548px] max-h-[92dvh] sm:max-h-[min(90dvh,860px)] flex flex-col overflow-hidden bg-[#171614] border border-[#f4f1ea]/15 rounded-t-[24px] sm:rounded-[24px] shadow-2xl focus:outline-none"
      >
        <div className="shrink-0 flex items-center justify-between gap-3 pl-5 pr-3.5 pt-3.5 pb-3.5 sm:pl-6 sm:pr-4 sm:pt-4 sm:pb-4 border-b border-[#f4f1ea]/10">
          <h3 id="edit-book-title" className="font-serif-editorial italic text-[22px] leading-tight text-[#f4f1ea] m-0">
            {trimming ? 'Trim the cover' : 'Edit this book'}
          </h3>
          <button
            type="button"
            onClick={trimming ? () => setTrimming(null) : onClose}
            aria-label={trimming ? 'Back to the book' : 'Close'}
            className="touch-target-sq shrink-0 w-11 h-11 md:w-9 md:h-9 grid place-items-center rounded-full bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.11] border border-[#f4f1ea]/10 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
          >
            <X size={17} />
          </button>
        </div>

        <div className={`flex-1 min-h-0 overflow-y-auto px-5 sm:px-6 pt-5 ${trimming ? 'pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pb-6' : 'pb-5'}`}>
        {trimming ? (
          <CoverTrimmer
            picture={trimming}
            onCancel={() => setTrimming(null)}
            onDone={(cover) => {
              setNewCover(cover);
              setStockCover(false);
              setSpineOut(false);
              setTrimming(null);
            }}
          />
        ) : (
          <form id={formId} onSubmit={handleSave} className="flex flex-col gap-5">
            <div className="grid grid-cols-1 sm:grid-cols-[150px_minmax(0,1fr)] gap-5 items-center sm:items-start">
              <div className="flex flex-col items-center justify-center pt-1">
                <button
                  type="button"
                  onClick={() => setSpineOut((v) => !v)}
                  aria-pressed={spineOut}
                  aria-label={spineOut ? 'Show front cover' : 'Inspect book spine'}
                  title={spineOut ? 'Click to show front cover' : 'Click to inspect spine'}
                  className="bg-transparent border-0 p-1 rounded-2xl cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e2729b]/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#171614]"
                >
                  <Book3D
                    title={draft.title || book.title}
                    bookId={book.id}
                    author={draft.author}
                    coverUrl={coverSrc}
                    spineColor={draft.spine_color}
                    spineDark={draft.spine_dark}
                    pages={pages}
                    size="sm"
                    pose={spineOut ? 'turned' : 'angled'}
                  />
                </button>
              </div>

              <div className="flex flex-col gap-4 min-w-0">
                <div role="group" aria-labelledby="edit-cover-label" className="flex flex-col gap-2">
                  <div id="edit-cover-label" className={label}>
                    Cover{newCover ? ' · new picture, not saved yet' : stockCover ? ' · picture removed, not saved yet' : ''}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <label className={chip}>
                      Choose a picture
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => {
                          const picture = e.target.files?.[0];
                          // Cleared so that choosing the same picture again still counts as a change.
                          e.target.value = '';
                          if (picture) setTrimming(picture);
                        }}
                        className="sr-only"
                      />
                    </label>
                    {!stockCover && (
                      <button type="button" onClick={() => setTrimming(newCover ?? book.cover_url)} className={chip}>
                        Trim
                      </button>
                    )}
                    {newCover || stockCover ? (
                      <button
                        type="button"
                        onClick={() => {
                          setNewCover(null);
                          setStockCover(false);
                        }}
                        className={chip}
                      >
                        Keep the current cover
                      </button>
                    ) : (
                      hasOwnPicture && (
                        <button type="button" onClick={() => setStockCover(true)} className={chip}>
                          Remove picture
                        </button>
                      )
                    )}
                  </div>
                </div>

                <div role="group" aria-labelledby="edit-cloth-label" className="flex flex-col gap-2">
                  <div id="edit-cloth-label" className={label}>
                    Spine cloth
                  </div>
                  <div className="flex items-center gap-1 md:gap-1.5 flex-wrap">
                    {CLOTHS.map(({ name, cloth }) => {
                      const chosen = sameColour(draft.spine_color, cloth[0]) && sameColour(draft.spine_dark, cloth[1]);
                      return (
                        <button
                          key={name}
                          type="button"
                          onClick={() => pickCloth(cloth)}
                          aria-pressed={chosen}
                          aria-label={`${name} cloth`}
                          title={name}
                          className="touch-target-sq w-11 h-11 md:w-auto md:h-auto grid place-items-center bg-transparent border-0 p-0 cursor-pointer rounded-lg"
                        >
                          <span
                            className={`block w-[18px] h-8 rounded-[2px] border ${
                              chosen ? 'border-[#f4f1ea] outline outline-1 outline-offset-2 outline-[#e2729b]' : 'border-[#f4f1ea]/15'
                            }`}
                            style={{
                              background: `linear-gradient(90deg, rgba(0,0,0,0.4), rgba(255,255,255,0.16) 30%, rgba(0,0,0,0.3)), ${cloth[0]}`
                            }}
                          />
                        </button>
                      );
                    })}
                    <label className={`${chip} ml-1`} title="Any colour, deepened to a cloth the title can be read on">
                      <Palette size={12} /> Other
                      <input
                        type="color"
                        value={pickerValue(draft.spine_color)}
                        onChange={(e) => {
                          const cloth = clothFrom(e.target.value);
                          if (cloth) pickCloth(cloth);
                        }}
                        aria-label="Another spine colour"
                        className="sr-only"
                      />
                    </label>
                    <button type="button" onClick={matchCover} className={chip}>
                      Match the cover
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-x-2 gap-y-3 pt-4 border-t border-[#f4f1ea]/10">
              <label className="col-span-2 flex flex-col gap-1">
                <span className={label}>Title</span>
                <input
                  type="text"
                  value={draft.title}
                  onChange={(e) => set({ title: e.target.value })}
                  maxLength={300}
                  required
                  className={`${field} font-serif-editorial italic text-[15px]`}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Author</span>
                <input
                  type="text"
                  value={draft.author}
                  onChange={(e) => set({ author: e.target.value })}
                  maxLength={200}
                  className={field}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Year</span>
                <input
                  type="text"
                  value={draft.year}
                  onChange={(e) => set({ year: e.target.value })}
                  maxLength={12}
                  className={field}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>ISBN</span>
                <input
                  type="text"
                  value={draft.isbn}
                  onChange={(e) => set({ isbn: e.target.value })}
                  maxLength={20}
                  className={`${field} font-mono-editorial text-[12px]`}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Pages</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={20000}
                  step={1}
                  value={draft.pages}
                  onChange={(e) => set({ pages: e.target.value })}
                  required
                  className={field}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Edition</span>
                <input
                  type="text"
                  value={draft.edition_label}
                  onChange={(e) => set({ edition_label: e.target.value })}
                  maxLength={80}
                  placeholder="Hardcover"
                  className={field}
                />
              </label>
              <div className="flex flex-col gap-1 min-w-0">
                <label id={shelfLabelId} htmlFor={shelfSelectId} className={label}>
                  Shelf
                </label>
                <FolioSelect
                  id={shelfSelectId}
                  ariaLabelledBy={shelfLabelId}
                  variant="default"
                  value={draft.shelf_id}
                  onChange={(val) => set({ shelf_id: val })}
                  placeholder="Unshelved"
                  options={shelfOptions}
                />
              </div>
              <div className="flex flex-col gap-1 min-w-0">
                <label id={statusLabelId} htmlFor={statusSelectId} className={label}>
                  Reading status
                </label>
                <FolioSelect
                  id={statusSelectId}
                  ariaLabelledBy={statusLabelId}
                  variant="default"
                  value={draft.reading_status}
                  onChange={(val) => {
                    const next = val as ReadingStatus;
                    const today = todayIso();
                    set({
                      reading_status: next,
                      finished_at: next === 'finished' ? draft.finished_at || today : ''
                    });
                  }}
                  options={READING_STATUS_OPTIONS}
                />
              </div>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Date finished</span>
                <input
                  type="date"
                  value={draft.finished_at}
                  disabled={draft.reading_status !== 'finished'}
                  onChange={(e) => set({ finished_at: e.target.value })}
                  className={`${field} font-mono-editorial text-[12px] disabled:opacity-45`}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Lent to</span>
                <input
                  type="text"
                  value={draft.lent_to}
                  onChange={(e) => {
                    const who = e.target.value;
                    const today = todayIso();
                    set({
                      lent_to: who,
                      lent_at: who.trim() ? draft.lent_at || today : ''
                    });
                  }}
                  maxLength={80}
                  placeholder="On shelf (leave blank)"
                  className={field}
                />
              </label>
              <label className="flex flex-col gap-1 min-w-0">
                <span className={label}>Lent date</span>
                <input
                  type="date"
                  value={draft.lent_at}
                  disabled={!draft.lent_to.trim()}
                  onChange={(e) => set({ lent_at: e.target.value })}
                  className={`${field} font-mono-editorial text-[12px] disabled:opacity-45`}
                />
              </label>
              <div className="col-span-2 grid grid-cols-[minmax(0,1fr)_84px] gap-2">
                <label className="flex flex-col gap-1 min-w-0">
                  <span className={label}>Series</span>
                  <input
                    type="text"
                    value={draft.series}
                    onChange={(e) => set({ series: e.target.value })}
                    maxLength={120}
                    list="edit-series"
                    placeholder="e.g. The Expanse"
                    className={field}
                  />
                </label>
                <label className="flex flex-col gap-1 min-w-0">
                  <span className={label}>Book no.</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={draft.series_no}
                    onChange={(e) => set({ series_no: e.target.value })}
                    maxLength={10}
                    placeholder="1"
                    className={field}
                  />
                </label>
                <datalist id="edit-series">
                  {inUse.filter(({ kind }) => kind === 'series').map(({ value }) => <option key={value} value={value} />)}
                </datalist>
              </div>
              <div className="col-span-2 flex flex-col gap-1.5">
                <label className="flex flex-col gap-1">
                  <span className={label}>Tags · commas between them</span>
                  <input
                    type="text"
                    value={draft.tags}
                    onChange={(e) => set({ tags: e.target.value })}
                    maxLength={800}
                    placeholder="sci-fi, holiday"
                    autoCapitalize="none"
                    className={field}
                  />
                </label>
                {otherTags.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {otherTags.map(({ value }) => (
                      <button
                        key={value}
                        type="button"
                        onClick={() => set({ tags: [...ownTags, value].join(', ') })}
                        aria-label={`Add the tag ${value}`}
                        className={chip}
                      >
                        + {value}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-4 border-t border-[#f4f1ea]/10">
              <div className={label}>File</div>
              <div className="flex items-center gap-x-4 gap-y-2 flex-wrap">
                <span className="font-mono-editorial text-[11px] tracking-[0.08em] uppercase text-[#c9c4ba]">
                  {storingFile ? 'Storing the file…' : hasFile ? (fileSizeLabel(book) ?? kind) : 'No file yet'}
                </span>
                {hasFile && kind === 'EPUB' && (
                  <button type="button" onClick={() => onPreview(book)} className={quietLink}>
                    Read
                  </button>
                )}
                {hasFile && kind === 'PDF' && (
                  <a href={api.fileUrl(book.id, true)} target="_blank" rel="noreferrer" className={quietLink}>
                    Open PDF
                  </a>
                )}
                {hasFile && (
                  <a href={api.fileUrl(book.id)} className={quietLink}>
                    Download
                  </a>
                )}
                <label className={`${quietLink} ${storingFile ? 'pointer-events-none opacity-50' : ''}`}>
                  {hasFile ? 'Replace it' : 'Attach an EPUB or PDF'}
                  <input
                    type="file"
                    accept={BOOK_FILE_TYPES}
                    disabled={busy}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) handleFile(file);
                    }}
                    className="sr-only"
                  />
                </label>
              </div>
            </div>

          </form>
        )}
        </div>

        {!trimming && (
          <div className="shrink-0 flex items-center justify-between gap-2 flex-wrap px-5 sm:px-6 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] sm:pb-4 border-t border-[#f4f1ea]/10 bg-[#171614]">
            {/* Remove from the library: a second tap confirms, tapping elsewhere backs out */}
            <button
              type="button"
              onClick={handleRemove}
              onBlur={() => setConfirmRemove(false)}
              disabled={busy}
              title={hasFile ? 'Remove this book and its stored file from Folio' : 'Remove this book from Folio'}
              className={`touch-target inline-flex items-center gap-1 min-h-11 md:min-h-10 bg-[#1e1d1b] hover:bg-[#262421] border rounded-xl px-3.5 font-mono-editorial text-[11px] cursor-pointer transition-colors ${
                confirmRemove ? 'border-[#f87171] text-[#f87171]' : 'border-[#f4f1ea]/10 text-[#c9c4ba]'
              }`}
            >
              <Trash size={12} />
              {removing ? 'Removing…' : confirmRemove ? 'Tap again to remove' : 'Remove'}
            </button>

            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="touch-target min-h-11 md:min-h-10 bg-transparent hover:text-[#f4f1ea] text-[#8f887d] text-[13px] px-3.5 md:px-3 rounded-xl border-0 cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                form={formId}
                disabled={busy}
                className="touch-target min-h-11 md:min-h-10 bg-[#a8385f] hover:bg-[#be436e] disabled:opacity-60 text-[#f4f1ea] text-[13px] font-medium px-4 rounded-xl border-0 cursor-pointer transition-colors"
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
