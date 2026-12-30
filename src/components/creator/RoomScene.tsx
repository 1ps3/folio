import { Fragment, memo, useMemo, useRef } from 'react';
import type { Rows } from '../../lib/roomFlow';
import { cabinetGroups, joinery, position } from '../../lib/roomJoinery';
import { edition, packShelf } from '../../lib/roomPacking';
import type { Room, Selection } from '../../lib/roomSchema';
import { StackMaterials, useFitType, vars, Volume } from './RoomBooks';
import { Festoon, RoomPiece } from './RoomProps';

interface SceneProps {
  room: Room;
  rows: Rows;
  active?: string;
  selected: Selection | null;
  editing: boolean;
}

export const RoomScene = memo(function RoomScene({ room, rows, active, selected, editing }: SceneProps) {
  const root = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => cabinetGroups(room.shelves), [room.shelves]);
  const joined = new Set(groups.flat().map((s) => s.id));
  const is = (kind: Selection['kind'], id: string) => selected?.kind === kind && selected.id === id;
  const focus = room.shelves.find((s) => is('shelf', s.id));
  useFitType(root, rows);
  return (
    <div ref={root}>
      <StackMaterials />
      {room.shelves.map((s) => {
        const join = joined.has(s.id),
          top = s.y - 254;
        const books = rows.get(s.id)?.map(edition) ?? [];
        const slots = packShelf(s, books, room.objects, join);
        return (
          <Fragment key={s.id}>
            <section
              className={`shelf ${join ? 'joined' : 'floating'} ${is('shelf', s.id) ? 'selected' : ''}`}
              data-kind="shelf"
              data-id={s.id}
              data-light={s.light}
              data-shelf={s.name}
              style={vars({
                left: s.x,
                top,
                width: s.w,
                '--light': s.light_color,
                '--power': s.light_power / 100,
                '--wood': s.wood
              })}
            >
              {join && <div className="back" />}
              <div className="light wash" />
              {s.light === 'led' && <i className="led" />}
              {s.light === 'spot' && [18, 50, 82].map((x) => <i key={x} className="lamp" style={{ left: x + '%' }} />)}
              <div className="ledge" />
              <button className="fascia" aria-label={s.name || 'Untitled ledge'}>
                {s.name && <span className={'engraving ' + s.finish}>{s.name}</span>}
              </button>
              <div className="books">
                {books.map((b) => (
                  <Volume
                    key={b.book.id}
                    b={b}
                    p={slots.get(b.book.id)!}
                    active={active === b.book.id}
                    selected={is('book', b.book.id)}
                  />
                ))}
              </div>
            </section>
            {s.light === 'fairy' && (
              <Festoon
                a={{ x: s.x + 17, y: top + (join ? 11 : 44) }}
                b={{ x: s.x + s.w - 17, y: top + (join ? 11 : 37) }}
                color={s.light_color}
                power={s.light_power}
                sag={join ? 25 : 27}
              />
            )}
          </Fragment>
        );
      })}
      {groups.map((g) => (
        <section className="cabinet" key={g[0].id}>
          {joinery(g).map(({ kind, wood, ...rect }, i) => (
            <div key={i} className={kind} style={vars({ ...rect, '--wood': wood })}>
              {kind === 'post' ? (
                <>
                  <i className="cap">
                    <i className="stud" />
                  </i>
                  <i className="cap low">
                    <i className="stud" />
                  </i>
                </>
              ) : kind === 'crown' ? (
                <em>✧</em>
              ) : null}
            </div>
          ))}
        </section>
      ))}
      {room.objects.map((o) => (
        <RoomPiece key={o.id} piece={o} at={position(room, o)} selected={is('object', o.id)} />
      ))}
      {room.strings.map((c) => (
        <Festoon key={c.id} {...c} a={position(room, c.a)} b={position(room, c.b)} selected={is('string', c.id)} />
      ))}
      {editing &&
        focus &&
        ['left', 'right'].map((edge, i) => (
          <button
            key={edge}
            className="handle"
            data-kind="shelf"
            data-edge={edge}
            data-id={focus.id}
            aria-label={'Resize ' + edge}
            style={{ left: focus.x + focus.w * i, top: focus.y + 17 }}
          />
        ))}
    </div>
  );
});
