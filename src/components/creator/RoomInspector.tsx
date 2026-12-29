import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowsClockwise, X } from '@phosphor-icons/react';
import { api } from '../../api';
import { useDialogFocus } from '../../dialog';
import { nowReadingCta } from '../NowReadingPill';
import { FolioSelect } from '../FolioSelect';
import { bindings, clamp, poses, type Placement, type Room } from '../../lib/roomSchema';
import { edition } from '../../lib/roomPacking';
import { moveBook, override, type Rows, type Placed } from '../../lib/roomFlow';
import type { LibraryViewProps } from '../../views/LibraryView';
import type { Book } from '../../types';
import { cloth, Device, Jacket, Spine, useFitType } from './RoomBooks';
import { textures } from './roomTextures';
import type { EditMode } from './useRoom';

export type Library = LibraryViewProps & {
  onUpdateMarginalia: (book: Book, note: string) => Promise<boolean>;
  onAdded: (books: Book[]) => void;
  kindleConfigured: boolean;
};
export type Edit = (change: (draft: Room) => void, mode?: EditMode) => boolean;
export interface Editor {
  item: Placed;
  room: Room;
  rows: Rows;
  edit: Edit;
}

export function RoomDialog({
  title,
  close,
  children,
  inspect = false
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  inspect?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const [grain, setGrain] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    setGrain(textures());
  }, []);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[data-folio-select-listbox]')) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useDialogFocus(ref);
  return createPortal(
    <div
      className="fc-root fc-overlay"
      style={grain}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => {
        if (document.querySelector('[data-folio-select-listbox]') || e.defaultPrevented) return;
        if (e.key === 'Tab') {
          const list = ref.current!.querySelectorAll<HTMLElement>(
            'button:enabled,a[href],input:enabled,textarea:enabled,[tabindex="0"]'
          );
          const first = list[0],
            last = list[list.length - 1];
          if (e.shiftKey && (e.target === first || e.target === ref.current)) {
            e.preventDefault();
            last?.focus();
          }
          if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={'glass dialog' + (inspect ? ' inspect' : '')}
      >
        <button className="btn solo fc-close" aria-label="Close" onClick={close}>
          <X />
        </button>
        {children}
      </div>
    </div>,
    document.body
  );
}

export function BookControls({ item, room, rows, edit }: Editor) {
  const set = (patch: Partial<Placement>) => edit((d) => override(d, item, patch));
  const manual = room.book_overrides.some((p) => p.book_ref === item.book_ref);
  return (
    <>
      <div className="poses">
        {Object.entries(poses).map(([value, label]) => (
          <button
            key={value}
            className={'choice ' + (item.pose === value ? 'active' : '')}
            onClick={() => set({ pose: value as Placement['pose'] })}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="field">Binding</div>
      <FolioSelect
        ariaLabel="Binding style"
        value={item.binding_style ?? ''}
        options={[
          { value: '', label: 'Edition default' },
          ...Object.entries(bindings).map(([value, label]) => ({ value, label }))
        ]}
        onChange={(value) => set({ binding_style: (value || null) as Placement['binding_style'] })}
      />
      <div className="field">Place on</div>
      <FolioSelect
        ariaLabel="Place on"
        value={item.shelf_id ?? ''}
        options={[
          { value: '', label: 'Unshelved' },
          ...room.shelves.map((s) => ({ value: s.id, label: s.name || 'Untitled ledge' }))
        ]}
        onChange={(value) => edit((d) => moveBook(d, rows, item, value || null))}
      />
      <div className="row fill">
        <button className="btn soft" aria-pressed={item.ribbon} onClick={() => set({ ribbon: !item.ribbon })}>
          Ribbon
        </button>
        <button
          className="btn soft"
          disabled={!manual}
          onClick={() =>
            edit((d) => {
              d.book_overrides = d.book_overrides.filter((p) => p.book_ref !== item.book_ref);
            })
          }
        >
          Auto-flow
        </button>
      </div>
    </>
  );
}

function Boards() {
  return (
    <>
      <i className="lining" />
      <i className="rim outer" />
      <i className="rim head" />
      <i className="rim tail" />
    </>
  );
}

export function RoomInspector({ library, close, ...editor }: Editor & { library: Library; close: () => void }) {
  const b = edition(editor.item),
    book = b.book;
  const [rotation, rotate] = useState({ x: 5, y: -25 });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [note, setNote] = useState(book.marginalia);
  const [confirm, setConfirm] = useState(false);
  const showcase = useRef<HTMLDivElement>(null);
  const pull = useRef<Keyframe[]>([]);
  const cta = nowReadingCta(book);
  useFitType(showcase, b.style);
  useLayoutEffect(() => {
    const el = showcase.current!;
    const source = Array.from(document.querySelectorAll<HTMLElement>('.fc-world .volume')).find(
      (s) => s.dataset.id === book.id
    );
    if (!source || matchMedia('(prefers-reduced-motion:reduce)').matches) return;
    const from = source.getBoundingClientRect(),
      to = el.getBoundingClientRect();
    const dx = from.left + from.width / 2 - to.left - to.width / 2,
      dy = from.top + from.height / 2 - to.top - to.height / 2;
    const angle = source.classList.contains('stack') ? -90 : source.classList.contains('lean') ? 9 : 0;
    pull.current = [
      {
        transform: `translate(${dx}px,${dy}px) rotate(${angle}deg) scale(${Math.max(from.width, from.height) / to.height})`,
        opacity: 0.4
      },
      { transform: 'none', opacity: 1 }
    ];
    source.classList.add('chosen');
    const animation = el.animate(pull.current, { duration: 350, easing: 'cubic-bezier(.2,.75,.2,1)' });
    return () => {
      animation.cancel();
      source.classList.remove('chosen');
    };
  }, [book.id]);
  function returnBook() {
    if (!pull.current.length || !showcase.current) return close();
    showcase.current.animate(pull.current, { duration: 215, direction: 'reverse', easing: 'ease-out' }).onfinish =
      close;
  }
  return (
    <RoomDialog title={book.title} close={returnBook} inspect>
      <div className="fc-display">
        <div
          className="fc-showcase"
          ref={showcase}
          tabIndex={0}
          aria-label="Drag to turn book"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ x: e.clientX - rotation.y / 0.8, y: e.clientY + rotation.x / 0.5 });
          }}
          onPointerMove={(e) => {
            if (drag) rotate({ x: clamp((drag.y - e.clientY) * 0.5, -65, 65), y: (e.clientX - drag.x) * 0.8 });
          }}
          onPointerUp={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft')
              rotate({ ...rotation, y: rotation.y + (e.key === 'ArrowRight' ? 45 : -45) });
          }}
        >
          <div
            className={'fc-model' + (drag ? ' direct' : '')}
            style={{
              ...cloth(b, 287),
              transform: `rotateX(${rotation.x}deg) rotateY(${rotation.y}deg) rotateZ(-3deg)`
            }}
          >
            <div className="case-board rear">
              <Boards />
              <Device />
            </div>
            <div className="pages" />
            <div className="side">
              <i className="lining" />
              <Spine b={b} />
            </div>
            <div className="ends top" />
            <div className="ends base" />
            <div className="case-board front">
              <Boards />
              <Jacket b={b} />
              {b.ribbon && (
                <>
                  <i className="ribbon" />
                  <i className="silk-return" />
                </>
              )}
            </div>
          </div>
        </div>
        <div className="turnHint">
          Drag to orbit
          <button className="btn soft" onClick={() => rotate({ x: 5, y: rotation.y + 90 })}>
            <ArrowsClockwise />
            Turn book
          </button>
        </div>
      </div>
      <section>
        <span className="eyebrow">
          {book.reading_status} · {book.reading_progress}%
        </span>
        <h2>{book.title}</h2>
        <p>
          {book.author} · {book.pages} pages
        </p>
        {cta.isPdf ? (
          <a className="btn primary wide" target="_blank" rel="noopener" href={api.fileUrl(book.id, true)}>
            {'Open Reader · ' + cta.label + ' (PDF)'}
          </a>
        ) : (
          <button
            className="btn primary wide"
            onClick={() => {
              close();
              if (cta.kind === 'find') library.onFindBook(book);
              else library.onPreviewBook(book);
            }}
          >
            {cta.kind === 'find' ? 'Find this book' : 'Open Reader · ' + cta.label}
          </button>
        )}
        <div className="row fill">
          <button
            className="btn soft"
            onClick={() => {
              close();
              library.onEditBook(book);
            }}
          >
            Edit Book
          </button>
          <button
            className="btn soft"
            onClick={() => {
              library.onSelectBook(book);
              void library.onQuickUpdateBook(book, { reading_status: 'reading', finished_at: '' });
            }}
          >
            Mark as Reading
          </button>
        </div>
        <BookControls {...editor} />
        <label className="field">
          Marginalia
          <textarea maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <div className="row fill">
          <button
            className="btn soft"
            disabled={note === book.marginalia}
            onClick={() => void library.onUpdateMarginalia(book, note)}
          >
            Save note
          </button>
          <button
            className="btn soft"
            onClick={() => {
              close();
              library.onOpenJournalWith(book);
            }}
          >
            Journal
          </button>
        </div>
        {library.kindleConfigured && book.epub_path && (
          <button
            className="btn soft wide"
            disabled={library.sendingIds?.has(book.id)}
            onClick={() => void library.onSendKindle(book)}
          >
            Send to Kindle
          </button>
        )}
        {confirm ? (
          <>
            <p>Remove this book and its stored file from Folio?</p>
            <div className="row">
              <button
                className="btn danger"
                onClick={async () => {
                  if (await library.onDeleteBook(book)) close();
                }}
              >
                Confirm delete
              </button>
              <button className="btn soft" onClick={() => setConfirm(false)}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <button className="btn danger wide" onClick={() => setConfirm(true)}>
            Delete
          </button>
        )}
      </section>
    </RoomDialog>
  );
}
