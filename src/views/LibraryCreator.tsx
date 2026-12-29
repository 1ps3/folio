import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowArcLeft,
  ArrowArcRight,
  Books,
  CornersOut,
  Crosshair,
  Lamp,
  MagnifyingGlass,
  PaintBrush,
  PencilSimple,
  Plus,
  ShareNetwork,
  Sparkle
} from '@phosphor-icons/react';
import { LibraryView } from './LibraryView';
import { RoomCanvas, type CameraActions } from '../components/creator/RoomCanvas';
import { RoomPanels, tabs, type Panel } from '../components/creator/RoomPanels';
import { RoomInspector, type Library } from '../components/creator/RoomInspector';
import { RoomBlueprintModal } from '../components/creator/RoomBlueprintModal';
import { textures } from '../components/creator/roomTextures';
import { useRoom } from '../components/creator/useRoom';
import { flowBooks, moveBook, removeShelf, type Placed } from '../lib/roomFlow';
import { align, free, grid, snapShelf } from '../lib/roomJoinery';
import { newPiece, newShelf, preset } from '../lib/roomPresets';
import {
  coord,
  decor,
  props,
  uid,
  type Decor,
  type Furniture,
  type Pin,
  type Point,
  type Room,
  type RoomShelf,
  type Selection
} from '../lib/roomSchema';
import '../styles/libraryCreator.css';

const tools = { build: Books, lights: Lamp, finish: PaintBrush, props: Sparkle };
export default function LibraryCreator(library: Library) {
  const { books, shelves, activeBook, selectedShelfId } = library;
  const { room, ready, commit, rewind, undo, redo, status, error, setError, retry } = useRoom(books, shelves);
  const rows = useMemo(() => flowBooks(room, books, activeBook?.id), [room, books, activeBook]);
  const placements = useMemo(() => new Map([...rows.values()].flat().map((b) => [b.book_ref, b])), [rows]);
  const [editing, setEditing] = useState(false),
    [snap, setSnap] = useState(true),
    [auto, setAuto] = useState(true);
  const [selected, select] = useState<Selection | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [tool, setTool] = useState<Furniture | 'pin' | null>(null),
    [pin, setPin] = useState<Pin | null>(null);
  const [inspected, inspect] = useState<string | null>(null);
  const [share, setShare] = useState(false),
    [catalogue, setCatalogue] = useState(false);
  const [grain, setGrain] = useState<Record<string, string>>({});
  const camera = useRef<CameraActions>(null);
  const lastShelf = useRef<string | null>(null);
  const item = inspected ? placements.get(inspected) : null;
  const current = activeBook && placements.get(activeBook.id);
  const shelf =
    room.shelves.find((s) => s.id === (selected?.kind === 'shelf' ? selected.id : lastShelf.current)) ??
    room.shelves.find((s) => s.id === current?.shelf_id) ??
    room.shelves[0];
  useEffect(() => {
    setGrain(textures());
  }, []);
  useEffect(() => {
    if (!ready) return;
    if (selectedShelfId === 'kindle') {
      setPanel('search');
      return;
    }
    const match =
      room.shelves.find((s) => rows.get(s.id)?.some((b) => b.book.shelf_id === selectedShelfId)) ??
      room.shelves.find((s) => s.bind.kind === 'shelf_id' && s.bind.value === selectedShelfId);
    if (match) {
      lastShelf.current = match.id;
      camera.current?.focus(match);
    } else if (selectedShelfId === 'all' && window.innerWidth >= 768) camera.current?.overview();
  }, [selectedShelfId, ready]);

  function clear() {
    select(null);
    setPanel(null);
    setTool(null);
    setPin(null);
    camera.current?.cancel();
    setError('');
  }
  function toggle() {
    clear();
    setEditing(!editing);
  }
  function openPanel(next: Panel) {
    setTool(null);
    setPin(null);
    setPanel(panel === next ? null : next);
  }
  function choose(s: Selection | null, moved?: RoomShelf) {
    if (!s) return clear();
    if (s.kind === 'shelf') lastShelf.current = s.id;
    if (s.kind === 'book') lastShelf.current = placements.get(s.id)?.shelf_id ?? lastShelf.current;
    if (s.kind === 'object') lastShelf.current = room.objects.find((o) => o.id === s.id)?.shelf_id ?? lastShelf.current;
    if (!editing) {
      if (s.kind === 'book') inspect(s.id);
      if (s.kind === 'shelf') camera.current?.focus(room.shelves.find((t) => t.id === s.id)!);
      return;
    }
    select(s);
    if (s.kind === 'shelf' && (panel === 'lights' || panel === 'finish')) return;
    setPanel('inspect');
    if (s.kind === 'shelf') {
      const target = moved ?? room.shelves.find((t) => t.id === s.id);
      if (target) requestAnimationFrame(() => camera.current?.focus(target));
    }
  }
  function jump(p: Placed) {
    const s = room.shelves.find((t) => t.id === p.shelf_id);
    if (!s) {
      inspect(p.book_ref);
      return;
    }
    lastShelf.current = s.id;
    select({ kind: 'book', id: p.book_ref });
    setPanel(editing ? 'inspect' : null);
    requestAnimationFrame(() => camera.current?.focus(s));
  }
  function focusActive() {
    if (current) jump(current);
    else camera.current?.overview();
  }
  function remove() {
    if (!editing || !selected) return;
    const { kind, id } = selected;
    clear();
    commit((d) => {
      if (kind === 'shelf') {
        const s = d.shelves.find((t) => t.id === id);
        if (s) removeShelf(d, rows, s);
      }
      if (kind === 'object') d.objects = d.objects.filter((t) => t.id !== id);
      if (kind === 'string') d.strings = d.strings.filter((t) => t.id !== id);
      if (kind === 'book' && placements.has(id)) moveBook(d, rows, placements.get(id)!, null);
    });
  }
  function apply(value: Room | null) {
    clear();
    setShare(false);
    commit(value);
    requestAnimationFrame(() => camera.current?.overview());
  }
  function spawn(type: Decor, at?: Point) {
    if (at) {
      const prop = type in props;
      const near = room.shelves.find((t) => at.x >= t.x && at.x <= t.x + t.w && at.y >= t.y - 254 && at.y <= t.y + 34);
      const x = coord(at.x - (near?.x ?? 0));
      const y = coord(at.y - (near?.y ?? 0));
      const o = newPiece(
        uid(),
        type,
        near?.id ?? null,
        x,
        near && prop ? 0 : near && snap && Math.abs(y - 17) < 23 ? 17 : y
      );
      commit((d) => {
        d.objects.push(o);
      });
      choose({ kind: 'object', id: o.id });
      return;
    }
    const center = camera.current!.center();
    const width = decor[type][1] ?? 140;
    let x = coord(center.x),
      y = coord(center.y);
    if (shelf) {
      y = type in props ? 0 : type === 'extra_plate' ? 17 : -141;
      x = shelf.w / 2;
      const others = room.objects.filter((o) => o.shelf_id === shelf.id && Math.abs(o.y - y) < 75);
      for (let i = shelf.w - 30 - width / 2; i > width / 2; i -= 12) {
        if (others.every((o) => Math.abs(i - o.x) > width / 2 + ((decor[o.type][1] ?? 140) * o.scale) / 2)) {
          x = i;
          break;
        }
      }
    }
    const o = newPiece(uid(), type, shelf?.id ?? null, x, y);
    commit((d) => {
      d.objects.push(o);
    });
    choose({ kind: 'object', id: o.id });
    if (shelf) requestAnimationFrame(() => camera.current?.focus(shelf));
  }
  function place(p: Point, exact = false) {
    if (!tool) return;
    const a = snap ? align(room, p, 1) : p;
    if (tool === 'pin') {
      const near = room.shelves.find(
        (s) => p.x >= s.x - 12 && p.x <= s.x + s.w + 12 && p.y >= s.y - 270 && p.y <= s.y + 40
      );
      const end = { shelf_id: near?.id ?? null, x: coord(a.x - (near?.x ?? 0)), y: coord(a.y - (near?.y ?? 0)) };
      if (!pin) {
        setPin(end);
        return;
      }
      const id = uid();
      commit((d) => {
        d.strings.push({ id, a: pin, b: end, color: '#ffcd88', power: 82, sag: 55 });
      });
      setTool(null);
      setPin(null);
      choose({ kind: 'string', id });
      return;
    }
    const stack = tool === 'stack',
      count = tool === 'bay' ? 2 : 1,
      w = stack ? 384 : 456;
    const at = (v: number) => coord(snap ? grid(v) : v);
    const x = exact ? p.x : at(p.x - w / 2),
      y = exact ? p.y : at(p.y + 105);
    if (!free(room.shelves, { x, y }, w, count)) {
      setError('Choose an open part of the wall.');
      return;
    }
    const s = newShelf(uid(), stack ? 'Bedside Stack' : 'New ledge', x, y, stack);
    s.joinable = !stack && (auto || count === 2);
    commit((d) => {
      d.shelves.push(s);
      if (count === 2) d.shelves.push(newShelf(uid(), 'Lower tier', x, y + 288));
    });
    setTool(null);
    choose({ kind: 'shelf', id: s.id });
    requestAnimationFrame(() => camera.current?.focus(s));
  }
  function begin(kind: NonNullable<typeof tool>) {
    clear();
    setTool(kind);
    if (kind !== 'pin') camera.current?.placement();
  }
  function step(redo = false) {
    clear();
    rewind(redo);
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        !ready ||
        catalogue ||
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        (e.target instanceof Element &&
          e.target.closest('input,textarea,[contenteditable]:not([contenteditable=false])')) ||
        Array.from(document.querySelectorAll('[role="dialog"],[aria-modal="true"],[data-folio-select-listbox]')).some(
          (el) => el.getClientRects().length > 0
        )
      )
        return;
      const k = e.key.toLowerCase();
      if (e.ctrlKey || e.metaKey) {
        if (k === 'z' && editing) {
          e.preventDefault();
          step(e.shiftKey);
        }
        return;
      }
      if (k === 'e' && !e.repeat) toggle();
      else if (k === 'f') focusActive();
      else if (k === '0') camera.current?.overview();
      else if (k === '+' || k === '=') camera.current?.zoom(1.25);
      else if (k === '-') camera.current?.zoom(0.8);
      else if (k === 'escape') clear();
      else if (editing && (k === 'delete' || k === 'backspace')) remove();
      else if (editing && selected && k.startsWith('arrow')) {
        const dx = (Number(k === 'arrowright') - Number(k === 'arrowleft')) * 24;
        const dy = (Number(k === 'arrowdown') - Number(k === 'arrowup')) * 24;
        commit((d) => {
          const s = d.shelves.find((t) => t.id === selected.id);
          const o = d.objects.find((t) => t.id === selected.id);
          if (selected.kind === 'shelf' && s)
            Object.assign(s, snapShelf(d, s, { x: s.x + dx, y: s.y + dy }, 1, snap, auto).next);
          if (selected.kind === 'object' && o) {
            o.x = coord(o.x + dx);
            o.y = coord(o.y + dy);
          }
        });
      } else return;
      e.preventDefault();
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  if (catalogue)
    return (
      <div className="fc-catalogue">
        <button className="fc-return" onClick={() => setCatalogue(false)}>
          ← Return to room
        </button>
        <LibraryView {...library} />
      </div>
    );
  if (!ready) return <p className="fc-opening">{status}</p>;
  return (
    <div
      className={`fc-root fc-canvas ${editing ? 'editing' : ''} ${panel ? 'has-panel' : ''} ${tool ? 'pinning' : ''}`}
      style={grain}
    >
      <RoomCanvas
        ref={camera}
        room={room}
        rows={rows}
        active={activeBook?.id}
        selected={selected}
        editing={editing}
        snap={snap}
        auto={auto}
        panel={!!panel}
        tool={tool}
        pin={pin}
        choose={choose}
        commit={commit}
        place={place}
        spawn={spawn}
      />
      <div className="fc-heading">
        <div>
          <h1>{room.name}</h1>
          <button className="fc-sync" disabled={!status.includes('Retry')} onClick={retry}>
            {books.length} books · {rows.get(null)?.length} unshelved · {status}
          </button>
        </div>
        <button
          className="btn solo glass"
          title="Search and filter"
          aria-label="Search and filter"
          onClick={() => openPanel('search')}
        >
          <MagnifyingGlass />
        </button>
        <button
          className="btn solo glass"
          title="Import or export room"
          aria-label="Import or export room"
          onClick={() => setShare(true)}
        >
          <ShareNetwork />
        </button>
      </div>
      {editing && (
        <div className="bar glass fc-tools">
          <button aria-label="Undo" className="btn solo" disabled={!undo} onClick={() => step()}>
            <ArrowArcLeft />
          </button>
          <button aria-label="Redo" className="btn solo" disabled={!redo} onClick={() => step(true)}>
            <ArrowArcRight />
          </button>
          <i className="divider" />
          <button className="btn" aria-pressed={snap} onClick={() => setSnap(!snap)}>
            Snap
          </button>
          <button className="btn" aria-pressed={auto} onClick={() => setAuto(!auto)}>
            Auto-Join Wall
          </button>
          <button className="btn primary" onClick={toggle}>
            Done
          </button>
        </div>
      )}
      {(!books.length || (!room.shelves.length && !room.objects.length)) && !editing && !panel && (
        <div className="fc-empty glass">
          <h2>{books.length ? 'A blank wall' : 'Your first shelf'}</h2>
          <p>
            {books.length ? 'Edit your room to add a ledge.' : 'Add a book or explore the directories to get started.'}
          </p>
          <div className="row">
            <button className="btn soft" onClick={library.onOpenDig}>
              Dig Next
            </button>
            <button className="btn primary" onClick={library.onOpenAddUpload}>
              Add Book
            </button>
          </div>
        </div>
      )}
      <div className="bar glass fc-dock">
        {editing ? (
          (Object.keys(tools) as (keyof typeof tools)[]).map((key) => {
            const Icon = tools[key];
            return (
              <button
                key={key}
                className="btn"
                aria-label={tabs[key]}
                aria-pressed={panel === key}
                onClick={() => openPanel(key)}
              >
                <Icon />
                <span>{tabs[key]}</span>
                <small>{key === 'finish' ? 'Finish' : key === 'props' ? 'Props' : tabs[key]}</small>
              </button>
            );
          })
        ) : (
          <button className="btn" onClick={focusActive}>
            <Crosshair />
            Focus Active
          </button>
        )}
        <button className="btn" onClick={() => camera.current?.overview()}>
          <CornersOut />
          Overview
        </button>
        {!editing && (
          <>
            <button className="btn" onClick={library.onOpenAddUpload}>
              <Plus />
              Add Book
            </button>
            <button className="btn primary" onClick={toggle}>
              <PencilSimple />
              Edit Room
            </button>
          </>
        )}
      </div>
      {panel && (
        <RoomPanels
          key={panel + (selected?.id ?? '') + selectedShelfId}
          panel={panel}
          room={room}
          rows={rows}
          selected={selected}
          shelf={shelf}
          library={library}
          edit={commit}
          close={clear}
          choose={choose}
          remove={remove}
          inspect={inspect}
          jump={jump}
          start={begin}
          spawn={spawn}
          share={() => setShare(true)}
          catalogue={() => setCatalogue(true)}
          changePreset={(key) => apply(preset(key, books, shelves))}
        />
      )}
      {(error || tool) && (
        <div className="fc-instruction glass" role="status">
          {error ||
            (tool === 'pin'
              ? pin
                ? 'Tap the second pin'
                : 'Tap the first pin'
              : 'Tap a glowing slot or an open space')}
          <button className="btn soft" onClick={clear}>
            Cancel
          </button>
        </div>
      )}
      {item && (
        <RoomInspector
          key={item.book_ref}
          room={room}
          item={item}
          rows={rows}
          edit={commit}
          library={library}
          close={() => inspect(null)}
        />
      )}
      {share && <RoomBlueprintModal room={room} library={library} apply={apply} close={() => setShare(false)} />}
    </div>
  );
}
