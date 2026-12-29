import type { Book } from '../types';
import { binding, isStandInJacket } from '../cover';
import { parseShelf, importCover, type ShelfFile } from './shelfExport';
import { newPiece, newShelf, preset } from './roomPresets';
import { parseRoom, ROOM_LIMIT, safeCover } from './roomValidator.mjs';
import { clip, woods, type Decor, type Room, type Snapshot } from './roomSchema';

function legacyRoom(file: ShelfFile): Room {
  const d = file.design;
  const room = preset('blank_studio');
  const shelf = newShelf('legacy', d.engraving?.text ?? file.name, 0, 0);
  room.shelves = [shelf];
  room.name = file.name;
  room.preset_id = 'custom';
  if (d.wall_color) room.wall.tint = d.wall_color;
  shelf.finish = d.engraving?.style === 'brass_foil' ? 'foil' : (d.engraving?.style ?? 'foil');
  shelf.material = d.shelf_color
    ? 'custom'
    : (
        {
          obsidian: 'espresso_lacquer',
          oak: 'natural_oak',
          walnut: 'smoked_walnut',
          slate: 'chalk_stone'
        } as const
      )[d.finish];
  shelf.wood = d.shelf_color ?? woods[shelf.material];
  shelf.light = (
    {
      gallery: 'spot',
      daylight: 'spot',
      candlelight: 'candle',
      led_strip: 'led',
      fairy_lights: 'fairy',
      off: 'off'
    } as const
  )[d.lighting];
  shelf.light_power = Math.round(d.light_intensity * 100);
  shelf.light_color = d.light_color ?? shelf.light_color;
  const kinds: Record<(typeof d.stickers)[number]['kind'], Decor> = {
    badge: 'badge',
    wax_seal: 'wax',
    crescent_moon: 'moon',
    botanical_sprig: 'sprig',
    star_cluster: 'star',
    coffee_cup: 'cup_sticker',
    reading_glasses: 'due',
    brass_candle: 'candle',
    black_cat: 'cat_sticker',
    ex_libris: 'folio_seal',
    rosewood_heart: 'poppy'
  };
  room.objects = d.stickers.map((s) => ({
    ...newPiece(s.id, kinds[s.kind], shelf.id, s.x * shelf.w, s.target === 'wall' ? s.y * 254 - 254 : 17),
    angle: s.rotation_deg,
    scale: s.scale,
    text: s.label ?? ''
  }));
  room.books = file.slots.map(({ display, lean_deg, ...book }, order) => {
    const book_ref = 'slot-' + order;
    room.book_overrides.push({
      book_ref,
      shelf_id: shelf.id,
      order,
      pose: lean_deg ? 'lean' : display,
      binding_style: null,
      ribbon: false
    });
    return { ...book, book_ref };
  });
  return room;
}

export function parsePortable(text: string) {
  if (new TextEncoder().encode(text).length > ROOM_LIMIT) throw new Error('Room exceeds 5 MiB');
  const raw = JSON.parse(text);
  return raw?.schema === 'folio.shelf.v1' ? legacyRoom(parseShelf(text)) : parseRoom(text);
}

// Keep references stable across sorting, re-shelving and additions. The
// receiving library reconciles snapshots by ISBN or work, never by local ID.
function portableRefs(books: Book[]) {
  const used = new Set<string>();
  const refs = new Map<string, string>();
  for (const { id } of books) {
    let code = 2166136261;
    for (const char of id) code = Math.imul(code ^ char.codePointAt(0)!, 16777619);
    const base = 'copy-' + (code >>> 0).toString(36);
    let ref = base;
    for (let n = 2; used.has(ref); n++) ref = base + '-' + n;
    used.add(ref);
    refs.set(id, ref);
  }
  return refs;
}

export function serializeRoom(room: Room, books: Book[], mode: Room['mode'], notes = false) {
  const refs = portableRefs(books);
  const snapshots: Snapshot[] =
    mode === 'blueprint'
      ? []
      : books.map((b) => {
          const [spine_color, spine_dark] = binding(b.spine_color, b.spine_dark);
          const cover = safeCover(b.cover_url) && !isStandInJacket(b.id, b.title, b.cover_url);
          return {
            book_ref: refs.get(b.id)!,
            title: b.title,
            author: b.author,
            isbn: b.isbn,
            pages: b.pages,
            cover_url: cover ? b.cover_url : '',
            spine_color,
            spine_dark,
            ...(notes ? { marginalia: b.marginalia } : {})
          };
        });
  const overrides =
    mode === 'blueprint'
      ? []
      : room.book_overrides.flatMap((p) => {
          const book_ref = refs.get(p.book_ref);
          return book_ref ? [{ ...p, book_ref }] : [];
        });
  const text = JSON.stringify({ ...room, mode, books: snapshots, book_overrides: overrides }, null, 2);
  parseRoom(text);
  return text;
}

const normalize = (value: string) =>
  value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
const work = (b: Pick<Snapshot, 'title' | 'author'>) => normalize(b.title) + '/' + normalize(b.author);
export function previewRoom(room: Room, books: Book[]) {
  const unused = new Set(books);
  const refs = new Map<string, string>();
  const missing: Snapshot[] = [];
  let unavailable = 0;
  for (const snapshot of room.books) {
    if (!importCover(snapshot.cover_url)) unavailable++;
    const isbn = normalize(snapshot.isbn);
    const match =
      (isbn && books.find((b) => unused.has(b) && normalize(b.isbn) === isbn)) ||
      books.find((b) => unused.has(b) && work(snapshot) === work(b));
    if (!match) {
      missing.push(snapshot);
      continue;
    }
    unused.delete(match);
    refs.set(snapshot.book_ref, match.id);
  }
  // A blueprint can reserve a real local reference without including snapshots.
  const overrides = room.book_overrides.flatMap((p) => {
    const id = refs.get(p.book_ref) ?? (!room.books.length && books.find((b) => b.id === p.book_ref)?.id);
    return id ? [{ ...p, book_ref: id }] : [];
  });
  return { missing, matched: refs.size, unavailable, room: { ...room, books: [], book_overrides: overrides } };
}

export function roomFilename(room: Room) {
  const stem = clip(room.name, 80)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '');
  return (stem || 'library') + '.folio-room.json';
}
