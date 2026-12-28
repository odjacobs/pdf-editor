/// Headers and footers, watermarks, backgrounds and Bates numbering: things
/// added to every page that can be found again, changed and taken off.
///
/// Each addition to a page is a Form XObject drawn from a content stream of its
/// own, inside a marked-content section saying it is a pagination artifact
/// (ISO 32000-1, 14.8.2.2). The page's own content streams are never rewritten:
/// they are kept by reference, and wrapped in q … Q streams when something is
/// drawn after them. What was asked for is kept in the catalog's /PieceInfo.
///
/// The functions change the open document directly; making a change one undo
/// step is the caller's business. They check everything before changing
/// anything.
import type * as MuPDF from "mupdf";
import type { Background, HeaderFooter, PageRange, Slot, Stamped, StampFont, Watermark } from "./organize-types";
import type { Rgb } from "./types";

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

/** The key of this app's data: in the catalog's /PieceInfo and in that of each form it makes. */
export const APP = "PdfEditor";
/** On each content stream and form made here: which kind of thing it is. */
const MARK = "PdfEditorStamp";
/** On a stamped page: what /Contents and /Resources were before. */
const SAVED = "PdfEditorOriginal";

/** What is drawn, in the words of the artifact's /Subtype. */
type Kind = "Background" | "Watermark" | "Header" | "Footer";
/** The order things are drawn in; those drawn before the page's content are negative. */
const rank = (kind: string, behind: boolean) =>
  kind === "Background" ? -2 : kind === "Watermark" ? (behind ? -1 : 1) : kind === "Header" ? 2 : 3;

// ---- Pure helpers ----------------------------------------------------------

/** The zero-based pages a range covers in a document of `pageCount` pages. Odd and even go by page number: page 1 is odd. */
export function pagesOf(range: PageRange, pageCount: number): number[] {
  const pages: number[] = [];
  for (let i = Math.max(0, range.from); i <= Math.min(range.to, pageCount - 1); i++) {
    if (range.subset === "all" || (i % 2 === 0) === (range.subset === "odd")) pages.push(i);
  }
  return pages;
}

/** A slot's text with its `<<…>>` tokens replaced. Unknown tokens stay; a missing Bates number leaves nothing. */
export function expandSlot(
  text: string,
  values: { n: number; N: number; date: string; file: string; bates?: string },
): string {
  // One pass, so that a file name containing "<<n>>" is not expanded again.
  return text.replace(/<<(n|N|date|file|bates)>>/g, (_, key: keyof typeof values) => String(values[key] ?? ""));
}

/** The Bates number of the page `index` places (from 0) after the first one numbered. */
export function batesNumber(bates: NonNullable<HeaderFooter["bates"]>, index: number): string {
  return bates.prefix + String(bates.start + index).padStart(bates.digits, "0") + bates.suffix;
}

// ---- Checking what was asked for -------------------------------------------

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const within = (n: unknown, low: number, high: number) => typeof n === "number" && n >= low && n <= high;

function checkRange(range: PageRange, count: number): number[] {
  need(
    Number.isInteger(range.from) && Number.isInteger(range.to) && range.from >= 0 && range.from <= range.to && range.to < count,
    `The page range must be in pages 1 to ${count}.`,
  );
  need(["all", "odd", "even"].includes(range.subset), "Select all pages, odd pages or even pages.");
  const pages = pagesOf(range, count);
  need(pages.length > 0, `That range has no ${range.subset} pages.`);
  return pages;
}

function checkColor(color: Rgb) {
  need(color.length === 3 && color.every((c) => within(c, 0, 1)), "Color values must be from 0 to 1.");
}

const checkSize = (size: number) => need(within(size, 1, 1000), "The text size must be from 1 to 1000 points.");
const checkOpacity = (opacity: number) => need(within(opacity, 0, 1), "Opacity must be from 0 to 1.");
const checkScale = (scale: number) => need(scale > 0 && scale <= 10, "The scale must be more than 0 and not more than 10 page widths.");

// ---- Text ------------------------------------------------------------------

const BASE_FONT: Record<StampFont, string> = { sans: "Helvetica", serif: "Times-Roman", mono: "Courier" };

/** The characters WinAnsiEncoding puts at codes 0x80 to 0x9F; 0 marks an unused code. */
const WIN_ANSI_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

interface Line {
  /** The text as a PDF hex string of WinAnsi codes. */
  hex: string;
  /** Width in ems. */
  width: number;
}

interface Typeface {
  name: string;
  /** How far glyphs reach above and below the baseline, in ems. */
  ascent: number;
  descent: number;
  /** Throws, naming the character, when the standard fonts cannot write one. */
  line(text: string): Line;
}

function typeface(font: StampFont): Typeface {
  need(Object.hasOwn(BASE_FONT, font), "Select a sans, serif or mono font.");
  const name = BASE_FONT[font];
  const metrics = new mupdf.Font(name);
  // From the fonts' AFM files.
  const [ascent, descent] = font === "sans" ? [0.718, 0.207] : font === "serif" ? [0.683, 0.217] : [0.629, 0.157];
  return {
    name,
    ascent,
    descent,
    line(text) {
      let hex = "";
      let width = 0;
      for (const ch of text) {
        const uni = ch.codePointAt(0)!;
        let code = (uni >= 0x20 && uni <= 0x7e) || (uni >= 0xa0 && uni <= 0xff) ? uni : 0;
        const high = WIN_ANSI_HIGH.indexOf(uni);
        if (!code && uni && high >= 0) code = 0x80 + high;
        need(
          code !== 0,
          `The standard fonts cannot write the character "${ch}" (U+${uni.toString(16).toUpperCase().padStart(4, "0")}).`,
        );
        hex += code.toString(16).padStart(2, "0");
        width += metrics.advanceGlyph(metrics.encodeCharacter(uni));
      }
      return { hex: `<${hex}>`, width };
    },
  };
}

const linesOf = (text: string) => text.split(/\r\n|\r|\n/);

/** A number as written in a content stream. */
const num = (n: number) => String(Math.round(n * 10000) / 10000);

// ---- Pages -----------------------------------------------------------------

/** A page as the reader sees it. */
export interface View {
  width: number;
  height: number;
  /** Takes points measured from the visible page's bottom-left, y up, to the page's own coordinates. */
  matrix: number[];
}

/** Read from the page's entries, as the engine does for page sizes: loading every page would be far too slow. */
export function viewOf(page: Obj): View {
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
  const matrix = [
    [s, 0, 0, s, x0, y0],
    [0, s, -s, 0, x1, y0],
    [-s, 0, 0, -s, x1, y1],
    [0, -s, s, 0, x0, y1],
  ][turn];
  return turn % 2 ? { width: h, height: w, matrix } : { width: w, height: h, matrix };
}

// ---- Content streams -------------------------------------------------------

export interface Token {
  text: string;
  start: number;
  end: number;
}

/**
 * The words of a content stream: operators, names, numbers and brackets.
 * Strings, comments and the data of inline images are stepped over, so that
 * what is inside them is never taken for an operator.
 */
export function tokens(source: string): Token[] {
  const found: Token[] = [];
  const word = /[^\0\t\n\f\r ()<>[\]{}/%]*/y;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const start = i;
    if (/[\0\t\n\f\r ]/.test(ch)) i++;
    else if (ch === "%") while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
    else if (ch === "(") {
      let depth = 0;
      do {
        if (source[i] === "\\") i++;
        else if (source[i] === "(") depth++;
        else if (source[i] === ")") depth--;
        i++;
      } while (depth > 0 && i < source.length);
    } else if (source.startsWith("<<", i) || source.startsWith(">>", i)) {
      found.push({ text: source.slice(i, i + 2), start, end: (i += 2) });
    } else if (ch === "<") {
      const close = source.indexOf(">", i);
      i = close < 0 ? source.length : close + 1;
    } else if ("[]{}>)".includes(ch)) i++;
    else {
      word.lastIndex = ch === "/" ? i + 1 : i;
      word.exec(source);
      i = Math.max(word.lastIndex, i + 1);
      const text = source.slice(start, i);
      found.push({ text, start, end: i });
      if (text === "ID") {
        const end = /[\0\t\n\f\r ]EI(?![^\0\t\n\f\r ()<>[\]{}/%])/g;
        end.lastIndex = i;
        i = end.exec(source) ? end.lastIndex - 2 : source.length;
      }
    }
  }
  return found;
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

export const readContent = (stream: Obj) => latin1(stream.readStream().asUint8Array());

/** What must go before and after some content so that nothing it leaves open reaches what follows. */
export function isolation(streams: Obj[]): { open: string; close: string } {
  let depth = 0;
  let lowest = 0;
  let marked = 0;
  let inText = false;
  for (const { text } of tokens(streams.map(readContent).join("\n"))) {
    if (text === "q") depth++;
    else if (text === "Q") lowest = Math.min(lowest, --depth);
    else if (text === "BT") inText = true;
    else if (text === "ET") inText = false;
    else if (text === "BMC" || text === "BDC") marked++;
    else if (text === "EMC") marked = Math.max(0, marked - 1);
  }
  // One q of our own, and one for every Q the content has too many of.
  const open = 1 - lowest;
  return {
    open: "q\n".repeat(open),
    close: "\n" + (inText ? "ET\n" : "") + "EMC\n".repeat(marked) + "Q\n".repeat(open + depth),
  };
}

/**
 * Take the drawing of the forms `names` out of content that has had our
 * streams merged into it (MuPDF rewrites a page's content when text is
 * removed from it): the whole marked section around each, or failing that the
 * `Do` alone. Returns null when the content draws none of them.
 */
function cutDrawing(source: string, names: Set<string>): string | null {
  const list = tokens(source);
  const cuts: [number, number][] = [];
  const open: { start: number; artifact: boolean }[] = [];
  const draws: { from: number; to: number; inSection: boolean }[] = [];
  let artifactAt = -1;
  for (let i = 0; i < list.length; i++) {
    const { text, start, end } = list[i];
    if (text === "/Artifact") artifactAt = start;
    else if (text === "BMC" || text === "BDC") {
      open.push({ start: artifactAt, artifact: artifactAt >= 0 });
      artifactAt = -1;
    } else if (text === "EMC") {
      const section = open.pop();
      if (section?.artifact && draws.some((d) => d.inSection && d.from >= section.start)) {
        cuts.push([section.start, end]);
        for (const d of draws) if (d.from >= section.start) d.inSection = false;
        while (draws.length && draws[draws.length - 1].from >= section.start) draws.pop();
      }
    } else if (text === "Do" && i > 0 && names.has(list[i - 1].text.slice(1))) {
      draws.push({ from: list[i - 1].start, to: end, inSection: true });
    }
  }
  for (const d of draws) cuts.push([d.from, d.to]);
  if (!cuts.length) return null;
  cuts.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [from, to] of cuts) {
    out += source.slice(at, from);
    at = Math.max(at, to);
  }
  return out + source.slice(at);
}

const bytesOf = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

// ---- Objects ---------------------------------------------------------------

function items(value: Obj): Obj[] {
  if (value.isArray()) return Array.from({ length: value.length }, (_, i) => value.get(i));
  return value.isNull() ? [] : [value];
}

function copyDict(d: Doc, from: Obj): Obj {
  const copy = d.newDictionary();
  if (from.isDictionary()) from.forEach((value, key) => copy.put(key, value));
  return copy;
}

/** Whether two values say the same: the same object, or direct values alike key by key. */
function same(a: Obj, b: Obj): boolean {
  if (a.isIndirect() || b.isIndirect()) return a.isIndirect() && b.isIndirect() && a.asIndirect() === b.asIndirect();
  if (a.isDictionary() && b.isDictionary()) {
    let keys = 0;
    let alike = true;
    a.forEach((value, key) => {
      keys++;
      alike &&= same(value, b.get(key));
    });
    b.forEach(() => keys--);
    return alike && keys === 0;
  }
  return a.toString() === b.toString();
}

const markOf = (value: Obj): string => {
  const mark = value.isStream() ? value.get(MARK) : null;
  return mark?.isName() ? mark.asName() : "";
};

function pdfDate(date: Date): string {
  return "D:" + date.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
}

// ---- Putting things on pages and taking them off ---------------------------

/** One thing to draw on a page. */
interface Piece {
  kind: Kind;
  behind: boolean;
  /** The form's content, in points from the visible page's bottom-left, and what it uses. */
  content: string;
  resources: () => Obj;
}

/**
 * Makes the objects for one call, sharing every one that can be: a form for
 * each distinct drawing at each page size, and a stream for each distinct way
 * of drawing one.
 */
function maker(d: Doc) {
  const forms = new Map<string, { ref: Obj; name: string }>();
  const streams = new Map<string, Obj>();
  const date = pdfDate(new Date());

  function stream(content: string, mark: string, behind = false): Obj {
    const key = `${mark} ${behind} ${content}`;
    let ref = streams.get(key);
    if (!ref) {
      const dict = d.newDictionary();
      dict.put(MARK, d.newName(mark));
      if (behind) dict.put("PdfEditorBehind", true);
      streams.set(key, (ref = d.addStream(content, dict)));
    }
    return ref;
  }

  function form(piece: Piece, view: View) {
    const size = `${num(view.width)} ${num(view.height)}`;
    const key = `${piece.kind} ${size} ${piece.content}`;
    let made = forms.get(key);
    if (!made) {
      const dict = d.newDictionary();
      dict.put("Type", d.newName("XObject"));
      dict.put("Subtype", d.newName("Form"));
      dict.put("BBox", [0, 0, view.width, view.height]);
      dict.put("Resources", piece.resources());
      dict.put("LastModified", d.newString(date));
      const info = d.newDictionary();
      // ADBE_CompoundType is the entry Acrobat looks for; the other is ours.
      for (const owner of ["ADBE_CompoundType", APP]) {
        const entry = d.newDictionary();
        entry.put("LastModified", d.newString(date));
        entry.put("Private", d.newName(piece.kind));
        info.put(owner, entry);
      }
      dict.put("PieceInfo", info);
      dict.put(MARK, d.newName(piece.kind));
      const ref = d.addStream(piece.content, dict);
      forms.set(key, (made = { ref, name: `PE${ref.asIndirect()}` }));
    }
    return made;
  }

  return { stream, form };
}

/**
 * Make one page carry exactly what it did, less everything of the kinds in
 * `remove`, plus `add`.
 */
function restamp(d: Doc, page: Obj, make: ReturnType<typeof maker>, remove: Kind[], view: View, add: Piece[]) {
  const saved = page.get(SAVED);
  if (saved.isNull() && !add.length) return;

  const current = items(page.get("Contents"));
  const stamps: Obj[] = [];
  let own: Obj[] = [];
  for (const stream of current) {
    const mark = markOf(stream);
    if (!mark) own.push(stream);
    else if (mark !== "Wrap" && !remove.includes(mark as Kind)) stamps.push(stream);
  }

  // The values to go back to, remembered the first time a page is stamped.
  const original = (key: string) => (saved.isNull() ? page.get(key) : saved.get(key).get(0));
  const originals = { Contents: original("Contents"), Resources: original("Resources") };

  const inherited = page.getInheritable("Resources");
  const resources = copyDict(d, inherited);
  const xobjects = copyDict(d, resources.get("XObject"));
  const gone = new Set<string>();
  xobjects.forEach((value, key) => {
    if (remove.includes(markOf(value) as Kind)) gone.add(String(key));
  });
  for (const name of gone) xobjects.delete(name);
  if (gone.size) {
    own = own.map((stream) => {
      const cut = cutDrawing(readContent(stream), gone);
      return cut === null ? stream : d.addStream(bytesOf(cut), {});
    });
  }

  for (const piece of add) {
    const { ref, name: wanted } = make.form(piece, view);
    // A full save renumbers objects, so an older entry may already have this name.
    let name = wanted;
    while (!xobjects.get(name).isNull() && !same(xobjects.get(name), ref)) name += "x";
    xobjects.put(name, ref);
    stamps.push(
      make.stream(
        `/Artifact <</Type /Pagination /Subtype /${piece.kind}>> BDC\nq ${view.matrix.map(num).join(" ")} cm /${name} Do Q\nEMC\n`,
        piece.kind,
        piece.behind,
      ),
    );
  }

  let empty = true;
  xobjects.forEach(() => (empty = false));
  if (empty) resources.delete("XObject");
  else resources.put("XObject", xobjects);

  const order = (stream: Obj) => rank(markOf(stream), !stream.get("PdfEditorBehind").isNull());
  stamps.sort((a, b) => order(a) - order(b));
  const before = stamps.filter((s) => order(s) < 0);
  const after = stamps.filter((s) => order(s) > 0);

  // After the content has been rewritten, things of ours can be drawn from
  // inside it, with no stream of their own.
  let inline = false;
  xobjects.forEach((value) => (inline ||= markOf(value) !== ""));
  if (stamps.length || inline) {
    const wrap = after.length && own.length ? isolation(own) : null;
    const contents = d.newArray();
    for (const stream of before) contents.push(stream);
    if (wrap) contents.push(make.stream(wrap.open, "Wrap"));
    for (const stream of own) contents.push(stream);
    if (wrap) contents.push(make.stream(wrap.close, "Wrap"));
    for (const stream of after) contents.push(stream);
    page.put("Contents", contents);
    page.put("Resources", resources);
    if (saved.isNull()) {
      const record = d.newDictionary();
      for (const [key, value] of Object.entries(originals)) {
        const held = d.newArray();
        if (!value.isNull()) held.push(value);
        record.put(key, held);
      }
      page.put(SAVED, record);
    }
    return;
  }

  // Nothing of ours is left: put back the very values the page had, unless
  // something else has changed them since.
  const was = items(originals.Contents);
  const unchanged = was.length === own.length && was.every((s, i) => same(s, own[i]));
  if (unchanged ? originals.Contents.isNull() : own.length === 0) page.delete("Contents");
  else if (unchanged) page.put("Contents", originals.Contents);
  else page.put("Contents", own);

  page.delete("Resources");
  const effective = originals.Resources.isNull() ? page.getInheritable("Resources") : originals.Resources;
  const restored = effective.isDictionary() && same(effective.resolve(), resources);
  let nothing = true;
  resources.forEach(() => (nothing = false));
  if (restored || (effective.isNull() && nothing)) {
    if (!originals.Resources.isNull()) page.put("Resources", originals.Resources);
  } else page.put("Resources", resources);
  page.delete(SAVED);
}

// ---- What is stored --------------------------------------------------------

type Name = keyof Stamped;

const KINDS: Record<Name, Kind[]> = {
  headerFooter: ["Header", "Footer"],
  watermark: ["Watermark"],
  background: ["Background"],
};
const STORED: Record<Name, string> = { headerFooter: "HeaderFooter", watermark: "Watermark", background: "Background" };

const appData = (d: Doc) => d.getTrailer().get("Root", "PieceInfo", APP, "Private");

/** Keep, or with null forget, what was asked for. A picture is kept by reference to the one on the pages. */
function remember(d: Doc, name: Name, spec: object | null, picture?: Obj) {
  const root = d.getTrailer().get("Root");
  let info = root.get("PieceInfo");
  if (!spec && appData(d).isNull()) return;
  if (!info.isDictionary()) {
    root.put("PieceInfo", d.newDictionary());
    info = root.get("PieceInfo");
  }
  const data = copyDict(d, appData(d));
  data.delete(STORED[name]);
  data.delete(STORED[name] + "Image");
  if (spec) {
    data.put(STORED[name], d.newString(JSON.stringify(spec)));
    if (picture) data.put(STORED[name] + "Image", picture);
  }
  let any = false;
  data.forEach(() => (any = true));
  if (any) {
    const entry = d.newDictionary();
    entry.put("LastModified", d.newString(pdfDate(new Date())));
    entry.put("Private", data);
    info.put(APP, entry);
  } else {
    info.delete(APP);
    let others = false;
    info.forEach(() => (others = true));
    if (!others) root.delete("PieceInfo");
  }
}

/** Replace everything of one name, on whatever pages it is, with what `plan` gives for each page it lists. */
function apply(d: Doc, name: Name, plan: Map<number, (view: View) => Piece[]>) {
  const make = maker(d);
  const count = d.countPages();
  for (let i = 0; i < count; i++) {
    const page = d.findPage(i);
    const view = viewOf(page);
    restamp(d, page, make, KINDS[name], view, plan.get(i)?.(view) ?? []);
  }
}

// ---- Pictures --------------------------------------------------------------

interface Picture {
  ref: () => Obj;
  /** Its own size in points, from the resolution it states. */
  width: number;
  height: number;
}

function picture(d: Doc, bytes: Uint8Array): Picture {
  const png = [0x89, 0x50, 0x4e, 0x47].every((b, i) => bytes[i] === b);
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  need(png || jpeg, "The image must be a PNG or JPEG file.");
  let image: MuPDF.Image;
  try {
    image = new mupdf.Image(bytes);
    // Decoding now finds damage before anything is changed.
    image.toPixmap().destroy();
  } catch {
    throw new Error("The program cannot read the image. It is possibly damaged.");
  }
  let ref: Obj | null = null;
  return {
    ref: () => (ref ??= d.addImage(image)),
    width: (image.getWidth() * 72) / (image.getXResolution() || 96),
    height: (image.getHeight() * 72) / (image.getYResolution() || 96),
  };
}

/**
 * The bytes of a picture already in the document. A JPEG comes back as it was
 * given; anything else is written out again as a PNG with its transparency.
 */
function pictureBytes(d: Doc, ref: Obj): Uint8Array {
  const filter = items(ref.get("Filter"));
  const mask = ref.get("SMask");
  if (mask.isNull() && filter.length === 1 && filter[0].asName() === "DCTDecode") {
    return ref.readRawStream().asUint8Array().slice();
  }
  let pixels = d.loadImage(ref).toPixmap();
  const space = pixels.getColorSpace();
  if (space && !space.isGray() && !space.isRGB()) pixels = pixels.convertToColorSpace(mupdf.ColorSpace.DeviceRGB);
  if (mask.isNull()) return pixels.asPNG().slice();
  const alpha = d.loadImage(mask).toPixmap();
  const [width, height] = [pixels.getWidth(), pixels.getHeight()];
  const n = pixels.getNumberOfComponents() - (pixels.getAlpha() ? 1 : 0);
  const joined = new mupdf.Pixmap(pixels.getColorSpace()!, [0, 0, width, height], true);
  const from = pixels.getPixels();
  const to = joined.getPixels();
  const cover = alpha.getPixels();
  const fromStride = pixels.getStride();
  const toStride = joined.getStride();
  const step = pixels.getNumberOfComponents();
  // Read once: each of these is a call into MuPDF, too slow to make for every dot.
  const [maskWidth, maskHeight, maskStride, maskStep] = [alpha.getWidth(), alpha.getHeight(), alpha.getStride(), alpha.getNumberOfComponents()];
  for (let y = 0; y < height; y++) {
    const at = Math.floor((y * maskHeight) / height) * maskStride;
    for (let x = 0; x < width; x++) {
      const a = cover[at + Math.floor((x * maskWidth) / width) * maskStep];
      const source = y * fromStride + x * step;
      const target = y * toStride + x * (n + 1);
      // MuPDF's pixmaps hold colour already multiplied by alpha.
      for (let c = 0; c < n; c++) to[target + c] = Math.round((from[source + c] * a) / 255);
      to[target + n] = a;
    }
  }
  return joined.asPNG().slice();
}

/** The graphics state for an opacity, as the start of a form's content and the resource it needs. */
function faded(d: Doc, resources: Obj, opacity: number): string {
  if (opacity >= 1) return "";
  resources.put("ExtGState", { GS: { Type: d.newName("ExtGState"), ca: d.newReal(opacity), CA: d.newReal(opacity) } });
  return "/GS gs\n";
}

// ---- The three things ------------------------------------------------------

/** The font object for a typeface, made when first used and then shared. */
function fontMaker(d: Doc) {
  const made = new Map<string, Obj>();
  return (name: string): Obj => {
    let ref = made.get(name);
    if (!ref) {
      ref = d.addObject({
        Type: d.newName("Font"),
        Subtype: d.newName("Type1"),
        BaseFont: d.newName(name),
        Encoding: d.newName("WinAnsiEncoding"),
      });
      made.set(name, ref);
    }
    return ref;
  };
}

const textAt = (matrix: number[], size: number, line: Line) =>
  `BT /F ${num(size)} Tf ${matrix.map(num).join(" ")} Tm ${line.hex} Tj ET\n`;
const fill = (color: Rgb) => `${color.map(num).join(" ")} rg\n`;

/**
 * Put a header and footer on the pages of `spec.range`, in place of any put
 * there before; null takes them off. The header's text hangs from the top
 * margin and the footer's stands on the bottom one; the centre slot is centred
 * between the side margins. `<<N>>` is the number of pages in the document;
 * `<<n>>` counts pages from the start of the range and Bates numbers count the
 * pages actually stamped.
 */
export function setHeaderFooter(doc: Doc, spec: HeaderFooter | null): void {
  if (!spec) {
    apply(doc, "headerFooter", new Map());
    remember(doc, "headerFooter", null);
    return;
  }
  const count = doc.countPages();
  const pages = checkRange(spec.range, count);
  const face = typeface(spec.font);
  checkSize(spec.size);
  checkColor(spec.color);
  const { left, top, right, bottom } = spec.margins;
  need([left, top, right, bottom].every((m) => within(m, 0, 14400)), "Margins must be 0 or more.");
  need(Number.isSafeInteger(spec.startNumber) && spec.startNumber >= 0, "The first page number must be a whole number, 0 or more.");
  const slots = Object.entries(spec.slots).filter((entry): entry is [Slot, string] => !!entry[1]);
  need(slots.length > 0, "Type text for the header or footer.");
  const bates = spec.bates;
  if (bates) {
    need(Number.isSafeInteger(bates.start) && bates.start >= 0, "The first Bates number must be a whole number, 0 or more.");
    need(Number.isInteger(bates.digits) && within(bates.digits, 0, 15), "A Bates number can have 15 digits at most.");
  }
  need(!!bates || !slots.some(([, text]) => text.includes("<<bates>>")), "Set the Bates numbering before you use <<bates>>.");

  const font = fontMaker(doc);
  const resources = () => {
    const made = doc.newDictionary();
    made.put("Font", { F: font(face.name) });
    return made;
  };

  // Every line of every page is worked out first, so that a character that
  // cannot be written is found before anything changes.
  const plan = new Map<number, (view: View) => Piece[]>();
  pages.forEach((index, k) => {
    const values = {
      n: spec.startNumber + index - spec.range.from,
      N: count,
      date: spec.dateText,
      file: spec.fileName,
      bates: bates && batesNumber(bates, k),
    };
    const written = slots.map(([slot, text]) => ({
      header: slot.startsWith("header"),
      align: slot.endsWith("Left") ? 0 : slot.endsWith("Center") ? 0.5 : 1,
      lines: linesOf(expandSlot(text, values)).map((line) => face.line(line)),
    }));
    plan.set(index, (view) =>
      (["Header", "Footer"] as const).flatMap((kind) => {
        const own = written.filter((w) => w.header === (kind === "Header"));
        if (!own.length) return [];
        let content = fill(spec.color);
        for (const { align, lines } of own) {
          lines.forEach((line, row) => {
            const x = left + align * (view.width - left - right - line.width * spec.size);
            const y =
              kind === "Header"
                ? view.height - top - (face.ascent + row * 1.2) * spec.size
                : bottom + (face.descent + (lines.length - 1 - row) * 1.2) * spec.size;
            content += textAt([1, 0, 0, 1, x, y], spec.size, line);
          });
        }
        return [{ kind, behind: false, content, resources }];
      }),
    );
  });

  apply(doc, "headerFooter", plan);
  remember(doc, "headerFooter", spec);
}

/**
 * Put a watermark on the pages of `spec.range`, in place of any put there
 * before; null takes it off. Its middle goes to the named place (the page's
 * centre, or a quarter of the way in from an edge), moved by `dx` to the right and `dy` down. A
 * picture with no scale keeps the size its resolution gives it.
 */
export function setWatermark(doc: Doc, spec: Watermark | null): void {
  if (!spec) {
    apply(doc, "watermark", new Map());
    remember(doc, "watermark", null);
    return;
  }
  const pages = checkRange(spec.range, doc.countPages());
  checkOpacity(spec.opacity);
  need(Number.isFinite(spec.rotation), "The rotation must be a number of degrees.");
  if (spec.scale !== null) checkScale(spec.scale);
  const { position } = spec;
  need(
    ["left", "center", "right"].includes(position.x) && ["top", "center", "bottom"].includes(position.y),
    "Select a position for the watermark on the page.",
  );
  need(Number.isFinite(position.dx) && Number.isFinite(position.dy), "The offsets must be numbers.");

  const turn = (spec.rotation * Math.PI) / 180;
  const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
  /** The matrix that turns about the middle of the watermark and puts that where it goes on the page. */
  const placed = (view: View) => {
    // A quarter of the way in from the named edge, so that it is on the page and not half off it.
    const x = { left: view.width / 4, center: view.width / 2, right: (view.width * 3) / 4 }[position.x] + position.dx;
    const y = { top: (view.height * 3) / 4, center: view.height / 2, bottom: view.height / 4 }[position.y] - position.dy;
    return [cos, sin, -sin, cos, x, y];
  };

  let draw: (view: View) => Omit<Piece, "kind" | "behind">;
  let image: Picture | null = null;
  if ("image" in spec.content) {
    image = picture(doc, spec.content.image);
    const shown = image;
    draw = (view) => {
      const width = spec.scale === null ? shown.width : spec.scale * view.width;
      const height = (width * shown.height) / shown.width;
      const resources = doc.newDictionary();
      const state = faded(doc, resources, spec.opacity);
      return {
        content:
          `${state}${placed(view).map(num).join(" ")} cm\n` +
          `${num(width)} 0 0 ${num(height)} ${num(-width / 2)} ${num(-height / 2)} cm /Im Do\n`,
        resources: () => {
          resources.put("XObject", { Im: shown.ref() });
          return resources;
        },
      };
    };
  } else {
    const { text, size, color } = spec.content;
    const face = typeface(spec.content.font);
    checkSize(size);
    checkColor(color);
    need(text.trim() !== "", "Type text for the watermark.");
    const lines = linesOf(text).map((line) => face.line(line));
    const widest = Math.max(...lines.map((line) => line.width));
    const font = fontMaker(doc);
    draw = (view) => {
      const used = spec.scale === null ? size : (spec.scale * view.width) / widest;
      // The block runs from the first line's ascent to the last line's descent.
      const height = (face.ascent + face.descent + (lines.length - 1) * 1.2) * used;
      const resources = doc.newDictionary();
      let content = faded(doc, resources, spec.opacity) + fill(color) + `${placed(view).map(num).join(" ")} cm\n`;
      lines.forEach((line, row) => {
        const y = height / 2 - (face.ascent + row * 1.2) * used;
        content += textAt([1, 0, 0, 1, (-line.width * used) / 2, y], used, line);
      });
      return {
        content,
        resources: () => {
          resources.put("Font", { F: font(face.name) });
          return resources;
        },
      };
    };
  }

  const piece = (view: View): Piece[] => [{ kind: "Watermark", behind: spec.behind, ...draw(view) }];
  apply(doc, "watermark", new Map(pages.map((i) => [i, piece])));
  const stored = image ? { ...spec, content: {} } : spec;
  remember(doc, "watermark", stored, image?.ref());
}

/**
 * Put a colour or a picture behind everything on the pages of `spec.range`,
 * in place of any put there before; null takes it off. A picture is centred.
 */
export function setBackground(doc: Doc, spec: Background | null): void {
  if (!spec) {
    apply(doc, "background", new Map());
    remember(doc, "background", null);
    return;
  }
  const pages = checkRange(spec.range, doc.countPages());
  checkOpacity(spec.opacity);
  let image: Picture | null = null;
  if ("image" in spec.content) {
    checkScale(spec.scale);
    image = picture(doc, spec.content.image);
  } else {
    checkColor(spec.content.color);
    need(Number.isFinite(spec.scale), "The scale must be a number.");
  }

  const piece = (view: View): Piece[] => {
    const resources = doc.newDictionary();
    let content = faded(doc, resources, spec.opacity);
    if ("color" in spec.content) {
      content += `${fill(spec.content.color)}0 0 ${num(view.width)} ${num(view.height)} re f\n`;
    } else {
      const width = spec.scale * view.width;
      const height = (width * image!.height) / image!.width;
      content += `${num(width)} 0 0 ${num(height)} ${num((view.width - width) / 2)} ${num((view.height - height) / 2)} cm /Im Do\n`;
    }
    const complete = () => {
      if (image) resources.put("XObject", { Im: image.ref() });
      return resources;
    };
    return [{ kind: "Background", behind: true, content, resources: complete }];
  };
  apply(doc, "background", new Map(pages.map((i) => [i, piece])));
  const stored = image ? { ...spec, content: {} } : spec;
  remember(doc, "background", stored, image?.ref());
}

/** Whether any page still draws something of these kinds: pages can be deleted, and content flattened or replaced. */
function onSomePage(d: Doc, kinds: Kind[]): boolean {
  const count = d.countPages();
  for (let i = 0; i < count; i++) {
    const page = d.findPage(i);
    if (page.get(SAVED).isNull()) continue;
    let found = false;
    const xobjects = page.getInheritable("Resources").get("XObject");
    if (xobjects.isDictionary()) xobjects.forEach((value) => (found ||= kinds.includes(markOf(value) as Kind)));
    if (found) return true;
  }
  return false;
}

/** What this app has put on the pages, as it was asked for. Pictures come back as described for pictureBytes. */
export function stamped(doc: Doc): Stamped {
  const data = appData(doc);
  const read = <T>(name: Name): T | null => {
    if (data.isNull()) return null;
    const stored = data.get(STORED[name]);
    if (!stored.isString() || !onSomePage(doc, KINDS[name])) return null;
    const spec = JSON.parse(stored.asString());
    const image = data.get(STORED[name] + "Image");
    if (!image.isNull()) spec.content = { image: pictureBytes(doc, image) };
    return spec as T;
  };
  return {
    headerFooter: read<HeaderFooter>("headerFooter"),
    watermark: read<Watermark>("watermark"),
    background: read<Background>("background"),
  };
}
