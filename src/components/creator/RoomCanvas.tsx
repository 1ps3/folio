import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type Ref
} from 'react';
import { Minus, Plus } from '@phosphor-icons/react';
import { align, cabinetGroups, connectors, position, resizeShelf, snapShelf } from '../../lib/roomJoinery';
import { moveBook, type Rows } from '../../lib/roomFlow';
import {
  clamp,
  coord,
  decor,
  props,
  type Decor,
  type Point,
  type Room,
  type RoomShelf,
  type Selection,
  type Furniture,
  type Pin
} from '../../lib/roomSchema';
import { RoomScene } from './RoomScene';
import { vars } from './RoomBooks';

export const isEditableTarget = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest('input,textarea,[contenteditable]:not([contenteditable=false])');

export const hasOpenOverlay = () =>
  Array.from(
    document.querySelectorAll('[role="dialog"],[aria-modal="true"],[data-folio-select-listbox],[role="menu"]')
  ).some((el) => el.getClientRects().length > 0);

export interface CameraActions {
  overview: () => void;
  focus: (s: RoomShelf) => void;
  zoom: (factor: number) => void;
  cancel: () => void;
  center: () => Point;
  placement: () => void;
}
type Camera = Point & { k: number };
type Tool = Furniture | 'pin' | null;
interface CanvasProps {
  ref: Ref<CameraActions>;
  room: Room;
  rows: Rows;
  active?: string;
  selected: Selection | null;
  editing: boolean;
  snap: boolean;
  auto: boolean;
  panel: boolean;
  panelKind?: string | null;
  panelInset?: number;
  focusShelf?: RoomShelf;
  tool: Tool;
  pin: Pin | null;
  choose: (s: Selection | null, moved?: RoomShelf) => void;
  commit: (r: Room) => boolean;
  place: (p: Point, exact?: boolean, width?: number) => void;
  spawn: (type: Decor, at?: Point) => void;
}
interface Gesture {
  from: Point;
  camera: Camera;
  item: Selection | null;
  edge?: 'left' | 'right';
  moved?: boolean;
  pinch?: number;
}
interface Preview {
  room: Room;
  guides?: Point;
  seam?: { vertical: boolean; seam: number; x: number; y: number };
  ghost?: Point;
  marker?: Point;
}
function bounds(room: Room) {
  const points = room.shelves.flatMap((s) => [
    { x: s.x - 35, y: s.y - 319 },
    { x: s.x + s.w + 35, y: s.y + 81 }
  ]);
  for (const o of room.objects) {
    const p = position(room, o);
    const w = (o.type === 'badge' || o.type === 'extra_plate' ? 155 : 81) * o.scale;
    points.push(
      { x: p.x - w, y: p.y - (o.type in props ? 210 : 92) * o.scale },
      { x: p.x + w, y: p.y + (o.type in props ? 0 : 92) * o.scale }
    );
  }
  for (const c of room.strings)
    for (const end of [c.a, c.b]) {
      const p = position(room, end);
      points.push(p, { x: p.x, y: p.y + c.sag + 14 });
    }
  if (!points.length) points.push({ x: 0, y: -300 }, { x: 456, y: 50 });
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, w: Math.max(150, Math.max(...xs) - x), h: Math.max(150, Math.max(...ys) - y) };
}
function target(el: EventTarget) {
  const node = (el as Element).closest<HTMLElement>('[data-kind]');
  return node?.dataset.id ? { kind: node.dataset.kind as Selection['kind'], id: node.dataset.id } : null;
}
interface PlacedSlot<T> {
  slot: T;
  left: number;
  top: number;
}
function deoverlapSlots<T extends { side: string }>(
  items: Array<{ slot: T; x: number; y: number }>,
  compact: boolean
): PlacedSlot<T>[] {
  if (items.length <= 1) {
    return items.map(({ slot, x, y }) => ({ slot, left: x, top: y }));
  }
  const gap = compact ? 8 : 6;
  const nodes = items.map(({ slot, x, y }) => {
    const labelLen = slot.side.length + 2;
    return {
      slot,
      x,
      y,
      w: Math.max(54, labelLen * 8 + 26),
      h: 46
    };
  });
  for (let iter = 0; iter < 48; iter++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const minDx = (a.w + b.w) / 2 + gap;
        const minDy = (a.h + b.h) / 2 + gap;
        const ox = minDx - Math.abs(dx);
        const oy = minDy - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          moved = true;
          if (ox < oy) {
            const dir = dx === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dx);
            const shift = ox / 2 + 0.5;
            a.x -= dir * shift;
            b.x += dir * shift;
          } else {
            const dir = dy === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dy);
            const shift = oy / 2 + 0.5;
            a.y -= dir * shift;
            b.y += dir * shift;
          }
        }
      }
    }
    if (!moved) break;
  }
  return nodes.map(({ slot, x, y }) => ({ slot, left: x, top: y }));
}
export function RoomCanvas({
  ref,
  room,
  rows,
  active,
  selected,
  editing,
  snap,
  auto,
  panel,
  panelKind = null,
  panelInset = 0,
  focusShelf,
  tool,
  pin,
  choose,
  commit,
  place,
  spawn
}: CanvasProps) {
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 1, h: 1 });
  const [cam, setCam] = useState<Camera>({ x: 0, y: 0, k: 1 });
  const camera = useRef(cam),
    animation = useRef(0),
    gesture = useRef<Gesture | null>(null);
  const space = useRef(false),
    panning = useRef(false),
    spacePanned = useRef(false),
    fingers = useRef(new Map<number, Point>());
  const [preview, setPreview] = useState<Preview | null>(null);
  const pending = useRef<Preview | null>(null);
  const syncPanning = () => stage.current?.classList.toggle('panning', space.current || panning.current);
  const blurControls = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.fc-root')) active.blur();
  };
  const box = useMemo(() => bounds(room), [room]);
  const screen = (p: Point) => ({ left: p.x * cam.k + cam.x, top: p.y * cam.k + cam.y });
  const world = (p: Point, c = camera.current) => ({ x: (p.x - c.x) / c.k, y: (p.y - c.y) / c.k });
  const paint = (c: Camera) => {
    camera.current = c;
    setCam(c);
  };
  const middle = () => ({ x: size.w / 2, y: size.h / 2 });
  const local = (e: { clientX: number; clientY: number }) => {
    const rect = stage.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  function fly(to: Camera, instant = false) {
    cancelAnimationFrame(animation.current);
    if (instant || matchMedia('(prefers-reduced-motion:reduce)').matches) return paint(to);
    const start = performance.now(),
      from = camera.current;
    function frame(time: number) {
      const t = 1 - Math.pow(1 - clamp((time - start) / 420, 0, 1), 3);
      paint({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, k: from.k + (to.k - from.k) * t });
      if (t < 1) animation.current = requestAnimationFrame(frame);
    }
    animation.current = requestAnimationFrame(frame);
  }
  function frame(
    x: number,
    y: number,
    w: number,
    h: number,
    instant = false,
    isFocus = false,
    reserveBottom?: number
  ) {
    const mobile = window.innerWidth < 768;
    const width = Math.max(130, size.w - (isFocus && panel && !mobile ? 320 : 0));
    const compactHeight = mobile && size.h < 420;
    const top = editing ? (compactHeight ? 56 : 70) : 72;
    const defaultBottom =
      isFocus && panel && mobile
        ? Math.max(panelInset > 0 ? panelInset + 22 : 74 + size.h * 0.46 + 22, 93)
        : 93;
    const bottom = reserveBottom ?? defaultBottom;
    const height = Math.max(56, size.h - top - bottom);
    const k = clamp(Math.min((width - 34) / w, height / h), 0.012, isFocus ? 2 : 1.22);
    fly({ x: width / 2 - x * k, y: top + height / 2 - y * k, k }, instant);
  }
  function overview(instant = false) {
    frame(box.x + box.w / 2, box.y + box.h / 2, box.w, box.h, instant);
  }
  function focus(s: RoomShelf, instant = false) {
    if (size.w < 520 && !panel && !editing) {
      const group = cabinetGroups(room.shelves).find((g) => g.includes(s));
      const column = group?.filter((t) => Math.abs(s.x - t.x) < 0.25 && Math.abs(t.w - s.w) < 0.25);
      if (column?.length === 2) {
        frame(s.x + s.w / 2, Math.min(...column.map((t) => t.y)) + 23, s.w + 24, 688, instant, true);
        return;
      }
    }
    frame(s.x + s.w / 2, s.y - 110, s.w + 56, 316, instant, true);
  }
  function placement() {
    if (size.w < 640) {
      const anchor =
        (focusShelf?.joinable ? focusShelf : null) ??
        (activeShelf?.joinable ? activeShelf : null) ??
        room.shelves.find((s) => s.joinable) ??
        focusShelf ??
        room.shelves[0];
      if (anchor) {
        frame(anchor.x + anchor.w / 2, anchor.y - 105, anchor.w + 680, 1016, false, false, 148);
        return;
      }
    }
    frame(box.x + box.w / 2, box.y + box.h / 2, box.w + 860, box.h + 600);
  }
  function zoom(factor: number, at = middle(), direct = false) {
    const p = world(at),
      k = clamp(camera.current.k * factor, 0.012, 4);
    fly({ x: at.x - p.x * k, y: at.y - p.y * k, k }, direct);
  }
  function cancel() {
    gesture.current = null;
    panning.current = false;
    fingers.current.clear();
    pending.current = null;
    setPreview(null);
    syncPanning();
  }
  useImperativeHandle(ref, () => ({ overview, focus, zoom, cancel, placement, center: () => world(middle()) }));
  useLayoutEffect(() => {
    const el = stage.current!;
    const resize = () =>
      setSize((prev) => (prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }));
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      userInteractedRef.current = true;
      zoom(Math.exp(-clamp(e.deltaY, -120, 120) * 0.0024), local(e), true);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    const key = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const inStage =
        e.target === document.body ||
        e.target === document.documentElement ||
        (e.target instanceof Element && !!e.target.closest('.fc-stage'));
      if (e.type === 'keyup') {
        const shouldPrevent = panning.current || spacePanned.current || (space.current && inStage);
        space.current = false;
        spacePanned.current = false;
        syncPanning();
        if (shouldPrevent) e.preventDefault();
        return;
      }
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        isEditableTarget(e.target) ||
        hasOpenOverlay()
      ) {
        space.current = false;
        syncPanning();
        return;
      }
      space.current = true;
      syncPanning();
      if (panning.current || inStage || (e.repeat && e.target instanceof Element && !!e.target.closest('.fc-root'))) {
        e.preventDefault();
        if (e.repeat) {
          spacePanned.current = true;
          blurControls();
        }
      }
    };
    const blur = () => {
      space.current = false;
      spacePanned.current = false;
      cancel();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', key);
    window.addEventListener('blur', blur);
    return () => {
      cancelAnimationFrame(animation.current);
      observer.disconnect();
      el.classList.remove('panning');
      el.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', key);
      window.removeEventListener('blur', blur);
    };
  }, []);
  const activeShelf = room.shelves.find((s) => rows.get(s.id)?.some((p) => p.book_ref === active));
  const initializedRef = useRef(false);
  const initialActiveFocusedRef = useRef(false);
  const userInteractedRef = useRef(false);
  const prevPresetRef = useRef(room.preset_id);
  const prevSizeWRef = useRef(size.w);
  const prevSizeHRef = useRef(size.h);
  const prevPanelKindRef = useRef<string | null>(panelKind);
  const prevPanelInsetRef = useRef(panelInset);
  const prevFocusShelfIdRef = useRef<string | undefined>(focusShelf?.id);

  // Reframe on initial mount, preset switch, exact width changes (rotations, foldables, desktop resizes),
  // or async activeShelf arrival on narrow viewports before user interaction—never on size.h-only changes (e.g. IME).
  useLayoutEffect(() => {
    if (size.w <= 1 || size.h <= 1) return;
    const presetChanged = prevPresetRef.current !== room.preset_id;
    const widthChanged = prevSizeWRef.current !== size.w;
    if (presetChanged) {
      initialActiveFocusedRef.current = false;
      userInteractedRef.current = false;
    }
    const needsInitialActiveFocus =
      size.w < 520 &&
      !editing &&
      !!activeShelf &&
      !initialActiveFocusedRef.current &&
      !userInteractedRef.current;
    const shouldReframe =
      !initializedRef.current || presetChanged || widthChanged || needsInitialActiveFocus;
    if (!shouldReframe) return;
    initializedRef.current = true;
    prevPresetRef.current = room.preset_id;
    prevSizeWRef.current = size.w;
    if (editing && focusShelf && (selected || panel)) {
      focus(focusShelf, true);
    } else if (size.w < 520 && !editing && activeShelf) {
      initialActiveFocusedRef.current = true;
      focus(activeShelf, true);
    } else {
      overview(true);
    }
  }, [size.w, size.h, room.preset_id, activeShelf?.id]);

  // Keep selected/active shelf cleanly framed above .fc-panel on mobile when panel opens/switches or viewport height / panelInset changes.
  useLayoutEffect(() => {
    const heightChanged = prevSizeHRef.current !== size.h;
    const panelKindChanged = prevPanelKindRef.current !== panelKind;
    const panelInsetChanged = prevPanelInsetRef.current !== panelInset;
    const shelfChanged = prevFocusShelfIdRef.current !== focusShelf?.id;
    prevSizeHRef.current = size.h;
    prevPanelKindRef.current = panelKind;
    prevPanelInsetRef.current = panelInset;
    prevFocusShelfIdRef.current = focusShelf?.id;

    if (!initializedRef.current || size.w <= 1 || size.h <= 1 || !editing || !focusShelf) return;
    const mobile = window.innerWidth < 768;
    const isInspectPanel = panelKind === 'lights' || panelKind === 'finish' || panelKind === 'inspect';

    if (mobile && isInspectPanel && (panelKindChanged || panelInsetChanged || shelfChanged || heightChanged)) {
      focus(focusShelf, heightChanged || panelInsetChanged);
    } else if (heightChanged && selected) {
      focus(focusShelf, true);
    }
  }, [editing, panelKind, panelInset, focusShelf?.id, size.h, selected?.kind, selected?.id]);

  useEffect(() => {
    if (editing) userInteractedRef.current = true;
    cancel();
  }, [editing, tool]);

  function pinch() {
    const [a, b] = [...fingers.current.values()];
    return { from: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, pinch: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }
  function start(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.button !== 1) return;
    cancelAnimationFrame(animation.current);
    const from = local(e);
    fingers.current.set(e.pointerId, from);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (fingers.current.size > 1) {
      gesture.current = { ...pinch(), camera: camera.current, item: null, moved: true };
      pending.current = null;
      setPreview(null);
      return;
    }
    if (space.current || e.button === 1) {
      blurControls();
      panning.current = true;
      if (space.current) spacePanned.current = true;
      syncPanning();
    }
    const item = space.current || e.button === 1 || tool ? null : target(e.target);
    const edge = (e.target as HTMLElement).dataset.edge as Gesture['edge'];
    gesture.current = { from, camera: camera.current, item, edge };
  }

  function drag(item: Selection, g: Gesture, p: Point, dx: number, dy: number): Preview {
    const draft = structuredClone(room);
    if (item.kind === 'shelf') {
      const s = draft.shelves.find((t) => t.id === item.id);
      if (!s) return { room: draft };
      if (g.edge) {
        resizeShelf(draft, s, s.w + (g.edge === 'left' ? -dx : dx), g.edge);
        return { room: draft, guides: { x: g.edge === 'left' ? s.x : s.x + s.w, y: s.y } };
      }
      const { next, seam, guides } = snapShelf(draft, s, { x: s.x + dx, y: s.y + dy }, cam.k, snap, auto);
      Object.assign(s, next);
      return { room: draft, guides, seam: seam ?? undefined };
    }
    if (item.kind === 'object') {
      const o = draft.objects.find((t) => t.id === item.id);
      if (!o) return { room: draft };
      const source = position(draft, o);
      const q = { x: source.x + dx, y: source.y + dy };
      const a = snap ? align(draft, q, cam.k, undefined, o.id) : { ...q, guides: undefined };
      const prop = o.type in props;
      const near = room.shelves
        .filter((s) => q.x >= s.x - 20 && q.x <= s.x + s.w + 20 && Math.abs(q.y - s.y) < (prop ? 132 : 37))
        .sort((u, v) => {
          const du = Math.hypot(Math.max(u.x - q.x, 0, q.x - (u.x + u.w)), q.y - u.y);
          const dv = Math.hypot(Math.max(v.x - q.x, 0, q.x - (v.x + v.w)), q.y - v.y);
          return (
            du - dv ||
            Math.hypot(q.x - (u.x + u.w / 2), q.y - u.y) - Math.hypot(q.x - (v.x + v.w / 2), q.y - v.y)
          );
        })[0];
      const crown =
        snap &&
        o.type === 'extra_plate' &&
        cabinetGroups(room.shelves)
          .flat()
          .find(
            (s) =>
              q.x >= s.x &&
              q.x <= s.x + s.w &&
              Math.abs(q.y - s.y + 284) < 27 &&
              !room.shelves.some(
                (t) => Math.abs(t.x - s.x) < 0.25 && Math.abs(t.w - s.w) < 0.25 && Math.abs(t.y - s.y + 288) < 0.25
              )
          );
      const s = crown || near;
      o.shelf_id = s?.id ?? null;
      o.x = s ? clamp(a.x - s.x, 0, s.w) : coord(a.x);
      o.y = s ? (crown ? -284 : prop ? 0 : 17) : coord(a.y);
      return { room: draft, guides: s ? position(draft, o) : a.guides };
    }
    if (item.kind === 'book') {
      const s = room.shelves
        .filter((t) => p.x >= t.x - 12 && p.x <= t.x + t.w + 12 && p.y >= t.y - 254 && p.y <= t.y + 46)
        .sort((u, v) => {
          const du = Math.hypot(Math.max(u.x - p.x, 0, p.x - (u.x + u.w)), Math.max(u.y - 254 - p.y, 0, p.y - u.y));
          const dv = Math.hypot(Math.max(v.x - p.x, 0, p.x - (v.x + v.w)), Math.max(v.y - 254 - p.y, 0, p.y - v.y));
          return (
            du - dv ||
            Math.hypot(p.x - (u.x + u.w / 2), p.y - (u.y - 105)) -
              Math.hypot(p.x - (v.x + v.w / 2), p.y - (v.y - 105))
          );
        })[0];
      const b = [...rows.values()].flat().find((t) => t.book_ref === item.id);
      if (!b) return { room: draft };
      let before: string | undefined, marker: Point | undefined;
      if (s) {
        const tier = Array.from(stage.current!.querySelectorAll<HTMLElement>('.shelf')).find(
          (t) => t.dataset.id === s.id
        );
        for (const el of tier?.querySelectorAll<HTMLElement>('.volume') ?? []) {
          if (el.dataset.id === item.id) continue;
          const r = el.getBoundingClientRect(),
            q = world(local({ clientX: r.left, clientY: r.top }));
          if (p.x < q.x + r.width / 2 / cam.k) {
            before = el.dataset.id;
            marker = { x: q.x, y: s.y };
            break;
          }
        }
        marker ??= { x: s.x + s.w - 24, y: s.y };
      }
      moveBook(draft, rows, b, s?.id ?? null, before);
      return { room: draft, marker, ghost: p };
    }
    return { room: draft };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || !fingers.current.has(e.pointerId)) return;
    const p = local(e);
    fingers.current.set(e.pointerId, p);
    if (g.pinch) {
      userInteractedRef.current = true;
      const pair = pinch(),
        k = clamp((g.camera.k * pair.pinch) / g.pinch, 0.012, 4),
        q = world(g.from, g.camera);
      paint({ x: pair.from.x - q.x * k, y: pair.from.y - q.y * k, k });
      return;
    }
    const dx = p.x - g.from.x,
      dy = p.y - g.from.y;
    if (!g.moved && Math.hypot(dx, dy) < 5) return;
    g.moved = true;
    if (!editing || !g.item || g.item.kind === 'string') {
      userInteractedRef.current = true;
      if (!panning.current) {
        blurControls();
        panning.current = true;
        if (space.current) spacePanned.current = true;
        syncPanning();
      }
      paint({ ...g.camera, x: g.camera.x + dx, y: g.camera.y + dy });
      return;
    }
    pending.current = drag(g.item, g, world(p), dx / g.camera.k, dy / g.camera.k);
    setPreview(pending.current);
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g) return;
    if (g.pinch) {
      cancel();
      return;
    }
    if (pending.current) {
      const result = pending.current.room;
      if (commit(result)) {
        choose(
          g.item,
          result.shelves.find((s) => s.id === g.item?.id)
        );
      }
    } else if (!g.moved) {
      if (tool) place(world(local(e)));
      else choose(g.item);
    }
    cancel();
  }
  function drop(e: React.DragEvent) {
    if (!editing) return;
    const at = world(local(e));
    const type = e.dataTransfer.getData('application/x-folio-prop') as Decor;
    const id = e.dataTransfer.getData('application/x-folio-copy');
    if (Object.hasOwn(decor, type)) spawn(type, at);
    else if (id && rows.get(null)?.some((p) => p.book_ref === id)) {
      const item = { kind: 'book' as const, id };
      const result = drag(item, { item, camera: camera.current, from: at }, at, 0, 0);
      if (result.marker && commit(result.room)) choose(item);
    }
  }
  const shown = preview?.room ?? room;
  const slots =
    tool && tool !== 'pin' && tool !== 'stack' && auto
      ? connectors(room.shelves, 456, tool === 'bay' ? 2 : 1, undefined, true)
      : [];
  const placedSlots = deoverlapSlots(
    slots.map((p) => {
      const pos = screen({ x: p.x + p.w / 2, y: p.y - 105 });
      return { slot: p, x: pos.left, y: pos.top };
    }),
    size.w < 640
  );
  const pinAt = pin && position(room, pin);
  const scale = Math.min(140 / box.w, 66 / box.h);
  const mx = (x: number) => 75 + (x - box.x - box.w / 2) * scale,
    my = (y: number) => 38 + (y - box.y - box.h / 2) * scale;
  function navigate(e: PointerEvent<SVGSVGElement>) {
    userInteractedRef.current = true;
    const r = e.currentTarget.getBoundingClientRect();
    const x = box.x + box.w / 2 + (((e.clientX - r.left) / r.width - 0.5) * 150) / scale;
    const y = box.y + box.h / 2 + (((e.clientY - r.top) / r.height - 0.5) * 76) / scale;
    fly({ x: size.w / 2 - x * cam.k, y: size.h / 2 - y * cam.k, k: cam.k }, true);
  }
  const seam = preview?.seam;
  return (
    <>
      <div
        ref={stage}
        className={'fc-stage ' + (room.wall.finish === 'smoked_walnut' ? 'panelled' : '')}
        aria-label="Library canvas"
        style={vars({ '--wall': room.wall.tint })}
        onDrop={drop}
        onDragOver={(e) => {
          if (
            editing &&
            e.dataTransfer.types.some((t) => t === 'application/x-folio-prop' || t === 'application/x-folio-copy')
          )
            e.preventDefault();
        }}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onDoubleClick={(e) => {
          if (!target(e.target)) {
            userInteractedRef.current = true;
            zoom(1.45, local(e));
          }
        }}
        onClick={(e) => {
          if (!e.detail) choose(target(e.target));
        }}
      >
        {editing && snap && (
          <div
            className="fc-grid"
            style={{
              backgroundSize: Math.max(5, 24 * cam.k) + 'px ' + Math.max(5, 24 * cam.k) + 'px',
              backgroundPosition: `${cam.x - 12 * cam.k}px ${cam.y - 12 * cam.k}px`
            }}
          />
        )}
        <div
          className="fc-world"
          style={vars({ transform: `translate3d(${cam.x}px,${cam.y}px,0) scale(${cam.k})`, '--inv': 1 / cam.k })}
        >
          <RoomScene room={shown} rows={rows} active={active} selected={selected} editing={editing} />
        </div>
      </div>
      <div className="fc-vignette" />
      <div className="fc-guides">
        {preview?.guides && (
          <>
            <i className="rule v" style={{ left: screen(preview.guides).left }} />
            <i className="rule h" style={{ top: screen(preview.guides).top }} />
          </>
        )}
        {seam && (
          <i
            className="rule seam"
            style={
              seam.vertical
                ? { ...screen({ x: seam.seam, y: seam.y - 254 }), height: 288 * cam.k }
                : {
                    ...screen({ x: seam.x, y: seam.seam }),
                    height: 3,
                    width: (shown.shelves.find((s) => s.id === gesture.current?.item?.id)?.w ?? 456) * cam.k
                  }
            }
          />
        )}
        {preview?.marker && <i className="fc-insertion" style={{ ...screen(preview.marker), height: 180 * cam.k }} />}
        {preview?.ghost && (
          <span className="fc-ghost" style={screen(preview.ghost)}>
            {preview.marker ? 'Place here' : 'Unshelve'}
          </span>
        )}
      </div>
      <div className="fc-slots">
        {pinAt && <i className="pin" style={screen(pinAt)} />}
        {placedSlots.map(({ slot: p, left, top }) => (
          <button
            key={`${p.x},${p.y},${p.w}`}
            className="slot"
            style={{ left, top }}
            onClick={() => place(p, true, p.w)}
          >
            + {p.side}
          </button>
        ))}
      </div>
      {!editing && !panel && (
        <div className="fc-jumps">
          {room.shelves.map((s) => (
            <button
              key={s.id}
              className="glass"
              onClick={() => {
                userInteractedRef.current = true;
                focus(s);
              }}
            >
              {s.name || 'Untitled'}
            </button>
          ))}
        </div>
      )}
      <div className="fc-zoom bar glass">
        <button
          className="btn solo"
          aria-label="Zoom out"
          onClick={() => {
            userInteractedRef.current = true;
            zoom(0.8);
          }}
        >
          <Minus />
        </button>
        <button
          className="fc-level"
          onClick={() => {
            userInteractedRef.current = true;
            zoom(1 / cam.k);
          }}
        >
          {Math.round(cam.k * 100)}%
        </button>
        <button
          className="btn solo"
          aria-label="Zoom in"
          onClick={() => {
            userInteractedRef.current = true;
            zoom(1.25);
          }}
        >
          <Plus />
        </button>
      </div>
      <div className="fc-map glass" aria-label="Library minimap">
        <svg
          viewBox="0 0 150 76"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            navigate(e);
          }}
          onPointerMove={(e) => {
            if (e.buttons) navigate(e);
          }}
        >
          {shown.shelves.map((s) => (
            <rect
              key={s.id}
              x={mx(s.x)}
              y={my(s.y - 254)}
              width={s.w * scale}
              height={268 * scale}
              fill={s.wood}
              stroke="#dab684"
              strokeWidth=".7"
            />
          ))}
          {shown.shelves
            .filter((s) => rows.get(s.id)?.some((p) => p.book_ref === active))
            .map((s) => (
              <circle key={s.id} className="beacon" cx={mx(s.x + s.w / 2)} cy={my(s.y - 105)} r="3" />
            ))}
          <rect
            className="window"
            x={mx(-cam.x / cam.k)}
            y={my(-cam.y / cam.k)}
            width={(size.w * scale) / cam.k}
            height={(size.h * scale) / cam.k}
          />
        </svg>
      </div>
    </>
  );
}
