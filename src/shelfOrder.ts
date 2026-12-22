import type { Book } from './types';

/** Where a dragged book lands: always right before or right after one other book. */
export interface DropTarget {
  bookId: string;
  side: 'before' | 'after';
}

/** What a drop comes down to: the list to show at once, and where the server should put the book. */
export interface Placement {
  books: Book[];
  /** The moved book as it is after the drop. Its slot_index is the position to send. */
  book: Book;
  changesShelf: boolean;
}

/**
 * Whether dropping the book there would change anything. `visible` is the list
 * as the bookcase shows it: a filter may hide books that stand between two
 * visible ones, and the gap beside the book itself still has to count as its
 * own place.
 */
export function isRealMove(visible: Book[], draggedId: string, target: DropTarget): boolean {
  const from = visible.findIndex((b) => b.id === draggedId);
  const to = visible.findIndex((b) => b.id === target.bookId);
  if (from < 0 || to < 0 || from === to) return false;
  // Folio cannot shelve a book on "no shelf", so a book without one is no neighbour to join.
  if (!visible[to].shelf_id) return false;
  if (visible[from].shelf_id !== visible[to].shelf_id) return true;
  return target.side === 'before' ? from !== to - 1 : from !== to + 1;
}

/**
 * Moves a book beside another one, onto that book's shelf. `books` is the whole
 * library in the server's order (shelf by shelf, then by slot), and the result
 * is in that order too. Returns null when either book is gone.
 */
export function placeBeside(books: Book[], draggedId: string, target: DropTarget): Placement | null {
  const dragged = books.find((b) => b.id === draggedId);
  const neighbour = books.find((b) => b.id === target.bookId);
  if (!dragged || !neighbour || dragged === neighbour) return null;

  const order = books.filter((b) => b.id !== draggedId);
  const at = order.indexOf(neighbour) + (target.side === 'after' ? 1 : 0);
  order.splice(at, 0, {
    ...dragged,
    shelf_id: neighbour.shelf_id,
    shelf_name: neighbour.shelf_name,
    shelf_room: neighbour.shelf_room
  });

  // Number the shelf it left and the shelf it joined again, without gaps, as the server does.
  const nextSlot = new Map([
    [dragged.shelf_id, 0],
    [neighbour.shelf_id, 0]
  ]);
  const renumbered = order.map((b) => {
    const slot = nextSlot.get(b.shelf_id);
    if (slot === undefined) return b;
    nextSlot.set(b.shelf_id, slot + 1);
    return b.slot_index === slot ? b : { ...b, slot_index: slot };
  });

  return { books: renumbered, book: renumbered[at], changesShelf: dragged.shelf_id !== neighbour.shelf_id };
}
