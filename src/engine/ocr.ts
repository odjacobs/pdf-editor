/// The engine's part in reading scanned pages: which pages want reading, a
/// picture of a page for the reader, and putting what was read on the pages
/// as text that cannot be seen but can be found, selected and copied.
///
/// The reading itself is done elsewhere (see src/app/ocr.ts); nothing here
/// knows which reader does it.
///
/// The text is set in a font with no shapes: one empty glyph that every
/// character is drawn with, and a map from each character's code back to the
/// character (ISO 32000-1, 9.10.3). It is a few hundred bytes, serves every
/// language, and is embedded, as the archival standards ask.
import type * as MuPDF from "mupdf";
import type { OcrInput, OcrPage, OcrPlan } from "./convert-types";
import { isolation, viewOf } from "./stamping";
import type { PageArea } from "./collate";

let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const FONT_NAME = "GlyphLessFont";
const RESOURCE = "OcrText";
/** The most pixels a page is drawn with for the reader: a poster at 300 to the inch would otherwise take gigabytes. */
const MOST_PIXELS = 40_000_000;

/** Which of the pages have no text of their own and something to read. */
export function ocrPlan(doc: Doc, pages: number[]): OcrPlan {
  const plan: OcrPlan = { pages: [], withText: [] };
  for (const index of pages) {
    const page = doc.loadPage(index);
    try {
      let letters = 0;
      let pictures = 0;
      const text = page.toStructuredText("preserve-images");
      try {
        text.walk({
          onChar: (c) => {
            if (c.trim()) letters++;
          },
          onImageBlock: () => {
            pictures++;
          },
        });
      } finally {
        text.destroy();
      }
      if (letters) plan.withText.push(index);
      else if (pictures) plan.pages.push(index);
      // A page with neither has nothing to read.
    } finally {
      page.destroy();
    }
  }
  return plan;
}

/** A page drawn in grays for the reader, without its comments and fields. */
export function ocrInput(doc: Doc, index: number, dpi: number): OcrInput {
  if (!(dpi >= 72 && dpi <= 1200)) throw new Error("The resolution must be between 72 and 1200 pixels per inch.");
  return grayPage(doc, index, dpi, MOST_PIXELS);
}

/** A page drawn in grays, without its comments and fields, at `dpi` or at less when that is more than `most` pixels. */
export function grayPage(doc: Doc, index: number, dpi: number, most: number): OcrInput {
  const page = doc.loadPage(index);
  try {
    const bounds = page.getBounds();
    const inches = ((bounds[2] - bounds[0]) / 72) * ((bounds[3] - bounds[1]) / 72);
    const used = Math.max(1, Math.min(dpi, Math.floor(Math.sqrt(most / Math.max(inches, 0.01)))));
    const pixmap = page.toPixmap(mupdf.Matrix.scale(used / 72, used / 72), mupdf.ColorSpace.DeviceGray, false, false);
    try {
      const [width, height, stride] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride()];
      const from = pixmap.getPixels();
      const pixels = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) pixels.set(from.subarray(y * stride, y * stride + width), y * width);
      return { page: index, pixels, width, height, dpi: used };
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

// ---- One area of a page -------------------------------------------------------

/** The most pixels an area is drawn with: an area is small, and a large one is drawn less finely. */
const MOST_AREA_PIXELS = 4_000_000;
/** Points drawn around an area, so that characters on its edge are whole. */
const PAD = 4;

/** The pixels to draw for an area of a page of this size (in points), and the resolution that keeps them within the limit. */
export function areaPixels(width: number, height: number, area: PageArea, dpi: number): { box: [number, number, number, number]; dpi: number } {
  const left = Math.max(0, area[0] * width - PAD);
  const top = Math.max(0, area[1] * height - PAD);
  const right = Math.min(width, area[2] * width + PAD);
  const bottom = Math.min(height, area[3] * height + PAD);
  const inches = (Math.max(right - left, 1) / 72) * (Math.max(bottom - top, 1) / 72);
  const used = Math.min(dpi, Math.floor(Math.sqrt(MOST_AREA_PIXELS / inches)));
  const k = used / 72;
  const x = Math.floor(left * k);
  const y = Math.floor(top * k);
  return { box: [x, y, Math.max(x + 1, Math.ceil(right * k)), Math.max(y + 1, Math.ceil(bottom * k))], dpi: used };
}

/** An area of a page drawn in grays, without its comments and fields. Only the area is drawn. */
export function areaImage(doc: Doc, index: number, area: PageArea, dpi: number): OcrInput {
  if (!(dpi >= 72 && dpi <= 1200)) throw new Error("The resolution must be between 72 and 1200 pixels per inch.");
  const page = doc.loadPage(index);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const { box, dpi: used } = areaPixels(x1 - x0, y1 - y0, area, dpi);
    const scale = used / 72;
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, box, false);
    try {
      pixmap.clear(255);
      const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
      try {
        page.runPageContents(device, [scale, 0, 0, scale, -x0 * scale, -y0 * scale]);
        device.close();
      } finally {
        device.destroy();
      }
      const [width, height, stride] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride()];
      const from = pixmap.getPixels();
      const pixels = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) pixels.set(from.subarray(y * stride, y * stride + width), y * width);
      return { page: index, pixels, width, height, dpi: used };
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

/** The words of the page's own text whose centers are inside the area, in the order of the text. */
export function areaText(doc: Doc, index: number, area: PageArea): string {
  const page = doc.loadPage(index);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const [left, top, right, bottom] = [x0 + area[0] * (x1 - x0), y0 + area[1] * (y1 - y0), x0 + area[2] * (x1 - x0), y0 + area[3] * (y1 - y0)];
    const words: string[] = [];
    let word = "";
    let box = [Infinity, Infinity, -Infinity, -Infinity];
    const take = () => {
      const [x, y] = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
      if (word && x >= left && x <= right && y >= top && y <= bottom) words.push(word);
      word = "";
      box = [Infinity, Infinity, -Infinity, -Infinity];
    };
    const text = page.toStructuredText("preserve-whitespace");
    try {
      text.walk({
        onChar: (c, _origin, _font, _size, quad) => {
          if (!c.trim()) return take();
          word += c;
          for (let i = 0; i < 8; i += 2) {
            box = [Math.min(box[0], quad[i]), Math.min(box[1], quad[i + 1]), Math.max(box[2], quad[i]), Math.max(box[3], quad[i + 1])];
          }
        },
        endLine: take,
      });
    } finally {
      text.destroy();
    }
    return words.join(" ");
  } finally {
    page.destroy();
  }
}

// ---- The font with no shapes -------------------------------------------------

/** A TrueType font of one glyph that draws nothing, half as wide as it is tall. */
export function glyphlessFont(): Uint8Array {
  const u16 = (...values: number[]) => values.flatMap((v) => [(v >> 8) & 255, v & 255]);
  const u32 = (...values: number[]) => values.flatMap((v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
  const tag = (name: string) => [...name].map((c) => c.charCodeAt(0));
  const tables: [string, number[]][] = [
    // One group mapping no character at all: readers of the PDF go by the codes, not by this.
    ["cmap", [...u16(0, 1, 3, 1), ...u32(12), ...u16(4, 24, 0, 2, 2, 0, 0, 0xffff, 0, 0xffff, 1, 0)]],
    ["glyf", [0, 0]],
    [
      "head",
      [...u32(0x00010000, 0x00010000, 0, 0x5f0f3cf5), ...u16(0x000b, 1000), ...u32(0, 0, 0, 0), ...u16(0, 0xff38, 500, 800), ...u16(0, 8, 2, 0, 0)],
    ],
    ["hhea", [...u32(0x00010000), ...u16(800, 0xff38, 0, 500, 0, 0, 500, 1, 0, 0, 0, 0, 0, 0, 0, 1)]],
    ["hmtx", u16(500, 0)],
    ["loca", u16(0, 0)],
    ["maxp", [...u32(0x00010000), ...u16(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)]],
    // No names, and two bytes of room for them: MuPDF will not subset a font whose name table ends where its records do.
    ["name", u16(0, 0, 6, 0)],
    ["post", [...u32(0x00030000, 0, 0, 0, 0, 0, 0, 0)]],
  ];
  const sum = (bytes: number[]) => {
    let total = 0;
    for (let i = 0; i < bytes.length; i += 4) total = (total + (((bytes[i] << 24) | ((bytes[i + 1] ?? 0) << 16) | ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0)) >>> 0)) >>> 0;
    return total;
  };
  const pad = (bytes: number[]) => [...bytes, ...Array((4 - (bytes.length % 4)) % 4).fill(0)];
  let offset = 12 + tables.length * 16;
  const directory: number[] = [];
  const body: number[] = [];
  for (const [name, data] of tables) {
    directory.push(...tag(name), ...u32(sum(pad(data)), offset, data.length));
    body.push(...pad(data));
    offset += pad(data).length;
  }
  // Eight tables or more make the search numbers 8 × 16, 3 and what is left over.
  const font = [...u32(0x00010000), ...u16(tables.length, 128, 3, tables.length * 16 - 128), ...directory, ...body];
  // The whole file's sum, taken from a fixed number, goes in the head table.
  const headAt = 12 + tables.length * 16 + pad(tables[0][1]).length + pad(tables[1][1]).length;
  font.splice(headAt + 8, 4, ...u32((0xb1b0afba - sum(font)) >>> 0));
  return Uint8Array.from(font);
}

/** The font as the document holds it; made once for a document. */
function fontOf(doc: Doc): Obj {
  const file = doc.addStream(glyphlessFont(), doc.newDictionary());
  const descriptor = doc.newDictionary();
  descriptor.put("Type", doc.newName("FontDescriptor"));
  descriptor.put("FontName", doc.newName(FONT_NAME));
  descriptor.put("Flags", 5);
  const box = doc.newArray();
  for (const v of [0, -200, 500, 800]) box.push(v);
  descriptor.put("FontBBox", box);
  descriptor.put("ItalicAngle", 0);
  descriptor.put("Ascent", 800);
  descriptor.put("Descent", -200);
  descriptor.put("CapHeight", 800);
  descriptor.put("StemV", 80);
  descriptor.put("FontFile2", file);

  const system = doc.newDictionary();
  system.put("Registry", doc.newString("Adobe"));
  system.put("Ordering", doc.newString("Identity"));
  system.put("Supplement", 0);
  // Every code is drawn with the one glyph.
  const toGlyph = doc.addStream(new Uint8Array(0x20000), doc.newDictionary());
  const descendant = doc.newDictionary();
  descendant.put("Type", doc.newName("Font"));
  descendant.put("Subtype", doc.newName("CIDFontType2"));
  descendant.put("BaseFont", doc.newName(FONT_NAME));
  descendant.put("CIDSystemInfo", system);
  descendant.put("FontDescriptor", doc.addObject(descriptor));
  descendant.put("DW", 500);
  descendant.put("CIDToGIDMap", toGlyph);

  // A code is the character's number, so the way back is the code itself.
  const ranges = Array.from({ length: 256 }, (_, high) => {
    const h = high.toString(16).padStart(2, "0").toUpperCase();
    return `<${h}00> <${h}FF> <${h}00>`;
  });
  const blocks: string[] = [];
  for (let i = 0; i < ranges.length; i += 100) blocks.push(`${Math.min(100, ranges.length - i)} beginbfrange\n${ranges.slice(i, i + 100).join("\n")}\nendbfrange`);
  const toUnicode =
    "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n" +
    "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n" +
    `${blocks.join("\n")}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;

  const font = doc.newDictionary();
  font.put("Type", doc.newName("Font"));
  font.put("Subtype", doc.newName("Type0"));
  font.put("BaseFont", doc.newName(FONT_NAME));
  font.put("Encoding", doc.newName("Identity-H"));
  const descendants = doc.newArray();
  descendants.push(doc.addObject(descendant));
  font.put("DescendantFonts", descendants);
  font.put("ToUnicode", doc.addStream(toUnicode, doc.newDictionary()));
  return doc.addObject(font);
}

const isOurs = (font: Obj) => font.isDictionary() && font.get("BaseFont").isName() && font.get("BaseFont").asName() === FONT_NAME;

/** The name the font goes by on a page, after seeing that the page's resources have it. */
function onPage(doc: Doc, page: Obj, font: () => Obj): string {
  let resources = page.get("Resources");
  if (!resources.isDictionary()) {
    // Resources handed down from above are shared with other pages: this page gets its own list of them.
    const inherited = page.getInheritable("Resources");
    resources = doc.newDictionary();
    if (inherited.isDictionary()) inherited.forEach((value, key) => resources.put(key as string, value));
    page.put("Resources", resources);
  }
  let fonts = resources.get("Font");
  if (!fonts.isDictionary()) {
    fonts = doc.newDictionary();
    resources.put("Font", fonts);
  }
  let name = RESOURCE;
  for (let n = 2; !fonts.get(name).isNull() && !isOurs(fonts.get(name)); n++) name = `${RESOURCE}${n}`;
  if (fonts.get(name).isNull()) fonts.put(name, font());
  return name;
}

const num = (n: number) => String(Math.round(n * 1000) / 1000);

/** A word as the codes of its characters, two bytes each, with a space after it. */
function codes(text: string): { hex: string; count: number } {
  let hex = "";
  const spaced = `${text} `;
  for (let i = 0; i < spaced.length; i++) hex += spaced.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return { hex, count: spaced.length };
}

/** The text of a page as drawing instructions, in points from the visible page's bottom-left. */
function textOf(read: OcrPage, name: string, height: number): string {
  let out = "BT\n3 Tr\n";
  for (const line of read.lines) {
    const size = Math.max(1, line.size);
    out += `/${name} ${num(size)} Tf\n`;
    line.words.forEach((word, n) => {
      const text = word.text.replace(/\s+/g, " ").trim();
      if (!text) return;
      const [x0, y0, x1, y1] = word.baseline;
      const length = Math.hypot(x1 - x0, y1 - y0);
      // The page's space has y down; the drawing's has y up, so the slope turns over.
      const [cos, sin] = length > 0.01 ? [(x1 - x0) / length, -(y1 - y0) / length] : [1, 0];
      const next = line.words[n + 1];
      // A word and the space after it reach to where the next word begins.
      const reach = next ? Math.hypot(next.baseline[0] - x0, next.baseline[1] - y0) : length;
      const { hex, count } = codes(text);
      const letters = next ? count : count - 1;
      const natural = letters * 0.5 * size;
      const stretch = Math.max(1, Math.min(1000, (Math.max(reach, 0.5) / natural) * 100));
      out += `${num(stretch)} Tz\n${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(x0)} ${num(height - y0)} Tm\n<${hex}> Tj\n`;
    });
  }
  return `${out}ET\n`;
}

/** Put what was read on the pages. Changes the document; making it one undo step is the caller's business. */
export function applyOcr(doc: Doc, pages: OcrPage[]): void {
  const count = doc.countPages();
  for (const read of pages) {
    if (!Number.isInteger(read.page) || read.page < 0 || read.page >= count) throw new Error(`There is no page ${read.page + 1}.`);
    for (const line of read.lines) {
      for (const word of line.words) {
        if (![...word.box, ...word.baseline].every(Number.isFinite)) throw new Error("A recognized word has no position on its page.");
      }
    }
  }
  let made: Obj | null = null;
  const font = () => {
    if (made) return made;
    // A document read before already has the font.
    for (let i = 0; i < count && !made; i++) {
      const resources = doc.findPage(i).getInheritable("Resources");
      const fonts = resources.isDictionary() ? resources.get("Font") : resources;
      if (fonts.isDictionary()) fonts.forEach((value) => void (!made && isOurs(value) && (made = value)));
    }
    return (made ??= fontOf(doc));
  };
  for (const read of pages) {
    if (!read.lines.some((line) => line.words.some((word) => word.text.trim()))) continue;
    const page = doc.findPage(read.page);
    const view = viewOf(page);
    const name = onPage(doc, page, font);
    const current = page.get("Contents");
    const streams: Obj[] = current.isArray() ? Array.from({ length: current.length }, (_, k) => current.get(k)) : current.isNull() ? [] : [current];
    const { open, close } = isolation(streams);
    const contents = doc.newArray();
    if (streams.length) contents.push(doc.addStream(open, doc.newDictionary()));
    for (const stream of streams) contents.push(stream);
    const text = `q\n${view.matrix.map(num).join(" ")} cm\n${textOf(read, name, view.height)}Q\n`;
    contents.push(doc.addStream((streams.length ? close : "") + text, doc.newDictionary()));
    page.put("Contents", contents);
  }
}
