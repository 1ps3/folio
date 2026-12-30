import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Barcode, Check, CircleNotch, UploadSimple, X } from '@phosphor-icons/react';
import { ApiError, api } from '../api';
import { CLOTHS, STOCK_COVER } from '../cover';
import { findOwnedCopy } from '../duplicates';
import { BOOK_FILE_TYPES, MAX_UPLOAD_BYTES, errorText, sizeLabel } from '../format';
import type { Book, Shelf } from '../types';
import { BarcodeScanner } from './BarcodeScanner';
import { FolioSelect, type FolioSelectOption } from './FolioSelect';

export type AddFormMode = 'isbn' | 'upload' | 'manual';

/** What the form holds so far, for the Live Edition Preview beside it. */
export interface BookDraft {
  title: string;
  author: string;
  year: string;
  isbn: string;
  coverUrl: string;
  pages: number;
  spineColor: string;
  spineDark: string;
  shelfId: string;
  fileName: string;
  fileSize: number;
  mode: AddFormMode;
}

export interface AddBookFormProps {
  /** False while the dialog around the form is closed: the camera must not stay on. */
  active?: boolean;
  /** On the Add page the scanner and upload dropzone get larger targets. */
  roomy?: boolean;
  /** Start on either the ISBN scanner/manual form or the EPUB/PDF file upload tab. */
  initialTab?: 'isbn' | 'upload';
  /** Controlled form mode when a parent (like AddView) renders the unified mode switcher. */
  mode?: AddFormMode;
  /** Hide the internal 2-tab toggle when a parent renders its own unified switcher. */
  hideTabs?: boolean;
  /** Pin Cancel + Submit actions in a shrink-0 footer outside the scroll container (for AddBookModal). */
  modalFooter?: boolean;
  offline?: boolean;
  onCancel?: () => void;
  books: Book[];
  shelves: Shelf[];
  onDraft?: (draft: BookDraft) => void;
  onCreated: (book: Book) => void;
  /** The form is finished with: a book was added, or the second copy was turned down. */
  onDone?: () => void;
  onNotify: (msg: string) => void;
}

const dropArea =
  'w-full border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-xl text-center cursor-pointer bg-[#12110f] transition-colors';

const fieldInput =
  'w-full min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[13px] text-[#f4f1ea] placeholder:text-[#8c8579] focus:outline-none focus:border-[#e2729b] transition-colors';

const labelStyle =
  'block font-mono-editorial text-[10px] tracking-[0.12em] uppercase text-[#968f84] mb-1';

interface UploadedFileMeta {
  title: string;
  author: string;
  year: string;
  coverUrl: string;
}

function titleFromFileName(fileName: string): string {
  return fileName
    .replace(/\.(epub|pdf)$/i, '')
    .replace(/(?<=[^\s_-])[_-]+(?=[^\s_-])/g, ' ')
    .replace(/[\s_]+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '')
    .slice(0, 300);
}

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

function readZipCentralDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  const entries = new Map<string, ZipEntry>();
  if (eocdOffset < 0) return entries;

  const entryCount = Math.min(view.getUint16(eocdOffset + 10, true), 2500);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let pos = cdOffset;

  for (let i = 0; i < entryCount && pos + 46 <= bytes.byteLength; i += 1) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    if (pos + 46 + nameLen > bytes.byteLength) break;
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.set(name, { name, method, compSize, uncompSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntry,
  maxBytes: number
): Promise<Uint8Array | null> {
  if (entry.uncompSize > maxBytes || entry.compSize > maxBytes) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.localOffset + 30 > bytes.byteLength) return null;
  if (view.getUint32(entry.localOffset, true) !== 0x04034b50) return null;
  const nameLen = view.getUint16(entry.localOffset + 26, true);
  const extraLen = view.getUint16(entry.localOffset + 28, true);
  const dataStart = entry.localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > bytes.byteLength) return null;

  const compressed = new Uint8Array(dataEnd - dataStart);
  compressed.set(bytes.subarray(dataStart, dataEnd));
  if (entry.method === 0) return compressed;
  if (entry.method === 8 && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  return null;
}

function resolveZipPath(baseFile: string, href: string): string {
  const cleanHref = href.split('#')[0].split('?')[0];
  let decoded = cleanHref;
  try {
    decoded = decodeURIComponent(cleanHref);
  } catch {
    // Keep original if percent-encoding is malformed.
  }
  const baseParts = baseFile.split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') baseParts.pop();
    else baseParts.push(part);
  }
  return baseParts.join('/');
}

/** Sniffs real raster image magic bytes so untrusted OPF media-type (SVG/HTML) is never trusted. */
function sniffRasterMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

/** Lightweight client-side EPUB metadata & cover preview extractor (never blocks upload). */
async function peekUploadedBookFile(file: File): Promise<UploadedFileMeta> {
  const fallback: UploadedFileMeta = {
    title: titleFromFileName(file.name),
    author: '',
    year: '',
    coverUrl: ''
  };
  if (file.size > 50 * 1024 * 1024 || !/\.epub$/i.test(file.name)) return fallback;

  try {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.length < 30 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return fallback;

    const entries = readZipCentralDirectory(bytes);
    const containerEntry = entries.get('META-INF/container.xml');
    if (!containerEntry) return fallback;

    const containerBytes = await readZipEntryBytes(bytes, containerEntry, 512 * 1024);
    if (!containerBytes) return fallback;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const parser = new DOMParser();
    const containerDoc = parser.parseFromString(decoder.decode(containerBytes), 'application/xml');
    const rootfile = containerDoc.getElementsByTagNameNS('*', 'rootfile')[0];
    const opfPath = rootfile?.getAttribute('full-path')?.trim();
    if (!opfPath) return fallback;

    const opfEntry = entries.get(opfPath);
    if (!opfEntry) return fallback;
    const opfBytes = await readZipEntryBytes(bytes, opfEntry, 2 * 1024 * 1024);
    if (!opfBytes) return fallback;
    const opfDoc = parser.parseFromString(decoder.decode(opfBytes), 'application/xml');

    const titleText = opfDoc.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim() || '';
    const authorText = opfDoc.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim() || '';
    const dateRaw = opfDoc.getElementsByTagNameNS('*', 'date')[0]?.textContent?.trim() || '';
    const yearMatch = dateRaw.match(/\b(1\d{3}|20\d{2})\b/);

    // Locate cover image item in manifest (EPUB 3 properties="cover-image" or EPUB 2 meta[name="cover"]).
    const items = Array.from(opfDoc.getElementsByTagNameNS('*', 'item'));
    let coverItem = items.find((el) =>
      (el.getAttribute('properties') || '').split(/\s+/).includes('cover-image')
    );
    if (!coverItem) {
      const metas = Array.from(opfDoc.getElementsByTagNameNS('*', 'meta'));
      const coverMeta = metas.find((m) => (m.getAttribute('name') || '').toLowerCase() === 'cover');
      const coverId = coverMeta?.getAttribute('content')?.trim();
      if (coverId) coverItem = items.find((el) => el.getAttribute('id') === coverId);
    }

    let coverUrl = '';
    const coverHref = coverItem?.getAttribute('href')?.trim();
    if (coverHref) {
      const coverZipPath = resolveZipPath(opfPath, coverHref);
      const coverEntry =
        entries.get(coverZipPath) ||
        Array.from(entries.values()).find((e) => e.name.toLowerCase() === coverZipPath.toLowerCase());
      if (coverEntry) {
        const imgBytes = await readZipEntryBytes(bytes, coverEntry, 8 * 1024 * 1024);
        const sniffedMime = imgBytes ? sniffRasterMime(imgBytes) : null;
        if (imgBytes && sniffedMime) {
          const copy = new Uint8Array(imgBytes.byteLength);
          copy.set(imgBytes);
          coverUrl = URL.createObjectURL(new Blob([copy], { type: sniffedMime }));
        }
      }
    }

    return {
      title: titleText || fallback.title,
      author: authorText,
      year: yearMatch ? yearMatch[1] : '',
      coverUrl
    };
  } catch {
    return fallback;
  }
}

/** Adds a book by its ISBN (typed or scanned), by hand, or by uploading its file. */
export const AddBookForm: React.FC<AddBookFormProps> = ({
  active = true,
  roomy = false,
  initialTab = 'isbn',
  mode,
  hideTabs = false,
  modalFooter = false,
  offline = false,
  onCancel,
  books,
  shelves,
  onDraft,
  onCreated,
  onDone,
  onNotify
}) => {
  const [internalTab, setInternalTab] = useState<'isbn' | 'upload'>(initialTab);
  const currentMode: AddFormMode = mode ?? internalTab;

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
  const [spineColor, setSpineColor] = useState<string>(CLOTHS[0].cloth[0]);
  const [spineDark, setSpineDark] = useState<string>(CLOTHS[0].cloth[1]);
  const [shelfId, setShelfId] = useState('');
  const [marginalia, setMarginalia] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileMeta, setFileMeta] = useState<UploadedFileMeta | null>(null);
  const filePeekSeq = useRef(0);
  const blobUrlRef = useRef<string | null>(null);

  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  /** Title of the shelved book that this one would double, while the question is open. */
  const [duplicate, setDuplicate] = useState<string | null>(null);

  const revokeCoverBlob = () => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  };

  const cancelPendingLookup = () => {
    lookupSeq.current += 1;
    setLookingUp(false);
  };

  useEffect(() => {
    cancelPendingLookup();
    setInternalTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (currentMode !== 'isbn') {
      setScanning(false);
      cancelPendingLookup();
    }
  }, [currentMode]);

  // The question was about what the form held then.
  useEffect(() => setDuplicate(null), [active, currentMode, title, author, isbn, file]);

  // The form stays mounted while its dialog is closed; without this it would reopen with the camera on.
  useEffect(() => {
    if (!active) {
      setScanning(false);
      cancelPendingLookup();
    }
  }, [active]);

  // Cleanup any blob URL created for EPUB preview on unmount.
  useEffect(() => () => revokeCoverBlob(), []);

  // Inspect selected EPUB/PDF file for live edition preview.
  useEffect(() => {
    const seq = ++filePeekSeq.current;
    revokeCoverBlob();
    if (!file) {
      setFileMeta(null);
      return () => {
        filePeekSeq.current += 1;
        revokeCoverBlob();
      };
    }
    setFileMeta({ title: titleFromFileName(file.name), author: '', year: '', coverUrl: '' });
    void peekUploadedBookFile(file).then((meta) => {
      if (seq !== filePeekSeq.current) {
        if (meta.coverUrl.startsWith('blob:')) URL.revokeObjectURL(meta.coverUrl);
        return;
      }
      if (meta.coverUrl.startsWith('blob:')) blobUrlRef.current = meta.coverUrl;
      setFileMeta(meta);
    });
    return () => {
      filePeekSeq.current += 1;
      revokeCoverBlob();
    };
  }, [file]);

  // The shelf picked earlier may have been removed since; fall back to the first one.
  const chosenShelfId = shelves.some((s) => s.id === shelfId) ? shelfId : shelves[0]?.id || '';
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

  // Publish rich live draft for the Live Edition Preview column.
  useEffect(() => {
    if (!onDraft) return;
    if (currentMode === 'upload') {
      onDraft({
        title: title.trim() || fileMeta?.title || '',
        author: author.trim() || fileMeta?.author || '',
        year: fileMeta?.year || '',
        isbn: '',
        coverUrl: fileMeta?.coverUrl || '',
        pages: Number(pages) || 320,
        spineColor,
        spineDark,
        shelfId: chosenShelfId,
        fileName: file?.name || '',
        fileSize: file?.size || 0,
        mode: 'upload'
      });
    } else {
      onDraft({
        title,
        author,
        year,
        isbn: currentMode === 'isbn' ? isbn : '',
        coverUrl: currentMode === 'manual' ? '' : coverUrl,
        pages: Number(pages) || 320,
        spineColor,
        spineDark,
        shelfId: chosenShelfId,
        fileName: '',
        fileSize: 0,
        mode: currentMode
      });
    }
  }, [
    onDraft,
    currentMode,
    title,
    author,
    year,
    isbn,
    coverUrl,
    pages,
    spineColor,
    spineDark,
    chosenShelfId,
    file,
    fileMeta
  ]);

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
    if (!number || offline) return;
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
      if (info.spineColor) setSpineColor(info.spineColor);
      if (info.spineDark) setSpineDark(info.spineDark);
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
    setSpineColor(CLOTHS[0].cloth[0]);
    setSpineDark(CLOTHS[0].cloth[1]);
    lookedUpIsbn.current = '';
    setMarginalia('');
    setFile(null);
    setFileMeta(null);
    revokeCoverBlob();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void save(false);
  };

  const save = async (secondCopy: boolean) => {
    if (saving || savingRef.current || offline) return;
    if (currentMode === 'upload') {
      if (!file) {
        onNotify('Choose an .epub or .pdf file first');
        return;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        onNotify('That file is larger than the 100 MB upload limit.');
        return;
      }
    }
    const effectiveIsbn = currentMode === 'isbn' ? isbn : '';
    if (currentMode !== 'upload' && !secondCopy) {
      const owned = findOwnedCopy({ title, author, isbn: effectiveIsbn }, books, false);
      if (owned) {
        setDuplicate(owned.title);
        return;
      }
    }
    savingRef.current = true;
    setSaving(true);
    try {
      let created: Book;
      if (currentMode === 'upload' && file) {
        const fd = new FormData();
        if (title.trim()) fd.append('title', title.trim());
        if (author.trim()) fd.append('author', author.trim());
        if (chosenShelfId) fd.append('shelf_id', chosenShelfId);
        // Only the server can read what the file calls itself, so the server compares.
        if (!secondCopy) fd.append('on_duplicate', 'ask');
        fd.append('file', file);
        created = await api.uploadBook(fd);
      } else {
        const parsedPages = Math.round(Number(pages));
        created = await api.createBook({
          title,
          author,
          year: year.trim(),
          isbn: effectiveIsbn,
          pages: parsedPages > 0 ? Math.min(20000, parsedPages) : 320,
          cover_url: currentMode === 'manual' ? STOCK_COVER : coverUrl || STOCK_COVER,
          spine_color: spineColor,
          spine_dark: spineDark,
          shelf_id: chosenShelfId || null,
          marginalia,
          source_name: currentMode === 'isbn' && isbn ? 'ISBN Physical Shelf' : 'Personal Library'
        });
      }
      onCreated(created);
      resetForm();
      onDone?.();
    } catch (err) {
      if (err instanceof ApiError && err.data.duplicate) setDuplicate(err.data.duplicate.title);
      else onNotify(errorText(err, 'Could not add book'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const tabsBar = !hideTabs && (
    <div className="flex gap-2 mb-4">
      <button
        type="button"
        onClick={() => {
          cancelPendingLookup();
          setInternalTab('isbn');
        }}
        aria-pressed={currentMode === 'isbn'}
        className={`touch-target flex-1 min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[11px] uppercase border cursor-pointer ${
          currentMode === 'isbn'
            ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
            : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#968f84]'
        }`}
      >
        <Barcode size={14} /> Scan / ISBN
      </button>
      <button
        type="button"
        onClick={() => {
          cancelPendingLookup();
          setInternalTab('upload');
          setScanning(false);
        }}
        aria-pressed={currentMode === 'upload'}
        className={`touch-target flex-1 min-h-11 md:min-h-0 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[11px] uppercase border cursor-pointer ${
          currentMode === 'upload'
            ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
            : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#968f84]'
        }`}
      >
        <UploadSimple size={14} /> Upload a file
      </button>
    </div>
  );

  const actionFooter = duplicate ? (
    <div role="alert" className={`${modalFooter ? '' : 'mt-1 border-t border-[#f4f1ea]/10 pt-3'} flex flex-col gap-3 text-center`}>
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
          className="touch-target flex-1 min-h-11 md:min-h-10 bg-[#262421] hover:bg-[#312e2a] text-[#f4f1ea] text-[13px] font-medium rounded-xl md:rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
        >
          No, keep one
        </button>
        <button
          type="button"
          onClick={() => save(true)}
          disabled={saving || offline}
          className="touch-target flex-1 min-h-11 md:min-h-10 bg-transparent hover:text-[#f4f1ea] text-[#968f84] text-[13px] rounded-xl md:rounded-lg border border-[#f4f1ea]/15 cursor-pointer disabled:opacity-45 disabled:cursor-default"
        >
          {saving ? 'Shelving…' : 'Yes, add it'}
        </button>
      </div>
    </div>
  ) : modalFooter ? (
    <div className="flex items-center justify-end gap-2">
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="touch-target min-h-11 md:min-h-10 bg-transparent hover:text-[#f4f1ea] text-[#968f84] text-[13px] px-3.5 md:px-3 rounded-xl border-0 cursor-pointer transition-colors"
        >
          Cancel
        </button>
      )}
      <button
        type="submit"
        disabled={saving || offline}
        title={offline ? 'Connect to the server to add books' : undefined}
        className="touch-target min-h-11 md:min-h-10 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[13px] font-medium px-4 rounded-xl border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default"
      >
        {saving
          ? 'Shelving…'
          : offline
            ? 'Unavailable while offline'
            : currentMode === 'upload'
              ? 'Upload and shelve it'
              : 'Add to your shelf'}
      </button>
    </div>
  ) : (
    <button
      type="submit"
      disabled={saving || offline}
      title={offline ? 'Connect to the server to add books' : undefined}
      className="touch-target mt-1 min-h-11 md:min-h-0 md:h-10 bg-[#a8385f] hover:bg-[#b63b66] text-[#f4f1ea] text-[13px] font-medium rounded-lg border-0 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default"
    >
      {saving
        ? 'Shelving…'
        : offline
          ? 'Unavailable while offline'
          : currentMode === 'upload'
            ? 'Upload and shelve it'
            : 'Add to your shelf'}
    </button>
  );

  const fieldsBody = (
    <>
        {roomy && currentMode === 'isbn' && !scanning && (
          <button
            ref={scanButtonRef}
            type="button"
            onClick={() => setScanning(true)}
            disabled={lookingUp || offline}
            title={offline ? 'Connect to the server to look up barcodes' : undefined}
            className={`${dropArea} flex flex-col items-center gap-2 py-6 px-4 text-[13px] text-[#c9c4ba] disabled:opacity-45 disabled:cursor-default`}
          >
            <Barcode size={28} weight="light" className="text-[#e2729b]" />
            <span>{lookingUp ? 'Looking up ISBN…' : 'Scan the barcode on the back'}</span>
          </button>
        )}

        {currentMode === 'isbn' && (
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
              placeholder="10- or 13-digit ISBN"
              aria-label="ISBN"
              enterKeyHint="search"
              maxLength={20}
              className="flex-1 min-w-0 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] placeholder:text-[#8c8579] focus:outline-none focus:border-[#e2729b]"
            />
            {!roomy && (
              <button
                ref={scanButtonRef}
                type="button"
                onClick={() => setScanning(!scanning)}
                disabled={lookingUp || offline}
                aria-expanded={scanning}
                aria-label="Scan the barcode"
                title={offline ? 'Connect to the server to look up barcodes' : undefined}
                className={`touch-target min-h-11 md:min-h-10 inline-flex items-center gap-1.5 font-mono-editorial text-[11px] px-3 rounded-lg border cursor-pointer disabled:opacity-45 disabled:cursor-default ${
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
              disabled={lookingUp || offline}
              title={offline ? 'Connect to the server to look up ISBNs' : undefined}
              className="touch-target relative min-h-11 md:min-h-10 inline-flex items-center justify-center bg-[#262421] hover:bg-[#312e2a] text-[#f4f1ea] font-mono-editorial text-[11px] px-3.5 rounded-lg border border-[#f4f1ea]/12 cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default"
            >
              <span className={lookingUp ? 'invisible' : ''}>Lookup</span>
              {lookingUp && (
                <span className="absolute inset-0 grid place-items-center" aria-hidden="true">
                  <CircleNotch size={14} className="animate-spin text-[#e2729b]" />
                </span>
              )}
            </button>
          </div>
        )}

        {currentMode === 'upload' && (
          <div className="flex flex-col gap-1.5">
            <div className="relative">
              <label
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (offline) return;
                  const dropped = e.dataTransfer.files[0];
                  if (dropped) setFile(dropped);
                }}
                className={`${dropArea} focus-within:border-[#e2729b] ${
                  roomy ? 'flex flex-col items-center gap-2 py-7 px-4' : 'block p-4'
                } ${file ? 'pr-12' : ''} ${offline ? 'opacity-50 pointer-events-none' : ''}`}
              >
                {roomy && <UploadSimple size={28} weight="light" className="text-[#e2729b]" />}
                <input
                  type="file"
                  accept={BOOK_FILE_TYPES}
                  disabled={offline}
                  onChange={(e) => {
                    const picked = e.target.files?.[0];
                    e.target.value = '';
                    if (picked) setFile(picked);
                  }}
                  className="sr-only"
                />
                <span className={`text-[#c9c4ba] break-all ${roomy ? 'text-[13px]' : 'font-mono-editorial text-[11px]'}`}>
                  {file ? `Selected: ${file.name}` : 'Drop or choose an .epub or .pdf file'}
                </span>
                {file && (
                  <span className="font-mono-editorial text-[10.5px] text-[#968f84]">
                    {sizeLabel(file.size)} · Metadata &amp; cover extracted automatically
                  </span>
                )}
              </label>
              {file && (
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  aria-label="Clear selected file"
                  title="Clear selected file"
                  className="touch-target-sq absolute top-2 right-2 w-11 h-11 md:w-8 md:h-8 grid place-items-center rounded-md bg-[#1e1d1b] hover:bg-[#262421] border border-[#f4f1ea]/15 text-[#968f84] hover:text-[#f4f1ea] cursor-pointer"
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <p className="m-0 font-mono-editorial text-[10.5px] leading-[15px] text-[#8c8579]">
              Title and author are read automatically from EPUB metadata — leave blank to use the file’s own.
            </p>
          </div>
        )}

        {currentMode === 'isbn' && scanning && (
          <BarcodeScanner
            onDetected={handleScanned}
            onClose={() => {
              setScanning(false);
              scanButtonRef.current?.focus();
            }}
          />
        )}

        <div>
          {currentMode === 'manual' && <label htmlFor="add-manual-title" className={labelStyle}>Title</label>}
          <input
            id={currentMode === 'manual' ? 'add-manual-title' : undefined}
            type="text"
            value={title}
            onChange={(e) => {
              manualEdits.current.title = true;
              setTitle(e.target.value);
            }}
            placeholder={
              currentMode === 'upload' && fileMeta?.title
                ? `Title override (${fileMeta.title})`
                : currentMode === 'upload'
                  ? 'Optional title override (read from file by default)'
                  : 'Book title'
            }
            aria-label="Book title"
            maxLength={300}
            required={currentMode !== 'upload'}
            className={fieldInput}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="min-w-0">
            {currentMode === 'manual' && <label htmlFor="add-manual-author" className={labelStyle}>Author</label>}
            <input
              id={currentMode === 'manual' ? 'add-manual-author' : undefined}
              type="text"
              value={author}
              onChange={(e) => {
                manualEdits.current.author = true;
                setAuthor(e.target.value);
              }}
              placeholder={
                currentMode === 'upload' && fileMeta?.author
                  ? `Author override (${fileMeta.author})`
                  : currentMode === 'upload'
                    ? 'Optional author override'
                    : 'Author'
              }
              aria-label="Author"
              maxLength={200}
              className={fieldInput}
            />
          </div>
          <div className="min-w-0">
            {currentMode === 'manual' && (
              <label id="add-manual-shelf-label" htmlFor="add-manual-shelf" className={labelStyle}>
                Shelf
              </label>
            )}
            <FolioSelect
              id={currentMode === 'manual' ? 'add-manual-shelf' : undefined}
              variant="default"
              value={chosenShelfId}
              onChange={(val) => setShelfId(val)}
              ariaLabel={currentMode === 'manual' ? undefined : 'Shelf'}
              ariaLabelledBy={currentMode === 'manual' ? 'add-manual-shelf-label' : undefined}
              placeholder="Choose a shelf…"
              options={shelfOptions}
            />
          </div>
        </div>

        {currentMode === 'manual' && (
          <>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="add-manual-year" className={labelStyle}>Year</label>
                <input
                  id="add-manual-year"
                  type="text"
                  value={year}
                  onChange={(e) => setYear(e.target.value)}
                  placeholder="e.g. 1925"
                  maxLength={12}
                  className={`${fieldInput} font-mono-editorial text-[12px]`}
                />
              </div>
              <div>
                <label htmlFor="add-manual-pages" className={labelStyle}>Pages</label>
                <input
                  id="add-manual-pages"
                  type="number"
                  min={1}
                  max={20000}
                  value={pages}
                  onChange={(e) => setPages(e.target.value)}
                  placeholder="320"
                  className={`${fieldInput} font-mono-editorial text-[12px]`}
                />
              </div>
            </div>

            <div role="radiogroup" aria-label="Spine cloth color">
              <span className={labelStyle}>Spine cloth</span>
              <div className="flex items-center gap-0.5 md:gap-2 flex-wrap pt-0.5">
                {CLOTHS.map(({ name: clothName, cloth }) => {
                  const selected = spineColor.toLowerCase() === cloth[0].toLowerCase();
                  return (
                    <button
                      key={clothName}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={clothName}
                      title={clothName}
                      onClick={() => {
                        setSpineColor(cloth[0]);
                        setSpineDark(cloth[1]);
                      }}
                      className="touch-target-sq w-11 h-11 md:w-7 md:h-7 grid place-items-center bg-transparent border-0 p-0 cursor-pointer rounded-full"
                    >
                      <span
                        className={`w-7 h-7 rounded-full grid place-items-center border-2 transition-transform ${
                          selected
                            ? 'border-[#f4f1ea] scale-110'
                            : 'border-transparent hover:scale-105 opacity-85 hover:opacity-100'
                        }`}
                        style={{ backgroundColor: cloth[0] }}
                      >
                        {selected && <Check size={12} weight="bold" className="text-[#f4f1ea]" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {currentMode !== 'upload' && (
          <textarea
            rows={2}
            value={marginalia}
            onChange={(e) => setMarginalia(e.target.value)}
            placeholder="Optional memory or marginalia note…"
            aria-label="Marginalia note"
            maxLength={4000}
            className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] placeholder:text-[#6f6a62] focus:outline-none focus:border-[#e2729b]"
          />
        )}
    </>
  );

  if (modalFooter) {
    return (
      <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto px-5 sm:px-6 pt-5 pb-5 flex flex-col gap-3.5">
          {tabsBar}
          {fieldsBody}
        </div>
        <div className="shrink-0 px-5 sm:px-6 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] sm:pb-4 border-t border-[#f4f1ea]/10 bg-[#171614]">
          {actionFooter}
        </div>
      </form>
    );
  }

  return (
    <>
      {tabsBar}
      <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
        {fieldsBody}
        {actionFooter}
      </form>
    </>
  );
};
