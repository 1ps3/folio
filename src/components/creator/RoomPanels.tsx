import { useEffect, useRef, useState, type Ref } from 'react';
import { X } from '@phosphor-icons/react';
import { FolioSelect } from '../FolioSelect';
import { isOnKindle } from '../../format';
import { searchBooks, tagsOf } from '../../libraryList';
import { resizeShelf } from '../../lib/roomJoinery';
import { presets } from '../../lib/roomPresets';
import {
  clip,
  decor,
  finishes,
  lights,
  props,
  sources,
  stickers,
  walls,
  woods,
  type Cord,
  type Decor,
  type Furniture,
  type Piece,
  type Room,
  type RoomShelf,
  type Selection
} from '../../lib/roomSchema';
import type { Placed, Rows } from '../../lib/roomFlow';
import { BookControls, type Edit, type Library } from './RoomInspector';
import { DecorArt } from './RoomProps';
import type { EditMode } from './useRoom';

export const tabs = {
  build: 'Build',
  lights: 'Lights',
  finish: 'Engrave & Finish',
  props: 'Props & Stickers',
  search: 'Find a book',
  inspect: 'Inspector'
};
export type Panel = keyof typeof tabs;
const titleCase = (key: string) => key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const colors = ['#ffcd88', '#e2729b', '#9ec5fe', '#6ee7b7', '#ffb347', '#c4b5fd'];

function Choice<K extends string>({
  label,
  options,
  value,
  change,
  swatch = false
}: {
  label: string;
  options: Record<K, string>;
  value: K;
  change: (value: K) => void;
  swatch?: boolean;
}) {
  return (
    <>
      <div className="field">{label}</div>
      <FolioSelect
        ariaLabel={label}
        value={value}
        onChange={(v) => change(v as K)}
        options={(Object.keys(options) as K[]).map((key) => ({
          value: key,
          label: swatch ? titleCase(key) : options[key],
          dot: swatch ? options[key] : undefined
        }))}
      />
    </>
  );
}
function Slider({
  label,
  min,
  max,
  value,
  change,
  step = 1
}: {
  label: string;
  min: number;
  max: number;
  value: number;
  change: (v: number, mode?: EditMode) => void;
  step?: number;
}) {
  const dragging = useRef(false);
  const changed = useRef(false);
  const latest = useRef(value);
  latest.current = value;
  const changeRef = useRef(change);
  changeRef.current = change;
  const endDragRef = useRef<() => void>(() => {});
  const onWindowEndRef = useRef(() => endDragRef.current());
  const finish = () => {
    if (!dragging.current) return;
    dragging.current = false;
    window.removeEventListener('pointerup', onWindowEndRef.current);
    window.removeEventListener('pointercancel', onWindowEndRef.current);
    if (changed.current) {
      changed.current = false;
      changeRef.current(latest.current, 'end');
    }
  };
  endDragRef.current = finish;
  useEffect(() => () => endDragRef.current(), []);
  return (
    <label className="field">
      <span className="row">
        {label}
        <output>{Math.round(value * 100) / 100}</output>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onPointerDown={() => {
          dragging.current = true;
          changed.current = false;
          window.addEventListener('pointerup', onWindowEndRef.current);
          window.addEventListener('pointercancel', onWindowEndRef.current);
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        onBlur={finish}
        onChange={(e) => {
          const next = +e.target.value;
          latest.current = next;
          if (dragging.current) {
            changed.current = true;
            change(next, 'preview');
          } else {
            change(next, 'commit');
          }
        }}
      />
    </label>
  );
}
function Illumination({
  color,
  power,
  update
}: {
  color: string;
  power: number;
  update: (color: string, power: number, mode?: EditMode) => void;
}) {
  return (
    <>
      <div className="swatches">
        {colors.map((c) => (
          <button
            key={c}
            aria-label={'Light ' + c}
            className={'swatch ' + (c === color ? 'active' : '')}
            style={{ backgroundColor: c }}
            onClick={() => update(c, power)}
          />
        ))}
        <input aria-label="Light color" type="color" value={color} onChange={(e) => update(e.target.value, power)} />
      </div>
      <Slider label="Power %" min={0} max={100} value={power} change={(v, mode) => update(color, v, mode)} />
    </>
  );
}

function ShelfFields({
  s,
  library,
  set,
  edit
}: {
  s: RoomShelf;
  library: Library;
  set: (patch: Partial<RoomShelf>, mode?: EditMode) => void;
  edit: Edit;
}) {
  const { kind, value } = s.bind;
  const choices =
    kind === 'shelf_id'
      ? library.shelves.map((t) => ({ value: t.id, label: t.name }))
      : Array.from(new Set(kind === 'room_name' ? library.shelves.map((t) => t.room) : library.books.flatMap(tagsOf)))
          .filter(Boolean)
          .map((v) => ({ value: v, label: v }));
  if (value && !choices.some((c) => c.value === value)) choices.push({ value, label: value });
  return (
    <>
      <Choice
        label="Smart shelf"
        options={sources}
        value={kind}
        change={(k) => set({ bind: { kind: k, value: '' } })}
      />
      {['shelf_id', 'room_name', 'tag'].includes(kind) && (
        <>
          <div className="field">{sources[kind]}</div>
          <FolioSelect
            ariaLabel="Binding value"
            value={value}
            onChange={(v) => set({ bind: { kind, value: v } })}
            options={choices}
            placeholder={'Choose ' + sources[kind].toLowerCase()}
          />
          {kind !== 'shelf_id' && (
            <input
              aria-label="Exact match"
              placeholder="Exact match"
              maxLength={80}
              value={value}
              onChange={(e) => set({ bind: { kind, value: e.target.value } })}
            />
          )}
        </>
      )}
      <Choice
        label="Display"
        value={s.kind}
        options={{ shelf: 'Shelf', stack: 'Stack pedestal' }}
        change={(kind) => set({ kind, joinable: kind === 'shelf' })}
      />
      <Slider
        label="Width"
        min={288}
        max={624}
        step={24}
        value={s.w}
        change={(w, mode) =>
          edit((d) => {
            const target = d.shelves.find((t) => t.id === s.id);
            if (target) resizeShelf(d, target, w, 'right');
          }, mode)
        }
      />
      <button className="btn soft wide" onClick={() => set({ joinable: !s.joinable })}>
        {s.joinable ? 'Detach · float separately' : 'Enable cabinet joins'}
      </button>
    </>
  );
}

interface PanelProps {
  panelRef?: Ref<HTMLElement>;
  panel: Panel;
  room: Room;
  library: Library;
  rows: Rows;
  selected: Selection | null;
  shelf?: RoomShelf;
  edit: Edit;
  close: () => void;
  choose: (s: Selection) => void;
  changePreset: (key: Room['preset_id']) => void;
  start: (tool: Furniture | 'pin') => void;
  spawn: (type: Decor) => void;
  remove: () => void;
  inspect: (id: string) => void;
  jump: (item: Placed) => void;
  share: () => void;
  catalogue: () => void;
}

export function RoomPanels({
  panelRef,
  panel,
  room,
  rows,
  selected,
  shelf: s,
  library,
  edit,
  close,
  choose,
  changePreset,
  start,
  spawn,
  remove,
  inspect,
  jump,
  share,
  catalogue
}: PanelProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(library.selectedShelfId === 'kindle' ? 'kindle' : 'all');
  const o = selected?.kind === 'object' ? room.objects.find((t) => t.id === selected.id) : undefined;
  const wire = selected?.kind === 'string' ? room.strings.find((t) => t.id === selected.id) : undefined;
  const placed = new Map([...rows.values()].flat().map((p) => [p.book_ref, p]));
  const item = selected?.kind === 'book' ? placed.get(selected.id) : undefined;
  const set = (patch: Partial<RoomShelf>, mode?: EditMode) =>
    edit((d) => {
      const target = d.shelves.find((t) => t.id === s?.id);
      if (target) Object.assign(target, patch);
    }, mode);
  const setObject = (patch: Partial<Piece>, mode?: EditMode) =>
    edit((d) => {
      const target = d.objects.find((t) => t.id === o?.id);
      if (target) Object.assign(target, patch);
    }, mode);
  const setWire = (patch: Partial<Cord>, mode?: EditMode) =>
    edit((d) => {
      const target = d.strings.find((t) => t.id === wire?.id);
      if (target) Object.assign(target, patch);
    }, mode);
  const target = panel === 'inspect';
  const title = target
    ? o
      ? decor[o.type][0]
      : wire
        ? 'Fairy lights'
        : item?.book.title || s?.name || 'Floating ledge'
    : tabs[panel];
  const list =
    panel === 'search'
      ? searchBooks(library.books, query).filter(
          (b) =>
            filter === 'all' ||
            b.reading_status === filter ||
            (filter === 'kindle' && isOnKindle(b)) ||
            (filter === 'tray' && !placed.get(b.id)?.shelf_id)
        )
      : [];
  return (
    <aside ref={panelRef} className="fc-panel glass pane" aria-label={title}>
      <div className="head">
        <div>
          <span className="eyebrow">{target ? 'Inspector' : 'My library'}</span>
          <h2>{title}</h2>
        </div>
        <button className="btn solo" aria-label="Close panel" onClick={close}>
          <X />
        </button>
      </div>
      {panel === 'search' && (
        <>
          <input
            aria-label="Search library"
            autoFocus
            placeholder="Title, author, ISBN or tag"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Choice
            label="Filter"
            value={filter}
            options={{
              all: 'All books',
              reading: 'Reading',
              unread: 'Unread',
              finished: 'Finished',
              kindle: 'Kindle',
              tray: 'Unshelved'
            }}
            change={setFilter}
          />
          <p>{list.length} results · Select a title to jump to it</p>
          <div className="fc-list">
            {list.map((b) => (
              <button
                key={b.id}
                className="btn wide soft"
                onClick={() => {
                  const p = placed.get(b.id);
                  if (p) jump(p);
                }}
              >
                <i style={{ background: b.spine_color }} />
                <span>
                  {b.title}
                  <small>
                    {b.author} · {b.reading_progress}%
                  </small>
                </span>
              </button>
            ))}
          </div>
          <button className="btn soft wide" onClick={catalogue}>
            Catalogue & Shelf Studio
          </button>
          <button className="btn primary wide" onClick={library.onOpenAddUpload}>
            Add Book
          </button>
          <button className="btn soft wide" onClick={library.onOpenDig}>
            Search Dig Next
          </button>
          <button className="btn soft wide" onClick={library.onOpenAddCsv}>
            Import CSV
          </button>
        </>
      )}
      {panel === 'build' && (
        <>
          <h3>Furniture</h3>
          {(['shelf', 'bay', 'stack'] as const).map((kind, i) => (
            <button className="btn wide soft" key={kind} onClick={() => start(kind)}>
              ＋ {['Floating ledge', 'Two-tier bay', 'Stack pedestal'][i]}
            </button>
          ))}
          <h3>Room presets</h3>
          <div className="grid2">
            {(Object.keys(presets) as Room['preset_id'][]).slice(0, 4).map((key) => (
              <button
                key={key}
                className={'choice preset ' + (key === room.preset_id ? 'active' : '')}
                onClick={() => changePreset(key)}
              >
                <svg viewBox="0 0 60 30">
                  {Array.from({ length: key === 'blank_studio' ? 1 : 6 }, (_, i) => (
                    <rect
                      key={i}
                      x={(i % 3) * 19 + 2}
                      y={Math.floor(i / 3) * 13 + 2 + (key === 'collectors_canvas' ? (i % 3) * 2 : 0)}
                      width={key === 'blank_studio' ? 54 : 17}
                      height={
                        key === 'collectors_canvas' || key === 'blank_studio' || (key === 'study_alcove' && i % 3 === 2)
                          ? 3
                          : 11
                      }
                      stroke="currentColor"
                      fill="#d0a57633"
                    />
                  ))}
                </svg>
                {presets[key]}
              </button>
            ))}
          </div>
          <button className="btn wide soft" onClick={() => changePreset('custom')}>
            ☽ Midnight Conservatory
          </button>
          <button className="btn wide primary" onClick={share}>
            Import or export room
          </button>
          <h3>Unshelved · {rows.get(null)!.length}</h3>
          <div className="tray">
            {rows.get(null)!.map((p) => (
              <button
                key={p.book_ref}
                draggable
                onDragStart={(e) => e.dataTransfer.setData('application/x-folio-copy', p.book_ref)}
                className="btn wide soft"
                onClick={() => choose({ kind: 'book', id: p.book_ref })}
              >
                {p.book.title}
              </button>
            ))}
          </div>
          <button className="btn wide soft" onClick={catalogue}>
            Catalogue & Shelf Studio
          </button>
        </>
      )}
      {panel === 'props' &&
        [props, stickers].map((group, i) => (
          <section key={i}>
            <h3>{i ? 'Stickers & ephemera' : 'Shelf props'}</h3>
            <div className="tiles">
              {(Object.keys(group) as Decor[]).map((type) => (
                <button
                  className="tile"
                  key={type}
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/x-folio-prop', type)}
                  onClick={() => spawn(type)}
                >
                  <span className="sample">
                    <DecorArt type={type} />
                  </span>
                  {decor[type][0]}
                </button>
              ))}
            </div>
          </section>
        ))}
      {panel === 'finish' && (
        <>
          <label className="field">
            Room name
            <input
              key={room.name}
              defaultValue={room.name}
              maxLength={80}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const name = e.target.value.trim();
                if (name && name !== room.name) {
                  if (
                    !edit((d) => {
                      d.name = name;
                    })
                  ) {
                    e.target.value = room.name;
                  }
                } else e.target.value = room.name;
              }}
            />
          </label>
          <Choice
            label="Wall"
            options={walls}
            value={room.wall.finish}
            swatch
            change={(finish) =>
              edit((d) => {
                d.wall = { finish, tint: walls[finish] };
              })
            }
          />
          <label className="field row">
            Wall tint{' '}
            <input
              type="color"
              value={room.wall.tint}
              onChange={(e) =>
                edit((d) => {
                  d.wall.tint = e.target.value;
                })
              }
            />
          </label>
        </>
      )}
      {(panel === 'lights' || panel === 'finish') && s && (
        <>
          <div className="field">Shelf</div>
          <FolioSelect
            ariaLabel="Shelf"
            options={room.shelves.map((t) => ({ value: t.id, label: t.name || 'Untitled ledge' }))}
            value={s.id}
            onChange={(id) => choose({ kind: 'shelf', id })}
          />
        </>
      )}
      {target && item && (
        <>
          <BookControls item={item} room={room} rows={rows} edit={edit} />
          <button className="btn wide primary" onClick={() => inspect(item.book_ref)}>
            Inspect in 3D
          </button>
        </>
      )}
      {target && o && (
        <>
          {['badge', 'extra_plate', 'note'].includes(o.type) && (
            <label className="field">
              Text
              <textarea value={o.text} maxLength={250} onChange={(e) => setObject({ text: e.target.value })} />
            </label>
          )}
          {o.type === 'badge' && (
            <Choice
              label="Style"
              options={{ parchment: 'Parchment', espresso: 'Espresso' }}
              value={o.variant ?? 'parchment'}
              change={(variant) => setObject({ variant })}
            />
          )}
          {o.type === 'note' && (
            <label className="field">
              Attribution
              <input maxLength={55} value={o.by} onChange={(e) => setObject({ by: e.target.value })} />
            </label>
          )}
          <Slider
            label="Rotation"
            value={o.angle}
            min={-180}
            max={180}
            change={(angle, mode) => setObject({ angle }, mode)}
          />
          <Slider
            label="Scale"
            value={o.scale}
            min={0.4}
            max={1.75}
            step={0.01}
            change={(scale, mode) => setObject({ scale }, mode)}
          />
        </>
      )}
      {s && (panel === 'finish' || (target && selected?.kind === 'shelf')) && (
        <>
          <label className="field">
            Engraving
            <input value={s.name} maxLength={44} onChange={(e) => set({ name: clip(e.target.value, 44) })} />
          </label>
          <Choice label="Finish" value={s.finish} options={finishes} change={(finish) => set({ finish })} />
          <Choice
            label="Material"
            value={s.material}
            options={woods}
            swatch
            change={(material) => set({ material, wood: woods[material] })}
          />
          <label className="field row">
            Wood color{' '}
            <input type="color" value={s.wood} onChange={(e) => set({ wood: e.target.value, material: 'custom' })} />
          </label>
          {target && <ShelfFields s={s} set={set} library={library} edit={edit} />}
        </>
      )}
      {s && (panel === 'lights' || (target && selected?.kind === 'shelf')) && (
        <>
          <Choice label="Lighting" value={s.light} options={lights} change={(light) => set({ light })} />
          <Illumination
            color={s.light_color}
            power={s.light_power}
            update={(light_color, light_power, mode) => set({ light_color, light_power }, mode)}
          />
        </>
      )}
      {panel === 'lights' && (
        <>
          <button className="btn wide primary" onClick={() => start('pin')}>
            Pin fairy lights
          </button>
          {room.strings.map((c, i) => (
            <button className="btn wide soft" key={c.id} onClick={() => choose({ kind: 'string', id: c.id })}>
              Edit cord {i + 1}
            </button>
          ))}
        </>
      )}
      {target && wire && (
        <>
          <Illumination
            color={wire.color}
            power={wire.power}
            update={(color, power, mode) => setWire({ color, power }, mode)}
          />
          <Slider label="Sag" min={5} max={220} value={wire.sag} change={(sag, mode) => setWire({ sag }, mode)} />
        </>
      )}
      {target && selected && (
        <button className="btn danger wide" onClick={remove}>
          {item ? 'Move to Unshelved' : 'Remove ' + selected.kind}
        </button>
      )}
    </aside>
  );
}
