import { useEffect, useRef, useState } from 'react';
import { DownloadSimple, UploadSimple } from '@phosphor-icons/react';
import { api } from '../api';
import { MAX_SHELF_BYTES, importCover, importNewShelf, mergePreview, parseShelf, serializeShelf, shelfFilename } from '../lib/shelfExport';
import type { ShelfDesign, ShelfFile } from '../lib/shelfExport';
import type { ShelfPrefs } from '../shelfPrefs';
import type { Book, Shelf } from '../types';

interface ShelfShareProps {
  shelf?: Shelf;
  design: ShelfDesign;
  books: Book[];
  prefs: ShelfPrefs;
  onUpdate: (patch: Partial<ShelfPrefs>) => void;
  onApply: (patch: ShelfDesign) => void;
  onImported: (shelf: Shelf, additions: Book[]) => void;
  busy: boolean;
  onBusy: (busy: boolean) => void;
}

export function ShelfShare({ shelf, design, books, prefs, onUpdate, onApply, onImported, busy, onBusy }: ShelfShareProps) {
  const [includeNotes, setIncludeNotes] = useState(false);
  const [file, setFile] = useState<ShelfFile>();
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const preview = file && mergePreview(file, books);
  const withoutArt = preview?.fresh.filter(s => !importCover(s.cover_url)).length ?? 0;
  const report = (err: unknown) => setMessage(err instanceof Error ? err.message : 'Unable to read this shelf.');

  useEffect(() => { setIncludeNotes(false); }, [shelf?.id]);

  function download() {
    try {
      const source = shelf ?? { name: 'Library design', room: '' };
      const slots = shelf ? books.filter(b => b.shelf_id === shelf.id) : [];
      const text = serializeShelf(source, design, slots, prefs.placements, includeNotes);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      link.download = shelfFilename(source.name);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      setMessage('');
    } catch (err) { report(err); }
  }

  async function read(chosen: File) {
    onBusy(true);
    setFile(undefined);
    setMessage('');
    try {
      if (!chosen.name.toLowerCase().endsWith('.folio-shelf.json')) throw new Error('Choose a .folio-shelf.json file.');
      if (chosen.size > MAX_SHELF_BYTES) throw new Error('Shelf files must be 5 MiB or smaller.');
      setFile(parseShelf(new TextDecoder('utf-8', { fatal: true }).decode(await chosen.arrayBuffer())));
    } catch (err) { report(err); }
    finally { onBusy(false); }
  }

  async function importBooks(source: ShelfFile) {
    onBusy(true);
    setMessage('');
    try {
      const result = await importNewShelf(api, source, (current, total) => setProgress(`Adding book ${current} of ${total}…`));
      onUpdate({
        designs: { ...prefs.designs, [result.shelf.id]: source.design },
        placements: { ...prefs.placements, ...result.placements }
      });
      onImported(result.shelf, result.added);
      setFile(undefined);
      setMessage(`Created “${result.shelf.name}” with ${result.added.length} new ${result.added.length === 1 ? 'book' : 'books'}.`);
    } catch (err) {
      report(err);
    } finally {
      setProgress('');
      onBusy(false);
    }
  }

  return (
    <div className="studio-stack">
      {!file && <>
        <p>{shelf
          ? 'Share the design and all books on this shelf. Files, cached artwork, loans and reading history stay private.'
          : 'Export the library design alone, or choose a shelf above to include its books.'}</p>
        {shelf && <label className="studio-check">
          <input type="checkbox" checked={includeNotes} onChange={e => setIncludeNotes(e.target.checked)} />
          Include my marginalia
        </label>}
        <button className="studio-button primary" type="button" onClick={download} disabled={busy}>
          <DownloadSimple size={16} /> Export Shelf
        </button>
        <button className="studio-button" type="button" onClick={() => input.current?.click()} disabled={busy}>
          <UploadSimple size={16} /> Import Shelf
        </button>
        <input hidden ref={input} type="file" accept=".folio-shelf.json,.json,application/json"
          onChange={e => {
            const selected = e.target.files?.[0];
            e.target.value = '';
            if (selected) void read(selected);
          }} />
        <p>.folio-shelf.json · Up to 5 MiB and 2,000 books</p>
      </>}
      {file && preview && <>
        <div className="studio-heading">Merge Preview</div>
        <div>
          <h4 className="font-serif-editorial text-xl text-[#f4f1ea] break-words">{file.name}</h4>
          <p className="capitalize">{file.design.finish} · {file.design.lighting.replaceAll('_', ' ')} · {file.design.stickers.length} stickers</p>
          <p className="break-words">{file.design.engraving?.text ? `“${file.design.engraving.text}”` : 'No engraving'}</p>
        </div>
        <p>{file.slots.length} books · {preview.matched} matches or repeats · {preview.fresh.length} new</p>
        <p>Matches stay on their current shelves. Only new books will be added.</p>
        {withoutArt > 0 && (
          <p>{withoutArt} new {withoutArt === 1 ? 'book' : 'books'} will use cloth covers. Only bundled and approved catalog artwork is loaded.</p>
        )}
        <p>Apply the design to {shelf?.name || 'your library default'} or create a new shelf.</p>
        <button type="button" className="studio-button" disabled={busy} onClick={() => {
          onApply(file.design);
          setFile(undefined);
          setMessage('Design applied. Your books are unchanged.');
        }}>Apply Design Only (keep my books)</button>
        <button type="button" className="studio-button primary" disabled={busy} onClick={() => void importBooks(file)}>
          {progress || 'Import as New Shelf (design + books)'}
        </button>
        <button type="button" className="studio-button" disabled={busy} onClick={() => {
          setFile(undefined);
          setMessage('');
        }}>Cancel</button>
      </>}
      {message && <p role="status" className="text-[#e9a8c0] break-words">{message}</p>}
    </div>
  );
}
