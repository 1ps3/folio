import { clamp, props, decor, type Piece, type RoomShelf } from './roomSchema';
import type { Placed } from './roomFlow';

export function edition(p: Placed) {
  const { id, pages } = p.book;
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const h = clamp(Math.round(165 + Math.sqrt(pages) + (hash % 27)), 164, 218);
  const w = clamp(Math.round(26 + Math.sqrt(pages) * 0.72), 28, 48);
  const styles = ['raised_hub', 'pasted_label', 'modern_cloth', 'ornamental'] as const;
  const style = p.binding_style ?? (w <= 34 ? 'chapbook' : styles[hash % 4]);
  return { ...p, h, w, style };
}

export type Edition = ReturnType<typeof edition>;
export interface Slot {
  x: number;
  y: number;
  w: number;
  h: number;
  k: number;
  left: number;
  lift: number;
  angle: number;
  length: number;
  level: number;
  stop?: number;
  above?: { start: number; length: number };
}
interface Block {
  w: number;
  h: number;
  books: Edition[];
  flat: boolean;
  lean: boolean;
  i?: number;
  angle?: number;
  join?: number;
  stop?: boolean;
}
export const projection = { dx: 16, dy: 10 };
const leanDegrees = 9,
  tilt = (leanDegrees * Math.PI) / 180,
  cs = Math.cos(tilt),
  sn = Math.sin(tilt);
export function packShelf(s: RoomShelf, books: Edition[], objects: Piece[], joined: boolean) {
  const layout = new Map<string, Slot>();
  // Split the ledge at fixed prop footprints. Fit projected silhouettes,
  // keeping the user's bottom-to-top reading order even on an imported shelf.
  const blocks: Block[] = [];
  for (const b of books) {
    const prev = blocks.at(-1),
      flat = b.pose === 'stack',
      lean = b.pose === 'lean';
    const w = flat ? b.h + projection.dx : lean ? b.w * cs + b.h * sn : b.pose === 'face' ? b.h * 0.662 : b.w;
    if (flat && prev?.flat && prev.h + b.w < 211) {
      prev.h += b.w;
      prev.books.push(b);
      prev.w = Math.max(prev.w, w);
    } else blocks.push({ w, h: flat ? b.w : b.h, books: [b], flat, lean });
  }
  if (!blocks.length) return layout;
  const margin = joined ? 27 : 17;
  let left = margin;
  const gaps: number[][] = [];
  for (const o of objects
    .filter((o) => o.shelf_id === s.id && (o.type in props || o.type === 'note'))
    .sort((a, b) => a.x - b.x)) {
    const rad = (decor[o.type][1] ?? 0) * o.scale * 0.48 + 4;
    if (Math.min(s.w - margin, o.x - rad) > left + 26) gaps.push([left, Math.min(s.w - margin, o.x - rad)]);
    left = Math.max(left, o.x + rad);
  }
  if (left < s.w - margin - 26) gaps.push([left, s.w - margin]);
  if (!gaps.length) gaps.push([margin, s.w - margin]);
  const gap = (block: Block) => (block.flat ? 11 : block.books[0].pose === 'face' ? 9 : 2);
  function fit(k: number) {
    let i = 0,
      x = gaps[0][0];
    for (const block of blocks) {
      while (x + block.w * k > gaps[i][1] + 0.1) {
        if (++i >= gaps.length) return false;
        x = gaps[i][0];
      }
      block.i = i;
      x += (block.w + gap(block)) * k;
    }
    return true;
  }
  let k = 1;
  while (!fit(k)) k *= 0.976;
  for (const [i, [l, r]] of gaps.entries()) {
    const row = blocks.filter((b) => b.i === i);
    if (!row.length) continue;
    // Resolve a run of parallel leans as one group. Contact occurs at the
    // lower of the support's head and the tilted book's high inner corner.
    for (let first = 0; first < row.length; first++) {
      if (!row[first].lean) continue;
      let end = first;
      while (row[end + 1]?.lean) end++;
      const prev = row[first - 1],
        next = row[end + 1];
      const left = prev && !prev.flat,
        right = next && !next.flat;
      const dir = left && (!right || prev.h >= next.h) ? -1 : 1;
      const at = dir < 0 ? first : end,
        anchor = row[at],
        support = dir < 0 ? prev : next;
      if (!left && !right) anchor.stop = true;
      else {
        const contact = Math.min(anchor.h * cs, support.h);
        row[dir < 0 ? first : end + 1].join = (contact * sn) / cs - anchor.h * sn;
      }
      for (let j = first; j <= end; j++) {
        row[j].angle = dir * leanDegrees;
        // Neighbouring tilted spines have a horizontal pitch of w / cos θ.
        if (j > first) {
          const near = dir > 0 ? row[j - 1] : row[j];
          row[j].join = near.books[0].w / cs - near.w;
        }
      }
      first = end;
    }
    const used = row.reduce((w, b, j) => w + b.w + (j ? (b.join ?? gap(row[j - 1])) : 0), 0);
    const free = Math.max(0, r - l - used * k),
      air = Math.min(free / (row.length + 1), 10);
    const spaces = row.filter((b, j) => j && b.join == null).length;
    let x = l + (free - spaces * air) / 2;
    row.forEach((block, j) => {
      if (j) x += block.join == null ? gap(row[j - 1]) * k + air : block.join * k;
      let lift = 0,
        offset = 0,
        length = block.w - projection.dx,
        below: Slot | undefined;
      block.books.forEach((b, t) => {
        const { flat, lean, angle = 0 } = block;
        if (t) {
          const prior = length;
          length = clamp(b.h, prior - Math.min(16, prior * 0.08), prior - Math.min(8, prior * 0.04));
          const step = (prior - length) * [0.42, 0.68, 0.28, 0.57][t % 4];
          offset += step;
          below!.above = { start: step, length };
        }
        const slot = x + offset * k,
          w = flat ? length + projection.dx : block.w;
        const h = flat ? b.w : lean ? b.h * cs + b.w * sn : b.h;
        // CSS scales about the foot too. Convert the projected slot's left
        // edge into the unscaled element position for that exact pivot.
        const left = angle < 0 ? slot + b.h * sn * k : angle > 0 ? slot + b.w * cs * k - b.w : slot;
        const p: Slot = {
          x: s.x + slot,
          y: s.y - 7 - lift - h * k,
          w: w * k,
          h: h * k,
          k,
          left,
          lift,
          angle,
          length,
          level: t
        };
        if (block.stop) p.stop = slot + w * k;
        layout.set(b.book.id, p);
        below = p;
        lift += h * k;
      });
      x += block.w * k;
    });
  }
  return layout;
}
