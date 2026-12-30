import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  TouchSensor,
  useDraggable,
  useSensor,
  useSensors
} from '@dnd-kit/core';
import type { DragStartEvent, Modifier, PointerSensorOptions } from '@dnd-kit/core';
import { getEventCoordinates } from '@dnd-kit/utilities';
import { Book3D } from './Book3D';
import { prefersReducedMotion } from '../motion';
import { isRealMove } from '../shelfOrder';
import type { DropTarget } from '../shelfOrder';
import type { Book } from '../types';

/** Mouse and pen. A finger is left to the TouchSensor, which waits for a long press. */
class MouseAndPenSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: (event: React.PointerEvent, options: PointerSensorOptions) =>
        event.nativeEvent.pointerType !== 'touch' && PointerSensor.activators[0].handler(event, options)
    }
  ];
}

const MOUSE_OPTIONS = { activationConstraint: { distance: 7 } };
const TOUCH_OPTIONS = { activationConstraint: { delay: 250, tolerance: 8 } };
// Only the page scrolls, and only up and down.
const AUTO_SCROLL = { threshold: { x: 0, y: 0.16 }, acceleration: 6 };

// The Left / Right buttons are the screen-reader way to reorder, so dnd-kit
// stays silent, and its hidden texts stay out of the bookcase.
const SILENT = {
  announcements: {
    onDragStart: () => undefined,
    onDragOver: () => undefined,
    onDragEnd: () => undefined,
    onDragCancel: () => undefined
  },
  screenReaderInstructions: { draggable: '' },
  container: document.body
};

// The copy hangs a little above the pointer, so the foot of the marker shows below it.
const LIFT: Modifier[] = [({ transform }) => ({ ...transform, y: transform.y - 24 })];
// Above every spine (up to 20), below the marker, and below the app's header and bottom bar (40).
const LIFTED_Z = 30;

const SETTLE = { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };

const SPINE_STYLE: React.CSSProperties = {
  touchAction: 'manipulation',
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none'
};

interface Point {
  x: number;
  y: number;
}

interface Landing {
  target: DropTarget;
  /** The marker's place, measured from the top left of the drag layer. */
  left: number;
  top: number;
  height: number;
}

/** How far a value lies outside a range; 0 inside it. */
const distanceTo = (value: number, from: number, to: number) => Math.max(from - value, value - to, 0);

/** The item whose distance is smallest; the first one wins a tie. */
function nearest<T>(items: T[], distance: (item: T) => number): T | undefined {
  let best: T | undefined;
  let bestDistance = Infinity;
  for (const item of items) {
    const d = distance(item);
    if (d < bestDistance) {
      best = item;
      bestDistance = d;
    }
  }
  return best;
}

const X_FORGIVENESS = 24;

/**
 * The gap a point falls in: nearest tier, nearest spine in it, then the half of
 * that spine. Everything is measured on the spot, so it holds while the page scrolls.
 * A horizontal forgiveness margin keeps edge drops steady when aiming at the first or last book.
 */
function findLanding(layer: HTMLElement, bookcase: HTMLElement, point: Point): Landing | null {
  const frame = bookcase.getBoundingClientRect();
  if (
    point.x < frame.left - X_FORGIVENESS ||
    point.x > frame.right + X_FORGIVENESS ||
    point.y < frame.top ||
    point.y > frame.bottom
  ) {
    return null;
  }
  const clampedX = Math.min(frame.right, Math.max(frame.left, point.x));

  const tier = nearest(Array.from(layer.querySelectorAll<HTMLElement>('[data-shelf-tier]')), (el) => {
    const r = el.getBoundingClientRect();
    return distanceTo(point.y, r.top, r.bottom);
  });
  if (!tier) return null;

  const spines = Array.from(tier.querySelectorAll<HTMLElement>('[data-book-id]')).map((el) => ({
    id: el.dataset.bookId ?? '',
    rect: el.getBoundingClientRect()
  }));
  const spine = nearest(spines, (s) => distanceTo(clampedX, s.rect.left, s.rect.right));
  if (!spine) return null;

  const side = clampedX < spine.rect.left + spine.rect.width / 2 ? 'before' : 'after';
  const index = spines.indexOf(spine);
  const left = spines[side === 'before' ? index - 1 : index];
  const right = spines[side === 'before' ? index : index + 1];
  // In the middle of the gap, or just outside the first or last spine of the tier.
  const x =
    left && right ? (left.rect.right + right.rect.left) / 2 : left ? left.rect.right + 4 : right.rect.left - 4;
  const height = Math.max(left?.rect.height ?? 0, right?.rect.height ?? 0);
  const origin = layer.getBoundingClientRect();
  return {
    target: { bookId: spine.id, side },
    left: x - 1 - origin.left,
    top: spine.rect.bottom - height - origin.top,
    height
  };
}

/**
 * Follows the pointer until it lifts, and keeps the page from scrolling under it
 * meanwhile. (dnd-kit does that for a finger, but not for a pen.) It listens
 * first, so the point is up to date when dnd-kit reports a move or a drop.
 */
function followPointer(onMove: (point: Point) => void): () => void {
  const listeners = new AbortController();
  const { signal } = listeners;
  const report = (e: Event) => {
    const point = getEventCoordinates(e);
    if (point) onMove(point);
  };
  const onPointer = (e: PointerEvent) => {
    if (!e.isPrimary) return;
    if (e.type !== 'pointercancel') report(e);
    if (e.type !== 'pointermove' && e.pointerType !== 'touch') listeners.abort();
  };
  const onTouchMove = (e: TouchEvent) => {
    if (e.cancelable) e.preventDefault();
    report(e);
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (e.touches.length === 0) listeners.abort();
  };
  window.addEventListener('pointermove', onPointer, { capture: true, signal });
  window.addEventListener('pointerup', onPointer, { capture: true, signal });
  window.addEventListener('pointercancel', onPointer, { capture: true, signal });
  window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false, signal });
  window.addEventListener('touchend', onTouchEnd, { capture: true, signal });
  window.addEventListener('touchcancel', onTouchEnd, { capture: true, signal });
  return () => listeners.abort();
}

interface ShelfSpineProps {
  display?: 'spine' | 'face';
  narrow?: boolean;
  book: Book;
  pulled: boolean;
  /** Organic lean in degrees on the shelf. */
  tilt?: number;
  /** Extra left spacing (px) so tilted spines never overlap their neighbor. */
  marginLeft?: number;
  /** Whether it is among the chosen books; undefined while nobody is choosing. */
  chosen?: boolean;
  /** Dragging makes no sense while the books stand in another order than on the shelf. */
  fixed?: boolean;
  /** Optional silk ribbon bookmark tone (bottom-only) when Currently Reading. */
  ribbonTone?: 'rose' | 'gold' | null;
  /** Highlighted during Shelf Roulette ("Pull one for me"). */
  rouletteLit?: boolean;
  onClick: () => void;
}

/** A spine on the shelf that can be picked up. The spine itself is the unified Book3D. */
export const ShelfSpine: React.FC<ShelfSpineProps> = ({
  book,
  display,
  narrow,
  pulled,
  tilt = 0,
  marginLeft = 0,
  chosen,
  fixed,
  ribbonTone = null,
  rouletteLit = false,
  onClick
}) => {
  const { setNodeRef, listeners, isDragging, active } = useDraggable({ id: book.id, disabled: fixed });
  return (
    <SpineBook
      book={book}
      display={display}
      narrow={narrow}
      pulled={pulled}
      tilt={chosen !== undefined || Boolean(book.lent_to) ? 0 : tilt}
      ribbonTone={ribbonTone}
      rouletteLit={rouletteLit}
      onClick={onClick}
      slotProps={{
        ref: setNodeRef,
        'data-book-id': book.id,
        ...(chosen !== undefined && { 'data-chosen': String(chosen), 'aria-pressed': chosen }),
        ...listeners
      }}
      slotStyle={{
        ...SPINE_STYLE,
        ...(marginLeft > 0 ? { marginLeft: pulled ? Math.max(marginLeft, 2) : marginLeft } : {}),
        opacity: isDragging ? 0.25 : undefined,
        outline: isDragging ? '1.5px dashed rgba(226, 114, 155, 0.45)' : undefined,
        outlineOffset: isDragging ? '-1px' : undefined,
        borderRadius: isDragging ? '3px' : undefined,
        // Spines the pointer passes over must not rise as if hovered.
        pointerEvents: active ? 'none' : undefined
      }}
    />
  );
};

type SpineBookProps = Omit<ShelfSpineProps, 'chosen' | 'fixed' | 'marginLeft'> &
  Pick<React.ComponentProps<typeof Book3D>, 'slotProps' | 'slotStyle'>;

const SpineBook: React.FC<SpineBookProps> = ({ book, tilt, ribbonTone, rouletteLit, ...rest }) => (
  <Book3D
    title={book.title}
    bookId={book.id}
    author={book.author}
    coverUrl={book.cover_url}
    spineColor={book.spine_color}
    spineDark={book.spine_dark}
    pages={book.pages}
    size="shelf"
    pose="spine"
    tilt={tilt}
    ribbonTone={book.lent_to ? null : ribbonTone}
    lentTo={book.lent_to}
    lentAt={book.lent_at}
    rouletteLit={rouletteLit}
    {...rest}
  />
);

interface ShelfDragLayerProps {
  narrow: boolean;
  placements: Record<string, { display: 'spine' | 'face' }>;
  /** The bookcase around the tiers. A drop outside it changes nothing. */
  bookcase: HTMLElement | null;
  /** The books on show, in order. */
  books: Book[];
  pulledId: string | null;
  onPlaceBook: (book: Book, target: DropTarget) => void;
  children: React.ReactNode;
}

/** Lets the spines inside it be dragged to another place: the lifted copy, the marker and the drop. */
export const ShelfDragLayer: React.FC<ShelfDragLayerProps> = ({
  bookcase,
  narrow,
  placements,
  books,
  pulledId,
  onPlaceBook,
  children
}) => {
  const sensors = useSensors(
    useSensor(MouseAndPenSensor, MOUSE_OPTIONS),
    useSensor(TouchSensor, TOUCH_OPTIONS)
  );
  const layerRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<Point | null>(null);
  const stopFollowing = useRef<(() => void) | undefined>(undefined);
  // The press that dragged a book must not also count as a click on one.
  const pressWasDrag = useRef(false);
  const [lifted, setLifted] = useState<Book | null>(null);
  const [landing, setLanding] = useState<Landing | null>(null);
  const [settle, setSettle] = useState(false);

  useEffect(() => () => stopFollowing.current?.(), []);

  const landingFor = (draggedId: string): Landing | null => {
    if (!layerRef.current || !bookcase || !pointer.current) return null;
    const found = findLanding(layerRef.current, bookcase, pointer.current);
    return found && isRealMove(books, draggedId, found.target) ? found : null;
  };

  const handleStart = ({ active, activatorEvent }: DragStartEvent) => {
    pressWasDrag.current = true;
    pointer.current = getEventCoordinates(activatorEvent);
    stopFollowing.current?.();
    stopFollowing.current = followPointer((point) => {
      pointer.current = point;
    });
    setLifted(books.find((b) => b.id === active.id) ?? null);
    setLanding(null);
  };

  const finish = useCallback((settles: boolean) => {
    stopFollowing.current?.();
    stopFollowing.current = undefined;
    setSettle(settles && !prefersReducedMotion());
    setLifted(null);
    setLanding(null);
  }, []);

  /** A book put back glides home, unless home has scrolled away: dnd-kit would jump the page there. */
  const putBack = useCallback(
    (id: string) => {
      const spine = layerRef.current?.querySelector(`[data-book-id="${CSS.escape(id)}"]`);
      const r = spine?.getBoundingClientRect();
      finish(Boolean(r && r.bottom > 0 && r.top < window.innerHeight));
    },
    [finish]
  );

  return (
    <DndContext
      sensors={sensors}
      autoScroll={AUTO_SCROLL}
      accessibility={SILENT}
      onDragStart={handleStart}
      onDragMove={({ active }) => {
        const next = landingFor(String(active.id));
        setLanding((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      }}
      onDragEnd={({ active }) => {
        const id = String(active.id);
        const book = books.find((b) => b.id === id);
        const place = landingFor(id);
        if (!book || !place) {
          putBack(id);
          return;
        }
        onPlaceBook(book, place.target);
        finish(true);
      }}
      onDragCancel={({ active }) => putBack(String(active.id))}
    >
      <div
        ref={layerRef}
        className="relative"
        onPointerDownCapture={() => {
          pressWasDrag.current = false;
        }}
        onClickCapture={(e) => {
          // A click from the keyboard has no press behind it (detail 0) and always counts.
          if (pressWasDrag.current && e.detail > 0) e.stopPropagation();
        }}
      >
        {children}
        {landing && (
          <div
            aria-hidden="true"
            data-shelf-marker=""
            className="absolute z-[31] w-[2px] rounded-full bg-[#e2729b] pointer-events-none"
            style={{
              left: landing.left,
              top: landing.top,
              height: landing.height,
              boxShadow: '0 0 10px 1px rgba(226, 114, 155, 0.55)'
            }}
          />
        )}
      </div>

      {createPortal(
        <DragOverlay dropAnimation={settle ? SETTLE : null} modifiers={LIFT} zIndex={LIFTED_Z}>
          {lifted && (
            <div
              style={{
                transform: prefersReducedMotion() ? undefined : 'scale(1.045) rotate(-1.5deg)',
                transformOrigin: 'center bottom',
                transition: prefersReducedMotion() ? 'none' : 'transform 140ms cubic-bezier(0.22, 1, 0.36, 1)',
                filter:
                  'drop-shadow(0 18px 24px rgba(0, 0, 0, 0.62)) drop-shadow(0 0 12px rgba(226, 114, 155, 0.28))'
              }}
            >
              <SpineBook
                book={lifted}
                display={placements[lifted.id]?.display}
                narrow={narrow}
                pulled={lifted.id === pulledId}
                onClick={() => undefined}
                slotProps={{ 'aria-hidden': true, tabIndex: -1 }}
                slotStyle={{ ...SPINE_STYLE, margin: 0, cursor: 'grabbing' }}
              />
            </div>
          )}
        </DragOverlay>,
        document.body
      )}
    </DndContext>
  );
};
