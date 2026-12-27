import type { Book, Shelf } from '../types';
import type { api } from '../api';
import { binding, isStandInJacket } from '../cover.ts';

export const MAX_SHELF_BYTES = 5 * 1024 * 1024;
export const MAX_STICKERS = 40;
export const FINISHES = ['obsidian', 'walnut', 'oak', 'slate'] as const;
export const LIGHTS = ['gallery', 'candlelight', 'daylight', 'led_strip', 'fairy_lights', 'off'] as const;
export const DENSITIES = ['compact', 'standard', 'airy'] as const;
export const STICKERS = [
  'wax_seal', 'crescent_moon', 'botanical_sprig', 'star_cluster', 'coffee_cup', 'reading_glasses',
  'brass_candle', 'black_cat', 'ex_libris', 'rosewood_heart', 'badge'
] as const;

export interface Sticker {
  id: string;
  kind: typeof STICKERS[number];
  label?: string;
  x: number;
  y: number;
  rotation_deg: number;
  scale: number;
  target: 'wall' | 'fascia';
}

export interface Engraving {
  text: string;
  style: 'carved' | 'brass_foil' | 'plaque';
  font: 'italic' | 'mono' | 'serif';
  align: 'left' | 'center' | 'right';
}

export interface ShelfDesign {
  finish: typeof FINISHES[number];
  shelf_color: string | null;
  wall_color: string | null;
  lighting: typeof LIGHTS[number];
  light_color: string | null;
  light_intensity: number;
  density: typeof DENSITIES[number];
  decor: boolean;
  leaning: boolean;
  engraving: Engraving | null;
  stickers: Sticker[];
}

export const DEFAULT_DESIGN: ShelfDesign = {
  finish: 'obsidian', shelf_color: null, wall_color: null,
  lighting: 'gallery', light_color: null, light_intensity: 0.65,
  density: 'standard', decor: true, leaning: true, engraving: null, stickers: []
};

export interface BookPlacement {
  display: 'spine' | 'face';
  lean_deg: number | null;
}

type ShelfSlot = Pick<Book, 'title' | 'author' | 'isbn' | 'pages' | 'cover_url' | 'spine_color' | 'spine_dark' | 'marginalia'> & BookPlacement;
export interface ShelfFile {
  schema: 'folio.shelf.v1';
  name: string;
  room: string;
  design: ShelfDesign;
  slots: ShelfSlot[];
}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function fields(value: unknown, allowed: string[], label: string) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value), `Invalid ${label}.`);
  requireValid(Object.keys(value).every(k => allowed.includes(k)), `Unexpected field in ${label}.`);
  return value as Record<string, unknown>;
}

function string(value: unknown, max: number, label: string, required = false) {
  requireValid(typeof value === 'string' && Array.from(value).length <= max && (!required || value.trim()) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), `Invalid ${label} (maximum ${max} characters).`);
  return value;
}

function choice<T extends string>(value: unknown, options: readonly T[], label: string): T {
  requireValid(typeof value === 'string' && options.includes(value as T), `Invalid ${label}.`);
  return value as T;
}

function number(value: unknown, min: number, max: number, label: string) {
  requireValid(typeof value === 'number' && value >= min && value <= max, `${label} must be between ${min} and ${max}.`);
  return value;
}

function hex(value: unknown) {
  requireValid(typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value), 'Expected a #RRGGBB color.');
  return value;
}

function sticker(value: unknown): Sticker {
  const s = fields(value, ['id', 'kind', 'label', 'x', 'y', 'rotation_deg', 'scale', 'target'], 'sticker');
  return {
    id: string(s.id, MAX_SHELF_BYTES, 'sticker ID', true),
    kind: choice(s.kind, STICKERS, 'sticker kind'),
    ...(s.label === undefined ? {} : { label: string(s.label, 24, 'badge') }),
    x: number(s.x, 0, 1, 'Sticker X'), y: number(s.y, 0, 1, 'Sticker Y'),
    rotation_deg: number(s.rotation_deg, -30, 30, 'Sticker rotation'),
    scale: number(s.scale, 0.6, 1.6, 'Sticker scale'),
    target: choice(s.target, ['wall', 'fascia'], 'sticker target')
  };
}

function engraving(value: unknown): Engraving {
  const e = fields(value, ['text', 'style', 'font', 'align'], 'engraving');
  return {
    text: string(e.text, 80, 'engraving'),
    style: choice(e.style, ['carved', 'brass_foil', 'plaque'], 'engraving style'),
    font: choice(e.font, ['italic', 'mono', 'serif'], 'engraving font'),
    align: choice(e.align, ['left', 'center', 'right'], 'engraving alignment')
  };
}

export function validateDesign(value: unknown): ShelfDesign {
  const d = fields(value, Object.keys(DEFAULT_DESIGN), 'design');
  requireValid(typeof d.decor === 'boolean' && typeof d.leaning === 'boolean', 'Invalid decor or leaning setting.');
  requireValid(Array.isArray(d.stickers) && d.stickers.length <= MAX_STICKERS, 'Expected at most 40 stickers.');
  const stickers = d.stickers.map(sticker);
  requireValid(new Set(stickers.map(s => s.id)).size === stickers.length, 'Duplicate sticker ID.');
  return {
    finish: choice(d.finish, FINISHES, 'finish'),
    shelf_color: d.shelf_color == null ? null : hex(d.shelf_color),
    wall_color: d.wall_color == null ? null : hex(d.wall_color),
    lighting: choice(d.lighting, LIGHTS, 'lighting'),
    light_color: d.light_color == null ? null : hex(d.light_color),
    light_intensity: number(d.light_intensity, 0, 1, 'Light intensity'),
    density: choice(d.density, DENSITIES, 'density'),
    decor: d.decor, leaning: d.leaning,
    engraving: d.engraving === null ? null : engraving(d.engraving),
    stickers
  };
}

// Only shipped jackets travel. Cached artwork and catalog proxy URLs belong to the source library.
const jackets = new Set([
  'dalloway', 'doriangray', 'dracula', 'frankenstein', 'gatsby', 'janeeyre', 'mobydick', 'montecristo',
  'pride', 'treasure', 'warworlds', 'wuthering'
].map(name => `/covers/${name}.jpg`));

export function safeCover(url: string): boolean {
  if (url === '' || jackets.has(url)) return true;
  if (url.length > 2000 || !/^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?::443)?(?:[/?]|$)/.test(url) ||
      /[\\\s#\u0000-\u001f\u007f]|%(?:00|2e|2f|5c|25)|\/\.{1,2}(?:\/|\?|$)/i.test(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    // Only fully qualified DNS names. The API also checks the resolved addresses at fetch time.
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ||
        host.split('.').some(part => !part || part.startsWith('-') || part.endsWith('-')) ||
        /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|arpa|localdomain|onion|invalid|test|nip\.io|sslip\.io|lvh\.me)$/.test(host)) return false;
    // Never carry signed URLs, API keys or embedded credentials.
    return [...parsed.searchParams].every(([key, value]) =>
      /^(w|h|width|height|size|quality|format|zoom|img|id|printsec|edge|source|default)$/i.test(key) && /^[\w.-]{1,80}$/.test(value));
  } catch {
    return false;
  }
}

// Only Folio's public catalog providers are contacted. Other URLs can be
// exchanged as metadata, but are never requested on behalf of a shared file.
const catalogHosts = new Set([
  'covers.openlibrary.org', 'standardebooks.org', 'www.gutenberg.org', 'gutenberg.org',
  'archive.org', 'books.google.com', 'books.googleusercontent.com'
]);

export function importCover(url: string) {
  if (!safeCover(url) || !url) return '';
  return jackets.has(url) || catalogHosts.has(new URL(url).hostname) ? url : '';
}

function slot(value: unknown): ShelfSlot {
  const s = fields(value, ['title', 'author', 'isbn', 'pages', 'cover_url', 'spine_color', 'spine_dark',
    'lean_deg', 'display', 'marginalia'], 'book');
  const cover_url = string(s.cover_url, 2000, 'cover URL');
  requireValid(safeCover(cover_url), 'Use a bundled jacket or a public HTTPS cover URL.');
  requireValid(Number.isInteger(s.pages), 'Expected a whole number of pages.');
  return {
    title: string(s.title, 300, 'title', true), author: string(s.author, 200, 'author'),
    isbn: string(s.isbn, 20, 'ISBN'), pages: number(s.pages, 1, 20000, 'Pages'),
    cover_url, spine_color: hex(s.spine_color), spine_dark: hex(s.spine_dark),
    display: choice(s.display, ['spine', 'face'], 'display'),
    lean_deg: s.lean_deg === null ? null : number(s.lean_deg, -3.5, 3.5, 'Lean'),
    marginalia: string(s.marginalia === undefined ? '' : s.marginalia, 4000, 'marginalia')
  };
}

function checkSize(text: string) {
  requireValid(new TextEncoder().encode(text).length <= MAX_SHELF_BYTES, 'Shelf files must be 5 MiB or smaller.');
}

export function parseShelf(text: string): ShelfFile {
  checkSize(text);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('This file is not valid JSON.'); }
  const file = fields(value, ['schema', 'name', 'room', 'design', 'slots'], 'shelf');
  requireValid(file.schema === 'folio.shelf.v1', 'Unsupported shelf schema.');
  requireValid(Array.isArray(file.slots) && file.slots.length <= 2000, 'Expected up to 2,000 book slots.');
  return {
    schema: file.schema, name: string(file.name, 80, 'shelf name', true), room: string(file.room, 80, 'room'),
    design: validateDesign(file.design), slots: file.slots.map(slot)
  };
}

export function serializeShelf(
  shelf: Pick<Shelf, 'name' | 'room'>, design: ShelfDesign, books: Book[],
  placements: Record<string, BookPlacement> = {}, includeMarginalia = false
) {
  requireValid(books.length <= 2000, 'A shelf can contain at most 2,000 books.');
  const slots = [...books].sort((a, b) => a.slot_index - b.slot_index).map(book => {
    const [spine_color, spine_dark] = binding(book.spine_color, book.spine_dark);
    const bundledOrPublic = safeCover(book.cover_url) && !isStandInJacket(book.id, book.title, book.cover_url);
    return slot({
      title: book.title, author: book.author, isbn: book.isbn, pages: book.pages,
      cover_url: bundledOrPublic ? book.cover_url : '', spine_color, spine_dark,
      display: placements[book.id]?.display ?? 'spine', lean_deg: placements[book.id]?.lean_deg ?? null,
      marginalia: includeMarginalia ? book.marginalia : ''
    });
  });
  const text = JSON.stringify({
    schema: 'folio.shelf.v1', name: string(shelf.name, 80, 'shelf name', true),
    room: string(shelf.room, 80, 'room'), design: validateDesign(design), slots
  }, null, 2);
  checkSize(text);
  return text;
}

export function shelfFilename(name: string) {
  const slug = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  return `${slug || 'shelf'}.folio-shelf.json`;
}

export function mergePreview(file: ShelfFile, books: Pick<Book, 'title' | 'author' | 'isbn'>[]) {
  const isbns = new Set<string>();
  const works = new Set<string>();
  const key = (s: string) => s.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  function remember(book: Pick<Book, 'title' | 'author' | 'isbn'>) {
    const isbn = book.isbn.replace(/[-\s]/g, '').toUpperCase();
    const author = key(book.author);
    const work = JSON.stringify([key(book.title) || book.title.trim(), author === 'unknown author' ? '' : author]);
    const known = (isbn !== '' && isbns.has(isbn)) || works.has(work);
    if (isbn) isbns.add(isbn);
    works.add(work);
    return known;
  }
  books.forEach(remember);
  const fresh = file.slots.filter(book => !remember(book));
  return { fresh, matched: file.slots.length - fresh.length };
}

type ImportApi = Pick<typeof api, 'getBooks' | 'createShelf' | 'createBook' | 'deleteBook' | 'deleteShelf'>;

/** Recheck after preview, then append in slot order. Never update or move a matched record. */
export async function importNewShelf(
  api: ImportApi, file: ShelfFile, onStep: (current: number, total: number) => void
) {
  const { fresh } = mergePreview(file, await api.getBooks());
  const shelf = await api.createShelf({ name: file.name, room: file.room });
  const added: Book[] = [];
  const placements: Record<string, BookPlacement> = {};
  try {
    for (const { display, lean_deg, ...metadata } of fresh) {
      onStep(added.length + 1, fresh.length);
      const book = await api.createBook({
        ...metadata, cover_url: importCover(metadata.cover_url), shelf_id: shelf.id, shelf_import: true
      });
      added.push(book);
      placements[book.id] = { display, lean_deg };
    }
  } catch (error) {
    // The existing API has separate writes. Undo only records this attempt created.
    try {
      for (const book of added.reverse()) await api.deleteBook(book.id);
      await api.deleteShelf(shelf.id);
    } catch {
      throw new Error('Import interrupted. Some new books may have been saved. Refresh the library before retrying.');
    }
    throw error;
  }
  return { shelf, added, placements };
}
