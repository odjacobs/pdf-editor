/**
 * The arithmetic of the editing overlays: matrices, resizing by handles,
 * cropping and which box a click takes. No React and no DOM, so it can be
 * tested. Everything is in page space (y down) unless it says otherwise.
 */
import type { ImageCrop, Matrix } from "../../engine/edit-types";
import type { Point, Quad, Rect } from "../../engine/types";

/** Smallest width or height a box can be resized to, in points. */
export const MIN_SIZE = 2;

export type Side = "left" | "top" | "right" | "bottom";
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
/** Quarter turns clockwise a page is shown at. */
export type Turn = 0 | 1 | 2 | 3;

// ---- Matrices ---------------------------------------------------------------

export const translation = (dx: number, dy: number): Matrix => [1, 0, 0, 1, dx, dy];

export const scaleAbout = ([x, y]: Point, sx: number, sy: number): Matrix => [sx, 0, 0, sy, x - sx * x, y - sy * y];

/** Positive degrees turn clockwise as seen on the page. */
export function rotateAbout([x, y]: Point, degrees: number): Matrix {
  // Quarter turns come out exact.
  const clean = (v: number) => (Math.abs(v - Math.round(v)) < 1e-12 ? Math.round(v) + 0 : v);
  const r = (degrees * Math.PI) / 180;
  const c = clean(Math.cos(r));
  const s = clean(Math.sin(r));
  return [c, s, clean(-s), c, x - c * x + s * y, y - s * x - c * y];
}

/** The one matrix that does `first` and then `then`. */
export function multiply(first: Matrix, then: Matrix): Matrix {
  const [a, b, c, d, e, f] = first;
  const [A, B, C, D, E, F] = then;
  return [A * a + C * b, B * a + D * b, A * c + C * d, B * c + D * d, A * e + C * f + E, B * e + D * f + F];
}

export const apply = ([a, b, c, d, e, f]: Matrix, [x, y]: Point): Point => [a * x + c * y + e, b * x + d * y + f];

const around = (points: Point[]): Rect => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/** The upright rectangle around `rect` once the matrix has moved it. */
export function boundsAfter([x0, y0, x1, y1]: Rect, matrix: Matrix): Rect {
  return around(([[x0, y0], [x1, y0], [x0, y1], [x1, y1]] as Point[]).map((p) => apply(matrix, p)));
}

export const rectFrom = (a: Point, b: Point): Rect => around([a, b]);

export const center = ([x0, y0, x1, y1]: Rect): Point => [(x0 + x1) / 2, (y0 + y1) / 2];

// ---- Resizing ----------------------------------------------------------------

/** Which way each handle lies from the middle of its box. */
export const handleDirection = (handle: Handle): Point => [
  handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0,
  handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0,
];

/**
 * Drag a handle by (dx, dy) about the opposite one. `keepProportion` matters
 * for corners only. Never smaller than MIN_SIZE (or than it already was), and
 * never turned inside out. A side of no length (a ruled line) is left alone.
 */
export function resizeFromHandle(
  bounds: Rect,
  handle: Handle,
  dx: number,
  dy: number,
  keepProportion: boolean,
): { bounds: Rect; matrix: Matrix } {
  const [x0, y0, x1, y1] = bounds;
  const [hx, hy] = handleDirection(handle);
  const w = x1 - x0;
  const h = y1 - y0;
  const factor = (size: number, change: number) =>
    size < 0.01 || !change ? 1 : Math.max(Math.min(MIN_SIZE, size), size + change) / size;
  let sx = factor(w, hx * dx);
  let sy = factor(h, hy * dy);
  if (keepProportion && hx && hy) {
    let s = Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
    for (const size of [w, h]) if (size >= 0.01) s = Math.max(s, Math.min(MIN_SIZE, size) / size);
    sx = sy = s;
  }
  const anchor: Point = [hx < 0 ? x1 : x0, hy < 0 ? y1 : y0];
  const matrix = scaleAbout(anchor, sx, sy);
  return { bounds: boundsAfter(bounds, matrix), matrix };
}

// ---- Cropping ------------------------------------------------------------------

export const NO_CROP: ImageCrop = { left: 0, top: 0, right: 0, bottom: 0 };

const OPPOSITE: Record<Side, Side> = { left: "right", right: "left", top: "bottom", bottom: "top" };

/**
 * The crop after the handle on one edge of `box` has been dragged by (dx, dy)
 * from `crop`. At least MIN_SIZE points of the picture stay.
 */
export function cropFromHandles(crop: ImageCrop, side: Side, dx: number, dy: number, box: Rect): ImageCrop {
  const across = side === "left" || side === "right";
  const size = across ? box[2] - box[0] : box[3] - box[1];
  if (size <= 0) return crop;
  const inward = (across ? dx : dy) * (side === "left" || side === "top" ? 1 : -1);
  const most = Math.max(0, 1 - crop[OPPOSITE[side]] - MIN_SIZE / size);
  return { ...crop, [side]: Math.min(most, Math.max(0, crop[side] + inward / size)) };
}

/** What is left of `box` after cropping it. */
export function croppedRect([x0, y0, x1, y1]: Rect, crop: ImageCrop): Rect {
  const w = x1 - x0;
  const h = y1 - y0;
  return [x0 + crop.left * w, y0 + crop.top * h, x1 - crop.right * w, y1 - crop.bottom * h];
}

export const quadRect = (q: Quad): Rect => around([[q[0], q[1]], [q[2], q[3]], [q[4], q[5]], [q[6], q[7]]]);

/** Whether the quad is a rectangle with level and plumb sides, whichever corner comes first. */
export function isUpright(quad: Quad): boolean {
  const [x0, y0, x1, y1] = quadRect(quad);
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.5;
  const corners = new Set<string>();
  for (let i = 0; i < 8; i += 2) {
    const x = near(quad[i], x0) ? 0 : near(quad[i], x1) ? 1 : null;
    const y = near(quad[i + 1], y0) ? 0 : near(quad[i + 1], y1) ? 1 : null;
    if (x === null || y === null) return false;
    corners.add(`${x}${y}`);
  }
  return corners.size === 4;
}

// ---- Picking -------------------------------------------------------------------

interface Box {
  id: number;
  bounds: Rect;
  editable?: boolean;
}

const contains = (outer: Rect, inner: Rect) =>
  outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];

/**
 * What a click at `point` should take: the topmost in drawing order, except
 * that a box wholly inside another wins over it. What can be changed comes
 * before what cannot. Boxes thinner than `minHit` points are widened to it,
 * so that a ruled line can be clicked.
 */
export function pickObject<T extends Box>(objects: readonly T[], [x, y]: Point, minHit = 0): T | null {
  const hit = objects.filter(({ bounds: [x0, y0, x1, y1] }) => {
    const px = Math.max(0, (minHit - (x1 - x0)) / 2);
    const py = Math.max(0, (minHit - (y1 - y0)) / 2);
    return x >= x0 - px && x <= x1 + px && y >= y0 - py && y <= y1 + py;
  });
  const editable = hit.filter((o) => o.editable !== false);
  const among = editable.length ? editable : hit;
  let best: T | null = null;
  for (const o of among) {
    const holdsSmaller = among.some((i) => i !== o && contains(o.bounds, i.bounds) && !contains(i.bounds, o.bounds));
    if (!holdsSmaller && (!best || o.id > best.id)) best = o;
  }
  return best;
}

// ---- A page shown turned ---------------------------------------------------------

/** A direction or distance on screen, as the same on the page. */
export function unturn([dx, dy]: Point, turn: Turn): Point {
  const [x, y] = [[dx, dy], [dy, -dx], [-dx, -dy], [-dy, dx]][turn];
  return [x + 0, y + 0];
}

/** A place on screen, as shares of the layer's box there, to a place on the page. */
export function pagePoint(u: number, v: number, turn: Turn, width: number, height: number): Point {
  const [x, y] = [[u, v], [v, 1 - u], [1 - u, 1 - v], [1 - v, u]][turn];
  return [x * width, y * height];
}

/** The cursor for a handle, on a page shown at this turn. */
export function handleCursor(handle: Handle, turn: Turn): string {
  // Turning back by the opposite amount takes a page direction to the screen.
  const [x, y] = unturn(handleDirection(handle), ((4 - turn) % 4) as Turn);
  return !x ? "ns-resize" : !y ? "ew-resize" : x * y > 0 ? "nwse-resize" : "nesw-resize";
}

// ---- Words ------------------------------------------------------------------------

/** `text` cut to `max` characters by taking out its middle. */
export function shorten(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const kept = Math.max(0, max - 1);
  const head = Math.ceil(kept / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (kept - head)).join("")}`;
}
