// Cover pictures and spine cloth: trimming a picture to the shape of a book's
// front, and keeping a chosen colour dark enough for the pale title on the spine.

/** Width ÷ height of the front of every book in Folio. */
export const COVER_ASPECT = 2 / 3;

/** The jacket a book wears when it has no picture of its own. The server uses the same one. */
export const STOCK_COVER = '/covers/gatsby.jpg';

/** Mirrors the server's stock jackets while recognizing imported copies of the sample titles. */
export function isStandInJacket(id: string, title: string, url?: string) {
  return (url === STOCK_COVER && id !== 'bk-gatsby' && !/gatsby/i.test(title)) ||
    (url === '/covers/dalloway.jpg' && id !== 'bk-dalloway' && !/dalloway/i.test(title));
}

/** Widest cover that is kept. Larger pictures are scaled down before they are sent. */
const MAX_COVER_WIDTH = 800;
/** A trim narrower than this is scaled up, so the result is still a usable picture. */
const MIN_COVER_WIDTH = 160;
/** How far in the trimming tool can zoom, counted from the widest trim the picture allows. */
export const MAX_TRIM_ZOOM = 5;

/** The part of a picture that becomes the cover, in the picture's own pixels. Always 2:3. */
export interface TrimArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the trimming frame sits: its centre in picture pixels, and how far it is zoomed in (1 = widest). */
export interface TrimView {
  centerX: number;
  centerY: number;
  zoom: number;
}

/** The widest 2:3 area a picture of this size allows, centred. */
export function widestTrim(pictureWidth: number, pictureHeight: number): TrimView {
  return { centerX: pictureWidth / 2, centerY: pictureHeight / 2, zoom: 1 };
}

/** The area a view covers. The view is first pulled back inside the picture, so the area never leaves it. */
export function trimArea(pictureWidth: number, pictureHeight: number, view: TrimView): TrimArea {
  const zoom = Math.min(MAX_TRIM_ZOOM, Math.max(1, view.zoom || 1));
  const widest = Math.min(pictureWidth, pictureHeight * COVER_ASPECT);
  const width = widest / zoom;
  const height = width / COVER_ASPECT;
  const x = Math.min(pictureWidth - width, Math.max(0, view.centerX - width / 2));
  const y = Math.min(pictureHeight - height, Math.max(0, view.centerY - height / 2));
  return { x, y, width, height };
}

/** The view that shows exactly this area: what trimArea() gives back once a view has been pulled inside. */
export function viewOf(pictureWidth: number, pictureHeight: number, area: TrimArea): TrimView {
  const widest = Math.min(pictureWidth, pictureHeight * COVER_ASPECT);
  return { centerX: area.x + area.width / 2, centerY: area.y + area.height / 2, zoom: widest / area.width };
}

/**
 * Cuts the area out of a loaded picture and returns it as a JPEG. Drawing it
 * again also drops whatever the file carried besides the picture, such as the
 * place a photo was taken. Rejects when the browser will not hand the pixels
 * over, which is the case for a picture from another site.
 */
export function cutCover(picture: HTMLImageElement, area: TrimArea): Promise<Blob> {
  const width = Math.round(Math.min(MAX_COVER_WIDTH, Math.max(MIN_COVER_WIDTH, area.width)));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = Math.round(width / COVER_ASPECT);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('No canvas available'));
  // A JPEG has no see-through parts; they come out as paper rather than black.
  ctx.fillStyle = '#f3efe8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(picture, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The picture could not be saved'))), 'image/jpeg', 0.9);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('The picture could not be saved'));
    }
  });
}

// ── Spine cloth ──

/** A spine colour with the darker shade used for the back board and the shadows. */
export type Cloth = readonly [spine: string, dark: string];

/** The literary buckram palette shared with pickSpineColors on the server. */
export const CLOTHS: ReadonlyArray<{ name: string; cloth: Cloth }> = [
  { name: 'Oxblood', cloth: ['#693c42', '#40252a'] },
  { name: 'Rosewood', cloth: ['#744451', '#452831'] },
  { name: 'Aubergine', cloth: ['#534152', '#322733'] },
  { name: 'Midnight', cloth: ['#354858', '#202c37'] },
  { name: 'Petrol', cloth: ['#365354', '#213334'] },
  { name: 'Moss', cloth: ['#485544', '#2b3429'] },
  { name: 'Tobacco', cloth: ['#665343', '#3e3229'] },
  { name: 'Graphite', cloth: ['#474746', '#2b2b2a'] }
];

// Rebind only the original stock pairs. Individually chosen colors remain untouched.
const originalPairs = new Map([
  ['#7d1d1c#430d0c', 0], ['#8a2f4f#4c1a2b', 1], ['#4a243b#27111e', 2],
  ['#114b70#092a40', 3], ['#2b3d4a#17222b', 4], ['#314a37#1c2c20', 5],
  ['#4e3932#2b1e1a', 6], ['#6d5f50#3f362d', 7], ['#4d4c36#2b2a1c', 5], ['#6d371c#3d1e0e', 6]
]);

export function binding(spine: string, dark: string): Cloth {
  const index = originalPairs.get((spine + dark).toLowerCase());
  return index === undefined ? [spine, dark] : CLOTHS[index].cloth;
}

const hex2 = (value: number) => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, '0');

function rgbOf(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function hslOf([r, g, b]: [number, number, number]): [number, number, number] {
  const [rf, gf, bf] = [r / 255, g / 255, b / 255];
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const lightness = (max + min) / 2;
  const spread = max - min;
  if (spread === 0) return [0, 0, lightness];
  const saturation = spread / (1 - Math.abs(2 * lightness - 1));
  let hue: number;
  if (max === rf) hue = ((gf - bf) / spread) % 6;
  else if (max === gf) hue = (bf - rf) / spread + 2;
  else hue = (rf - gf) / spread + 4;
  return [(hue * 60 + 360) % 360, saturation, lightness];
}

function hexOfHsl(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const second = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const base = lightness - chroma / 2;
  const [r, g, b] =
    hue < 60 ? [chroma, second, 0]
    : hue < 120 ? [second, chroma, 0]
    : hue < 180 ? [0, chroma, second]
    : hue < 240 ? [0, second, chroma]
    : hue < 300 ? [second, 0, chroma]
    : [chroma, 0, second];
  return `#${hex2((r + base) * 255)}${hex2((g + base) * 255)}${hex2((b + base) * 255)}`;
}

/**
 * Any colour as a book cloth: the same hue, deepened and calmed until the pale
 * title stamped on the spine reads clearly against it. null for text that is
 * not a #rrggbb colour.
 */
export function clothFrom(colour: string): Cloth | null {
  const rgb = rgbOf(colour);
  if (!rgb) return null;
  const [hue, saturation, lightness] = hslOf(rgb);
  const calm = Math.min(saturation, 0.62);
  const deep = Math.min(0.34, Math.max(0.16, lightness));
  return [hexOfHsl(hue, calm, deep), hexOfHsl(hue, calm, deep * 0.55)];
}

/**
 * A cloth that goes with a cover: the average colour of the picture, as cloth.
 * null when the browser will not hand the pixels over.
 */
export function clothFromPicture(picture: HTMLImageElement): Cloth | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 24;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let [r, g, b, weight] = [0, 0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3] / 255;
      r += data[i] * alpha;
      g += data[i + 1] * alpha;
      b += data[i + 2] * alpha;
      weight += alpha;
    }
    if (weight === 0) return null;
    return clothFrom(`#${hex2(r / weight)}${hex2(g / weight)}${hex2(b / weight)}`);
  } catch {
    return null;
  }
}

// ── Organic 3D Cover Posture ──

/** Deterministic 0..1 hash from a book id so each volume keeps its own posture across renders. */
function bookUnit(id: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 10000) / 10000;
}

/** Subtle cover posture for 3D cover grids and strips so volumes feel hand-placed rather than cloned. */
export function coverPostureFor(id: string): { tilt: number; yaw: number } {
  const tilt = Number(((bookUnit(id, 31) - 0.5) * 3.2).toFixed(2)); // -1.6° .. +1.6°
  const yaw = Number((18 + bookUnit(id, 79) * 8.5).toFixed(1)); // 18° .. 26.5°
  return { tilt, yaw };
}
