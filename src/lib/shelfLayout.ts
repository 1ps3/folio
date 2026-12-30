import { getBook3DDimensions } from '../components/Book3D';
import type { Book } from '../types';
import type { BookPlacement, ShelfDesign } from './shelfExport';

export const GAPS = { compact: 4, standard: 6, airy: 10 };

/** Deterministic 0..1 hash from a book id so each volume keeps its own organic posture across renders. */
function bookUnit(id: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 10000) / 10000;
}

function spineTiltFor(id: string): number {
  const sign = bookUnit(id, 53) < 0.5 ? -1 : 1;
  return sign * (0.2 + bookUnit(id, 17));
}

interface ShelfSlotLayout {
  book: Book;
  bh: number;
  tilt: number;
  marginLeft: number;
}

export interface ShelfTierLayout {
  slots: ShelfSlotLayout[];
  remainingWidth: number;
  usedBookend: boolean;
}

const MIN_TOP_GAP = 2;

function marginForSpine(gap: number, prev: { bh: number; tilt: number } | null, curr: { bh: number; tilt: number }): number {
  const currRad = (curr.tilt * Math.PI) / 180;
  if (!prev) return curr.tilt < 0 ? Math.ceil(curr.bh * Math.sin(-currRad)) : 0;
  const h = Math.min(prev.bh, curr.bh);
  const prevTopRight = h * Math.sin((prev.tilt * Math.PI) / 180);
  const currTopLeft = h * Math.sin(currRad);
  return Math.max(0, Math.ceil(prevTopRight - currTopLeft - (gap - MIN_TOP_GAP)));
}

export function packShelfRows(
  list: Book[], shelfWidth: number, narrow: boolean, design: ShelfDesign, placements: Record<string, BookPlacement>
): ShelfTierLayout[] {
  const gap = GAPS[design.density];
  const rows: ShelfTierLayout[] = [];
  let current: ShelfSlotLayout[] = [];
  let used = 0;
  // 56 / 64px of travel plus four pixels for the gap beside a lifted book.
  const PULL_RESERVE = narrow ? 60 : 68;
  const maxRowWidth = Math.max(0, shelfWidth - PULL_RESERVE);

  const finalizeRow = () => {
    if (current.length === 0) return;
    const remaining = Math.max(0, maxRowWidth - used);
    const last = current[current.length - 1];
    // If decor is on and there is open space, place a sleek brass bookend snugly beside an upright last book.
    // Otherwise the last book can lean slightly toward its neighbor.
    let usedBookend = false;
    if (design.decor && remaining >= 48 && !last.book.lent_to) {
      usedBookend = true;
    } else if (current.length >= 2 && last.tilt && placements[last.book.id]?.lean_deg == null) {
      const prev = current[current.length - 2];
      const lean = Number((-1.2 - bookUnit(last.book.id, 97) * 0.8).toFixed(2));
      const leanMargin = marginForSpine(gap, prev, { bh: last.bh, tilt: lean });
      const extra = leanMargin - last.marginLeft;
      if (used + extra <= maxRowWidth) {
        last.tilt = lean;
        last.marginLeft = leanMargin;
        used += extra;
      }
    }
    rows.push({
      slots: current,
      remainingWidth: Math.max(0, maxRowWidth - used),
      usedBookend
    });
  };

  for (const b of list) {
    const { bh, bd, bw } = getBook3DDimensions('shelf', b.pages, narrow);
    const placement = placements[b.id];
    const face = !b.lent_to && placement?.display === 'face';
    const width = face ? bw + 6 : bd;
    const tilt = b.lent_to || face || !design.leaning ? 0
      : Math.max(-1.2, Math.min(1.2, placement?.lean_deg ?? spineTiltFor(b.id)));
    const prev = current.length > 0 ? current[current.length - 1] : null;
    const marginLeft = marginForSpine(gap, prev, { bh, tilt });
    const nextWidth = used + (prev ? gap : 0) + marginLeft + width;
    if (current.length > 0 && nextWidth > maxRowWidth) {
      finalizeRow();
      const firstMargin = marginForSpine(gap, null, { bh, tilt });
      current = [{ book: b, bh, tilt, marginLeft: firstMargin }];
      used = firstMargin + width;
    } else {
      current.push({ book: b, bh, tilt, marginLeft });
      used = nextWidth;
    }
  }
  finalizeRow();
  return rows;
}
