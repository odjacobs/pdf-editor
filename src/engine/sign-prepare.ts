/// Certificate signatures, the half done here: making a document ready to be
/// signed, and reading back the signatures a document has.
///
/// MuPDF's WASM build cannot sign. So signing is split in two. This module
/// changes the open document: a signature field, what it shows on the page,
/// and a signature dictionary with room left for the signature. The engine
/// writes that change as an incremental section, locate() finds the room in
/// the bytes written and fills in /ByteRange, and native code computes the
/// signature over those bytes and writes it into the room (embed() does the
/// same in memory, for tests and for the browser).
///
/// How the room is found again. /Contents is written as a string of zero
/// bytes whose first 16 bytes are a marker: 32 random decimal digits once
/// MuPDF has written the string in hexadecimal, so the case MuPDF writes
/// hexadecimal in does not matter. /ByteRange is written with three
/// ten-digit numbers, and the real ones are written over them padded with
/// spaces, so that no byte of the section moves. MuPDF writes the objects of
/// an incremental save plainly, one after another, also when the file keeps
/// its other objects packed in object streams; and it leaves /Contents of a
/// signature dictionary alone when it encrypts. A full save with objstms=yes
/// does pack the signature dictionary away, where locate() cannot see it and
/// no signature could be written: a document is signed in an incremental
/// section, never in a full save.
///
/// The functions that change the document throw an Error in plain words when
/// they cannot, having checked what was asked before changing anything.
/// Geometry is in page space (see types.ts).
///
/// Decisions:
///  - the text shown is Helvetica in WinAnsiEncoding: a character it does not
///    have is shown as "?" (the signature dictionary itself keeps the name,
///    reason and place as given);
///  - what is shown is upright for the reader whatever the page's /Rotate,
///    and the widget's /MK /R is set to say so;
///  - a field that has a /Lock dictionary gets the FieldMDP reference the
///    lock asks for, and the fields it names are made read-only;
///  - in signatures(), what changed after a signature is found by opening the
///    file's first bytes, up to the end of what the signature covers, as a
///    document of its own and comparing it with the document as it is now.
///    To keep that cheap in a long file, the object indexes written after
///    those bytes are read first: they list every object that was written
///    again, and only those are compared, each with its earlier version.
///    Pages are matched by object number; a page whose object, content
///    streams and resources were not written again is not looked at. Only
///    when a changed object is not accounted for by pages, fields,
///    annotations and the catalog is the document walked to find what uses
///    it. When the indexes cannot be read (a damaged file that MuPDF had to
///    repair) every object of the earlier version is compared: slow, but
///    right.
import type * as MuPDF from "mupdf";
import { addFields, formFields } from "./form-edit";
import type { CertifyLevel, SignatureInfo, SignedChange, SignRequest } from "./protect-types";
import type { Rect } from "./types";

/**
 * MuPDF itself, handed in by whoever loads it (see stamping.ts). Needed to
 * measure text, to read the signature's picture and to open earlier
 * versions of a file.
 */
let mupdf: typeof MuPDF | undefined;
let helvetica: MuPDF.Font | undefined;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
  helvetica = undefined;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

/** Named in /Prop_Build as the program that made the signature. */
const APP = "PdfEditor";
const DEFAULT_RESERVE = 16384;
const MIN_RESERVE = 256;
const MAX_RESERVE = 1 << 22;
/** Bytes of /Contents that carry the marker. */
const MARKER_BYTES = 16;
/** What each /ByteRange number is written as until the real ones are known: ten digits, enough for any file under 10 GB. */
const RANGE_HOLDER = 1111111111;

// Annotation flags.
const PRINT = 1 << 2;
const LOCKED = 1 << 7;
/** Field flag. */
const READ_ONLY = 1;

const MAX_DEPTH = 32;
const LEVELS: CertifyLevel[] = ["no-changes", "form-filling", "form-filling-and-comments"];

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// ---- Small things about objects --------------------------------------------

function items(value: Obj): Obj[] {
  return value.isArray() ? Array.from({ length: value.length }, (_, i) => value.get(i)) : [];
}

const numberOf = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);

function text(o: Obj): string | undefined {
  if (o.isString()) return o.asString();
  if (o.isName()) return o.asName();
  return undefined;
}

/** A whole number exactly: asNumber gives single precision, which is not enough for a place in a large file. */
function wholeAt(o: Obj): number {
  if (!o.isNumber()) return 0;
  const exact = Number(o.resolve().toString());
  return Number.isFinite(exact) ? Math.round(exact) : Math.round(o.asNumber());
}

function keys(dict: Obj): string[] {
  const found: string[] = [];
  if (dict.isDictionary()) dict.forEach((_, key) => found.push(String(key)));
  return found;
}

const num = (n: number) => String(Math.round(n * 10000) / 10000);
const tidy = (n: number) => Math.round(n * 1000) / 1000;

function ascii(bytes: Uint8Array, from = 0, to = bytes.length): string {
  let out = "";
  for (let i = from; i < to; i += 8192) out += String.fromCharCode(...bytes.subarray(i, Math.min(to, i + 8192)));
  return out;
}

// ---- Pages and fields ------------------------------------------------------

/** The page's quarter turns, clockwise. */
function turnOf(page: Obj): number {
  const rotate = page.getInheritable("Rotate");
  return rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0;
}

/** Takes a point of the page's own coordinates to page space; as form-edit.ts has it. */
function toPageSpace(page: Obj): (x: number, y: number) => [number, number] {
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
  const turn = turnOf(page);
  const [w, h] = [(x1 - x0) * u, (y1 - y0) * u];
  const height = turn % 2 ? w : h;
  const s = 1 / u;
  const [a, b, c, d, e, f] = [
    [s, 0, 0, s, x0, y0],
    [0, s, -s, 0, x1, y0],
    [-s, 0, 0, -s, x1, y1],
    [0, -s, s, 0, x0, y1],
  ][turn];
  const det = a * d - b * c;
  return (x, y) => [(d * (x - e) - c * (y - f)) / det, height - (a * (y - f) - b * (x - e)) / det];
}

function rectOf(widget: Obj): Rect {
  const r = items(widget.get("Rect")).map((v) => (v.isNumber() ? v.asNumber() : 0));
  while (r.length < 4) r.push(0);
  return [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
}

/** The field a widget belongs to: itself, or the one it is a kid of. */
function fieldOf(widget: Obj): Obj {
  if (!widget.get("T").isNull()) return widget;
  const parent = widget.get("Parent");
  return parent.isDictionary() ? parent : widget;
}

function nameOf(field: Obj): string {
  const parts: string[] = [];
  let node = field;
  for (let depth = 0; depth < MAX_DEPTH && node.isDictionary(); depth++) {
    const part = text(node.get("T"));
    if (part !== undefined) parts.unshift(part);
    node = node.get("Parent");
  }
  return parts.join(".");
}

interface Field {
  name: string;
  node: Obj;
  /** /FT: Tx, Btn, Ch or Sig. */
  type: string | undefined;
  widgets: Obj[];
}

/** Every field of the form, with its full name; \`met\` is told each object of the tree. */
function fieldsOf(doc: Doc, met?: (object: Obj) => void): Field[] {
  const found: Field[] = [];
  const seen = new Set<number>();
  const form = doc.getTrailer().get("Root", "AcroForm");
  if (!form.isDictionary()) return found;
  met?.(form);
  met?.(form.get("Fields"));
  const todo: { node: Obj; prefix: string; depth: number }[] = items(form.get("Fields")).map((node) => ({ node, prefix: "", depth: 0 })).reverse();
  while (todo.length) {
    const { node, prefix, depth } = todo.pop()!;
    const number = numberOf(node);
    if (depth > MAX_DEPTH || !node.isDictionary() || (number && seen.has(number))) continue;
    seen.add(number);
    met?.(node);
    const part = text(node.get("T"));
    if (part === undefined) continue;
    const name = prefix ? prefix + "." + part : part;
    const kids = items(node.get("Kids"));
    const group = kids.some((k) => !k.get("T").isNull()) || node.getInheritable("FT").isNull();
    if (group) for (const kid of [...kids].reverse()) todo.push({ node: kid, prefix: name, depth: depth + 1 });
    else {
      const widgets = node.get("Kids").isArray() ? kids.filter((k) => k.isDictionary()) : [node];
      if (met) for (const widget of widgets) met(widget);
      found.push({ name, node, type: text(node.getInheritable("FT")), widgets });
    }
  }
  return found;
}

const isSigned = (field: Field) => field.type === "Sig" && field.node.getInheritable("V").isDictionary();

/** What a certifying signature allows, from its /Reference; null when it does not certify. */
function certifyOf(value: Obj): CertifyLevel | null {
  for (const reference of items(value.get("Reference"))) {
    if (text(reference.get("TransformMethod")) !== "DocMDP") continue;
    const p = reference.get("TransformParams", "P");
    return LEVELS[(p.isNumber() ? Math.round(p.asNumber()) : 2) - 1] ?? "form-filling";
  }
  return null;
}

// ---- Dates -----------------------------------------------------------------

interface Stamp {
  /** As /M has it: D:20261223164000+01'00' */
  pdf: string;
  /** As the page shows it: 2026.12.23 16:40:00 +01'00' */
  shown: string;
}

function stampOf(iso: string): Stamp {
  const m = typeof iso === "string" ? /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?(?:[.,]\d+)?(Z|[+-]\d\d(?::?\d\d)?)$/.exec(iso.trim()) : null;
  need(m !== null, "The signing time must be a date and time with its offset, such as 2026-12-23T16:40:00+01:00.");
  const [, year, month, day, hour, minute, second = "00", zone] = m;
  const offset = zone === "Z" ? "Z" : zone.slice(0, 3) + "'" + (zone.replace(":", "").slice(3, 5) || "00") + "'";
  return {
    pdf: "D:" + year + month + day + hour + minute + second + offset,
    shown: year + "." + month + "." + day + " " + hour + ":" + minute + ":" + second + " " + offset,
  };
}

/** A PDF date as ISO 8601; undefined when it is not one. */
function isoOf(date: string | undefined): string | undefined {
  const m = date === undefined ? null : /^(?:D:)?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?\s*(?:(Z)|([+-])(\d\d)'?(\d\d)?'?)?/.exec(date.trim());
  if (!m) return undefined;
  const [, year, month = "01", day = "01", hour = "00", minute = "00", second = "00", utc, sign, oh, om = "00"] = m;
  const zone = utc ? "Z" : sign ? sign + oh + ":" + om : "";
  return year + "-" + month + "-" + day + "T" + hour + ":" + minute + ":" + second + zone;
}

// ---- What the signature shows ----------------------------------------------

/** The characters WinAnsiEncoding puts at codes 0x80 to 0x9F; 0 marks an unused code. */
const WIN_ANSI_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];
/** From Helvetica's AFM file: how far glyphs reach above and below the baseline, in ems. */
const [REACH, DROP] = [0.718, 0.207];
const [MIN_SIZE, MAX_SIZE, LEADING] = [4, 12, 1.2];

interface Glyph {
  /** The WinAnsi code. */
  code: number;
  /** Width in ems. */
  width: number;
}

/** Text as it can be written: line breaks and tabs become spaces, and what Helvetica in WinAnsi does not have becomes "?". */
function glyphs(line: string): Glyph[] {
  if (!mupdf) throw new Error("The signing module has not been given MuPDF (useMupdf).");
  const font = (helvetica ??= new mupdf.Font("Helvetica"));
  const out: Glyph[] = [];
  for (const ch of line.replace(/\s+/g, " ").trim()) {
    let uni = ch.codePointAt(0)!;
    let code = (uni >= 0x20 && uni <= 0x7e) || (uni >= 0xa0 && uni <= 0xff) ? uni : 0;
    const high = WIN_ANSI_HIGH.indexOf(uni);
    if (!code && uni && high >= 0) code = 0x80 + high;
    if (!code) code = uni = 0x3f;
    out.push({ code, width: font.advanceGlyph(font.encodeCharacter(uni)) });
  }
  return out;
}

const widthOf = (run: Glyph[]) => run.reduce((sum, g) => sum + g.width, 0);

/** Break a paragraph into lines no wider than \`room\` ems, at spaces where it can and inside a word where it must. */
function wrap(paragraph: Glyph[], room: number): Glyph[][] {
  const words: Glyph[][] = [[]];
  for (const g of paragraph) {
    if (g.code === 0x20) words.push([]);
    else words[words.length - 1].push(g);
  }
  const space = paragraph.find((g) => g.code === 0x20);
  const lines: Glyph[][] = [];
  let line: Glyph[] = [];
  for (const word of words) {
    if (!word.length) continue;
    const joined = line.length && space ? [...line, space, ...word] : word;
    if (widthOf(joined) <= room) {
      line = joined;
      continue;
    }
    if (line.length) lines.push(line);
    line = [];
    for (const g of word) {
      if (line.length && widthOf(line) + g.width > room) {
        lines.push(line);
        line = [];
      }
      line.push(g);
    }
  }
  if (line.length) lines.push(line);
  return lines;
}

/** The largest size from 12 pt down to 4 pt at which the paragraphs, wrapped, fit the box; at 4 pt, the lines that fit. */
function fit(paragraphs: Glyph[][], width: number, height: number): { size: number; lines: Glyph[][] } {
  for (let size = MAX_SIZE; ; size -= 0.5) {
    const lines = paragraphs.flatMap((p) => wrap(p, width / size));
    if (lines.length * size * LEADING <= height) return { size, lines };
    if (size <= MIN_SIZE) return { size, lines: lines.slice(0, Math.max(0, Math.floor(height / (size * LEADING)))) };
  }
}

/** The lines a signature shows, as its look asks. */
function wording(request: SignRequest, stamp: Stamp): string[] {
  const { look } = request;
  const label = (words: string) => (look.showLabels ? words : "");
  const lines: string[] = [];
  if (look.showName) lines.push(label("Digitally signed by ") + request.signer);
  if (look.showDate) lines.push(label("Date: ") + stamp.shown);
  if (look.showReason && request.reason) lines.push(label("Reason: ") + request.reason);
  if (look.showLocation && request.location) lines.push(label("Location: ") + request.location);
  return lines;
}

/** Helvetica as the form has it, or a new one. */
function fontOf(doc: Doc): Obj {
  const known = doc.getTrailer().get("Root", "AcroForm", "DR", "Font", "Helv");
  if (known.isDictionary() && text(known.get("BaseFont")) === "Helvetica" && text(known.get("Encoding")) === "WinAnsiEncoding") return known;
  const font = doc.newDictionary();
  font.put("Type", doc.newName("Font"));
  font.put("Subtype", doc.newName("Type1"));
  font.put("BaseFont", doc.newName("Helvetica"));
  font.put("Encoding", doc.newName("WinAnsiEncoding"));
  return doc.addObject(font);
}

/** Give the widget its appearance: the picture at the left or alone, the lines at the right or alone. */
function draw(doc: Doc, widget: Obj, turn: number, lines: string[], image: MuPDF.Image | null): void {
  const rect = rectOf(widget);
  const [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
  const [width, height] = turn % 2 ? [h, w] : [w, h];
  const dict = doc.newDictionary();
  dict.put("Type", doc.newName("XObject"));
  dict.put("Subtype", doc.newName("Form"));
  dict.put("BBox", [0, 0, width, height]);
  const matrix = [null, [0, 1, -1, 0, w, 0], [-1, 0, 0, -1, w, h], [0, -1, 1, 0, 0, h]][turn];
  if (matrix) dict.put("Matrix", matrix);
  const resources = doc.newDictionary();
  let content = "";

  if (width >= 1 && height >= 1) {
    const colour = (value: Obj) => {
      const c = items(value).map((v) => (v.isNumber() ? v.asNumber() : 0));
      return c.length === 3 ? c : c.length === 1 ? [c[0], c[0], c[0]] : null;
    };
    const fill = colour(widget.get("MK", "BG"));
    const border = colour(widget.get("MK", "BC"));
    const style = widget.get("BS", "W");
    const line = border ? Math.max(0, style.isNumber() ? style.asNumber() : 1) : 0;
    if (fill) content += fill.map(num).join(" ") + " rg\n0 0 " + num(width) + " " + num(height) + " re\nf\n";
    if (border && line > 0) {
      content += num(line) + " w\n" + border.map(num).join(" ") + " RG\n";
      content += [line / 2, line / 2, width - line, height - line].map(num).join(" ") + " re\nS\n";
    }
    const pad = Math.min(2 + line, width / 4, height / 4);
    const [left, bottom, right, top] = [pad, pad, width - pad, height - pad];
    const paragraphs = lines.map(glyphs).filter((p) => p.length);
    const middle = image && paragraphs.length ? (left + right) / 2 : image ? right : left;
    if (image) {
      const [roomX, roomY] = [middle - left - (paragraphs.length ? pad : 0), top - bottom];
      const scale = Math.min(roomX / image.getWidth(), roomY / image.getHeight());
      if (scale > 0) {
        const [dw, dh] = [image.getWidth() * scale, image.getHeight() * scale];
        const pictures = doc.newDictionary();
        pictures.put("Img", doc.addImage(image));
        resources.put("XObject", pictures);
        content += "q\n" + [dw, 0, 0, dh, left + (roomX - dw) / 2, bottom + (roomY - dh) / 2].map(num).join(" ") + " cm\n/Img Do\nQ\n";
      }
    }
    if (paragraphs.length) {
      const { size, lines: fitted } = fit(paragraphs, right - middle, top - bottom);
      if (fitted.length) {
        const fonts = doc.newDictionary();
        fonts.put("Helv", fontOf(doc));
        resources.put("Font", fonts);
        const step = size * LEADING;
        const first = top - (top - bottom - fitted.length * step) / 2;
        content += "BT\n0 g\n/Helv " + num(size) + " Tf\n";
        fitted.forEach((glyphLine, row) => {
          const baseline = first - (row + 1) * step + (step - (REACH + DROP) * size) / 2 + DROP * size;
          const hex = glyphLine.map((g) => g.code.toString(16).padStart(2, "0")).join("");
          content += "1 0 0 1 " + num(middle) + " " + num(baseline) + " Tm\n<" + hex + "> Tj\n";
        });
        content += "ET\n";
      }
    }
    if (content) content = "q\n" + content + "Q\n";
  }
  dict.put("Resources", resources);
  const appearance = doc.newDictionary();
  appearance.put("N", doc.addStream(content, dict));
  widget.put("AP", appearance);
  if (!widget.get("AS").isNull()) widget.delete("AS");
}

// ---- Making a document ready to be signed ----------------------------------

/** 32 decimal digits that nothing else in the file will have. */
function newMarker(): string {
  const random = new Uint32Array(MARKER_BYTES * 2);
  const source = (globalThis as { crypto?: { getRandomValues?(into: Uint32Array): unknown } }).crypto;
  if (source?.getRandomValues) source.getRandomValues(random);
  else for (let i = 0; i < random.length; i++) random[i] = Math.floor(Math.random() * 2 ** 32);
  // No leading zero, so that the marker is never mistaken for the padding around it.
  return Array.from(random, (r, i) => String(i ? r % 10 : 1 + (r % 9))).join("");
}

/**
 * Make the open document ready to be signed: the signature field (an empty
 * one that is there, or a new one at the place given; one that shows nothing
 * when \`bounds\` is null), what it shows on the page, and its value, a
 * signature dictionary with room left for the signature. The change is then
 * to be written as an incremental section and handed to locate() with the
 * marker returned here.
 *
 * What is shown is written in Helvetica with WinAnsiEncoding, between 4 and
 * 12 pt as fits the box: a character outside WinAnsi (Greek, Cyrillic, CJK,
 * emoji…) is shown as "?". The signature dictionary keeps the text as given.
 */
export function addSignature(doc: Doc, request: SignRequest): { fieldName: string; marker: string } {
  if (!mupdf) throw new Error("The signing module has not been given MuPDF (useMupdf).");
  const { where } = request;
  need(Number.isInteger(where.page) && where.page >= 0 && where.page < doc.countPages(), "Page " + where.page + " is out of range");
  need(typeof request.signer === "string" && request.signer.trim() !== "", "A signature needs the signer's name.");
  const stamp = stampOf(request.date);
  const reserve = request.reserve ?? DEFAULT_RESERVE;
  need(
    Number.isInteger(reserve) && reserve >= MIN_RESERVE && reserve <= MAX_RESERVE,
    "The room left for the signature must be between " + MIN_RESERVE + " and " + MAX_RESERVE + " bytes.",
  );
  need(request.certify === undefined || LEVELS.includes(request.certify), "That is not a way to certify a document.");

  const root = doc.getTrailer().get("Root");
  const signed = fieldsOf(doc).filter(isSigned);
  need(!request.certify || !signed.length, "Only the first signature of a document can certify it, and this document is already signed.");
  need(
    !signed.some((f) => certifyOf(f.node.getInheritable("V")) === "no-changes"),
    "This document was certified with no changes allowed, so it cannot be signed again.",
  );

  let image: MuPDF.Image | null = null;
  if (request.look.image) {
    try {
      image = new mupdf.Image(request.look.image);
      need(image.getWidth() > 0 && image.getHeight() > 0, "");
    } catch {
      throw new Error("The signature's picture could not be read: it must be a PNG or JPEG.");
    }
  }

  let widget: Obj;
  if ("field" in where) {
    const listed = formFields(doc, where.page).find((f) => f.id === where.field);
    need(listed !== undefined, "That form field no longer exists");
    need(listed.type === "signature", JSON.stringify(listed.name) + " is not a signature field.");
    widget = doc.newIndirect(listed.id);
    need(fieldOf(widget).getInheritable("V").isNull(), "The signature field " + JSON.stringify(listed.name) + " is already signed.");
  } else {
    const { bounds } = where;
    need(
      bounds === null || (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite) && bounds[2] - bounds[0] >= 1 && bounds[3] - bounds[1] >= 1),
      "A signature that shows needs an area on the page, at least one point each way.",
    );
    const [id] = addFields(doc, where.page, [
      { type: "signature", bounds: bounds ?? [0, 0, 1, 1], props: { borderColor: null, borderWidth: 0, fillColor: null } },
    ]);
    widget = doc.newIndirect(id);
    // A signature that shows nothing: no size, and neither hidden nor kept from print, as Acrobat makes them.
    if (bounds === null) widget.put("Rect", [0, 0, 0, 0]);
  }
  const field = fieldOf(widget);
  const fieldName = nameOf(field);
  const pageObject = doc.findPage(where.page);

  const turn = turnOf(pageObject);
  if (turn) {
    if (!widget.get("MK").isDictionary()) widget.put("MK", doc.newDictionary());
    widget.get("MK").put("R", turn * 90);
  } else if (!widget.get("MK", "R").isNull()) widget.get("MK").delete("R");
  draw(doc, widget, turn, wording(request, stamp), image);
  const flags = wholeAt(widget.get("F"));
  const empty = rectOf(widget);
  widget.put("F", (empty[2] - empty[0] < 1 || empty[3] - empty[1] < 1 ? 0 : flags) | PRINT | LOCKED);

  const marker = newMarker();
  const room = new Uint8Array(reserve);
  for (let i = 0; i < MARKER_BYTES; i++) room[i] = parseInt(marker.slice(2 * i, 2 * i + 2), 16);
  const value = doc.newDictionary();
  value.put("Type", doc.newName("Sig"));
  value.put("Filter", doc.newName("Adobe.PPKLite"));
  value.put("SubFilter", doc.newName("ETSI.CAdES.detached"));
  value.put("ByteRange", [0, RANGE_HOLDER, RANGE_HOLDER, RANGE_HOLDER]);
  value.put("Contents", doc.newByteString(room));
  value.put("Name", doc.newString(request.signer));
  value.put("M", doc.newString(stamp.pdf));
  if (request.reason) value.put("Reason", doc.newString(request.reason));
  if (request.location) value.put("Location", doc.newString(request.location));
  if (request.contact) value.put("ContactInfo", doc.newString(request.contact));
  const app = doc.newDictionary();
  app.put("Name", doc.newName(APP));
  const filter = doc.newDictionary();
  filter.put("Name", doc.newName("Adobe.PPKLite"));
  const build = doc.newDictionary();
  build.put("App", app);
  build.put("Filter", filter);
  value.put("Prop_Build", build);

  const reference = (method: string, params: Obj) => {
    params.put("Type", doc.newName("TransformParams"));
    params.put("V", doc.newName("1.2"));
    const made = doc.newDictionary();
    made.put("Type", doc.newName("SigRef"));
    made.put("TransformMethod", doc.newName(method));
    made.put("TransformParams", params);
    return made;
  };
  const references = doc.newArray();
  if (request.certify) {
    const params = doc.newDictionary();
    params.put("P", LEVELS.indexOf(request.certify) + 1);
    references.push(reference("DocMDP", params));
  }
  const lock = field.get("Lock");
  if (lock.isDictionary()) {
    const action = text(lock.get("Action")) ?? "All";
    const named = new Set(items(lock.get("Fields")).map((f) => text(f) ?? ""));
    const params = doc.newDictionary();
    params.put("Action", doc.newName(action));
    if (action !== "All") params.put("Fields", lock.get("Fields"));
    const made = reference("FieldMDP", params);
    made.put("Data", root);
    references.push(made);
    for (const other of fieldsOf(doc)) {
      if (action === "All" || named.has(other.name) === (action === "Include")) {
        other.node.put("Ff", wholeAt(other.node.getInheritable("Ff")) | READ_ONLY);
      }
    }
  }
  if (references.length) value.put("Reference", references);

  // An object of its own: locate() must find it written out plainly.
  const written = doc.addObject(value);
  field.put("V", written);
  if (request.certify) {
    if (!root.get("Perms").isDictionary()) root.put("Perms", doc.newDictionary());
    root.get("Perms").put("DocMDP", written);
  }
  root.get("AcroForm").put("SigFlags", 3);
  return { fieldName, marker };
}

// ---- The bytes -------------------------------------------------------------

function findAll(bytes: Uint8Array, word: string, from = 0, to = bytes.length): number[] {
  const found: number[] = [];
  const first = word.charCodeAt(0);
  outer: for (let i = bytes.indexOf(first, from); i >= 0 && i + word.length <= to; i = bytes.indexOf(first, i + 1)) {
    for (let k = 1; k < word.length; k++) if (bytes[i + k] !== word.charCodeAt(k)) continue outer;
    found.push(i);
  }
  return found;
}

const isHexDigit = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

/**
 * Find the room left for a signature in the bytes of the incremental section
 * written for the change addSignature made, which are to go at \`offset\` of
 * the file (its size before them). Returns the byte range of the whole file,
 * where the signature's hexadecimal digits go, and the section with the
 * byte range written into it and the marker's digits made zeros: the same
 * length, no byte moved.
 */
export function locate(
  bytes: Uint8Array,
  marker: string,
  offset: number,
): { byteRange: [number, number, number, number]; contents: { offset: number; length: number }; patched: Uint8Array } {
  need(/^\d{32}$/.test(marker), "That is not a marker addSignature gave.");
  need(Number.isSafeInteger(offset) && offset >= 0, "The place of the section in the file must be a whole number, 0 or more.");
  const hits = findAll(bytes, marker);
  if (!hits.length) {
    const packed = findAll(bytes, "/ObjStm").length > 0;
    throw new Error(
      packed
        ? "The room left for the signature cannot be seen in the bytes written: they hold objects packed into an object stream. A document must be signed in an incremental section, with its objects written plainly."
        : "The room left for the signature was not found in the bytes written.",
    );
  }
  need(hits.length === 1, "The room left for the signature was found more than once in the bytes written: they must be the section of one signature only.");
  const start = hits[0];
  need(bytes[start - 1] === 60, "The room left for the signature is not written as a hexadecimal string.");
  let end = start;
  while (end < bytes.length && isHexDigit(bytes[end])) end++;
  need(bytes[end] === 62 && (end - start) % 2 === 0, "The room left for the signature is not written as a hexadecimal string.");

  // The byte range is in the same object: between the "obj" before the room and the "endobj" after it.
  const before = findAll(bytes, " obj", 0, start).pop() ?? 0;
  const after = findAll(bytes, "endobj", end)[0] ?? bytes.length;
  const ranges = findAll(bytes, "/ByteRange", before, after);
  need(ranges.length === 1, "The signature's byte range was not found beside the room left for it.");
  let open = ranges[0] + 10;
  while (bytes[open] === 32 || bytes[open] === 10 || bytes[open] === 13) open++;
  const close = bytes.indexOf(93, open);
  need(bytes[open] === 91 && close > open && close < after, "The signature's byte range is not written as expected.");
  need(/^[\d\s]+$/.test(ascii(bytes, open + 1, close)), "The signature's byte range is not written as expected.");

  const total = offset + bytes.length;
  const byteRange: [number, number, number, number] = [0, offset + start - 1, offset + end + 1, total - (offset + end + 1)];
  const numbers = byteRange.join(" ");
  need(numbers.length <= close - open - 1, "The file is too large for the room left for the signature's byte range.");
  const patched = bytes.slice();
  const padded = numbers.padEnd(close - open - 1, " ");
  for (let i = 0; i < padded.length; i++) patched[open + 1 + i] = padded.charCodeAt(i);
  patched.fill(48, start, start + marker.length);
  return { byteRange, contents: { offset: offset + start, length: end - start }, patched };
}

/** A file with the signature written into the room left for it, as hexadecimal digits; the rest of the room stays zeros. */
export function embed(file: Uint8Array, contents: { offset: number; length: number }, signature: Uint8Array): Uint8Array {
  const { offset, length } = contents;
  need(
    Number.isInteger(offset) && Number.isInteger(length) && offset > 0 && length >= 0 && offset + length < file.length && file[offset - 1] === 60 && file[offset + length] === 62,
    "That is not where this file has room for a signature.",
  );
  need(
    signature.length * 2 <= length,
    "The signature does not fit: it is " + signature.length + " bytes, and room was left for " + Math.floor(length / 2) + ". Sign again with more room reserved.",
  );
  const out = file.slice();
  out.fill(48, offset, offset + length);
  const digits = "0123456789ABCDEF";
  for (let i = 0; i < signature.length; i++) {
    out[offset + 2 * i] = digits.charCodeAt(signature[i] >> 4);
    out[offset + 2 * i + 1] = digits.charCodeAt(signature[i] & 15);
  }
  return out;
}

/** The bytes a signature with this byte range covers: the file without the gap. */
export function digestInput(file: Uint8Array, byteRange: [number, number, number, number]): Uint8Array {
  const [a, lengthA, b, lengthB] = byteRange;
  need(
    [a, lengthA, b, lengthB].every((n) => Number.isInteger(n) && n >= 0) && a + lengthA <= b && b + lengthB <= file.length,
    "The byte range does not lie within the file.",
  );
  const out = new Uint8Array(lengthA + lengthB);
  out.set(file.subarray(a, a + lengthA), 0);
  out.set(file.subarray(b, b + lengthB), lengthA);
  return out;
}

// ---- Reading signatures back -----------------------------------------------

/** Where the DER or BER value that starts at \`at\` ends; -1 when it is not one. */
function derEnd(b: Uint8Array, at: number, depth = 0): number {
  if (at + 2 > b.length || depth > 64) return -1;
  let i = at + 1;
  if ((b[at] & 31) === 31) {
    while (i < b.length && b[i] & 128) i++;
    i++;
  }
  const first = b[i++];
  if (first === undefined) return -1;
  if (first < 128) return i + first <= b.length ? i + first : -1;
  if (first === 128) {
    // Indefinite length: values until two zero bytes.
    while (i + 1 < b.length) {
      if (b[i] === 0 && b[i + 1] === 0) return i + 2;
      i = derEnd(b, i, depth + 1);
      if (i < 0) return -1;
    }
    return -1;
  }
  const count = first & 127;
  if (count > 6 || i + count > b.length) return -1;
  let length = 0;
  for (let k = 0; k < count; k++) length = length * 256 + b[i++];
  return i + length <= b.length ? i + length : -1;
}

/** /Contents without its padding: as long as its own DER length says. Room not yet filled gives nothing. */
function signatureBytes(contents: Obj): Uint8Array {
  if (!contents.isString()) return new Uint8Array();
  const all = contents.asByteString();
  if (all.every((v) => v === 0)) return new Uint8Array();
  const end = all[0] === 0x30 ? derEnd(all, 0) : -1;
  return end > 0 ? all.slice(0, end) : all.slice();
}

/** The object numbers of a document's pages, in order. */
function pageNumbers(doc: Doc): number[] {
  return Array.from({ length: doc.countPages() }, (_, i) => numberOf(doc.findPage(i)));
}

/**
 * Every signature of the document, in the order they were made (by where
 * the bytes each covers end), document timestamps among them. \`file\` is the
 * file the document was opened from: it tells whether a signature covers
 * all of it, and is read to see what was changed after a signature that
 * does not (see the top of this file for how).
 */
export function signatures(doc: Doc, file: { size: number; read(from: number, to: number): Uint8Array }): SignatureInfo[] {
  let pages: Map<number, number> | null = null;
  const pageOf = (widget: Obj): number => {
    pages ??= new Map(pageNumbers(doc).map((n, i) => [n, i]));
    const index = pages.get(numberOf(widget.get("P")));
    if (index !== undefined) return index;
    // No /P: look for it on the pages.
    const number = numberOf(widget);
    for (let i = 0; number && i < pages.size; i++) {
      if (items(doc.findPage(i).get("Annots")).some((a) => numberOf(a) === number)) return i;
    }
    return -1;
  };

  const found: SignatureInfo[] = [];
  for (const field of fieldsOf(doc).filter(isSigned)) {
    const value = field.node.getInheritable("V");
    const widget = field.widgets[0];
    const page = widget ? pageOf(widget) : -1;
    let bounds: Rect | null = null;
    if (widget && page >= 0) {
      const r = rectOf(widget);
      if (r[2] - r[0] > 0 && r[3] - r[1] > 0) {
        const toPage = toPageSpace(doc.findPage(page));
        const [ax, ay] = toPage(r[0], r[1]);
        const [bx, by] = toPage(r[2], r[3]);
        bounds = [tidy(Math.min(ax, bx)), tidy(Math.min(ay, by)), tidy(Math.max(ax, bx)), tidy(Math.max(ay, by))];
      }
    }
    const range = items(value.get("ByteRange"));
    const byteRange = range.length === 4 && range.every((n) => n.isNumber()) ? (range.map(wholeAt) as [number, number, number, number]) : null;
    const info: SignatureInfo = {
      page,
      field: widget ? numberOf(widget) : 0,
      fieldName: field.name,
      bounds,
      subFilter: text(value.get("SubFilter")) ?? "",
      byteRange,
      contents: signatureBytes(value.get("Contents")),
      certify: certifyOf(value),
      coversWholeFile: byteRange !== null && byteRange[0] === 0 && byteRange[2] + byteRange[3] === file.size,
      changesAfter: [],
    };
    const entries = { signer: text(value.get("Name")), reason: text(value.get("Reason")), location: text(value.get("Location")), contact: text(value.get("ContactInfo")), date: isoOf(text(value.get("M"))) };
    for (const [key, entry] of Object.entries(entries) as [keyof typeof entries, string | undefined][]) if (entry !== undefined) info[key] = entry;
    found.push(info);
  }
  const end = (info: SignatureInfo) => (info.byteRange ? info.byteRange[2] + info.byteRange[3] : Infinity);
  found.sort((a, b) => end(a) - end(b));
  for (const info of found) {
    if (info.byteRange && !info.coversWholeFile) info.changesAfter = changesSince(doc, file, end(info));
  }
  return found;
}

// ---- What was changed after a signature ------------------------------------

type FileBytes = { size: number; read(from: number, to: number): Uint8Array };

/**
 * The numbers of the objects written after the file's first \`from\` bytes,
 * from the object indexes of the sections there; null when they cannot be
 * followed.
 */
function writtenAfter(now: Doc, file: FileBytes, from: number): Set<number> | null {
  try {
    if (now.wasRepaired()) return null;
    const written = new Set<number>();
    const end = ascii(file.read(Math.max(from, file.size - 2048), file.size));
    const last = /startxref\s+(\d+)\s*%%EOF\s*$/.exec(end);
    if (!last) return null;
    const todo = [Number(last[1])];
    const seen = new Set<number>();
    while (todo.length) {
      const at = todo.pop()!;
      if (at < from || seen.has(at)) continue;
      if (at >= file.size) return null;
      seen.add(at);
      let dict: string;
      if (ascii(file.read(at, Math.min(file.size, at + 4))) === "xref") {
        let table = "";
        let cut = -1;
        for (let length = 1 << 16; cut < 0; length *= 4) {
          table = ascii(file.read(at, Math.min(file.size, at + length)));
          cut = table.indexOf("trailer");
          if (cut < 0 && at + length >= file.size) return null;
        }
        const words = table.slice(4, cut).trim().split(/\s+/).filter(Boolean);
        for (let i = 0; i + 1 < words.length; ) {
          const [first, count] = [Number(words[i]), Number(words[i + 1])];
          if (!Number.isInteger(first) || !Number.isInteger(count)) return null;
          for (let k = 0; k < count; k++) if (first + k > 0) written.add(first + k);
          i += 2 + 3 * count;
        }
        const until = table.indexOf("startxref", cut);
        dict = table.slice(cut, until < 0 ? cut + 4096 : until);
        const hybrid = /\/XRefStm\s+(\d+)/.exec(dict);
        if (hybrid) todo.push(Number(hybrid[1]));
      } else {
        const head = /^\s*(\d+)\s+\d+\s+obj/.exec(ascii(file.read(at, Math.min(file.size, at + 40))));
        if (!head) return null;
        const index = now.newIndirect(Number(head[1]));
        if (!index.isStream() || text(index.get("Type")) !== "XRef") return null;
        const widths = items(index.get("W")).map(wholeAt);
        const size = wholeAt(index.get("Size"));
        const runs = index.get("Index").isArray() ? items(index.get("Index")).map(wholeAt) : [0, size];
        const row = widths.reduce((sum, n) => sum + n, 0);
        if (widths.length < 3 || row <= 0) return null;
        const data = index.readStream().asUint8Array();
        let p = 0;
        for (let r = 0; r + 1 < runs.length; r += 2) {
          for (let k = 0; k < runs[r + 1] && p + row <= data.length; k++, p += row) if (runs[r] + k > 0) written.add(runs[r] + k);
        }
        written.add(Number(head[1]));
        dict = "/Prev " + (index.get("Prev").isNumber() ? wholeAt(index.get("Prev")) : -1);
      }
      const prev = /\/Prev\s+(\d+)/.exec(dict);
      if (prev) todo.push(Number(prev[1]));
    }
    return written;
  } catch {
    return null;
  }
}

/** What was done to the file after its first \`size\` bytes, which a signature covers. */
function changesSince(now: Doc, file: FileBytes, size: number): SignedChange[] {
  if (!mupdf) throw new Error("The signing module has not been given MuPDF (useMupdf).");
  if (size > file.size) return [{ kind: "other", detail: "the file is shorter than what was signed" }];
  let then: Doc | null = null;
  try {
    const stream = new mupdf.Stream({
      fileSize: () => size,
      read(memory, offset, length, position) {
        const part = position < size ? file.read(position, Math.min(size, position + length)) : new Uint8Array();
        memory.set(part, offset);
        return part.length;
      },
      close() {},
    });
    const opened = mupdf.Document.openDocument(stream, "application/pdf");
    then = opened.asPDF();
    if (!then) {
      opened.destroy();
      throw new Error("not a PDF");
    }
    if (then.needsPassword() && !then.authenticatePassword("")) throw new Error("it needs its password");
    return changesBetween(then, now, writtenAfter(now, file, size));
  } catch (error) {
    return [{ kind: "other", detail: "the document as it was signed could not be opened to compare (" + (error instanceof Error ? error.message : String(error)) + ")" }];
  } finally {
    then?.destroy();
  }
}

const PAGE_BOXES = ["MediaBox", "CropBox", "BleedBox", "TrimBox", "ArtBox", "Rotate", "UserUnit"];
/** Entries of a page that are not its content: its annotations are compared apart. */
const PAGE_ASIDE = new Set(["Type", "Parent", "Annots", "Tabs", "StructParents"]);
/** In words, what an entry of the catalog is. */
const CATALOG_WORDS: Record<string, string> = {
  DSS: "validation information (DSS)",
  Metadata: "document properties (Metadata)",
  Extensions: "document properties (Extensions)",
  Version: "document properties (Version)",
  Perms: "what the document's signatures permit (Perms)",
  Names: "named items, such as attachments and scripts (Names)",
  Outlines: "bookmarks (Outlines)",
  OpenAction: "what happens when the document opens (OpenAction)",
  AA: "actions that run by themselves (AA)",
  OCProperties: "layers (OCProperties)",
  PageLabels: "page labels (PageLabels)",
  StructTreeRoot: "the reading structure (StructTreeRoot)",
};
/** Changes of kind "other" that every signature lets through: they say nothing new about the document. */
const HARMLESS = ["validation information", "document properties"];

const numbersList = (indexes: number[]) => {
  const shown = indexes.slice(0, 10).map((i) => i + 1).join(", ");
  return (indexes.length === 1 ? "page " : "pages ") + shown + (indexes.length > 10 ? " and " + (indexes.length - 10) + " more" : "");
};

/** An object as it would be written; of a reference, the object it leads to. */
const written = (o: Obj) => (o.isIndirect() ? o.resolve() : o).toString(true);

function changesBetween(then: Doc, now: Doc, rewritten: Set<number> | null): SignedChange[] {
  const thenCount = then.countObjects();
  const same = (a: Obj, b: Obj): boolean => {
    if (written(a) !== written(b) || a.isStream() !== b.isStream()) return false;
    if (!a.isStream()) return true;
    const [x, y] = [a.readRawStream().asUint8Array(), b.readRawStream().asUint8Array()];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  };
  /** Objects the signed version had that are now different, or gone. */
  const differing = new Set<number>();
  const candidates = rewritten ?? Array.from({ length: Math.max(0, thenCount - 1) }, (_, i) => i + 1);
  for (const n of candidates) {
    if (n <= 0 || n >= thenCount) continue;
    const was = then.newIndirect(n);
    if (was.isNull()) continue;
    let unchanged = false;
    try {
      unchanged = same(was, now.newIndirect(n));
    } catch {
      // Unreadable now: different.
    }
    if (!unchanged) differing.add(n);
  }
  const kindOf = (n: number) => {
    const current = now.newIndirect(n);
    return current.isNull() ? then.newIndirect(n) : current;
  };
  /** Differing objects whose change is accounted for below. */
  const explained = new Set<number>();
  const explain = (o: Obj) => {
    if (o.isIndirect()) explained.add(o.asIndirect());
  };
  const explainLook = (annotation: Obj) => {
    const appearance = annotation.get("AP");
    explain(appearance);
    for (const key of keys(appearance)) {
      const state = appearance.get(key);
      explain(state);
      if (!state.isStream()) for (const name of keys(state)) explain(state.get(name));
    }
  };

  // Pages: which there are, in which order, and what each one's own entries say.
  const before = pageNumbers(then);
  const after = pageNumbers(now);
  const beforeAt = new Map(before.map((n, i) => [n, i]));
  const afterAt = new Map(after.map((n, i) => [n, i]));
  const pageNotes: string[] = [];
  const touched = new Map<string, Set<number>>();
  const touch = (what: string, index: number) => touched.set(what, (touched.get(what) ?? new Set()).add(index));
  if (before.length !== after.length) pageNotes.push("there were " + before.length + " pages and now there are " + after.length);
  const removed = before.map((n, i) => (afterAt.has(n) ? -1 : i)).filter((i) => i >= 0);
  const added = after.map((n, i) => (beforeAt.has(n) ? -1 : i)).filter((i) => i >= 0);
  if (removed.length) pageNotes.push(numbersList(removed) + " of the signed document " + (removed.length === 1 ? "was" : "were") + " removed or replaced");
  if (added.length) pageNotes.push(numbersList(added) + " " + (added.length === 1 ? "was" : "were") + " added or put in place of another");
  if (!removed.length && !added.length && before.some((n, i) => after[i] !== n)) pageNotes.push("the pages were put in another order");

  const wordsFor = (key: string) => (key === "Contents" ? "the content of" : key === "Resources" ? "what is drawn with (fonts, pictures) on" : PAGE_BOXES.includes(key) ? "the size, boxes or rotation of" : "/" + key + " of");
  let treeChanged = false;
  const lists: number[] = [];
  for (const n of differing) {
    const object = kindOf(n);
    if (object.isArray()) lists.push(n);
    if (object.isDictionary() && text(object.get("Type")) === "Pages") {
      treeChanged = true;
      explained.add(n);
    }
    const index = afterAt.get(n);
    if (!beforeAt.has(n) || index === undefined) continue;
    explained.add(n);
    const [was, is] = [then.newIndirect(n), now.newIndirect(n)];
    for (const key of new Set([...keys(was), ...keys(is)])) {
      if (!PAGE_ASIDE.has(key) && was.get(key).toString(true) !== is.get(key).toString(true)) touch(wordsFor(key), index);
    }
  }
  if (treeChanged) {
    // What pages take from the tree above them may have changed for any of them.
    for (const [n, index] of afterAt) {
      if (!beforeAt.has(n)) continue;
      const [was, is] = [then.newIndirect(n), now.newIndirect(n)];
      for (const key of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
        if (was.getInheritable(key).toString(true) !== is.getInheritable(key).toString(true)) touch(wordsFor(key), index);
      }
    }
  }

  // The form: values by full name, and signatures made since.
  const formThen = new Map(fieldsOf(then, explain).map((f) => [f.name, f]));
  const formNow = fieldsOf(now, explain);
  const valueOf = (field: Field) => {
    const value = field.node.getInheritable("V");
    return value.isStream() ? "stream " + value.readStream().asString() : written(value);
  };
  const changes: SignedChange[] = [];
  const filled: string[] = [];
  const fieldsAdded: string[] = [];
  const other: string[] = [];
  for (const field of formNow) {
    for (const widget of field.widgets) explainLook(widget);
    const was = formThen.get(field.name);
    formThen.delete(field.name);
    if (field.type === "Sig") {
      const value = field.node.getInheritable("V");
      explain(value);
      const signedThen = was !== undefined && isSigned(was);
      if (isSigned(field) && !signedThen) changes.push({ kind: "signature", fieldName: field.name });
      else if (isSigned(field) && !same(was!.node.getInheritable("V"), value)) other.push("the signature in " + JSON.stringify(field.name) + " was replaced");
      else if (!isSigned(field) && signedThen) other.push("the signature in " + JSON.stringify(field.name) + " was removed");
      else if (!was) fieldsAdded.push(field.name);
    } else if (!was) fieldsAdded.push(field.name);
    else if (valueOf(was) !== valueOf(field)) filled.push(field.name);
  }
  if (filled.length) changes.push({ kind: "form", fields: filled });
  if (fieldsAdded.length) other.push("form fields added: " + fieldsAdded.join(", "));
  if (formThen.size) other.push("form fields removed: " + [...formThen.keys()].join(", "));

  // Comments: annotations other than widgets, by object.
  const isAnnotation = (o: Obj) => o.isDictionary() && !o.isStream() && o.get("Subtype").isName() && o.get("Rect").isArray();
  const counts = (o: Obj) => !["Widget", "Popup"].includes(text(o.get("Subtype")) ?? "");
  const comments = new Set<string>();
  for (const n of differing) {
    const object = kindOf(n);
    if (explained.has(n) || !isAnnotation(object)) continue;
    explained.add(n);
    explainLook(object);
    if (counts(object)) comments.add(String(n));
  }
  const idsOn = (page: Obj) => new Set(items(page.get("Annots")).filter((a) => a.isDictionary() && counts(a)).map((a) => (a.isIndirect() ? String(a.asIndirect()) : a.toString(true))));
  const listChanged = new Set(lists);
  for (const [n] of afterAt) {
    if (!beforeAt.has(n)) continue;
    // A page that was not written again lists the same annotations, unless the list is an object of its own that was.
    if (!differing.has(n) && !(lists.length && listChanged.has(numberOf(now.newIndirect(n).get("Annots"))))) continue;
    const [was, is] = [then.newIndirect(n), now.newIndirect(n)];
    explain(was.get("Annots"));
    explain(is.get("Annots"));
    const [idsThen, idsNow] = [idsOn(was), idsOn(is)];
    for (const id of idsNow) if (!idsThen.has(id)) comments.add(id);
    for (const id of idsThen) if (!idsNow.has(id)) comments.add(id);
  }

  // The catalog and the document's properties.
  const [rootThen, rootNow] = [then.getTrailer().get("Root"), now.getTrailer().get("Root")];
  explain(rootThen);
  explain(rootNow);
  // "Info" is not an entry of the catalog, but MuPDF 1.28 leaves one there when it saves a file that has no properties.
  const apart = new Set(["Type", "Pages", "AcroForm", "Info"]);
  const catalogKeys = [...new Set([...keys(rootThen), ...keys(rootNow)])].filter((key) => !apart.has(key));
  const catalogNotes = new Set<string>();
  for (const key of catalogKeys) {
    const [was, is] = [rootThen.get(key), rootNow.get(key)];
    explain(is);
    if (was.toString(true) !== is.toString(true) || (is.isIndirect() && differing.has(is.asIndirect()))) catalogNotes.add(CATALOG_WORDS[key] ?? "the catalog's /" + key);
  }
  const [infoThen, infoNow] = [then.getTrailer().get("Info"), now.getTrailer().get("Info")];
  explain(infoThen);
  explain(infoNow);
  // Every program that saves a file says so here.
  const routine = new Set(["ModDate", "Producer"]);
  if ([...new Set([...keys(infoThen), ...keys(infoNow)])].some((key) => !routine.has(key) && infoThen.get(key).toString(true) !== infoNow.get(key).toString(true))) {
    catalogNotes.add("document properties (title, author and the like)");
  }

  // Whatever else was written again: find what uses it.
  const open = new Set([...differing].filter((n) => !explained.has(n) && !["XRef", "ObjStm"].includes(text(kindOf(n).get("Type")) ?? "")));
  if (open.size) {
    // Pages are entered from themselves only.
    const visited = new Set<number>(after);
    const walk = (start: Obj[], hit: () => void) => {
      const todo = [...start];
      while (todo.length && open.size) {
        const o = todo.pop()!;
        if (o.isIndirect()) {
          const n = o.asIndirect();
          if (visited.has(n)) continue;
          visited.add(n);
          if (open.delete(n)) hit();
        }
        if (o.isArray()) todo.push(...items(o));
        else if (o.isDictionary()) {
          o.forEach((value, key) => {
            if (key !== "Parent" && key !== "P") todo.push(value);
          });
        }
      }
    };
    for (let i = 0; i < after.length && open.size; i++) {
      const page = now.findPage(i);
      walk(keys(page).filter((key) => !PAGE_ASIDE.has(key)).map((key) => page.get(key)), () => touch("what is drawn on", i));
    }
    // How fields look goes with filling them in.
    walk([rootNow.get("AcroForm")], () => {});
    for (let i = 0; i < after.length && open.size; i++) {
      for (const annotation of items(now.findPage(i).get("Annots"))) {
        if (annotation.isDictionary() && counts(annotation)) walk([annotation], () => comments.add(annotation.isIndirect() ? String(annotation.asIndirect()) : annotation.toString(true)));
      }
    }
    for (const key of catalogKeys) walk([rootNow.get(key)], () => catalogNotes.add(CATALOG_WORDS[key] ?? "the catalog's /" + key));
    walk([infoNow], () => catalogNotes.add("document properties (title, author and the like)"));
    // What is left is used by nothing in the document as it is now.
  }

  if (comments.size) changes.push({ kind: "comments", count: comments.size });
  for (const [what, indexes] of touched) pageNotes.push(what + " " + numbersList([...indexes].sort((a, b) => a - b)) + " was changed");
  if (pageNotes.length) changes.push({ kind: "pages", detail: pageNotes.join("; ") });
  for (const detail of [...other, ...catalogNotes]) changes.push({ kind: "other", detail });
  return changes;
}

/**
 * Whether what was done after a signature is what it permits. An ordinary
 * signature permits later signatures, filling in the form and comments (as
 * Acrobat does: the signature stays valid, with a note of what was done); a
 * certifying one permits what its level says, and with "no changes" not
 * even another signature. Changed pages are never permitted, nor are
 * changes elsewhere in the document, but for its properties and the
 * validation information a later timestamp brings.
 */
export function allowed(info: SignatureInfo): { ok: boolean; why: string } {
  if (!info.changesAfter.length) {
    return { ok: true, why: info.coversWholeFile ? "The signature covers the whole file: nothing was changed after it." : "Nothing in the document was changed after this signature." };
  }
  const level = info.certify;
  const permits = {
    signature: level !== "no-changes",
    form: level !== "no-changes",
    comments: level === null || level === "form-filling-and-comments",
  };
  const fine: string[] = [];
  const wrong: string[] = [];
  for (const change of info.changesAfter) {
    if (change.kind === "pages") wrong.push("pages were changed (" + change.detail + ")");
    else if (change.kind === "other") (HARMLESS.some((start) => change.detail.startsWith(start)) ? fine : wrong).push(change.detail);
    else {
      const words =
        change.kind === "signature"
          ? "the document was signed again (" + change.fieldName + ")"
          : change.kind === "form"
            ? "form fields were filled in (" + change.fields.join(", ") + ")"
            : change.count === 1 ? "1 comment was added, changed or removed" : change.count + " comments were added, changed or removed";
      (permits[change.kind] ? fine : wrong).push(words);
    }
  }
  const rule =
    level === null
      ? "an ordinary signature permits later signatures, form filling and comments"
      : level === "no-changes"
        ? "this signature certifies the document with no changes allowed"
        : level === "form-filling"
          ? "this signature certifies the document and permits only form filling and signing"
          : "this signature certifies the document and permits only form filling, signing and comments";
  if (wrong.length) return { ok: false, why: "Not permitted after this signature: " + wrong.join("; ") + ". (" + rule[0].toUpperCase() + rule.slice(1) + ".)" };
  return { ok: true, why: "After this signature, " + fine.join("; ") + ". That is permitted: " + rule + "." };
}
