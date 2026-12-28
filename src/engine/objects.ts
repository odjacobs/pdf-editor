/// The pictures and drawings in a page's own content: listing them, and moving,
/// resizing, deleting, replacing, cropping and reordering one of them.
///
/// The page's content stream is read with a small tokenizer and interpreter of
/// its own, which follows the graphics state (q/Q, cm, clipping) far enough to
/// know where each thing is drawn and which bytes draw it. An edit changes only
/// those bytes: the object is wrapped in q … cm … Q, or cut out, and whatever
/// the cut bytes did to the graphics state for later content is written again
/// after them. Nothing is redacted and nothing else is re-encoded.
///
/// What is one object
///   picture  an image XObject drawn with Do, or an inline image (BI … EI)
///   group    a form XObject drawn with Do (what it draws is not listed apart)
///   drawing  a path that is filled or stroked. Paths that follow one another
///            are one drawing when (a) they are at the same q/Q nesting, (b)
///            nothing but graphics state operators (colour, line style, cm, gs)
///            stands between them: no text, picture, clipping path, shading or
///            marked-content operator, and (c) the box of the next one touches
///            or overlaps (within 1 point) the box of one of the last 256
///            shapes already in the drawing. A shape whose box covers more than
///            half of the page (a background, a frame) is never joined to
///            others, so that it does not swallow everything drawn over it.
/// A q … Q pair that holds exactly one object and otherwise only graphics
/// state and clipping operators belongs to that object: the object's bytes are
/// then the whole pair, so its own matrix and clip move with it and no state
/// leaks out of it. Such pairs join into drawings like bare paths do.
///
/// Text (BT … ET) is not listed, a clipping path is not an object, and what the
/// header, footer, watermark and background of stamping.ts draw is left out.
///
/// Every function changes (or reads) the open document directly; making a
/// change one undo step is the caller's business. Each editing call lists the
/// page again and refuses an object whose mark no longer fits.
import type * as MuPDF from "mupdf";
import type { ImageCrop, Matrix, PageObject } from "./edit-types";
import type { Quad, Rect } from "./types";

/**
 * MuPDF itself, handed in by whoever loads it. The engine's worker loads it
 * only once it has said where the WASM file is, so this module must not import it on its own.
 */
let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
/** [a, b, c, d, e, f]: (x, y) goes to (a x + c y + e, b x + d y + f), in PDF's and in page space alike. */
type Mat = number[];
/** [x0, y0, x1, y1] with x0 <= x1 and y0 <= y1. */
type Box = number[];

/** On the content streams and forms stamping.ts makes (its MARK). */
const STAMP_MARK = "PdfEditorStamp";
const STALE = "The page changed. Select the object again.";
/** How close two shapes' boxes must come to be one drawing, in points. */
const TOUCH = 1;
/** How many of a drawing's latest shapes the next one is compared with. */
const TOUCH_BACK = 256;
/** q … Q pairs nested deeper than this are not followed as pairs. */
const MAX_BLOCKS = 256;

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// ---- Matrices and boxes ----------------------------------------------------

/** First a, then b. */
function mul(a: Mat, b: Mat): Mat {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

function inverse(m: Mat): Mat | null {
  const det = m[0] * m[3] - m[1] * m[2];
  const size = Math.abs(m[0] * m[3]) + Math.abs(m[1] * m[2]);
  if (!Number.isFinite(det) || det === 0 || Math.abs(det) < size * 1e-12) return null;
  const [a, b, c, d] = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det];
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
const sameMatrix = (a: Mat, b: Mat) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);

function boxOfPoints(p: number[]): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < x0) x0 = p[i];
    if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1];
    if (p[i + 1] > y1) y1 = p[i + 1];
  }
  return [x0, y0, x1, y1];
}

/** The corners of a box through a matrix. */
function corners(b: Box, m: Mat): number[] {
  return through([b[0], b[1], b[2], b[1], b[0], b[3], b[2], b[3]], m);
}

function through(points: number[], m: Mat): number[] {
  const out = new Array<number>(points.length);
  for (let i = 0; i < points.length; i += 2) {
    out[i] = m[0] * points[i] + m[2] * points[i + 1] + m[4];
    out[i + 1] = m[1] * points[i] + m[3] * points[i + 1] + m[5];
  }
  return out;
}

/** The unit square, where a picture is drawn, through a matrix: upper-left, upper-right, lower-left, lower-right. */
const unitQuad = (m: Mat): number[] => through([0, 1, 1, 1, 0, 0, 1, 0], m);

/** What two boxes share; null when nothing (a shared edge counts as something). */
function intersect(a: Box, b: Box): Box | null {
  const r = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return r[0] <= r[2] && r[1] <= r[3] ? r : null;
}

const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const near = (a: Box, b: Box) => a[0] <= b[2] + TOUCH && b[0] <= a[2] + TOUCH && a[1] <= b[3] + TOUCH && b[1] <= a[3] + TOUCH;

/** A number as written in a content stream: about nine significant digits, never an exponent. */
function num(n: number): string {
  if (!Number.isFinite(n)) throw new Error("You cannot move the object to that position.");
  const size = Math.abs(n);
  if (size < 1e-10) return "0";
  const decimals = Math.max(0, Math.min(12, 9 - Math.ceil(Math.log10(size))));
  const text = n.toFixed(decimals);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}
const nums = (m: number[]) => m.map(num).join(" ");

// ---- Pages -----------------------------------------------------------------

/** A page as the reader sees it, and the way between its content's coordinates and page space. */
interface View {
  width: number;
  height: number;
  /** The visible part of the sheet in the content's own (default user space) coordinates. */
  visible: Box;
  /** Default user space to page space, and back. */
  toPage: Mat;
  toUser: Mat;
}

/** Read from the page's entries, as stamping.ts does: MediaBox cut to CropBox, /Rotate and /UserUnit. */
function viewOf(page: Obj): View {
  const box = (name: string): number[] | null => {
    const value = page.getInheritable(name);
    if (!value.isArray() || value.length < 4) return null;
    const n = [0, 1, 2, 3].map((k) => value.get(k).asNumber());
    const rect = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
    return rect[2] - rect[0] >= 1 && rect[3] - rect[1] >= 1 ? rect : null;
  };
  let [x0, y0, x1, y1] = box("MediaBox") ?? [0, 0, 612, 792];
  const crop = box("CropBox");
  if (crop) {
    const cut = [Math.max(x0, crop[0]), Math.max(y0, crop[1]), Math.min(x1, crop[2]), Math.min(y1, crop[3])];
    if (cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1) [x0, y0, x1, y1] = cut;
  }
  const unit = page.get("UserUnit");
  const u = unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
  const rotate = page.getInheritable("Rotate");
  const turn = rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0;
  const [w, h] = [(x1 - x0) * u, (y1 - y0) * u];
  const s = 1 / u;
  // From points measured from the visible page's bottom-left, y up, to the content's coordinates.
  const upright = [
    [s, 0, 0, s, x0, y0],
    [0, s, -s, 0, x1, y0],
    [-s, 0, 0, -s, x1, y1],
    [0, -s, s, 0, x0, y1],
  ][turn];
  const [width, height] = turn % 2 ? [h, w] : [w, h];
  const toUser = mul([1, 0, 0, -1, 0, height], upright);
  return { width, height, visible: [x0, y0, x1, y1], toPage: inverse(toUser)!, toUser };
}

function items(value: Obj): Obj[] {
  if (value.isArray()) return Array.from({ length: value.length }, (_, i) => value.get(i));
  return value.isNull() ? [] : [value];
}

/** object.get(key) for an object that may be missing. */
const get = (object: Obj, key: string): Obj => (object.isDictionary() || object.isStream() ? object.get(key) : mupdf.PDFObject.Null);

const isStamp = (value: Obj): boolean => value.isStream() && value.get(STAMP_MARK).isName();

function copyDict(d: Doc, from: Obj): Obj {
  const copy = d.newDictionary();
  if (from.isDictionary()) from.forEach((value, key) => copy.put(key, value));
  return copy;
}

// ---- The content stream ----------------------------------------------------

const WHITE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WHITE[c] = 1;
/** Bytes that can be part of a name, a number or an operator. */
const REGULAR = new Uint8Array(256).fill(1);
for (const c of [0, 9, 10, 12, 13, 32, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) REGULAR[c] = 0;
const CHAR = Array.from({ length: 256 }, (_, c) => String.fromCharCode(c));

function latin1(bytes: Uint8Array, from = 0, to = bytes.length): string {
  let text = "";
  for (let i = from; i < to; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(to, i + 8192)));
  return text;
}

/** A graphics state operator that is in effect, and the one in effect before it. */
interface StateOp {
  s: number;
  e: number;
  /** Which part of the state it sets; see CATEGORY. */
  cat: number;
  prev: StateOp | null;
}

/**
 * The parts of the graphics state, for writing a state out again with the
 * fewest operators: 0 is gs, 1 and 3 choose a colour space (and with it a
 * colour) for filling and stroking, 2 and 4 choose a colour in the space
 * already chosen, and each of the others is a part one operator sets alone.
 * cm is not among them: the matrix is kept as numbers.
 */
const CATEGORY: Record<string, number> = {
  gs: 0, g: 1, rg: 1, k: 1, cs: 1, sc: 2, scn: 2, G: 3, RG: 3, K: 3, CS: 3, SC: 4, SCN: 4,
  w: 5, J: 6, j: 7, M: 8, d: 9, ri: 10, i: 11, Tc: 12, Tw: 13, Tz: 14, TL: 15, Tf: 16, Tr: 17, Ts: 18,
};

/** The graphics state as far as it is followed. */
interface GState {
  a: number; b: number; c: number; d: number; e: number; f: number;
  lineWidth: number;
  /** A box around the clipping area, in default user space; null for none. */
  clip: Box | null;
  /** How many clipping paths are in effect. */
  clips: number;
  ops: StateOp | null;
}

/** The state at one point of the content, kept with what is drawn there. */
interface Snap {
  ctm: Mat;
  clip: Box | null;
  clips: number;
  ops: StateOp | null;
}

const PATH = 0, CLIP = 1, IMAGE = 2, INLINE = 3, FORM = 4, STATE = 5, OTHER = 6, BLOCK = 7;

/** One thing in the content, in the order written. s and e are byte offsets: from its first operand to past its operator. */
interface Node {
  t: number;
  s: number;
  e: number;
}
interface PathNode extends Node {
  /** Around what is painted, in default user space, widened by half the line when stroked. */
  box: Box;
  snap: Snap;
  /** Graphics state operators written between its construction operators: offsets in pairs. */
  inner: number[] | null;
}
interface DrawNode extends Node {
  /** Its corners in default user space: upper-left, upper-right, lower-left, lower-right. */
  quad: number[];
  snap: Snap;
  name: string;
  pixels?: { width: number; height: number };
  ref?: Obj;
  inline?: InlineImage;
}
interface Block extends Node {
  items: Node[];
  snap: Snap;
}

type Value = number | boolean | null | { name: string } | { bytes: Uint8Array } | Value[] | { dict: Record<string, Value> };

interface InlineImage {
  dict: Record<string, Value>;
  /** Where its data lies in the content. */
  from: number;
  to: number;
}

/** What is known where one content stream ends and the next begins. */
interface Boundary {
  /** q less Q so far; below zero when there were more Q. */
  depth: number;
  inText: boolean;
  marked: number;
  snap: Snap;
}

interface Segment {
  stream: Obj;
  /** One of stamping.ts's streams: kept as it is, and what it draws is not listed. */
  stamp: boolean;
  s: number;
  e: number;
  /** The lowest q less Q reached inside it. */
  lowest: number;
}

interface Parsed {
  src: Uint8Array;
  root: Block;
  segments: Segment[];
  /** boundaries[k] is the state before segment k; the last one is the state at the end. */
  boundaries: Boundary[];
  /** The content could not be followed to its end (an unclosed string or picture): nothing in it is changed. */
  damaged: boolean;
}

/** How an XObject named in the page's resources is drawn. */
type XObject =
  | { kind: "image"; ref: Obj; width: number; height: number }
  | { kind: "form"; ref: Obj; quad: number[] }
  | { kind: "none" };

/**
 * Read the content: every operator once, in order. Operands are numbers kept
 * on a small stack, the last name, and strings, arrays and dictionaries that
 * are stepped over.
 */
function parse(src: Uint8Array, segments: Segment[], xobject: (name: string) => XObject): Parsed {
  const n = src.length;
  let i = 0;
  let damaged = false;

  // Operands.
  const stack = new Float64Array(64);
  let count = 0;
  let nameStart = -1;
  let nameEnd = -1;
  /** Where the operands of the operator being read begin. */
  let first = -1;

  // Graphics state.
  let g: GState = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, lineWidth: 1, clip: null, clips: 0, ops: null };
  const saved: GState[] = [];
  const snap = (): Snap => ({ ctm: [g.a, g.b, g.c, g.d, g.e, g.f], clip: g.clip, clips: g.clips, ops: g.ops });
  let depth = 0;
  let inText = false;
  let marked = 0;

  // The tree of q … Q pairs.
  const root: Block = { t: BLOCK, s: 0, e: -1, items: [], snap: snap() };
  let current = root;
  /** For each q in effect: the pair to go back to at its Q, or null when the q opened no pair. */
  const parents: (Block | null)[] = [];
  const other = () => {
    const list = current.items;
    if (!list.length || list[list.length - 1].t !== OTHER) list.push({ t: OTHER, s: 0, e: 0 });
  };

  // The path under construction.
  let open = false;
  let pathStart = 0;
  let pathSnap: Snap | null = null;
  let pathInner: number[] | null = null;
  let clipping = false;
  let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
  /** The current point and the start of the subpath, in default user space. */
  let cx = 0, cy = 0, sx = 0, sy = 0;
  const begin = () => {
    if (open) return;
    open = true;
    pathStart = first;
    pathSnap = snap();
    pathInner = null;
    clipping = false;
    x0 = y0 = Infinity;
    x1 = y1 = -Infinity;
  };
  const abandon = () => {
    if (!open) return;
    open = false;
    other();
  };
  const reach = (x: number, y: number) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  };
  /** The furthest points of a Bezier curve on one axis (0 for x, 1 for y), added to the box. */
  const curveAxis = (p0: number, p1: number, p2: number, p3: number, axis: number) => {
    const lo = axis ? y0 : x0;
    const hi = axis ? y1 : x1;
    // Both ends are in the box already; with the control points inside it too, so is the curve.
    if (p1 >= lo && p1 <= hi && p2 >= lo && p2 <= hi) return;
    const at = (t: number) => {
      if (!(t > 0 && t < 1)) return;
      const u = 1 - t;
      const v = u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
      if (axis) {
        if (v < y0) y0 = v;
        if (v > y1) y1 = v;
      } else {
        if (v < x0) x0 = v;
        if (v > x1) x1 = v;
      }
    };
    // Where the derivative a t^2 + b t + c is zero.
    const a = -p0 + 3 * p1 - 3 * p2 + p3;
    const b = 2 * (p0 - 2 * p1 + p2);
    const c = p1 - p0;
    if (Math.abs(a) < 1e-12) {
      if (Math.abs(b) > 1e-12) at(-c / b);
      return;
    }
    const disc = b * b - 4 * a * c;
    if (disc < 0) return;
    const root2 = Math.sqrt(disc);
    at((-b + root2) / (2 * a));
    at((-b - root2) / (2 * a));
  };
  const curve = (ax: number, ay: number, bx: number, by: number, ex: number, ey: number) => {
    reach(cx, cy);
    reach(ex, ey);
    curveAxis(cx, ax, bx, ex, 0);
    curveAxis(cy, ay, by, ey, 1);
    cx = ex;
    cy = ey;
  };
  const paint = (stroke: boolean, visible: boolean, end: number) => {
    if (!open) return;
    open = false;
    const drawn = x0 <= x1;
    if (clipping) {
      // The clip takes effect after the painting. An empty clipping path hides everything.
      const box: Box = drawn ? [x0, y0, x1, y1] : [0, 0, 0, 0];
      g.clip = g.clip ? (intersect(g.clip, box) ?? [box[0], box[1], box[0], box[1]]) : box;
      g.clips++;
      if (visible || pathInner || inText) other();
      else current.items.push({ t: CLIP, s: pathStart, e: end });
      return;
    }
    if (inText || (pathInner && !(visible && drawn))) return other();
    if (!visible || !drawn) return;
    if (stroke && g.lineWidth > 0) {
      const half = (g.lineWidth / 2) * Math.max(Math.hypot(g.a, g.b), Math.hypot(g.c, g.d));
      x0 -= half; y0 -= half; x1 += half; y1 += half;
    }
    const node: PathNode = { t: PATH, s: pathStart, e: end, box: [x0, y0, x1, y1], snap: pathSnap!, inner: pathInner };
    current.items.push(node);
  };

  /** A graphics state operator: remembered as in effect, and as part of the content. */
  const state = (op: string, start: number, end: number) => {
    const cat = CATEGORY[op];
    if (cat !== undefined) g.ops = { s: start, e: end, cat, prev: g.ops };
    if (open) (pathInner ??= []).push(start, end);
    else if (inText) other();
    else {
      const list = current.items;
      const last = list.length ? list[list.length - 1] : null;
      // Neighbours are kept as one: they are only ever written out again together.
      if (last && last.t === STATE) last.e = end;
      else list.push({ t: STATE, s: start, e: end });
    }
  };

  // Where each content stream ends.
  const boundaries: Boundary[] = [];
  let segment = -1;
  let segmentEnd = -1;
  const enter = (at: number) => {
    while (segment < segments.length - 1 && at >= segmentEnd) {
      boundaries.push({ depth, inText, marked, snap: snap() });
      segment++;
      segments[segment].lowest = depth;
      // The newline that joins two streams belongs to the earlier one.
      segmentEnd = segment === segments.length - 1 ? Infinity : segments[segment].e + 1;
    }
  };

  const skipString = () => {
    let level = 0;
    while (i < n) {
      const c = src[i++];
      if (c === 0x5c) i++;
      else if (c === 0x28) level++;
      else if (c === 0x29 && --level === 0) return;
    }
    damaged = true;
  };
  const skipHex = () => {
    while (i < n && src[i] !== 0x3e) i++;
    if (i >= n) damaged = true;
    i++;
  };
  const skipComment = () => {
    while (i < n && src[i] !== 10 && src[i] !== 13) i++;
  };
  const skipDict = () => {
    let level = 0;
    while (i < n) {
      const c = src[i];
      if (c === 0x3c && src[i + 1] === 0x3c) {
        level++;
        i += 2;
      } else if (c === 0x3e && src[i + 1] === 0x3e) {
        i += 2;
        if (--level === 0) return;
      } else if (c === 0x28) skipString();
      else if (c === 0x3c) skipHex();
      else if (c === 0x25) skipComment();
      else i++;
    }
    damaged = true;
  };
  const skipSpace = () => {
    for (;;) {
      while (i < n && WHITE[src[i]]) i++;
      if (src[i] !== 0x25) return;
      skipComment();
    }
  };
  const readNumber = (): number => {
    const start = i;
    let c = src[i];
    let negative = false;
    if (c === 0x2d || c === 0x2b) {
      negative = c === 0x2d;
      c = src[++i];
    }
    let value = 0;
    while (c >= 0x30 && c <= 0x39) {
      value = value * 10 + (c - 0x30);
      c = src[++i];
    }
    if (c === 0x2e) {
      c = src[++i];
      let scale = 0.1;
      while (c >= 0x30 && c <= 0x39) {
        value += (c - 0x30) * scale;
        scale /= 10;
        c = src[++i];
      }
    }
    if (i < n && REGULAR[c]) {
      // Not a plain number ("--5", "1e3", "5-"): read as far as a number goes.
      while (i < n && REGULAR[src[i]]) i++;
      const parsed = parseFloat(latin1(src, start, i).replace(/^([-+])[-+]+/, "$1"));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return negative ? -value : value;
  };
  const nameAt = (start: number, end: number): string => {
    const text = latin1(src, start + 1, end);
    return text.includes("#") ? text.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : text;
  };
  const word = (): string => {
    const start = i;
    while (i < n && REGULAR[src[i]]) i++;
    return latin1(src, start, i);
  };

  /** A whole value, for the entries of an inline image. */
  const readValue = (level = 0): Value => {
    skipSpace();
    const c = src[i];
    if (i >= n || level > 16) {
      damaged = true;
      i = n;
      return null;
    }
    if (c === 0x2f) {
      const start = i++;
      while (i < n && REGULAR[src[i]]) i++;
      return { name: nameAt(start, i) };
    }
    if (c === 0x28) {
      const start = i;
      skipString();
      return { bytes: stringBytes(src, start + 1, i - 1) };
    }
    if (c === 0x3c && src[i + 1] === 0x3c) {
      i += 2;
      const dict: Record<string, Value> = {};
      for (;;) {
        skipSpace();
        if (i >= n) {
          damaged = true;
          break;
        }
        if (src[i] === 0x3e) {
          i += 2;
          break;
        }
        const key = readValue(level + 1);
        const value = readValue(level + 1);
        if (key && typeof key === "object" && "name" in key) dict[key.name] = value;
      }
      return { dict };
    }
    if (c === 0x3c) {
      const start = i + 1;
      skipHex();
      return { bytes: hexBytes(latin1(src, start, i - 1)) };
    }
    if (c === 0x5b) {
      i++;
      const list: Value[] = [];
      for (;;) {
        skipSpace();
        if (i >= n) {
          damaged = true;
          break;
        }
        if (src[i] === 0x5d) {
          i++;
          break;
        }
        list.push(readValue(level + 1));
      }
      return list;
    }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2b || c === 0x2e) return readNumber();
    if (!REGULAR[c]) {
      i++;
      return null;
    }
    const text = word();
    return text === "true" ? true : text === "false" ? false : null;
  };

  /** From after BI to after EI. */
  const inlineImage = (start: number): void => {
    const dict: Record<string, Value> = {};
    for (;;) {
      skipSpace();
      if (i >= n) {
        damaged = true;
        return;
      }
      if (src[i] === 0x2f) {
        const key = readValue() as { name: string };
        dict[key.name] = readValue();
      } else if (src[i] === 0x49 && src[i + 1] === 0x44 && !REGULAR[src[i + 2] ?? 0]) {
        i += 2;
        break;
      } else if (REGULAR[src[i]]) word();
      else i++;
    }
    // One white-space byte follows ID; the data starts after it.
    if (i < n && WHITE[src[i]]) i++;
    const from = i;
    const to = inlineEnd(src, from, dict);
    if (to < 0) {
      damaged = true;
      i = n;
      return;
    }
    let end = to;
    while (WHITE[src[end]]) end++;
    i = end + 2;
    if (inText) return other();
    const width = dict.W ?? dict.Width;
    const height = dict.H ?? dict.Height;
    const node: DrawNode = {
      t: INLINE, s: start, e: i, snap: snap(), name: "",
      quad: unitQuad([g.a, g.b, g.c, g.d, g.e, g.f]),
      pixels: typeof width === "number" && typeof height === "number" ? { width, height } : undefined,
      inline: { dict, from, to },
    };
    current.items.push(node);
  };

  enter(0);
  while (i < n) {
    const c = src[i];
    if (WHITE[c]) {
      i++;
      continue;
    }
    if (c === 0x25) {
      skipComment();
      continue;
    }
    if (first < 0) first = i;
    if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e || c === 0x2b) {
      if (count === 64) {
        // Only the last few operands are ever used.
        stack.copyWithin(0, 56, 64);
        count = 8;
      }
      stack[count++] = readNumber();
      continue;
    }
    if (c === 0x2f) {
      nameStart = i++;
      while (i < n && REGULAR[src[i]]) i++;
      nameEnd = i;
      continue;
    }
    if (c === 0x28) {
      skipString();
      continue;
    }
    if (c === 0x3c) {
      if (src[i + 1] === 0x3c) skipDict();
      else skipHex();
      continue;
    }
    if (!REGULAR[c]) {
      // Array brackets, and anything stray.
      i++;
      continue;
    }

    const opStart = i;
    while (i < n && REGULAR[src[i]]) i++;
    const length = i - opStart;
    const op = length === 1 ? CHAR[c] : length === 2 ? CHAR[c] + CHAR[src[opStart + 1]] : latin1(src, opStart, i);
    if (op === "true" || op === "false" || op === "null") continue;
    if (opStart >= segmentEnd) enter(opStart);
    const start = first;
    const end = i;

    switch (op) {
      case "m":
        if (count >= 2) {
          begin();
          const x = stack[count - 2], y = stack[count - 1];
          // A lone move paints nothing: it widens the box only once something follows.
          cx = sx = g.a * x + g.c * y + g.e;
          cy = sy = g.b * x + g.d * y + g.f;
        }
        break;
      case "l":
        if (count >= 2) {
          begin();
          const x = stack[count - 2], y = stack[count - 1];
          reach(cx, cy);
          cx = g.a * x + g.c * y + g.e;
          cy = g.b * x + g.d * y + g.f;
          reach(cx, cy);
        }
        break;
      case "c":
        if (count >= 6) {
          begin();
          const p = count - 6;
          curve(
            g.a * stack[p] + g.c * stack[p + 1] + g.e, g.b * stack[p] + g.d * stack[p + 1] + g.f,
            g.a * stack[p + 2] + g.c * stack[p + 3] + g.e, g.b * stack[p + 2] + g.d * stack[p + 3] + g.f,
            g.a * stack[p + 4] + g.c * stack[p + 5] + g.e, g.b * stack[p + 4] + g.d * stack[p + 5] + g.f,
          );
        }
        break;
      case "v":
        if (count >= 4) {
          begin();
          const p = count - 4;
          curve(
            cx, cy,
            g.a * stack[p] + g.c * stack[p + 1] + g.e, g.b * stack[p] + g.d * stack[p + 1] + g.f,
            g.a * stack[p + 2] + g.c * stack[p + 3] + g.e, g.b * stack[p + 2] + g.d * stack[p + 3] + g.f,
          );
        }
        break;
      case "y":
        if (count >= 4) {
          begin();
          const p = count - 4;
          const ex = g.a * stack[p + 2] + g.c * stack[p + 3] + g.e;
          const ey = g.b * stack[p + 2] + g.d * stack[p + 3] + g.f;
          curve(g.a * stack[p] + g.c * stack[p + 1] + g.e, g.b * stack[p] + g.d * stack[p + 1] + g.f, ex, ey, ex, ey);
        }
        break;
      case "h":
        if (open) {
          cx = sx;
          cy = sy;
        }
        break;
      case "re":
        if (count >= 4) {
          begin();
          const x = stack[count - 4], y = stack[count - 3], w = stack[count - 2], h = stack[count - 1];
          const ox = g.a * x + g.c * y + g.e, oy = g.b * x + g.d * y + g.f;
          const wx = g.a * w, wy = g.b * w, hx = g.c * h, hy = g.d * h;
          reach(ox, oy);
          reach(ox + wx, oy + wy);
          reach(ox + hx, oy + hy);
          reach(ox + wx + hx, oy + wy + hy);
          cx = sx = ox;
          cy = sy = oy;
        }
        break;
      case "W":
      case "W*":
        if (open) clipping = true;
        break;
      case "S": case "s": case "B": case "B*": case "b": case "b*":
        paint(true, true, end);
        break;
      case "f": case "F": case "f*":
        paint(false, true, end);
        break;
      case "n":
        paint(false, false, end);
        break;

      case "q": {
        abandon();
        saved.push({ ...g });
        depth++;
        if (inText || parents.length >= MAX_BLOCKS) {
          parents.push(null);
          other();
        } else {
          const block: Block = { t: BLOCK, s: opStart, e: -1, items: [], snap: snap() };
          current.items.push(block);
          parents.push(current);
          current = block;
        }
        break;
      }
      case "Q": {
        abandon();
        depth--;
        if (segment >= 0 && depth < segments[segment].lowest) segments[segment].lowest = depth;
        const before = saved.pop();
        if (!before) {
          // More Q than q: readers ignore it.
          other();
          break;
        }
        g = before;
        const parent = parents.pop();
        if (parent) {
          current.e = end;
          current = parent;
        } else other();
        break;
      }
      case "cm":
        if (count >= 6) {
          const p = count - 6;
          const a = stack[p], b = stack[p + 1], c2 = stack[p + 2], d = stack[p + 3], e = stack[p + 4], f = stack[p + 5];
          const na = a * g.a + b * g.c, nb = a * g.b + b * g.d;
          const nc = c2 * g.a + d * g.c, nd = c2 * g.b + d * g.d;
          const ne = e * g.a + f * g.c + g.e, nf = e * g.b + f * g.d + g.f;
          g.a = na; g.b = nb; g.c = nc; g.d = nd; g.e = ne; g.f = nf;
        }
        state(op, start, end);
        break;
      case "w":
        if (count >= 1) g.lineWidth = stack[count - 1];
        state(op, start, end);
        break;
      case "J": case "j": case "M": case "d": case "ri": case "i": case "gs":
      case "g": case "rg": case "k": case "cs": case "sc": case "scn":
      case "G": case "RG": case "K": case "CS": case "SC": case "SCN":
      case "Tc": case "Tw": case "Tz": case "TL": case "Tf": case "Tr": case "Ts":
        state(op, start, end);
        break;

      case "Do": {
        abandon();
        const found: XObject = nameStart >= 0 && !inText ? xobject(nameAt(nameStart, nameEnd)) : { kind: "none" };
        if (found.kind === "none") {
          other();
          break;
        }
        const ctm = [g.a, g.b, g.c, g.d, g.e, g.f];
        const node: DrawNode =
          found.kind === "image"
            ? { t: IMAGE, s: start, e: end, snap: snap(), name: nameAt(nameStart, nameEnd), quad: unitQuad(ctm), pixels: { width: found.width, height: found.height }, ref: found.ref }
            : { t: FORM, s: start, e: end, snap: snap(), name: nameAt(nameStart, nameEnd), quad: through(found.quad, ctm), ref: found.ref };
        current.items.push(node);
        break;
      }
      case "BI":
        abandon();
        inlineImage(start);
        break;
      case "BT":
        abandon();
        inText = true;
        other();
        break;
      case "ET":
        abandon();
        inText = false;
        other();
        break;
      case "BMC": case "BDC":
        abandon();
        marked++;
        other();
        break;
      case "EMC":
        abandon();
        marked = Math.max(0, marked - 1);
        other();
        break;
      default:
        // Text showing, shadings, marked points, and anything unknown.
        abandon();
        other();
    }
    count = 0;
    nameStart = -1;
    first = -1;
  }
  // A path, or operands, left without an operator.
  abandon();
  enter(Infinity);
  while (boundaries.length <= segments.length) boundaries.push({ depth, inText, marked, snap: snap() });
  return { src, root, segments, boundaries, damaged };
}

/** The bytes of a literal string, without its brackets. */
function stringBytes(src: Uint8Array, from: number, to: number): Uint8Array {
  const out: number[] = [];
  const escapes: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 };
  for (let i = from; i < to; i++) {
    let c = src[i];
    if (c === 0x5c) {
      c = src[++i];
      if (c >= 0x30 && c <= 0x37) {
        let value = c - 0x30;
        for (let k = 0; k < 2 && src[i + 1] >= 0x30 && src[i + 1] <= 0x37; k++) value = value * 8 + (src[++i] - 0x30);
        out.push(value & 255);
      } else if (c === 13) {
        if (src[i + 1] === 10) i++;
      } else if (c !== 10) out.push(escapes[c] ?? c);
    } else out.push(c);
  }
  return Uint8Array.from(out);
}

function hexBytes(text: string): Uint8Array {
  const digits = text.replace(/[^0-9a-fA-F]/g, "");
  const padded = digits.length % 2 ? digits + "0" : digits;
  return Uint8Array.from({ length: padded.length / 2 }, (_, i) => parseInt(padded.slice(i * 2, i * 2 + 2), 16));
}

const nameOf = (value: Value | undefined): string => (value && typeof value === "object" && "name" in value ? value.name : "");

/**
 * Where the data of an inline image ends (the offset of the white space or EI
 * after it), or -1. The length is taken from /L or /Length when given (PDF
 * 2.0), worked out from the size for data with no filter, and otherwise found
 * by looking for EI standing alone and followed by something that reads as
 * content rather than as more binary data.
 */
function inlineEnd(src: Uint8Array, from: number, dict: Record<string, Value>): number {
  const closes = (at: number) => {
    let k = at;
    while (k < src.length && WHITE[src[k]]) k++;
    return src[k] === 0x45 && src[k + 1] === 0x49 && (k + 2 >= src.length || !REGULAR[src[k + 2]]);
  };
  const given = dict.L ?? dict.Length;
  if (typeof given === "number" && given >= 0 && closes(from + given)) return from + given;
  const filter = dict.F ?? dict.Filter;
  const width = dict.W ?? dict.Width;
  const height = dict.H ?? dict.Height;
  if (filter === undefined && typeof width === "number" && typeof height === "number") {
    const mask = (dict.IM ?? dict.ImageMask) === true;
    const space = dict.CS ?? dict.ColorSpace;
    const spaceName = Array.isArray(space) ? nameOf(space[0]) : nameOf(space);
    const parts = mask ? 1 : ({ G: 1, DeviceGray: 1, CalGray: 1, RGB: 3, DeviceRGB: 3, CalRGB: 3, Lab: 3, CMYK: 4, DeviceCMYK: 4, I: 1, Indexed: 1 } as Record<string, number>)[spaceName];
    const bits = mask ? 1 : (dict.BPC ?? dict.BitsPerComponent ?? 8);
    if (parts && typeof bits === "number") {
      const length = height * Math.ceil((width * parts * bits) / 8);
      if (closes(from + length)) return from + length;
    }
  }
  for (let k = from; k + 1 < src.length; k++) {
    if (src[k] !== 0x45 || src[k + 1] !== 0x49) continue;
    if (k > from && !WHITE[src[k - 1]]) continue;
    if (k + 2 < src.length && REGULAR[src[k + 2]]) continue;
    // What follows must read as content: no control or high bytes in the next few.
    let plain = true;
    for (let j = k + 2; j < Math.min(src.length, k + 34) && plain; j++) plain = WHITE[src[j]] === 1 || (src[j] >= 0x20 && src[j] < 0x7f);
    if (plain) return k > from ? k - 1 : k;
  }
  return -1;
}

// ---- Objects ---------------------------------------------------------------

/** One object as worked out from the content. Offsets are into the joined content. */
interface Unit {
  kind: "image" | "path" | "group";
  s: number;
  e: number;
  /** The graphics state at s. */
  snap: Snap;
  /** True for a whole q … Q pair: nothing it does to the state outlives it. */
  sealed: boolean;
  /** Graphics state operators between s and e, as offsets in pairs: what later content may rely on. */
  replay: number[] | null;
  /** Around everything it paints, in default user space, before clipping. */
  box: Box;
  /** The same after clipping; null when nothing of it is inside the clip. */
  seen: Box | null;
  /** The boxes of a drawing's shapes. */
  shapes: Box[];
  quad: number[] | null;
  /** Too large to be joined to anything. */
  big: boolean;
  /** For a picture or a group: its Do (or BI … EI) alone, and the q … Q pair directly around that. */
  around: Block | null;
  node: DrawNode | null;
}

/**
 * The objects of one q … Q pair (or of the whole content), in order. Returns
 * whether the pair holds nothing but them, graphics state and clipping.
 */
function collect(block: Block, isRoot: boolean, bigArea: number, out: Unit[]): boolean {
  let pure = true;
  /** The drawing the next path may join; it is already in out. */
  let run: Unit | null = null;
  let between: number[] = [];
  for (const node of block.items) {
    let unit: Unit;
    switch (node.t) {
      case STATE:
        if (run) between.push(node.s, node.e);
        continue;
      case CLIP:
        run = null;
        continue;
      case OTHER:
        run = null;
        pure = false;
        continue;
      case PATH: {
        const path = node as PathNode;
        const box = path.box;
        unit = {
          kind: "path", s: path.s, e: path.e, snap: path.snap, sealed: false, replay: path.inner, box,
          seen: path.snap.clip ? intersect(box, path.snap.clip) : box, shapes: [box], quad: null,
          big: (box[2] - box[0]) * (box[3] - box[1]) > bigArea, around: null, node: null,
        };
        break;
      }
      case BLOCK: {
        const child = node as Block;
        const inner: Unit[] = [];
        const whole = collect(child, false, bigArea, inner) && child.e >= 0;
        if (whole && inner.length === 0) continue; // Sets state and puts it back: nothing at all.
        if (!whole || inner.length !== 1) {
          for (const u of inner) out.push(u);
          run = null;
          pure = false;
          continue;
        }
        unit = inner[0];
        unit.s = child.s;
        unit.e = child.e;
        unit.snap = child.snap;
        unit.sealed = true;
        unit.replay = null;
        break;
      }
      default: {
        const draw = node as DrawNode;
        const box = boxOfPoints(draw.quad);
        unit = {
          kind: node.t === FORM ? "group" : "image", s: draw.s, e: draw.e, snap: draw.snap, sealed: false, replay: null, box,
          seen: draw.snap.clip ? intersect(box, draw.snap.clip) : box, shapes: [], quad: draw.quad, big: true,
          around: !isRoot && block.e >= 0 ? block : null, node: draw,
        };
      }
    }
    if (unit.kind === "path" && run && !run.big && !unit.big && touching(run, unit)) {
      if (between.length || unit.replay) run.replay = [...(run.replay ?? []), ...between, ...(unit.replay ?? [])];
      run.e = unit.e;
      run.sealed = false;
      run.box = union(run.box, unit.box);
      run.seen = run.seen && unit.seen ? union(run.seen, unit.seen) : (run.seen ?? unit.seen);
      for (const shape of unit.shapes) run.shapes.push(shape);
    } else {
      out.push(unit);
      run = unit.kind === "path" ? unit : null;
    }
    between = [];
  }
  return pure;
}

function touching(run: Unit, next: Unit): boolean {
  if (!near(run.box, next.box)) return false;
  const shapes = run.shapes;
  const theirs = next.shapes.length > 64 ? [next.box] : next.shapes;
  for (let k = shapes.length - 1, stop = Math.max(0, shapes.length - TOUCH_BACK); k >= stop; k--) {
    for (const shape of theirs) if (near(shapes[k], shape)) return true;
  }
  return false;
}

/** A page's content read and worked out: what every call starts from. */
interface Listing {
  doc: Doc;
  page: Obj;
  view: View;
  parsed: Parsed;
  /** The objects shown, with the unit each one is. */
  objects: PageObject[];
  units: Unit[];
}

const round = (n: number) => Math.round(n * 1000) / 1000;

function read(doc: Doc, index: number): Listing {
  need(!!mupdf, "The program did not load the PDF library.");
  need(Number.isInteger(index) && index >= 0 && index < doc.countPages(), "There is no page " + (index + 1));
  const page = doc.findPage(index);
  const view = viewOf(page);

  const segments: Segment[] = [];
  const pieces: Uint8Array[] = [];
  let length = 0;
  for (const stream of items(page.get("Contents"))) {
    if (!stream.isStream()) continue;
    let bytes: Uint8Array;
    try {
      // A copy: the buffer's own bytes move when MuPDF's memory grows.
      bytes = stream.readStream().asUint8Array().slice();
    } catch {
      throw new Error("The program cannot read the content of this page. It is possible that the file is damaged.");
    }
    if (pieces.length) length++;
    segments.push({ stream, stamp: isStamp(stream), s: length, e: length + bytes.length, lowest: 0 });
    pieces.push(bytes);
    length += bytes.length;
  }
  const src = new Uint8Array(length);
  // Streams are joined with a newline: an operator never runs from one into the next.
  pieces.forEach((bytes, k) => {
    src.set(bytes, segments[k].s);
    if (k) src[segments[k].s - 1] = 10;
  });

  const xobjects = get(page.getInheritable("Resources"), "XObject");
  const known = new Map<string, XObject>();
  const xobject = (name: string): XObject => {
    let found = known.get(name);
    if (!found) {
      found = { kind: "none" };
      const ref = get(xobjects, name);
      const subtype = ref.isStream() ? ref.get("Subtype") : null;
      const kind = subtype?.isName() ? subtype.asName() : "";
      if (kind === "Image") {
        found = { kind: "image", ref, width: ref.get("Width").asNumber(), height: ref.get("Height").asNumber() };
      } else if (kind === "Form" && !isStamp(ref)) {
        const numbers = (value: Obj, size: number) =>
          value.isArray() && value.length >= size ? Array.from({ length: size }, (_, k) => value.get(k).asNumber()) : null;
        const b = numbers(ref.get("BBox"), 4) ?? [0, 0, 0, 0];
        const box = [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])];
        const matrix = numbers(ref.get("Matrix"), 6) ?? IDENTITY;
        found = { kind: "form", ref, quad: through([box[0], box[3], box[2], box[3], box[0], box[1], box[2], box[1]], matrix) };
      }
      known.set(name, found);
    }
    return found;
  };

  const parsed = parse(src, segments, xobject);
  const all: Unit[] = [];
  const [vx0, vy0, vx1, vy1] = view.visible;
  collect(parsed.root, true, 0.5 * (vx1 - vx0) * (vy1 - vy0), all);

  const sheet: Box = [0, 0, view.width, view.height];
  const pageBox = (box: Box): Box => boxOfPoints(corners(box, view.toPage));
  const own = runs(parsed);
  const objects: PageObject[] = [];
  const units: Unit[] = [];
  let at = 0;
  for (const unit of all) {
    while (at < segments.length - 1 && unit.s >= segments[at + 1].s) at++;
    if (segments[at].stamp) continue;
    const whole = pageBox(unit.box);
    // What shows: inside the clipping area and the page. Something wholly hidden keeps its own box.
    const seen = unit.seen ? intersect(pageBox(unit.seen), sheet) : null;
    const bounds = (seen ?? whole).map(round) as Rect;
    const quad = (unit.quad ? through(unit.quad, view.toPage) : [whole[0], whole[1], whole[2], whole[1], whole[0], whole[3], whole[2], whole[3]]).map(round) as Quad;
    const node = unit.node;
    const object: PageObject = {
      id: objects.length,
      kind: unit.kind,
      bounds,
      quad,
      key: [unit.kind, unit.s + "-" + unit.e, node?.name ?? "", bounds.map((v) => Math.round(v * 10)).join(",")].join("|"),
      // One stretch of the page's own streams, read to its end, holds all of it.
      editable: !parsed.damaged && own.some((run) => unit.s >= run.s && unit.e <= run.e),
    };
    if (unit.kind === "image" && node?.pixels) object.pixels = node.pixels;
    objects.push(object);
    units.push(unit);
  }
  return { doc, page, view, parsed, objects, units };
}

/** A stretch of the page's own content streams with none of stamping.ts's between them: rewritten as one stream. */
interface Run {
  from: number;
  to: number;
  s: number;
  e: number;
}

function runs(parsed: Parsed): Run[] {
  const found: Run[] = [];
  parsed.segments.forEach((segment, k) => {
    if (segment.stamp) return;
    const last = found[found.length - 1];
    if (last && last.to === k - 1) {
      last.to = k;
      last.e = segment.e;
    } else found.push({ from: k, to: k, s: segment.s, e: segment.e });
  });
  return found;
}

/**
 * Every picture, drawing and group the page's content draws, in the order
 * drawn. See the top of this file for what counts as one object.
 */
export function pageObjects(doc: Doc, page: number): PageObject[] {
  return read(doc, page).objects;
}

// ---- Writing ---------------------------------------------------------------

/** Bytes s to e of the joined content are to become text; s equal to e adds. */
interface Splice {
  s: number;
  e: number;
  text: string;
}

/**
 * Put the changed content back. Each run of the page's own streams that is
 * touched becomes one new stream (a stream may be shared with other pages, so
 * none is written over); stamping.ts's streams stay as they are, by reference.
 * A page with none of those ends up with a single content stream.
 */
function write(listing: Listing, splices: Splice[]): void {
  const { doc, page, parsed } = listing;
  const { src, segments } = parsed;
  // Sorting is stable: of two additions at one place, the first given comes first.
  const sorted = [...splices].sort((a, b) => a.s - b.s);
  const contents: Obj[] = [];
  const all = runs(parsed);
  let k = 0;
  while (k < segments.length) {
    const run = all.find((r) => r.from === k);
    if (!run) {
      contents.push(segments[k++].stream);
      continue;
    }
    const mine = sorted.filter((sp) => sp.s >= run.s && sp.e <= run.e);
    if (!mine.length) for (let j = run.from; j <= run.to; j++) contents.push(segments[j].stream);
    else {
      const parts: Uint8Array[] = [];
      let at = run.s;
      for (const sp of mine) {
        need(sp.s >= at, "The program cannot write the content of the page again.");
        parts.push(src.subarray(at, sp.s), Uint8Array.from(sp.text, (ch) => ch.charCodeAt(0)));
        at = sp.e;
      }
      parts.push(src.subarray(at, run.e));
      const bytes = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
      let offset = 0;
      for (const p of parts) {
        bytes.set(p, offset);
        offset += p.length;
      }
      contents.push(doc.addStream(bytes, {}));
    }
    k = run.to + 1;
  }
  if (contents.length === 1) page.put("Contents", contents[0]);
  else {
    const list = doc.newArray();
    for (const stream of contents) list.push(stream);
    page.put("Contents", list);
  }
}

const textOf = (listing: Listing, s: number, e: number) => latin1(listing.parsed.src, s, e);

/** The graphics state operators inside a unit, to be written after it: what later content relies on. */
function replayOf(listing: Listing, unit: Unit): string {
  const spans = unit.replay;
  if (!spans || unit.sealed) return "";
  let text = "";
  for (let k = 0; k < spans.length; k += 2) text += "\n" + textOf(listing, spans[k], spans[k + 1]);
  return text;
}

/** The unit for a listed object, after checking that the page still has it as listed. */
function find(doc: Doc, page: number, object: PageObject): { listing: Listing; unit: Unit; run: Run } {
  const listing = read(doc, page);
  const now = listing.objects[object?.id];
  need(!!now && now.key === object.key && now.kind === object.kind, STALE);
  const unit = listing.units[now.id];
  const run = runs(listing.parsed).find((r) => unit.s >= r.s && unit.e <= r.e);
  need(now.editable && !!run, "You cannot change this object separately.");
  return { listing, unit, run };
}

function checkMatrix(matrix: Matrix): void {
  need(Array.isArray(matrix) && matrix.length === 6 && matrix.every((v) => typeof v === "number" && Number.isFinite(v)), "The matrix must be six numbers");
  need(inverse(matrix) !== null, "You cannot decrease the size of the object to zero.");
}

const NUMBER = "[-+]?(?:\\d+\\.?\\d*|\\.\\d+)";
const OWN_MATRIX = new RegExp("^q\\s+((?:" + NUMBER + "\\s+){6})cm(?![^\\s()<>\\[\\]{}/%])");
const CROP_OPEN = new RegExp("^q\\s+(?:" + NUMBER + "\\s+){4}re\\s+W\\s+n\\s+$");

/**
 * Apply a page-space matrix to one object: move, scale, rotate or skew it,
 * leaving everything else as drawn.
 *
 * The object's operators are wrapped in q X cm … Q, where X is the matrix as
 * seen from the user space in effect where the object starts. Graphics state
 * operators inside the wrapped bytes (a colour set between two shapes of a
 * drawing, say) are written once more after the Q, in order, so later content
 * finds the state it always did: they start from the same state there as they
 * did inside, so they end in the same one. An object that is already a q … Q
 * pair starting with a cm has that cm changed instead, so moving a thing
 * again and again does not pile up wrappers. Line widths scale with the object.
 */
export function transformObject(doc: Doc, page: number, object: PageObject, matrix: Matrix): void {
  checkMatrix(matrix);
  const { listing, unit } = find(doc, page, object);
  const ctm = unit.snap.ctm;
  const back = inverse(ctm);
  need(back !== null, "This object has no size. You cannot move it.");
  const { toPage, toUser } = listing.view;
  // A point of the object goes: X, the matrix in effect, to page space, the change asked for, and back.
  const x = mul(mul(mul(mul(ctm, toPage), matrix), toUser), back);
  const text = textOf(listing, unit.s, unit.e);
  const own = unit.sealed ? OWN_MATRIX.exec(text) : null;
  if (own) {
    const first = own[1].trim().split(/\s+/).map(Number);
    write(listing, [{ s: unit.s, e: unit.s + own[0].length, text: "q " + nums(mul(first, x)) + " cm" }]);
  } else {
    write(listing, [{ s: unit.s, e: unit.e, text: "q " + nums(x) + " cm\n" + text + "\nQ" + replayOf(listing, unit) }]);
  }
}

/**
 * Take one object's painting out of the page. Graphics state operators that
 * stood between its shapes stay, for the content after it.
 */
export function deleteObject(doc: Doc, page: number, object: PageObject): void {
  const { listing, unit } = find(doc, page, object);
  write(listing, [{ s: unit.s, e: unit.e, text: replayOf(listing, unit).slice(1) }]);
}

// ---- Pictures --------------------------------------------------------------

/** A PNG or JPEG as an image of the document, checked before anything is changed. */
function picture(doc: Doc, bytes: Uint8Array): Obj {
  const png = [0x89, 0x50, 0x4e, 0x47].every((b, i) => bytes?.[i] === b);
  const jpeg = bytes?.[0] === 0xff && bytes?.[1] === 0xd8;
  need(png || jpeg, "The image must be a PNG or JPEG file.");
  let image: MuPDF.Image;
  try {
    image = new mupdf.Image(bytes);
    // Decoding now finds damage before anything is changed.
    image.toPixmap().destroy();
  } catch {
    throw new Error("The program cannot read the image. It is possible that the file is damaged.");
  }
  // A PNG's transparency becomes the image's soft mask.
  return doc.addImage(image);
}

/**
 * Name an XObject in the page's resources. The page gets a resource
 * dictionary of its own (a copy one level deep, as stamping.ts makes), since
 * the one it had may be shared with other pages or inherited.
 */
function addResource(doc: Doc, page: Obj, ref: Obj): string {
  const resources = copyDict(doc, page.getInheritable("Resources"));
  const xobjects = copyDict(doc, get(resources, "XObject"));
  let name = "PEI" + ref.asIndirect();
  while (!xobjects.get(name).isNull()) name += "x";
  xobjects.put(name, ref);
  resources.put("XObject", xobjects);
  page.put("Resources", resources);
  return name;
}

function pictureOf(unit: Unit): DrawNode {
  need(unit.kind === "image" && !!unit.node, "That object is not an image.");
  return unit.node;
}

/**
 * Draw another picture (PNG or JPEG bytes) where this one is: in the same
 * four corners, whatever its own proportions. Only this drawing of the old
 * picture changes; the old image stays in the file for its other uses (and,
 * until the file is saved without unused objects, even when it has none).
 */
export function replaceImage(doc: Doc, page: number, object: PageObject, bytes: Uint8Array): void {
  const { listing, unit } = find(doc, page, object);
  const draw = pictureOf(unit);
  const name = addResource(doc, listing.page, picture(doc, bytes));
  write(listing, [{ s: draw.s, e: draw.e, text: "/" + name + " Do" }]);
}

/**
 * Show only the part of a picture inside the crop, where it was: nothing is
 * moved or rescaled. The fractions are of the picture's box as the page is
 * shown: left is cut from the edge that is on the left on screen, top from
 * the one at the top, whatever way the picture's matrix or the page's
 * rotation turns or mirrors its pixels. So only a picture standing square on
 * the page can be cropped; a tilted one is refused. The crop is always
 * measured on the whole picture: cropping again replaces the earlier crop,
 * and a crop of nothing removes it.
 *
 * This is a clipping rectangle around the picture's Do (q … re W n … Q in the
 * picture's own unit square). The hidden pixels remain in the file: anyone
 * can get them back. It is a change of looks, not a way to remove content.
 */
export function cropImage(doc: Doc, page: number, object: PageObject, crop: ImageCrop): void {
  const sides = [crop?.left, crop?.top, crop?.right, crop?.bottom];
  need(sides.every((v) => typeof v === "number" && v >= 0 && v < 1), "Each side of the crop must be a number from 0 to less than 1.");
  need(crop.left + crop.right < 1 && crop.top + crop.bottom < 1, "The crop removes the full image.");
  const { listing, unit } = find(doc, page, object);
  const draw = pictureOf(unit);
  // The picture's unit square to page space.
  const m = mul(draw.snap.ctm, listing.view.toPage);
  const size = Math.max(Math.abs(m[0]), Math.abs(m[1]), Math.abs(m[2]), Math.abs(m[3]));
  const slight = (v: number) => Math.abs(v) <= size * 1e-6;
  const back = inverse(m);
  need(back !== null && ((slight(m[1]) && slight(m[2])) || (slight(m[0]) && slight(m[3]))), "You cannot crop a tilted image. Make the image straight first.");
  // The whole picture's box on the page, cut down, and that taken back into the unit square.
  const [x0, y0, x1, y1] = boxOfPoints(unitQuad(m));
  const [w, h] = [x1 - x0, y1 - y0];
  const kept = boxOfPoints(corners([x0 + crop.left * w, y0 + crop.top * h, x1 - crop.right * w, y1 - crop.bottom * h], back));
  // A crop made here before: the pair directly around the Do, holding only the rectangle.
  let [s, e] = [draw.s, draw.e];
  const around = unit.around;
  if (around && CROP_OPEN.test(textOf(listing, around.s, draw.s)) && /^\s*Q$/.test(textOf(listing, draw.e, around.e))) [s, e] = [around.s, around.e];
  const drawing = textOf(listing, draw.s, draw.e);
  const none = sides.every((v) => v === 0);
  if (none && s === draw.s) return;
  const rect = nums([kept[0], kept[1], kept[2] - kept[0], kept[3] - kept[1]]);
  write(listing, [{ s, e, text: none ? drawing : "q " + rect + " re W n\n" + drawing + "\nQ" }]);
}

/** The state where a run of the page's own content begins and ends. */
function edges(listing: Listing, run: Run) {
  const { boundaries, segments } = listing.parsed;
  const start = boundaries[run.from];
  const end = boundaries[run.to + 1];
  let lowest = start.depth;
  for (let k = run.from; k <= run.to; k++) lowest = Math.min(lowest, segments[k].lowest);
  // As a page starts: nothing set, nothing clipped, nothing open. And never fewer q than at the start.
  const fresh =
    start.snap.ops === null && start.snap.clips === 0 && sameMatrix(start.snap.ctm, IDENTITY) && !start.inText && start.marked === 0 && lowest >= start.depth;
  const settled =
    end.depth === start.depth && !end.inText && end.marked === 0 &&
    end.snap.ops === start.snap.ops && end.snap.clips === start.snap.clips && sameMatrix(end.snap.ctm, start.snap.ctm);
  return { start, end, fresh, settled };
}

/**
 * Splices that draw something after everything in a run, in the graphics
 * state a page starts with: added at the end when the content leaves the
 * state as it found it, and otherwise with a q before the content and after
 * it whatever closes what it left open.
 */
function afterRun(listing: Listing, run: Run, drawing: string): Splice[] {
  const { start, end, fresh, settled } = edges(listing, run);
  need(fresh, "The program cannot safely add to this page, because of the structure of its content.");
  if (settled) return [{ s: run.e, e: run.e, text: "\n" + drawing }];
  const close = "\n" + (end.inText ? "ET\n" : "") + "EMC\n".repeat(end.marked) + "Q\n".repeat(1 + end.depth - start.depth);
  return [
    { s: run.s, e: run.s, text: "q\n" },
    { s: run.e, e: run.e, text: close + drawing },
  ];
}

/**
 * Draw a new picture (PNG or JPEG bytes) over the page's content, filling the
 * page-space rectangle bounds. A header, footer or watermark put on by this
 * editor stays above it.
 */
export function addImage(doc: Doc, page: number, bytes: Uint8Array, bounds: Rect): void {
  need(
    Array.isArray(bounds) && bounds.length === 4 && bounds.every((v) => typeof v === "number" && Number.isFinite(v)) && bounds[2] > bounds[0] && bounds[3] > bounds[1],
    "The image rectangle must have a width and a height larger than zero.",
  );
  const listing = read(doc, page);
  need(!listing.parsed.damaged, "The program cannot add to this page, because it cannot read all of the page content.");
  const all = runs(listing.parsed);
  const run = all.length ? all[all.length - 1] : null;
  // Checked before the image is made, so a refusal leaves nothing behind.
  if (run) afterRun(listing, run, "");
  const [left, top, right, bottom] = bounds;
  // The unit square, y up, to the rectangle in page space, to the content's coordinates.
  const matrix = mul([right - left, 0, 0, top - bottom, left, bottom], listing.view.toUser);
  const name = addResource(doc, listing.page, picture(doc, bytes));
  const drawing = "q " + nums(matrix) + " cm /" + name + " Do Q\n";
  if (run) return write(listing, afterRun(listing, run, drawing));

  // No content of the page's own: a stream for the picture, after what stamping.ts draws behind the page.
  const stream = doc.addStream(drawing, {});
  const streams = listing.parsed.segments.map((segment) => segment.stream);
  const behind = (s: Obj) => {
    const mark = s.get(STAMP_MARK);
    return (mark.isName() && mark.asName() === "Background") || !s.get("PdfEditorBehind").isNull();
  };
  let at = 0;
  while (at < streams.length && behind(streams[at])) at++;
  streams.splice(at, 0, stream);
  if (streams.length === 1) listing.page.put("Contents", stream);
  else {
    const list = doc.newArray();
    for (const s of streams) list.push(s);
    listing.page.put("Contents", list);
  }
}

/** The full names of what inline images abbreviate. */
const INLINE_KEYS: Record<string, string> = {
  BPC: "BitsPerComponent", CS: "ColorSpace", D: "Decode", DP: "DecodeParms", F: "Filter", H: "Height", IM: "ImageMask", I: "Interpolate", W: "Width", L: "Length",
};
const INLINE_NAMES: Record<string, string> = {
  G: "DeviceGray", RGB: "DeviceRGB", CMYK: "DeviceCMYK", I: "Indexed",
  AHx: "ASCIIHexDecode", A85: "ASCII85Decode", LZW: "LZWDecode", Fl: "FlateDecode", RL: "RunLengthDecode", CCF: "CCITTFaxDecode", DCT: "DCTDecode",
};

/** An inline image as an image XObject in a document made only to decode it. */
function inlineAsImage(listing: Listing, inline: InlineImage): { scratch: Doc; ref: Obj } {
  const scratch = new mupdf.PDFDocument();
  const spaces = get(listing.page.getInheritable("Resources"), "ColorSpace");
  const convert = (value: Value, key: string, top: boolean): unknown => {
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.map((v) => convert(v, key, false));
    if ("bytes" in value) return scratch.newByteString(value.bytes);
    if ("dict" in value) return Object.fromEntries(Object.entries(value.dict).map(([k, v]) => [k, convert(v, "", false)]));
    const full = key === "ColorSpace" || key === "Filter" ? (INLINE_NAMES[value.name] ?? value.name) : value.name;
    if (key === "ColorSpace" && top && !/^Device(Gray|RGB|CMYK)$/.test(full)) {
      // A colour space named in the page's resources.
      const named = get(spaces, value.name);
      if (!named.isNull()) return scratch.graftObject(named);
    }
    return scratch.newName(full);
  };
  const dict: Record<string, unknown> = { Type: scratch.newName("XObject"), Subtype: scratch.newName("Image") };
  for (const [key, value] of Object.entries(inline.dict)) {
    const full = INLINE_KEYS[key] ?? key;
    if (full !== "Length") dict[full] = convert(value, full, true);
  }
  return { scratch, ref: scratch.addRawStream(listing.parsed.src.slice(inline.from, inline.to), dict) };
}

/**
 * A picture's pixels as a PNG, with its transparency: the whole picture as
 * stored, not as cropped, scaled or turned on the page. Colours other than
 * grey and RGB are converted to RGB. The document is not changed.
 */
export function objectPicture(doc: Doc, page: number, object: PageObject): Uint8Array {
  const listing = read(doc, page);
  const now = listing.objects[object?.id];
  need(!!now && now.key === object.key && now.kind === object.kind, STALE);
  const node = pictureOf(listing.units[now.id]);
  let scratch: Doc | null = null;
  try {
    let image: MuPDF.Image;
    if (node.inline) {
      const made = inlineAsImage(listing, node.inline);
      scratch = made.scratch;
      image = scratch.loadImage(made.ref);
    } else image = doc.loadImage(node.ref!);
    let pixels = image.toPixmap();
    const space = pixels.getColorSpace();
    if (space && !space.isGray() && !space.isRGB()) pixels = pixels.convertToColorSpace(mupdf.ColorSpace.DeviceRGB);
    const mask = image.getMask();
    const colors = pixels.getColorSpace();
    if (!mask || !colors) return pixels.asPNG().slice();
    const alpha = mask.toPixmap();
    const [width, height] = [pixels.getWidth(), pixels.getHeight()];
    const step = pixels.getNumberOfComponents();
    const n = step - (pixels.getAlpha() ? 1 : 0);
    const joined = new mupdf.Pixmap(colors, [0, 0, width, height], true);
    const from = pixels.getPixels();
    const to = joined.getPixels();
    const cover = alpha.getPixels();
    const [fromStride, toStride] = [pixels.getStride(), joined.getStride()];
    const [maskWidth, maskHeight, maskStride, maskStep] = [alpha.getWidth(), alpha.getHeight(), alpha.getStride(), alpha.getNumberOfComponents()];
    for (let y = 0; y < height; y++) {
      const row = Math.floor((y * maskHeight) / height) * maskStride;
      for (let x = 0; x < width; x++) {
        const a = cover[row + Math.floor((x * maskWidth) / width) * maskStep];
        const source = y * fromStride + x * step;
        const target = y * toStride + x * (n + 1);
        // MuPDF's pixmaps hold colour already multiplied by alpha.
        for (let c = 0; c < n; c++) to[target + c] = Math.round((from[source + c] * a) / 255);
        to[target + n] = a;
      }
    }
    return joined.asPNG().slice();
  } catch {
    throw new Error("The program cannot get the image from the page.");
  } finally {
    scratch?.destroy();
  }
}

// ---- Drawing order ---------------------------------------------------------

/**
 * The graphics state operators in effect at a point, as the fewest that set
 * the same state when written at the start of a page: for each part of the
 * state the last operator that set it, in the order they came. Every gs is
 * kept (the last of each name), since what one sets is not known here, and
 * keeps its place among the others, since it may set what they set.
 */
function stateText(listing: Listing, ops: StateOp | null): string {
  const kept: StateOp[] = [];
  const done = new Set<number>();
  const graphicsStates = new Set<string>();
  for (let op = ops; op; op = op.prev) {
    if (op.cat === 0) {
      const text = textOf(listing, op.s, op.e);
      if (!graphicsStates.has(text)) kept.push(op);
      graphicsStates.add(text);
      continue;
    }
    if (done.has(op.cat)) continue;
    done.add(op.cat);
    // Choosing a colour space also chooses a colour: nothing before it matters to either.
    if (op.cat === 1) done.add(2);
    if (op.cat === 3) done.add(4);
    kept.push(op);
  }
  return kept.reverse().map((op) => textOf(listing, op.s, op.e)).join(" ");
}

function reorder(doc: Doc, page: number, object: PageObject, front: boolean): void {
  const { listing, unit, run } = find(doc, page, object);
  need(unit.snap.clips === 0, "This object is in a clipped area. You cannot change its position in the drawing order.");
  need(edges(listing, run).fresh, "You cannot change the order on this page, because of the structure of its content.");
  // Drawn again in the state it was drawn in: the matrix, then every part of the state that had been set.
  const state = stateText(listing, unit.snap.ops);
  const drawing = "q " + nums(unit.snap.ctm) + " cm" + (state ? " " + state : "") + "\n" + textOf(listing, unit.s, unit.e) + "\nQ\n";
  const cut: Splice = { s: unit.s, e: unit.e, text: replayOf(listing, unit).slice(1) };
  // Additions at the start of the run are given before the cut, which may start there too.
  write(listing, front ? [...afterRun(listing, run, drawing), cut] : [{ s: run.s, e: run.s, text: drawing }, cut]);
}

/**
 * Draw one object after everything else in the page's content, so that it
 * lies over the rest. It is taken out where it was and drawn again at the end
 * inside q … Q, with the matrix and the colours, line style and other state
 * it was drawn with written out before it. Refused for an object inside a
 * clipped area (the clip cannot be carried along). What this editor's header,
 * footer and watermark draw stays above it.
 */
export function bringToFront(doc: Doc, page: number, object: PageObject): void {
  reorder(doc, page, object, true);
}

/** Draw one object before everything else in the page's content, so that it lies under the rest; see bringToFront. */
export function sendToBack(doc: Doc, page: number, object: PageObject): void {
  reorder(doc, page, object, false);
}
