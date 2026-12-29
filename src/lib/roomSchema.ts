import type { Book } from '../types';

export const walls = {
  espresso_plaster: '#2b211e',
  smoked_walnut: '#38261e',
  deep_forest: '#132d26',
  warm_obsidian: '#19171a',
  chalk_linen: '#bfab93'
};
export const woods = {
  smoked_walnut: '#493427',
  natural_oak: '#aa784f',
  espresso_lacquer: '#2f2424',
  brushed_brass: '#a8824b',
  chalk_stone: '#c4b8a3',
  custom: '#744432'
};
export const lights = {
  off: 'Off',
  led: 'Under-LED Strip',
  spot: 'Overhead Brass Spots',
  fairy: 'Draped Fairy Lights',
  candle: 'Candle Glow'
};
export const finishes = { foil: 'Gold Foil', carved: 'Blind Carved', plaque: 'Brass Plaque', ink: 'Rosewood Ink' };
export const poses = { spine: 'Spine', face: 'Face-out', lean: 'Leaning', stack: 'Flat stack' };
export const bindings = {
  raised_hub: 'Raised bands',
  pasted_label: 'Paper ticket',
  modern_cloth: 'Modern cloth',
  ornamental: 'Ornamental',
  chapbook: 'Chapbook'
};
export const sources = {
  manual: 'Manual',
  currently_reading: 'Currently Reading',
  shelf_id: 'Folio shelf',
  room_name: 'Room',
  tag: 'Tag',
  unassigned: 'Unassigned'
};

export const props = {
  candle: ['Brass Candlestick', 100],
  pillar: ['Brass Pillar Candle', 70],
  lamp: ['Ribbed Brass Desk Lamp', 121],
  coffee: ['Ceramic Coffee Cup', 78],
  ivy: ['Botanical Fern Vase', 111],
  cat: ['Sitting Black Cat', 88],
  sphere: ['Brass Armillary Sphere', 145],
  clock: ['Antique Mantel Clock', 136],
  end: ['Heavy Brass Bookend', 59],
  box: ['Keepsake Chest', 148],
  print: ['Framed Art Prints', 148]
} as const;
export const stickers = {
  badge: ['Custom Text Badge', null],
  extra_plate: ['Engraved Brass Plaque', null],
  note: ['Archival Quote Card', 159],
  due: ['Vintage Library Due Slip', 105],
  crest: ['Rosewood Bookmark Crest', 51],
  sprig: ['Botanical Pressed Leaf', 80],
  wax: ['Red Wax Seal', 63],
  folio_seal: ['Folio “f” Wax Seal', 64],
  moon: ['Gold Crescent Moon', 90],
  moth: ['Archival Luna Moth', 92],
  poppy: ['Crimson Poppy', 78],
  star: ['Faceted Brass Star', 64],
  celestial: ['Midnight Compass Star', 74],
  cat_sticker: ['Black Cat Sticker', 68],
  cup_sticker: ['Coffee Cup Sticker', 68]
} as const;
export const decor = { ...props, ...stickers } as const;

export type Decor = keyof typeof decor;
export type Point = { x: number; y: number };
export type Pin = Point & { shelf_id: string | null };
export interface RoomShelf extends Point {
  id: string;
  w: number;
  kind: 'shelf' | 'stack';
  joinable: boolean;
  name: string;
  finish: keyof typeof finishes;
  material: keyof typeof woods;
  wood: string;
  light: keyof typeof lights;
  light_color: string;
  light_power: number;
  bind: { kind: keyof typeof sources; value: string };
}
export interface Piece extends Pin {
  id: string;
  type: Decor;
  angle: number;
  scale: number;
  text: string;
  by: string;
  variant: 'parchment' | 'espresso' | null;
}
export interface Cord {
  id: string;
  a: Pin;
  b: Pin;
  color: string;
  power: number;
  sag: number;
}
export interface Placement {
  book_ref: string;
  shelf_id: string | null;
  order: number;
  pose: keyof typeof poses;
  binding_style: keyof typeof bindings | null;
  ribbon: boolean;
}
export type Snapshot = Pick<
  Book,
  'title' | 'author' | 'isbn' | 'pages' | 'cover_url' | 'spine_color' | 'spine_dark'
> & { book_ref: string; marginalia?: string };
export interface Room {
  schema: 'folio.room.v2';
  mode: 'full_room' | 'blueprint';
  name: string;
  preset_id: 'study_alcove' | 'grand_wall' | 'collectors_canvas' | 'blank_studio' | 'custom';
  wall: { finish: keyof typeof walls; tint: string };
  grid_unit: 24;
  tier_pitch: 288;
  bay_width: 456;
  shelves: RoomShelf[];
  objects: Piece[];
  strings: Cord[];
  book_overrides: Placement[];
  books: Snapshot[];
}
export type Selection = { kind: 'shelf' | 'object' | 'string' | 'book'; id: string };
export type Furniture = 'shelf' | 'stack' | 'bay';
export const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));
export const coord = (v: number) => clamp(v, -10000, 10000);
export const clip = (s: string, n: number) => Array.from(s).slice(0, n).join('');
export const uid = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(36)).join('-');
