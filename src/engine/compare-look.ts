/// Comparing what on a page is not words: the pictures and drawings (by
/// drawing both pages without their text and finding where they differ), the
/// comments, and the values of form fields.
import type * as MuPDF from "mupdf";
import { readEntries, textEntry } from "./comments";
import type { Rect } from "./types";

type Mupdf = typeof MuPDF;

/**
 * Draw what a page itself shows, without comments or form fields, on white.
 * With `text` false the words are left out. The caller destroys the pixmap.
 */
function draw(mupdf: Mupdf, page: MuPDF.PDFPage, scale: number, width: number, height: number, text: boolean): MuPDF.Pixmap {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  pixmap.clear(255);
  const out = new mupdf.DrawDevice([1, 0, 0, 1, 0, 0], pixmap);
  // Everything is handed on to the device that draws, except the painting of text.
  const HANDED_ON = [
    "fillPath", "strokePath", "clipPath", "clipStrokePath", "clipText", "clipStrokeText",
    "fillImage", "fillImageMask", "clipImageMask", "popClip", "beginMask", "endMask", "beginGroup", "endGroup", "beginTile", "endTile",
  ] as const;
  const handOn = () => {
    const calls: Record<string, (...args: unknown[]) => unknown> = Object.fromEntries(
      HANDED_ON.map((name) => [name, (...args: unknown[]) => Reflect.apply(out[name], out, args)]),
    );
    calls.fillShade = (shade, ctm, alpha) => {
      // MuPDF's binding hands over a shading without taking a hold on it,
      // so it must not be let go of when the wrapper is collected.
      (shade as { constructor: { _finalizer?: FinalizationRegistry<number> } }).constructor._finalizer?.unregister(shade as object);
      out.fillShade(shade as MuPDF.Shade, ctm as MuPDF.Matrix, alpha as number);
    };
    return new mupdf.Device(calls);
  };
  const device = text ? out : handOn();
  try {
    page.runPageContents(device, [scale, 0, 0, scale, 0, 0]);
    device.close();
    if (device !== out) out.close();
    return pixmap;
  } catch (err) {
    pixmap.destroy();
    throw err;
  } finally {
    if (device !== out) device.destroy();
    out.destroy();
  }
}

/** A page seen very small, in grey: enough to tell one scanned or drawn page from another. */
export function thumbnail(mupdf: Mupdf, page: MuPDF.PDFPage, width: number, height: number): Uint8Array {
  const SIDE = 32;
  const scale = SIDE / Math.max(width, height);
  const pixmap = draw(mupdf, page, scale, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), true);
  try {
    const pixels = pixmap.getPixels();
    const grey = new Uint8Array(SIDE * SIDE).fill(255);
    const w = pixmap.getWidth();
    for (let y = 0; y < pixmap.getHeight(); y++) {
      for (let x = 0; x < w; x++) grey[y * SIDE + x] = (pixels[(y * w + x) * 3] + pixels[(y * w + x) * 3 + 1] + pixels[(y * w + x) * 3 + 2]) / 3;
    }
    return grey;
  } finally {
    pixmap.destroy();
  }
}

/** A part of the page where the two versions look different. */
export interface Region {
  rect: Rect;
  /** Which of the two has something there. */
  old: boolean;
  new: boolean;
}

/** The side of the squares the pages are compared in, in points. */
const CELL = 4;
const MOST = 25;

/**
 * Where two pages of the same size, their text left out, look different. The
 * pages are drawn at one pixel to the point.
 */
export function differingRegions(mupdf: Mupdf, a: MuPDF.PDFPage, b: MuPDF.PDFPage, width: number, height: number): Region[] {
  const [w, h] = [Math.max(1, Math.round(width)), Math.max(1, Math.round(height))];
  const first = draw(mupdf, a, 1, w, h, false);
  let second: MuPDF.Pixmap;
  try {
    second = draw(mupdf, b, 1, w, h, false);
  } catch (err) {
    first.destroy();
    throw err;
  }
  try {
    // Taken after both are drawn: drawing can move the memory the views look into.
    const p = first.getPixels();
    const q = second.getPixels();
    const columns = Math.ceil(w / CELL);
    const rows = Math.ceil(h / CELL);
    const differing = new Uint16Array(columns * rows);
    let any = false;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        if (p[i] === q[i] && p[i + 1] === q[i + 1] && p[i + 2] === q[i + 2]) continue;
        if (Math.abs(p[i] - q[i]) > 24 || Math.abs(p[i + 1] - q[i + 1]) > 24 || Math.abs(p[i + 2] - q[i + 2]) > 24) {
          differing[Math.floor(y / CELL) * columns + Math.floor(x / CELL)]++;
          any = true;
        }
      }
    }
    if (!any) return [];

    // Squares that touch, or nearly, belong to one region.
    const seen = new Uint8Array(columns * rows);
    let boxes: { rect: Rect; count: number }[] = [];
    for (let start = 0; start < differing.length; start++) {
      if (!differing[start] || seen[start]) continue;
      seen[start] = 1;
      const queue = [start];
      const box = { rect: [Infinity, Infinity, -Infinity, -Infinity] as Rect, count: 0 };
      for (let k = 0; k < queue.length; k++) {
        const cx = queue[k] % columns;
        const cy = Math.floor(queue[k] / columns);
        box.count += differing[queue[k]];
        box.rect = [Math.min(box.rect[0], cx * CELL), Math.min(box.rect[1], cy * CELL), Math.max(box.rect[2], (cx + 1) * CELL), Math.max(box.rect[3], (cy + 1) * CELL)];
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const [x, y] = [cx + dx, cy + dy];
            const at = y * columns + x;
            if (x < 0 || y < 0 || x >= columns || y >= rows || seen[at] || !differing[at]) continue;
            seen[at] = 1;
            queue.push(at);
          }
        }
      }
      // A stray pixel or two is not a change.
      if (box.count >= 4) boxes.push(box);
    }
    const union = (a: Rect, b: Rect): Rect => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
    const overlap = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    for (let merged = true; merged && boxes.length <= 400; ) {
      merged = false;
      for (let i = 0; i < boxes.length; i++) {
        for (let j = boxes.length - 1; j > i; j--) {
          if (!overlap(boxes[i].rect, boxes[j].rect)) continue;
          boxes[i].rect = union(boxes[i].rect, boxes[j].rect);
          boxes.splice(j, 1);
          merged = true;
        }
      }
    }
    if (boxes.length > MOST) boxes = [boxes.reduce((all, box) => ({ rect: union(all.rect, box.rect), count: all.count + box.count }))];

    const painted = (pixels: Uint8ClampedArray, [x0, y0, x1, y1]: Rect) => {
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * w + x) * 3;
          if (pixels[i] < 245 || pixels[i + 1] < 245 || pixels[i + 2] < 245) return true;
        }
      }
      return false;
    };
    return boxes
      .map(({ rect }) => {
        const clipped: Rect = [rect[0], rect[1], Math.min(rect[2], w), Math.min(rect[3], h)];
        return { rect: clipped, old: painted(p, clipped), new: painted(q, clipped) };
      })
      .sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
  } finally {
    first.destroy();
    second.destroy();
  }
}

/** A comment or a filled-in field, as comparing needs it. */
export interface Note {
  /** What says two are the same one: its name, or for a field its full name. */
  name: string;
  subtype: string;
  text: string;
  rect: Rect;
}

/** A field's name in full, and an inherited entry of it. */
function field(widget: MuPDF.PDFObject): { name: string; value: string } {
  const names: string[] = [];
  let value: string | null = null;
  for (let node = widget, depth = 0; node.isDictionary() && depth < 32; node = node.get("Parent"), depth++) {
    const t = node.get("T");
    if (t.isString()) names.unshift(t.asString());
    const v = node.get("V");
    if (value !== null || v.isNull()) continue;
    if (v.isString()) value = v.asString();
    else if (v.isName()) value = v.asName() === "Off" ? "" : v.asName();
    else if (v.isArray()) value = Array.from({ length: v.length }, (_, i) => (v.get(i).isString() ? v.get(i).asString() : "")).join(", ");
    else if (v.isStream()) value = v.readStream().asString();
    // A signature's value says nothing that can be read.
    else value = "signed";
  }
  return { name: names.join("."), value: value ?? "" };
}

/** The comments (replies among them) and form fields of page `index`. */
export function pageNotes(d: MuPDF.PDFDocument, index: number): { comments: Note[]; fields: Note[] } {
  const object = d.findPage(index);
  const list = object.get("Annots");
  const comments: Note[] = [];
  const fields: Note[] = [];
  // Loading a page is slow, and most have nothing listed.
  if (!list.isArray() || !list.length) return { comments, fields };
  const entries = new Map(readEntries(object).map((e) => [e.id, e]));
  const page = d.loadPage(index);
  try {
    for (const annot of page.getAnnotations()) {
      const own = annot.getObject();
      const entry = entries.get(own.asIndirect());
      if (entry) {
        comments.push({ name: textEntry(entry.object, "NM"), subtype: entry.subtype, text: textEntry(entry.object, "Contents"), rect: annot.getBounds() });
      }
      annot.destroy();
    }
    for (const widget of page.getWidgets()) {
      const { name, value } = field(widget.getObject());
      fields.push({ name, subtype: "Widget", text: value, rect: widget.getBounds() });
      widget.destroy();
    }
  } finally {
    page.destroy();
  }
  return { comments, fields };
}

const near = (a: Rect, b: Rect) => a.every((v, i) => Math.abs(v - b[i]) <= 1);

/** Hold the notes of two pages against each other: what was added, taken out and changed. */
export function pairNotes(before: Note[], after: Note[]): { old: Note | null; new: Note | null }[] {
  const left = new Set(after);
  const out: { old: Note | null; new: Note | null }[] = [];
  let unmatched = before;
  // The surest signs first: the same name, then the same place, then the same words.
  const tests = [
    (a: Note, b: Note) => a.name !== "" && a.name === b.name && a.subtype === b.subtype,
    (a: Note, b: Note) => a.subtype === b.subtype && near(a.rect, b.rect),
    (a: Note, b: Note) => a.subtype === b.subtype && a.text !== "" && a.text === b.text,
  ];
  for (const same of tests) {
    unmatched = unmatched.filter((a) => {
      const candidates = [...left].filter((b) => same(a, b));
      // Of several alike (the buttons of one group of fields), the nearest.
      const b = candidates.find((c) => near(a.rect, c.rect)) ?? candidates[0];
      if (!b) return true;
      left.delete(b);
      if (a.text !== b.text || !near(a.rect, b.rect)) out.push({ old: a, new: b });
      return false;
    });
  }
  return [...unmatched.map((a) => ({ old: a, new: null })), ...out, ...[...left].map((b) => ({ old: null, new: b }))];
}
