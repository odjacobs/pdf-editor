/// What a page's content draws, operator by operator, for tagging: which
/// marked content each drawing operator is inside, where on the page it puts
/// something, and the changes to the content that tagging makes (none of which
/// alter how the page looks, since marked content draws nothing).
///
/// Where text lands depends on the fonts, so it is not worked out here. A copy
/// of the page is drawn by MuPDF with each text operator given a colour of its
/// own, and the colour tells which operator each glyph came from.
import type * as MuPDF from "mupdf";
import { readContent, tokens, type Token } from "./stamping";
import type { Rect } from "./types";

type Lib = typeof MuPDF;
type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type Matrix = [number, number, number, number, number, number];

export type OpType = "text" | "path" | "image" | "form" | "shading";

/** One operator that puts something on the page, with its operands (and for a path, its construction). */
export interface PaintOp {
  type: OpType;
  stream: number;
  start: number;
  end: number;
  /** Operators with the same number have nothing between them that a marked-content sequence must not span. */
  run: number;
  /** The MCID of the marked content it is in, or null. */
  mcid: number | null;
  /** Whether it is inside an artifact. */
  artifact: boolean;
  /** Where it draws, in page space; null when unknown. */
  box: Rect | null;
  /** For text: what it shows, and where its first glyph is. Filled in by `survey`. */
  text: string;
  at: [number, number] | null;
  /** For a form XObject: whether its own content has marked content with MCIDs. */
  taggedForm?: boolean;
}

/** A BMC or BDC operator. */
export interface Mark {
  stream: number;
  start: number;
  end: number;
  mcid: number | null;
  /** The bytes "/MCID n" within an inline property list. */
  mcidAt: [number, number] | null;
  /** Set when the MCID is in a property list kept in the resources. */
  named: boolean;
  tag: string;
}

export interface PageContent {
  streams: { object: Obj; source: string }[];
  ops: PaintOp[];
  marks: Mark[];
}

export interface Splice {
  stream: number;
  start: number;
  end: number;
  text: string;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const PAINT = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
const BUILD = new Set(["m", "l", "c", "v", "y", "re", "h"]);

const mul = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];
const apply = (m: Matrix, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

export function boxAround(points: [number, number][]): Rect {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

export const unite = (a: Rect | null, b: Rect): Rect =>
  a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [...b];

const numbersOf = (value: Obj, count: number): number[] | null =>
  value.isArray() && value.length >= count ? Array.from({ length: count }, (_, i) => value.get(i).asNumber()) : null;

export function contentStreams(page: Obj): Obj[] {
  const contents = page.get("Contents");
  const list = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : [contents];
  return list.filter((s) => s.isStream());
}

/** A page's transform from the coordinates its content is written in to page space. */
export function pageTransform(doc: Doc, index: number): Matrix {
  const page = doc.loadPage(index);
  try {
    return page.getTransform() as Matrix;
  } finally {
    page.destroy();
  }
}

/** Read the operators of a page's content. */
export function readPage(doc: Doc, index: number): PageContent {
  const page = doc.findPage(index);
  const resources = page.getInheritable("Resources");
  const lookup = (kind: string, name: string): Obj | null => {
    if (!resources.isDictionary()) return null;
    const group = resources.get(kind);
    if (!group.isDictionary()) return null;
    const found = group.get(name);
    return found.isNull() ? null : found;
  };
  const toPage = pageTransform(doc, index);
  const streams = contentStreams(page).map((object) => ({ object, source: readContent(object) }));
  const ops: PaintOp[] = [];
  const marks: Mark[] = [];

  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const saved: Matrix[] = [];
  const marked: { mcid: number | null; artifact: boolean }[] = [];
  let run = 0;

  streams.forEach(({ source }, stream) => {
    run++;
    let operands: Token[] = [];
    let previous = 0;
    let path: { start: number; points: [number, number][] } | null = null;
    let inline = -1;
    const op = (type: OpType, start: number, end: number, box: Rect | null, extra?: Partial<PaintOp>) => {
      let mcid: number | null = null;
      for (let i = marked.length - 1; i >= 0 && mcid === null; i--) mcid = marked[i].mcid;
      ops.push({ type, stream, start, end, run, mcid, artifact: marked.some((m) => m.artifact), box, text: "", at: null, ...extra });
    };
    const inPage = (points: [number, number][], m: Matrix): Rect => boxAround(points.map(([x, y]) => apply(toPage, ...apply(m, x, y))));
    const unit: [number, number][] = [[0, 0], [1, 0], [0, 1], [1, 1]];

    for (const token of tokens(source)) {
      const { text } = token;
      if (inline >= 0) {
        if (text !== "EI") continue;
        op("image", inline, token.end, inPage(unit, ctm));
        inline = -1;
        previous = token.end;
        operands = [];
        continue;
      }
      if (NUMBER.test(text) || text[0] === "/" || text === "<<" || text === ">>" || "[]{}".includes(text) || text === "true" || text === "false" || text === "null") {
        operands.push(token);
        continue;
      }
      const numbers = operands.filter((t) => NUMBER.test(t.text)).map((t) => Number(t.text));
      const nameToken = operands.find((t) => t.text[0] === "/");
      const name = nameToken ? nameToken.text.slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : "";
      if (BUILD.has(text)) {
        path ??= { start: previous, points: [] };
        const pairs = numbers.slice(-(text === "c" ? 6 : text === "v" || text === "y" ? 4 : 2));
        if (text === "re" && numbers.length >= 4) {
          const [x, y, w, h] = numbers.slice(-4);
          path.points.push(...[[x, y], [x + w, y], [x, y + h], [x + w, y + h]].map(([a, b]) => apply(ctm, a, b)));
        } else {
          for (let i = 0; i + 1 < pairs.length; i += 2) path.points.push(apply(ctm, pairs[i], pairs[i + 1]));
        }
      } else if (PAINT.has(text)) {
        if (path) op("path", path.start, token.end, path.points.length ? boxAround(path.points.map(([x, y]) => apply(toPage, x, y))) : null);
        path = null;
      } else if (text === "n") path = null;
      else if (text === "Tj" || text === "TJ" || text === "'" || text === '"') op("text", previous, token.end, null);
      else if (text === "Do") {
        const object = lookup("XObject", name);
        const subtype = object?.get("Subtype");
        if (subtype?.isName() && subtype.asName() === "Image") op("image", previous, token.end, inPage(unit, ctm));
        else if (object) {
          const b = numbersOf(object.get("BBox"), 4) ?? [0, 0, 0, 0];
          const m = (numbersOf(object.get("Matrix"), 6) ?? [1, 0, 0, 1, 0, 0]) as Matrix;
          const taggedForm = object.isStream() && /\/MCID\b/.test(readContent(object));
          op("form", previous, token.end, inPage([[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]], mul(m, ctm)), { taggedForm });
        }
      } else if (text === "sh") op("shading", previous, token.end, null);
      else if (text === "BI") inline = previous;
      else if (text === "cm" && numbers.length >= 6) ctm = mul(numbers.slice(-6) as Matrix, ctm);
      else if (text === "q") {
        saved.push(ctm);
        run++;
      } else if (text === "Q") {
        ctm = saved.pop() ?? ctm;
        run++;
      } else if (text === "BT" || text === "ET") run++;
      else if (text === "BMC" || text === "BDC") {
        let mcid: number | null = null;
        let mcidAt: [number, number] | null = null;
        let named = false;
        if (text === "BDC") {
          const at = operands.findIndex((t) => t.text === "/MCID");
          if (at >= 0 && operands[at + 1] && NUMBER.test(operands[at + 1].text)) {
            mcid = Number(operands[at + 1].text);
            mcidAt = [operands[at].start, operands[at + 1].end];
          } else if (operands.length === 2 && operands[1].text[0] === "/") {
            const entry = lookup("Properties", operands[1].text.slice(1))?.get("MCID");
            if (entry?.isNumber()) {
              mcid = entry.asNumber();
              named = true;
            }
          }
        }
        marks.push({ stream, start: previous, end: token.end, mcid, mcidAt, named, tag: name });
        marked.push({ mcid, artifact: name === "Artifact" });
        run++;
      } else if (text === "EMC") {
        marked.pop();
        run++;
      }
      previous = token.end;
      operands = [];
    }
  });
  return { streams, ops, marks };
}

/** Change stretches of a page's content streams. A changed stream is written as a new one: the old may be shared with other pages. */
export function splicePage(doc: Doc, index: number, content: PageContent, splices: Splice[]): void {
  if (!splices.length) return;
  const page = doc.findPage(index);
  const list = content.streams.map(({ object, source }, stream) => {
    const mine = splices.filter((s) => s.stream === stream).sort((a, b) => a.start - b.start);
    if (!mine.length) return object;
    let out = "";
    let at = 0;
    for (const s of mine) {
      out += source.slice(at, s.start) + s.text;
      at = s.end;
    }
    out += source.slice(at);
    const bytes = Uint8Array.from(out, (c) => c.charCodeAt(0));
    const dict = doc.newDictionary();
    // What marks a stream as this editor's own (a header, a watermark) goes with it.
    object.forEach((value, key) => {
      if (!["Length", "Filter", "DecodeParms", "DL"].includes(String(key))) dict.put(key, value);
    });
    return doc.addStream(bytes, dict);
  });
  if (list.length === 1) page.put("Contents", list[0]);
  else {
    const array = doc.newArray();
    for (const stream of list) array.push(stream);
    page.put("Contents", array);
  }
}

/** A colour that says which operator drew a glyph: exact binary fractions, so it comes back as it went in. */
const MARKER_BLUE = 333 / 512;
const colourFor = (n: number) => `${(n % 512) / 512} ${Math.floor(n / 512) / 512} ${MARKER_BLUE}`;

/**
 * Find what each text operator of a page shows and where: draws a copy of the
 * page and fills in `text`, `at` and `box` of the text operators.
 */
export function survey(mupdf: Lib, doc: Doc, index: number, content: PageContent): void {
  if (!content.ops.some((o) => o.type === "text")) return;
  const scratch = new mupdf.PDFDocument();
  try {
    scratch.graftPage(-1, doc, index);
    const copy = scratch.findPage(0);
    const unit = doc.findPage(index).get("UserUnit");
    if (unit.isNumber()) copy.put("UserUnit", unit.asNumber());
    copy.delete("Annots");
    let all = "";
    content.streams.forEach(({ source }, stream) => {
      let at = 0;
      content.ops.forEach((op, n) => {
        if (op.stream !== stream || (op.type !== "text" && op.type !== "form")) return;
        // A form that sets no colour of its own would otherwise draw its text in the colour of the last operator.
        const colour = colourFor(op.type === "text" ? n + 1 : 0);
        all += source.slice(at, op.start) + `\n${colour} rg ${colour} RG${op.type === "text" ? " 0 Tr" : ""}\n`;
        at = op.start;
      });
      all += source.slice(at) + "\n";
    });
    copy.put("Contents", scratch.addStream(Uint8Array.from(all, (c) => c.charCodeAt(0)), {}));
    const page = scratch.loadPage(0);
    try {
      const see = (text: MuPDF.Text, ctm: Matrix, colorspace: MuPDF.ColorSpace, color: number[]) => {
        const n = color.length === 3 && Math.abs(color[2] - MARKER_BLUE) < 1e-6 ? Math.round(color[0] * 512) + Math.round(color[1] * 512) * 512 : 0;
        const op = n ? content.ops[n - 1] : undefined;
        if (op?.type === "text") {
          text.walk({
            showGlyph(font, trm, glyph, code, wmode) {
              const advance = glyph >= 0 ? font.advanceGlyph(glyph, wmode) : 0;
              const m = mul(trm as Matrix, ctm);
              const box = boxAround([apply(m, 0, -0.2), apply(m, advance, -0.2), apply(m, 0, 0.8), apply(m, advance, 0.8)]);
              if (code > 0) op.text += String.fromCodePoint(code);
              op.at ??= [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
              op.box = unite(op.box, box);
            },
          });
        }
        text.destroy();
        colorspace.destroy();
      };
      const device = new mupdf.Device({
        fillText: (text, ctm, colorspace, color) => see(text, ctm as Matrix, colorspace, color as number[]),
        strokeText: (text, stroke, ctm, colorspace, color) => {
          stroke.destroy();
          see(text, ctm as Matrix, colorspace, color as number[]);
        },
      });
      try {
        page.runPageContents(device, [1, 0, 0, 1, 0, 0]);
        device.close();
      } finally {
        device.destroy();
      }
    } finally {
      page.destroy();
    }
  } finally {
    scratch.destroy();
  }
}
