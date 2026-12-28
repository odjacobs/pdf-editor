/// True redaction: marking areas, finding things to mark, and applying the
/// marks so that what was under them is taken out of the page, not covered.
///
/// A mark is a Redact annotation (ISO 32000-1, 12.5.6.23) and is known by its
/// object number, the same number the engine's annotId gives. Until a mark is
/// applied everything under it is still in the file.
///
/// What apply() does NOT reach, and whoever calls it has to deal with:
///  - Earlier versions of the file. The page content that held the text is
///    replaced, and the old content stream is deleted here when no other page
///    uses it, but old pictures, old forms and removed annotations'
///    appearances stay in the document as unused objects until it is saved as
///    a full rewrite with garbage collection (REDACTED_SAVE_OPTIONS). An
///    incremental save, or an undo journal, keeps everything.
///  - Things outside the pages that may quote the text: bookmarks, document
///    properties and XMP metadata, attachments, named destinations, the
///    structure tree's alternative text, values of form fields that still
///    have a widget somewhere, scripts.
///  - Other pages. A form XObject drawn on several pages is redacted only on
///    the marked page (MuPDF gives that page a cut copy); the other pages
///    still show it, and the original stays in the file.
///  - Text in pictures is blanked as pixels where the mark covers it, but
///    nothing here reads pictures: find() does not see such text.
///  - Text inside annotation appearances and field widgets is not page text:
///    find() and verify() do not read it. apply() removes whole any comment,
///    link or widget that touches a redacted area instead.
///
/// The functions change the open document directly; making a change one undo
/// step is the caller's business. Pages the caller holds open must be loaded
/// again after a change made here.
import type * as MuPDF from "mupdf";
import { deleteFields } from "./form-edit";
import type { NewRedactMark, RedactHit, RedactLook, RedactMark, RedactPattern, RedactResult } from "./protect-types";
import type { Quad, Rect, Rgb } from "./types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type Pt = [number, number];

export const DEFAULT_LOOK: RedactLook = { fill: [0, 0, 0], overlay: "", overlayColor: [1, 1, 1], repeat: false };

/**
 * How a document must be saved after apply() for the removed content to be
 * gone from the file: a full rewrite that drops unused objects. Never an
 * incremental save.
 */
export const REDACTED_SAVE_OPTIONS = "garbage=3";

/** One redacted area as apply() reports it, for verify(). */
export interface RedactedArea {
  page: number;
  quads: Quad[];
  /** The words apply() wrote over it, which verify() does not count as left behind. */
  overlay: string;
}

/** What apply() did, with the areas it redacted. */
export interface AppliedRedaction extends RedactResult {
  areas: RedactedArea[];
}

export interface ApplyOptions {
  /**
   * What happens to line art (paths) under a mark. MuPDF cannot cut a path
   * in two, so the choice is between removing every path a mark touches
   * ("touched", the default: nothing drawn under a mark stays in the file,
   * but a table's rules or a page background drawn as one path go whole),
   * removing only paths that lie wholly inside a mark ("covered": a path
   * that is partly under a mark stays in the file whole, hidden only by the
   * fill), or leaving line art alone ("keep").
   */
  lineArt?: "touched" | "covered" | "keep";
}

const GONE = "That redaction mark does not exist now.";
const OVERLAY_MIN = 4;
const OVERLAY_MAX = 12;

// The numbers MuPDF's applyRedactions takes (PDFPage.REDACT_*); this module must not load MuPDF itself.
const IMAGE_NONE = 0;
const IMAGE_PIXELS = 2;
const LINE_ART = { keep: 0, covered: 1, touched: 2 } as const;
const TEXT_REMOVE = 0;
const TEXT_NONE = 1;

// ---- Small things ----------------------------------------------------------

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function checkPage(doc: Doc, page: number): void {
  need(Number.isInteger(page) && page >= 0 && page < doc.countPages(), `Page ${page} is out of range`);
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;
const num = (n: number) => String(round(n));
const name = (o: Obj) => (o.isName() ? o.asName() : "");

function items(array: Obj): Obj[] {
  const out: Obj[] = [];
  if (array.isArray()) for (let i = 0; i < array.length; i++) out.push(array.get(i));
  return out;
}

const numbers = (array: Obj) => items(array).map((o) => (o.isNumber() ? o.asNumber() : NaN));

/** The page's MuPDF transform: PDF coordinates to page space, and back. */
function geometry(doc: Doc, pageIndex: number) {
  const page = doc.loadPage(pageIndex) as MuPDF.PDFPage;
  const [a, b, c, d, e, f] = page.getTransform();
  const [, , width, height] = page.getBounds();
  page.destroy();
  const det = a * d - b * c;
  return {
    width,
    height,
    toPage: (x: number, y: number): Pt => [a * x + c * y + e, b * x + d * y + f],
    toPdf: (u: number, v: number): Pt => [(d * (u - e) - c * (v - f)) / det, (a * (v - f) - b * (u - e)) / det],
  };
}
type Geometry = ReturnType<typeof geometry>;

const mapQuad = (quad: readonly number[], map: (x: number, y: number) => Pt): Quad =>
  [0, 2, 4, 6].flatMap((i) => map(quad[i], quad[i + 1])) as Quad;

function boundsOf(quads: readonly (readonly number[])[]): Rect {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const quad of quads) {
    for (let i = 0; i < 8; i += 2) {
      x0 = Math.min(x0, quad[i]);
      x1 = Math.max(x1, quad[i]);
      y0 = Math.min(y0, quad[i + 1]);
      y1 = Math.max(y1, quad[i + 1]);
    }
  }
  return [x0, y0, x1, y1];
}

/** A quad's corners going round: upper-left, upper-right, lower-right, lower-left. */
const ring = (q: readonly number[]): Pt[] => [
  [q[0], q[1]],
  [q[2], q[3]],
  [q[6], q[7]],
  [q[4], q[5]],
];

function inQuad(quad: readonly number[], x: number, y: number): boolean {
  const points = ring(quad);
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[(i + 1) % 4];
    const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (Math.abs(cross) < 1e-9) continue;
    if (sign && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return sign !== 0;
}

/** A quad drawn in by a hundredth of a point all round, so that edges that only meet do not count as overlapping. */
function shrunk(quad: readonly number[]): Quad {
  const r = ring(quad);
  const mx = (r[0][0] + r[1][0] + r[2][0] + r[3][0]) / 4;
  const my = (r[0][1] + r[1][1] + r[2][1] + r[3][1]) / 4;
  return [0, 2, 4, 6].flatMap((i) => {
    const [dx, dy] = [mx - quad[i], my - quad[i + 1]];
    const far = Math.hypot(dx, dy) || 1;
    return [quad[i] + (dx / far) * 0.014, quad[i + 1] + (dy / far) * 0.014];
  }) as Quad;
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const side = (p: Pt, q: Pt, r: Pt) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

/** Whether two quads share any area; touching edges alone do not count. */
function quadsOverlap(first: readonly number[], second: readonly number[]): boolean {
  const [p, q] = [shrunk(first), shrunk(second)];
  const [a, b] = [boundsOf([p]), boundsOf([q])];
  if (a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]) return false;
  const [pr, qr] = [ring(p), ring(q)];
  if (pr.some(([x, y]) => inQuad(q, x, y)) || qr.some(([x, y]) => inQuad(p, x, y))) return true;
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) if (segmentsCross(pr[i], pr[(i + 1) % 4], qr[j], qr[(j + 1) % 4])) return true;
  }
  return false;
}

const rectQuad = ([x0, y0, x1, y1]: readonly number[]): Quad => [x0, y1, x1, y1, x0, y0, x1, y0];

// ---- Looks -----------------------------------------------------------------

function checkColor(color: unknown, what: string): asserts color is Rgb {
  need(
    Array.isArray(color) && color.length === 3 && color.every((c) => typeof c === "number" && c >= 0 && c <= 1),
    `The ${what} must have red, green and blue values between 0 and 1.`,
  );
}

/** The characters WinAnsiEncoding puts at codes 0x80 to 0x9F; 0 marks an unused code. */
const WIN_ANSI_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

/** Helvetica's advance widths for WinAnsi codes 32 to 255, in thousandths of an em (as MuPDF's Helvetica gives them). */
// prettier-ignore
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 278,
  278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278,
  278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278, 278,
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

/** A character's WinAnsi code, or 0 when the standard fonts cannot write it. */
function winAnsi(ch: string): number {
  const uni = ch.codePointAt(0)!;
  if ((uni >= 0x20 && uni <= 0x7e) || (uni >= 0xa0 && uni <= 0xff)) return uni;
  const high = uni ? WIN_ANSI_HIGH.indexOf(uni) : -1;
  return high >= 0 ? 0x80 + high : 0;
}

/** Overlay words as one line: line breaks and tabs become spaces. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function checkLook(look: RedactLook): RedactLook {
  if (look.fill !== null) checkColor(look.fill, "fill color");
  checkColor(look.overlayColor, "overlay color");
  need(typeof look.overlay === "string", "The overlay text must be text.");
  for (const ch of oneLine(look.overlay)) {
    need(
      winAnsi(ch) !== 0,
      `Overlay text cannot contain the character "${ch}" (U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}).`,
    );
  }
  return {
    fill: look.fill && (look.fill.map(round) as Rgb),
    overlay: oneLine(look.overlay),
    overlayColor: look.overlayColor.map(round) as Rgb,
    repeat: !!look.repeat,
  };
}

function checkQuads(quads: Quad[], geo: Geometry): void {
  need(Array.isArray(quads) && quads.length > 0, "A redaction mark must have an area on the page.");
  for (const quad of quads) {
    need(Array.isArray(quad) && quad.length === 8 && quad.every(Number.isFinite), "That is not an area on the page.");
    const r = ring(quad);
    const area = Math.abs(r.reduce((sum, [x, y], i) => sum + x * r[(i + 1) % 4][1] - r[(i + 1) % 4][0] * y, 0)) / 2;
    need(area > 0.01, "A redaction mark must have an area on the page.");
    const [x0, y0, x1, y1] = boundsOf([quad]);
    need(x1 > 0 && y1 > 0 && x0 < geo.width && y0 < geo.height, "That area is not on the page.");
  }
}

/** A colour from an array of 1 (grey), 3 (RGB) or 4 (CMYK) numbers; null for anything else. */
function toRgb(values: number[]): Rgb | null {
  if (!values.every((v) => v >= 0 && v <= 1)) return null;
  // MuPDF keeps numbers in single precision: 0.2 comes back as 0.20000000298.
  if (values.length === 1) return [values[0], values[0], values[0]].map(round) as Rgb;
  if (values.length === 3) return values.map(round) as Rgb;
  if (values.length === 4) {
    const [c, m, y, k] = values;
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)].map(round) as Rgb;
  }
  return null;
}

/** The colour a default appearance string sets for text; black (PDF's own default) when it sets none. */
function colorOfDA(da: string): Rgb {
  const found = [...da.matchAll(/((?:[\d.+-]+\s+){1,4})(rg|g|k)(?![A-Za-z])/g)].pop();
  if (!found) return [0, 0, 0];
  const values = found[1].trim().split(/\s+/).map(Number);
  const wanted = { g: 1, rg: 3, k: 4 }[found[2] as "g" | "rg" | "k"];
  return toRgb(values.slice(-wanted)) ?? [0, 0, 0];
}

/** How a mark says it should look, by the specification's entries. */
function readLook(annot: Obj): RedactLook {
  const overlay = annot.get("OverlayText");
  const da = annot.get("DA");
  const repeat = annot.get("Repeat");
  return {
    // Without /IC the area is left empty.
    fill: toRgb(numbers(annot.get("IC"))),
    overlay: overlay.isString() ? overlay.asString() : "",
    overlayColor: colorOfDA(da.isString() ? da.asString() : ""),
    repeat: repeat.isBoolean() && repeat.asBoolean(),
  };
}

// ---- The marks in the file -------------------------------------------------

const isRedact = (annot: Obj) => annot.isDictionary() && name(annot.get("Subtype")) === "Redact";

/** A mark's areas in the page's PDF coordinates: its /QuadPoints, or its /Rect when it has none that can be used. */
function pdfQuads(annot: Obj): Quad[] {
  const points = numbers(annot.get("QuadPoints"));
  const quads: Quad[] = [];
  if (points.length >= 8 && points.every(Number.isFinite)) {
    for (let i = 0; i + 8 <= points.length; i += 8) quads.push(points.slice(i, i + 8) as Quad);
  }
  if (quads.length) return quads;
  const rect = numbers(annot.get("Rect"));
  if (rect.length !== 4 || !rect.every(Number.isFinite)) return [];
  const [x0, y0, x1, y1] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
  return x1 > x0 && y1 > y0 ? [rectQuad([x0, y0, x1, y1])] : [];
}

/** The redaction marks in a page's /Annots, read without loading the page. */
function marksOn(doc: Doc, pageIndex: number): Obj[] {
  return items(doc.findPage(pageIndex).get("Annots")).filter(isRedact);
}

function findMark(doc: Doc, page: number, id: number): Obj {
  checkPage(doc, page);
  const mark = marksOn(doc, page).find((m) => m.isIndirect() && m.asIndirect() === id);
  if (!mark) throw new Error(GONE);
  return mark;
}

const path = (q: readonly number[]) =>
  `${num(q[0])} ${num(q[1])} m ${num(q[2])} ${num(q[3])} l ${num(q[6])} ${num(q[7])} l ${num(q[4])} ${num(q[5])} l h`;

/**
 * How a mark shows before it is applied: a red outline with a light hatch,
 * so that what is under it can still be read. Not what it will look like
 * applied.
 */
function appearance(doc: Doc, quads: Quad[], rect: Rect): Obj {
  const ops: string[] = [];
  const reach = rect[2] - rect[0] + (rect[3] - rect[1]);
  for (const quad of quads) {
    ops.push("q", path(quad), "W n", "0.4 w 1 0.55 0.55 RG");
    // Lines rising to the right, 5 points apart, across the whole rectangle; the clip keeps them in the area.
    for (let t = -(rect[3] - rect[1]); t < rect[2] - rect[0]; t += 5) {
      ops.push(`${num(rect[0] + t)} ${num(rect[1])} m ${num(rect[0] + t + reach)} ${num(rect[1] + reach)} l`);
    }
    ops.push("S", "Q");
  }
  ops.push("0.9 0 0 RG 1 w");
  for (const quad of quads) ops.push(path(quad), "S");
  return doc.addStream(ops.join("\n") + "\n", { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: rect, Resources: {} });
}

function pdfDate(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `D:${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
}

/** Write a mark's areas and look into its annotation, with the appearance that shows it. */
function writeMark(doc: Doc, annot: Obj, quads: Quad[], look: RedactLook): void {
  const [x0, y0, x1, y1] = boundsOf(quads);
  // Room for the outline, which is drawn half outside the area.
  const rect: Rect = [round(x0 - 1), round(y0 - 1), round(x1 + 1), round(y1 + 1)];
  annot.put("Rect", rect);
  annot.put("QuadPoints", quads.flat().map(round));
  if (look.fill) annot.put("IC", look.fill);
  else annot.delete("IC");
  if (look.overlay) annot.put("OverlayText", doc.newString(look.overlay));
  else annot.delete("OverlayText");
  if (look.repeat) annot.put("Repeat", true);
  else annot.delete("Repeat");
  // Size 0 asks for a size that fits; apply() chooses one.
  annot.put("DA", doc.newString(`/Helv 0 Tf ${look.overlayColor.map(num).join(" ")} rg`));
  annot.put("Q", 1);
  annot.put("M", doc.newString(pdfDate(new Date())));
  const ap = doc.newDictionary();
  ap.put("N", appearance(doc, quads, rect));
  annot.put("AP", ap);
}

/**
 * Add redaction marks and return their ids, in the order given. Nothing is
 * removed until apply(). Overlay text is one line of characters the standard
 * fonts can write (Latin letters and common punctuation).
 */
export function addMarks(doc: Doc, newMarks: NewRedactMark[]): number[] {
  const geometries = new Map<number, Geometry>();
  const checked = newMarks.map((mark) => {
    checkPage(doc, mark.page);
    if (!geometries.has(mark.page)) geometries.set(mark.page, geometry(doc, mark.page));
    const geo = geometries.get(mark.page)!;
    checkQuads(mark.quads, geo);
    return { page: mark.page, quads: mark.quads.map((q) => mapQuad(q, geo.toPdf)), look: checkLook({ ...DEFAULT_LOOK, ...mark.look }) };
  });
  const ids: number[] = [];
  const lists = new Map<number, Obj>();
  for (const mark of checked) {
    const pageObject = doc.findPage(mark.page);
    let annots = lists.get(mark.page);
    if (!annots) {
      if (!pageObject.get("Annots").isArray()) pageObject.put("Annots", doc.newArray());
      annots = pageObject.get("Annots");
      lists.set(mark.page, annots);
    }
    const annot = doc.addObject(doc.newDictionary());
    annot.put("Type", doc.newName("Annot"));
    annot.put("Subtype", doc.newName("Redact"));
    annot.put("P", pageObject);
    // Print: a mark that is forgotten shows on paper too.
    annot.put("F", 4);
    annot.put("NM", doc.newString(`redact-${annot.asIndirect()}`));
    writeMark(doc, annot, mark.quads, mark.look);
    annots.push(annot);
    ids.push(annot.asIndirect());
  }
  return ids;
}

/** Change a mark's areas, its look, or both. A look given in part changes only those parts. */
export function updateMark(doc: Doc, page: number, id: number, patch: { quads?: Quad[]; look?: Partial<RedactLook> }): void {
  const annot = findMark(doc, page, id);
  const look = checkLook({ ...readLook(annot), ...patch.look });
  let quads = pdfQuads(annot);
  if (patch.quads) {
    const geo = geometry(doc, page);
    checkQuads(patch.quads, geo);
    quads = patch.quads.map((q) => mapQuad(q, geo.toPdf));
  }
  need(quads.length > 0, "That redaction mark has no area. Give it an area.");
  writeMark(doc, annot, quads, look);
  // A rollover appearance from another program would show the mark as it was.
  annot.delete("RO");
}

/** Take marks off a page without redacting anything. */
export function removeMarks(doc: Doc, page: number, ids: number[]): void {
  const wanted = [...new Set(ids)];
  for (const id of wanted) findMark(doc, page, id);
  const annots = doc.findPage(page).get("Annots");
  const going = new Set(wanted);
  for (let i = annots.length - 1; i >= 0; i--) {
    const annot = annots.get(i);
    const mine = annot.isIndirect() && going.has(annot.asIndirect()) && isRedact(annot);
    const parent = annot.isDictionary() ? annot.get("Parent") : annot;
    const popupOfMine = annot.isDictionary() && name(annot.get("Subtype")) === "Popup" && parent.isIndirect() && going.has(parent.asIndirect());
    if (!mine && !popupOfMine) continue;
    annots.delete(i);
    if (annot.isIndirect()) doc.deleteObject(annot.asIndirect());
  }
}

/** One mark over the whole of each page. */
export function markPages(doc: Doc, pages: number[], look?: Partial<RedactLook>): number[] {
  const whole = [...new Set(pages)].map((page) => {
    checkPage(doc, page);
    const { width, height } = geometry(doc, page);
    return { page, quads: [[0, 0, width, 0, 0, height, width, height] as Quad], look };
  });
  return addMarks(doc, whole);
}

// ---- Reading text ----------------------------------------------------------

interface Char {
  c: string;
  quad: Quad;
  /** Middle of the character. */
  x: number;
  y: number;
}

interface Line {
  chars: Char[];
  dir: Pt;
  /** Which of the page's text blocks (paragraphs, as MuPDF sees them) it is in. */
  block: number;
}

/** The page's own text, line by line. Annotations and form fields are not part of it. */
function readLines(doc: Doc, pageIndex: number): Line[] {
  const page = doc.loadPage(pageIndex);
  const lines: Line[] = [];
  let block = 0;
  let line: Line | null = null;
  try {
    const text = page.toStructuredText("preserve-whitespace");
    try {
      text.walk({
        beginTextBlock() {
          block++;
        },
        beginLine(_bounds, _wmode, direction) {
          line = { chars: [], dir: [direction[0], direction[1]], block };
          lines.push(line);
        },
        onChar(c, _origin, _font, _size, quad) {
          const q = quad as unknown as Quad;
          line?.chars.push({ c, quad: q, x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 });
        },
      });
    } finally {
      text.destroy();
    }
  } finally {
    page.destroy();
  }
  return lines.filter((l) => l.chars.length > 0);
}

/** The text whose characters have their middle inside any of the quads, in reading order, spaces tidied. */
function textInside(lines: Line[], quads: Quad[]): string {
  const [x0, y0, x1, y1] = boundsOf(quads);
  let out = "";
  for (const line of lines) {
    let any = false;
    for (const ch of line.chars) {
      if (ch.x < x0 || ch.x > x1 || ch.y < y0 || ch.y > y1) continue;
      if (!quads.some((quad) => inQuad(quad, ch.x, ch.y))) continue;
      out += ch.c;
      any = true;
    }
    if (any) out += " ";
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Every redaction mark, by page and then from the top of the page down (left
 * to right at the same height), with up to 80 characters of the text under
 * it. All pages when none are given. Marks made by other programs are
 * listed too; one without /QuadPoints covers its /Rect.
 */
export function marks(doc: Doc, pages?: number[]): RedactMark[] {
  const count = doc.countPages();
  const wanted = pages ? [...new Set(pages)].sort((a, b) => a - b) : Array.from({ length: count }, (_, i) => i);
  const out: RedactMark[] = [];
  for (const page of wanted) {
    checkPage(doc, page);
    // Only the page's entry is read here; a page is loaded when it has marks.
    const found = marksOn(doc, page).filter((m) => m.isIndirect());
    if (!found.length) continue;
    const geo = geometry(doc, page);
    const lines = readLines(doc, page);
    const onPage: RedactMark[] = [];
    for (const annot of found) {
      const quads = pdfQuads(annot).map((q) => mapQuad(q, geo.toPage).map(round) as Quad);
      if (!quads.length) continue;
      onPage.push({
        id: annot.asIndirect(),
        page,
        quads,
        bounds: boundsOf(quads),
        look: readLook(annot),
        text: textInside(lines, quads).slice(0, 80),
      });
    }
    onPage.sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0] || a.id - b.id);
    out.push(...onPage);
  }
  return out;
}

// ---- Finding things to mark -------------------------------------------------

/** A place in a line's text: UTF-16 units from..to (not including to). */
type Span = [from: number, to: number];

/** English month names as written in running text or in capitals ("may" in lower case is a verb), longest first. */
const MONTH = (() => {
  const full = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const short = ["Jan", "Feb", "Mar", "Apr", "Jun", "Jul", "Aug", "Sep", "Sept", "Oct", "Nov", "Dec"];
  const forms = (n: string, dot: string) => [n + dot, n.toUpperCase() + dot];
  const every = [...full.flatMap((n) => forms(n, "")), ...short.flatMap((n) => forms(n, "\\.?"))].sort((a, b) => b.length - a.length);
  return `(?:${every.join("|")})`;
})();

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
};

const digitsIn = (text: string) => text.replace(/\D/g, "");

function all(text: string, regex: RegExp, accept: (match: RegExpExecArray) => boolean = () => true): Span[] {
  const spans: Span[] = [];
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    if (match[0].length === 0) {
      // A match of nothing is no place to mark, and the search must still move on.
      regex.lastIndex++;
      continue;
    }
    if (accept(match)) spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

/**
 * The built-in patterns. Each is looked for within one line of text, and
 * none reads context ("Tel:", "SSN") to decide. All of them miss things:
 * they are a help in finding, not a promise that everything was found.
 */
const BUILT_IN: Record<"email" | "phone" | "ssn" | "card" | "date", (text: string) => Span[]> = {
  /**
   * Email addresses in ASCII: a name of letters, digits and . _ % + - ,
   * an @, and a host of at least two labels ending in two or more letters
   * (ada.lovelace+work@mail.example.co.uk). Not accepted: quoted names,
   * addresses with letters outside ASCII, a host without a dot
   * (user@localhost), a host given as an IP number.
   */
  email: (text) =>
    all(text, /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-][A-Za-z0-9._%+-]*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g),

  /**
   * Telephone numbers, in two forms.
   * International: a + and a country code, then groups of digits each
   * optionally preceded by one space, dot or dash, and optionally in
   * brackets; 7 to 15 digits in all (+44 20 7946 0958, +1-202-555-0143,
   * +49 (0)30 901820).
   * North American: an area code and exchange that do not start with 0 or
   * 1, as 202-555-0143, 202.555.0143, 202 555 0143 or (202) 555-0143, with an
   * optional 1 or +1 before, and an optional extension after (x12, ext. 12).
   * Not accepted, to keep page numbers, years and part numbers out: digits
   * with no separators at all (2025550143), seven-digit local numbers
   * (555-0143), numbers starting 00 instead of +, and numbers written with
   * letters (1-800-FLOWERS).
   */
  phone: (text) => [
    ...all(text, /(?<![\w+])\+[1-9]\d{0,2}(?:[ .-]?\(?\d{1,5}\)?){1,7}(?!\d)/g, (m) => {
      const count = digitsIn(m[0]).length;
      return count >= 7 && count <= 15;
    }),
    ...all(text, /(?<![A-Za-z0-9+])(?<!\d[ .-])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?![ .-]?\d)(?: ?(?:x|ext\.?) ?\d{1,6})?/gi),
  ],

  /**
   * US social security numbers written as three, two and four digits with
   * the same separator (a dash or a space) between: 078-05-1120,
   * 078 05 1120. Numbers that are never issued are left out: a first group
   * of 000, 666 or 900 to 999, a middle group of 00, a last group of 0000.
   * Not accepted: nine digits run together (078051120), and numbers partly
   * hidden (XXX-XX-1120).
   */
  ssn: (text) => all(text, /(?<![\d-])(?!000|666|9\d\d)\d{3}([- ])(?!00)\d{2}\1(?!0000)\d{4}(?![\d-])/g),

  /**
   * Payment card numbers: 13 to 19 digits, run together or with single
   * spaces or dashes anywhere between them, whose last digit is right by the
   * Luhn check (4111 1111 1111 1111, 378282246310005). When more digits
   * follow after a space or dash (an expiry, say), the longest run of whole
   * groups from the start that passes the check is taken. Not accepted:
   * numbers failing the check, fewer than 13 or more than 19 digits, and
   * other separators (dots, slashes).
   */
  card: (text) => {
    const spans: Span[] = [];
    for (const match of text.matchAll(/(?<![\d-])\d(?:[ -]?\d)*/g)) {
      const run = match[0];
      // Where a card number may end: the end of the run, or just before a separator.
      const ends = [run.length, ...[...run.matchAll(/[ -]/g)].map((s) => s.index).reverse()];
      for (const end of ends) {
        const digits = digitsIn(run.slice(0, end));
        if (digits.length < 13) break;
        if (digits.length <= 19 && luhn(digits)) {
          spans.push([match.index, match.index + end]);
          break;
        }
      }
    }
    return spans;
  },

  /**
   * Dates with a year.
   * Numeric: day, month and year in either order with the same / . or -
   * between, the year as two or four digits (3/14/2024, 14.03.24,
   * 14-03-2024), and year first (2024-03-14, 2024/3/14). One number must
   * be 1 to 12 and the other 1 to 31; whether the day exists in that month
   * is not checked.
   * With month names, in English, in full or shortened to three letters
   * (Sept too) with an optional full stop, capitalised or all in capitals:
   * 14 March 2024, 14th of March, 2024, March 14, 2024, Mar. 14 2024,
   * 14-Mar-2024, 14-Mar-24, and a month with a four-digit year alone
   * (March 2024). Years with month names are 1000 to 2999.
   * Not accepted: a day and month without a year (March 14, 14/03), a year
   * alone, the weekday before a date (the date after it is found, the
   * weekday is not part of it), times, month names in other languages or
   * in lower case, and dates written out in words.
   */
  date: (text) => {
    const dayMonth = (a: number, b: number) => (a >= 1 && a <= 12 && b >= 1 && b <= 31) || (a >= 1 && a <= 31 && b >= 1 && b <= 12);
    const day = (d: string) => Number(d) >= 1 && Number(d) <= 31;
    const year = "[12]\\d{3}";
    const gap = "[ \\xa0]+";
    return [
      ...all(text, /(?<![\d/.-])(\d{4})([/.-])(\d{1,2})\2(\d{1,2})(?!\d|[/.-]\d)/g, (m) => Number(m[3]) >= 1 && Number(m[3]) <= 12 && day(m[4])),
      ...all(text, /(?<![\d/.-])(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?!\d|[/.-]\d)/g, (m) => dayMonth(Number(m[1]), Number(m[3]))),
      ...all(text, new RegExp(`(?<![\\w/.-])(\\d{1,2})(?:st|nd|rd|th)?${gap}(?:of${gap})?${MONTH},?${gap}${year}(?!\\d)`, "g"), (m) => day(m[1])),
      ...all(text, new RegExp(`(?<![\\w/.-])(\\d{1,2})[-/]${MONTH}[-/](?:${year}|\\d{2})(?!\\d)`, "g"), (m) => day(m[1])),
      ...all(text, new RegExp(`(?<![A-Za-z])${MONTH}${gap}(\\d{1,2})(?:st|nd|rd|th)?,?${gap}${year}(?!\\d)`, "g"), (m) => day(m[1])),
      ...all(text, new RegExp(`(?<![A-Za-z])${MONTH},?${gap}${year}(?!\\d)`, "g")),
    ];
  },
};

interface Matcher {
  /** Places in one line's text. */
  inLine(text: string): Span[];
  /** Places in a paragraph's lines joined by spaces; only text and regular expressions look there. */
  across: ((text: string) => Span[]) | null;
}

/** Throws, in plain words, for a pattern that cannot be looked for. */
function matcher(pattern: RedactPattern): Matcher {
  switch (pattern.kind) {
    case "text": {
      const words = typeof pattern.text === "string" ? pattern.text.trim().split(/\s+/).filter(Boolean) : [];
      need(words.length > 0, "Type the text to find.");
      // Any run of spaces (or a line break) stands for the spaces typed.
      let source = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
      if (pattern.wholeWord) source = `(?<![\\p{L}\\p{N}_])${source}(?![\\p{L}\\p{N}_])`;
      const regex = new RegExp(source, pattern.matchCase ? "gu" : "giu");
      const run = (text: string) => all(text, regex);
      return { inLine: run, across: run };
    }
    case "regex": {
      need(typeof pattern.source === "string" && pattern.source.length > 0, "Type the regular expression to find.");
      const flags = pattern.matchCase ? "g" : "gi";
      let regex: RegExp;
      try {
        regex = new RegExp(pattern.source, flags + "u");
      } catch {
        try {
          // Older ways of writing things, which the stricter reading refuses.
          regex = new RegExp(pattern.source, flags);
        } catch (error) {
          const why = error instanceof Error ? error.message.replace(/^Invalid regular expression: /, "") : "";
          throw new Error(`The program cannot use this regular expression${why ? ": " + why : "."}`);
        }
      }
      const run = (text: string) => all(text, regex);
      return { inLine: run, across: run };
    }
    case "email":
    case "phone":
    case "ssn":
    case "card":
    case "date":
      return { inLine: BUILT_IN[pattern.kind], across: null };
    default:
      throw new Error("The program cannot find that type of information.");
  }
}

/** A line's text with, for each UTF-16 unit of it, which character it belongs to. */
function lineText(line: Line): { text: string; charAt: number[] } {
  let text = "";
  const charAt: number[] = [];
  line.chars.forEach((ch, i) => {
    for (let k = 0; k < ch.c.length; k++) charAt.push(i);
    text += ch.c;
  });
  return { text, charAt };
}

/** One quad round characters from..to of a line, tight to them, set along the line. */
function quadFor(line: Line, from: number, to: number): Quad {
  const length = Math.hypot(line.dir[0], line.dir[1]) || 1;
  const d: Pt = [line.dir[0] / length, line.dir[1] / length];
  const n: Pt = [-d[1], d[0]];
  let [a0, a1, p0, p1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = from; i < to; i++) {
    const q = line.chars[i].quad;
    for (let k = 0; k < 8; k += 2) {
      const a = q[k] * d[0] + q[k + 1] * d[1];
      const p = q[k] * n[0] + q[k + 1] * n[1];
      a0 = Math.min(a0, a);
      a1 = Math.max(a1, a);
      p0 = Math.min(p0, p);
      p1 = Math.max(p1, p);
    }
  }
  const at = (a: number, p: number) => [round(a * d[0] + p * n[0]), round(a * d[1] + p * n[1])];
  return [...at(a0, p0), ...at(a1, p0), ...at(a0, p1), ...at(a1, p1)] as Quad;
}

interface Part {
  line: number;
  from: number;
  to: number;
}

interface Candidate {
  pattern: number;
  /** Character ranges, one per line it runs over, in reading order. */
  parts: Part[];
  text: string;
  size: number;
}

const isBlank = (c: string) => /^\s*$/.test(c);

/**
 * Look for things to mark on the pages given, in that order, and return up
 * to `limit` places, each page's from the top of its text down.
 *
 * A match lies within one line of text as MuPDF reads the page. Text and
 * regular-expression patterns are also tried on each paragraph (MuPDF's
 * text block) with its lines joined by single spaces, so that words that
 * continue on the next line are found, with one quad per line. A word split
 * by a hyphen at a line end is not joined up. In a regular expression ^ and
 * $ are the ends of a line, or of the paragraph when matching across lines.
 * A match of nothing (as "a*" can give) is passed over.
 *
 * Where matches overlap on a page, the one that starts first is kept; of
 * those starting at the same character the longest, then the pattern asked
 * for first.
 *
 * Only the page's own text is read: not text in pictures, comments or form
 * fields. A regular expression is run as written; one that takes forever on
 * some text takes forever here.
 */
export function find(doc: Doc, pages: number[], patterns: RedactPattern[], limit = 5000): RedactHit[] {
  const matchers = patterns.map(matcher);
  for (const page of pages) checkPage(doc, page);
  const hits: RedactHit[] = [];
  for (const page of [...new Set(pages)]) {
    if (hits.length >= limit) break;
    const lines = readLines(doc, page);
    const texts = lines.map(lineText);
    const candidates: Candidate[] = [];
    const blank = (part: Part, i: number) => isBlank(lines[part.line].chars[i].c);
    /** Add a candidate from spans of lines' text, without the spaces at its ends. */
    const add = (pattern: number, pieces: { line: number; span: Span }[]) => {
      const parts: Part[] = [];
      for (const { line, span } of pieces) {
        const { charAt } = texts[line];
        if (span[0] < span[1]) parts.push({ line, from: charAt[span[0]], to: charAt[span[1] - 1] + 1 });
      }
      while (parts.length) {
        const first = parts[0];
        while (first.from < first.to && blank(first, first.from)) first.from++;
        if (first.from < first.to) break;
        parts.shift();
      }
      while (parts.length) {
        const last = parts[parts.length - 1];
        while (last.to > last.from && blank(last, last.to - 1)) last.to--;
        if (last.from < last.to) break;
        parts.pop();
      }
      if (!parts.length) return;
      const text = parts.map((p) => lines[p.line].chars.slice(p.from, p.to).map((c) => c.c).join("")).join(" ");
      candidates.push({ pattern, parts, text, size: parts.reduce((sum, p) => sum + p.to - p.from, 0) });
    };

    matchers.forEach((m, pattern) => {
      texts.forEach(({ text }, line) => {
        for (const span of m.inLine(text)) add(pattern, [{ line, span }]);
      });
      if (!m.across) return;
      // Paragraphs of more than one line: the lines joined by spaces, and where each line starts in that.
      for (let first = 0; first < lines.length; ) {
        let end = first + 1;
        while (end < lines.length && lines[end].block === lines[first].block) end++;
        if (end - first > 1) {
          const starts: number[] = [];
          let joined = "";
          for (let i = first; i < end; i++) {
            if (i > first && !/\s$/.test(joined)) joined += " ";
            starts.push(joined.length);
            joined += texts[i].text;
          }
          for (const [from, to] of m.across(joined)) {
            const pieces: { line: number; span: Span }[] = [];
            for (let i = first; i < end; i++) {
              const start = starts[i - first];
              const span: Span = [Math.max(from - start, 0), Math.min(to - start, texts[i].text.length)];
              if (span[0] < span[1]) pieces.push({ line: i, span });
            }
            // Matches within one line were found above.
            if (pieces.length > 1) add(pattern, pieces);
          }
        }
        first = end;
      }
    });

    candidates.sort(
      (a, b) => a.parts[0].line - b.parts[0].line || a.parts[0].from - b.parts[0].from || b.size - a.size || a.pattern - b.pattern,
    );
    const taken = lines.map((l) => new Uint8Array(l.chars.length));
    for (const candidate of candidates) {
      if (hits.length >= limit) break;
      if (candidate.parts.some((p) => taken[p.line].subarray(p.from, p.to).some((t) => t === 1))) continue;
      for (const p of candidate.parts) taken[p.line].fill(1, p.from, p.to);
      const first = candidate.parts[0];
      const last = candidate.parts[candidate.parts.length - 1];
      const piece = (line: number, from: number, to: number) =>
        lines[line].chars.slice(Math.max(from, 0), to).map((c) => c.c).join("");
      const context = (piece(first.line, first.from - 30, first.from) + candidate.text + piece(last.line, last.to, last.to + 30))
        .replace(/\s+/g, " ")
        .trim();
      hits.push({
        page,
        quads: candidate.parts.map((p) => quadFor(lines[p.line], p.from, p.to)),
        text: candidate.text,
        pattern: candidate.pattern,
        context,
      });
    }
  }
  return hits;
}

/** A mark for each place found, in the same order. */
export function markHits(doc: Doc, hits: RedactHit[], look?: Partial<RedactLook>): number[] {
  return addMarks(doc, hits.map((hit) => ({ page: hit.page, quads: hit.quads, look })));
}

// ---- Applying ---------------------------------------------------------------

interface Area {
  /** In the page's PDF coordinates. */
  quad: Quad;
  /** In page space. */
  shown: Quad;
  look: RedactLook;
}

/** Overlay words as PDF hex digits of WinAnsi codes, and their width in ems. Characters that cannot be written are left out. */
function encode(text: string): { hex: string; width: number } {
  let hex = "";
  let width = 0;
  for (const ch of text) {
    const code = winAnsi(ch);
    if (!code) continue;
    hex += code.toString(16).padStart(2, "0");
    width += HELVETICA[code - 32] / 1000;
  }
  return { hex, width };
}

/**
 * Operators that fill an area and write its overlay words: upright as the
 * quad lies (its upper edge is the top of the text), in the middle, kept
 * inside the area. The words are as large as fits, from 12 points down to
 * 4; when even that is too large the area cuts them off. With repeat, as
 * many copies as fit side by side, on as many rows as fit.
 */
function drawArea({ quad, look }: Area, font: string): string {
  const ops: string[] = [];
  if (look.fill) ops.push(`${look.fill.map(num).join(" ")} rg`, path(quad), "f");
  const words = oneLine(look.overlay);
  const one = encode(words);
  if (!font || !one.hex || !(one.width > 0)) return ops.join("\n");

  const [ul, ur, ll]: Pt[] = [[quad[0], quad[1]], [quad[2], quad[3]], [quad[4], quad[5]]];
  const width = Math.hypot(ur[0] - ul[0], ur[1] - ul[1]);
  const height = Math.hypot(ul[0] - ll[0], ul[1] - ll[1]);
  if (!(width > 0) || !(height > 0)) return ops.join("\n");
  const u: Pt = [(ur[0] - ul[0]) / width, (ur[1] - ul[1]) / width];
  // Straight up from the baseline, on the side the quad's upper edge is.
  let v: Pt = [-u[1], u[0]];
  if (v[0] * (ul[0] - ll[0]) + v[1] * (ul[1] - ll[1]) < 0) v = [-v[0], -v[1]];

  const size = Math.min(OVERLAY_MAX, Math.max(OVERLAY_MIN, Math.min(height / 1.2, (width * 0.96) / one.width)));
  const pitch = size * 1.2;
  let rows = [one];
  if (look.repeat) {
    const space = HELVETICA[0] / 1000;
    const across = Math.max(1, Math.floor((width * 0.96 + space * size) / ((one.width + space) * size)));
    rows = Array<typeof one>(Math.max(1, Math.floor(height / pitch))).fill(encode(Array<string>(across).fill(words).join(" ")));
  }
  // Helvetica's capitals are 0.718 em high: the rows are placed so that their capitals sit in the middle.
  const cap = size * 0.718;
  const top = (height - ((rows.length - 1) * pitch + cap)) / 2;
  ops.push("q", path(quad), "W n", "BT", `${look.overlayColor.map(num).join(" ")} rg`, `/${font} ${num(size)} Tf`);
  rows.forEach((row, i) => {
    const along = (width - row.width * size) / 2;
    const down = top + cap + i * pitch;
    const x = ul[0] + u[0] * along - v[0] * down;
    const y = ul[1] + u[1] * along - v[1] * down;
    ops.push(`${num(u[0])} ${num(u[1])} ${num(v[0])} ${num(v[1])} ${num(x)} ${num(y)} Tm <${row.hex}> Tj`);
  });
  ops.push("ET", "Q");
  return ops.join("\n");
}

/** The object numbers of a page's content streams. */
function contentNumbers(pageObject: Obj): number[] {
  const contents = pageObject.get("Contents");
  const list = contents.isArray() ? items(contents) : [contents];
  return list.filter((o) => o.isIndirect()).map((o) => o.asIndirect());
}

/** Add operators after a page's content, shielded from whatever state that content leaves behind. */
function appendContent(doc: Doc, pageObject: Obj, ops: string): void {
  const existing = pageObject.get("Contents");
  const contents = doc.newArray();
  contents.push(doc.addStream("q\n", {}));
  if (existing.isArray()) for (const stream of items(existing)) contents.push(stream);
  else if (!existing.isNull()) contents.push(existing);
  contents.push(doc.addStream(`\nQ\n${ops}\n`, {}));
  pageObject.put("Contents", contents);
}

/** Make Helvetica available to the page's content, and return the name it has there. */
function registerFont(doc: Doc, pageObject: Obj, font: Obj): string {
  if (!pageObject.get("Resources").isDictionary()) {
    // Resources handed down from the page tree are shared: this page gets a list of its own.
    const inherited = pageObject.getInheritable("Resources");
    const own = doc.newDictionary();
    if (inherited.isDictionary()) inherited.forEach((value, key) => own.put(String(key), value));
    pageObject.put("Resources", own);
  }
  const resources = pageObject.get("Resources");
  const had = resources.get("Font");
  if (!had.isDictionary() || had.isIndirect()) {
    // A font list of its own too: one that is shared with other pages is left as it is.
    const own = doc.newDictionary();
    if (had.isDictionary()) had.forEach((value, key) => own.put(String(key), value));
    resources.put("Font", own);
  }
  const fonts = resources.get("Font");
  for (let i = 0; ; i++) {
    const key = "RedactHelv" + (i || "");
    const there = fonts.get(key);
    if (there.isNull()) {
      fonts.put(key, font);
      return key;
    }
    if (there.isIndirect() && there.asIndirect() === font.asIndirect()) return key;
  }
}

/** Where an annotation is, in the page's PDF coordinates: its quads when it has them, or its rectangle. */
function reachOf(annot: Obj): Quad[] {
  const points = numbers(annot.get("QuadPoints"));
  if (points.length >= 8 && points.length % 8 === 0 && points.every(Number.isFinite)) {
    const quads: Quad[] = [];
    for (let i = 0; i < points.length; i += 8) quads.push(points.slice(i, i + 8) as Quad);
    return quads;
  }
  const rect = numbers(annot.get("Rect"));
  if (rect.length !== 4 || !rect.every(Number.isFinite)) return [];
  return [rectQuad([Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])])];
}

const sameRef = (a: Obj, b: Obj) => a.isIndirect() && b.isIndirect() && a.asIndirect() === b.asIndirect();

/**
 * Remove from a page everything but marks that touches the areas: comments
 * (with their popups and the replies to them), links, and form field
 * widgets (a field goes, value and all, with its last widget).
 */
function removeTouching(doc: Doc, pageIndex: number, areas: Area[], removed: RedactResult["alsoRemoved"]): void {
  const list = items(doc.findPage(pageIndex).get("Annots"));
  const kind = (annot: Obj) => name(annot.get("Subtype"));
  /** Places in the page's list of the annotations that go. */
  const going = new Set<number>();
  const goes = (ref: Obj) => ref.isIndirect() && [...going].some((i) => sameRef(list[i], ref));
  list.forEach((annot, i) => {
    if (!annot.isDictionary() || isRedact(annot) || kind(annot) === "Popup") return;
    if (reachOf(annot).some((q) => areas.some((area) => quadsOverlap(q, area.quad)))) going.add(i);
  });
  if (!going.size) return;
  // Replies to a comment that goes, and replies to those.
  for (let grew = true; grew; ) {
    grew = false;
    list.forEach((annot, i) => {
      if (going.has(i) || !annot.isDictionary() || isRedact(annot) || !goes(annot.get("IRT"))) return;
      going.add(i);
      grew = true;
    });
  }
  // Their popups.
  list.forEach((annot, i) => {
    if (!annot.isDictionary() || kind(annot) !== "Popup") return;
    if (goes(annot.get("Parent")) || [...going].some((g) => sameRef(list[g].get("Popup"), annot))) going.add(i);
  });

  const widgets: number[] = [];
  for (const i of going) {
    const type = kind(list[i]);
    if (type === "Widget") {
      removed.fields++;
      if (list[i].isIndirect()) widgets.push(list[i].asIndirect());
    } else if (type === "Link") removed.links++;
    else if (type !== "Popup") removed.comments++;
  }
  if (widgets.length) {
    try {
      deleteFields(doc, pageIndex, widgets);
    } catch {
      // A widget the form code does not know as one is taken off the page below all the same.
    }
  }
  const gone = [...going].map((i) => list[i]);
  const now = doc.findPage(pageIndex).get("Annots");
  for (let i = now.length - 1; i >= 0; i--) {
    const annot = now.get(i);
    const at = gone.findIndex((g) => (g.isIndirect() ? sameRef(g, annot) : !annot.isIndirect() && g.toString() === annot.toString()));
    if (at < 0) continue;
    gone.splice(at, 1);
    now.delete(i);
    // The annotation itself holds a comment's words; what it points to is left for the save to collect.
    if (annot.isIndirect() && kind(annot) !== "Widget") doc.deleteObject(annot.asIndirect());
  }
}

/** A quad drawn in by `along` at its left and right ends and by `across` at its upper and lower edges. */
function inset(q: readonly number[], along: number, across: number): Quad {
  const unit = (x: number, y: number): Pt => {
    const length = Math.hypot(x, y) || 1;
    return [x / length, y / length];
  };
  const u = unit(q[2] - q[0], q[3] - q[1]);
  const v = unit(q[4] - q[0], q[5] - q[1]);
  const move = (i: number, a: number, c: number) => [q[i] + u[0] * a + v[0] * c, q[i + 1] + u[1] * a + v[1] * c];
  return [...move(0, along, across), ...move(2, -along, across), ...move(4, along, -across), ...move(6, -along, -across)] as Quad;
}

/**
 * The quads, in page space, to have MuPDF remove text under so that the
 * characters whose middle is inside an area go and their neighbours stay.
 *
 * MuPDF removes every glyph whose box a quad so much as overlaps, and a
 * glyph's box is as high as the font, so a quad as high as a line of text
 * takes the lines above and below with it where lines are set close. So
 * each run of characters to go gets a narrow band through its middle,
 * from the middle of its first character to the middle of its last. The
 * area itself is added, drawn in a little, where no character that is to
 * stay comes near it: that catches text this module's reading of the page
 * might not show.
 */
function textQuads(lines: Line[], areas: Area[]): Quad[] {
  const out: Quad[] = [];
  const shown = areas.map((area) => area.shown);
  const within = (ch: Char, quads: Quad[]) => quads.some((quad) => inQuad(quad, ch.x, ch.y));
  const drawnIn = shown.map((quad) => {
    const high = Math.hypot(quad[4] - quad[0], quad[5] - quad[1]);
    const wide = Math.hypot(quad[2] - quad[0], quad[3] - quad[1]);
    return inset(quad, Math.min(wide * 0.1, 0.25), Math.min(high * 0.3, 3));
  });
  const safe = drawnIn.map(() => true);

  for (const line of lines) {
    const length = Math.hypot(line.dir[0], line.dir[1]) || 1;
    const d: Pt = [line.dir[0] / length, line.dir[1] / length];
    const n: Pt = [-d[1], d[0]];
    /** A character's extent along the line and across it. */
    const extent = (ch: Char) => {
      let [a0, a1, p0, p1] = [Infinity, -Infinity, Infinity, -Infinity];
      for (let k = 0; k < 8; k += 2) {
        const a = ch.quad[k] * d[0] + ch.quad[k + 1] * d[1];
        const p = ch.quad[k] * n[0] + ch.quad[k + 1] * n[1];
        a0 = Math.min(a0, a);
        a1 = Math.max(a1, a);
        p0 = Math.min(p0, p);
        p1 = Math.max(p1, p);
      }
      return { a0, a1, p0, p1 };
    };
    const at = (a: number, p: number) => [a * d[0] + p * n[0], a * d[1] + p * n[1]];
    /** The run of characters to go that is being gathered. */
    const open: { run: { a0: number; a1: number; p0: number; p1: number } | null } = { run: null };
    const end = () => {
      const run = open.run;
      if (run) {
        const band = (run.p1 - run.p0) * 0.3;
        out.push([...at(run.a0, run.p0 + band), ...at(run.a1, run.p0 + band), ...at(run.a0, run.p1 - band), ...at(run.a1, run.p1 - band)] as Quad);
      }
      open.run = null;
    };
    for (const ch of line.chars) {
      const e = extent(ch);
      if (!within(ch, shown)) {
        end();
        // A character that stays: an area's own quad must not be used where it would reach this one's box.
        const grow = (e.p1 - e.p0) * 0.25;
        const box = [...at(e.a0 - 0.5, e.p0 - grow), ...at(e.a1 + 0.5, e.p0 - grow), ...at(e.a0 - 0.5, e.p1 + grow), ...at(e.a1 + 0.5, e.p1 + grow)];
        drawnIn.forEach((quad, i) => {
          if (safe[i] && quadsOverlap(box, quad)) safe[i] = false;
        });
        continue;
      }
      const middle = (e.a0 + e.a1) / 2;
      const half = Math.max((e.a1 - e.a0) * 0.1, 0.05);
      // Characters of another size or height on the line start a band of their own.
      if (open.run && (Math.abs(open.run.p0 - e.p0) >= 0.5 || Math.abs(open.run.p1 - e.p1) >= 0.5)) end();
      const run = open.run;
      open.run = run
        ? { ...run, a0: Math.min(run.a0, middle - half), a1: Math.max(run.a1, middle + half) }
        : { a0: middle - half, a1: middle + half, p0: e.p0, p1: e.p1 };
    }
    end();
  }
  drawnIn.forEach((quad, i) => {
    if (safe[i]) out.push(quad);
  });
  return out;
}

/** Have MuPDF redact a page under quads given in the page's PDF coordinates. */
function redactUnder(doc: Doc, pageIndex: number, quads: Quad[], image: number, lineArt: number, text: number): void {
  if (!quads.length) return;
  const pageObject = doc.findPage(pageIndex);
  if (!pageObject.get("Annots").isArray()) pageObject.put("Annots", doc.newArray());
  const [x0, y0, x1, y1] = boundsOf(quads);
  const mark = doc.addObject({
    Type: doc.newName("Annot"),
    Subtype: doc.newName("Redact"),
    Rect: [x0, y0, x1, y1],
    QuadPoints: quads.flat().map(round),
  });
  pageObject.get("Annots").push(mark);
  const page = doc.loadPage(pageIndex) as MuPDF.PDFPage;
  try {
    page.applyRedactions(false, image, lineArt, text);
  } finally {
    page.destroy();
  }
  // MuPDF takes a mark it has applied off the page. One still there was never seen: the page was
  // open somewhere else, and MuPDF worked on that copy of it, which does not know the mark.
  const annots = doc.findPage(pageIndex).get("Annots");
  for (let i = annots.length - 1; i >= 0; i--) {
    if (!sameRef(annots.get(i), mark)) continue;
    annots.delete(i);
    throw new Error(`The program cannot redact page ${pageIndex + 1}, because the page is open in a different location. Content of this page can still be in the file.`);
  }
}

/**
 * Apply every mark on the pages given (all pages when none are given).
 *
 * On each page that has marks: comments, links and field widgets touching
 * a marked area are removed whole and counted (fields counts widgets);
 * MuPDF then rewrites the page's content without the characters whose
 * middle is under a mark (the rest of a line stays, and so do the lines
 * above and below), blanks the covered pixels of pictures (such a picture
 * becomes a new one; the old is no longer used by this page) and removes
 * line art as `options.lineArt` says; the fill and overlay words are then
 * drawn as ordinary page content, and the marks are gone. A page without
 * marks is not touched. Text that only partly reaches under a mark, its
 * middle outside, may stay or go.
 *
 * Throws when a page did not come out redacted (text still under a mark, or
 * the page held open elsewhere so that MuPDF worked on an old copy of it);
 * the document is then half changed and should be put back as it was.
 *
 * Read the notes at the top of this file for what this does not remove.
 * Save with REDACTED_SAVE_OPTIONS afterwards, and run verify().
 */
export function apply(doc: Doc, pages?: number[], options: ApplyOptions = {}): AppliedRedaction {
  const count = doc.countPages();
  const wanted = pages ? [...new Set(pages)].sort((a, b) => a - b) : Array.from({ length: count }, (_, i) => i);
  for (const page of wanted) checkPage(doc, page);
  const choice = options.lineArt ?? "touched";
  need(Object.hasOwn(LINE_ART, choice), "For line art, the program can remove the touched parts, remove the covered parts, or keep all parts.");
  const lineArt = LINE_ART[choice];

  const result: AppliedRedaction = { applied: 0, pages: [], alsoRemoved: { comments: 0, links: 0, fields: 0 }, areas: [] };
  let font: Obj | null = null;
  const oldContents = new Set<number>();

  for (const pageIndex of wanted) {
    const found = marksOn(doc, pageIndex);
    if (!found.length) continue;
    const geo = geometry(doc, pageIndex);
    const areas: Area[] = [];
    for (const annot of found) {
      const look = readLook(annot);
      const quads = pdfQuads(annot);
      for (const quad of quads) areas.push({ quad, shown: mapQuad(quad, geo.toPage), look });
      if (quads.length) {
        result.areas.push({ page: pageIndex, quads: quads.map((q) => mapQuad(q, geo.toPage).map(round) as Quad), overlay: oneLine(look.overlay) });
      }
    }
    removeTouching(doc, pageIndex, areas, result.alsoRemoved);
    for (const n of contentNumbers(doc.findPage(pageIndex))) oldContents.add(n);

    // The marks themselves go: what they asked for is done below, in two passes over the page.
    const pageObject = doc.findPage(pageIndex);
    const listed = pageObject.get("Annots");
    for (let i = listed.length - 1; i >= 0; i--) {
      const annot = listed.get(i);
      if (!isRedact(annot)) continue;
      listed.delete(i);
      if (annot.isIndirect()) doc.deleteObject(annot.asIndirect());
    }
    // Text first, under quads fitted to the characters; then pictures and line art under the areas as marked.
    const fitted = textQuads(readLines(doc, pageIndex), areas).map((q) => mapQuad(q, geo.toPdf));
    redactUnder(doc, pageIndex, fitted, IMAGE_NONE, LINE_ART.keep, TEXT_REMOVE);
    redactUnder(doc, pageIndex, areas.map((area) => area.quad), IMAGE_PIXELS, lineArt, TEXT_NONE);
    const still = textInside(readLines(doc, pageIndex), areas.map((area) => area.shown));
    need(!still, `The program cannot redact page ${pageIndex + 1}, because text is still below a mark. Content of this page can still be in the file.`);

    const drawn: string[] = [];
    for (const area of areas) {
      let key = "";
      if (encode(oneLine(area.look.overlay)).hex) {
        font ??= doc.addObject({
          Type: doc.newName("Font"),
          Subtype: doc.newName("Type1"),
          BaseFont: doc.newName("Helvetica"),
          Encoding: doc.newName("WinAnsiEncoding"),
        });
        key = registerFont(doc, pageObject, font);
      }
      const ops = drawArea(area, key);
      if (ops) drawn.push(ops);
    }
    if (drawn.length) appendContent(doc, pageObject, drawn.join("\n"));

    result.applied += found.length;
    result.pages.push(pageIndex);
  }

  // The content streams that held the text go now, unless some page still draws from them.
  if (oldContents.size) {
    for (let i = 0; i < count; i++) for (const n of contentNumbers(doc.findPage(i))) oldContents.delete(n);
    for (const n of oldContents) doc.deleteObject(n);
  }
  return result;
}

/**
 * Text still found inside redacted areas: empty when the redaction took.
 * Give it what apply() returned, or the marks as listed before applying
 * (pages must not have been moved since). An area's own overlay words are
 * not counted, so text left behind that happens to read the same as the
 * overlay is not noticed. The words of a comment or the value of a field
 * still lying over an area are reported too.
 *
 * This checks the open document's page text only: not pictures or line
 * art, not other pages, not the saved file or what else it may hold.
 */
export function verify(doc: Doc, applied: AppliedRedaction | RedactMark[] | RedactedArea[]): { page: number; text: string }[] {
  const given: RedactedArea[] = Array.isArray(applied)
    ? applied.map((m) => ({ page: m.page, quads: m.quads, overlay: "look" in m ? oneLine(m.look.overlay) : m.overlay }))
    : applied.areas;
  const byPage = new Map<number, RedactedArea[]>();
  for (const area of given) byPage.set(area.page, [...(byPage.get(area.page) ?? []), area]);
  const squash = (text: string) => text.replace(/\s+/g, "");
  const left: { page: number; text: string }[] = [];
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    if (!Number.isInteger(page) || page < 0 || page >= doc.countPages()) continue;
    const lines = readLines(doc, page);
    const geo = geometry(doc, page);
    const others = items(doc.findPage(page).get("Annots")).filter((a) => a.isDictionary() && !isRedact(a) && name(a.get("Subtype")) !== "Popup");
    for (const area of byPage.get(page)!) {
      const text = textInside(lines, area.quads);
      const overlay = squash(area.overlay);
      // The overlay may be there several times over (repeat), and cut off at the area's edges.
      const expected = overlay && text ? overlay.repeat(Math.ceil(squash(text).length / overlay.length) + 1) : "";
      if (text && !(expected && expected.includes(squash(text)))) left.push({ page, text });
      for (const annot of others) {
        const reach = reachOf(annot).map((q) => mapQuad(q, geo.toPage));
        if (!reach.some((q) => area.quads.some((a) => quadsOverlap(q, a)))) continue;
        const words = [annot.get("Contents"), annot.getInheritable("V")]
          .filter((o) => o.isString())
          .map((o) => o.asString().trim())
          .filter(Boolean)
          .join(" ");
        if (words) left.push({ page, text: words });
      }
    }
  }
  return left;
}
