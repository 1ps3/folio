import React, { useState } from 'react';
import { Barcode, UploadSimple, X } from '@phosphor-icons/react';
import { api } from '../api';
import type { Book, Shelf } from '../types';

interface AddBookModalProps {
  open: boolean;
  shelves: Shelf[];
  onClose: () => void;
  onCreated: (book: Book) => void;
  onNotify: (msg: string) => void;
}

export const AddBookModal: React.FC<AddBookModalProps> = ({
  open,
  shelves,
  onClose,
  onCreated,
  onNotify
}) => {
  const [tab, setTab] = useState<'isbn' | 'upload'>('isbn');
  const [isbn, setIsbn] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [year, setYear] = useState('');
  const [pages, setPages] = useState('320');
  const [coverUrl, setCoverUrl] = useState('');
  const [shelfId, setShelfId] = useState(shelves[0]?.id || '');
  const [marginalia, setMarginalia] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const handleLookupIsbn = async () => {
    if (!isbn.trim()) return;
    setLookingUp(true);
    try {
      const info = await api.lookupIsbn(isbn.trim());
      setTitle(info.title);
      setAuthor(info.author);
      setYear(info.year);
      setPages(String(info.pages));
      setCoverUrl(info.coverUrl);
      onNotify(`Found “${info.title}” via OpenLibrary`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'ISBN not found');
    } finally {
      setLookingUp(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      let created: Book;
      if (tab === 'upload' && file) {
        const fd = new FormData();
        fd.append('file', file);
        if (title) fd.append('title', title);
        if (author) fd.append('author', author);
        if (shelfId) fd.append('shelf_id', shelfId);
        created = await api.uploadBook(fd);
      } else {
        created = await api.createBook({
          title,
          author,
          year,
          isbn,
          pages: Number(pages) || 320,
          cover_url: coverUrl || '/covers/gatsby.jpg',
          shelf_id: shelfId || shelves[0]?.id || null,
          marginalia,
          source_name: isbn ? 'ISBN Physical Shelf' : 'Personal Library'
        });
      }
      onCreated(created);
      setTitle('');
      setAuthor('');
      setIsbn('');
      setMarginalia('');
      setFile(null);
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not add book');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="w-full sm:max-w-[460px] bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl p-5 shadow-2xl">
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <h3 className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
            Add to your shelf
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="bg-transparent border-0 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer p-1"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex gap-2 mb-4">
          <button
            type="button"
            onClick={() => setTab('isbn')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[10px] uppercase border cursor-pointer ${
              tab === 'isbn'
                ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
            }`}
          >
            <Barcode size={14} /> ISBN / Physical
          </button>
          <button
            type="button"
            onClick={() => setTab('upload')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg font-mono-editorial text-[10px] uppercase border cursor-pointer ${
              tab === 'upload'
                ? 'bg-[#e2729b]/15 border-[#e2729b] text-[#f4f1ea]'
                : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#8f887d]'
            }`}
          >
            <UploadSimple size={14} /> Upload EPUB
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          {tab === 'isbn' ? (
            <div className="flex gap-2">
              <input
                type="text"
                value={isbn}
                onChange={(e) => setIsbn(e.target.value)}
                placeholder="13-digit ISBN (e.g. 9780140449266)"
                className="flex-1 bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-mono-editorial text-[12px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
              />
              <button
                type="button"
                onClick={handleLookupIsbn}
                disabled={lookingUp}
                className="bg-[#262421] hover:bg-[#312e2a] text-[#f4f1ea] font-mono-editorial text-[10px] px-3 rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
              >
                {lookingUp ? '…' : 'Lookup'}
              </button>
            </div>
          ) : (
            <label className="block border border-dashed border-[#f4f1ea]/20 hover:border-[#e2729b] rounded-lg p-4 text-center cursor-pointer bg-[#12110f]">
              <input
                type="file"
                accept=".epub,.pdf"
                onChange={(e) => setFile(e.target.files?.[0] || null)}
                className="hidden"
              />
              <span className="font-mono-editorial text-[11px] text-[#c9c4ba]">
                {file ? `Selected: ${file.name}` : 'Tap to choose an .epub or .pdf file'}
              </span>
            </label>
          )}

          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Book title"
            required={tab === 'isbn'}
            className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[13px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
          />

          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              placeholder="Author"
              className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 text-[12.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
            <select
              value={shelfId || shelves[0]?.id || ''}
              onChange={(e) => setShelfId(e.target.value)}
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
              className="bg-[#12110f] border border-[#f4f1ea]/15 rounded-lg px-3 py-2 font-serif-editorial italic text-[13.5px] text-[#f4f1ea] focus:outline-none focus:border-[#e2729b]"
            />
          )}

          <button
            type="submit"
            disabled={saving}
            className="mt-1 bg-[#a8385f] hover:bg-[#be436e] text-[#f4f1ea] text-[13px] font-medium py-2.5 rounded-lg border-0 cursor-pointer"
          >
            {saving ? 'Shelving…' : tab === 'upload' ? 'Upload & Shelve EPUB' : 'Add to Virtual Shelf'}
          </button>
        </form>
      </div>
    </div>
  );
};
