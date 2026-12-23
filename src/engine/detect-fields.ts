/// Finding where form fields belong on a page of a flat form: the lines to
/// write on, the boxes to write in, the rows of small boxes for one character
/// each, the squares to tick and the circles to choose between.
///
/// The page's own content is drawn once into a display list (annotations and
/// existing form fields are left out), which gives its text, with positions,
/// and every stroked and filled path, with what is drawn inside forms already
/// moved to its place. Everything is then turned so that the page's text
/// reads left to right ("upright"), the finding is done there, and the places
/// found are turned back into page space.
///
/// Nothing here changes the document.
import type * as MuPDF from "mupdf";
import type { FieldFormat, FieldProposal, FieldProps, FieldType } from "./form-types";
import type { Rect } from "./types";

/**
 * MuPDF itself, handed in by whoever loads it (see stamping.ts): reading the
 * drawings needs a device made from it.
 */
let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

// ---- Sizes, all in points ----------------------------------------------------

/** How far apart two line ends may be and still meet. */
const TOUCH = 1.5;
/** The thickest line that is still a rule, and the thickest filled rectangle read as a line. */
const THIN = 2.5;
/** The shortest rule to write on; a run of underscores may be shorter. */
const MIN_RULE = 40;
const MIN_UNDERSCORES = 24;
/** The band above a rule that must be clear of everything. */
const CLEAR_ABOVE = 9;
/** Check boxes and radio buttons. */
const MARK_MIN = 6;
const MARK_MAX = 20;
/** Boxes to write in. */
const BOX_MIN_HEIGHT = 10;
const BOX_MIN_WIDTH = 30;
/** A box at least this high, and three lines of the page's text high, takes several lines. */
const MULTILINE_HEIGHT = 36;
/** The largest box of a comb. */
const COMB_MAX_WIDTH = 36;
const COMB_MAX_HEIGHT = 40;
/** How far a label may be from its field: to the side of a line or box, to the side of a mark, above. */
const LABEL_SIDE = 250;
const LABEL_MARK = 25;
const LABEL_ABOVE = 16;
/** A page with more drawing than this is not looked at: it is a map or a plan, not a form. */
const MAX_POINTS = 40000;

// ---- Geometry ----------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];

/** First m, then n. */
const concat = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2];
  const [a, b, c, d] = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det];
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}
function rectThrough(r: Rect, m: Matrix): Rect {
  const xs = [r[0] * m[0] + r[1] * m[2] + m[4], r[2] * m[0] + r[3] * m[2] + m[4]];
  const ys = [r[0] * m[1] + r[1] * m[3] + m[5], r[2] * m[1] + r[3] * m[3] + m[5]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.min(a1, b1) - Math.max(a0, b0);
const intersects = (a: Rect, b: Rect, slack = 0.01) =>
  a[0] < b[2] - slack && b[0] < a[2] - slack && a[1] < b[3] - slack && b[1] < a[3] - slack;

/** Things by where they are, for asking what lies in a rectangle. */
class Grid<T> {
  private readonly buckets = new Map<number, T[]>();
  private static readonly SIZE = 36;
  add(item: T, x0: number, y0: number, x1: number, y1: number): void {
    const s = Grid.SIZE;
    for (let gx = Math.floor(x0 / s); gx <= Math.floor(x1 / s); gx++) {
      for (let gy = Math.floor(y0 / s); gy <= Math.floor(y1 / s); gy++) {
        const key = gx * 4096 + gy;
        const bucket = this.buckets.get(key);
        if (bucket) bucket.push(item);
        else this.buckets.set(key, [item]);
      }
    }
  }
  /** Everything whose own rectangle may touch this one: the caller checks. */
  near(x0: number, y0: number, x1: number, y1: number): T[] {
    const s = Grid.SIZE;
    const [gx0, gx1, gy0, gy1] = [Math.floor(x0 / s), Math.floor(x1 / s), Math.floor(y0 / s), Math.floor(y1 / s)];
    if (gx0 === gx1 && gy0 === gy1) return this.buckets.get(gx0 * 4096 + gy0) ?? [];
    const found = new Set<T>();
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const bucket = this.buckets.get(gx * 4096 + gy);
        if (bucket) for (const item of bucket) found.add(item);
      }
    }
    return [...found];
  }
}

// ---- What is on the page -------------------------------------------------------

/** A horizontal or vertical line: at p across the other axis, from a to b along its own. */
interface Seg {
  p: number;
  a: number;
  b: number;
  /** Its thickness. */
  w: number;
  /** For a horizontal line: whether a vertical one of some length meets it. */
  touched: boolean;
  /** The lines of the other direction that meet it, in order. */
  meets: Seg[];
  /** For a horizontal line: the vertical ones that meet it and go on below, left to right. */
  down: Seg[];
}
interface Circle {
  cx: number;
  cy: number;
  r: number;
  w: number;
}
/** A word, and several words that read as one piece of text. */
interface Word {
  x0: number;
  x1: number;
  /** The baseline, and where the letters reach above and below it. */
  base: number;
  top: number;
  bottom: number;
  size: number;
  text: string;
  bold: boolean;
  line: number;
  /** Something stands between this word and the one before it. */
  apart: boolean;
}
type Piece = Omit<Word, "line" | "apart">;
/** A run of underscores or dots in the text. */
interface Leader {
  x0: number;
  x1: number;
  y: number;
  size: number;
  dots: boolean;
}
interface Seen {
  width: number;
  height: number;
  /** From upright space back to page space. */
  toPage: Matrix;
  /** Quarter turns clockwise from upright to the way the text runs on the page. */
  turns: number;
  hs: Seg[];
  vs: Seg[];
  circles: Circle[];
  /** Anything else that is drawn: pictures, shapes, slanted lines, text running another way. */
  ink: Rect[];
  words: Word[];
  pieces: Piece[];
  leaders: Leader[];
  /** The size of most of the page's text. */
  bodySize: number;
  widgets: Rect[];
  widgetNames: string[];
}

interface RawChar {
  c: string;
  origin: number[];
  quad: number[];
  size: number;
}
interface RawLine {
  /** Quarter turns clockwise of its direction; -1 when it slants. */
  turns: number;
  bold: boolean;
  chars: RawChar[];
}

const isWhite = (color: number[]) =>
  color.length === 4 ? color.every((c) => c <= 0.02) : color.length > 0 && color.every((c) => c >= 0.98);

/** One stretch of a path, between two moves. */
interface Sub {
  pts: number[];
  curves: number;
  closed: boolean;
  /** The longest straight stretch, the length of all of them, and whether all run along an axis. */
  longest: number;
  straight: number;
  square: boolean;
  box: Rect;
}

function readSubs(path: MuPDF.Path, m: Matrix): Sub[] {
  const subs: Sub[] = [];
  let cur: Sub | null = null;
  const start = (x: number, y: number) => {
    cur = { pts: [x, y], curves: 0, closed: false, longest: 0, straight: 0, square: true, box: [x, y, x, y] };
    subs.push(cur);
    return cur;
  };
  const grow = (s: Sub, x: number, y: number) => {
    if (x < s.box[0]) s.box[0] = x;
    if (y < s.box[1]) s.box[1] = y;
    if (x > s.box[2]) s.box[2] = x;
    if (y > s.box[3]) s.box[3] = y;
  };
  const line = (s: Sub, x: number, y: number) => {
    const n = s.pts.length;
    const [dx, dy] = [Math.abs(x - s.pts[n - 2]), Math.abs(y - s.pts[n - 1])];
    const length = dx + dy;
    if (dx > 0.3 && dy > 0.3) s.square = false;
    s.straight += length;
    if (length > s.longest) s.longest = length;
    s.pts.push(x, y);
    grow(s, x, y);
  };
  /** After a close, drawing goes on from where the stretch began. */
  const open = (): Sub => (cur && !cur.closed ? cur : start(cur ? cur.pts[0] : 0, cur ? cur.pts[1] : 0));
  const tx = (x: number, y: number) => x * m[0] + y * m[2] + m[4];
  const ty = (x: number, y: number) => x * m[1] + y * m[3] + m[5];
  path.walk({
    moveTo(x, y) {
      start(tx(x, y), ty(x, y));
    },
    lineTo(x, y) {
      line(open(), tx(x, y), ty(x, y));
    },
    curveTo(x1, y1, x2, y2, x3, y3) {
      const s = open();
      s.curves++;
      grow(s, tx(x1, y1), ty(x1, y1));
      grow(s, tx(x2, y2), ty(x2, y2));
      s.pts.push(tx(x3, y3), ty(x3, y3));
      grow(s, tx(x3, y3), ty(x3, y3));
    },
    closePath() {
      if (!cur || cur.closed) return;
      const s: Sub = cur;
      const n = s.pts.length;
      const gap = Math.abs(s.pts[0] - s.pts[n - 2]) + Math.abs(s.pts[1] - s.pts[n - 1]);
      if (s.curves === 0 && gap > 0.01) line(s, s.pts[0], s.pts[1]);
      s.closed = true;
    },
  });
  return subs;
}

const roundish = (s: Sub) => {
  const [w, h] = [s.box[2] - s.box[0], s.box[3] - s.box[1]];
  const n = s.pts.length;
  const shut = s.closed || Math.abs(s.pts[0] - s.pts[n - 2]) + Math.abs(s.pts[1] - s.pts[n - 1]) < 0.5;
  return shut && s.curves >= 2 && w > 1 && Math.abs(w - h) <= 0.15 * Math.max(w, h) && s.longest <= 0.2 * w;
};
/** The rectangle a stretch of straight lines draws, if it draws one with its sides along the axes. */
function rectOf(s: Sub): Rect | null {
  if (s.curves > 0 || !s.square) return null;
  const n = s.pts.length / 2;
  const shut = Math.abs(s.pts[0] - s.pts[2 * n - 2]) + Math.abs(s.pts[1] - s.pts[2 * n - 1]) < 0.3;
  if (!(n === 4 || (n === 5 && shut))) return null;
  // Four corners, each of them on the box around them all.
  for (let i = 0; i < 4; i++) {
    const [x, y] = [s.pts[2 * i], s.pts[2 * i + 1]];
    const onX = Math.abs(x - s.box[0]) < 0.3 || Math.abs(x - s.box[2]) < 0.3;
    const onY = Math.abs(y - s.box[1]) < 0.3 || Math.abs(y - s.box[3]) < 0.3;
    if (!onX || !onY) return null;
  }
  return s.box;
}
/** How far b lies inside a, when it does so by about the same small amount on every side; else 0. */
function insetOf(a: Rect, b: Rect): number {
  const gaps = [b[0] - a[0], b[1] - a[1], a[2] - b[2], a[3] - b[3]];
  const [least, most] = [Math.min(...gaps), Math.max(...gaps)];
  return least > 0.05 && most <= 4 && most - least < 1 ? (least + most) / 2 : 0;
}

/** Read the page: its text first, to learn which way it runs, then its drawings. */
function look(page: MuPDF.PDFPage): Seen | null {
  const bounds = page.getBounds();
  const [pageWidth, pageHeight] = [bounds[2] - bounds[0], bounds[3] - bounds[1]];
  const identity: Matrix = [1, 0, 0, 1, 0, 0];

  const list = new mupdf.DisplayList(bounds);
  const lines: RawLine[] = [];
  const hs: Seg[] = [];
  const vs: Seg[] = [];
  const circles: Circle[] = [];
  const ink: Rect[] = [];
  let toUpright: Matrix = identity;
  let turns = 0;
  try {
    const recorder = new mupdf.DisplayListDevice(list);
    try {
      // The page's content only: comments and form fields are not part of the paper form.
      page.runPageContents(recorder, identity);
      recorder.close();
    } finally {
      recorder.destroy();
    }

    const text = list.toStructuredText("preserve-whitespace");
    try {
      let line: RawLine | null = null;
      text.walk({
        beginLine(_bounds, wmode, direction) {
          const angle = (Math.atan2(direction[1], direction[0]) * 2) / Math.PI;
          const quarter = Math.round(angle);
          const straight = wmode === 0 && Math.abs(angle - quarter) < 0.06;
          line = { turns: straight ? (quarter + 4) % 4 : -1, bold: false, chars: [] };
          lines.push(line);
        },
        onChar(c, origin, font, size, quad) {
          if (!line || !(size > 0)) return;
          if (line.chars.length === 0) line.bold = font.isBold();
          line.chars.push({ c, origin, quad, size });
        },
      });
    } finally {
      text.destroy();
    }

    // The way most of the text runs is upright.
    const count = [0, 0, 0, 0];
    for (const l of lines) if (l.turns >= 0) count[l.turns] += l.chars.length;
    turns = count.indexOf(Math.max(...count));
    toUpright = concat(
      [1, 0, 0, 1, -bounds[0], -bounds[1]],
      turns === 0
        ? identity
        : turns === 1
          ? [0, -1, 1, 0, 0, pageWidth]
          : turns === 2
            ? [-1, 0, 0, -1, pageWidth, pageHeight]
            : [0, 1, -1, 0, pageHeight, 0],
    );

    let total = 0;
    /** Inside a pattern's tile or a mask, nothing is drawn where it seems to be. */
    let hidden = 0;
    const segment = (x0: number, y0: number, x1: number, y1: number, w: number) => {
      const [dx, dy] = [Math.abs(x1 - x0), Math.abs(y1 - y0)];
      if (dx < 0.5 && dy < 0.5) return;
      const flat = dy <= 0.3 + 0.002 * dx;
      const tall = dx <= 0.3 + 0.002 * dy;
      if ((!flat && !tall) || w > 4) {
        ink.push([Math.min(x0, x1) - w / 2, Math.min(y0, y1) - w / 2, Math.max(x0, x1) + w / 2, Math.max(y0, y1) + w / 2]);
      } else if (flat) {
        hs.push({ p: (y0 + y1) / 2, a: Math.min(x0, x1), b: Math.max(x0, x1), w, touched: false, meets: [], down: [] });
      } else {
        vs.push({ p: (x0 + x1) / 2, a: Math.min(y0, y1), b: Math.max(y0, y1), w, touched: false, meets: [], down: [] });
      }
    };
    const outline = (r: Rect, w: number) => {
      segment(r[0], r[1], r[2], r[1], w);
      segment(r[0], r[3], r[2], r[3], w);
      segment(r[0], r[1], r[0], r[3], w);
      segment(r[2], r[1], r[2], r[3], w);
    };
    /** The filled rectangles last drawn: a smaller white one on top of one makes it a frame. */
    const filled: Rect[] = [];

    /**
     * A path handed to the device lives in the display list's own memory, and
     * MuPDF's wrapper for it would let go of it whenever the garbage collector
     * got round to it: after the list is gone. So each wrapper is let go of
     * here, as soon as it has been read.
     */
    const done = (...handed: { destroy(): void }[]) => {
      for (const one of handed) one.destroy();
    };
    const device = new mupdf.Device({
      strokePath(path, stroke, ctm, colorspace, color, alpha) {
        const skip = hidden > 0 || alpha < 0.05 || isWhite(color) || total > MAX_POINTS;
        const m = concat(ctm, toUpright);
        const w = Math.max(0.1, stroke.getLineWidth() * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])));
        const subs = skip ? [] : readSubs(path, m);
        done(path, stroke, colorspace);
        for (const s of subs) {
          total += s.pts.length / 2;
          if (s.curves === 0) {
            for (let i = 2; i < s.pts.length; i += 2) segment(s.pts[i - 2], s.pts[i - 1], s.pts[i], s.pts[i + 1], w);
            continue;
          }
          const [bw, bh] = [s.box[2] - s.box[0], s.box[3] - s.box[1]];
          if (roundish(s)) {
            circles.push({ cx: (s.box[0] + s.box[2]) / 2, cy: (s.box[1] + s.box[3]) / 2, r: (bw + bh) / 4, w });
          } else if (s.closed && s.square && s.curves <= 8 && s.straight >= bw + bh) {
            // A box with rounded corners.
            outline(s.box, w);
          } else {
            ink.push([s.box[0] - w / 2, s.box[1] - w / 2, s.box[2] + w / 2, s.box[3] + w / 2]);
          }
        }
      },
      fillPath(path, _evenOdd, ctm, colorspace, color, alpha) {
        const skip = hidden > 0 || alpha < 0.05 || total > MAX_POINTS;
        const white = isWhite(color);
        const subs = skip ? [] : readSubs(path, concat(ctm, toUpright));
        done(path, colorspace);
        if (skip) return;
        for (const s of subs) total += s.pts.length / 2;
        const rects = subs.map(rectOf);
        if (!white && subs.length === 2) {
          // A frame filled as the space between two rectangles, or a ring as that between two circles.
          const [a, b] = [rects[0], rects[1]];
          const frame = a && b ? insetOf(a, b) || insetOf(b, a) : 0;
          if (a && b && frame) {
            const outer: Rect = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
            outline([outer[0] + frame / 2, outer[1] + frame / 2, outer[2] - frame / 2, outer[3] - frame / 2], frame);
            return;
          }
          if (roundish(subs[0]) && roundish(subs[1])) {
            const outside = insetOf(subs[0].box, subs[1].box) ? subs[0].box : subs[1].box;
            const ring = insetOf(subs[0].box, subs[1].box) || insetOf(subs[1].box, subs[0].box);
            if (ring) {
              const r = (outside[2] - outside[0] + outside[3] - outside[1]) / 4 - ring / 2;
              circles.push({ cx: (outside[0] + outside[2]) / 2, cy: (outside[1] + outside[3]) / 2, r, w: ring });
              return;
            }
          }
        }
        subs.forEach((s, i) => {
          const r = rects[i];
          if (!r) {
            if (!white && s.pts.length > 4) ink.push([...s.box]);
            return;
          }
          const [w, h] = [r[2] - r[0], r[3] - r[1]];
          if (white) {
            for (let k = filled.length - 1; k >= 0; k--) {
              const inset = insetOf(filled[k], r);
              if (!inset) continue;
              const o = filled[k];
              outline([o[0] + inset / 2, o[1] + inset / 2, o[2] - inset / 2, o[3] - inset / 2], inset);
              filled.splice(k, 1);
              break;
            }
          } else if (Math.min(w, h) <= THIN) {
            if (w >= h) segment(r[0], (r[1] + r[3]) / 2, r[2], (r[1] + r[3]) / 2, h);
            else segment((r[0] + r[2]) / 2, r[1], (r[0] + r[2]) / 2, r[3], w);
          } else {
            filled.push([...r]);
            if (filled.length > 16) filled.shift();
          }
        });
      },
      fillImage(_image, ctm) {
        if (hidden === 0) ink.push(rectThrough([0, 0, 1, 1], concat(ctm, toUpright)));
      },
      fillImageMask(_image, ctm, colorspace) {
        done(colorspace);
        if (hidden === 0) ink.push(rectThrough([0, 0, 1, 1], concat(ctm, toUpright)));
      },
      beginTile() {
        hidden++;
        return 0;
      },
      endTile() {
        hidden--;
      },
      beginMask(_area, _luminosity, colorspace) {
        done(colorspace);
        hidden++;
      },
      endMask() {
        hidden--;
      },
    });
    try {
      list.run(device, identity);
      device.close();
    } finally {
      device.destroy();
    }
    if (total > MAX_POINTS) return null;
  } finally {
    list.destroy();
  }

  const upright = turns % 2 === 0 ? [pageWidth, pageHeight] : [pageHeight, pageWidth];
  const seen: Seen = {
    width: upright[0],
    height: upright[1],
    toPage: invert(toUpright),
    turns,
    hs: joined(hs),
    vs: joined(vs),
    circles,
    ink: [],
    words: [],
    pieces: [],
    leaders: [],
    bodySize: 10,
    widgets: [],
    widgetNames: [],
  };
  // A shape over most of the page is a background or a watermark, and hides nothing.
  seen.ink = ink.filter((r) => r[2] - r[0] < 0.5 * seen.width || r[3] - r[1] < 0.5 * seen.height);
  meet(seen.hs, seen.vs);
  readText(seen, lines, toUpright);
  readWidgets(seen, page, toUpright);
  return seen;
}

/** Lines that lie along one another and overlap or nearly meet become one line. */
function joined(segs: Seg[]): Seg[] {
  segs.sort((s, t) => s.p - t.p);
  const out: Seg[] = [];
  for (let i = 0; i < segs.length; ) {
    let j = i + 1;
    while (j < segs.length && segs[j].p - segs[j - 1].p <= 0.5) j++;
    const group = j - i === 1 ? [segs[i]] : segs.slice(i, j).sort((s, t) => s.a - t.a);
    let cur = group[0];
    for (let k = 1; k < group.length; k++) {
      const s = group[k];
      if (s.a <= cur.b + 2.5) {
        if (s.b > cur.b) cur.b = s.b;
        if (s.w > cur.w) cur.w = s.w;
      } else {
        if (cur.b - cur.a >= 3) out.push(cur);
        cur = s;
      }
    }
    if (cur.b - cur.a >= 3) out.push(cur);
    i = j;
  }
  return out;
}

/** Note which horizontal and vertical lines meet. Both lists come out in order. */
function meet(hs: Seg[], vs: Seg[]): void {
  hs.sort((s, t) => s.p - t.p || s.a - t.a);
  vs.sort((s, t) => s.p - t.p || s.a - t.a);
  for (const h of hs) {
    let lo = 0;
    let hi = vs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (vs[mid].p < h.a - TOUCH) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < vs.length && vs[k].p <= h.b + TOUCH; k++) {
      const v = vs[k];
      if (v.a - TOUCH > h.p || h.p > v.b + TOUCH) continue;
      // The short strokes that end some lines to write on do not make one a border.
      if (v.b - v.a >= 6) h.touched = true;
      h.meets.push(v);
      v.meets.push(h);
      if (v.b > h.p + 3) h.down.push(v);
    }
  }
}

const LEADER = /_{3,}|(?:\.[ \u00a0]?){5,}|\u2026{2,}/g;

function readText(seen: Seen, lines: RawLine[], m: Matrix): void {
  const sizes: number[] = [];
  const vGrid = new Grid<Seg>();
  for (const v of seen.vs) vGrid.add(v, v.p, v.a, v.p, v.b);
  const cGrid = new Grid<Circle>();
  for (const c of seen.circles) cGrid.add(c, c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r);
  /** Whether a line or a circle stands in the gap between two words. */
  const parted = (left: number, right: number, base: number, size: number) => {
    const [top, bottom] = [base - 0.6 * size, base - 0.1 * size];
    for (const v of vGrid.near(left - 0.5, top, right + 0.5, bottom)) {
      if (v.p > left - 0.5 && v.p < right + 0.5 && v.a < bottom && v.b > top) return true;
    }
    for (const c of cGrid.near(left - 0.5, top, right + 0.5, bottom)) {
      if (c.cx > left - 0.5 && c.cx < right + 0.5 && c.cy - c.r < bottom && c.cy + c.r > top) return true;
    }
    return false;
  };

  lines.forEach((raw, lineIndex) => {
    if (raw.chars.length === 0) return;
    const chars = raw.chars.map(({ c, origin, quad, size }) => {
      const xs = [0, 2, 4, 6].map((i) => quad[i] * m[0] + quad[i + 1] * m[2] + m[4]);
      const ys = [0, 2, 4, 6].map((i) => quad[i] * m[1] + quad[i + 1] * m[3] + m[5]);
      return {
        c,
        size,
        x0: Math.min(...xs),
        x1: Math.max(...xs),
        y0: Math.min(...ys),
        y1: Math.max(...ys),
        base: origin[0] * m[1] + origin[1] * m[3] + m[5],
        used: false,
      };
    });
    if (raw.turns !== seen.turns) {
      // Text running another way is only something in the way.
      const inked = chars.filter((ch) => ch.c.trim() !== "");
      if (inked.length > 0) {
        seen.ink.push([
          Math.min(...inked.map((ch) => ch.x0)),
          Math.min(...inked.map((ch) => ch.y0)),
          Math.max(...inked.map((ch) => ch.x1)),
          Math.max(...inked.map((ch) => ch.y1)),
        ]);
      }
      return;
    }

    // Runs of underscores and dots are lines to write on, not words.
    const whole = chars.map((ch) => (ch.c.length === 1 ? ch.c : "?")).join("");
    for (const match of whole.matchAll(LEADER)) {
      const found = match[0].trimEnd();
      const [from, to] = [match.index, match.index + found.length];
      for (let i = from; i < to; i++) chars[i].used = true;
      const dots = found[0] !== "_";
      // Dots that lead to a page number belong to a list of contents.
      if (dots && /^\s*[0-9ivxlc]{1,5}\s*$/i.test(whole.slice(to))) continue;
      const first = chars[from];
      seen.leaders.push({
        x0: first.x0,
        x1: chars[to - 1].x1,
        y: first.base + (dots ? 0 : 0.1 * first.size),
        size: first.size,
        dots,
      });
    }

    let word: Word | null = null;
    let apart = false;
    let last = -Infinity;
    for (const ch of chars) {
      if (ch.used || ch.c.trim() === "") {
        if (ch.used) apart = true;
        word = null;
        continue;
      }
      if (word && (ch.x0 - last > 0.3 * ch.size || ch.x0 < last - ch.size)) word = null;
      if (!word) {
        word = {
          x0: ch.x0,
          x1: ch.x1,
          base: ch.base,
          top: ch.base - 0.72 * ch.size,
          bottom: ch.base + 0.21 * ch.size,
          size: ch.size,
          text: "",
          bold: raw.bold,
          line: lineIndex,
          apart,
        };
        apart = false;
        seen.words.push(word);
      }
      word.text += ch.c;
      word.x1 = Math.max(word.x1, ch.x1);
      if (ch.size > word.size) {
        word.size = ch.size;
        word.top = Math.min(word.top, ch.base - 0.72 * ch.size);
      }
      last = ch.x1;
      sizes.push(ch.size);
    }
  });

  let piece: Piece | null = null;
  let before: Word | null = null;
  for (const w of seen.words) {
    const gap = before ? w.x0 - before.x1 : 0;
    const goesOn =
      before !== null && before.line === w.line && !w.apart && gap >= -1 && gap <= 0.75 * Math.max(w.size, before.size) &&
      !parted(before.x1, w.x0, w.base, w.size);
    if (piece && goesOn) {
      piece.text += " " + w.text;
      piece.x1 = w.x1;
      piece.top = Math.min(piece.top, w.top);
      piece.bottom = Math.max(piece.bottom, w.bottom);
      piece.size = Math.max(piece.size, w.size);
    } else {
      piece = { x0: w.x0, x1: w.x1, base: w.base, top: w.top, bottom: w.bottom, size: w.size, text: w.text, bold: w.bold };
      seen.pieces.push(piece);
    }
    before = w;
  }
  if (sizes.length > 0) seen.bodySize = sizes.sort((a, b) => a - b)[sizes.length >> 1];
}

/** The form fields the page already has: where they are, and their names. */
function readWidgets(seen: Seen, page: MuPDF.PDFPage, toUpright: Matrix): void {
  const annots = page.getObject().get("Annots");
  if (!annots.isArray()) return;
  const m = concat(page.getTransform(), toUpright);
  for (let i = 0; i < annots.length; i++) {
    const annot = annots.get(i);
    if (!annot.isDictionary() || annot.get("Subtype").asName() !== "Widget") continue;
    const rect = annot.get("Rect");
    if (rect.isArray() && rect.length === 4) {
      const [a, b, c, d] = [0, 1, 2, 3].map((k) => rect.get(k).asNumber());
      const r = rectThrough([Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)], m);
      if (r.every(Number.isFinite)) seen.widgets.push(r);
    }
    const parts: string[] = [];
    for (let node = annot, depth = 0; node.isDictionary() && depth < 32; node = node.get("Parent"), depth++) {
      const t = node.get("T");
      if (t.isString()) parts.unshift(t.asString());
    }
    if (parts.length > 0) seen.widgetNames.push(parts.join("."));
  }
}

// ---- Finding -------------------------------------------------------------------

interface Cell {
  r: Rect;
  /** The thickness of its border. */
  w: number;
  empty: boolean;
  /** What is written in it. */
  text: string;
}

type LabelSide = "left" | "above" | "below" | "right";
interface Label {
  text: string;
  size: number;
  side: LabelSide;
  /** How far away it is. */
  gap: number;
  piece: Piece | null;
}

interface Candidate {
  kind: "rule" | "box" | "cell" | "comb" | "check" | "radio";
  /** Where the field goes, in upright space. */
  r: Rect;
  /** The band in which text counts as being on the same line. */
  band: [number, number];
  label: Label | null;
  confidence: number;
  why: string;
  type: FieldType;
  props: Partial<Omit<FieldProps, "bounds">>;
  /** For a rule: the line itself, and the run of characters it is, if it is one. */
  rule?: { y: number; w: number; leader: Leader | null; x0: number; x1: number };
  /** For a radio button: its group. For a mark: the label that is its own. */
  group?: number;
  own?: Label | null;
  dropped?: boolean;
}

/** The squares, rectangles and table cells the lines enclose. */
function findCells(seen: Seen): Cell[] {
  const cells: Cell[] = [];
  const had = new Set<string>();
  for (const h of seen.hs) {
    for (let i = 0; i + 1 < h.down.length; i++) {
      const [a, b] = [h.down[i], h.down[i + 1]];
      if (b.p - a.p < 4) continue;
      const reach = Math.min(a.b, b.b) + TOUCH;
      for (const h2 of a.meets) {
        if (h2.p < h.p + 4) continue;
        if (h2.p > reach) break;
        if (h2.a - TOUCH > a.p || h2.b + TOUCH < b.p) continue;
        const key = Math.round(a.p / 2) + ":" + Math.round(h.p / 2) + ":" + Math.round(b.p / 2) + ":" + Math.round(h2.p / 2);
        if (!had.has(key)) {
          had.add(key);
          cells.push({ r: [a.p, h.p, b.p, h2.p], w: Math.max(a.w, b.w, h.w, h2.w), empty: true, text: "" });
        }
        break;
      }
    }
  }
  return cells;
}

const SIGNATURE = /\b(?:signatures?|signed|sign\s+here)\b/i;
const DATE =
  /^(?:(?:today'?s |birth ?)?date(?: of [a-z]+(?: [a-z]+)?| signed)?(?: \(?[dmy]{1,4}(?:[/\-. ][dmy]{1,4}){1,2}\)?)?|d\.? ?o\.? ?b\.?)$/i;

/** A label as a name: without its colon, leaders, numbering or brackets. */
export function cleanLabel(text: string): string {
  let t = text.replace(/\s+/g, " ").trim();
  t = t.replace(/[\s:;,._\u2026*?\u2013\u2014-]+$/, "");
  t = t.replace(/^(?:\(?(?:\d{1,3}(?:\.\d{1,2})*|[a-zA-Z]|[ivx]{2,4})[.)]|\d{1,3}(?:\.\d{1,2})+)\s+/, "");
  t = t.replace(/^[\s\u2022\u00b7*\u2013-]+/, "");
  const bracketed = /^\((.*)\)$/.exec(t);
  if (bracketed) t = bracketed[1].trim();
  return t;
}

const quote = (text: string) => '"' + (text.length > 40 ? text.slice(0, 40).trim() + "\u2026" : text) + '"';
const WHERE: Record<LabelSide, string> = { left: "after", above: "under", below: "above", right: "before" };

function find(seen: Seen): Candidate[] {
  const { hs, vs, circles, pieces, words, leaders, ink } = seen;
  const candidates: Candidate[] = [];

  const hGrid = new Grid<Seg>();
  for (const h of hs) hGrid.add(h, h.a, h.p, h.b, h.p);
  const vGrid = new Grid<Seg>();
  for (const v of vs) vGrid.add(v, v.p, v.a, v.p, v.b);
  const wordGrid = new Grid<Word>();
  for (const w of words) wordGrid.add(w, w.x0, w.top, w.x1, w.bottom);
  const pieceGrid = new Grid<Piece>();
  for (const p of pieces) pieceGrid.add(p, p.x0, p.top, p.x1, p.bottom);
  const inkGrid = new Grid<Rect>();
  for (const r of ink) inkGrid.add(r, r[0], r[1], r[2], r[3]);
  const circleGrid = new Grid<Circle>();
  for (const c of circles) circleGrid.add(c, c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r);
  const leaderGrid = new Grid<Leader>();
  for (const l of leaders) leaderGrid.add(l, l.x0, l.y - 1, l.x1, l.y);

  const wordsIn = (r: Rect) =>
    wordGrid.near(r[0], r[1], r[2], r[3]).filter((w) => {
      const [cx, cy] = [(w.x0 + w.x1) / 2, (w.top + w.bottom) / 2];
      return cx > r[0] && cx < r[2] && cy > r[1] && cy < r[3];
    });
  /** Whether anything is drawn inside a rectangle, its own border aside. */
  const drawnIn = (r: Rect, own?: Circle) => {
    const inner: Rect = [r[0] + 2, r[1] + 2, r[2] - 2, r[3] - 2];
    if (inner[2] <= inner[0] || inner[3] <= inner[1]) return false;
    for (const k of inkGrid.near(...inner)) if (intersects(k, inner)) return true;
    for (const h of hGrid.near(...inner)) if (h.p > inner[1] && h.p < inner[3] && overlap(h.a, h.b, inner[0], inner[2]) > 1) return true;
    for (const v of vGrid.near(...inner)) if (v.p > inner[0] && v.p < inner[2] && overlap(v.a, v.b, inner[1], inner[3]) > 1) return true;
    for (const c of circleGrid.near(...inner)) {
      if (c === own || c.cx <= r[0] || c.cx >= r[2] || c.cy <= r[1] || c.cy >= r[3]) continue;
      // Rings around one middle are one circle.
      if (!own || Math.abs(c.cx - own.cx) >= 1 || Math.abs(c.cy - own.cy) >= 1) return true;
    }
    for (const l of leaderGrid.near(...inner)) if (l.y > r[1] && l.y < r[3] + 2 && overlap(l.x0, l.x1, r[0], r[2]) > 1) return true;
    return false;
  };

  // ---- Boxes, combs and tables ----
  const cells = findCells(seen);
  for (const cell of cells) {
    const inside = wordsIn(cell.r);
    cell.text = inside.map((w) => w.text).join(" ");
    cell.empty = inside.length === 0 && !drawnIn(cell.r);
  }
  // Cells that share a side belong together.
  const parent = cells.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  const byLeft = cells.map((_, i) => i).sort((i, j) => cells[i].r[0] - cells[j].r[0]);
  const byTop = cells.map((_, i) => i).sort((i, j) => cells[i].r[1] - cells[j].r[1]);
  const pair = (order: number[], near: 0 | 1, far: 2 | 3, from: 0 | 1, to: 2 | 3) => {
    for (const i of order) {
      const c = cells[i].r;
      let lo = 0;
      let hi = order.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cells[order[mid]].r[near] < c[far] - 2) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo; k < order.length && cells[order[k]].r[near] <= c[far] + 2; k++) {
        const d = cells[order[k]].r;
        if (overlap(c[from], c[to], d[from], d[to]) > 2) parent[root(i)] = root(order[k]);
      }
    }
  };
  pair(byLeft, 0, 2, 1, 3);
  pair(byTop, 1, 3, 0, 2);
  const groups = new Map<number, Cell[]>();
  cells.forEach((cell, i) => {
    const group = groups.get(root(i));
    if (group) group.push(cell);
    else groups.set(root(i), [cell]);
  });

  const inset = (r: Rect, w: number): Rect => {
    const by = Math.min(Math.max(w, 0.5), (r[2] - r[0]) / 4, (r[3] - r[1]) / 4);
    return [r[0] + by, r[1] + by, r[2] - by, r[3] - by];
  };
  const multilineFrom = Math.max(MULTILINE_HEIGHT, 3 * 1.2 * seen.bodySize);
  const smallSquare = (r: Rect) => {
    const [w, h] = [r[2] - r[0], r[3] - r[1]];
    return w >= MARK_MIN && h >= MARK_MIN && w <= MARK_MAX && h <= MARK_MAX && Math.abs(w - h) <= 0.2 * Math.max(w, h);
  };
  const combSized = (r: Rect) => r[2] - r[0] >= 6 && r[2] - r[0] <= COMB_MAX_WIDTH && r[3] - r[1] >= 8 && r[3] - r[1] <= COMB_MAX_HEIGHT;
  const blank = (type: FieldType, kind: Candidate["kind"], r: Rect, band?: [number, number]): Candidate => ({
    kind,
    r,
    band: band ?? [r[1] - 1, r[3] + 1],
    label: null,
    confidence: 0,
    why: "",
    type,
    props: {},
  });
  const comb = (row: Cell[]) => {
    const r: Rect = [row[0].r[0], Math.min(...row.map((c) => c.r[1])), row[row.length - 1].r[2], Math.max(...row.map((c) => c.r[3]))];
    const c = blank("text", "comb", inset(r, Math.max(...row.map((cell) => cell.w))));
    c.props = { comb: true, maxLength: row.length };
    c.confidence = row.length >= 4 ? 0.85 : 0.7;
    c.why = "a row of " + row.length + " equal small boxes";
    candidates.push(c);
  };

  /** Empty boxes standing alone, which may yet be a row of boxes with gaps between them. */
  const alone: Cell[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      if (group[0].empty) alone.push(group[0]);
      continue;
    }
    const first = group[0].r;
    const widths = group.map((c) => c.r[2] - c.r[0]);
    const even = Math.max(...widths) - Math.min(...widths) <= Math.max(1, 0.05 * Math.max(...widths));
    const oneRow = group.every((c) => Math.abs(c.r[1] - first[1]) <= TOUCH && Math.abs(c.r[3] - first[3]) <= TOUCH);
    const blanks = group.filter((c) => c.empty).length;
    if (oneRow && even && blanks === group.length && group.every((c) => combSized(c.r))) {
      comb(group.sort((c, d) => c.r[0] - d.r[0]));
      continue;
    }
    if (blanks === group.length) {
      // A few empty boxes side by side are each a box; a whole empty grid is ruled paper.
      if (group.length <= 6) alone.push(...group);
      continue;
    }
    // A table: its empty cells are to be filled in when their row or column says what goes there.
    for (const cell of group) {
      const [w, h] = [cell.r[2] - cell.r[0], cell.r[3] - cell.r[1]];
      if (!cell.empty || h < BOX_MIN_HEIGHT || w < 20) continue;
      let beside: Cell | null = null;
      let header: Cell | null = null;
      for (const other of group) {
        if (other.text === "") continue;
        const o = other.r;
        if (o[2] <= cell.r[0] + TOUCH && overlap(o[1], o[3], cell.r[1], cell.r[3]) > 0.5 * Math.min(h, o[3] - o[1])) {
          if (!beside || o[2] > beside.r[2]) beside = other;
        }
        if (o[3] <= cell.r[1] + TOUCH && overlap(o[0], o[2], cell.r[0], cell.r[2]) > 0.5 * Math.min(w, o[2] - o[0])) {
          if (!header || o[1] < header.r[1]) header = other;
        }
      }
      if (!beside && !header) continue;
      const c = blank("text", "cell", inset(cell.r, cell.w));
      if (h >= multilineFrom) c.props.multiline = true;
      const names = [beside, header].filter((x): x is Cell => x !== null).map((x) => cleanLabel(x.text)).filter((t) => t !== "");
      if (names.length > 0) c.label = { text: names.join(" "), size: seen.bodySize, side: beside ? "left" : "above", gap: 0, piece: null };
      c.confidence = blanks >= 2 || group.length <= 4 ? 0.75 : 0.45;
      c.why =
        "an empty table cell" +
        (header ? " under " + quote(cleanLabel(header.text)) : "") +
        (beside ? " beside " + quote(cleanLabel(beside.text)) : "");
      candidates.push(c);
    }
  }

  // Boxes of one size in a row with small even gaps are a comb too.
  alone.sort((c, d) => Math.round(c.r[1] / 3) - Math.round(d.r[1] / 3) || c.r[0] - d.r[0]);
  const inComb = new Set<Cell>();
  for (let i = 0; i < alone.length; ) {
    const run = [alone[i]];
    let step = 0;
    for (let j = i + 1; j < alone.length; j++) {
      const [c, d] = [run[run.length - 1].r, alone[j].r];
      const gap = d[0] - c[2];
      const same = Math.abs(d[1] - c[1]) <= 1 && Math.abs(d[3] - c[3]) <= 1 && Math.abs(d[2] - d[0] - (c[2] - c[0])) <= 1;
      if (!same || !combSized(d) || gap < -TOUCH || gap > 0.6 * (c[2] - c[0]) || (run.length > 1 && Math.abs(gap - step) > 1)) break;
      if (wordsIn([c[2], c[1], d[0], c[3]]).length > 0) break;
      step = gap;
      run.push(alone[j]);
    }
    if (run.length >= 3 && combSized(run[0].r)) {
      comb(run);
      for (const cell of run) inComb.add(cell);
    }
    i += run.length;
  }
  for (const cell of alone) {
    if (inComb.has(cell)) continue;
    const [w, h] = [cell.r[2] - cell.r[0], cell.r[3] - cell.r[1]];
    if (smallSquare(cell.r)) {
      candidates.push(blank("checkbox", "check", [...cell.r]));
    } else if (h >= BOX_MIN_HEIGHT && w >= BOX_MIN_WIDTH) {
      const c = blank("text", "box", inset(cell.r, cell.w));
      if (h >= multilineFrom) c.props.multiline = true;
      candidates.push(c);
    }
  }

  // ---- Circles ----
  for (const c of circles) {
    const r: Rect = [c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r];
    if (2 * c.r < MARK_MIN || 2 * c.r > MARK_MAX) continue;
    if (wordsIn(r).length > 0 || drawnIn([r[0] - 1, r[1] - 1, r[2] + 1, r[3] + 1], c)) continue;
    // Of rings around one middle, the outermost.
    if (circleGrid.near(...r).some((o) => o !== c && Math.abs(o.cx - c.cx) < 1 && Math.abs(o.cy - c.cy) < 1 && o.r > c.r)) continue;
    candidates.push(blank("radio", "radio", r));
  }

  // ---- Rules ----
  /** What stands in a band above a rule: the stretch of the rule each thing takes, and its lower edge. */
  const standing = (x0: number, x1: number, top: number, bottom: number, self: Seg | null): [number, number, number][] => {
    const found: [number, number, number][] = [];
    if (bottom <= top) return found;
    for (const w of wordGrid.near(x0, top, x1, bottom)) if (w.bottom > top && w.top < bottom && w.x1 > x0 && w.x0 < x1) found.push([w.x0, w.x1, w.bottom]);
    for (const k of inkGrid.near(x0, top, x1, bottom)) if (k[3] > top && k[1] < bottom && k[2] > x0 && k[0] < x1) found.push([k[0], k[2], k[3]]);
    for (const h of hGrid.near(x0, top, x1, bottom)) if (h !== self && h.p > top && h.p < bottom && h.b > x0 && h.a < x1) found.push([h.a, h.b, h.p + h.w / 2]);
    for (const v of vGrid.near(x0, top, x1, bottom)) if (v.b > top && v.a < bottom && v.p > x0 && v.p < x1) found.push([v.p - 1, v.p + 1, v.b]);
    for (const c of circleGrid.near(x0, top, x1, bottom)) {
      if (c.cy + c.r > top && c.cy - c.r < bottom && c.cx + c.r > x0 && c.cx - c.r < x1) found.push([c.cx - c.r, c.cx + c.r, c.cy + c.r]);
    }
    for (const l of leaderGrid.near(x0, top, x1, bottom)) if (l.y > top && l.y < bottom && l.x1 > x0 && l.x0 < x1) found.push([l.x0, l.x1, l.y]);
    return found;
  };
  const rule = (y: number, w: number, x0: number, x1: number, self: Seg | null, leader: Leader | null) => {
    const least = leader && !leader.dots ? MIN_UNDERSCORES : MIN_RULE;
    if (x1 - x0 < least) return;
    if (!leader) {
      // Text the rule runs under or through: underlining, or striking out.
      for (const word of wordGrid.near(x0, y - 30, x1, y + 30)) {
        if (overlap(word.x0, word.x1, x0, x1) <= 3) continue;
        if (y > word.base - 0.75 * word.size && y < word.base + Math.max(3.5, 0.4 * word.size)) return;
      }
      // A rule across the page under a heading.
      if (x1 - x0 >= 0.6 * seen.width) {
        for (const p of pieceGrid.near(x0, y - 40, x1, y)) {
          const over = y - p.base;
          const heading = p.bold || p.size >= 1.15 * seen.bodySize;
          if (heading && over >= 0 && over <= Math.max(10, 1.2 * p.size) && overlap(p.x0, p.x1, x0, x1) > 0) return;
        }
      }
      // One of two rules close together.
      for (const h of hGrid.near(x0, y - 4, x1, y + 4)) {
        if (h !== self && Math.abs(h.p - y) <= 4 && overlap(h.a, h.b, x0, x1) >= 0.8 * (x1 - x0)) return;
      }
    }
    const taken = standing(x0, x1, y - CLEAR_ABOVE, y - 0.75, self).sort((s, t) => s[0] - t[0]);
    let from = x0;
    const free: [number, number][] = [];
    for (const [a, b] of taken) {
      if (a - 1.5 > from) free.push([from, a - 1.5]);
      from = Math.max(from, b + 1.5);
    }
    if (from < x1) free.push([from, x1]);
    for (const [a, b] of free) {
      if (b - a < least) continue;
      const c = blank("text", "rule", [a, y - 12, b, y - w / 2], [y - 13, y + 1]);
      c.rule = { y, w, leader, x0: a, x1: b };
      candidates.push(c);
    }
  };
  for (const h of hs) if (!h.touched && h.w <= THIN) rule(h.p, h.w, h.a, h.b, h, null);
  for (const l of leaders) rule(l.y, 0, l.x0, l.x1, null, l);

  // ---- Labels ----
  const taken = new Grid<Candidate>();
  for (const c of candidates) taken.add(c, c.r[0], c.r[1], c.r[2], c.r[3]);
  /** Whether another field stands in the way between a field and a label. */
  const between = (self: Candidate, r: Rect) => taken.near(...r).some((c) => c !== self && intersects(c.r, r, 0.5));

  const toSide = (c: Candidate, side: "left" | "right", reach: number, skip?: Set<Piece>, from?: Rect): Label | null => {
    const r = from ?? c.r;
    const [x0, x1] = side === "left" ? [r[0] - reach, r[0] + 2] : [r[2] - 2, r[2] + reach];
    let best: Piece | null = null;
    let bestGap = Infinity;
    for (const p of pieceGrid.near(x0, c.band[0], x1, c.band[1])) {
      const middle = p.base - 0.3 * p.size;
      if (middle < c.band[0] || middle > c.band[1] || skip?.has(p)) continue;
      const gap = side === "left" ? r[0] - p.x1 : p.x0 - r[2];
      if (gap < -2 || gap > reach || gap >= bestGap) continue;
      best = p;
      bestGap = gap;
    }
    if (!best) return null;
    const corridor: Rect = side === "left" ? [best.x1, c.band[0] + 2, r[0], c.band[1] - 2] : [r[2], c.band[0] + 2, best.x0, c.band[1] - 2];
    if (corridor[2] - corridor[0] > 1 && between(c, corridor)) return null;
    return { text: best.text, size: best.size, side, gap: Math.max(0, bestGap), piece: best };
  };
  const above = (c: Candidate, skip?: Set<Piece>, from?: Rect): Label | null => {
    const r = from ?? c.r;
    let best: Piece | null = null;
    let bestGap = Infinity;
    for (const p of pieceGrid.near(r[0] - 10, r[1] - LABEL_ABOVE - 12, r[2], r[1] + 2)) {
      if (skip?.has(p) || p.bottom > r[1] + 2) continue;
      const gap = r[1] - p.base;
      if (gap > LABEL_ABOVE || (overlap(p.x0, p.x1, r[0], r[2]) <= 0 && Math.abs(p.x0 - r[0]) > 10)) continue;
      if (gap < bestGap - 0.5 || (Math.abs(gap - bestGap) <= 0.5 && best && Math.abs(p.x0 - r[0]) < Math.abs(best.x0 - r[0]))) {
        best = p;
        bestGap = gap;
      }
    }
    if (!best) return null;
    const corridor: Rect = [Math.max(r[0], best.x0), best.base + 1, Math.min(r[2], best.x1), r[1] - 1];
    if (corridor[2] > corridor[0] && corridor[3] > corridor[1] && between(c, corridor)) return null;
    return { text: best.text, size: best.size, side: "above", gap: Math.max(0, bestGap), piece: best };
  };
  const below = (c: Candidate, y: number): Label | null => {
    let best: Piece | null = null;
    for (const p of pieceGrid.near(c.r[0], y, c.r[2], y + 24)) {
      if (p.top < y - 1 || p.base > y + 1.3 * p.size + 4 || overlap(p.x0, p.x1, c.r[0], c.r[2]) <= 0) continue;
      if (!best || p.base < best.base - 0.5 || (Math.abs(p.base - best.base) <= 0.5 && p.x0 < best.x0)) best = p;
    }
    return best && { text: best.text, size: best.size, side: "below", gap: best.top - y, piece: best };
  };

  // Marks: squares and circles on one line have their labels on the same side.
  const middle = (c: Candidate) => (c.r[1] + c.r[3]) / 2;
  const marks = candidates
    .filter((c) => c.kind === "check" || c.kind === "radio")
    .sort((c, d) => (c.kind === d.kind ? 0 : c.kind < d.kind ? -1 : 1) || Math.round(middle(c) / 4) - Math.round(middle(d) / 4) || c.r[0] - d.r[0]);
  const ownLabels = new Set<Piece>();
  for (let i = 0; i < marks.length; ) {
    let j = i + 1;
    while (j < marks.length && Math.abs(middle(marks[j]) - middle(marks[i])) <= 3 && marks[j].kind === marks[i].kind) j++;
    const row = marks.slice(i, j);
    const lefts = row.map((c) => toSide(c, "left", LABEL_MARK));
    const rights = row.map((c) => toSide(c, "right", LABEL_MARK));
    const cost = (labels: (Label | null)[]) => labels.reduce((sum, l) => sum + (l ? l.gap : 40), 0);
    const chosen = cost(rights) <= cost(lefts) ? rights : lefts;
    row.forEach((c, k) => {
      c.own = chosen[k];
      if (c.own?.piece) ownLabels.add(c.own.piece);
    });
    i = j;
  }

  // Radio buttons close together, in a row or else in a column, are one choice.
  const radios = marks.filter((c) => c.kind === "radio");
  let groupCount = 0;
  const alike = (c: Candidate, d: Candidate) => Math.abs(c.r[2] - c.r[0] - (d.r[2] - d.r[0])) <= 0.25 * (c.r[2] - c.r[0]);
  for (let i = 0; i < radios.length; i++) {
    const [c, d] = [radios[i - 1], radios[i]];
    const sameRow = i > 0 && alike(c, d) && Math.abs(c.r[1] - d.r[1]) <= 3 && d.r[0] - c.r[2] <= 150 && d.r[0] > c.r[2];
    const clear = sameRow && !candidates.some((o) => o.kind !== "radio" && intersects(o.r, [c.r[2], c.band[0] + 2, d.r[0], c.band[1] - 2]));
    d.group = sameRow && clear ? c.group : groupCount++;
  }
  const sizeOf = (g: number | undefined) => radios.filter((c) => c.group === g).length;
  const loners = radios.filter((c) => sizeOf(c.group) === 1).sort((c, d) => Math.round(c.r[0] / 3) - Math.round(d.r[0] / 3) || c.r[1] - d.r[1]);
  for (let i = 1; i < loners.length; i++) {
    const [c, d] = [loners[i - 1], loners[i]];
    if (alike(c, d) && Math.abs(c.r[0] - d.r[0]) <= 3 && d.r[1] - c.r[3] <= 30 && d.r[1] > c.r[3]) d.group = c.group;
  }
  for (let g = 0; g < groupCount; g++) {
    const members = radios.filter((c) => c.group === g);
    if (members.length === 0) continue;
    const extent: Rect = [Infinity, Infinity, -Infinity, -Infinity];
    for (const c of members) {
      const p = c.own?.piece;
      extent[0] = Math.min(extent[0], c.r[0], p ? p.x0 : Infinity);
      extent[1] = Math.min(extent[1], c.r[1], p ? p.top : Infinity);
      extent[2] = Math.max(extent[2], c.r[2], p ? p.x1 : -Infinity);
      extent[3] = Math.max(extent[3], c.r[3], p ? p.bottom : -Infinity);
    }
    const first = members[0];
    const inRow = members.length < 2 || Math.abs(members[1].r[1] - first.r[1]) <= 3;
    const common =
      members.length === 1
        ? null
        : inRow
          ? (toSide(first, "left", LABEL_SIDE, ownLabels, extent) ?? above(first, ownLabels, extent))
          : (above(first, ownLabels, extent) ?? toSide(first, "left", LABEL_SIDE, ownLabels, extent));
    const values = new Set<string>();
    members.forEach((c, k) => {
      let value = c.own ? cleanLabel(c.own.text).slice(0, 40).trim() : "";
      if (value === "" || values.has(value)) value = "Choice" + (k + 1);
      values.add(value);
      c.props.exportValue = value;
      c.label = common ?? (members.length === 1 ? (c.own ?? null) : null);
      const said = c.own ? " " + WHERE[c.own.side] + " " + quote(c.own.text) : "";
      if (members.length === 1) {
        c.confidence = c.own ? 0.5 : 0.3;
        c.why = "a small empty circle" + said;
      } else {
        c.confidence = common ? 0.85 : 0.7;
        c.why = "one of " + members.length + " small circles" + said + (common ? ", " + WHERE[common.side] + " " + quote(common.text) : "");
      }
    });
    if (members.length > 1 && !common) {
      // Without a name of their own they would not be one group.
      const all = members.map((c) => c.props.exportValue).join(" ");
      for (const c of members) c.label = { text: all, size: seen.bodySize, side: "right", gap: 0, piece: null };
    }
  }

  for (const c of candidates) {
    if (c.kind === "radio" || c.kind === "cell") continue;
    if (c.kind === "check") {
      // A square counts only with words by it.
      c.label = c.own ?? above(c);
      if (!c.label) {
        c.dropped = true;
        continue;
      }
      c.confidence = c.own ? (c.own.gap <= 10 ? 0.9 : 0.7) : 0.6;
      c.why = "a small empty square " + WHERE[c.label.side] + " " + quote(c.label.text);
      continue;
    }
    const left = toSide(c, "left", LABEL_SIDE);
    const over = left ? null : above(c);
    const under = !left && c.rule ? below(c, c.rule.y) : null;
    const telling = (l: Label | null) => l !== null && (SIGNATURE.test(l.text) || DATE.test(cleanLabel(l.text)));
    c.label = left ?? (under && (!over || (telling(under) && !telling(over))) ? under : over);
  }

  // ---- Rules: which stay, and how high their fields are ----
  const rules = candidates.filter((c) => c.rule).sort((c, d) => c.rule!.y - d.rule!.y);
  const stacked = (c: Candidate, o: Candidate) => overlap(o.r[0], o.r[2], c.r[0], c.r[2]) >= 0.8 * Math.max(c.r[2] - c.r[0], o.r[2] - o.r[0]);
  rules.forEach((c, i) => {
    const line = c.rule!;
    // A line below another of the same length goes on from it.
    let upper: Candidate | null = null;
    for (let k = i - 1; k >= 0 && line.y - rules[k].rule!.y <= 36; k--) {
      if (!rules[k].dropped && line.y - rules[k].rule!.y > 4 && stacked(c, rules[k])) {
        upper = rules[k];
        break;
      }
    }
    let lower = false;
    for (let k = i + 1; k < rules.length && rules[k].rule!.y - line.y <= 36; k++) {
      if (rules[k].rule!.y - line.y > 4 && stacked(c, rules[k])) lower = true;
    }
    let continued = false;
    if (!c.label && upper?.label) {
      c.label = upper.label;
      continued = true;
    }
    if (!c.label && !line.leader && !upper && !lower && line.x1 - line.x0 >= 0.6 * seen.width) {
      // A long rule that nothing says to write on divides the page.
      c.dropped = true;
      return;
    }
    const textSize = c.label ? Math.min(c.label.size, 1.5 * seen.bodySize) : (line.leader?.size ?? seen.bodySize);
    let height = Math.max(12, 1.35 * textSize);
    for (const [, , bottom] of standing(line.x0, line.x1, line.y - height, line.y - CLEAR_ABOVE + 0.01, null)) {
      height = Math.min(height, line.y - Math.min(bottom, line.y - CLEAR_ABOVE) - 0.5);
    }
    height = Math.max(height, CLEAR_ABOVE - 0.5);
    c.r = [line.x0, line.y - height, line.x1, line.y - line.w / 2];
    const what = line.leader ? (line.leader.dots ? "a row of dots" : "a row of underscores") : "a line";
    if (c.label) {
      const said = WHERE[c.label.side] + " " + quote(c.label.text);
      c.confidence = continued ? 0.6 : line.leader ? (line.leader.dots ? 0.7 : 0.9) : c.label.side === "left" ? 0.85 : 0.7;
      c.why = continued ? what + " going on from the one above, " + said : what + " " + said;
    } else {
      c.confidence = line.leader ? (line.leader.dots ? 0.5 : 0.7) : 0.4;
      c.why = what + " with nothing printed above it";
    }
  });

  // ---- Boxes and combs: how sure, and why ----
  for (const c of candidates) {
    if (c.kind !== "box" && c.kind !== "comb") continue;
    const said = c.label ? " " + WHERE[c.label.side] + " " + quote(c.label.text) : "";
    if (c.kind === "comb") {
      c.why += said;
      if (!c.label) c.confidence -= 0.15;
      continue;
    }
    const tall = c.r[3] - c.r[1];
    c.confidence = tall > 200 ? 0.35 : c.props.multiline ? (c.label ? 0.7 : 0.55) : c.label ? 0.8 : 0.6;
    c.why = (c.props.multiline ? "a tall empty box" : "an empty box") + said;
  }

  // ---- What kind of thing is asked for ----
  for (const c of candidates) {
    if (c.dropped || !c.label || (c.kind !== "rule" && c.kind !== "box" && c.kind !== "cell")) continue;
    const said = cleanLabel(c.label.text);
    if (DATE.test(said)) {
      const format: FieldFormat = { kind: "date", pattern: "yyyy-mm-dd" };
      c.props.format = format;
      delete c.props.multiline;
    } else if (SIGNATURE.test(said) && !/\bdate\b/i.test(said)) {
      c.type = "signature";
      delete c.props.multiline;
      c.confidence = Math.max(c.confidence, 0.9);
    }
  }
  return candidates.filter((c) => !c.dropped);
}

/** Top to bottom by rows, left to right within a row. */
function inReadingOrder(list: Candidate[]): Candidate[] {
  const sorted = [...list].sort((c, d) => c.r[1] - d.r[1] || c.r[0] - d.r[0]);
  const rows: Candidate[][] = [];
  for (const c of sorted) {
    const middle = (c.r[1] + c.r[3]) / 2;
    const row = rows.find((r) => {
      const [top, bottom] = [r[0].r[1], r[0].r[3]];
      return (middle > top && middle < bottom) || ((top + bottom) / 2 > c.r[1] && (top + bottom) / 2 < c.r[3]);
    });
    if (row) row.push(c);
    else rows.push([c]);
  }
  rows.sort((r, s) => r[0].r[1] + r[0].r[3] - s[0].r[1] - s[0].r[3]);
  return rows.flatMap((row) => row.sort((c, d) => c.r[0] - d.r[0]));
}

/**
 * The places on a page where form fields seem to belong, in reading order.
 * None overlaps another, or a field the page already has. Each says how sure
 * it is and what it went by; its name and tooltip come from the words by it,
 * and are left out when there are none.
 */
export function detectFields(doc: MuPDF.PDFDocument, page: number): FieldProposal[] {
  if (!mupdf) throw new Error("detect-fields: useMupdf has not been called");
  const loaded = doc.loadPage(page);
  let seen: Seen | null;
  try {
    seen = look(loaded);
  } finally {
    loaded.destroy();
  }
  if (!seen) return [];

  // The surest first; anything over a field already there, or over a surer one, goes.
  const kept: Candidate[] = [];
  const keptGrid = new Grid<Candidate>();
  const { widgets } = seen;
  for (const c of find(seen).sort((a, b) => b.confidence - a.confidence)) {
    if (!(c.r[2] - c.r[0] > 1 && c.r[3] - c.r[1] > 1)) continue;
    if (widgets.some((w) => intersects(w, c.r))) continue;
    if (keptGrid.near(...c.r).some((k) => intersects(k.r, c.r))) continue;
    kept.push(c);
    keptGrid.add(c, ...c.r);
  }

  const used = new Set(seen.widgetNames);
  const groupNames = new Map<number, string>();
  const unique = (name: string) => {
    let candidate = name;
    for (let n = 2; used.has(candidate); n++) candidate = name + " " + n;
    used.add(candidate);
    return candidate;
  };
  const round = (v: number) => Math.round(v * 100) / 100;
  // A field's contents are turned anticlockwise from the page as shown (see form-edit.ts); the text was found turned clockwise.
  const rotation = ([0, 270, 180, 90] as const)[seen.turns];
  const { toPage } = seen;
  return inReadingOrder(kept).map((c) => {
    const props: Partial<Omit<FieldProps, "bounds">> = { ...c.props };
    const tooltip = c.label ? cleanLabel(c.label.text) : "";
    // Dots divide the levels of a field's name.
    const base = tooltip.replace(/\./g, "").replace(/\s+/g, " ").slice(0, 40).trim();
    if (base !== "") {
      if (c.kind === "radio" && c.group !== undefined) {
        let name = groupNames.get(c.group);
        if (name === undefined) groupNames.set(c.group, (name = unique(base)));
        props.name = name;
      } else {
        props.name = unique(base);
      }
      props.tooltip = tooltip;
    }
    if (rotation !== 0) props.rotation = rotation;
    const bounds = rectThrough(c.r, toPage).map(round) as Rect;
    return { type: c.type, bounds, props, confidence: round(c.confidence), why: c.why };
  });
}
