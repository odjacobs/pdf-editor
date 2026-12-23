/**
 * The arithmetic of the "Prepare form" mode: aligning, sizing, snapping,
 * ordering and the panel's lists. No React and no DOM, so it can be tested.
 * Everything is in page space (points, y down).
 */
import type { FieldSummary, FieldType } from "../../engine/form-types";
import type { PageInfo, Point, Rect } from "../../engine/types";
import { handleDirection, type Handle } from "../edit/geometry";

/** Smallest width or height of a field, in points. */
export const MIN_FIELD = 6;

export interface Placed {
  id: number;
  bounds: Rect;
}

export type Alignment = "left" | "right" | "top" | "bottom" | "center" | "middle";
export type Direction = "horizontal" | "vertical";

const SIZES: Record<FieldType, Point> = {
  text: [150, 22],
  checkbox: [14, 14],
  radio: [14, 14],
  combo: [150, 22],
  list: [150, 66],
  button: [90, 24],
  signature: [180, 44],
};

export const defaultSize = (type: FieldType): Point => SIZES[type];

const same = (a: Rect, b: Rect) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);

/** Those of `next` that differ from what is in `fields`. */
export function changed(fields: readonly Placed[], next: readonly Placed[]): Placed[] {
  const was = new Map(fields.map((f) => [f.id, f.bounds]));
  return next.filter((n) => {
    const old = was.get(n.id);
    return !old || !same(old, n.bounds);
  });
}

const shifted = ([x0, y0, x1, y1]: Rect, dx: number, dy: number): Rect => [x0 + dx, y0 + dy, x1 + dx, y1 + dy];

/** The rectangle around them all; there must be at least one. */
export function union(rects: readonly Rect[]): Rect {
  return rects.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
}

/** The same size moved onto the page, cut only when it is larger than the page. */
export function clampInside([x0, y0, x1, y1]: Rect, page: PageInfo): Rect {
  const w = Math.min(x1 - x0, page.width);
  const h = Math.min(y1 - y0, page.height);
  const x = Math.min(page.width - w, Math.max(0, x0));
  const y = Math.min(page.height - h, Math.max(0, y0));
  return [x, y, x + w, y + h];
}

/** How far a group may go when asked to go (dx, dy): all of it stays on the page. */
export function clampShift(rects: readonly Rect[], dx: number, dy: number, page: PageInfo): Point {
  const [x0, y0, x1, y1] = union(rects);
  // A group already over an edge may come back, but goes no further out.
  const limit = (d: number, low: number, high: number) => Math.min(Math.max(0, high), Math.max(Math.min(0, low), d));
  return [limit(dx, -x0, page.width - x1) + 0, limit(dy, -y0, page.height - y1) + 0];
}

export const moveBy = (fields: readonly Placed[], dx: number, dy: number): Placed[] =>
  fields.map((f) => ({ id: f.id, bounds: shifted(f.bounds, dx, dy) }));

/** Drag a handle by (dx, dy): never under MIN_FIELD (or what it was), never inside out, never off the page. */
export function resizeField(bounds: Rect, handle: Handle, dx: number, dy: number, page: PageInfo): Rect {
  const next: Rect = [...bounds];
  const dir = handleDirection(handle);
  for (const axis of [0, 1] as const) {
    const side = dir[axis];
    const d = axis ? dy : dx;
    if (!side || !d) continue;
    const least = Math.min(MIN_FIELD, bounds[axis + 2] - bounds[axis]);
    const size = axis ? page.height : page.width;
    if (side < 0) next[axis] = Math.max(Math.min(0, bounds[axis]), Math.min(bounds[axis + 2] - least, bounds[axis] + d));
    else next[axis + 2] = Math.min(Math.max(size, bounds[axis + 2]), Math.max(bounds[axis] + least, bounds[axis + 2] + d));
  }
  return next;
}

/** A dragged-out rectangle made into a new field's: at least MIN_FIELD each way, on the page. */
export function newBounds([x0, y0, x1, y1]: Rect, page: PageInfo): Rect {
  return clampInside([x0, y0, Math.max(x1, x0 + MIN_FIELD), Math.max(y1, y0 + MIN_FIELD)], page);
}

/** A field of the usual size with its top-left corner at `at`, moved onto the page if need be. */
export function defaultBounds(type: FieldType, [x, y]: Point, page: PageInfo): Rect {
  const [w, h] = defaultSize(type);
  return clampInside([x, y, x + w, y + h], page);
}

/** Line the others up with the anchor (the primary field). Gives only what moves. */
export function align(fields: readonly Placed[], how: Alignment, anchorId: number): Placed[] {
  const anchor = fields.find((f) => f.id === anchorId);
  if (!anchor) return [];
  const [ax0, ay0, ax1, ay1] = anchor.bounds;
  return changed(
    fields,
    fields.map(({ id, bounds }) => {
      const [x0, y0, x1, y1] = bounds;
      const dx = how === "left" ? ax0 - x0 : how === "right" ? ax1 - x1 : how === "center" ? (ax0 + ax1 - x0 - x1) / 2 : 0;
      const dy = how === "top" ? ay0 - y0 : how === "bottom" ? ay1 - y1 : how === "middle" ? (ay0 + ay1 - y0 - y1) / 2 : 0;
      return { id, bounds: shifted(bounds, dx, dy) };
    }),
  );
}

/** Make the gaps between three or more equal, leaving the two at the ends where they are. */
export function distribute(fields: readonly Placed[], direction: Direction): Placed[] {
  if (fields.length < 3) return [];
  const a = direction === "horizontal" ? 0 : 1;
  const size = (f: Placed) => f.bounds[a + 2] - f.bounds[a];
  const order = [...fields].sort((p, q) => p.bounds[a] + p.bounds[a + 2] - (q.bounds[a] + q.bounds[a + 2]));
  const first = order[0];
  const last = order[order.length - 1];
  const between = order.slice(1, -1);
  const gap = (last.bounds[a] - first.bounds[a + 2] - between.reduce((n, f) => n + size(f), 0)) / (order.length - 1);
  let at = first.bounds[a + 2] + gap;
  const next = between.map((f) => {
    const d = at - f.bounds[a];
    at += size(f) + gap;
    return { id: f.id, bounds: shifted(f.bounds, a ? 0 : d, a ? d : 0) };
  });
  return changed(fields, next);
}

/** Give the others the anchor's width, height or both, keeping their top-left corners. */
export function sameSize(fields: readonly Placed[], what: "width" | "height" | "both", anchorId: number): Placed[] {
  const anchor = fields.find((f) => f.id === anchorId);
  if (!anchor) return [];
  const w = anchor.bounds[2] - anchor.bounds[0];
  const h = anchor.bounds[3] - anchor.bounds[1];
  return changed(
    fields,
    fields.map(({ id, bounds: [x0, y0, x1, y1] }) => ({
      id,
      bounds: [x0, y0, what === "height" ? x1 : x0 + w, what === "width" ? y1 : y0 + h] as Rect,
    })),
  );
}

// ---- Snapping ----------------------------------------------------------------

/** A line to show: at this x (a plumb line) or y (a level one). */
export interface Guide {
  axis: "x" | "y";
  at: number;
}

export interface Snap {
  dx: number;
  dy: number;
  guides: Guide[];
}

/** The two edges and the middle of a rectangle along an axis. */
const lines = (r: Rect, a: 0 | 1) => [r[a], (r[a] + r[a + 2]) / 2, r[a + 2]];

/** The smallest of the changes within tolerance, or null. */
const nearest = (changes: number[], tolerance: number) =>
  changes.reduce<number | null>(
    (best, d) => (Math.abs(d) <= tolerance && (best === null || Math.abs(d) < Math.abs(best)) ? d : best),
    null,
  );

/** The lines of `moved` that now lie on a line of another field. */
function guidesFor(moved: number[], others: readonly Rect[], a: 0 | 1): Guide[] {
  const targets = others.flatMap((o) => lines(o, a));
  const at = moved.filter((v) => targets.some((t) => Math.abs(t - v) < 1e-6));
  return [...new Set(at)].map((v) => ({ axis: a ? ("y" as const) : ("x" as const), at: v }));
}

/** What to add to a move so that edges and middles meet those of other fields. */
export function snap(moving: Rect, others: readonly Rect[], tolerance: number): Snap {
  const one = (a: 0 | 1) => {
    const mine = lines(moving, a);
    const d = nearest(
      others.flatMap((o) => lines(o, a).flatMap((t) => mine.map((m) => t - m))),
      tolerance,
    );
    return { d: d ?? 0, guides: d === null ? [] : guidesFor(mine.map((m) => m + d), others, a) };
  };
  const x = one(0);
  const y = one(1);
  return { dx: x.d, dy: y.d, guides: [...x.guides, ...y.guides] };
}

/**
 * The same for a resize by `handle`: `rect` is as dragged, and the result is what
 * to add to the moving edges. They also snap to the widths and heights of others.
 */
export function snapResize(rect: Rect, handle: Handle, others: readonly Rect[], tolerance: number): Snap {
  const dir = handleDirection(handle);
  const one = (a: 0 | 1) => {
    const side = dir[a];
    if (!side) return { d: 0, guides: [] as Guide[] };
    const edge = side < 0 ? rect[a] : rect[a + 2];
    const fixed = side < 0 ? rect[a + 2] : rect[a];
    const d = nearest(
      others.flatMap((o) => [
        ...lines(o, a).map((t) => t - edge),
        // The middle goes half as far as the edge.
        2 * ((o[a] + o[a + 2]) / 2 - (rect[a] + rect[a + 2]) / 2),
        fixed + side * (o[a + 2] - o[a]) - edge,
      ]),
      tolerance,
    );
    if (d === null) return { d: 0, guides: [] as Guide[] };
    const to = edge + d;
    const guides = guidesFor([to, (to + fixed) / 2], others, a);
    // A match of size alone has no line to meet: mark the edge that was moved.
    return { d, guides: guides.length ? guides : [{ axis: a ? ("y" as const) : ("x" as const), at: to }] };
  };
  const x = one(0);
  const y = one(1);
  return { dx: x.d, dy: y.d, guides: [...x.guides, ...y.guides] };
}

// ---- Selection and order -----------------------------------------------------

/** The fields a dragged-out rectangle touches. */
export function rubberBand(fields: readonly Placed[], [x0, y0, x1, y1]: Rect): number[] {
  return fields
    .filter(({ bounds: b }) => b[0] <= x1 && b[2] >= x0 && b[1] <= y1 && b[3] >= y0)
    .map((f) => f.id);
}

/** Add or remove one; what is added becomes the primary, at the end. */
export const toggled = (ids: readonly number[], id: number): number[] =>
  ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id];

/** Lines of fields across axis `a`, each in order along the other. */
function banded(fields: readonly Placed[], a: 0 | 1): number[] {
  const b = a ? 0 : 1;
  let left = [...fields].sort((p, q) => p.bounds[a] - q.bounds[a] || p.bounds[b] - q.bounds[b] || p.id - q.id);
  const out: number[] = [];
  while (left.length) {
    const lead = left[0].bounds;
    // Measured against the first of the line only, so that a staircase does not become one line.
    const inLine = ({ bounds }: Placed, i: number) => {
      const overlap = Math.min(lead[a + 2], bounds[a + 2]) - Math.max(lead[a], bounds[a]);
      return i === 0 || overlap > Math.min(lead[a + 2] - lead[a], bounds[a + 2] - bounds[a]) / 2;
    };
    const line = left.filter(inLine);
    left = left.filter((f) => !line.includes(f));
    out.push(...line.sort((p, q) => p.bounds[b] - q.bounds[b] || p.id - q.id).map((f) => f.id));
  }
  return out;
}

/** Top to bottom, then left to right within a row. */
export const rowOrder = (fields: readonly Placed[]) => banded(fields, 1);
/** Left to right, then top to bottom within a column. */
export const columnOrder = (fields: readonly Placed[]) => banded(fields, 0);

// ---- The panel's lists -------------------------------------------------------

export type PanelRow =
  | { kind: "page"; key: string; page: number; count: number }
  | { kind: "field"; key: string; page: number; field: FieldSummary };

export const fieldKey = (page: number, id: number) => `${page}:${id}`;

/** A heading for each page with fields, and under it those fields in tab order. */
export function panelRows(fields: readonly FieldSummary[], filter: string, pageCount: number): PanelRow[] {
  const wanted = filter.trim().toLowerCase();
  const kept = fields
    .filter((f) => f.page < pageCount && f.name.toLowerCase().includes(wanted))
    .sort((a, b) => a.page - b.page || a.tabIndex - b.tabIndex || a.id - b.id);
  const rows: PanelRow[] = [];
  let heading = null as Extract<PanelRow, { kind: "page" }> | null;
  for (const field of kept) {
    if (heading?.page !== field.page) {
      heading = { kind: "page", key: `p${field.page}`, page: field.page, count: 0 };
      rows.push(heading);
    }
    heading.count++;
    rows.push({ kind: "field", key: fieldKey(field.page, field.id), page: field.page, field });
  }
  return rows;
}

/** The list with the item at `from` taken out and put back at index `to`; null when nothing would move. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] | null {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return null;
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** Where to put the item at `from` when it is dropped before or after the one at `over`. */
export function dropIndex(from: number, over: number, after: boolean): number {
  const gap = over + (after ? 1 : 0);
  return gap > from ? gap - 1 : gap;
}

/**
 * The index of the name that typing `typed` goes to, looking from `from` round
 * to it again; -1 for none. A single letter, or the same one again, moves on.
 */
export function typeAhead(names: readonly (string | null)[], typed: string, from: number): number {
  let wanted = typed.toLowerCase();
  if (!wanted) return -1;
  if ([...wanted].every((c) => c === wanted[0])) wanted = wanted[0];
  const start = wanted.length === 1 ? from + 1 : from;
  for (let i = 0; i < names.length; i++) {
    const at = (((start + i) % names.length) + names.length) % names.length;
    if (names[at]?.toLowerCase().startsWith(wanted)) return at;
  }
  return -1;
}
