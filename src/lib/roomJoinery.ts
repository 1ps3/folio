import { clamp, coord, type Pin, type Point, type Room, type RoomShelf } from './roomSchema';

const close = (a: number, b: number) => Math.abs(a - b) < 0.25;
export const grid = (v: number) => Math.round(v / 24) * 24;
const sameColumn = (a: RoomShelf, b: RoomShelf) => close(a.x, b.x) && close(a.w, b.w);

export function connects(a: RoomShelf, b: RoomShelf) {
  return (
    a.id !== b.id &&
    a.joinable &&
    b.joinable &&
    ((close(a.y, b.y) && (close(a.x + a.w, b.x) || close(b.x + b.w, a.x))) ||
      (sameColumn(a, b) && close(Math.abs(a.y - b.y), 288)))
  );
}

export function cabinetGroups(shelves: RoomShelf[]) {
  const waiting = new Set(shelves);
  const groups: RoomShelf[][] = [];
  for (const first of waiting) {
    const group = [first];
    waiting.delete(first);
    for (const a of group)
      for (const b of waiting) {
        if (!connects(a, b)) continue;
        waiting.delete(b);
        group.push(b);
      }
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

interface Trim {
  kind: 'post' | 'crown' | 'foot';
  axis: number;
  start: number;
  end: number;
  wood: string;
}
export function joinery(group: RoomShelf[]) {
  const segments: Trim[] = [];
  for (const s of group) {
    const { x, y, w, wood } = s;
    for (const axis of [x, x + w]) segments.push({ kind: 'post', axis, start: y - 254, end: y + 34, wood });
    for (const side of [-1, 1]) {
      if (group.some((t) => sameColumn(s, t) && close(t.y, y + 288 * side))) continue;
      segments.push({
        kind: side < 0 ? 'crown' : 'foot',
        axis: y + (side < 0 ? -254 : 34),
        start: x,
        end: x + w,
        wood
      });
    }
  }
  const merged: Trim[] = [];
  for (const line of segments.sort((a, b) => a.kind.localeCompare(b.kind) || a.axis - b.axis || a.start - b.start)) {
    const prev = merged.at(-1);
    if (prev && line.kind === prev.kind && close(line.axis, prev.axis) && line.start <= prev.end + 0.25) {
      prev.end = Math.max(prev.end, line.end);
    } else merged.push(line);
  }
  return merged.map(({ kind, axis, start, end, wood }) => ({
    kind,
    wood,
    ...(kind === 'post'
      ? { left: axis - 19, top: start - 3, width: 38, height: end - start + 6 }
      : {
          left: start - 24,
          top: axis - (kind === 'crown' ? 59 : 1),
          width: end - start + 48,
          height: kind === 'crown' ? 60 : 40
        })
  }));
}

export function position(room: Room, pin: Pin) {
  const s = room.shelves.find((t) => t.id === pin.shelf_id);
  return { x: (s?.x ?? 0) + pin.x, y: (s?.y ?? 0) + pin.y };
}

export function free(shelves: RoomShelf[], { x, y }: Point, w: number, rows = 1, except?: string) {
  return (
    Math.abs(x) <= 10000 &&
    y >= -10000 &&
    y + 288 * (rows - 1) <= 10000 &&
    shelves.every(
      (s) =>
        s.id === except ||
        s.x >= x + w - 0.25 ||
        s.x + s.w <= x + 0.25 ||
        s.y <= y - 288 + 0.25 ||
        s.y >= y + 288 * rows - 0.25
    )
  );
}

export function connectors(shelves: RoomShelf[], w: number, rows = 1, except?: string, adaptVertical = false) {
  const seen = new Set<string>();
  return shelves.flatMap((s) => {
    if (!s.joinable || s.id === except) return [];
    const vw = adaptVertical ? s.w : w;
    const options = [
      { x: s.x - w, y: s.y, w, side: 'Left', vertical: true, seam: s.x },
      { x: s.x + s.w, y: s.y, w, side: 'Right', vertical: true, seam: s.x + s.w },
      { x: s.x, y: s.y - 288 * rows, w: vw, side: 'Above', vertical: false, seam: s.y - 254 },
      { x: s.x, y: s.y + 288, w: vw, side: 'Below', vertical: false, seam: s.y + 34 }
    ];
    return options.filter((p) => {
      const key = `${p.x},${p.y},${p.w}`;
      if (seen.has(key) || (!p.vertical && !close(s.w, p.w)) || !free(shelves, p, p.w, rows, except)) return false;
      seen.add(key);
      return true;
    });
  });
}

export function align(room: Room, p: Point, zoom: number, moving?: RoomShelf, objectId?: string) {
  const xs: number[] = [],
    ys: number[] = [];
  for (const s of room.shelves)
    if (s.id !== moving?.id) {
      xs.push(s.x, s.x + s.w / 2, s.x + s.w);
      ys.push(s.y, s.y + 17, s.y + 34, s.y - 254, s.y - 110);
    }
  for (const o of room.objects)
    if (o.id !== objectId && (!moving || o.shelf_id !== moving.id)) {
      const q = position(room, o);
      xs.push(q.x);
      ys.push(q.y);
    }
  function match(v: number, targets: number[], width: number) {
    let d = 9 / zoom,
      value = grid(v),
      guide = value;
    for (const line of targets)
      for (const offset of [0, width / 2, width]) {
        const delta = Math.abs(line - offset - v);
        if (delta < d) {
          d = delta;
          value = line - offset;
          guide = line;
        }
      }
    return [coord(value), guide];
  }
  const [x, gx] = match(p.x, xs, moving?.w ?? 0);
  const [y, gy] = match(p.y, ys, moving ? 34 : 0);
  return { x, y, guides: { x: gx, y: gy } };
}

export function snapShelf(room: Room, s: RoomShelf, p: Point, zoom: number, snap: boolean, auto: boolean) {
  const distance = (t: Point) => Math.hypot(p.x - t.x, p.y - t.y);
  const best =
    auto && s.joinable ? connectors(room.shelves, s.w, 1, s.id).sort((a, b) => distance(a) - distance(b))[0] : null;
  const seam = best && distance(best) < clamp(40 / zoom, 29, 67) ? best : null;
  const aligned = snap ? align(room, p, zoom, s) : { x: coord(p.x), y: coord(p.y), guides: undefined };
  const { x, y } = seam ?? aligned;
  const next = { ...s, x, y };
  if (!auto && room.shelves.some((t) => connects(t, next))) next.joinable = false;
  return { next, seam, guides: seam ? undefined : aligned.guides };
}

// All editing operations below mutate a fresh draft, including its attachments.
export function resizeShelf(room: Room, s: RoomShelf, width: number, edge: 'left' | 'right') {
  const targetW = clamp(grid(width), 288, 624);
  const origin = { ...s };
  const rawDelta = targetW - origin.w;
  const group = cabinetGroups(room.shelves).find((g) => g.includes(s)) ?? [s];
  let minDelta = 288 - origin.w;
  let maxDelta = 624 - origin.w;
  for (const t of group) {
    if (edge === 'left' && (sameColumn(t, origin) || t.x + t.w <= origin.x + 0.25)) {
      minDelta = Math.max(minDelta, t.x - 10000);
      maxDelta = Math.min(maxDelta, t.x + 10000);
    } else if (edge === 'right' && !sameColumn(t, origin) && t.x >= origin.x + origin.w - 0.25) {
      minDelta = Math.max(minDelta, -10000 - t.x);
      maxDelta = Math.min(maxDelta, 10000 - t.x);
    }
  }
  if (minDelta > maxDelta) return;
  const delta = clamp(rawDelta, minDelta, maxDelta);
  if (delta === 0) return;
  const w = origin.w + delta;
  const pins = [...room.objects, ...room.strings.flatMap((c) => [c.a, c.b])];
  for (const t of group) {
    if (sameColumn(t, origin)) {
      if (edge === 'left') t.x = coord(t.x - delta);
      for (const pin of pins) if (pin.shelf_id === t.id) pin.x = coord((pin.x * w) / t.w);
      t.w = w;
    } else if (edge === 'left' && t.x + t.w <= origin.x + 0.25) t.x = coord(t.x - delta);
    else if (edge === 'right' && t.x >= origin.x + origin.w - 0.25) t.x = coord(t.x + delta);
  }
}

export function detachPins(room: Room, shelf: RoomShelf) {
  for (const pin of [...room.objects, ...room.strings.flatMap((c) => [c.a, c.b])]) {
    if (pin.shelf_id !== shelf.id) continue;
    pin.x = coord(shelf.x + pin.x);
    pin.y = coord(shelf.y + pin.y);
    pin.shelf_id = null;
  }
}
