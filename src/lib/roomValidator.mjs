// Shared verbatim by Fastify and the browser. No dynamic compilation (SPA CSP),
// normalization, network access or coercion on either side of the wire.
export const ROOM_LIMIT = 5 * 1024 * 1024;

// Only shipped jackets travel. Cached artwork and catalog proxy URLs belong to the source library.
export const jackets = new Set(
  [
    'dalloway',
    'doriangray',
    'dracula',
    'frankenstein',
    'gatsby',
    'janeeyre',
    'mobydick',
    'montecristo',
    'pride',
    'treasure',
    'warworlds',
    'wuthering'
  ].map((name) => `/covers/${name}.jpg`)
);

const SECRET_QUERY_KEY =
  /token|password|pwd|secret|sig|signature|credential|api[_-]?key|^key$|^auth$|access_token|session|^x-amz-|^x-goog-/i;

export function safeCover(url) {
  if (url === '' || jackets.has(url)) return true;
  if (
    url.length > 2000 ||
    !/^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?::443)?(?:[/?]|$)/.test(url) ||
    /[\\\s#\u0000-\u001f\u007f]|%(?:00|2e|2f|5c|25)|\/\.{1,2}(?:\/|\?|$)/i.test(url)
  )
    return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    // Only fully qualified DNS names. The API also checks the resolved addresses at fetch time.
    if (
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      parsed.search.includes('..') ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ||
      host.split('.').some((part) => !part || part.startsWith('-') || part.endsWith('-')) ||
      /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|arpa|localdomain|onion|invalid|test|nip\.io|sslip\.io|lvh\.me)$/.test(
        host
      )
    )
      return false;
    // Never carry signed URLs, API keys, embedded credentials, or query traversal.
    return [...parsed.searchParams].every(
      ([key, value]) =>
        !SECRET_QUERY_KEY.test(key.trim()) &&
        !key.includes('..') &&
        !value.includes('..') &&
        !/[\u0000-\u001f\u007f]/.test(key) &&
        !/[\u0000-\u001f\u007f]/.test(value)
    );
  } catch {
    return false;
  }
}

const choice =
  (...options) =>
  (v) =>
    options.includes(v);
const number =
  (min, max, whole = false) =>
  (v) =>
    Number.isFinite(v) && v >= min && v <= max && (!whole || Number.isInteger(v));
const text =
  (max, required = false) =>
  (v) =>
    typeof v === 'string' &&
    (!required || /\S/.test(v)) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v) &&
    (v.length <= max || Array.from(v).length <= max);
const list = (max, item) => (v) => Array.isArray(v) && v.length <= max && v.every(item);
function record(fields, optional = []) {
  const entries = Object.entries(fields);
  return (v) =>
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => Object.hasOwn(fields, k)) &&
    entries.every(([k, valid]) => (Object.hasOwn(v, k) ? valid(v[k]) : optional.includes(k)));
}

const id = text(Infinity, true);
const ref = text(300, true);
const coord = number(-10000, 10000);
const color = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const power = number(0, 100, true);
const bool = choice(true, false);
const anchor = { x: coord, y: coord, shelf_id: (v) => v === null || id(v) };
const pin = record(anchor);
const object = record({
  ...anchor,
  id,
  type: choice(
    'candle',
    'pillar',
    'lamp',
    'coffee',
    'ivy',
    'cat',
    'sphere',
    'clock',
    'end',
    'box',
    'print',
    'badge',
    'extra_plate',
    'note',
    'due',
    'crest',
    'sprig',
    'wax',
    'folio_seal',
    'moon',
    'moth',
    'poppy',
    'star',
    'celestial',
    'cat_sticker',
    'cup_sticker'
  ),
  angle: number(-180, 180),
  scale: number(0.4, 1.75),
  text: text(250),
  by: text(55),
  variant: choice('parchment', 'espresso', null)
});
const shelf = record({
  id,
  x: coord,
  y: coord,
  w: number(288, 624),
  kind: choice('shelf', 'stack'),
  joinable: bool,
  name: text(44),
  finish: choice('foil', 'carved', 'plaque', 'ink'),
  material: choice('smoked_walnut', 'natural_oak', 'espresso_lacquer', 'brushed_brass', 'chalk_stone', 'custom'),
  wood: color,
  light: choice('off', 'led', 'spot', 'fairy', 'candle'),
  light_color: color,
  light_power: power,
  bind: record({
    kind: choice('manual', 'currently_reading', 'shelf_id', 'room_name', 'tag', 'unassigned'),
    value: text(80)
  })
});
const cord = record({ id, a: pin, b: pin, color, power, sag: number(5, 220) });
const placement = record({
  book_ref: ref,
  shelf_id: anchor.shelf_id,
  order: number(0, 2000, true),
  pose: choice('spine', 'face', 'lean', 'stack'),
  binding_style: choice('raised_hub', 'pasted_label', 'modern_cloth', 'ornamental', 'chapbook', null),
  ribbon: bool
});
const book = record(
  {
    book_ref: ref,
    title: ref,
    author: text(200),
    isbn: text(20),
    pages: number(1, 20000, true),
    cover_url: (v) => typeof v === 'string' && safeCover(v),
    spine_color: color,
    spine_dark: color,
    marginalia: text(4000)
  },
  ['marginalia']
);
const documentShape = record({
  schema: choice('folio.room.v2'),
  mode: choice('full_room', 'blueprint'),
  name: text(80, true),
  preset_id: choice('study_alcove', 'grand_wall', 'collectors_canvas', 'blank_studio', 'custom'),
  wall: record({
    finish: choice('espresso_plaster', 'smoked_walnut', 'deep_forest', 'warm_obsidian', 'chalk_linen'),
    tint: color
  }),
  grid_unit: choice(24),
  tier_pitch: choice(288),
  bay_width: choice(456),
  shelves: list(120, shelf),
  objects: list(200, object),
  strings: list(40, cord),
  book_overrides: list(2000, placement),
  books: list(2000, book)
});

export function validateRoom(value) {
  if (!documentShape(value) || (value.mode === 'blueprint' && value.books.length)) return false;
  for (const rows of [value.shelves, value.objects, value.strings]) {
    if (new Set(rows.map((row) => row.id)).size !== rows.length) return false;
  }
  const ids = new Set(value.shelves.map((s) => s.id));
  const attached = (row) => row.shelf_id === null || ids.has(row.shelf_id);
  return (
    value.objects.every(attached) &&
    value.book_overrides.every(attached) &&
    value.strings.every((w) => attached(w.a) && attached(w.b))
  );
}

export function parseRoom(text) {
  if (new TextEncoder().encode(text).byteLength > ROOM_LIMIT) throw new RangeError('Room exceeds 5 MiB');
  const value = JSON.parse(text);
  if (!validateRoom(value)) throw new Error('Invalid folio.room.v2 document');
  return value;
}
