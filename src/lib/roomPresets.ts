import study from './rooms/study-alcove.json';
import midnight from './rooms/midnight-conservatory.json';
import type { Book, Shelf } from '../types';
import { clip, walls, woods, type Decor, type Piece, type Room, type RoomShelf } from './roomSchema';

export const presets = {
  study_alcove: 'Study Alcove',
  grand_wall: 'Grand Bookcase Wall',
  collectors_canvas: "Collector's Canvas",
  blank_studio: 'Blank Studio',
  custom: 'Midnight Conservatory'
};

export function newShelf(id: string, name: string, x: number, y: number, stack = false): RoomShelf {
  return {
    id,
    name: clip(name, 44),
    x,
    y,
    w: stack ? 384 : 456,
    kind: stack ? 'stack' : 'shelf',
    joinable: !stack,
    material: 'smoked_walnut',
    wood: woods.smoked_walnut,
    finish: 'foil',
    light: 'led',
    light_color: '#ffcd88',
    light_power: 82,
    bind: { kind: 'manual', value: '' }
  };
}

export function newPiece(id: string, type: Decor, shelf_id: string | null, x: number, y: number): Piece {
  const text =
    type === 'badge'
      ? 'Midnight Reads'
      : type === 'extra_plate'
        ? 'EX LIBRIS · STUDY'
        : type === 'note'
          ? 'Whatever our souls are made of, his and mine are the same.'
          : '';
  return {
    id,
    type,
    shelf_id,
    x,
    y,
    scale: 1,
    angle: 0,
    text,
    by: type === 'note' ? 'Emily Brontë' : '',
    variant: type === 'badge' ? 'parchment' : null
  };
}

// Fixtures supply the architecture. Only real catalogue copies are placed.
export function preset(key: Room['preset_id'], books: Book[] = [], shelves: Shelf[] = []): Room {
  if (key === 'custom') return structuredClone(midnight) as Room;
  const room = structuredClone(study) as Room;
  room.name = presets[key];
  room.preset_id = key;
  room.books = [];
  room.book_overrides = room.book_overrides.filter((p) => books.some((b) => b.id === p.book_ref));
  if (key === 'blank_studio') {
    return { ...room, shelves: [newShelf('first', 'First editions', 0, 0)], objects: [], book_overrides: [] };
  }
  if (key === 'grand_wall') {
    for (const [i, s] of room.shelves.entries()) {
      Object.assign(s, { x: i < 4 ? (i % 2) * 456 : 912, w: 456, joinable: true, light: 'spot', kind: 'shelf' });
    }
    room.objects = room.objects.filter((o) => ['ivy', 'sphere', 'extra_plate'].includes(o.type));
    room.objects.push(
      newPiece('clock', 'clock', 'midnight', 359, 0),
      newPiece('print', 'print', 'own', 99, 0),
      newPiece('box', 'box', 'bedside', 99, 0)
    );
  }
  if (key === 'collectors_canvas') {
    room.wall = { finish: 'warm_obsidian', tint: walls.warm_obsidian };
    const ledges = [
      [0, -72],
      [552, 0],
      [72, 312],
      [1176, 216],
      [1104, -144],
      [648, 360]
    ];
    room.shelves.forEach((s, i) => {
      [s.x, s.y] = ledges[i];
    });
    room.objects = room.objects.filter((o) => o.shelf_id && o.type !== 'extra_plate');
    room.objects.push(
      newPiece('cat', 'cat', 'study', 385, 0),
      newPiece('badge', 'badge', 'study', 228, -275),
      newPiece('moth', 'moth', 'classics', 405, -223)
    );
    room.shelves[0].light_color = '#6ee7b7';
    room.shelves[2].light_color = '#e2729b';
    room.shelves[3].light_color = '#9ec5fe';
    room.shelves[4].light = 'fairy';
    room.shelves[5].light = 'candle';
  }

  // Bind the starter room to this library, including additional catalogue shelves.
  // Imported rooms keep their own bindings, even if empty.
  const ids = new Set([...shelves.map((s) => s.id), ...books.flatMap((b) => (b.shelf_id ? [b.shelf_id] : []))]);
  const ordered = [...ids];
  const count = Math.min(120, ordered.length + 1 + Number(room.shelves.some((s) => s.kind === 'stack')));
  while (room.shelves.length < count) {
    const i = room.shelves.length;
    room.shelves.push(newShelf('bay-' + i, '', (i % 3) * 456, 792 + Math.floor((i - 6) / 3) * 288));
  }
  const bays = room.shelves.filter((s) => s.kind === 'shelf');
  bays.forEach((s, i) => {
    if (i === 0) s.bind = { kind: 'unassigned', value: '' };
    else if (ordered.length) {
      const value = ordered[(i - 1) % ordered.length];
      s.bind = { kind: 'shelf_id', value };
      if (i >= 5 || !room.book_overrides.length) s.name = clip(shelves.find((t) => t.id === value)?.name || s.name, 44);
    }
  });
  const stack = room.shelves.find((s) => s.kind === 'stack');
  if (stack && ordered.length) stack.bind = { kind: 'shelf_id', value: ordered.at(-1)! };
  return room;
}
