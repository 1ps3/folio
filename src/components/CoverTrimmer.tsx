import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_TRIM_ZOOM, cutCover, trimArea, viewOf, widestTrim } from '../cover';
import type { TrimView } from '../cover';

interface CoverTrimmerProps {
  /** A picture chosen on this device, or the address of the cover the book wears now. */
  picture: Blob | string;
  /** Called with the trimmed picture, a JPEG in the shape of a book's front. */
  onDone: (cover: Blob) => void;
  onCancel: () => void;
}

const UNREADABLE = 'That file could not be opened as a picture. Try a JPEG or PNG.';
const LOCKED = 'This picture cannot be trimmed here. Choose one from this device instead.';

/**
 * A 2:3 frame over a picture. Dragging moves the picture under the frame, the
 * slider (or a pinch, or the mouse wheel) zooms, and what shows in the frame
 * becomes the cover: the way to cut a banner or a white border off artwork.
 */
export const CoverTrimmer: React.FC<CoverTrimmerProps> = ({ picture, onDone, onCancel }) => {
  const [url, setUrl] = useState<string | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [view, setView] = useState<TrimView>({ centerX: 0, centerY: 0, zoom: 1 });
  const [frameWidth, setFrameWidth] = useState(0);
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    setSize(null);
    setProblem('');
    if (typeof picture === 'string') {
      setUrl(picture);
      return;
    }
    const objectUrl = URL.createObjectURL(picture);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [picture]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const measure = () => setFrameWidth(frame.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  // The trimmer is opened by a tap; the frame takes the keys from there on.
  useEffect(() => {
    frameRef.current?.focus({ preventScroll: true });
  }, []);

  /** Changes the view and pulls it back inside the picture, so a drag never runs past an edge. */
  const change = useCallback(
    (next: (current: TrimView) => TrimView) => {
      if (!size) return;
      setView((current) => viewOf(size.width, size.height, trimArea(size.width, size.height, next(current))));
    },
    [size]
  );
  const moveBy = (dx: number, dy: number) =>
    change((current) => ({ ...current, centerX: current.centerX + dx, centerY: current.centerY + dy }));
  const zoomTo = (zoom: number) => change((current) => ({ ...current, zoom }));

  const area = size ? trimArea(size.width, size.height, view) : null;
  // Screen pixels per picture pixel.
  const scale = area && frameWidth ? frameWidth / area.width : 0;

  // The wheel zooms. Registered by hand: React's own wheel listener may not stop the page from scrolling.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = Math.max(-240, Math.min(240, e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY));
      change((current) => ({ ...current, zoom: current.zoom * Math.exp(-delta * 0.0016) }));
    };
    frame.addEventListener('wheel', onWheel, { passive: false });
    return () => frame.removeEventListener('wheel', onWheel);
  }, [change]);

  // One finger (or the mouse) drags; two fingers pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);
  const spread = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pinch.current = pointers.current.size === 2 ? { distance: spread(), zoom: view.zoom } : null;
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const last = pointers.current.get(e.pointerId);
    if (!last || !scale) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const fingers = pointers.current.size;
    // With two fingers down, the point between them moves half as far as either finger.
    moveBy(-(e.clientX - last.x) / scale / fingers, -(e.clientY - last.y) / scale / fingers);
    if (fingers === 2 && pinch.current && pinch.current.distance > 0) {
      zoomTo((pinch.current.zoom * spread()) / pinch.current.distance);
    }
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    pinch.current = null;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!area) return;
    const step = area.width * 0.04;
    const moves: Record<string, () => void> = {
      ArrowLeft: () => moveBy(-step, 0),
      ArrowRight: () => moveBy(step, 0),
      ArrowUp: () => moveBy(0, -step),
      ArrowDown: () => moveBy(0, step),
      '+': () => zoomTo(view.zoom * 1.1),
      '=': () => zoomTo(view.zoom * 1.1),
      '-': () => zoomTo(view.zoom / 1.1)
    };
    const move = moves[e.key];
    if (!move) return;
    e.preventDefault();
    move();
  };

  const confirmTrim = async () => {
    const img = imgRef.current;
    if (!img || !area || saving) return;
    setSaving(true);
    try {
      onDone(await cutCover(img, area));
    } catch {
      setProblem(LOCKED);
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col items-center gap-3">
      <div
        ref={frameRef}
        role="group"
        tabIndex={0}
        aria-label="Cover trimming frame. Drag the picture to move it; the arrow keys nudge it and plus and minus zoom."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onKeyDown={onKeyDown}
        className="relative w-[232px] max-w-full aspect-[2/3] overflow-hidden rounded-[3px] bg-[#12110f] border border-[#f4f1ea]/20 touch-none select-none cursor-grab active:cursor-grabbing focus:outline-none focus-visible:border-[#e2729b]"
      >
        {url && !problem && (
          <img
            ref={imgRef}
            src={url}
            alt=""
            draggable={false}
            onLoad={(e) => {
              const { naturalWidth, naturalHeight } = e.currentTarget;
              if (!naturalWidth || !naturalHeight) return setProblem(UNREADABLE);
              setSize({ width: naturalWidth, height: naturalHeight });
              setView(widestTrim(naturalWidth, naturalHeight));
            }}
            onError={() => setProblem(UNREADABLE)}
            className="absolute left-0 top-0 max-w-none pointer-events-none"
            style={
              size && area && scale
                ? {
                    width: size.width * scale,
                    height: size.height * scale,
                    transform: `translate(${-area.x * scale}px, ${-area.y * scale}px)`
                  }
                : { opacity: 0 }
            }
          />
        )}
        {problem && (
          <p
            role="alert"
            className="absolute inset-0 m-0 grid place-items-center p-5 text-center font-mono-editorial text-[11px] leading-[15px] uppercase tracking-[0.08em] text-[#c9c4ba]"
          >
            {problem}
          </p>
        )}
      </div>

      <label className="w-[232px] max-w-full flex items-center gap-3 font-mono-editorial text-[10.5px] uppercase tracking-[0.1em] text-[#8f887d]">
        Zoom
        <input
          type="range"
          min={1}
          max={MAX_TRIM_ZOOM}
          step={0.01}
          value={view.zoom}
          onChange={(e) => zoomTo(Number(e.target.value))}
          disabled={!area || Boolean(problem)}
          className="flex-1 min-w-0 accent-[#e2729b]"
        />
      </label>

      <p className="m-0 max-w-[280px] text-center font-mono-editorial text-[10.5px] leading-[15px] uppercase tracking-[0.08em] text-[#6f6a62]">
        Drag the picture into place. What shows in the frame becomes the cover.
      </p>

      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          onClick={onCancel}
          className="min-h-10 bg-[#1e1d1b] hover:bg-[#262421] text-[#c9c4ba] text-[13px] px-4 rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={confirmTrim}
          disabled={!area || saving || Boolean(problem)}
          className="min-h-10 bg-[#a8385f] hover:bg-[#be436e] disabled:opacity-50 text-[#f4f1ea] text-[13px] font-medium px-4 rounded-lg border-0 cursor-pointer"
        >
          {saving ? 'Trimming…' : 'Use this cover'}
        </button>
      </div>
    </div>
  );
};
