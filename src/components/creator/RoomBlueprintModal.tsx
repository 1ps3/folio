import { useMemo, useState } from 'react';
import { api } from '../../api';
import { parsePortable, previewRoom, roomFilename, serializeRoom } from '../../lib/roomExchange';
import { ROOM_LIMIT } from '../../lib/roomValidator.mjs';
import { importCover } from '../../lib/shelfExport';
import { preset } from '../../lib/roomPresets';
import type { Room } from '../../lib/roomSchema';
import type { Book } from '../../types';
import { RoomDialog, type Library } from './RoomInspector';

function LayoutPreview({ room }: { room: Room }) {
  if (!room.shelves.length) return null;
  const left = Math.min(...room.shelves.map((s) => s.x)) - 28;
  const right = Math.max(...room.shelves.map((s) => s.x + s.w)) + 28;
  const top = Math.min(...room.shelves.map((s) => s.y)) - 282;
  const bottom = Math.max(...room.shelves.map((s) => s.y)) + 62;
  return (
    <svg
      aria-label="Incoming layout"
      className="fc-preview"
      style={{ backgroundColor: room.wall.tint }}
      viewBox={[left, top, right - left, bottom - top].join(' ')}
    >
      {room.shelves.map((s) => (
        <g key={s.id}>
          <rect
            x={s.x}
            y={s.y - 254}
            width={s.w}
            height={288}
            fill={s.wood}
            fillOpacity=".55"
            stroke={s.wood}
            strokeWidth="8"
          />
          <rect x={s.x} y={s.y} width={s.w} height={34} fill={s.wood} />
          <path
            d={'M' + s.x + ' ' + s.y + 'h' + s.w}
            stroke={s.light_color}
            strokeWidth="8"
            opacity={s.light === 'off' ? 0 : s.light_power / 100}
          />
        </g>
      ))}
    </svg>
  );
}

export function RoomBlueprintModal({
  room,
  library,
  apply,
  close
}: {
  room: Room;
  library: Library;
  apply: (r: Room | null) => void;
  close: () => void;
}) {
  const [mode, setMode] = useState<Room['mode'] | 'import'>('full_room');
  const [notes, setNotes] = useState(false),
    [raw, setRaw] = useState('');
  const [message, setMessage] = useState(''),
    [working, setWorking] = useState(false),
    [add, setAdd] = useState(false);
  const [reset, setReset] = useState(false);
  const preview = useMemo(() => {
    try {
      if (mode !== 'import') return { text: serializeRoom(room, library.books, mode, notes) };
      if (!raw) return {};
      const file = parsePortable(raw);
      return { file, plan: previewRoom(file, library.books) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : 'Invalid room file' };
    }
  }, [mode, room, library.books, notes, raw]);
  const { text, plan, file } = preview;
  function download() {
    if (!text) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    link.download = roomFilename(room);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  async function install() {
    if (!file || !plan || working) return;
    if (!add || !plan.missing.length) return apply(plan.room);
    const created: Book[] = [];
    setWorking(true);
    try {
      const books = await api.getBooks();
      for (const snapshot of previewRoom(file, books).missing) {
        const { book_ref: _ref, ...meta } = snapshot;
        const copy = await api.createBook({ ...meta, cover_url: importCover(meta.cover_url), shelf_import: true });
        created.push(copy);
      }
      const result = previewRoom(file, [...books, ...created]);
      library.onAdded(created);
      apply(result.room);
    } catch {
      const failed = await Promise.allSettled(created.map((b) => api.deleteBook(b.id)));
      setMessage(
        failed.some((r) => r.status === 'rejected')
          ? 'Some copies could not be removed. Check your catalogue.'
          : 'Import failed. No room changes were made.'
      );
    } finally {
      setWorking(false);
    }
  }
  return (
    <RoomDialog
      title="Portable room"
      close={() => {
        if (!working) close();
      }}
    >
      <section>
        <span className="eyebrow">Folio · Portable room</span>
        <h2>{room.name}</h2>
        <div className="row fill">
          {(['full_room', 'blueprint', 'import'] as const).map((key, i) => (
            <button
              className="btn soft"
              disabled={working}
              key={key}
              aria-pressed={mode === key}
              onClick={() => {
                setMode(key);
                setMessage('');
                setAdd(false);
              }}
            >
              {['Full Room', 'Blank Blueprint', 'Import'][i]}
            </button>
          ))}
        </div>
        {mode === 'import' ? (
          <>
            <p>Choose a .folio-room.json or .folio-shelf.json file, or paste its contents.</p>
            <input
              type="file"
              aria-label="Import file"
              accept=".json,application/json"
              disabled={working}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                try {
                  if (f.size > ROOM_LIMIT) throw new Error('Room exceeds 5 MiB');
                  setRaw(new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()));
                  setMessage('');
                  setAdd(false);
                } catch (e) {
                  setRaw('');
                  setMessage(e instanceof Error ? e.message : 'Cannot read file');
                }
              }}
            />
            <textarea
              className="code"
              aria-label="Paste JSON"
              disabled={working}
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                setMessage('');
                setAdd(false);
              }}
            />
            {file && plan && (
              <>
                <h3>{file.name}</h3>
                <LayoutPreview room={file} />
                <p>
                  {file.shelves.length} shelves · {file.objects.length} objects · {file.strings.length} strings
                </p>
                <p>{file.shelves.map((s) => s.name).join(' · ')}</p>
                <p>
                  {file.books.length} books · {plan.matched} matched · {plan.missing.length} new · {plan.unavailable}{' '}
                  unavailable jackets
                </p>
                <p>Your library will flow into this layout. Existing books and progress stay intact.</p>
                {!!plan.missing.length && (
                  <label>
                    <input
                      type="checkbox"
                      disabled={working}
                      checked={add}
                      onChange={(e) => setAdd(e.target.checked)}
                    />{' '}
                    Add missing books to the catalogue
                  </label>
                )}
                <button className="btn primary wide" disabled={working} onClick={install}>
                  {working ? 'Importing…' : 'Apply room'}
                </button>
              </>
            )}
          </>
        ) : (
          <>
            <p>
              {mode === 'blueprint'
                ? 'Shares furniture, bindings and decor without books or personal placements.'
                : 'Includes book metadata and placements. Private covers, book files and borrower details stay here.'}
            </p>
            {mode === 'full_room' && (
              <label>
                <input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} /> Include
                marginalia
              </label>
            )}
            <textarea readOnly aria-label="Room JSON" className="code" value={text ?? ''} />
            <div className="row fill">
              <button className="btn primary" disabled={!text} onClick={download}>
                Download JSON
              </button>
              <button
                className="btn soft"
                disabled={!text}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(text!);
                    setMessage('Copied');
                  } catch {
                    setMessage('Select the JSON above to copy it.');
                  }
                }}
              >
                Copy JSON
              </button>
            </div>
          </>
        )}
        <p role="status">{preview.error || message}</p>
        <hr />
        <button className="btn wide soft" disabled={working} onClick={() => apply(preset('custom'))}>
          ☽ Midnight Conservatory · Community blueprint
        </button>
        <button className="btn wide danger" disabled={working} onClick={() => (reset ? apply(null) : setReset(true))}>
          {reset ? 'Confirm reset · keep catalogue books' : 'Reset room'}
        </button>
      </section>
    </RoomDialog>
  );
}
