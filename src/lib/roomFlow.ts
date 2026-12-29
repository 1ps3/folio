import type { Book } from '../types';
import { tagsOf } from '../libraryList';
import { detachPins } from './roomJoinery';
import type { Placement, Room, RoomShelf } from './roomSchema';

export type Placed = Placement & { book: Book };

export function flowBooks(room: Room, books: Book[], active?: string) {
  const rows = new Map<string | null, Placed[]>([[null, []]]);
  const nextFree = new Map<string | null, number>();
  const occupied = new Map<string | null, number>();
  const remaining = new Map(books.map((b) => [b.id, b]));
  for (const s of room.shelves) rows.set(s.id, []);
  function place(book: Book, p: Placement) {
    const row = rows.get(p.shelf_id)!;
    let order = Math.max(p.order, nextFree.get(p.shelf_id) ?? 0);
    while (row[order]) order++;
    row[order] = { ...p, book, order };
    if (p.order === 0) nextFree.set(p.shelf_id, order + 1);
    occupied.set(p.shelf_id, (occupied.get(p.shelf_id) ?? 0) + 1);
    remaining.delete(book.id);
  }
  for (const p of room.book_overrides) {
    const book = remaining.get(p.book_ref);
    if (book) place(book, p);
  }
  const density = (s: RoomShelf) => (occupied.get(s.id) ?? 0) / s.w;
  for (const book of remaining.values()) {
    const eligible = room.shelves.filter(({ bind: { kind, value } }) => {
      switch (kind) {
        case 'currently_reading':
          return book.id === active;
        case 'shelf_id':
          return value === book.shelf_id;
        case 'room_name':
          return value === book.shelf_room;
        case 'tag':
          return tagsOf(book).includes(value);
        case 'unassigned':
          return !book.shelf_id;
        case 'manual':
          return false;
      }
    });
    const current = eligible.filter((s) => s.bind.kind === 'currently_reading');
    const target = (current.length ? current : eligible).sort((a, b) => density(a) - density(b))[0];
    place(book, {
      book_ref: book.id,
      shelf_id: target?.id ?? null,
      order: 0,
      pose: target?.kind === 'stack' ? 'stack' : 'spine',
      binding_style: null,
      ribbon: false
    });
  }
  for (const [id, row] of rows) rows.set(id, row.filter(Boolean));
  return rows;
}

export type Rows = ReturnType<typeof flowBooks>;

export function override(room: Room, p: Placed, patch: Partial<Placement>) {
  const { book: _book, ...placement } = p;
  const next = { ...placement, ...patch };
  const i = room.book_overrides.findIndex((o) => o.book_ref === p.book_ref);
  if (i < 0) room.book_overrides.push(next);
  else room.book_overrides[i] = next;
}

export function moveBook(room: Room, rows: Rows, p: Placed, shelf_id: string | null, before?: string) {
  const row = rows.get(shelf_id)!.filter((b) => b.book_ref !== p.book_ref);
  const index = row.findIndex((b) => b.book_ref === before);
  row.splice(index < 0 ? row.length : index, 0, p);
  // Only the moved book and copies already pinned to this shelf need reservations.
  const reserved = new Set(room.book_overrides.map((o) => o.book_ref));
  row.forEach((item, order) => {
    if (item === p || reserved.has(item.book_ref)) override(room, item, { shelf_id, order });
  });
}

export function removeShelf(room: Room, rows: Rows, s: RoomShelf) {
  for (const item of rows.get(s.id) ?? []) override(room, item, { shelf_id: null });
  for (const o of room.book_overrides) if (o.shelf_id === s.id) o.shelf_id = null;
  detachPins(room, s);
  room.shelves = room.shelves.filter((t) => t.id !== s.id);
}
